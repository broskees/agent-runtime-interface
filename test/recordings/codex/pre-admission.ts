// Only the first six live Codex captures predate the driver's admission probe
// and its reasoning-summary request. Answer both beside the tape, not by
// writing or renumbering tape frames.
import type { SpawnedProcess } from "../../../src/runtime.ts";
import { RecordingFormatError, readRecording } from "../format.ts";
import type { Frame } from "../format.ts";
import type { ScenarioName } from "../scenarios.ts";
import { ReplayDriftError, firstDifference, showFrame } from "../sequencer.ts";
import { LineSplitter } from "../stdio/frames.ts";
import { startStdioReplay } from "../stdio/replay-process.ts";
import type { StdioReplay, StdioReplayOptions } from "../stdio/replay-process.ts";
import { spawnFrame } from "../stdio/tap.ts";

// Body checksums and login spawn lines from the independently verified captures.
const CAPTURES = {
  simple: { sha256: "b6c763458617c780bce8f451d4a3d9fe0db9361195441791fe7e8dd32e1f1668", loginLines: [2] },
  multi_turn: { sha256: "923c78326de2922a60677f0f13d9e1acd7eb279029d63634678c450238635696", loginLines: [2] },
  approval_allowed: { sha256: "b405b04ee0756e981edf98c6c5141e6f17f096c155c64effab750c3c63fbb4ea", loginLines: [2] },
  approval_denied: { sha256: "0a2c6c3fb56f576606c14d44df80a5964f77e93417f50c50fa0dde92c352a079", loginLines: [2] },
  interrupt: { sha256: "98f80145bc1ff25f6d668207dc87cc792eb527ff28fd7a007d8fa8ec50af0da2", loginLines: [2] },
  resume: { sha256: "5abd9d5a445704807b91b3409b4a95633961208194fe6d27e8de6eedc68f0646", loginLines: [2, 36] },
} satisfies Record<ScenarioName, { sha256: string; loginLines: readonly number[] }>;

const EXPECTED_PROBE: Frame = { dir: "out", kind: "spawn", proc: 0, command: "codex", args: ["--version"], envNames: [], purpose: "probe", stdin: "ignore", timeoutMs: 10_000 };

/** Load from disk so the normal checksum validation runs before the provenance pin is checked. */
export async function readPreAdmissionCodexCapture(file: string) {
  const recording = await readRecording(file);
  const { header } = recording;
  const known = Object.hasOwn(CAPTURES, header.scenario) ? CAPTURES[header.scenario as ScenarioName] : undefined;
  if (known === undefined || known.sha256 !== header.sha256 || header.format !== "1.0" || header.driver !== "codex" || header.source !== "live" ||
      header.vendor !== "codex-cli" || header.vendorVersion !== "0.172.0" || header.sdk !== "codex-app-server" || header.sdkVersion !== "rust-v0.172.0" ||
      header.model !== "gpt-6-luna" || header.recorded !== "2026-11-26") {
    throw new RecordingFormatError(file, 1, "pre-admission replay is only for the six pinned live Codex captures");
  }
  const outbound = recording.frames.filter(({ frame }) => frame.dir === "out");
  const loginLines: readonly number[] = known.loginLines;

  function startReplay(options: StdioReplayOptions): StdioReplay {
    const replay = startStdioReplay(recording, options);
    const supplied = new Set<number>();
    const listeners = new Set<() => void>();
    let failure: ReplayDriftError | undefined;
    const refuse = (line: number, message: string): never => {
      failure ??= new ReplayDriftError(file, line, message);
      for (const listener of listeners) listener();
      throw failure;
    };
    return {
      ...replay,
      process: {
        ...replay.process,
        async spawn(request) {
          const earlierFailure = failure ?? replay.sequencer.failure;
          if (earlierFailure !== undefined) throw earlierFailure;
          // A matched outbound frame advances the original sequencer. At every
          // other position (including a duplicate probe) it owns the spawn.
          const next = outbound[replay.sequencer.matchedOutbound().length];
          if (next === undefined || !loginLines.includes(next.line) || supplied.has(next.line)) {
            const child = await replay.process.spawn(request);
            return request.args?.[0] === "app-server" ? answeringConfigRead(child) : child;
          }
          // Proc 0 is only for comparing this unrecorded request. The replay
          // process service never sees it, so all captured proc IDs stay intact.
          const actual = spawnFrame(0, request);
          if (!replay.sequencer.waitingForDriver()) {
            return refuse(next.line, `replay drift: the compatibility admission probe before recorded line ${next.line} arrived before the previous frames were taken\n  sent: ${showFrame(actual)}`);
          }
          if (firstDifference(EXPECTED_PROBE, actual) !== undefined) {
            return refuse(next.line, `replay drift: expected the compatibility admission probe before recorded line ${next.line}\n  expected probe: ${showFrame(EXPECTED_PROBE)}\n  sent: ${showFrame(actual)}`);
          }
          supplied.add(next.line);
          const unexpected = async (): Promise<never> => refuse(next.line, "replay drift: unexpected write, close, or kill of the compatibility admission probe");
          return {
            stdout: (async function* () { yield new TextEncoder().encode(`codex-cli ${header.vendorVersion}\n`); })(),
            stderr: (async function* () {})(),
            exited: Promise.resolve({ code: 0, signal: null }),
            write: unexpected,
            closeStdin: unexpected,
            kill: unexpected,
          };
        },
      },
      progress: {
        ...replay.progress,
        failure: () => failure ?? replay.progress.failure(),
        onChange(listener) {
          listeners.add(listener);
          const remove = replay.progress.onChange(listener);
          return () => { listeners.delete(listener); remove(); };
        },
      },
    };
  }
  return { recording, startReplay };
}

type CodexMessage = { readonly id?: unknown; readonly method?: unknown; readonly params?: { readonly [key: string]: unknown } };

function messageOf(line: string): CodexMessage | undefined {
  try {
    const value = JSON.parse(line) as unknown;
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as CodexMessage) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The six captures predate the driver's reasoning-summary request too: before
 * each `turn/start` it reads the user's config (`config/read`), and the
 * `turn/start` names the summary that config gives, else "auto". The
 * recorder ran Codex in a fresh CODEX_HOME whose config names no summary.
 * So, on each app-server:
 *   - each `config/read` gets that config's answer on stdout, and never
 *     reaches the sequencer;
 *   - each later request is compared with the id it would have had without
 *     those reads, and the recorded answer to it reaches the driver with the
 *     driver's own id;
 *   - each `turn/start` is compared without the "auto" the driver added. Any
 *     other summary still drifts.
 */
function answeringConfigRead(child: SpawnedProcess): SpawnedProcess {
  const stdin = new LineSplitter();
  const answers: string[] = [];
  let wake: (() => void) | undefined;
  /** The `config/read` requests answered so far: each later request id on the tape is that much lower. */
  let reads = 0;
  /** The driver's id for each recorded request id that differs from it. */
  const driverIds = new Map<number, number>();
  const forward = async (line: string): Promise<void> => {
    const message = messageOf(line);
    if (message === undefined || typeof message.method !== "string" || typeof message.id !== "number") return child.write(`${line}\n`);
    if (message.method === "config/read") {
      reads += 1;
      answers.push(`${JSON.stringify({ id: message.id, result: { config: { model_reasoning_summary: null }, origins: {} } })}\n`);
      wake?.();
      return;
    }
    const recordedId = message.id - reads;
    if (recordedId !== message.id) driverIds.set(recordedId, message.id);
    const params = asRecorded(message.method, message.params);
    return child.write(`${JSON.stringify({ ...message, id: recordedId, ...(params === undefined ? {} : { params }) })}\n`);
  };
  /** A recorded answer to a request whose id the driver's earlier reads moved carries the driver's id. */
  const withDriverId = (chunk: Uint8Array): Uint8Array | string => {
    if (driverIds.size === 0) return chunk;
    const text = new TextDecoder().decode(chunk);
    const message = messageOf(text);
    const driverId = message === undefined || message.method !== undefined || typeof message.id !== "number" ? undefined : driverIds.get(message.id);
    return driverId === undefined ? chunk : `${JSON.stringify({ ...message, id: driverId })}\n`;
  };
  const recorded = child.stdout[Symbol.asyncIterator]();
  // The recorded line the driver's reader asked for, when an answer came first.
  let waiting: Promise<IteratorResult<Uint8Array>> | undefined;
  return {
    ...child,
    write: async (data) => {
      for (const line of stdin.push(data)) await forward(line);
    },
    closeStdin: async () => {
      const rest = stdin.end();
      if (rest !== "") await child.write(rest);
      await child.closeStdin();
    },
    stdout: {
      [Symbol.asyncIterator]: () => ({
        next: async (): Promise<IteratorResult<Uint8Array>> => {
          for (;;) {
            const answer = answers.shift();
            if (answer !== undefined) return { done: false, value: new TextEncoder().encode(answer) };
            waiting ??= recorded.next();
            const woken = new Promise<undefined>((resolve) => (wake = () => resolve(undefined)));
            const next = await Promise.race([waiting, woken]);
            wake = undefined;
            if (next === undefined) continue;
            waiting = undefined;
            if (next.done === true) return next;
            const value = withDriverId(next.value);
            return { done: false, value: typeof value === "string" ? new TextEncoder().encode(value) : value };
          }
        },
        return: async (): Promise<IteratorResult<Uint8Array>> => ({ done: true, value: undefined }),
      }),
    },
  };
}

/** A request's params without the summary "auto" the driver added to `turn/start` since the capture. */
function asRecorded(method: string, params: { readonly [key: string]: unknown } | undefined): { readonly [key: string]: unknown } | undefined {
  if (method !== "turn/start" || params?.["summary"] !== "auto") return params;
  const { summary: _auto, ...rest } = params;
  return rest;
}
