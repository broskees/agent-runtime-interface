// One ARI session on one `codex app-server` process. The app-server holds any
// number of threads; this session maps its JSON-RPC traffic onto ARI events
// and calls.
//
// Rules this file keeps (each is a Codex quirk a naive driver gets wrong):
//
// - A turn settles only on Codex's `turn/completed`, or when the process
//   exits. No timer settles a turn.
// - Codex starts goal turns on its own: at once when an active goal is set on
//   an idle thread, and after each completed turn while the goal stays
//   active. A `turn/started` for a turn the host did not start is
//   `origin: "provider_initiated"`; while a goal run is open, it carries the
//   run's `hostTag` and `parentTurnId`, and the shared `ari.goal` extension
//   lists it in `turnIds`. Only the `turn/start` answer names the host's turn:
//   a `turn/started` that arrives first while the goal is active is Codex's
//   own, and when the answer then names that turn, Codex added the host's
//   message to it (`accepted: "steered"`).
// - Async questions arrive inside an `agentMessage` item (`delivery:
//   "async"`), not as a server request. They become `message`-mode requests
//   with `survivesRestart: true`; they stay pending when their turn ends or
//   the process exits, and come back on resume while no later user message
//   answered them.
// - A steer names the turn it means (`expectedTurnId`). When Codex refuses it
//   because that turn already ended, the host gets `prompt_required`.
// - Codex approval decisions have no ids. A decision's canonical text is its
//   native option id, so two "always" decisions (a session grant and an
//   exec-policy amendment) stay two options of one approval.
// - Thread ids come from Codex, so the host's per-thread tool server
//   (`hostTools.mcpServerFor`) is known only after `thread/start` or
//   `thread/fork` answered, and Codex has no clean way to add an MCP server
//   to that thread before its first turn (docs/drivers/codex.md, "Host
//   instructions and tools", cites the pinned source). A new or forked thread
//   gets the host's tools through `launch.mcpServers`; the host's per-thread
//   server is passed whenever a known thread is resumed. The driver writes
//   no file.

import { callErrors } from "../../errors.ts";
import { JsonRpcError } from "../../driver-kit/json-rpc.ts";
import { EventSequencer } from "../../driver-kit/sequencer.ts";
import { ChildScopes, treeOrder } from "../../driver-kit/child-scope.ts";
import type { ChildScope, TurnPlace } from "../../driver-kit/child-scope.ts";
import { hostToolServerFor } from "../../driver-kit/host-tools.ts";
import { slashCommandOf } from "../../driver-kit/slash-command.ts";
import { keepingMode } from "../../driver-kit/policy.ts";
import type { TaskInfo } from "../../generated/background.ts";
import type { Capabilities } from "../../generated/capabilities.ts";
import type { ContentBlock } from "../../generated/common.ts";
import type { ConfigChangePlan, RuntimePolicy } from "../../generated/config.ts";
import type { AriEvent, AriEventBody } from "../../generated/events.ts";
import type { AriGoal } from "../../generated/extensions/ari.goal.ts";
import type { CodexGoal, CodexReadState, CodexReadStateResult } from "../../generated/extensions/codex.ts";
import type { OpenSessionInput } from "../../generated/instance.ts";
import type { Item } from "../../generated/item.ts";
import type { Plan } from "../../generated/plan.ts";
import type { Question, Request, RequestOption } from "../../generated/request.ts";
import type {
  AppliedThread,
  CreateThreadInput,
  ForkThreadInput,
  InjectHistoryInput,
  InjectHistoryResult,
  InterruptTurnInput,
  LaunchContext,
  LaunchMcpServer,
  McpCallResult,
  McpResourceContents,
  McpTool,
  PlanConfigChangeInput,
  RespondInput,
  RespondResult,
  ResumeThreadInput,
  RollbackThreadInput,
  StartTurnInput,
  StartTurnResult,
} from "../../generated/session.ts";
import type { Subagent, SubagentOutcome } from "../../generated/subagent.ts";
import type { Thread, ThreadSnapshot, Turn } from "../../generated/thread.ts";
import type { LimitStatus } from "../../generated/usage.ts";
import type { HostServices, Session } from "../../runtime.ts";
import { REVIEW_COMMAND, codexSkills } from "./commands.ts";
import { CodexConnection, callErrorFromCodex } from "./connection.ts";
import type {
  CommandExecutionApprovalDecision,
  CommandExecutionRequestApprovalParams,
  DynamicToolCallParams,
  DynamicToolCallResponse,
  FileChangeRequestApprovalParams,
  FileUpdateChange,
  McpServerElicitationRequestParams,
  PermissionsRequestApprovalParams,
  ServerRequestResolvedNotification,
  ThreadGoal,
  ThreadItem,
  ThreadReadState,
  ThreadSettingsUpdateParams,
  ThreadSettingsUpdatedNotification,
  ThreadStartParams,
  ToolRequestUserInputParams,
  Turn as CodexTurn,
  TurnError,
  UserInput,
} from "./generated/protocol.ts";
import {
  DEFAULT_COMMAND_DECISIONS,
  FILE_CHANGE_DECISIONS,
  approvalOption,
  codexEffectiveMode,
  codexPolicy,
  decisionFromOptionId,
  failureFromCodex,
  isoFromMillis,
  isoFromSeconds,
  itemFromCodex,
  itemIdFor,
  limitsFromCodex,
  planIdFor,
  requestIdFor,
  strongRef,
  subagentIdFor,
  taskIdFor,
  textOf,
  threadIdFor,
  todoItemIdFor,
  turnIdFor,
  turnStatusFromCodex,
  usageFromCodex,
  userInputText,
} from "./mapping.ts";
import type { CodexApprovalSettings, CodexPolicy } from "./mapping.ts";

/** The extension namespaces this driver serves, each at version 1. */
export const CODEX_EXTENSIONS = ["ari.goal", "codex.goal", "codex.review", "codex.readState", "codex.memory"] as const;

/** What a session needs from its instance. */
export interface CodexSessionRuntime {
  readonly host: HostServices<unknown>;
  readonly instanceId: string;
  readonly capabilities: Capabilities;
  readonly defaultModel?: string;
  readonly defaultEffort?: string;
  /** The `codex app-server` spawn request: command, args, env (with the instance's CODEX_HOME when it has a managed profile). */
  spawnRequest(): Promise<import("../../generated/host.ts").SpawnRequest>;
  /** Signs the fresh app-server in with the instance's managed credential, if it has one. */
  signIn(connection: CodexConnection): Promise<void>;
  /** Answers Codex's request for refreshed ChatGPT tokens with the latest ones handed over. */
  refreshTokens(): Promise<{ accessToken: string; chatgptAccountId: string; chatgptPlanType?: string | null }>;
  /** Codex reported new rate limits. */
  onLimits(limits: LimitStatus): void;
}

interface PendingStart {
  readonly clientTurnKey?: string;
  readonly hostTag?: string;
  /** The request's answer will name the turn (`turn/start`, `review/start`); a compaction's turn is the next `turn/started`. */
  readonly answerNamesTurn: boolean;
  readonly settled?: () => void;
}

interface TurnState {
  readonly id: string;
  readonly nativeId: string;
  readonly threadId: string;
  readonly origin: "user" | "provider_initiated";
  readonly hostTag: string | undefined;
  /** Open items by native id. */
  readonly openItems: Map<string, Item>;
  /** File changes Codex reported per native item id, for approval subjects. */
  readonly fileChanges: Map<string, FileUpdateChange[]>;
  todoOpen: boolean;
  settled: boolean;
  lastError: TurnError | undefined;
  retries: number;
  readonly done: Promise<void>;
  readonly finish: () => void;
}

/** The turns that worked on one goal. It stays after the goal stops being active, so `ari.goal` `get` still lists them; only an open run takes new turns. */
interface GoalRun {
  /** True while the goal is active: turns Codex or the host starts join it. */
  open: boolean;
  hostTag: string | undefined;
  rootTurnId: string | undefined;
  readonly turnIds: string[];
}

interface ThreadState {
  thread: Thread;
  readonly nativeId: string;
  policy: RuntimePolicy;
  /** The approval settings Codex last reported for the thread, or the driver last sent on a turn; undefined before any. */
  reported: CodexApprovalSettings | undefined;
  model: string | undefined;
  launch: LaunchContext | undefined;
  instructions: string | undefined;
  active: TurnState | undefined;
  pendingStart: PendingStart | undefined;
  /** Loaded in the current app-server process. */
  loaded: boolean;
  /** The host unloaded it; only `resumeThread` brings it back. */
  unloaded: boolean;
  /** Read by a `purpose: "history"` resume, which loaded nothing: its policy is a placeholder no resume sends. */
  history: boolean;
  goal: ThreadGoal | undefined;
  /** Bumped by each goal notification, so an older call's answer does not overwrite a newer goal. */
  goalSeq: number;
  goalRun: GoalRun | undefined;
  /** Native turn ids in order, as far as this session saw them. */
  readonly turnOrder: string[];
}

interface PendingRequest {
  readonly request: Request;
  /** The JSON-RPC id of the server request, for `serverRequest/resolved`. */
  readonly rpcId: string | number | null;
  readonly threadId: string;
  readonly turnId: string | undefined;
  /** Answers the native request; undefined for message-mode requests. */
  readonly reply: ((input: RespondInput) => void) | undefined;
  readonly abandon: () => void;
  inFlight: string | undefined;
  resolved: boolean;
}

interface SubagentState {
  readonly id: string;
  readonly childNativeId: string;
  /** The session's thread the child (or its ancestor) was spawned in: its items and record go there. */
  readonly parentThreadId: string;
  name: string | undefined;
  status: string;
  activeChildTurn: string | undefined;
  /** Its transcript: under the spawnAgent call that started it, once a call names it. */
  readonly scope: ChildScope;
  /** The child's items not yet settled, by `<child turn id>/<item id>`. */
  readonly openItems: Map<string, Item>;
}

/** The items of a child agent's own transcript: its prompt is the spawn call's input, and its activity reports are its subagents' status. */
function childTranscriptItem(native: ThreadItem): boolean {
  return native.type !== "userMessage" && native.type !== "subAgentActivity";
}

/** What a server request handler knows about the request. */
interface RequestContext {
  readonly signal: AbortSignal;
  readonly id: string | number | null;
}

const SETTLED_ITEM_STATUSES = new Set(["completed", "failed", "cancelled", "interrupted"]);

/** The statuses Codex reports for a child agent that ended: its turn's, and its collab state's. */
const SETTLED_SUBAGENT_STATUSES = new Set(["completed", "failed", "interrupted", "cancelled", "shutdown", "errored", "notFound"]);

function isObject(value: unknown): value is { [key: string]: unknown } {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// JSON.parse may already have rounded a native integer. Never present a
// different account, file or record id for approval.
function unsafeApprovalNumber(value: unknown): boolean {
  if (typeof value === "number") return !Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value));
  if (Array.isArray(value)) return value.some(unsafeApprovalNumber);
  return isObject(value) && Object.values(value).some(unsafeApprovalNumber);
}

function joinInstructions(parts: ReadonlyArray<string | undefined>): string | undefined {
  const present = parts.filter((part): part is string => part !== undefined && part.trim() !== "");
  return present.length === 0 ? undefined : present.join("\n\n");
}

/** The approval settings a `thread/start`, `thread/resume` or `thread/fork` answer reports. */
function approvalSettings(response: CodexApprovalSettings): CodexApprovalSettings {
  return { approvalPolicy: response.approvalPolicy, sandbox: response.sandbox, approvalsReviewer: response.approvalsReviewer };
}

/** Codex parses ThreadId as a UUID and returns its lowercase hyphenated form
 * (protocol/src/thread_id.rs:41–45, 77–81). Leave other opaque handles alone. */
function canonicalThreadId(value: string): string {
  if (/^[0-9a-f]{32}$/i.test(value)) return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20)}`.toLowerCase();
  const id = value.startsWith("{") && value.endsWith("}") ? value.slice(1, -1) : value.replace(/^urn:uuid:/i, "");
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id) ? id.toLowerCase() : value;
}

/** A launch with its lists filled in, so two launches that say the same compare equal. */
function launchShape(launch: LaunchContext | undefined): LaunchContext {
  return {
    appendSystemPrompt: launch?.appendSystemPrompt ?? [],
    developerPrompt: launch?.developerPrompt ?? [],
    mcpServers: launch?.mcpServers ?? [],
    dynamicTools: launch?.dynamicTools ?? [],
  };
}

/** Codex config overrides that register each MCP server under its given name. */
export function mcpServerConfig(servers: readonly LaunchMcpServer[]): {
  [key: string]: unknown;
} {
  const config: { [key: string]: unknown } = {};
  for (const server of servers) {
    // Codex's per-server `tool_timeout_sec` (seconds, fractions allowed) bounds each tool call; without it Codex waits its default.
    const toolSettings = {
      ...(server.toolTimeoutMs === undefined ? {} : { tool_timeout_sec: server.toolTimeoutMs / 1000 }),
      ...(server.autoApproveTools === true ? { default_tools_approval_mode: "approve" } : {}),
    };
    if (server.transport === "stdio") {
      if (server.command === undefined) throw callErrors.validation([{ message: `MCP server ${server.name} has no command`, path: ["mcpServers"] }]);
      config[`mcp_servers.${server.name}`] = {
        command: server.command,
        ...(server.args === undefined ? {} : { args: [...server.args] }),
        ...(server.env === undefined ? {} : { env: { ...server.env } }),
        ...(server.cwd === undefined ? {} : { cwd: server.cwd }),
        ...toolSettings,
      };
    } else if (server.transport === "http") {
      if (server.url === undefined) throw callErrors.validation([{ message: `MCP server ${server.name} has no url`, path: ["mcpServers"] }]);
      config[`mcp_servers.${server.name}`] = { url: server.url, ...(server.headers === undefined ? {} : { http_headers: { ...server.headers } }), ...toolSettings };
    } else {
      throw callErrors.unsupported(`mcp.acceptsHostServers.${server.transport}`, `Codex does not accept ${server.transport} MCP servers`);
    }
  }
  return config;
}

export class CodexSession implements Session {
  readonly id: string;
  readonly #runtime: CodexSessionRuntime;
  readonly #input: OpenSessionInput;
  readonly #emitDiffs: boolean;
  readonly #sequencer: EventSequencer;
  readonly #threads = new Map<string, ThreadState>();
  readonly #threadsByNative = new Map<string, string>();
  /** Config actually sent to this process, including the host's per-thread override. */
  readonly #runtimeMcp = new Map<string, Record<string, unknown>>();
  readonly #resuming = new Set<string>();
  readonly #turnsByNative = new Map<string, TurnState>();
  readonly #turnsById = new Map<string, TurnState>();
  readonly #requests = new Map<string, PendingRequest>();
  readonly #responses = new Map<string, Promise<RespondResult | void>>();
  readonly #turnKeys = new Map<string, Promise<StartTurnResult>>();
  readonly #tasks = new Map<string, { readonly processId: string; readonly threadId: string; readonly title: string; running: boolean }>();
  readonly #subagents = new Map<string, SubagentState>();
  readonly #subagentsByChild = new Map<string, SubagentState>();
  /** Every child agent's transcript, nested under the spawnAgent call that started it. */
  readonly #children = new ChildScopes({ emit: (body, place) => this.#emit(body, place) });
  readonly #contextWindows = new Map<string, number>();
  #latestLimits: LimitStatus | undefined;
  #connection: Promise<CodexConnection> | undefined;
  /** The process this session talks to now; an exit of an older one changes nothing. */
  #current: CodexConnection | undefined;
  #closed = false;

  constructor(runtime: CodexSessionRuntime, input: OpenSessionInput, id: string) {
    this.id = id;
    this.#runtime = runtime;
    this.#input = input;
    this.#emitDiffs = input.emitDiffs !== false;
    this.#sequencer = new EventSequencer({ sessionId: id });
  }

  /** Starts the app-server and announces the session. */
  async open(): Promise<void> {
    await this.#agent();
    this.#emit({ type: "capabilities.updated", capabilities: this.#runtime.capabilities });
    this.#emit({ type: "session.state", state: "ready" });
  }

  capabilities(): Capabilities {
    return this.#runtime.capabilities;
  }

  events(options?: { fromSeq?: number }): AsyncIterable<AriEvent> {
    return this.#sequencer.events(options?.fromSeq === undefined ? {} : { fromSeq: options.fromSeq });
  }

  // Threads.

  async createThread(input: CreateThreadInput): Promise<AppliedThread> {
    this.#open();
    const launch = structuredClone(input.launch);
    const connection = await this.#agent();
    const model = (input.config?.["model"] as string | undefined) ?? this.#runtime.defaultModel;
    const instructions = joinInstructions([...(launch?.appendSystemPrompt ?? []), ...(launch?.developerPrompt ?? []), input.context?.system, input.context?.developer]);
    // The thread runs in createThread's cwd: Codex has one working directory per thread, and its sandbox roots are that directory and `additionalRoots`.
    const started = await this.#startNative(connection, { cwd: input.cwd, policy: input.policy, model, launch, instructions, ephemeral: input.persistSession === false });
    const thread = this.#register(started.nativeId, started.cwd, { ...input.policy, cwd: started.cwd }, started.settings, started.model, launch, instructions, input.title);
    return { ...thread, appliedConfig: { model: started.model, ...(started.reasoningEffort === undefined ? {} : { reasoningEffort: started.reasoningEffort }) } };
  }

  /** Starts a native thread with the launch context: its instructions, MCP servers and dynamic tools. */
  async #startNative(
    connection: CodexConnection,
    spec: { cwd: string; policy: RuntimePolicy; model: string | undefined; launch: LaunchContext | undefined; instructions: string | undefined; ephemeral: boolean },
  ): Promise<{ nativeId: string; cwd: string; model: string; reasoningEffort?: string; settings: CodexApprovalSettings }> {
    const policy = codexPolicy(spec.policy);
    const config = mcpServerConfig(spec.launch?.mcpServers ?? []);
    const params: ThreadStartParams = {
      cwd: spec.cwd,
      ...(policy.approvalPolicy === undefined ? {} : { approvalPolicy: policy.approvalPolicy }),
      ...(policy.sandbox === undefined ? {} : { sandbox: policy.sandbox }),
      ...(policy.permissions === undefined ? {} : { permissions: policy.permissions }),
      ...(policy.approvalsReviewer === undefined ? {} : { approvalsReviewer: policy.approvalsReviewer }),
      ...(spec.model === undefined ? {} : { model: spec.model }),
      ...(spec.instructions === undefined ? {} : { developerInstructions: spec.instructions }),
      ...(Object.keys(config).length === 0 ? {} : { config }),
      ...(spec.launch?.dynamicTools === undefined || spec.launch.dynamicTools.length === 0
        ? {}
        : { dynamicTools: spec.launch.dynamicTools.map((tool) => ({ type: "function" as const, name: tool.name, description: tool.description ?? "", inputSchema: tool.inputSchema })) }),
      ...(spec.ephemeral ? { ephemeral: true } : {}),
    };
    const started = await connection.client.threadStart(params).catch((error: unknown) => {
      throw callErrorFromCodex(error, "thread");
    });
    this.#runtimeMcp.set(started.thread.id, config);
    const effort = started.reasoningEffort === null || started.reasoningEffort === undefined ? {} : { reasoningEffort: started.reasoningEffort };
    return { nativeId: started.thread.id, cwd: started.cwd, model: started.model, ...effort, settings: approvalSettings(started) };
  }

  async resumeThread(input: ResumeThreadInput): Promise<AppliedThread> {
    this.#open();
    input = { ...input, ...(input.launch === undefined ? {} : { launch: structuredClone(input.launch) }) };
    const handle = "handle" in input.native ? input.native.handle : input.native.id;
    if (handle === null) throw callErrors.validation([{ message: "resumeThread needs a native id or handle", path: ["native"] }]);
    const nativeId = canonicalThreadId(handle);
    const known = this.#threadsByNative.get(nativeId);
    const knownState = known === undefined ? undefined : this.#threads.get(known);
    if (this.#resuming.has(nativeId)) throw callErrors.invalidState("thread_resuming", "A resume of this thread is already in progress");
    if (knownState !== undefined && !knownState.unloaded && knownState.loaded) return this.#resumeLoaded(knownState, input);
    this.#resuming.add(nativeId);
    const launch = input.launch ?? knownState?.launch;
    const policyInput = input.policy ?? (knownState?.history === true ? undefined : knownState?.policy);
    const threadId = threadIdFor(nativeId);
    try {
      if (input.purpose === "history") return await this.#readHistory(nativeId, knownState, input);
      const connection = await this.#agent();
      const resumed = await this.#resumeNative(connection, nativeId, threadId, policyInput, launch, input.config);
      // No policy names no mode: Codex keeps the thread's saved approval settings, which it reports.
      const policy: RuntimePolicy = policyInput === undefined ? { interaction: "default", cwd: resumed.cwd } : { ...policyInput, cwd: policyInput.cwd === "" ? resumed.cwd : policyInput.cwd };
      const thread = this.#register(resumed.nativeId, resumed.cwd, policy, resumed.settings, resumed.model, launch, resumed.instructions);
      await this.#replayHistory(connection, this.#threads.get(thread.id)!, input.quiet === true);
      return { ...thread, appliedConfig: { model: resumed.model } };
    } catch (error) {
      const message = error instanceof JsonRpcError ? error.message : "";
      const locked = /already has an active writer/i.test(message);
      const missing = /no rollout found|thread not found/i.test(message);
      if (input.purpose === "history" || (!locked && !missing) || input.policy === undefined) throw callErrorFromCodex(error, "native session");
      // Fall back to a fresh native session with the failed resume's launch context, and say so: the old context is gone.
      const connection = await this.#agent();
      const instructions = joinInstructions([...(launch?.appendSystemPrompt ?? []), ...(launch?.developerPrompt ?? [])]);
      const model = typeof input.config?.["model"] === "string" ? input.config["model"] : this.#runtime.defaultModel;
      const fresh = await this.#startNative(connection, { cwd: input.policy.cwd, policy: input.policy, model, launch, instructions, ephemeral: false });
      this.#emit(
        {
          type: "session.replaced",
          previousNativeId: nativeId,
          reason: locked ? "The Codex thread is open for writing in another process." : "Codex has no saved thread with that id.",
          contextLost: true,
          showRuntimeNote: true,
        },
        { threadId: threadIdFor(fresh.nativeId) },
      );
      return this.#register(fresh.nativeId, fresh.cwd, { ...input.policy, cwd: fresh.cwd }, fresh.settings, fresh.model, launch, instructions);
    } finally {
      this.#resuming.delete(nativeId);
    }
  }

  /**
   * A resume of a thread this session has loaded. Codex ignores the overrides
   * of a loaded thread's `thread/resume` (thread_processor.rs:4900–4955), so
   * the driver sends the policy's approval settings and the model with
   * `thread/settings/update`, which applies them to the thread's later turns
   * (app-server-README.md:564–566). Codex takes MCP servers, dynamic tools and
   * developer instructions only when it loads a thread, and the driver moves
   * a thread to another directory only by loading it again, so another
   * launch or `cwd` is refused, naming it: unload the thread, then resume it.
   * A policy without a mode sends no approval settings, and the thread keeps
   * its mode. A history read changes nothing.
   */
  async #resumeLoaded(state: ThreadState, input: ResumeThreadInput): Promise<AppliedThread> {
    if (input.purpose === "history") return state.thread;
    if (input.launch !== undefined && JSON.stringify(launchShape(input.launch)) !== JSON.stringify(launchShape(state.launch))) {
      throw callErrors.invalidState(
        "thread_loaded",
        `Codex takes a thread's MCP servers, dynamic tools and developer instructions only when it loads the thread, and thread ${state.thread.id} is loaded: unload it, then resume it with the new launch`,
      );
    }
    if (input.policy !== undefined && input.policy.cwd !== "" && input.policy.cwd !== state.thread.cwd) {
      throw callErrors.invalidState("cwd_changed", `Thread ${state.thread.id} is loaded in ${state.thread.cwd}; the driver moves a Codex thread to ${input.policy.cwd} only by loading it again: unload it, then resume it there`);
    }
    const policy = input.policy === undefined ? undefined : codexPolicy(input.policy);
    const model = typeof input.config?.["model"] === "string" && input.config["model"] !== state.model ? input.config["model"] : undefined;
    const params: ThreadSettingsUpdateParams = {
      threadId: state.nativeId,
      ...(policy?.approvalPolicy === undefined ? {} : { approvalPolicy: policy.approvalPolicy }),
      ...(policy?.approvalsReviewer === undefined ? {} : { approvalsReviewer: policy.approvalsReviewer }),
      ...(policy?.sandboxPolicy === undefined ? {} : { sandboxPolicy: policy.sandboxPolicy }),
      ...(policy?.permissions === undefined ? {} : { permissions: policy.permissions }),
      ...(model === undefined ? {} : { model }),
    };
    if (Object.keys(params).length > 1) {
      const connection = await this.#agent();
      await connection.client.threadSettingsUpdate(params).catch((error: unknown) => {
        throw callErrorFromCodex(error, "thread");
      });
      if (policy !== undefined) this.#sentSettings(state, policy);
      if (model !== undefined) state.model = model;
    }
    if (input.policy !== undefined) state.policy = keepingMode({ ...input.policy, cwd: state.thread.cwd }, state.policy);
    this.#refreshMode(state);
    return { ...state.thread, ...(state.model === undefined ? {} : { appliedConfig: { model: state.model } }) };
  }

  /** Records approval settings the driver sent and Codex took: Codex keeps them for the thread's later turns. */
  #sentSettings(state: ThreadState, policy: CodexPolicy): void {
    const approvalPolicy = policy.approvalPolicy ?? state.reported?.approvalPolicy;
    const sandbox = policy.sandboxPolicy ?? state.reported?.sandbox;
    const approvalsReviewer = policy.approvalsReviewer ?? state.reported?.approvalsReviewer;
    if (approvalPolicy === undefined || sandbox === undefined || approvalsReviewer === undefined) return;
    state.reported = { approvalPolicy, sandbox, approvalsReviewer };
    this.#refreshMode(state);
  }

  /** Records the thread's mode from its policy and Codex's last report, and tells the host when it changed. */
  #refreshMode(state: ThreadState): void {
    const effectiveMode = codexEffectiveMode(state.policy, state.reported);
    if (JSON.stringify(effectiveMode) === JSON.stringify(state.thread.effectiveMode)) return;
    state.thread = { ...state.thread, effectiveMode };
    this.#emit({ type: "thread.upsert", thread: { id: state.thread.id, effectiveMode } }, { threadId: state.thread.id });
  }

  /**
   * A `purpose: "history"` resume: Codex reads a stored thread with
   * `thread/read` (and `readSnapshot` with `thread/turns/list`), neither of
   * which loads it, so no writer starts, no MCP server or policy reaches
   * Codex, and a thread Codex does not have is `not_found`, never replaced.
   * Nothing is replayed as events. The thread stays unloaded until an
   * interactive resume.
   */
  async #readHistory(nativeId: string, known: ThreadState | undefined, input: ResumeThreadInput): Promise<AppliedThread> {
    if (known !== undefined) return known.thread;
    const connection = await this.#agent();
    const read = await connection.client.threadRead({ threadId: nativeId, includeTurns: false }).catch((error: unknown) => {
      throw callErrorFromCodex(error, "native session");
    });
    const cwd = read.thread.cwd;
    // thread/read reports no approval settings, so the mode stays unknown until a resume loads the thread.
    this.#register(read.thread.id, cwd, input.policy ?? { interaction: "default", cwd }, undefined, read.thread.model ?? undefined, input.launch, undefined);
    const state = this.#threads.get(threadIdFor(read.thread.id))!;
    state.loaded = false;
    state.unloaded = true;
    state.history = true;
    state.thread = { ...state.thread, status: "unloaded" };
    this.#emit({ type: "thread.upsert", thread: { id: state.thread.id, status: "unloaded" } }, { threadId: state.thread.id });
    return { ...state.thread, ...(state.model === undefined ? {} : { appliedConfig: { model: state.model } }) };
  }

  async readSnapshot(threadId: string): Promise<ThreadSnapshot> {
    this.#open();
    const thread = this.#thread(threadId);
    const connection = await this.#agent();
    const turns = await this.#nativeTurns(connection, thread.nativeId);
    return this.#snapshot(thread, turns, await this.#historyChildren(connection, thread, turns));
  }

  async forkThread(input: ForkThreadInput): Promise<Thread> {
    this.#open();
    if (input.at.type === "item") throw callErrors.unsupported("threads.fork.fromItem");
    const source = this.#thread(input.threadId);
    const connection = await this.#agent();
    // A history fork reads the stored source and starts a separate runtime.
    if (!source.history) await this.#ensureLoaded(connection, source);
    const lastTurnId = input.at.type === "turn" ? this.#nativeTurnId(source, input.at.turnId) : undefined;
    const policyInput = input.policy ?? (input.cwd === undefined ? source.policy : { ...source.policy, cwd: input.cwd });
    const policy = codexPolicy(policyInput);
    const model = typeof input.config?.["model"] === "string" ? input.config["model"] : undefined;
    const { launch, instructions } = source;
    const launchServers = mcpServerConfig(launch?.mcpServers ?? []);
    const forked = await connection.client
      .threadFork({
        threadId: source.nativeId,
        ...(policy.approvalPolicy === undefined ? {} : { approvalPolicy: policy.approvalPolicy }),
        ...(policy.sandbox === undefined ? {} : { sandbox: policy.sandbox }),
        ...(policy.permissions === undefined ? {} : { permissions: policy.permissions }),
        ...(policy.approvalsReviewer === undefined ? {} : { approvalsReviewer: policy.approvalsReviewer }),
        ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
        ...(lastTurnId === undefined ? {} : { lastTurnId }),
        ...(instructions === undefined ? {} : { developerInstructions: instructions }),
        ...(model === undefined ? {} : { model }),
        ...(Object.keys(launchServers).length === 0 ? {} : { config: launchServers }),
      })
      .catch((error: unknown) => {
        throw callErrorFromCodex(error, "thread");
      });
    // The fork's id is new, so it gets the host's tools from the source's launch servers; its own per-thread server comes with its first resume.
    this.#runtimeMcp.set(forked.thread.id, launchServers);
    return this.#register(forked.thread.id, forked.cwd, { ...policyInput, cwd: forked.cwd }, approvalSettings(forked), forked.model, launch, instructions, undefined, {
      threadId: source.thread.id,
      ...(input.at.type === "turn" ? { turnId: input.at.turnId } : {}),
    });
  }

  async rollbackThread(input: RollbackThreadInput): Promise<ThreadSnapshot> {
    this.#open();
    const thread = this.#thread(input.threadId);
    if (thread.active !== undefined) throw callErrors.invalidState("turn_active", "Stop the active turn before rolling back");
    const connection = await this.#agent();
    await this.#ensureLoaded(connection, thread);
    const turns = await this.#nativeTurns(connection, thread.nativeId);
    let keep: number;
    if (input.to.type === "start") keep = 0;
    else {
      const native = this.#nativeTurnId(thread, input.to.turnId);
      const index = turns.findIndex((turn) => turn.id === native);
      if (index === -1) throw callErrors.notFound({ resource: "turn", id: input.to.turnId });
      keep = index + 1;
    }
    let remaining = turns;
    if (keep < turns.length) {
      // Codex keeps the history before `beforeTurnId`, so the turn after the target is the one to name.
      await connection.client.threadRevert({ threadId: thread.nativeId, beforeTurnId: turns[keep]!.id }).catch((error: unknown) => {
        throw callErrorFromCodex(error, "turn");
      });
      remaining = await this.#nativeTurns(connection, thread.nativeId);
    }
    thread.turnOrder.splice(0, thread.turnOrder.length, ...remaining.map((turn) => turn.id));
    this.#emit({ type: "thread.upsert", thread: { id: thread.thread.id }, retainedNativeTurnIds: remaining.map((turn) => turn.id) }, { threadId: thread.thread.id });
    return this.#snapshot(thread, remaining, await this.#historyChildren(connection, thread, remaining));
  }

  async compactThread(threadId: string): Promise<void> {
    this.#open();
    const thread = this.#thread(threadId);
    if (thread.active !== undefined) throw callErrors.invalidState("turn_active", "Codex compacts between turns");
    const connection = await this.#agent();
    await this.#ensureLoaded(connection, thread);
    // Codex runs the compaction as a turn of its own; the call resolves once that turn ends.
    const done = this.#expectHostTurn(thread, { answerNamesTurn: false });
    await connection.client.threadCompactStart({ threadId: thread.nativeId }).catch((error: unknown) => {
      thread.pendingStart = undefined;
      throw callErrorFromCodex(error, "thread");
    });
    await done;
  }

  async injectHistory(input: InjectHistoryInput): Promise<InjectHistoryResult> {
    this.#open();
    const thread = this.#thread(input.threadId);
    const connection = await this.#agent();
    await this.#ensureLoaded(connection, thread);
    const items: unknown[] = [];
    if (input.summary.trim() !== "") items.push({ type: "message", role: "developer", content: [{ type: "input_text", text: input.summary }] });
    for (const message of input.messages) {
      const text = textOf(message.content);
      const role = message.role === "assistant" ? "assistant" : message.role === "system" ? "developer" : "user";
      items.push({ type: "message", role, content: [{ type: role === "assistant" ? "output_text" : "input_text", text }] });
    }
    await connection.client.threadInjectItems({ threadId: thread.nativeId, items }).catch((error: unknown) => {
      throw callErrorFromCodex(error, "thread");
    });
    return { consumed: true };
  }

  async unloadThread(threadId: string): Promise<void> {
    this.#open();
    const thread = this.#thread(threadId);
    if (thread.active !== undefined) throw callErrors.invalidState("turn_active", "Stop the active turn before unloading the thread");
    if (thread.loaded) {
      const connection = await this.#agent();
      const result = await connection.client.threadUnsubscribe({ threadId: thread.nativeId }).catch((error: unknown) => {
        throw callErrorFromCodex(error, "thread");
      });
      if (result.status === "notLoaded") this.#runtimeMcp.delete(thread.nativeId);
    }
    thread.loaded = false;
    thread.unloaded = true;
    thread.thread = { ...thread.thread, status: "unloaded" };
    this.#emit({ type: "thread.upsert", thread: { id: threadId, status: "unloaded" } }, { threadId });
  }

  // Parking.

  canRelease(): boolean {
    if (this.#closed || this.#resuming.size !== 0) return false;
    const busy = [...this.#threads.values()].some((thread) => thread.active !== undefined || thread.pendingStart !== undefined);
    const pending = [...this.#requests.values()].some((request) => !request.resolved && request.reply !== undefined);
    const working = [...this.#tasks.values()].some((task) => task.running);
    return !busy && !pending && !working;
  }

  async release(): Promise<void> {
    this.#open();
    if (!this.canRelease()) throw callErrors.invalidState("release_vetoed", "Turns, requests or background terminals are still running");
    const connection = this.#connection;
    this.#connection = undefined;
    for (const thread of this.#threads.values()) thread.loaded = false;
    if (connection !== undefined) await (await connection.catch(() => undefined))?.close();
  }

  // Turns.

  startTurn(input: StartTurnInput): Promise<StartTurnResult> {
    this.#open();
    const prior = this.#turnKeys.get(input.clientTurnKey);
    if (prior !== undefined) return prior;
    const started = this.#startTurn(input);
    this.#turnKeys.set(input.clientTurnKey, started);
    started.catch(() => this.#turnKeys.delete(input.clientTurnKey));
    return started;
  }

  async #startTurn(input: StartTurnInput): Promise<StartTurnResult> {
    const thread = this.#thread(input.threadId);
    if (thread.unloaded) throw callErrors.invalidState("thread_unloaded", "Resume the thread first");
    if (input.intent === "queue") return { status: "unsupported", capability: "turns.queue" };
    if (input.intent !== "start" && input.intent !== "steer") return { status: "unsupported", capability: `turns.${input.intent}` };
    const connection = await this.#agent();
    await this.#ensureLoaded(connection, thread);
    const command = slashCommandOf(input.content);
    // A review takes text only, so `/review` with files or images stays a prompt.
    if (command?.name === REVIEW_COMMAND && command.rest.length === 0 && input.intent === "start") return this.#startReview(connection, thread, input, command.args);
    const userInput = (await this.#skillInput(connection, thread, input.content)) ?? (await this.#userInput(input.content));

    if (input.intent === "steer") {
      const active = thread.active;
      if (active === undefined || (input.expectedTurnId !== undefined && input.expectedTurnId !== active.id)) return { status: "prompt_required" };
      try {
        await connection.client.turnSteer({ threadId: thread.nativeId, expectedTurnId: active.nativeId, input: userInput });
      } catch (error) {
        // Codex already ended the turn (or another turn is active): the host must start a new turn.
        if (error instanceof JsonRpcError && /no active turn|expected active turn id/i.test(error.message)) return { status: "prompt_required" };
        throw callErrorFromCodex(error, "turn");
      }
      return { status: "accepted", turnId: active.id, accepted: "steered" };
    }

    // Codex's model catalogue defaults every model's summary to "none", so reasoning would arrive empty.
    // Ask for the user's own setting (config/read), "none" included, else "auto": some providers refuse "detailed".
    const summary = await connection.client.configRead({ cwd: thread.thread.cwd, includeLayers: false }).then(
      (read) => read.config.model_reasoning_summary ?? "auto",
      () => "auto" as const,
    );
    if (thread.active !== undefined || thread.pendingStart !== undefined) throw callErrors.invalidState("previous_turn_active", "A turn is still running on this thread");
    const policy = input.policy === undefined ? undefined : codexPolicy(input.policy);
    // A turn whose policy names no mode sends no approval settings, so the thread keeps its mode.
    if (input.policy !== undefined) thread.policy = keepingMode(input.policy, thread.policy);
    const model = typeof input.config?.["model"] === "string" ? input.config["model"] : undefined;
    const effort = typeof input.config?.["reasoningEffort"] === "string" ? input.config["reasoningEffort"] : this.#runtime.defaultEffort;
    if (model !== undefined) thread.model = model;
    const additionalContext: { [key: string]: { kind: "application" | "untrusted"; value: string; name?: string } } = {};
    const turnInstructions = joinInstructions([input.context?.system, input.context?.developer]);
    if (turnInstructions !== undefined) additionalContext["host.instructions"] = { kind: "application", value: turnInstructions };
    for (const synthetic of input.context?.synthetic ?? []) additionalContext[synthetic.key] = { kind: "untrusted", name: synthetic.key, value: synthetic.text };
    const marker = { clientTurnKey: input.clientTurnKey, ...(input.hostTag === undefined ? {} : { hostTag: input.hostTag }), answerNamesTurn: true };
    this.#expectHostTurn(thread, marker);
    const pending = thread.pendingStart;
    try {
      const response = await connection.client.turnStart({
        threadId: thread.nativeId,
        input: userInput,
        ...(model === undefined ? {} : { model }),
        ...(effort === undefined ? {} : { effort }),
        summary,
        ...(policy === undefined
          ? {}
          : {
              ...(policy.approvalPolicy === undefined ? {} : { approvalPolicy: policy.approvalPolicy }),
              ...(policy.approvalsReviewer === undefined ? {} : { approvalsReviewer: policy.approvalsReviewer }),
              ...(policy.sandboxPolicy === undefined ? {} : { sandboxPolicy: policy.sandboxPolicy }),
              ...(policy.permissions === undefined ? {} : { permissions: policy.permissions }),
              cwd: input.policy!.cwd,
            }),
        ...(Object.keys(additionalContext).length === 0 ? {} : { additionalContext }),
      });
      const known = this.#turnsByNative.get(response.turn.id);
      if (known !== undefined && known.origin === "provider_initiated") {
        // Codex had started a goal turn of its own and added the host's message to it.
        if (thread.pendingStart === pending) thread.pendingStart = undefined;
        return { status: "accepted", turnId: known.id, accepted: "steered" };
      }
      const turn = known ?? this.#beginTurn(thread, response.turn, true);
      // Codex keeps a turn's approval settings for later turns; its answer does not repeat them.
      if (policy !== undefined) this.#sentSettings(thread, policy);
      return { status: "accepted", turnId: turn.id, accepted: "started" };
    } catch (error) {
      if (thread.pendingStart === pending) thread.pendingStart = undefined;
      throw callErrorFromCodex(error, "thread");
    }
  }

  /** The input of a turn that names one of the thread's skills as a command: `$name` in the text and the `skill` item, as Codex documents. */
  async #skillInput(connection: CodexConnection, thread: ThreadState, content: readonly ContentBlock[]): Promise<UserInput[] | undefined> {
    const command = slashCommandOf(content);
    if (command === undefined) return undefined;
    // Codex could not list its skills: the text goes as the user wrote it.
    const skills = await codexSkills(connection.client, thread.thread.cwd).catch(() => []);
    const skill = skills.find((candidate) => candidate.name === command.name);
    if (skill === undefined) return undefined;
    return [
      { type: "text", text: command.args === "" ? `$${skill.name}` : `$${skill.name} ${command.args}`, text_elements: [] },
      { type: "skill", name: skill.name, path: skill.path },
      ...(command.rest.length === 0 ? [] : await this.#userInput(command.rest)),
    ];
  }

  /**
   * `/review`: Codex's own reviewer (`review/start`) on this thread, for the
   * uncommitted changes or what `args` describes. `review/start` takes no
   * settings, so the turn's mode, model and effort go first, through
   * `thread/settings/update`; a turn's own context has no place in a review.
   */
  async #startReview(connection: CodexConnection, thread: ThreadState, input: StartTurnInput, args: string): Promise<StartTurnResult> {
    if (thread.active !== undefined || thread.pendingStart !== undefined) throw callErrors.invalidState("previous_turn_active", "A turn is still running on this thread");
    const policy = input.policy === undefined ? undefined : codexPolicy(input.policy);
    const model = typeof input.config?.["model"] === "string" ? input.config["model"] : undefined;
    const effort = typeof input.config?.["reasoningEffort"] === "string" ? input.config["reasoningEffort"] : this.#runtime.defaultEffort;
    this.#expectHostTurn(thread, { clientTurnKey: input.clientTurnKey, ...(input.hostTag === undefined ? {} : { hostTag: input.hostTag }), answerNamesTurn: true });
    const pending = thread.pendingStart;
    try {
      const settings: ThreadSettingsUpdateParams = {
        threadId: thread.nativeId,
        ...(policy?.approvalPolicy === undefined ? {} : { approvalPolicy: policy.approvalPolicy }),
        ...(policy?.approvalsReviewer === undefined ? {} : { approvalsReviewer: policy.approvalsReviewer }),
        ...(policy?.sandboxPolicy === undefined ? {} : { sandboxPolicy: policy.sandboxPolicy }),
        ...(policy?.permissions === undefined ? {} : { permissions: policy.permissions }),
        ...(model === undefined ? {} : { model }),
        ...(effort === undefined ? {} : { effort }),
      };
      if (Object.keys(settings).length > 1) await connection.client.threadSettingsUpdate(settings);
      if (input.policy !== undefined) thread.policy = keepingMode(input.policy, thread.policy);
      if (policy !== undefined) this.#sentSettings(thread, policy);
      if (model !== undefined) thread.model = model;
      const started = await connection.client.reviewStart({ threadId: thread.nativeId, target: args === "" ? { type: "uncommittedChanges" } : { type: "custom", instructions: args }, delivery: "inline" });
      const turn = this.#turnsByNative.get(started.turn.id) ?? this.#beginTurn(thread, started.turn, true);
      return { status: "accepted", turnId: turn.id, accepted: "started" };
    } catch (error) {
      if (thread.pendingStart === pending) thread.pendingStart = undefined;
      throw callErrorFromCodex(error, "thread");
    }
  }

  async interruptTurn(input: InterruptTurnInput): Promise<void> {
    this.#open();
    const turn = this.#turnsById.get(input.turnId);
    if (turn === undefined || turn.settled) return;
    const thread = this.#thread(turn.threadId);
    const connection = await this.#agent();
    try {
      // Codex answers once the turn completed or aborted.
      await connection.client.turnInterrupt({ threadId: thread.nativeId, turnId: turn.nativeId });
    } catch (error) {
      // The turn already ended (another one may be running): nothing to stop.
      if (error instanceof JsonRpcError && /no active turn|expected active turn id/i.test(error.message)) return;
      // Stop must end the turn even when Codex cannot be asked: restart the runtime.
      await this.#restart();
      this.#settle(turn, "interrupted");
      return;
    }
    if (input.restartRuntime === true) {
      await turn.done;
      await this.#restart();
    }
  }

  // Requests.

  respond(input: RespondInput): Promise<RespondResult | void> {
    this.#open();
    const key = `${input.requestId}\u0000${input.responseKey}`;
    const prior = this.#responses.get(key);
    if (prior !== undefined) return prior;
    const pending = this.#requests.get(input.requestId);
    let outcome: Promise<RespondResult | void>;
    if (pending === undefined) outcome = Promise.reject(callErrors.notFound({ resource: "request", id: input.requestId }));
    else if (pending.resolved || (pending.inFlight !== undefined && pending.inFlight !== input.responseKey)) {
      outcome = Promise.reject(callErrors.invalidState("request_resolved", `Request ${input.requestId} was already answered`));
    } else {
      pending.inFlight = input.responseKey;
      outcome = this.#answer(pending, input);
      outcome.catch(() => {
        if (!pending.resolved) pending.inFlight = undefined;
      });
    }
    this.#responses.set(key, outcome);
    return outcome;
  }

  async #answer(pending: PendingRequest, input: RespondInput): Promise<RespondResult | void> {
    const request = pending.request;
    if (request.response.mode === "message") {
      // Codex reads the answer from the next user message; the host sends it as a normal turn.
      const text = this.#answerText(request, input);
      this.#resolve(pending, "resolved");
      return { followUpPrompt: [{ type: "text", text }] };
    }
    if (input.optionId !== undefined && !(request.options ?? []).some((option) => option.optionId === input.optionId)) {
      throw callErrors.validation([{ message: `no option ${input.optionId}`, path: ["optionId"] }]);
    }
    if (request.kind === "mcp_elicitation" && !request.questions?.length && input.optionId === undefined) {
      throw callErrors.validation([{ message: "an MCP confirmation requires an explicit option", path: ["optionId"] }]);
    }
    if (input.optionId === undefined && input.answers === undefined) throw callErrors.validation([{ message: "respond needs optionId or answers", path: [] }]);
    pending.reply!(input);
    this.#resolve(pending, "resolved");
  }

  #answerText(request: Request, input: RespondInput): string {
    const lines: string[] = [];
    for (const question of request.questions ?? []) {
      const answer = input.answers?.[question.id];
      const chosen = [...(answer?.optionIds ?? []), ...(answer?.text === undefined ? [] : [answer.text])];
      lines.push(`${question.prompt}\n${chosen.length === 0 ? "(no answer)" : chosen.join(", ")}`);
    }
    if (input.custom !== undefined) lines.push(input.custom);
    return lines.join("\n\n");
  }

  #resolve(pending: PendingRequest, status: "resolved" | "cancelled" | "expired"): void {
    if (pending.resolved) return;
    pending.resolved = true;
    this.#emit({ type: "request.upsert", request: { id: pending.request.id, status } }, { threadId: pending.threadId, ...(pending.turnId === undefined ? {} : { turnId: pending.turnId }) });
  }

  // Background terminals and subagents.

  async #refreshTerminals(threadId: string): Promise<Array<{ task: TaskInfo; processId: string }>> {
    const thread = this.#thread(threadId);
    const connection = await this.#agent();
    // An unsubscribed runtime can still own terminals. Observe their exit without resuming it.
    if (!thread.unloaded) await this.#ensureLoaded(connection, thread);
    const listed: Array<{ task: TaskInfo; processId: string }> = [];
    let cursor: string | undefined;
    do {
      const page = await connection.client.threadBackgroundTerminalsList({ threadId: thread.nativeId, ...(cursor === undefined ? {} : { cursor }) }).catch((error: unknown) => {
        throw callErrorFromCodex(error, "thread");
      });
      for (const terminal of page.data) {
        const id = taskIdFor(threadId, terminal.processId);
        listed.push({ processId: terminal.processId, task: { id, kind: "terminal", status: "running", title: terminal.command, threadId, command: [terminal.command], cwd: terminal.cwd } });
      }
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);
    for (const [, task] of this.#tasks) if (task.threadId === threadId) task.running = false;
    for (const entry of listed) this.#tasks.set(entry.task.id, { processId: entry.processId, threadId, title: entry.task.title ?? "", running: true });
    return listed;
  }

  #emitBackground(): void {
    const tasks = [...this.#tasks.entries()]
      .filter(([, task]) => task.running)
      .map(([id, task]) => ({ id, kind: "terminal" as const, status: "running" as const, title: task.title, threadId: task.threadId }));
    this.#emit({ type: "background.updated", tasks });
  }

  /** Background terminals, MCP apps and the subagent stop exist on every Codex session, so they are plain members. */
  backgroundTasks: NonNullable<Session["backgroundTasks"]> = {
    list: async (threadId) => {
      this.#open();
      return (await this.#refreshTerminals(threadId)).map((entry) => entry.task);
    },
    stop: async (input) => {
      this.#open();
      const thread = this.#thread(input.threadId);
      let task = this.#tasks.get(input.taskId);
      if (task === undefined) {
        await this.#refreshTerminals(input.threadId);
        task = this.#tasks.get(input.taskId);
      }
      if (task === undefined) throw callErrors.notFound({ resource: "background task", id: input.taskId });
      const connection = await this.#agent();
      const result = await connection.client.threadBackgroundTerminalsTerminate({ threadId: thread.nativeId, processId: task.processId }).catch((error: unknown) => {
        throw callErrorFromCodex(error, "background task");
      });
      if (!result.terminated) throw callErrors.notFound({ resource: "background task", id: input.taskId, message: "Codex has no running terminal with that id" });
      task.running = false;
      this.#emitBackground();
    },
    await: async (input) => {
      this.#open();
      const running = new Set((await this.#refreshTerminals(input.threadId)).map((entry) => entry.task.id));
      return { matched: input.taskIds.filter((taskId) => running.has(taskId)) };
    },
  };

  async stopSubagent(input: { subagentId: string; requestedAt?: string }): Promise<SubagentOutcome | void> {
    this.#open();
    const subagent = this.#subagents.get(input.subagentId);
    if (subagent === undefined) throw callErrors.notFound({ resource: "subagent", id: input.subagentId });
    if (subagent.activeChildTurn === undefined) return { status: subagent.status };
    const connection = await this.#agent();
    await connection.client.turnInterrupt({ threadId: subagent.childNativeId, turnId: subagent.activeChildTurn }).catch((error: unknown) => {
      if (error instanceof JsonRpcError && /no active turn/i.test(error.message)) return;
      throw callErrorFromCodex(error, "subagent");
    });
    return { status: "interrupted" };
  }

  mcpApps: NonNullable<Session["mcpApps"]> = {
    listTools: async (threadId, server) => {
      this.#open();
      const thread = this.#thread(threadId);
      const connection = await this.#agent();
      await this.#ensureLoaded(connection, thread);
      const listed = await connection.client.mcpServerStatusList({ threadId: thread.nativeId, serverName: server }).catch((error: unknown) => {
        throw callErrorFromCodex(error, "MCP server");
      });
      const status = listed.data.find((entry) => entry.name === server);
      if (status === undefined) throw callErrors.notFound({ resource: "MCP server", id: server });
      return Object.values(status.tools).map((tool): McpTool => ({
        name: tool.name,
        ...(tool.title === null || tool.title === undefined ? {} : { title: tool.title }),
        ...(tool.description === null || tool.description === undefined ? {} : { description: tool.description }),
        ...(isObject(tool.inputSchema) ? { inputSchema: tool.inputSchema } : {}),
        ...(isObject(tool.outputSchema) ? { outputSchema: tool.outputSchema } : {}),
        ...(isObject(tool.annotations) ? { annotations: tool.annotations } : {}),
      }));
    },
    callTool: async (threadId, server, tool, args) => {
      this.#open();
      const thread = this.#thread(threadId);
      const connection = await this.#agent();
      await this.#ensureLoaded(connection, thread);
      const result = await connection.client.mcpServerToolCall({ threadId: thread.nativeId, server, tool, arguments: args }).catch((error: unknown) => {
        throw callErrorFromCodex(error, "MCP tool");
      });
      const mapped: McpCallResult = { content: result.content };
      if (result.structuredContent !== undefined && result.structuredContent !== null) mapped.structuredContent = result.structuredContent;
      if (result.isError !== undefined && result.isError !== null) mapped.isError = result.isError;
      return mapped;
    },
    readResource: async (threadId, server, uri) => {
      this.#open();
      const thread = this.#thread(threadId);
      const connection = await this.#agent();
      await this.#ensureLoaded(connection, thread);
      const result = await connection.client.mcpServerResourceRead({ threadId: thread.nativeId, server, uri }).catch((error: unknown) => {
        throw callErrorFromCodex(error, "MCP resource");
      });
      const contents: McpResourceContents = { contents: result.contents };
      return contents;
    },
  };

  // Config.

  async planConfigChange(input: PlanConfigChangeInput): Promise<ConfigChangePlan> {
    this.#thread(input.threadId);
    const unknown = Object.keys(input.changes).filter((key) => key !== "model" && key !== "reasoningEffort");
    if (unknown.length > 0) return { type: "reject", reason: `Codex has no session option ${unknown.join(", ")}` };
    // Codex takes the model and effort on every turn/start.
    return { type: "apply_next_turn" };
  }

  contextWindow(model: string): number | undefined {
    return this.#contextWindows.get(model);
  }

  canReuseContextUsage(previousModel: string, nextModel: string): boolean {
    return previousModel === nextModel;
  }

  async uploadFeedback(input: { threadId: string; reason?: string }): Promise<{ feedbackId: string }> {
    this.#open();
    const thread = this.#thread(input.threadId);
    const connection = await this.#agent();
    const uploaded = await connection.client
      .feedbackUpload({ classification: "other", threadId: thread.nativeId, includeLogs: false, ...(input.reason === undefined ? {} : { reason: input.reason }) })
      .catch((error: unknown) => {
        throw callErrorFromCodex(error, "thread");
      });
    // Codex files an upload under the conversation id it reports back.
    return { feedbackId: uploaded.threadId };
  }

  // Extensions.

  async ext(ns: string, method: string, params: unknown): Promise<unknown> {
    this.#open();
    if (!(CODEX_EXTENSIONS as readonly string[]).includes(ns)) throw callErrors.unsupported(`extensions.${ns}`);
    const args = isObject(params) ? params : {};
    const threadId = typeof args["threadId"] === "string" ? args["threadId"] : undefined;
    if (threadId === undefined) throw callErrors.validation([{ message: `${ns}.${method} needs a threadId`, path: ["threadId"] }]);
    const thread = this.#thread(threadId);
    const connection = await this.#agent();
    const storedRead = (ns === "codex.readState" && method === "read") || ((ns === "ari.goal" || ns === "codex.goal") && method === "get");
    if (!thread.unloaded || !storedRead) await this.#ensureLoaded(connection, thread);
    const failed = (what: string) => (error: unknown) => {
      throw callErrorFromCodex(error, what);
    };
    if (ns === "ari.goal" || ns === "codex.goal") {
      let goal: ThreadGoal | null | undefined;
      // A goal notification that arrived meanwhile is newer than the call's answer.
      const seq = thread.goalSeq;
      if (method === "get") goal = (await connection.client.threadGoalGet({ threadId: thread.nativeId }).catch(failed("goal"))).goal;
      else if (method === "set") {
        const objective = typeof args["objective"] === "string" ? args["objective"] : undefined;
        if (ns === "ari.goal" && objective === undefined) throw callErrors.validation([{ message: "ari.goal set needs an objective", path: ["objective"] }]);
        const status = ns === "ari.goal" ? "active" : typeof args["status"] === "string" ? (args["status"] as ThreadGoal["status"]) : undefined;
        // An active goal opens a run. Codex counts a running turn toward the goal (ext/goal/src/runtime.rs:223–239), so that turn leads the run.
        if (status === "active") {
          const current = thread.active;
          thread.goalRun = current === undefined ? { open: true, hostTag: undefined, rootTurnId: undefined, turnIds: [] } : { open: true, hostTag: current.hostTag, rootTurnId: current.id, turnIds: [current.id] };
        }
        goal = (
          await connection.client
            .threadGoalSet({
              threadId: thread.nativeId,
              ...(objective === undefined ? {} : { objective }),
              ...(status === undefined ? {} : { status }),
              ...(ns === "codex.goal" && "tokenBudget" in args ? { tokenBudget: args["tokenBudget"] as number | null } : {}),
            })
            .catch(failed("goal"))
        ).goal;
        if (thread.goalSeq === seq) thread.goal = goal ?? undefined;
        // The goal as set: the turns Codex starts for it are reported by x:ari.goal.updated.
        if (goal !== null && goal !== undefined && ns === "ari.goal") return { ...this.#ariGoal(thread, goal), turnIds: [] };
      } else if (method === "clear") {
        const cleared = await connection.client.threadGoalClear({ threadId: thread.nativeId }).catch(failed("goal"));
        if (thread.goalSeq === seq) {
          thread.goal = undefined;
          thread.goalRun = undefined;
        }
        return ns === "codex.goal" ? { cleared: cleared.cleared } : null;
      } else throw callErrors.notFound({ resource: "extension method", id: `${ns}.${method}` });
      if (goal === null || goal === undefined) return null;
      return ns === "ari.goal" ? this.#ariGoal(thread, goal) : this.#codexGoal(thread, goal);
    }
    if (ns === "codex.review") {
      if (method !== "start") throw callErrors.notFound({ resource: "extension method", id: `${ns}.${method}` });
      if (!isObject(args["target"])) throw callErrors.validation([{ message: "codex.review start needs a target", path: ["target"] }]);
      if (thread.active !== undefined) throw callErrors.invalidState("previous_turn_active", "A turn is still running on this thread");
      this.#expectHostTurn(thread, { answerNamesTurn: true });
      try {
        const started = await connection.client.reviewStart({ threadId: thread.nativeId, target: args["target"] as never, delivery: "inline" });
        const turn = this.#turnsByNative.get(started.turn.id) ?? this.#beginTurn(thread, started.turn, true);
        return { threadId: thread.thread.id, turnId: turn.id };
      } catch (error) {
        thread.pendingStart = undefined;
        throw callErrorFromCodex(error, "thread");
      }
    }
    if (ns === "codex.readState") {
      if (method === "read") {
        const read = await connection.client.threadRead({ threadId: thread.nativeId, includeTurns: false }).catch(failed("thread"));
        return this.#readState(thread, read.readState);
      }
      if (method === "update") {
        const operation = args["operation"];
        if ((operation !== "read" && operation !== "unread") || typeof args["expectedRevision"] !== "string") {
          throw callErrors.validation([{ message: "codex.readState update needs expectedRevision and an operation of read or unread", path: ["operation"] }]);
        }
        const updated = await connection.client
          .threadReadStateUpdate({ threadId: thread.nativeId, expectedRevision: args["expectedRevision"], operation: { type: operation } })
          .catch(failed("thread"));
        return this.#readState(thread, updated.readState);
      }
      throw callErrors.notFound({ resource: "extension method", id: `${ns}.${method}` });
    }
    // codex.memory
    if (method !== "read") throw callErrors.notFound({ resource: "extension method", id: `${ns}.${method}` });
    const memory = await connection.client.threadMemoryRead({ threadId: thread.nativeId }).catch(failed("thread"));
    return { threadId: thread.thread.id, summary: memory.summary ?? null };
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    const connection = this.#connection;
    this.#connection = undefined;
    if (connection !== undefined) await (await connection.catch(() => undefined))?.close();
    for (const thread of this.#threads.values()) if (thread.active !== undefined) this.#settle(thread.active, "interrupted");
    for (const pending of this.#requests.values()) {
      if (pending.resolved || pending.reply === undefined) continue;
      pending.abandon();
      this.#resolve(pending, "expired");
    }
    this.#emit({ type: "session.state", state: "stopped" });
    this.#sequencer.close();
  }

  // Internals: connection.

  #open(): void {
    if (this.#closed) throw callErrors.invalidState("session_closed");
  }

  #agent(): Promise<CodexConnection> {
    this.#connection ??= this.#spawn().catch((error: unknown) => {
      this.#connection = undefined;
      throw error;
    });
    return this.#connection;
  }

  async #spawn(): Promise<CodexConnection> {
    let connection: CodexConnection | undefined;
    const spawn = await this.#runtime.spawnRequest();
    connection = await CodexConnection.start(this.#runtime.host, {
      spawn,
      // The driver never uses the aggregated turn diff: file changes carry their own diffs.
      optOutNotificationMethods: ["turn/diff/updated"],
      handshakeTimeoutMs: this.#input.handshakeTimeoutMs ?? 120_000,
      handlers: {
        onNotification: (method, params) => this.#onNotification(method, params),
        onRequest: (method, params, context) => this.#onRequest(method, params, context),
        onExit: (_exit, byDriver) => this.#onExit(connection, byDriver),
      },
    });
    this.#current = connection;
    this.#runtimeMcp.clear();
    await this.#runtime.signIn(connection);
    return connection;
  }

  async #restart(): Promise<void> {
    const connection = this.#connection;
    this.#connection = undefined;
    for (const thread of this.#threads.values()) thread.loaded = false;
    if (connection !== undefined) await (await connection.catch(() => undefined))?.close();
  }

  /** Loads a thread into the current process when a release, a restart or a crash dropped it. */
  async #ensureLoaded(connection: CodexConnection, thread: ThreadState): Promise<void> {
    if (thread.unloaded) throw callErrors.invalidState("thread_unloaded", "Resume the thread first");
    if (thread.loaded) return;
    if (this.#resuming.has(thread.nativeId)) throw callErrors.invalidState("thread_resuming", "A resume of this thread is already in progress");
    this.#resuming.add(thread.nativeId);
    try {
      const resumed = await this.#resumeNative(connection, thread.nativeId, thread.thread.id, thread.policy, thread.launch, undefined);
      thread.loaded = true;
      thread.reported = resumed.settings;
      this.#refreshMode(thread);
    } catch (error) {
      throw callErrorFromCodex(error, "native session");
    } finally {
      this.#resuming.delete(thread.nativeId);
    }
  }

  async #resumeNative(
    connection: CodexConnection,
    nativeId: string,
    threadId: string,
    policyInput: RuntimePolicy | undefined,
    launch: LaunchContext | undefined,
    config: { [key: string]: unknown } | undefined,
  ): Promise<{ nativeId: string; cwd: string; model: string; instructions: string | undefined; settings: CodexApprovalSettings }> {
    const policy = policyInput === undefined ? undefined : codexPolicy(policyInput);
    const instructions = joinInstructions([...(launch?.appendSystemPrompt ?? []), ...(launch?.developerPrompt ?? [])]);
    // The thread id is known here, so the host's tool server for it, when the host has one, can be passed under the name the host chose.
    const hostServer = await hostToolServerFor(this.#runtime.host, threadId, { transport: "http" });
    // Only launch servers can opt in, not a per-thread server supplied on resume.
    const hostServers = hostServer === undefined ? [] : [{ ...hostServer.config, name: hostServer.name, autoApproveTools: false }];
    const mcp = mcpServerConfig([...(launch?.mcpServers ?? []), ...hostServers]);
    // Unsubscribe detaches the client. A surviving runtime can accept thread/resume
    // but ignore every override (thread_processor.rs:4900–4955).
    const previous = this.#runtimeMcp.get(nativeId);
    if (previous !== undefined && (JSON.stringify(previous) !== JSON.stringify(mcp)
      || JSON.stringify(launchShape(this.#threads.get(threadId)?.launch)) !== JSON.stringify(launchShape(launch)))) {
      let cursor: string | undefined;
      do {
        const page = await connection.client.threadLoadedList(cursor === undefined ? {} : { cursor });
        if (page.data.includes(nativeId)) {
          throw callErrors.invalidState("thread_loaded", "Codex still has the previous launch loaded. When the session is idle, call release() and resume with the new launch.");
        }
        cursor = page.nextCursor ?? undefined;
      } while (cursor !== undefined);
    }
    const model = typeof config?.["model"] === "string" ? config["model"] : undefined;
    const resumed = await connection.client.threadResume({
      threadId: nativeId,
      excludeTurns: true,
      ...(policy === undefined
        ? {}
        : {
            ...(policy.approvalPolicy === undefined ? {} : { approvalPolicy: policy.approvalPolicy }),
            ...(policy.approvalsReviewer === undefined ? {} : { approvalsReviewer: policy.approvalsReviewer }),
            ...(policy.sandbox === undefined ? {} : { sandbox: policy.sandbox }),
            ...(policy.permissions === undefined ? {} : { permissions: policy.permissions }),
          }),
      ...(policyInput?.cwd === undefined || policyInput.cwd === "" ? {} : { cwd: policyInput.cwd }),
      ...(model === undefined ? {} : { model }),
      ...(instructions === undefined ? {} : { developerInstructions: instructions }),
      config: mcp,
    });
    this.#runtimeMcp.set(resumed.thread.id, mcp);
    return { nativeId: resumed.thread.id, cwd: resumed.cwd, model: resumed.model, instructions, settings: approvalSettings(resumed) };
  }

  async #nativeTurns(connection: CodexConnection, nativeThreadId: string): Promise<CodexTurn[]> {
    const turns: CodexTurn[] = [];
    let cursor: string | undefined;
    do {
      const page = await connection.client
        .threadTurnsList({ threadId: nativeThreadId, itemsView: "full", sortDirection: "asc", ...(cursor === undefined ? {} : { cursor }) })
        .catch((error: unknown) => {
          throw callErrorFromCodex(error, "thread");
        });
      turns.push(...page.data);
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);
    return turns;
  }

  /** Replays a resumed thread's stored turns (unless `quiet`) and re-raises its async questions that no later user message answered. */
  async #replayHistory(connection: CodexConnection, thread: ThreadState, quiet: boolean): Promise<void> {
    const turns = await this.#nativeTurns(connection, thread.nativeId);
    thread.turnOrder.splice(0, thread.turnOrder.length, ...turns.map((turn) => turn.id));
    const children = quiet ? { items: [], subagents: [] } : await this.#historyChildren(connection, thread, turns);
    const openQuestions: Array<{ turn: CodexTurn; item: Extract<ThreadItem, { type: "agentMessage" }> }> = [];
    for (const turn of turns) {
      const turnId = turnIdFor(thread.thread.id, turn.id);
      if (!quiet && !this.#turnsByNative.has(turn.id)) {
        const envelope = { threadId: thread.thread.id, turnId };
        const status = turnStatusFromCodex(turn.status);
        const startedAt = isoFromSeconds(turn.startedAt);
        const completedAt = isoFromSeconds(turn.completedAt);
        this.#emit(
          {
            type: "turn.upsert",
            turn: {
              id: turnId,
              threadId: thread.thread.id,
              native: strongRef(turn.id),
              origin: "user",
              status,
              ...(startedAt === undefined ? {} : { startedAt }),
              ...(completedAt === undefined ? {} : { completedAt }),
            },
          },
          envelope,
        );
        for (const subagent of children.subagents) if (subagent.parentTurnId === turnId) this.#emit({ type: "subagent.upsert", subagent }, envelope);
        for (const item of this.#turnItems(turn, turnId, children.items)) this.#emit({ type: "item.upsert", item }, envelope);
      }
      for (const item of turn.items) {
        if (item.type === "userMessage") openQuestions.length = 0;
        if (item.type === "agentMessage" && item.delivery === "async" && (item.questions?.length ?? 0) > 0) openQuestions.push({ turn, item });
      }
    }
    for (const { turn, item } of openQuestions) this.#asyncQuestion(thread, turnIdFor(thread.thread.id, turn.id), item);
  }

  /**
   * The children's side of a thread's history: every child agent a
   * spawnAgent call in `turns` started, and every child of theirs, read from
   * each child's own thread and placed by child scopes as live events place
   * them. Each child item's `turnId` is the turn of its outermost spawn call.
   */
  async #historyChildren(connection: CodexConnection, thread: ThreadState, turns: readonly CodexTurn[]): Promise<{ items: Item[]; subagents: Subagent[] }> {
    const items = new Map<string, Item>();
    const subagents = new Map<string, Subagent>();
    const scopes = new ChildScopes({
      emit: (body) => {
        if (body.type === "item.upsert") items.set(body.item.id, { ...items.get(body.item.id), ...body.item } as Item);
        else if (body.type === "subagent.upsert") subagents.set(body.subagent.id, { ...subagents.get(body.subagent.id), ...body.subagent } as Subagent);
      },
    });
    const read = async (parentScope: TurnPlace | ChildScope, spawn: Extract<ThreadItem, { type: "collabAgentToolCall" }>, spawnItemId: string): Promise<void> => {
      for (const childNativeId of spawn.receiverThreadIds) {
        // A child whose thread Codex cannot list (it never started, or its rollout is gone) adds nothing; the parent's history stands without it.
        const childTurns = await this.#nativeTurns(connection, childNativeId).catch(() => undefined);
        if (childTurns === undefined) continue;
        const subagentId = subagentIdFor(thread.thread.id, childNativeId);
        const scope = scopes.open({ parentScope, spawnItemId, nativeChildKey: childNativeId, subagent: { id: subagentId, native: strongRef(childNativeId), status: "running" } });
        for (const childTurn of childTurns) {
          for (const native of childTurn.items) {
            if (!childTranscriptItem(native)) continue;
            const item = this.#childItem(subagentId, childTurn.id, native);
            scopes.place(scope, { type: "item.upsert", item });
            if (native.type === "collabAgentToolCall" && native.tool === "spawnAgent") await read(scope, native, item.id);
          }
        }
        const last = childTurns.at(-1);
        if (last !== undefined && last.status !== "inProgress") scopes.settle(scope, { status: turnStatusFromCodex(last.status) });
      }
    };
    for (const turn of turns) {
      const turnId = turnIdFor(thread.thread.id, turn.id);
      for (const native of turn.items) {
        if (native.type === "collabAgentToolCall" && native.tool === "spawnAgent") await read({ threadId: thread.thread.id, turnId }, native, itemIdFor(turnId, native.id));
      }
    }
    return { items: [...items.values()], subagents: [...subagents.values()] };
  }

  /** A turn's items from history in tree order: its own, each child's right after the spawnAgent call that started it. */
  #turnItems(turn: CodexTurn, turnId: string, childItems: readonly Item[]): Item[] {
    const own = turn.items.filter((item) => item.type !== "subAgentActivity").map((item) => itemFromCodex(item, this.#itemContext(turnId)));
    return treeOrder([...own, ...childItems.filter((item) => item.turnId === turnId)]);
  }

  /** A child agent's item. Its id is scoped by its subagent and native turn, apart from the parent's; its scope places it. */
  #childItem(subagentId: string, childTurnId: string, native: ThreadItem, status?: Item["status"]): Item {
    return itemFromCodex(native, this.#itemContext(`${subagentId}/${childTurnId}`), status);
  }

  // Internals: threads and turns.

  #thread(threadId: string): ThreadState {
    const thread = this.#threads.get(threadId);
    if (thread === undefined) throw callErrors.notFound({ resource: "thread", id: threadId });
    return thread;
  }

  #nativeTurnId(thread: ThreadState, turnId: string): string {
    const turn = this.#turnsById.get(turnId);
    if (turn !== undefined && turn.threadId === thread.thread.id) return turn.nativeId;
    const native = thread.turnOrder.find((candidate) => turnIdFor(thread.thread.id, candidate) === turnId);
    if (native !== undefined) return native;
    throw callErrors.notFound({ resource: "turn", id: turnId });
  }

  #register(
    nativeId: string,
    cwd: string,
    policy: RuntimePolicy,
    reported: CodexApprovalSettings | undefined,
    model: string | undefined,
    launch: LaunchContext | undefined,
    instructions: string | undefined,
    title?: string,
    forkedFrom?: Thread["forkedFrom"],
  ): Thread {
    const id = threadIdFor(nativeId);
    const existing = this.#threads.get(id);
    const thread: Thread = {
      id,
      native: strongRef(nativeId),
      cwd,
      status: "idle",
      handle: nativeId,
      identityVersion: 1,
      ...(title === undefined ? {} : { title }),
      ...(forkedFrom === undefined ? {} : { forkedFrom }),
      effectiveMode: codexEffectiveMode(policy, reported),
    };
    if (existing !== undefined) {
      existing.thread = thread;
      existing.loaded = true;
      existing.unloaded = false;
      existing.history = false;
      existing.policy = policy;
      existing.launch = launch;
      existing.instructions = instructions;
      existing.reported = reported;
      if (model !== undefined) existing.model = model;
    } else {
      this.#threads.set(id, {
        thread,
        nativeId,
        policy,
        reported,
        model,
        launch,
        instructions,
        active: undefined,
        pendingStart: undefined,
        loaded: true,
        unloaded: false,
        history: false,
        goal: undefined,
        goalSeq: 0,
        goalRun: undefined,
        turnOrder: [],
      });
    }
    this.#threadsByNative.set(nativeId, id);
    this.#emit({ type: "thread.upsert", thread }, { threadId: id });
    return thread;
  }

  /** Marks the next turn Codex starts on `thread` as one the host asked for, and returns a promise that settles when that turn ends. */
  #expectHostTurn(thread: ThreadState, host: { clientTurnKey?: string; hostTag?: string; answerNamesTurn: boolean }): Promise<void> {
    let settled: () => void = () => undefined;
    const done = new Promise<void>((resolve) => {
      settled = resolve;
    });
    thread.pendingStart = { ...host, settled };
    return done;
  }

  #itemContext(turnId: string): { turnId: string; emitDiffs: boolean; maxToolOutputBytes?: number; maxDiffBytes?: number } {
    const limits = this.#input.payloadLimits;
    return {
      turnId,
      emitDiffs: this.#emitDiffs,
      ...(limits?.maxToolOutputBytes === undefined ? {} : { maxToolOutputBytes: limits.maxToolOutputBytes }),
      ...(limits?.maxDiffBytes === undefined ? {} : { maxDiffBytes: limits.maxDiffBytes }),
    };
  }

  /**
   * Starts an ARI turn for a native turn of `thread`: the host's, or one Codex
   * started on its own. `named` is true when the host request's answer named
   * this turn. A `turn/started` that arrives while the host's request awaits
   * its answer is the host's turn only when no goal is active: Codex starts
   * turns on its own only for a goal.
   */
  #beginTurn(thread: ThreadState, native: CodexTurn, named = false): TurnState {
    const id = turnIdFor(thread.thread.id, native.id);
    const pending = thread.pendingStart;
    const autonomous = pending === undefined || (!named && pending.answerNamesTurn && thread.goal?.status === "active");
    const host = autonomous ? undefined : pending;
    if (host !== undefined) thread.pendingStart = undefined;
    const origin: "user" | "provider_initiated" = autonomous ? "provider_initiated" : "user";
    let hostTag = host?.hostTag;
    let parentTurnId: string | undefined;
    const run = thread.goalRun?.open === true ? thread.goalRun : undefined;
    if (autonomous) {
      if (run !== undefined) {
        hostTag = run.hostTag;
        parentTurnId = run.rootTurnId;
        run.rootTurnId ??= id;
        run.turnIds.push(id);
      }
    } else if (thread.goal?.status === "active") {
      // A host turn on a thread whose goal is active joins the open goal run, or opens one.
      if (run === undefined) thread.goalRun = { open: true, hostTag, rootTurnId: id, turnIds: [id] };
      else {
        run.rootTurnId ??= id;
        run.hostTag ??= hostTag;
        run.turnIds.push(id);
      }
    }
    let finish: () => void = () => undefined;
    const done = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const settled = host?.settled;
    const turn: TurnState = {
      id,
      nativeId: native.id,
      threadId: thread.thread.id,
      origin,
      hostTag,
      openItems: new Map(),
      fileChanges: new Map(),
      todoOpen: false,
      settled: false,
      lastError: undefined,
      retries: 0,
      done,
      finish: () => {
        finish();
        settled?.();
      },
    };
    this.#turnsByNative.set(native.id, turn);
    this.#turnsById.set(id, turn);
    if (!thread.turnOrder.includes(native.id)) thread.turnOrder.push(native.id);
    thread.active = turn;
    const startedAt = isoFromSeconds(native.startedAt);
    this.#emit(
      {
        type: "turn.upsert",
        turn: {
          id,
          threadId: thread.thread.id,
          native: strongRef(native.id),
          origin,
          status: "running",
          ...(host?.clientTurnKey === undefined ? {} : { clientTurnKey: host.clientTurnKey }),
          ...(hostTag === undefined ? {} : { hostTag }),
          ...(parentTurnId === undefined ? {} : { parentTurnId }),
          ...(startedAt === undefined ? {} : { startedAt }),
          ...(thread.model === undefined ? {} : { model: thread.model }),
        },
      },
      this.#envelope(turn),
    );
    if (thread.goalRun !== undefined && thread.goal !== undefined && thread.goalRun.turnIds.includes(id)) this.#emitGoal(thread);
    return turn;
  }

  #envelope(turn: TurnState): { threadId: string; turnId: string; hostTag?: string } {
    return { threadId: turn.threadId, turnId: turn.id, ...(turn.hostTag === undefined ? {} : { hostTag: turn.hostTag }) };
  }

  /** Ends a turn: settles what it left open, cancels its live requests, then emits its status and its one `turn.terminal`. */
  #settle(turn: TurnState, status: "completed" | "interrupted" | "failed", failure?: import("../../generated/errors.ts").Failure): void {
    const thread = this.#threads.get(turn.threadId);
    if (thread?.active === turn) thread.active = undefined;
    if (turn.settled) return;
    turn.settled = true;
    const envelope = this.#envelope(turn);
    const itemStatus = status === "completed" ? "completed" : status;
    for (const item of turn.openItems.values()) this.#emit({ type: "item.upsert", item: { id: item.id, status: itemStatus } }, envelope);
    turn.openItems.clear();
    for (const pending of this.#requests.values()) {
      if (pending.turnId !== turn.id || pending.resolved || pending.reply === undefined) continue;
      pending.abandon();
      this.#resolve(pending, "cancelled");
    }
    this.#emit({ type: "turn.upsert", turn: { id: turn.id, status, completedAt: new Date().toISOString(), ...(failure === undefined ? {} : { failure }) } }, envelope);
    this.#emit({ type: "turn.terminal", turnId: turn.id, status, ...(failure === undefined ? {} : { failure }), threadDisposition: "reusable" }, envelope);
    turn.finish();
  }

  // Internals: notifications.

  #onNotification(method: string, params: unknown): void {
    if (!isObject(params)) return;
    const threadKey = typeof params["threadId"] === "string" ? params["threadId"] : undefined;
    const threadId = threadKey === undefined ? undefined : this.#threadsByNative.get(threadKey);
    const thread = threadId === undefined ? undefined : this.#threads.get(threadId);
    switch (method) {
      case "thread/started": {
        const native = params["thread"] as { id: string; parentThreadId?: string | null; agentNickname?: string | null };
        const parentNative = native.parentThreadId ?? undefined;
        if (parentNative === undefined) return;
        // A child agent's thread, announced before any call names it: its first frames wait in its scope for that call instead of being lost.
        const parentThread = this.#threads.get(this.#threadsByNative.get(parentNative) ?? "");
        const parentChild = this.#subagentsByChild.get(parentNative);
        const name = native.agentNickname ?? undefined;
        if (parentThread !== undefined) this.#announce(parentThread.thread.id, parentThread.active === undefined ? { threadId: parentThread.thread.id } : this.#envelope(parentThread.active), native.id, name);
        else if (parentChild !== undefined) this.#announce(parentChild.parentThreadId, parentChild.scope, native.id, name);
        return;
      }
      case "turn/started": {
        const native = params["turn"] as CodexTurn;
        if (thread === undefined) {
          const subagent = threadKey === undefined ? undefined : this.#subagentsByChild.get(threadKey);
          if (subagent !== undefined) subagent.activeChildTurn = native.id;
          return;
        }
        if (this.#turnsByNative.has(native.id)) return;
        this.#beginTurn(thread, native);
        return;
      }
      case "turn/completed": {
        const native = params["turn"] as CodexTurn;
        if (thread === undefined) {
          const subagent = threadKey === undefined ? undefined : this.#subagentsByChild.get(threadKey);
          if (subagent !== undefined) {
            for (const item of native.items) this.#childItemEvent(subagent, native.id, item, false);
            const status = turnStatusFromCodex(native.status);
            this.#closeChildItems(subagent, native.id, status);
            subagent.activeChildTurn = undefined;
            if (native.status === "inProgress") this.#subagentStatus(subagent, "running");
            else {
              // The child's turn ended: its scope settles. More input starts another turn in the same scope.
              subagent.status = native.status;
              this.#children.settle(subagent.scope, { status });
            }
          }
          return;
        }
        const turn = this.#turnsByNative.get(native.id) ?? this.#beginTurn(thread, native);
        for (const item of native.items) this.#itemCompleted(turn, item);
        const status = turnStatusFromCodex(native.status);
        if (status === "failed") this.#settle(turn, "failed", failureFromCodex(native.error ?? turn.lastError, this.#resetAt()));
        else if (status === "interrupted") this.#settle(turn, "interrupted");
        else this.#settle(turn, "completed");
        void this.#afterTurn(turn.threadId);
        return;
      }
      case "item/started":
      case "item/completed": {
        const turn = this.#turnsByNative.get(params["turnId"] as string);
        const item = params["item"] as ThreadItem;
        // A child agent's item: its frames carry the child's thread and turn ids.
        const child = thread === undefined && threadKey !== undefined ? this.#subagentsByChild.get(threadKey) : undefined;
        if (child !== undefined) {
          const childTurnId = params["turnId"] as string;
          this.#childItemEvent(child, childTurnId, item, method === "item/started");
          // The child's own collab calls announce and link its children, one level down: their spawn call is the child's item.
          if (item.type === "subAgentActivity" || item.type === "collabAgentToolCall") this.#collabItem(child.parentThreadId, child.scope, item, this.#childItem(child.id, childTurnId, item).id);
          return;
        }
        if (thread !== undefined && (item.type === "subAgentActivity" || item.type === "collabAgentToolCall")) {
          this.#collabItem(thread.thread.id, turn === undefined ? { threadId: thread.thread.id } : this.#envelope(turn), item, turn === undefined ? undefined : itemIdFor(turn.id, item.id));
        }
        if (turn === undefined || turn.settled || item.type === "subAgentActivity") return;
        if (method === "item/started") this.#itemStarted(turn, item);
        else this.#itemCompleted(turn, item);
        return;
      }
      case "item/agentMessage/delta":
        this.#delta(params, "text");
        return;
      case "item/reasoning/summaryTextDelta":
      case "item/reasoning/textDelta":
        this.#delta(params, "reasoning");
        return;
      case "item/reasoning/summaryPartAdded":
        // Each summary section after the first starts on a blank line, as the settled item joins them.
        if (typeof params["summaryIndex"] === "number" && params["summaryIndex"] > 0) this.#delta({ ...params, delta: "\n\n" }, "reasoning");
        return;
      case "item/plan/delta":
        this.#delta(params, "plan");
        return;
      case "item/commandExecution/outputDelta":
      case "item/fileChange/outputDelta":
        this.#delta(params, "output");
        return;
      case "turn/plan/updated": {
        const turn = this.#turnsByNative.get(params["turnId"] as string);
        if (thread === undefined || turn === undefined || turn.settled) return;
        const steps = params["plan"] as Array<{ step: string; status: string }>;
        const explanation = typeof params["explanation"] === "string" ? params["explanation"] : undefined;
        const status = (native: string): "pending" | "in_progress" | "completed" => (native === "inProgress" ? "in_progress" : native === "completed" ? "completed" : "pending");
        const plan: Plan = {
          id: planIdFor(thread.thread.id, turn.nativeId),
          threadId: thread.thread.id,
          turnId: turn.id,
          entries: steps.map((step) => ({ text: step.step, status: status(step.status) })),
          ...(explanation === undefined ? {} : { explanation }),
          updatedAt: new Date().toISOString(),
        };
        this.#emit({ type: "plan.upsert", plan }, this.#envelope(turn));
        const todoId = todoItemIdFor(turn.id, turn.nativeId);
        const todos = steps.map((step) => ({ text: step.step, status: status(step.status) }));
        if (!turn.todoOpen) {
          turn.todoOpen = true;
          const todo: Item = { id: todoId, kind: "todo_list", native: strongRef(`${turn.nativeId}:todo`), status: "running", turnId: turn.id, todos };
          turn.openItems.set(`${turn.nativeId}:todo`, todo);
          this.#emit({ type: "item.upsert", item: todo }, this.#envelope(turn));
        } else this.#emit({ type: "item.upsert", item: { id: todoId, todos } }, this.#envelope(turn));
        return;
      }
      case "thread/tokenUsage/updated": {
        const usage = params["tokenUsage"] as import("./generated/protocol.ts").ThreadTokenUsage;
        const model = thread?.model;
        if (model !== undefined && usage.modelContextWindow !== null && usage.modelContextWindow !== undefined) this.#contextWindows.set(model, usage.modelContextWindow);
        const turn = this.#turnsByNative.get(params["turnId"] as string);
        this.#emit({ type: "usage.updated", usage: usageFromCodex(usage, model) }, turn === undefined ? (threadId === undefined ? {} : { threadId }) : this.#envelope(turn));
        return;
      }
      case "account/rateLimits/updated": {
        const limits = limitsFromCodex(params["rateLimits"] as import("./generated/protocol.ts").RateLimitSnapshot);
        this.#latestLimits = limits;
        this.#runtime.onLimits(limits);
        this.#emit({ type: "limits.updated", limits });
        return;
      }
      case "error": {
        const turn = this.#turnsByNative.get(params["turnId"] as string);
        const error = params["error"] as TurnError;
        if (turn === undefined) {
          this.#emit({ type: "notice", level: "error", text: error.message });
          return;
        }
        turn.lastError = error;
        if (params["willRetry"] === true) {
          turn.retries += 1;
          this.#emit({ type: "retry", attempt: turn.retries, maxAttempts: null, retryDelayMs: null }, this.#envelope(turn));
        }
        return;
      }
      case "warning":
      case "configWarning":
      case "deprecationNotice": {
        const text = typeof params["message"] === "string" ? params["message"] : typeof params["summary"] === "string" ? params["summary"] : JSON.stringify(params);
        this.#emit({ type: "notice", level: "warning", code: `codex.${method}`, text }, threadId === undefined ? {} : { threadId });
        return;
      }
      case "model/rerouted": {
        const turn = this.#turnsByNative.get(params["turnId"] as string);
        if (thread !== undefined && typeof params["toModel"] === "string") thread.model = params["toModel"];
        this.#emit({ type: "notice", level: "info", code: "codex.model_rerouted", text: `Codex moved this turn from ${String(params["fromModel"])} to ${String(params["toModel"])}.` }, turn === undefined ? {} : this.#envelope(turn));
        return;
      }
      case "thread/status/changed": {
        if (thread === undefined) return;
        const status = (params["status"] as { type: string }).type;
        if (status === "notLoaded") thread.loaded = false;
        return;
      }
      case "thread/closed":
        if (thread !== undefined) thread.loaded = false;
        return;
      case "thread/settings/updated": {
        // Codex's report of a change to the thread's settings, whoever made it.
        if (thread === undefined) return;
        const settings = (params as unknown as ThreadSettingsUpdatedNotification).threadSettings;
        thread.reported = { approvalPolicy: settings.approvalPolicy, sandbox: settings.sandboxPolicy, approvalsReviewer: settings.approvalsReviewer };
        this.#refreshMode(thread);
        return;
      }
      case "thread/goal/updated": {
        if (thread === undefined) return;
        thread.goalSeq += 1;
        thread.goal = params["goal"] as ThreadGoal;
        this.#emitGoal(thread);
        // A goal that is no longer active closes its run: Codex starts no more turns for it, and the run keeps the turns it had.
        if (thread.goal.status !== "active" && thread.goalRun !== undefined) thread.goalRun.open = false;
        return;
      }
      case "thread/goal/cleared": {
        if (thread === undefined) return;
        thread.goalSeq += 1;
        thread.goal = undefined;
        this.#emitGoal(thread);
        thread.goalRun = undefined;
        return;
      }
      case "thread/readState/changed": {
        if (thread === undefined) return;
        const data = this.#readState(thread, (params["readState"] as ThreadReadState | null | undefined) ?? null);
        this.#emit({ type: "x:codex.readState.changed", data, fallback: { title: "Read state changed", text: data.readState?.firstUnread === null || data.readState?.firstUnread === undefined ? "Read" : "Unread" } }, { threadId: thread.thread.id });
        return;
      }
      case "serverRequest/resolved": {
        const resolved = params as unknown as ServerRequestResolvedNotification;
        for (const pending of this.#requests.values()) {
          if (pending.resolved || pending.reply === undefined || pending.threadId !== threadId) continue;
          if (pending.rpcId === resolved.requestId) this.#resolve(pending, "resolved");
        }
        return;
      }
      default:
        return;
    }
  }

  #delta(params: { [key: string]: unknown }, field: "text" | "reasoning" | "plan" | "output"): void {
    const turn = this.#turnsByNative.get(params["turnId"] as string);
    if (turn === undefined) {
      // A child agent's delta goes to its item under the call that spawned it.
      const subagent = typeof params["threadId"] === "string" ? this.#subagentsByChild.get(params["threadId"]) : undefined;
      const item = subagent?.openItems.get(`${String(params["turnId"])}/${String(params["itemId"])}`);
      if (subagent === undefined || item === undefined || typeof params["delta"] !== "string") return;
      this.#children.place(subagent.scope, { type: "item.delta", itemId: item.id, field, chunk: params["delta"], ...(field === "output" ? { stream: "stdout" as const } : {}) });
      return;
    }
    if (turn.settled) return;
    const item = turn.openItems.get(params["itemId"] as string);
    if (item === undefined || typeof params["delta"] !== "string") return;
    this.#emit({ type: "item.delta", itemId: item.id, field, chunk: params["delta"], ...(field === "output" ? { stream: "stdout" as const } : {}) }, this.#envelope(turn));
  }

  #itemStarted(turn: TurnState, native: ThreadItem): void {
    if (native.type === "fileChange") turn.fileChanges.set(native.id, native.changes);
    if (turn.openItems.has(native.id)) return;
    const item = itemFromCodex(native, this.#itemContext(turn.id), "running");
    turn.openItems.set(native.id, item);
    this.#emit({ type: "item.upsert", item }, this.#envelope(turn));
  }

  #itemCompleted(turn: TurnState, native: ThreadItem): void {
    if (native.type === "subAgentActivity") return;
    if (native.type === "fileChange") turn.fileChanges.set(native.id, native.changes);
    const item = itemFromCodex(native, this.#itemContext(turn.id));
    const wasOpen = turn.openItems.delete(native.id);
    // turn/completed repeats a summary of items already settled; settle each item once.
    if (!wasOpen && this.#settledItems.has(item.id)) return;
    const status = SETTLED_ITEM_STATUSES.has(String(item.status)) ? item.status : "completed";
    this.#settledItems.add(item.id);
    this.#emit({ type: "item.upsert", item: { ...item, status } }, this.#envelope(turn));
    const thread = this.#threads.get(turn.threadId);
    if (thread !== undefined && native.type === "agentMessage" && native.delivery === "async" && (native.questions?.length ?? 0) > 0) this.#asyncQuestion(thread, turn.id, native);
  }

  readonly #settledItems = new Set<string>();

  /** An item of a child agent's turn opens or settles in the child's scope, as the parent's items do in their turn. */
  #childItemEvent(subagent: SubagentState, childTurnId: string, native: ThreadItem, started: boolean): void {
    if (!childTranscriptItem(native)) return;
    const key = `${childTurnId}/${native.id}`;
    if (started) {
      if (subagent.openItems.has(key)) return;
      const item = this.#childItem(subagent.id, childTurnId, native, "running");
      subagent.openItems.set(key, item);
      this.#children.place(subagent.scope, { type: "item.upsert", item });
      return;
    }
    const item = this.#childItem(subagent.id, childTurnId, native);
    const wasOpen = subagent.openItems.delete(key);
    if (!wasOpen && this.#settledItems.has(item.id)) return;
    this.#settledItems.add(item.id);
    const status = SETTLED_ITEM_STATUSES.has(String(item.status)) ? item.status : "completed";
    this.#children.place(subagent.scope, { type: "item.upsert", item: { ...item, status } });
  }

  /** Settles what a child's turn left open, as a turn of the parent does. */
  #closeChildItems(subagent: SubagentState, childTurnId: string, status: string): void {
    for (const [key, item] of subagent.openItems) {
      if (!key.startsWith(`${childTurnId}/`)) continue;
      subagent.openItems.delete(key);
      this.#settledItems.add(item.id);
      this.#children.place(subagent.scope, { type: "item.upsert", item: { id: item.id, status } });
    }
  }

  /** An async question: a message-mode request the host answers with a normal user message. It outlives its turn and the process. */
  #asyncQuestion(thread: ThreadState, turnId: string, item: Extract<ThreadItem, { type: "agentMessage" }>): void {
    const nativeKey = `async:${item.id}`;
    const id = requestIdFor(thread.thread.id, nativeKey);
    const existing = this.#requests.get(id);
    if (existing !== undefined && !existing.resolved) return;
    const questions: Question[] = (item.questions ?? []).map((question, index) => ({
      id: String(index),
      type: (question.options?.length ?? 0) > 0 ? "single_select" : "text",
      prompt: question.title,
      ...((question.options?.length ?? 0) > 0 ? { options: question.options!.map((label) => ({ id: label, label })) } : {}),
      allowCustom: true,
    }));
    const request: Request = {
      id,
      native: strongRef(nativeKey),
      kind: "user_input",
      origin: { threadId: thread.thread.id, turnId, itemId: itemIdFor(turnId, item.id) },
      questions,
      allowCustomAnswer: true,
      allowFeedback: false,
      response: { mode: "message" },
      survivesRestart: true,
      status: "pending",
    };
    this.#requests.set(id, { request, rpcId: null, threadId: thread.thread.id, turnId, reply: undefined, abandon: () => undefined, inFlight: undefined, resolved: false });
    this.#emit({ type: "request.upsert", request }, { threadId: thread.thread.id, turnId });
  }

  /**
   * A collab call or an activity report, in a turn of a session thread or of
   * a child (`parentScope`): it announces children, links each to the
   * spawnAgent call (`itemId`) that started it, and reports their status.
   */
  #collabItem(rootThreadId: string, parentScope: TurnPlace | ChildScope, item: ThreadItem, itemId: string | undefined): void {
    if (item.type === "subAgentActivity") {
      const subagent = this.#announce(rootThreadId, parentScope, item.agentThreadId, item.agentPath.split("/").filter((part) => part !== "").pop());
      const statuses: { [kind: string]: string } = { started: "running", interacted: "running", interrupted: "interrupted", completed: "completed" };
      this.#subagentStatus(subagent, statuses[item.kind] ?? "running");
      return;
    }
    if (item.type !== "collabAgentToolCall") return;
    // Only the spawnAgent call is a child's parent; wait, sendInput and the other collab calls only name it, and never move it.
    const spawnItemId = item.tool === "spawnAgent" ? itemId : undefined;
    for (const childNativeId of item.receiverThreadIds) {
      if (item.tool !== "spawnAgent" && !this.#subagentsByChild.has(childNativeId)) continue;
      const subagent = this.#announce(rootThreadId, parentScope, childNativeId, undefined);
      if (spawnItemId !== undefined) this.#children.bind(subagent.scope, { spawnItemId });
      const state = item.agentsStates[childNativeId];
      if (state !== undefined) this.#subagentStatus(subagent, state.status === "pendingInit" ? "pending" : state.status === "running" ? "running" : String(state.status));
    }
  }

  /** The child agent on native thread `childNativeId`; the first sight of it opens its scope and sends its record, unlinked until a spawnAgent call names it. */
  #announce(rootThreadId: string, parentScope: TurnPlace | ChildScope, childNativeId: string, name: string | undefined): SubagentState {
    const known = this.#subagentsByChild.get(childNativeId);
    if (known !== undefined) {
      if (name !== undefined && known.name === undefined) known.name = name;
      return known;
    }
    const id = subagentIdFor(rootThreadId, childNativeId);
    const scope = this.#children.open({
      parentScope,
      nativeChildKey: childNativeId,
      subagent: { id, native: strongRef(childNativeId), status: "running", ...(name === undefined ? {} : { name }), startedAt: new Date().toISOString() },
    });
    const subagent: SubagentState = { id, childNativeId, parentThreadId: rootThreadId, name, status: "running", activeChildTurn: undefined, scope, openItems: new Map() };
    this.#subagentsByChild.set(childNativeId, subagent);
    this.#subagents.set(id, subagent);
    return subagent;
  }

  /** A status a collab call or an activity report gives the child. Only the child's own turn ending settles its scope (`turn/completed`). */
  #subagentStatus(subagent: SubagentState, status: string): void {
    if (subagent.status === status) return;
    subagent.status = status;
    const mapped = status === "shutdown" ? "completed" : status === "errored" || status === "notFound" ? "failed" : status;
    const settled = SETTLED_SUBAGENT_STATUSES.has(status);
    this.#emit({ type: "subagent.upsert", subagent: { id: subagent.id, status: mapped, ...(settled ? { completedAt: new Date().toISOString() } : {}) } }, { threadId: subagent.parentThreadId });
  }

  /** After a turn: report background terminals that outlive it. */
  async #afterTurn(threadId: string): Promise<void> {
    try {
      if (this.#closed || this.#connection === undefined) return;
      const before = new Set([...this.#tasks.entries()].filter(([, task]) => task.running).map(([id]) => id));
      const listed = await this.#refreshTerminals(threadId);
      const after = new Set(listed.map((entry) => entry.task.id));
      if (before.size === after.size && [...before].every((id) => after.has(id))) return;
      this.#emitBackground();
    } catch {
      // A process that went away has no terminals left; its exit handler reports that.
    }
  }

  #resetAt(): string | undefined {
    return this.#latestLimits?.resetsAt;
  }

  // Internals: server requests.

  #onRequest(method: string, params: unknown, context: { readonly signal: AbortSignal; readonly id: string | number | null }): unknown {
    if (!isObject(params)) throw new JsonRpcError(-32602, "params must be an object");
    switch (method) {
      case "item/commandExecution/requestApproval":
        return this.#commandApproval(params as unknown as CommandExecutionRequestApprovalParams, context);
      case "item/fileChange/requestApproval":
        return this.#fileChangeApproval(params as unknown as FileChangeRequestApprovalParams, context);
      case "item/permissions/requestApproval":
        return this.#permissionsApproval(params as unknown as PermissionsRequestApprovalParams, context);
      case "item/tool/requestUserInput":
        return this.#userInputRequest(params as unknown as ToolRequestUserInputParams, context);
      case "mcpServer/elicitation/request":
        return this.#elicitation(params as unknown as McpServerElicitationRequestParams, context);
      case "item/tool/call":
        return this.#dynamicToolCall(params as unknown as DynamicToolCallParams);
      case "account/chatgptAuthTokens/refresh":
        return this.#runtime.refreshTokens().catch((error: unknown) => {
          throw new JsonRpcError(-32603, error instanceof Error ? error.message : String(error));
        });
      default:
        throw new JsonRpcError(-32601, `The ARI Codex driver does not handle ${method}`);
    }
  }

  /** Holds a native server request open as an ARI request until the host answers, the turn ends or the process goes. */
  #pendingRequest<Response>(
    request: Omit<Request, "status">,
    threadId: string,
    turnId: string | undefined,
    context: RequestContext,
    encode: (input: RespondInput) => Response,
    abandoned: Response,
  ): Promise<Response> {
    return new Promise<Response>((resolve) => {
      const pending: PendingRequest = {
        request: { ...request, status: "pending" },
        rpcId: context.id,
        threadId,
        turnId,
        reply: (input) => resolve(encode(input)),
        abandon: () => resolve(abandoned),
        inFlight: undefined,
        resolved: false,
      };
      this.#requests.set(request.id, pending);
      context.signal.addEventListener(
        "abort",
        () => {
          if (pending.resolved) return;
          pending.abandon();
          this.#resolve(pending, "expired");
        },
        { once: true },
      );
      this.#emit({ type: "request.upsert", request: pending.request }, { threadId, ...(turnId === undefined ? {} : { turnId }) });
    });
  }

  /** The thread and turn of a native request, or undefined when it comes from a thread this session does not expose (a subagent's). */
  #origin(nativeThreadId: string, nativeTurnId: string | null | undefined): { thread: ThreadState; turn: TurnState | undefined } | undefined {
    const threadId = this.#threadsByNative.get(nativeThreadId);
    const thread = threadId === undefined ? undefined : this.#threads.get(threadId);
    if (thread === undefined) return undefined;
    const turn = nativeTurnId === null || nativeTurnId === undefined ? undefined : this.#turnsByNative.get(nativeTurnId);
    return { thread, turn };
  }

  /** Under `full_access` Codex asks only for a managed human checkpoint (`humanCommand`), which a person must answer: the host must not auto-reply. */
  #fullAccessOverride(thread: ThreadState, human: boolean): { fullAccessOverride?: "ask_rule" } {
    return human && thread.policy.mode === "full_access" ? { fullAccessOverride: "ask_rule" } : {};
  }

  #commandApproval(params: CommandExecutionRequestApprovalParams, context: RequestContext): Promise<{ decision: CommandExecutionApprovalDecision }> {
    const origin = this.#origin(params.threadId, params.turnId);
    // Approvals from subagent threads cannot reach the host (approvals.fromSubagents is off): decline them.
    if (origin === undefined) return Promise.resolve({ decision: "decline" });
    const human = params.kind === "humanCommand";
    const decisions = human ? (["accept", "decline", "cancel"] as const) : (params.availableDecisions ?? DEFAULT_COMMAND_DECISIONS);
    const options: RequestOption[] = decisions.map((decision) => approvalOption(decision));
    const nativeKey = `command:${params.approvalId ?? params.itemId}`;
    const turnId = origin.turn?.id;
    return this.#pendingRequest(
      {
        id: requestIdFor(origin.thread.thread.id, nativeKey),
        native: strongRef(nativeKey),
        kind: "command",
        origin: { threadId: origin.thread.thread.id, ...(turnId === undefined ? {} : { turnId, itemId: itemIdFor(turnId, params.itemId) }) },
        subject: {
          ...(params.command === null || params.command === undefined ? {} : { command: [params.command] }),
          ...(params.cwd === null || params.cwd === undefined ? {} : { cwd: params.cwd }),
        },
        options,
        allowCustomAnswer: false,
        allowFeedback: false,
        response: { mode: "live" },
        survivesRestart: false,
        ...this.#fullAccessOverride(origin.thread, human),
      },
      origin.thread.thread.id,
      turnId,
      context,
      (input) => ({ decision: input.optionId === undefined ? "decline" : (decisionFromOptionId(input.optionId, decisions as readonly CommandExecutionApprovalDecision[]) ?? "decline") }),
      { decision: "cancel" },
    );
  }

  #fileChangeApproval(params: FileChangeRequestApprovalParams, context: RequestContext): Promise<{ decision: "accept" | "acceptForSession" | "decline" | "cancel" }> {
    const origin = this.#origin(params.threadId, params.turnId);
    if (origin === undefined) return Promise.resolve({ decision: "decline" });
    const changes = origin.turn?.fileChanges.get(params.itemId) ?? [];
    const nativeKey = `fileChange:${params.itemId}`;
    const turnId = origin.turn?.id;
    const diff = changes.map((change) => change.diff).join("\n");
    return this.#pendingRequest(
      {
        id: requestIdFor(origin.thread.thread.id, nativeKey),
        native: strongRef(nativeKey),
        kind: "file_change",
        origin: { threadId: origin.thread.thread.id, ...(turnId === undefined ? {} : { turnId, itemId: itemIdFor(turnId, params.itemId) }) },
        subject: {
          cwd: origin.thread.thread.cwd,
          ...(changes.length === 0 ? {} : { paths: changes.map((change) => change.path) }),
          ...(this.#emitDiffs && diff !== "" ? { diff } : {}),
        },
        options: FILE_CHANGE_DECISIONS.map((decision) => approvalOption(decision)),
        allowCustomAnswer: false,
        allowFeedback: false,
        response: { mode: "live" },
        survivesRestart: false,
      },
      origin.thread.thread.id,
      turnId,
      context,
      (input) => ({ decision: input.optionId === undefined ? "decline" : (decisionFromOptionId(input.optionId, FILE_CHANGE_DECISIONS) ?? "decline") }),
      { decision: "cancel" },
    );
  }

  #permissionsApproval(params: PermissionsRequestApprovalParams, context: RequestContext): Promise<unknown> {
    const origin = this.#origin(params.threadId, params.turnId);
    if (origin === undefined) return Promise.resolve({ permissions: {} });
    const nativeKey = `permissions:${params.itemId}`;
    const turnId = origin.turn?.id;
    const requested = params.permissions as { [key: string]: unknown };
    return this.#pendingRequest(
      {
        id: requestIdFor(origin.thread.thread.id, nativeKey),
        native: strongRef(nativeKey),
        kind: "permission",
        origin: { threadId: origin.thread.thread.id, ...(turnId === undefined ? {} : { turnId, itemId: itemIdFor(turnId, params.itemId) }) },
        subject: { cwd: params.cwd, tool: { name: "permissions", input: requested } },
        options: [
          { optionId: "turn", label: "Allow for this turn", decision: "accept", scope: "once" },
          { optionId: "session", label: "Allow for this session", decision: "accept_for_session", scope: "session" },
          { optionId: "deny", label: "Deny", decision: "decline" },
        ],
        allowCustomAnswer: false,
        allowFeedback: false,
        response: { mode: "live" },
        survivesRestart: false,
      },
      origin.thread.thread.id,
      turnId,
      context,
      (input) => (input.optionId === "turn" || input.optionId === "session" ? { permissions: requested, scope: input.optionId } : { permissions: {} }),
      { permissions: {} },
    );
  }

  #userInputRequest(params: ToolRequestUserInputParams, context: RequestContext): Promise<unknown> {
    const origin = this.#origin(params.threadId, params.turnId);
    if (origin === undefined) return Promise.resolve({ answers: {} });
    const nativeKey = `userInput:${params.itemId}`;
    const turnId = origin.turn?.id;
    const questions: Question[] = params.questions.map((question) => ({
      id: question.id,
      type: question.isSecret === true ? "secret" : (question.options?.length ?? 0) > 0 ? "single_select" : "text",
      prompt: question.question,
      header: question.header,
      // Codex answers a choice with its label, so the label is the native option id.
      ...((question.options?.length ?? 0) > 0 ? { options: question.options!.map((option) => ({ id: option.label, label: option.label, ...(option.description === "" ? {} : { description: option.description }) })) } : {}),
      ...(question.isOther === true ? { allowCustom: true } : {}),
    }));
    return this.#pendingRequest(
      {
        id: requestIdFor(origin.thread.thread.id, nativeKey),
        native: strongRef(nativeKey),
        kind: "user_input",
        origin: { threadId: origin.thread.thread.id, ...(turnId === undefined ? {} : { turnId, itemId: itemIdFor(turnId, params.itemId) }) },
        questions,
        allowCustomAnswer: params.questions.some((question) => question.isOther === true),
        allowFeedback: false,
        response: { mode: "live" },
        survivesRestart: false,
      },
      origin.thread.thread.id,
      turnId,
      context,
      (input) => {
        const answers: { [id: string]: { answers: string[] } } = {};
        for (const question of params.questions) {
          const answer = input.answers?.[question.id];
          answers[question.id] = { answers: [...(answer?.optionIds ?? []), ...(answer?.text === undefined ? [] : [answer.text])] };
        }
        return { answers };
      },
      { answers: {} },
    );
  }

  #elicitation(params: McpServerElicitationRequestParams, context: RequestContext): Promise<unknown> {
    const origin = this.#origin(params.threadId, params.turnId);
    if (origin === undefined) return Promise.resolve({ action: "decline" });
    const turnId = origin.turn?.id;
    // A verification challenge or opaque form cannot be answered with a yes/no decision.
    if (params.mode !== "form" && params.mode !== "url") return Promise.resolve({ action: "decline" });
    // Live requests have no item id. Identical prompts can overlap, and the
    // app-server can reuse its RPC ids when it restarts within this session.
    const nativeKey = `elicitation:${globalThis.crypto.randomUUID()}`;
    const questions: Question[] = [];
    if (params.mode === "form") {
      const required = new Set(params.requestedSchema.required ?? []);
      for (const [name, schema] of Object.entries(params.requestedSchema.properties)) {
        const field = schema as { type?: string; title?: string | null; description?: string | null; enum?: string[]; oneOf?: Array<{ const: string; title: string }>; format?: string | null };
        const choices = field.enum ?? field.oneOf?.map((option) => option.const);
        questions.push({
          id: name,
          type: choices !== undefined ? "single_select" : field.type === "boolean" ? "single_select" : field.format === "uri" ? "url" : "text",
          prompt: field.title ?? field.description ?? name,
          ...(choices !== undefined ? { options: choices.map((choice) => ({ id: choice, label: choice })) } : field.type === "boolean" ? { options: [{ id: "true", label: "Yes" }, { id: "false", label: "No" }] } : {}),
          required: required.has(name),
        });
      }
    } else if (params.mode === "url") {
      questions.push({ id: "url", type: "url", prompt: params.message, url: params.url });
    }
    const confirmation = questions.length === 0;
    const meta = confirmation && isObject(params._meta) && params._meta["codex_approval_kind"] === "mcp_tool_call" ? params._meta : undefined;
    const toolName = meta?.["tool_name"];
    const name = typeof toolName === "string" && toolName.trim() ? `${toolName}\n${params.message}` : params.message;
    const input = meta?.["tool_params"];
    if (unsafeApprovalNumber(input)) return Promise.resolve({ action: "decline" });
    return this.#pendingRequest(
      {
        id: requestIdFor(origin.thread.thread.id, nativeKey),
        native: strongRef(nativeKey),
        kind: "mcp_elicitation",
        origin: { threadId: origin.thread.thread.id, ...(turnId === undefined ? {} : { turnId }) },
        subject: { tool: { server: params.serverName, name, ...(input === undefined ? {} : { input }) } },
        options: [
          { optionId: "accept", label: confirmation ? "Allow once" : "Submit", decision: "accept", scope: "once" },
          { optionId: "decline", label: "Decline", decision: "decline" },
          { optionId: "cancel", label: "Cancel", decision: "cancel" },
        ],
        ...(questions.length === 0 ? {} : { questions }),
        allowCustomAnswer: false,
        allowFeedback: false,
        response: { mode: "live" },
        survivesRestart: false,
      },
      origin.thread.thread.id,
      turnId,
      context,
      (input) => {
        const action = input.optionId === "decline" || input.optionId === "cancel" ? input.optionId : "accept";
        if (action !== "accept") return { action };
        const content: { [key: string]: unknown } = {};
        for (const question of questions) {
          const answer = input.answers?.[question.id];
          const value = answer?.text ?? answer?.optionIds?.[0];
          if (value === undefined) continue;
          content[question.id] = value === "true" ? true : value === "false" ? false : value;
        }
        return { action, content };
      },
      { action: "cancel" },
    );
  }

  async #dynamicToolCall(params: DynamicToolCallParams): Promise<DynamicToolCallResponse> {
    const origin = this.#origin(params.threadId, params.turnId);
    const callDynamicTool = this.#runtime.host.hostTools.callDynamicTool;
    if (origin === undefined || callDynamicTool === undefined) return { success: false, contentItems: [{ type: "inputText", text: "The host offers no dynamic tools to this thread." }] };
    const result = await callDynamicTool({ threadId: origin.thread.thread.id, ...(origin.turn === undefined ? {} : { turnId: origin.turn.id }), callId: params.callId, name: params.tool, input: params.arguments });
    const contentItems = result.content.flatMap((block): DynamicToolCallResponse["contentItems"] => {
      if (block.type === "text") return [{ type: "inputText", text: block.text }];
      if (block.type === "image" && block.url !== undefined) return [{ type: "inputImage", imageUrl: block.url }];
      if (block.type === "image" && block.data !== undefined) return [{ type: "inputImage", imageUrl: `data:${block.mimeType ?? "image/png"};base64,${block.data}` }];
      return [];
    });
    return { success: result.isError !== true, contentItems };
  }

  // Internals: process exit.

  #onExit(connection: CodexConnection | undefined, byDriver: boolean): void {
    if (byDriver || connection === undefined || connection !== this.#current) return;
    this.#current = undefined;
    this.#connection = undefined;
    for (const thread of this.#threads.values()) thread.loaded = false;
    const message = "The codex app-server exited.";
    for (const thread of this.#threads.values()) {
      if (thread.active !== undefined) this.#settle(thread.active, "failed", { class: "transport_error", message, retryable: true });
      thread.pendingStart?.settled?.();
      thread.pendingStart = undefined;
    }
    // Live requests die with the process; message-mode questions do not.
    for (const pending of this.#requests.values()) {
      if (pending.resolved || pending.reply === undefined) continue;
      pending.abandon();
      this.#resolve(pending, "expired");
    }
    // Background terminals end with the process.
    if ([...this.#tasks.values()].some((task) => task.running)) {
      for (const task of this.#tasks.values()) task.running = false;
      this.#emitBackground();
    }
    this.#emit({ type: "notice", level: "error", code: "codex.exited", text: message });
  }

  // Internals: content and extensions.

  async #userInput(content: readonly ContentBlock[]): Promise<UserInput[]> {
    const input: UserInput[] = [];
    for (const block of content) {
      if (block.type === "text") input.push({ type: "text", text: block.text, text_elements: [] });
      else if (block.type === "image") {
        if (block.url !== undefined) input.push({ type: "image", url: block.url } as UserInput);
        else if (block.data !== undefined) input.push({ type: "image", url: `data:${block.mimeType ?? "image/png"};base64,${block.data}` } as UserInput);
        else if (block.attachmentRef !== undefined) {
          const resolved = await this.#runtime.host.attachments.resolve(block.attachmentRef);
          if (resolved === null) input.push({ type: "text", text: `[The image attachment ${block.attachmentRef} could not be read.]`, text_elements: [] });
          else input.push({ type: "localImage", path: resolved.path });
        }
      } else if (block.type === "file") {
        const resolved = await this.#runtime.host.attachments.resolve(block.attachmentRef);
        if (resolved === null) input.push({ type: "text", text: `[The attached file ${block.name ?? block.attachmentRef} could not be read.]`, text_elements: [] });
        else input.push({ type: "text", text: `[Attached file ${block.name ?? resolved.path}: ${resolved.path}]`, text_elements: [] });
      } else if (block.type === "resource_link") input.push({ type: "text", text: block.uri, text_elements: [] });
    }
    return input;
  }

  #codexGoal(thread: ThreadState, goal: ThreadGoal): CodexGoal {
    return {
      threadId: thread.thread.id,
      objective: goal.objective,
      status: goal.status,
      tokenBudget: goal.tokenBudget ?? null,
      tokensUsed: goal.tokensUsed,
      timeUsedSeconds: goal.timeUsedSeconds,
      createdAt: isoFromSeconds(goal.createdAt) ?? new Date(0).toISOString(),
      updatedAt: isoFromSeconds(goal.updatedAt) ?? new Date(0).toISOString(),
    };
  }

  #ariGoal(thread: ThreadState, goal: ThreadGoal): AriGoal {
    const statuses: { [status: string]: string } = { active: "active", paused: "paused", complete: "completed", blocked: "blocked", usageLimited: "usage_limited", budgetLimited: "budget_limited" };
    return {
      threadId: thread.thread.id,
      objective: goal.objective,
      status: statuses[goal.status] ?? goal.status,
      derived: false,
      turnIds: [...(thread.goalRun?.turnIds ?? [])],
      updatedAt: isoFromSeconds(goal.updatedAt) ?? new Date().toISOString(),
    };
  }

  #emitGoal(thread: ThreadState): void {
    const goal = thread.goal;
    const envelope = { threadId: thread.thread.id };
    if (goal === undefined) {
      this.#emit({ type: "x:ari.goal.updated", data: null, fallback: { title: "Goal cleared" } }, envelope);
      this.#emit({ type: "x:codex.goal.updated", data: { threadId: thread.thread.id, goal: null }, fallback: { title: "Goal cleared" } }, envelope);
      return;
    }
    const ari = this.#ariGoal(thread, goal);
    const text = `Goal ${String(ari.status)}: ${goal.objective}`;
    this.#emit({ type: "x:ari.goal.updated", data: ari, fallback: { title: "Goal", text } }, envelope);
    this.#emit({ type: "x:codex.goal.updated", data: { threadId: thread.thread.id, goal: this.#codexGoal(thread, goal) }, fallback: { title: "Goal", text } }, envelope);
  }

  #readState(thread: ThreadState, readState: ThreadReadState | null | undefined): CodexReadStateResult {
    if (readState === null || readState === undefined) return { threadId: thread.thread.id, readState: null };
    const first = readState.firstUnread;
    const mapped: CodexReadState = {
      revision: readState.revision,
      firstUnread: first === null || first === undefined ? null : first.type === "turn" ? { type: "turn", turnId: turnIdFor(thread.thread.id, first.turnId) } : { type: first.type },
    };
    return { threadId: thread.thread.id, readState: mapped };
  }

  /** `children`: the child agents' items and records, read from their threads (`#historyChildren`). */
  #snapshot(thread: ThreadState, turns: readonly CodexTurn[], children: { readonly items: readonly Item[]; readonly subagents: readonly Subagent[] }): ThreadSnapshot {
    const ariTurns: Turn[] = [];
    const items: Item[] = [];
    for (const native of turns) {
      const turnId = turnIdFor(thread.thread.id, native.id);
      const live = this.#turnsByNative.get(native.id);
      const startedAt = isoFromSeconds(native.startedAt);
      const completedAt = isoFromSeconds(native.completedAt);
      ariTurns.push({
        id: turnId,
        threadId: thread.thread.id,
        native: strongRef(native.id),
        // Turns this session did not see start are taken as the host's; Codex keeps no origin in its history.
        origin: live?.origin ?? "user",
        status: turnStatusFromCodex(native.status),
        ...(live?.hostTag === undefined ? {} : { hostTag: live.hostTag }),
        ...(startedAt === undefined ? {} : { startedAt }),
        ...(completedAt === undefined ? {} : { completedAt }),
        ...(native.status === "failed" ? { failure: failureFromCodex(native.error, undefined) } : {}),
      });
      items.push(...this.#turnItems(native, turnId, children.items));
    }
    const requests = [...this.#requests.values()].filter((pending) => pending.threadId === thread.thread.id && !pending.resolved).map((pending) => pending.request);
    return { thread: thread.thread, turns: ariTurns, items, requests, subagents: [...children.subagents], nativePayload: { turnCount: turns.length } };
  }

  #emit(body: AriEventBody, envelope: { threadId?: string; turnId?: string; hostTag?: string } = {}): void {
    if (this.#sequencer.closed) return;
    this.#sequencer.emit({ body, ...envelope });
  }
}

