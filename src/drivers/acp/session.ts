// An ARI session over one ACP agent process. One ACP session is one ARI
// thread; the process can hold several.
//
// The two protocol versions differ most in how a turn ends:
// - v1: `session/prompt` stays pending for the whole turn, and its response's
//   `stopReason` ends the turn.
// - v2: the `session/prompt` response only means the prompt was accepted
//   (inserted); the turn ends on the `state_update` that reports `idle` after
//   the turn's foreground work was reported `running` or `requires_action`.
// Updates are applied as upserts in both: an assistant message is one item
// whose text grows with its chunks, and a tool call is one item patched by id.
//
// Settlement is always the agent's: the prompt response (v1), the idle state
// (v2), or the process exiting. Nothing here settles a turn on a timer.
//
// Subagents: a `subagent_update` on a session announces a child session that
// session owns, and the child's own updates then carry the child's session id
// (ACP's subagents). Each child's transcript is folded apart from its parent's
// and placed under the call that spawned it through the driver kit's child
// scopes. ACP names no spawn call: a `session` content reference links a call
// to a child only when the call was open when the child was announced, since a
// call that waits on or sends to a child names one that exists already. A
// flavor whose agent shows subagents its own way (Kiro, Grok) says how through
// `AcpChildTranscripts`.
//
// A flavor whose agent launches subagents with a tool and shows nothing more
// of them over ACP reads its calls (`AcpSubagentReader`), and the session
// shows each launch as a subagent under its call.

import * as path from "node:path";
import { callErrors, toCallError } from "../../errors.ts";
import { JsonRpcError } from "../../driver-kit/json-rpc.ts";
import type { JsonRpcId, JsonRpcRequestContext } from "../../driver-kit/json-rpc.ts";
import { ChildScopes, MAX_PENDING_CHILD_EVENTS } from "../../driver-kit/child-scope.ts";
import type { ChildRecord, ChildScope, TurnPlace } from "../../driver-kit/child-scope.ts";
import { EventSequencer } from "../../driver-kit/sequencer.ts";
import { deriveId } from "../../driver-kit/ids.ts";
import { truncateUtf8 } from "../../driver-kit/truncate.ts";
import { keepingMode } from "../../driver-kit/policy.ts";
import type { Capabilities } from "../../generated/capabilities.ts";
import type { ContentBlock, NativeRef } from "../../generated/common.ts";
import type { ConfigValues } from "../../generated/common.ts";
import type { ConfigOption, EffectiveMode, RuntimePolicy } from "../../generated/config.ts";
import type { Failure } from "../../generated/errors.ts";
import type { AriEvent, AriEventBody, ItemDeltaBody, ItemUpsertBody } from "../../generated/events.ts";
import type { OpenSessionInput } from "../../generated/instance.ts";
import type { ItemKind, ItemPatch, ItemStatus } from "../../generated/item.ts";
import type { Request } from "../../generated/request.ts";
import type { SubagentOutcome, SubagentStatus } from "../../generated/subagent.ts";
import type {
  AppliedThread,
  CreateThreadInput,
  ForkThreadInput,
  InterruptTurnInput,
  LaunchContext,
  LaunchMcpServer,
  PlanConfigChangeInput,
  RespondInput,
  ResumeThreadInput,
  StartTurnInput,
  StartTurnResult,
} from "../../generated/session.ts";
import type { ConfigChangePlan } from "../../generated/config.ts";
import type { ProcessExit } from "../../generated/host.ts";
import type { Thread } from "../../generated/thread.ts";
import type { HostServices, Session } from "../../runtime.ts";
import { ACP_EXTENSION, ACP_IDENTITY_VERSION, ARI_RUNTIME_MODES, acpCapabilities, agentTakesSystemPrompt, v1ResumeMethod } from "./capabilities.ts";
import { ACP_ERRORS, AcpConnection, callErrorFrom } from "./connection.ts";
import type { AcpHandshake, AcpLaunch } from "./connection.ts";
import type * as V1 from "./generated/v1.ts";
import type * as V2 from "./generated/v2.ts";
import {
  TERMINAL_ITEM_STATUSES,
  acceptsImages,
  configOption,
  configOptionId,
  contentText,
  imageBlock,
  mcpServers,
  narrowestAccepting,
  promptText,
  requestKindForTool,
  requestOptions,
  slashCommands,
  todos,
  toolContentText,
  toolFileChanges,
  toolItemKind,
  toolItemStatus,
} from "./mapping.ts";
import type { AcpToolCall, AcpVersion } from "./mapping.ts";

/** An agent mode in ARI terms: the runtime mode, the interaction mode, or both; empty when nothing is known. */
export type AcpHarnessMode = Pick<EffectiveMode, "mode" | "interaction">;

/**
 * What a flavor knows of its agent's own modes. The agent's mode switch is
 * the select option it offers in the `mode` category (ACP: config options
 * supersede session modes), else its v1 session modes (`modes`, set with
 * `session/set_mode`); `optionId` names another option instead. An agent
 * whose launch fixes its mode (`launchModes`) has no mode switch.
 */
export interface AcpAgentModes {
  /** Each mode id the agent may offer (a v1 mode id, or a value of its mode option) and what it is in ARI terms. An id not listed keeps its own name. */
  readonly ids: { readonly [agentModeId: string]: AcpHarnessMode };
  /** The select option that is the agent's mode switch, whatever its category; the agent's `mode`-category option and v1 modes then mean something else. */
  readonly optionId?: string;
  /** Set the host's mode when a session opens even when the agent reports it already, for an agent that enforces another until a client sets one. */
  readonly setOnOpen?: boolean;
  /**
   * ARI runtime modes the agent has no mode for that the driver enforces in
   * its permission replies, each with the agent mode to hold the agent in
   * meanwhile (one that asks before it acts): `{ full_access: "default" }`.
   */
  readonly clientBoundary?: { readonly [ariMode: string]: string };
  /** The flavor's evidence says the agent offers these modes, so they are declared before a thread shows the agent's own. */
  readonly known?: boolean;
  /**
   * The ARI runtime modes the agent takes on its command line, for an agent
   * whose launch fixes its mode for the process. The session's first thread
   * decides the launch; the agent's ACP modes play no part.
   */
  readonly launchModes?: readonly string[];
}

/** The default: an agent mode id named after an ARI runtime mode (`ARI_RUNTIME_MODES`) is that mode. */
export const ARI_NAMED_MODES: AcpAgentModes = { ids: Object.fromEntries(ARI_RUNTIME_MODES.map((mode) => [mode, { mode }])) };

/** The runtime modes a session declares: each ARI runtime mode it supports and how it is enforced, the interaction modes, and whether a turn can switch. */
export interface AcpDeclaredModes {
  readonly modes: ReadonlyMap<string, "native" | "client_boundary">;
  readonly interactions: readonly string[];
  readonly switchInSession: boolean;
}

/** A thread's v1 session modes, from the response that opened its session and each `current_mode_update`. */
interface SessionModes {
  current: string | undefined;
  readonly available: readonly string[];
}

/** The agent's mode switch for one thread: a config option or its v1 session modes, the values it offers and the current one. */
interface ModeSwitch {
  readonly kind: "option" | "modes";
  /** The option to set, for `option`. */
  readonly configId: string | undefined;
  readonly values: readonly string[];
  readonly current: string | undefined;
}

/** The v1 `modes` of a response that opens a session; v2 has no modes, only config options. */
function sessionModesOf(response: unknown): SessionModes | undefined {
  if (typeof response !== "object" || response === null) return undefined;
  const modes = (response as { modes?: unknown }).modes;
  if (typeof modes !== "object" || modes === null) return undefined;
  const { currentModeId, availableModes } = modes as { currentModeId?: unknown; availableModes?: unknown };
  const available = Array.isArray(availableModes) ? availableModes.flatMap((mode) => (typeof (mode as { id?: unknown })?.id === "string" ? [(mode as { id: string }).id] : [])) : [];
  return { current: typeof currentModeId === "string" ? currentModeId : undefined, available };
}

/** The agent's mode switch, by the flavor's knowledge of its modes; undefined when the agent offers none, or its launch fixes its mode. */
function modeSwitch(options: readonly ConfigOption[], modes: SessionModes | undefined, agentModes: AcpAgentModes): ModeSwitch | undefined {
  if (agentModes.launchModes !== undefined) return undefined;
  const option = options.find((candidate) => candidate.type === "select" && (agentModes.optionId === undefined ? candidate.category === "mode" : candidate.id === agentModes.optionId));
  if (option !== undefined) return { kind: "option", configId: option.id, values: (option.values ?? []).map((value) => value.id), current: typeof option.current === "string" ? option.current : undefined };
  if (agentModes.optionId === undefined && modes !== undefined) return { kind: "modes", configId: undefined, values: modes.available, current: modes.current };
  return undefined;
}

/** An agent mode id in ARI terms: what the flavor knows it to be, else the agent's own name. */
function harnessModeOf(id: string | undefined, agentModes: AcpAgentModes): AcpHarnessMode {
  if (id === undefined) return {};
  return Object.hasOwn(agentModes.ids, id) ? agentModes.ids[id]! : { mode: id };
}

/** Whether an agent mode is the one a policy names: its runtime and interaction modes (an interaction mode such as `plan` alone fits any runtime mode). */
function fits(mode: AcpHarnessMode, policy: Pick<RuntimePolicy, "mode" | "interaction">): boolean {
  if (mode.mode === undefined) return mode.interaction !== undefined && mode.interaction !== "default" && mode.interaction === policy.interaction;
  return mode.mode === policy.mode && (mode.interaction ?? "default") === policy.interaction;
}

/** The agent mode the driver holds the agent in for a mode it enforces at the client boundary, when the agent offers it. */
function clientBoundaryMode(policy: RuntimePolicy, found: ModeSwitch, agentModes: AcpAgentModes): string | undefined {
  if (policy.mode === undefined || policy.interaction !== "default") return undefined;
  const held = agentModes.clientBoundary?.[policy.mode];
  return held !== undefined && found.values.includes(held) ? held : undefined;
}

/** The agent's mode id for a host's policy: the first of the agent's own that fits, else the one held for a client-boundary mode; undefined when none does. */
function modeFor(policy: RuntimePolicy, found: ModeSwitch, agentModes: AcpAgentModes): string | undefined {
  return found.values.find((value) => Object.hasOwn(agentModes.ids, value) && fits(agentModes.ids[value]!, policy)) ?? clientBoundaryMode(policy, found, agentModes);
}

/** The refusal of a host's mode the agent has no mode for, naming the agent's modes. */
function noModeFor(policy: RuntimePolicy, found: ModeSwitch, agentModes: AcpAgentModes): { capability: string; message: string } {
  // A runtime mode the agent has in the default interaction only: the interaction mode is what it lacks.
  const modeOffered = modeFor({ ...policy, interaction: "default" }, found, agentModes) !== undefined;
  const capability = modeOffered ? "runtimePolicy.interactionModes" : `runtimePolicy.modes.${String(policy.mode)}`;
  const offered = found.values.length === 0 ? "none" : found.values.join(", ");
  const where = found.kind === "option" ? `its ${String(found.configId)} option offers ${offered}` : `its session modes are ${offered}`;
  return { capability, message: `The ACP agent has no mode for runtime mode ${String(policy.mode)} with interaction ${policy.interaction}: ${where}` };
}

/**
 * The runtime modes a mode table supports: the ARI runtime modes its agent
 * modes map to, enforced by the agent, and its client-boundary modes; the
 * interaction modes it maps to. `offered` limits it to the agent's own values.
 */
function declaredModes(agentModes: AcpAgentModes, offered?: readonly string[]): AcpDeclaredModes {
  const modes = new Map<string, "native" | "client_boundary">();
  const interactions = ["default"];
  if (agentModes.launchModes !== undefined) {
    for (const mode of agentModes.launchModes) modes.set(mode, "native");
    return { modes, interactions, switchInSession: false };
  }
  const values = offered ?? Object.keys(agentModes.ids);
  for (const value of values) {
    if (!Object.hasOwn(agentModes.ids, value)) continue;
    const mode = agentModes.ids[value]!;
    if (mode.mode !== undefined && (mode.interaction ?? "default") === "default") modes.set(mode.mode, "native");
    if (mode.interaction !== undefined && mode.interaction !== "default" && !interactions.includes(mode.interaction)) interactions.push(mode.interaction);
  }
  for (const [mode, held] of Object.entries(agentModes.clientBoundary ?? {})) {
    if (!modes.has(mode) && values.includes(held)) modes.set(mode, "client_boundary");
  }
  return { modes, interactions, switchInSession: true };
}

/**
 * The mode a thread runs in. With a host's mode and an agent that offers
 * modes, the agent's own report says it (the host's mode once the agent is in
 * it); with no agent modes, the host's mode as the driver enforces it at the
 * client boundary or as the launch fixed it; with no host mode, the agent's
 * report, mapped, or the mode the session's launch fixed.
 */
function threadMode(policy: RuntimePolicy, found: ModeSwitch | undefined, agentModes: AcpAgentModes, launchMode: string | undefined): EffectiveMode {
  if (policy.mode === undefined) {
    if (agentModes.launchModes !== undefined) return launchMode === undefined ? { source: "harness" } : { mode: launchMode, interaction: "default", source: "harness" };
    return { ...harnessModeOf(found?.current, agentModes), source: "harness" };
  }
  const host: EffectiveMode = { mode: policy.mode, interaction: policy.interaction, source: "host" };
  if (found === undefined) return host;
  const reported = harnessModeOf(found.current, agentModes);
  if (fits(reported, policy) || (found.current !== undefined && found.current === clientBoundaryMode(policy, found, agentModes))) return host;
  // The agent is in another mode, such as one it switched to itself; an interaction mode alone keeps the host's runtime mode.
  return { ...(reported.mode === undefined ? { mode: policy.mode } : {}), ...reported, source: "host" };
}

/** A tool call as a flavor sees it after each update: a subagent reader (`AcpSubagentReader`), or a spawn's (`AcpChildTranscripts`). */
export interface AcpToolCallView {
  /** The call's ACP id, unique in its session. */
  readonly toolCallId: string;
  /** The tool's programmatic name (ACP `name`), as the agent last sent it. */
  readonly name: string | undefined;
  /** Its latest title. */
  readonly title: string;
  readonly status: ItemStatus;
  readonly input: unknown;
  readonly rawOutput: unknown;
  /** The call's whole output: its raw output (JSON text unless a string), else the text of its content. Never truncated. */
  readonly output: string;
  /** The text of its content, whatever its raw output. */
  readonly text: string;
  /** The `_meta` of the frame that opened the call. */
  readonly meta: unknown;
}

/** One subagent a call launched, as the flavor reads it. */
export interface AcpSubagentLaunch {
  /** The subagent's native reference, unique among the call's launches. Its id is derived from it and the call's item. */
  readonly native: NativeRef;
  readonly name?: string;
  readonly prompt?: string;
  /** How it ended, once the call shows that: its record settles with it. */
  readonly outcome?: SubagentOutcome;
}

/**
 * Reads the subagents a tool call launched, from the call as it is now: the
 * same list, in the same order, on every update, each launch with its
 * outcome once it has one; undefined (or empty) for a call that launches
 * none. A launch shows once its call runs or completes, never for a call
 * still pending (waiting for approval) or one that failed before it ran.
 * Each is a subagent whose record points to the call; it settles with its
 * outcome, or with the turn when the turn ends while its call is still open.
 */
export type AcpSubagentReader = (call: AcpToolCallView) => readonly AcpSubagentLaunch[] | undefined;

/**
 * What every frame of a tool call said of it, for a permission request about it: each distinct ACP `name` and `kind` a
 * frame sent, and whether any frame's `_meta` was `marked` (`AcpPermissionCommandReader.marked`). The frame that opened
 * the call adds its name and kind even when it left one out (as undefined): it is the whole call, not a patch. A call
 * id the agent opens again in the same turn adds to the same record. The session keeps one only for a flavor with a
 * permission reader.
 */
export interface AcpSeenToolCall {
  readonly names: ReadonlySet<string | undefined>;
  readonly kinds: ReadonlySet<string | undefined>;
  readonly marked: boolean;
}

/** Reads the command of a permission request for a flavor whose agent puts it somewhere other than ACP's `rawInput.command`. */
export interface AcpPermissionCommandReader {
  /** Whether a frame's `_meta` (undefined when the frame has none) marks the call for the flavor; the session keeps only whether any frame did. */
  readonly marked: (meta: unknown) => boolean;
  /**
   * `toolCall` is the request's own tool call as the agent sent it (v1
   * `toolCall`, v2 `subject.toolCall`), or only `{ toolCallId }` for a v2
   * `command` subject that names its call; `seen` is what the call's frames
   * said of it, when the session saw the call. Undefined: not the flavor's
   * call, and the base reads it as for any agent (`rawInput.command`, or a
   * command subject's own command). An object: the flavor's call, read by the
   * flavor alone and never by the base, whatever the subject holds; with no
   * `command` the request goes out without one, and `cwd` (only beside a
   * command) replaces the thread's directory.
   */
  readonly read: (toolCall: unknown, seen: AcpSeenToolCall | undefined) => { readonly command?: readonly string[]; readonly cwd?: string } | undefined;
}

/** A call that a flavor knows spawned a subagent, and what it says of the child. */
export interface AcpSpawn {
  /** The key the child's frames carry: its ACP session id, or the id of a subtask that runs in its parent's session. Undefined until the call names it. */
  readonly childKey: string | undefined;
  readonly name?: string;
  readonly prompt?: string;
  /** How the child ended, when the call's end is the child's; undefined while it runs. */
  readonly ended?: SubagentOutcome;
}

/** What an agent's own notification says of a child: its owner session spawned it, or it ended. */
export type AcpChildNotice =
  | { readonly kind: "spawned"; readonly ownerSessionId: string; readonly childKey: string; readonly name?: string }
  | { readonly kind: "ended"; readonly ownerSessionId: string; readonly childKey: string; readonly outcome: SubagentOutcome };

/**
 * How a flavor's agent streams its subagents' own frames where ACP's own child
 * sessions (`subagent_update`) do not: Kiro runs a subtask inside its parent's
 * session, and Grok reports its child sessions in notifications of its own.
 * A call that a flavor reads as a spawn proves the child it names, in any
 * order; the first such call is the child's parent for good. (An agent that
 * shows only the launch has an `AcpSubagentReader` instead.)
 */
export interface AcpChildTranscripts {
  /** The subtask a frame of a held session belongs to, for an agent whose subagents run inside their parent's session; undefined for the session's own frames. */
  readonly frameChild?: (update: unknown) => string | undefined;
  /** The spawn a tool call is; undefined for any other call, and for one that only names a child again (a resume). */
  readonly spawnOf?: (call: AcpToolCallView) => AcpSpawn | undefined;
  /** The call that a child's frame names as the one that gave it its work. */
  readonly frameSpawnCall?: (update: unknown) => string | undefined;
  /** What an agent notification says of a child. */
  readonly notice?: (method: string, params: unknown) => AcpChildNotice | undefined;
  /** A frame of a session nobody announced may be a child's that a spawn call names later: it waits for that call rather than passing on. */
  readonly lateChildSessions?: boolean;
}

/** What a driver built on the ACP base gives each session. */
export interface AcpSessionSettings {
  readonly maxProtocolVersion: AcpVersion;
  readonly forkAcrossDirectories: boolean;
  readonly configDependencies: { readonly [optionId: string]: readonly string[] };
  /** Builds the command for one agent process, in the session's launch mode (`AcpAgentModes.launchModes`); called again when the process must be restarted. */
  readonly launch: (mode: string | undefined) => Promise<AcpLaunch>;
  /** The canonical form of a directory, so a workspace reached through a symbolic link gives the same thread. */
  readonly canonicalPath: (directory: string) => Promise<string>;
  /** A flavor's changes to the declared capabilities, given the agent's `initialize` answer. */
  readonly adjustCapabilities?: (capabilities: Capabilities, handshake: AcpHandshake) => Capabilities;
  /** What the flavor knows of its agent's modes; `ARI_NAMED_MODES` when it knows nothing. */
  readonly agentModes?: AcpAgentModes;
  /** Told the config options each time the agent sends a new list. */
  readonly onConfigOptions?: (options: readonly ConfigOption[]) => void;
  /** Told the protocol version an agent answered `initialize` with, including one the driver refuses. */
  readonly onProtocolAnswer?: (protocolVersion: unknown) => void;
  /** Reads the subagents the flavor's agent launches with a tool; without it, every tool call is only a tool call. */
  readonly subagents?: AcpSubagentReader;
  /** Reads the command of a permission request for the flavor's own command tool; without it, only `rawInput.command` is a command. */
  readonly permissionCommand?: AcpPermissionCommandReader;
  /** How the flavor's agent streams its subagents' own frames beyond ACP's own child sessions. */
  readonly childTranscripts?: AcpChildTranscripts;
  /** False keeps `subagents` out of a v1 `initialize`, so a v1 agent exposes no child sessions. */
  readonly advertiseSubagents?: boolean;
}

type AcpConfigOption = V1.SessionConfigOption | V2.SessionConfigOption;
/** What a response that loads a stored session carries that the driver reads (v1 also `modes`). */
type ResumedSession = { _meta?: { [key: string]: unknown } | null; configOptions?: AcpConfigOption[] | null };
type ToolCallContent = V1.ToolCallContent | V2.ToolCallContent;
type SystemPrompt = V1.SystemPrompt | V2.SystemPrompt;
type FileChanges = ReturnType<typeof toolFileChanges>;
type SessionParams = V1.SessionNotification | V2.UpdateSessionNotification;
type SubagentUpdate = V1.SubagentUpdate | V2.SubagentUpdate;

/** How host instructions reach the agent for one thread: on the request that opens its session, or in its first prompt. */
interface Instructions {
  readonly systemPrompt: SystemPrompt | undefined;
  readonly firstMessage: string[];
}

interface MessageState {
  readonly itemId: string;
  readonly field: "text" | "reasoning";
  text: string;
  settled: boolean;
}

/** A tool call as the agent's updates left it (`#tool` gives the rules for each protocol version). */
interface ToolState {
  readonly toolCallId: string;
  readonly itemId: string;
  kind: ItemKind;
  /**
   * The call's label for its flavor, which reads it as the title (`AcpToolCallView.title`): its latest title, else the
   * name it opened with, else `tool`. The item's `tool.name` never comes from it (`#toolInvocation`).
   */
  name: string;
  /** The agent's programmatic name for the tool (ACP `name`): the item's `tool.name` whenever the agent gave one. */
  nativeName: string | undefined;
  /** The call's ACP `title` as the agent last set it; undefined when it set none or cleared it. */
  title: string | undefined;
  /** The call's ACP `kind` as the agent last set it; undefined is ACP's `other`. The item keeps the kind it opened with. */
  acpKind: string | undefined;
  /**
   * Whether every frame that set the call's ACP `kind` set `execute`. The frame that opened the call sets it even when
   * it leaves it out (ACP's `other`), unless its native session saw the call before (`Transcript.sessionCalls`), and a
   * v2 update's `null` resets it to `other`. A v2 command permission subject gets its command only for a call that was
   * always an execute call.
   */
  everyKindExecute: boolean;
  /** What every frame of the call said of it (`AcpSeenToolCall`), for a flavor's permission reader; undefined without one. */
  readonly seen: { readonly names: Set<string | undefined>; readonly kinds: Set<string | undefined>; marked: boolean } | undefined;
  /** The `_meta` of the frame that opened the call. */
  readonly meta: unknown;
  status: ItemStatus;
  input: unknown;
  /** The agent's `rawOutput`; undefined when it sent none or cleared it. */
  rawOutput: unknown;
  output: string;
  truncated: boolean;
  content: ToolCallContent[];
  changes: FileChanges;
  settled: boolean;
  /** The subagents the call launched (`AcpSubagentReader`), by their place in the reader's list. */
  readonly launches: Array<{ readonly scope: ChildScope; settled: boolean }>;
}

interface UserMessageState {
  readonly itemId: string;
  /** What the ARI item shows. */
  text: string;
  /** The agent's text for the message: a `user_message` with `content` replaces it, a chunk appends to it. */
  native: string;
  /** A `user_message` set the whole content, so the native text is no longer a copy still arriving in chunks. */
  replaced: boolean;
  /** For the turn's prompt: what the driver sent and what the host wrote, so the agent's copy shows only the host's words. */
  readonly prompt?: SentPrompt;
}

/** A prompt as the driver sent it: the instructions it put first (the `first_user_message` channel), then the host's content. */
interface SentPrompt {
  /** The text of every block sent, instructions included, as `contentText` joins them. */
  readonly sent: string;
  /** The instruction block's text; empty when the prompt carried none. */
  readonly instructions: string;
  /** The host's own text, which the user item shows. */
  readonly hostText: string;
}

/**
 * One transcript the driver folds updates into: a turn's own, or one
 * subagent's. Each keeps its own messages, tools and plans and derives its
 * item ids in a scope of its own, so a subagent's frames never end, join or
 * take the place of its parent's items.
 */
interface Transcript {
  /** The ARI thread it belongs to: the turn's, or the root thread of the subagent. */
  readonly threadId: string;
  /** The scope its item ids derive in: the turn's id, or the subagent's. */
  readonly idScope: string;
  /** The turn its items name; undefined for a subagent's, whose child scope places them. */
  readonly itemTurnId: string | undefined;
  readonly messages: Map<string, MessageState>;
  /** The key of the message without an ACP message id that chunks currently extend. */
  anonymousRun: string | undefined;
  readonly tools: Map<string, ToolState>;
  /**
   * What the native session's frames said of each call beyond this transcript's own `tools` (`CallIdentity`): a turn
   * shares its thread's map (`ThreadState.calls`), and a subagent's transcript has its own.
   */
  readonly sessionCalls: Map<string, CallIdentity>;
  readonly plans: Map<string, { readonly itemId: string; settled: boolean }>;
  nextItemOrdinal: number;
  /** Sends one event of its own items. */
  readonly send: (body: ItemUpsertBody | ItemDeltaBody) => void;
  /** Where a subagent spawned in it goes: the turn's place, or the subagent's own child scope. */
  readonly holds: () => TurnPlace | ChildScope;
}

interface TurnState extends Transcript {
  readonly id: string;
  readonly hostTag: string | undefined;
  readonly policy: RuntimePolicy;
  settled: boolean;
  /** v2: a `running` or `requires_action` state was seen for this turn, so an `idle` state ends it. */
  sawActive: boolean;
  status: "running" | "waiting";
  /** The user item the driver opened for the host's prompt, until the agent's own message for it (v2 `user_message`) claims it. */
  unclaimedPrompt: UserMessageState | undefined;
  /** v2 user messages by the agent's message id. */
  readonly userMessages: Map<string, UserMessageState>;
  nextRequestOrdinal: number;
}

/**
 * A subagent: a child session the agent announced (`subagent_update`), or one
 * its flavor names (`AcpChildTranscripts`). Its transcript goes out through its
 * child scope, under the call that spawned it once a call proves that.
 */
interface ChildState {
  /** The key its frames carry: its ACP session id, or the id of its subtask. */
  readonly key: string;
  /** Whether its frames come on a session of its own, not on its parent's (a subtask's). */
  readonly ownSession: boolean;
  /** The ARI thread of its root session. */
  readonly threadId: string;
  readonly subagentId: string;
  /** The transcript a call that spawned it is in; undefined when its parent ran no turn when it appeared. */
  readonly owner: Transcript | undefined;
  readonly scope: ChildScope;
  readonly transcript: Transcript;
  /**
   * For a child session ACP announced: the owner's calls that were open when
   * it was announced, the only ones whose `session` reference proves its
   * spawn. Each leaves the set when it ends. Undefined for a flavor's
   * subagent, whose spawn call names it.
   */
  readonly candidates: Set<string> | undefined;
  /** A subtask ends with its spawn call, and at the latest with the turn it runs in. */
  readonly endsWithTurn: boolean;
  status: SubagentStatus;
  name: string | undefined;
  prompt: string | undefined;
  readonly startedAt: string;
  nextRequestOrdinal: number;
}

/** A child's own state, as `state_update` and the parent's `subagent_update` report it. */
type ChildStateUpdate = { readonly state?: unknown; readonly stopReason?: string | null; readonly error?: { code?: unknown; message?: unknown } | null };

/** The status of a child that a state reports, for its record; undefined for one that says nothing of its work. */
function childStatusOf(state: ChildStateUpdate | null | undefined): SubagentStatus | undefined {
  if (state?.state === "running") return "running";
  if (state?.state === "requires_action") return "waiting";
  return undefined;
}

/** The status the items a child left open close with when it ends. */
function closedItemStatus(status: SubagentStatus): ItemStatus {
  return status === "failed" || status === "cancelled" || status === "interrupted" ? status : "completed";
}

/** The sessions the `session` content of a tool call references. */
function sessionReferences(content: readonly ToolCallContent[]): string[] {
  return content.flatMap((entry) => (entry.type === "session" && typeof (entry as { sessionId?: unknown }).sessionId === "string" ? [(entry as { sessionId: string }).sessionId] : []));
}

interface ThreadState {
  thread: Thread;
  readonly nativeId: string;
  readonly cwd: string;
  policy: RuntimePolicy;
  /** The agent's v1 session modes for the session, from the response that opened it and each `current_mode_update`. */
  modes: SessionModes | undefined;
  readonly mcp: readonly LaunchMcpServer[];
  /** Host instructions for the first prompt (the `first_user_message` channel), sent once. */
  pendingInstructions: string[];
  /** The system prompt the session was opened with, sent again when the agent loads the session after a restart. */
  systemPrompt: SystemPrompt | undefined;
  readonly options: Map<string, { readonly acp: AcpConfigOption; readonly ari: ConfigOption }>;
  active: TurnState | undefined;
  /** The connection generation that has this ACP session loaded. */
  generation: number;
  nextTurnOrdinal: number;
  /** What the session's frames said of each of its calls, kept past the turn that saw them (`CallIdentity`). */
  readonly calls: Map<string, CallIdentity>;
  /**
   * The order of the next permission request that comes while no turn is active, such as one about background work
   * after idle: such requests derive their ids in the thread's scope, so each needs its own ordinal there.
   */
  nextRequestOrdinal: number;
}

interface PendingRequest {
  readonly request: Request;
  readonly threadId: string;
  readonly turnId: string | undefined;
  readonly rpcId: JsonRpcId | null;
  readonly reply: (response: V1.RequestPermissionResponse | V2.RequestPermissionResponse) => void;
  /** The subagent that asked: a child session's request outlives its parent's turn and cancel, and ends with the child. */
  readonly childKey: string | undefined;
  inFlight: string | undefined;
  resolved: boolean;
}

const CANCELLED_OUTCOME = { outcome: { outcome: "cancelled" as const } };

function strong(id: string): NativeRef {
  return { id, strength: "strong" };
}

function failureFromError(error: unknown, fallback: string): Failure {
  if (error instanceof JsonRpcError) {
    return { class: "provider_error", message: error.message === "" ? fallback : error.message, code: String(error.code), retryable: true };
  }
  const callError = toCallError(error);
  if (callError?.code === "transport") return { class: "transport_error", message: callError.message, retryable: true };
  return { class: "provider_error", message: error instanceof Error ? error.message : fallback, retryable: true };
}

/** How a turn ends for an ACP stop reason. v1 and v2 share the names; v2 adds `error`. */
function stopOutcome(stopReason: string | null | undefined, error: { code?: unknown; message?: unknown } | null | undefined): { status: "completed" | "interrupted" | "failed"; failure?: Failure; notice?: string } {
  switch (stopReason) {
    case "end_turn":
      return { status: "completed" };
    case "cancelled":
      return { status: "interrupted" };
    case "error":
      return {
        status: "failed",
        failure: {
          class: "provider_error",
          message: typeof error?.message === "string" && error.message !== "" ? error.message : "The agent reported an error.",
          ...(typeof error?.code === "number" ? { code: String(error.code) } : {}),
          retryable: true,
        },
      };
    case "max_tokens":
      return { status: "completed", notice: "The agent stopped at its token limit." };
    case "max_turn_requests":
      return { status: "completed", notice: "The agent stopped at its limit of model requests for one turn." };
    case "refusal":
      return { status: "completed", notice: "The agent refused to continue." };
    default:
      // ACP: an idle state may omit the reason; the turn ended, but nobody said why.
      return { status: "completed", notice: `The agent ended the turn without a known stop reason (${String(stopReason)}).` };
  }
}

/**
 * ACP v1 tool updates carry only the fields that changed, and `null` changes nothing. ACP v1 Tool Calls
 * (https://agentclientprotocol.com/protocol/v1/tool-calls.md) says: "Only the fields being changed need to be
 * included"; for `rawInput` and `rawOutput`, "On a tool call update, both [omission and `null`] leave the previously
 * reported value unchanged"; for `name`, "Omission and `null` both leave the existing name unchanged". v1 defines no
 * way to clear a field: clearing with `null` arrived with v2, whose `tool_call_update` is "Now an explicit upsert with
 * omit/`null`/value patch semantics" (v2 migration guide). So a v1 update drops its `null` fields before it is applied
 * as a patch; `[]` still replaces a collection.
 */
function v1ToolUpdate(update: AcpToolCall): AcpToolCall {
  return Object.fromEntries(Object.entries(update).filter(([, value]) => value !== null)) as unknown as AcpToolCall;
}

/** A v2 command subject's command and directory, both or neither. */
type SubjectCommand = { readonly command: string; readonly cwd: string } | { readonly command?: undefined; readonly cwd?: undefined };

/**
 * The command and directory of an ACP v2 `command` permission subject (`CommandPermissionSubject`: `command`, a
 * string, and `cwd`, an absolute path, both required), or `{}` when either is malformed. The command must be a string
 * that is not blank and holds no NUL byte, and goes to the host exactly as sent; the directory must be a string that
 * is an absolute path (`path.isAbsolute` on the machine where the agent runs) and holds no NUL byte. No process runs a
 * command line, and no file system opens a path, with a NUL byte in it. A subject without a directory gives no
 * command either: nobody would know where it runs.
 */
function commandSubject(subject: { readonly command?: unknown; readonly cwd?: unknown }): SubjectCommand {
  const { command, cwd } = subject;
  if (typeof command !== "string" || command.trim() === "" || command.includes("\0")) return {};
  if (typeof cwd !== "string" || cwd.includes("\0") || !path.isAbsolute(cwd)) return {};
  return { command, cwd };
}

/**
 * What a native session's frames said of one of its calls, beyond the current transcript's `ToolState`: what a later v2
 * command subject about the call must agree with. ACP v2 tool call ids are the session's ("Unique identifier for this
 * tool call within the session"), and a call can go on as background work after its turn ends. The session keeps one
 * for a call:
 * - that only permission requests' embedded tool calls named (`ToolCallPermissionSubject.toolCall`: "Clients apply this
 *   to their stored tool call exactly like a `tool_call_update` notification ... A first-seen `toolCallId` creates the
 *   tool call"), for which the driver opens no item;
 * - of a turn that ended, folded in from its `ToolState` (`#keepCalls`);
 * - that a v2 frame named while no turn was active.
 * It holds whether every frame that set the call's `kind` set `execute` (a call starts as `other`), and, for a flavor
 * with a permission reader, every name and kind they sent and whether one was marked. While the call is open, it also
 * holds what the call last said of itself (`open`).
 */
interface CallIdentity {
  everyKindExecute: boolean;
  seen: { readonly names: Set<string | undefined>; readonly kinds: Set<string | undefined>; marked: boolean } | undefined;
  /**
   * The call's name, title, kind and input as its frames last left them, while the call is open: a later frame about it
   * is a patch of the stored call, whose omitted fields keep these values (ACP v2 `ToolCallUpdate`), so the item a later
   * turn opens for it starts from them. ACP keeps a call whose work goes on past its turn `pending`, `in_progress` or
   * `paused`, and "does not reopen a tool call that has a final status", so a call that reached one keeps none.
   */
  open: CallFields | undefined;
}

/** What an open call last said of itself (`CallIdentity.open`): its ACP `title`, `name`, `kind` and `rawInput`, and its label (`ToolState.name`). */
interface CallFields {
  title: string | undefined;
  name: string | undefined;
  kind: string | undefined;
  input: unknown;
  label: string;
}

/** Applies one tool call frame to an open call's fields as a patch: an omitted field keeps its value, `null` clears it (v1 frames come without their `null`s). */
function patchCallFields(fields: CallFields, update: AcpToolCall): void {
  if (update.title !== undefined) {
    fields.title = update.title ?? undefined;
    if (update.title !== null) fields.label = update.title;
  }
  if (update.name !== undefined) fields.name = update.name ?? undefined;
  if (update.kind !== undefined) fields.kind = update.kind ?? undefined;
  if (update.rawInput !== undefined) fields.input = update.rawInput ?? undefined;
}

/**
 * Whether a call stays an execute call in every frame after one more frame with `kind`: a call the session never saw
 * (`earlier` undefined) is opened, so only `execute` counts; a call it saw is patched, so a frame that leaves the kind
 * out keeps it, and `null` resets it to `other`.
 */
function everyKindExecuteAfter(earlier: CallIdentity | undefined, kind: string | null | undefined): boolean {
  if (earlier === undefined) return kind === "execute";
  return earlier.everyKindExecute && (kind === undefined || kind === "execute");
}

/** Every name and kind, and any mark, of two records of one call. */
function mergedSeen(first: AcpSeenToolCall | undefined, second: AcpSeenToolCall | undefined): AcpSeenToolCall | undefined {
  if (first === undefined) return second;
  if (second === undefined) return first;
  return { names: new Set([...first.names, ...second.names]), kinds: new Set([...first.kinds, ...second.kinds]), marked: first.marked || second.marked };
}

/**
 * The text a user item shows. For the turn's prompt, the agent's copy of what the driver sent (whole, or the chunks
 * so far) shows the host's own text: the instructions the driver put before it are not the user's words. A copy the
 * agent changed, such as a redaction, shows the agent's text, still without the driver's instruction prefix.
 */
function userItemText(message: UserMessageState): string {
  const prompt = message.prompt;
  if (prompt === undefined) return message.native;
  if (message.native === prompt.sent || (!message.replaced && prompt.sent.startsWith(message.native))) return prompt.hostText;
  if (prompt.instructions !== "" && message.native.startsWith(prompt.instructions)) return message.native.slice(prompt.instructions.length).replace(/^\s+/, "");
  return message.native;
}

export class AcpSession implements Session {
  readonly id: string;
  readonly #host: HostServices<unknown>;
  readonly #settings: AcpSessionSettings;
  readonly #input: OpenSessionInput;
  readonly #sequencer: EventSequencer;
  readonly #threads = new Map<string, ThreadState>();
  readonly #threadsByNative = new Map<string, string>();
  readonly #turnsById = new Map<string, TurnState>();
  readonly #requests = new Map<string, PendingRequest>();
  readonly #requestsByRpcId = new Map<string, PendingRequest>();
  readonly #responses = new Map<string, Promise<void>>();
  readonly #turnKeys = new Map<string, Promise<StartTurnResult>>();
  /** Native sessions whose history the agent is replaying for `session/load`; their updates are not live output. */
  readonly #replaying = new Set<string>();
  /**
   * v2: native sessions being resumed whose current-state snapshot arrived (it ends any replay). The snapshot and the
   * live updates after it wait here until the session's thread is registered, then are applied in order.
   */
  readonly #resumed = new Map<string, Array<V1.SessionNotification | V2.UpdateSessionNotification>>();
  #capabilities: Capabilities | undefined;
  readonly #forkAcrossDirectories: boolean;
  #connection: Promise<AcpConnection> | undefined;
  #current: AcpConnection | undefined;
  #generation = 0;
  #closed = false;
  /** For an agent whose launch fixes its mode: the mode the session's agent process runs, undefined for none named. */
  #launchMode: string | undefined;
  /** For such an agent: whether the session's first thread has decided the launch mode. */
  #launchDecided = false;
  /** Places each subagent under the call that spawned or launched it: a child's transcript, or a launch's record (`AcpSessionSettings.subagents`). */
  readonly #children = new ChildScopes({ emit: (body, place) => this.#emit(body, place) });
  /** Every subagent, by the key its frames carry. */
  readonly #childByKey = new Map<string, ChildState>();
  /** Child sessions a replay announced, by session id: their owner session and label. A replayed frame of theirs is history; a live one finds its parent. */
  readonly #replayedChildren = new Map<string, { readonly ownerSessionId: string; readonly name: string | undefined }>();
  /** Frames of sessions nobody announced, waiting for the spawn call that names them (`AcpChildTranscripts.lateChildSessions`). */
  readonly #unbound = new Map<string, SessionParams[]>();
  /** Sessions whose waiting frames passed MAX_PENDING_CHILD_EVENTS: their frames pass on as they come. */
  readonly #unboundPassed = new Set<string>();

  constructor(host: HostServices<unknown>, settings: AcpSessionSettings, input: OpenSessionInput, id: string) {
    this.id = id;
    this.#host = host;
    this.#settings = settings;
    this.#input = input;
    this.#forkAcrossDirectories = settings.forkAcrossDirectories;
    this.#sequencer = new EventSequencer({ sessionId: id });
  }

  /** Starts the agent, then announces the session's capabilities. */
  async open(): Promise<void> {
    await this.#agent();
    this.#emit({ type: "capabilities.updated", capabilities: this.capabilities() });
    this.#emit({ type: "session.state", state: "ready" });
  }

  /** The protocol version the agent negotiated. */
  get protocolVersion(): AcpVersion {
    if (this.#current === undefined) throw callErrors.invalidState("agent_not_running");
    return this.#current.version;
  }

  capabilities(): Capabilities {
    if (this.#capabilities === undefined) throw callErrors.invalidState("session_not_open");
    return this.#capabilities;
  }

  events(options?: { fromSeq?: number }): AsyncIterable<AriEvent> {
    return this.#sequencer.events(options?.fromSeq === undefined ? {} : { fromSeq: options.fromSeq });
  }

  async createThread(input: CreateThreadInput): Promise<AppliedThread> {
    this.#open();
    // An agent whose launch fixes its mode starts in the first thread's.
    await this.#decideLaunch(input.policy);
    const agent = await this.#agent();
    const cwd = await this.#settings.canonicalPath(input.cwd);
    const launch = this.#launchFor(input.launch);
    const servers = this.#mcpFor(launch);
    const instructions = this.#instructions(agent, launch, input.context);
    const created = await this.#newNative(agent, cwd, servers, instructions.systemPrompt);
    // The agent's modes come with its session: a host's mode it has no mode for is refused before the thread exists.
    this.#refuseUnoffered(input.policy, created);
    const state = this.#register(created.sessionId, cwd, input.policy, servers, input.title, undefined, sessionModesOf(created));
    this.#giveInstructions(state, instructions);
    this.#passMeta(created._meta, "session/new", "result", created.sessionId);
    this.#setOptions(state, created.configOptions ?? undefined);
    const commands = (created as V2.NewSessionResponse).availableCommands;
    if (commands !== undefined) this.#emit({ type: "commands.updated", commands: slashCommands(commands) }, { threadId: state.thread.id });
    await this.#applyConfig(state, input.config);
    await this.#applyMode(agent, state, input.policy, true);
    return { ...state.thread, appliedConfig: this.#currentConfig(state) };
  }

  async resumeThread(input: ResumeThreadInput): Promise<AppliedThread> {
    this.#open();
    const nativeId = "handle" in input.native ? input.native.handle : input.native.id;
    if (nativeId === null || nativeId === "") throw callErrors.validation([{ message: "resumeThread needs a native session id or handle", path: ["native"] }]);
    let agent = await this.#agent();
    const knownId = this.#threadsByNative.get(nativeId);
    const known = knownId === undefined ? undefined : this.#threads.get(knownId);
    const held = known !== undefined && known.generation === this.#generation;
    // A history read changes nothing. ACP opens a session only live (`session/resume`, `session/load`), so it has no read-only history.
    if (input.purpose === "history") {
      if (held) return { ...known.thread, appliedConfig: this.#currentConfig(known) };
      throw callErrors.unsupported("resumeThread.purpose.history", "An ACP agent opens a session only to run it (session/resume or session/load), so the driver cannot read its history without a live runtime");
    }
    if (held) return this.#resumeHeld(agent, known, input);
    // An agent whose launch fixes its mode starts in the first thread's: a restart gives a new connection.
    if (await this.#decideLaunch(input.policy ?? known?.policy)) agent = await this.#agent();
    const givenCwd = input.policy?.cwd ?? known?.cwd;
    if (givenCwd === undefined || givenCwd === "") {
      throw callErrors.validation([{ message: "an ACP agent resumes a session in a directory: pass policy.cwd", path: ["policy", "cwd"] }]);
    }
    const cwd = await this.#settings.canonicalPath(givenCwd);
    // No policy names no mode: the driver enforces none, and the agent applies its own.
    const policy: RuntimePolicy = input.policy ?? known?.policy ?? { interaction: "default", cwd };
    const launch = this.#launchFor(input.launch);
    const servers = this.#mcpFor(launch);
    // The host's launch instructions reach a resumed session as they reach a new one: `system` on the request that
    // opens it (session/resume and session/load take a system prompt too), the rest in its first prompt.
    const instructions = this.#instructions(agent, launch, undefined);
    let reason: string;
    try {
      const resumed = await this.#resumeNative(agent, nativeId, cwd, servers, instructions.systemPrompt ?? known?.systemPrompt);
      // The thread runs the resume's policy, else the one it had: a resume that loads a session starts it, so its mode is set again.
      const resumedPolicy: RuntimePolicy = { ...(input.policy ?? policy), cwd };
      this.#refuseUnoffered(resumedPolicy, resumed, known);
      const state = known ?? this.#register(nativeId, cwd, resumedPolicy, servers, undefined, undefined, sessionModesOf(resumed));
      if (known !== undefined) known.modes = sessionModesOf(resumed) ?? known.modes;
      state.generation = this.#generation;
      this.#giveInstructions(state, instructions);
      if (known !== undefined) this.#emit({ type: "thread.upsert", thread: state.thread }, { threadId: state.thread.id });
      this.#applyResumed(state);
      this.#passMeta(resumed?._meta, "session/resume", "result", nativeId);
      this.#setOptions(state, resumed?.configOptions ?? undefined);
      if (input.policy !== undefined && known !== undefined) state.policy = resumedPolicy;
      this.#refreshMode(state);
      await this.#applyConfig(state, input.config);
      await this.#applyMode(agent, state, state.policy, true);
      return { ...state.thread, appliedConfig: this.#currentConfig(state) };
    } catch (error) {
      // Only a session the agent reports missing is replaced. ACP has no error for a session another process holds,
      // so any other refusal (and an agent that cannot resume at all) goes to the caller.
      if (!(error instanceof JsonRpcError) || error.code !== ACP_ERRORS.resourceNotFound) throw callErrorFrom(error, "session/resume");
      reason = error.message;
    }
    // The agent has no such session: start a fresh one, and say so, because the old context is gone.
    const fresh = await this.#newNative(agent, cwd, servers, instructions.systemPrompt);
    this.#refuseUnoffered(policy, fresh);
    const threadId = deriveId({ kind: "thread", native: strong(fresh.sessionId), identityVersion: ACP_IDENTITY_VERSION });
    this.#emit(
      { type: "session.replaced", previousNativeId: nativeId, reason: `The ACP agent could not resume session ${nativeId}: ${reason}`, contextLost: true, showRuntimeNote: true },
      { threadId },
    );
    const state = this.#register(fresh.sessionId, cwd, { ...policy, cwd }, servers, undefined, undefined, sessionModesOf(fresh));
    this.#giveInstructions(state, instructions);
    this.#setOptions(state, fresh.configOptions ?? undefined);
    await this.#applyConfig(state, input.config);
    await this.#applyMode(agent, state, state.policy, true);
    return { ...state.thread, appliedConfig: this.#currentConfig(state) };
  }

  /**
   * A resume of a session this ARI session holds open. Its config and policy
   * take effect as on a turn (`session/set_config_option`); its first-prompt
   * instructions go at the top of the next prompt. ACP fixes a session's MCP
   * servers and system prompt when it opens it, so a resume that brings other
   * ones is refused, as is any change while a turn runs.
   */
  async #resumeHeld(agent: AcpConnection, thread: ThreadState, input: ResumeThreadInput): Promise<AppliedThread> {
    const launch = input.launch === undefined ? undefined : this.#launchFor(input.launch);
    const instructions = launch === undefined ? undefined : this.#instructions(agent, launch, undefined);
    if (launch !== undefined && JSON.stringify(this.#mcpFor(launch)) !== JSON.stringify(thread.mcp)) {
      throw callErrors.invalidState("session_open", `ACP fixes a session's MCP servers when it opens it, and session ${thread.nativeId} is open: a resume cannot change them`);
    }
    if (instructions?.systemPrompt !== undefined && JSON.stringify(instructions.systemPrompt) !== JSON.stringify(thread.systemPrompt)) {
      throw callErrors.invalidState("session_open", `ACP takes a session's system prompt when it opens it, and session ${thread.nativeId} is open: a resume cannot change it`);
    }
    const changes = input.config !== undefined || input.policy !== undefined || (instructions?.firstMessage.length ?? 0) > 0;
    if (changes && thread.active !== undefined) throw callErrors.invalidState("turn_active", `Thread ${thread.thread.id} runs a turn; resume it with new settings once the turn ends`);
    const policy = input.policy === undefined ? undefined : keepingMode({ ...input.policy, cwd: thread.cwd }, thread.policy);
    // A mode the agent has none for, or one the session's launch does not run, is refused before anything changes.
    if (policy !== undefined) this.#refuseHeld(thread, policy, input.policy?.mode !== undefined);
    if (instructions !== undefined) this.#giveInstructions(thread, instructions);
    if (policy !== undefined) thread.policy = policy;
    this.#refreshMode(thread);
    await this.#applyConfig(thread, input.config);
    // Only a resume that names a mode sets it: one without keeps the mode the agent runs.
    if (input.policy?.mode !== undefined) await this.#applyMode(agent, thread, thread.policy, false);
    return { ...thread.thread, appliedConfig: this.#currentConfig(thread) };
  }

  async forkThread(input: ForkThreadInput): Promise<Thread> {
    this.#open();
    const capabilities = this.capabilities();
    if (!capabilities.threads.fork.supported) throw callErrors.unsupported("threads.fork");
    if (input.at.type === "turn") throw callErrors.unsupported("threads.fork.fromTurn");
    if (input.at.type === "item") throw callErrors.unsupported("threads.fork.fromItem");
    const source = this.#thread(input.threadId);
    const cwd = input.cwd === undefined ? source.cwd : await this.#settings.canonicalPath(input.cwd);
    const crossesDirectory = cwd !== source.cwd;
    if (crossesDirectory && !capabilities.threads.fork.crossCwd) throw callErrors.unsupported("threads.fork.crossCwd");
    this.#refuseLaunch(input.policy);
    const agent = await this.#agent();
    await this.#ensureLoaded(agent, source);
    const params = { sessionId: source.nativeId, cwd, mcpServers: mcpServers(agent.version, source.mcp) };
    let forked: V1.ForkSessionResponse | V2.ForkSessionResponse;
    try {
      forked = agent.version === 1 ? await agent.requestV1("session/fork", params as V1.ForkSessionRequest) : await agent.requestV2("session/fork", params as V2.ForkSessionRequest);
    } catch (error) {
      // ACP lets an agent refuse a fork into another directory: that refusal is the agent's answer for this fork only.
      throw callErrorFrom(error, "session/fork");
    }
    const policy = input.policy ?? { ...source.policy, cwd };
    this.#refuseUnoffered(policy, forked);
    const state = this.#register(forked.sessionId, cwd, policy, source.mcp, undefined, { threadId: source.thread.id }, sessionModesOf(forked));
    this.#passMeta(forked._meta, "session/fork", "result", forked.sessionId);
    this.#setOptions(state, forked.configOptions ?? undefined);
    await this.#applyConfig(state, input.config);
    await this.#applyMode(agent, state, policy, true);
    return state.thread;
  }

  canRelease(): boolean {
    return false;
  }

  async release(): Promise<void> {
    throw callErrors.unsupported("sessions.release");
  }

  startTurn(input: StartTurnInput): Promise<StartTurnResult> {
    this.#open();
    // A retry with the same clientTurnKey never sends twice.
    const prior = this.#turnKeys.get(input.clientTurnKey);
    if (prior !== undefined) return prior;
    const started = this.#startTurn(input);
    this.#turnKeys.set(input.clientTurnKey, started);
    started.catch(() => this.#turnKeys.delete(input.clientTurnKey));
    return started;
  }

  async #startTurn(input: StartTurnInput): Promise<StartTurnResult> {
    const thread = this.#thread(input.threadId);
    if (input.intent !== "start") return { status: "unsupported", capability: `turns.${input.intent}` };
    if ((input.context?.synthetic ?? []).length > 0) return { status: "unsupported", capability: "context.syntheticContext" };
    if (thread.active !== undefined) throw callErrors.invalidState("previous_turn_active", "A turn is still running on this thread");
    const agent = await this.#agent();
    await this.#ensureLoaded(agent, thread);
    // A turn's policy without a mode keeps the thread's: the driver answers that turn's requests as the thread's mode says.
    const policy = input.policy === undefined ? thread.policy : keepingMode(input.policy, thread.policy);
    const launchRefusal = this.#launchRefusal(input.policy === undefined ? undefined : policy);
    if (launchRefusal !== undefined) return { status: "unsupported", capability: launchRefusal.capability };
    const found = this.#modeSwitch(thread);
    const setsMode = input.policy?.mode !== undefined && found !== undefined;
    if (setsMode && modeFor(policy, found, this.#agentModes) === undefined) return { status: "unsupported", capability: noModeFor(policy, found, this.#agentModes).capability };
    await this.#applyConfig(thread, input.config);
    if (setsMode) {
      // The agent keeps the mode after the turn, so the thread runs it from now on.
      await this.#applyMode(agent, thread, policy, false);
      thread.policy = { ...policy, cwd: thread.cwd };
      this.#refreshMode(thread);
    }
    const instructions = [...thread.pendingInstructions, ...[input.context?.system, input.context?.developer].filter((text): text is string => text !== undefined && text !== "")];
    const blocks = await this.#promptBlocks(agent, input.content);
    const prompt = instructions.length === 0 ? blocks : [{ type: "text" as const, text: instructions.join("\n\n") }, ...blocks];
    thread.pendingInstructions = [];
    const sent: SentPrompt = { sent: contentText(prompt), instructions: instructions.join("\n\n"), hostText: promptText(input.content) };
    const turn = this.#openTurn(thread, "user", { clientTurnKey: input.clientTurnKey, hostTag: input.hostTag, policy, prompt: sent });

    if (agent.version === 1) {
      // v1: the response to session/prompt is the end of the turn.
      agent.requestV1("session/prompt", { sessionId: thread.nativeId, prompt: prompt as V1.ContentBlock[] }).then(
        (response) => {
          this.#passMeta(response._meta, "session/prompt", "result", thread.nativeId);
          this.#finish(turn, response.stopReason, undefined);
        },
        (error: unknown) => {
          if (turn.settled) return;
          this.#settle(turn, "failed", failureFromError(error, "The agent failed the turn."));
        },
      );
      return { status: "accepted", turnId: turn.id, accepted: "started" };
    }

    // v2: the response only says the prompt was accepted; the turn ends on the idle state.
    try {
      const response = await agent.requestV2("session/prompt", { sessionId: thread.nativeId, prompt: prompt as V2.ContentBlock[], idempotencyKey: input.clientTurnKey });
      this.#passMeta(response._meta, "session/prompt", "result", thread.nativeId);
      return { status: "accepted", turnId: turn.id, accepted: "started", providerMessageId: response.messageId };
    } catch (error) {
      // An error response means the agent never inserted the prompt.
      if (!turn.settled) this.#settle(turn, "failed", failureFromError(error, "The agent did not accept the prompt."));
      throw callErrorFrom(error, "session/prompt");
    }
  }

  async interruptTurn(input: InterruptTurnInput): Promise<void> {
    this.#open();
    const turn = this.#turnsById.get(input.turnId);
    if (turn === undefined || turn.settled) return;
    const thread = this.#thread(turn.threadId);
    const agent = this.#current;
    if (agent === undefined) return;
    if (input.restartRuntime === true) {
      // Stop by ending the process; the threads load again on the next call.
      this.#current = undefined;
      this.#connection = undefined;
      await agent.close();
      this.#settle(turn, "interrupted");
      return;
    }
    if (agent.version === 1) {
      await agent.notifyV1("session/cancel", { sessionId: thread.nativeId });
      // ACP v1: after session/cancel the client answers every pending permission request of the session as cancelled.
      // A child session's requests are not the session's: they wait for the child (ACP v1 subagents, "Pending requests").
      for (const pending of [...this.#requests.values()]) if (pending.threadId === thread.thread.id && pending.childKey === undefined && !pending.resolved) this.#abandon(pending);
      return;
    }
    // ACP v2: the agent cancels the permission requests the cancelled work no longer needs.
    await agent.notifyV2("session/cancel", { sessionId: thread.nativeId });
  }

  respond(input: RespondInput): Promise<void> {
    this.#open();
    // The same (requestId, responseKey) gets the same outcome, and reaches the agent once.
    const key = `${input.requestId}\u0000${input.responseKey}`;
    const prior = this.#responses.get(key);
    if (prior !== undefined) return prior;
    const pending = this.#requests.get(input.requestId);
    let outcome: Promise<void>;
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

  async #answer(pending: PendingRequest, input: RespondInput): Promise<void> {
    if (input.custom !== undefined) throw callErrors.unsupported("requests.allowCustomAnswer");
    // Reply with the agent's own option id, never a label.
    const option = (pending.request.options ?? []).find((candidate) => candidate.optionId === input.optionId);
    if (option === undefined) throw callErrors.validation([{ message: `the request offers no option ${String(input.optionId)}`, path: ["optionId"] }]);
    pending.resolved = true;
    pending.reply({ outcome: { outcome: "selected", optionId: option.optionId } });
    this.#forgetRequest(pending);
    this.#emit(
      { type: "request.upsert", request: { id: pending.request.id, status: "resolved" } },
      { threadId: pending.threadId, ...(pending.turnId === undefined ? {} : { turnId: pending.turnId }) },
    );
  }

  async planConfigChange(input: PlanConfigChangeInput): Promise<ConfigChangePlan> {
    const thread = this.#thread(input.threadId);
    const unknown = Object.keys(input.changes).filter((key) => !thread.options.has(key));
    if (unknown.length > 0) return { type: "reject", reason: `The agent offers no config option ${unknown.join(", ")}` };
    return { type: "apply_next_turn" };
  }

  async ext(ns: string, method: string, params: unknown): Promise<unknown> {
    this.#open();
    if (ns !== ACP_EXTENSION.ns) throw callErrors.unsupported(`extensions.${ns}`);
    if (!method.startsWith("_")) throw callErrors.validation([{ message: "ACP extension methods start with _", path: ["method"] }]);
    const agent = await this.#agent();
    return agent.extension(method, params).catch((error: unknown) => {
      throw callErrorFrom(error, method);
    });
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    for (const pending of [...this.#requests.values()]) if (!pending.resolved) this.#abandon(pending);
    const connection = this.#connection;
    this.#connection = undefined;
    this.#current = undefined;
    if (connection !== undefined) await (await connection.catch(() => undefined))?.close();
    this.#passOnUnbound();
    this.#sequencer.close();
  }

  // Internals.

  #open(): void {
    if (this.#closed) throw callErrors.invalidState("session_closed");
  }

  #emit(body: AriEventBody, envelope: { threadId?: string; turnId?: string; hostTag?: string } = {}): void {
    if (this.#sequencer.closed) return;
    this.#sequencer.emit({ body, ...envelope });
  }

  #turnEnvelope(turn: TurnState): { threadId: string; turnId: string; hostTag?: string } {
    return { threadId: turn.threadId, turnId: turn.id, ...(turn.hostTag === undefined ? {} : { hostTag: turn.hostTag }) };
  }

  #thread(threadId: string): ThreadState {
    const thread = this.#threads.get(threadId);
    if (thread === undefined) throw callErrors.notFound({ resource: "thread", id: threadId });
    return thread;
  }

  #refreshCapabilities(): void {
    if (this.#current === undefined) return;
    const offersModel = [...this.#threads.values()].some((thread) => [...thread.options.values()].some((entry) => entry.ari.category === "model"));
    const runtimeModes = this.#declaredModes();
    const childSessions = this.#current.version === 2 || this.#settings.advertiseSubagents !== false;
    const base = acpCapabilities(this.#current.handshake, { forkAcrossDirectories: this.#forkAcrossDirectories, childSessions, offersModel, ...(runtimeModes === undefined ? {} : { runtimeModes }) });
    const next = this.#settings.adjustCapabilities?.(base, this.#current.handshake) ?? base;
    const changed = this.#capabilities !== undefined && JSON.stringify(next) !== JSON.stringify(this.#capabilities);
    this.#capabilities = next;
    if (changed) this.#emit({ type: "capabilities.updated", capabilities: next });
  }

  #launchFor(threadLaunch: LaunchContext | undefined): LaunchContext {
    const session = this.#input.launch ?? {};
    const thread = threadLaunch ?? {};
    return {
      appendSystemPrompt: [...(session.appendSystemPrompt ?? []), ...(thread.appendSystemPrompt ?? [])],
      developerPrompt: [...(session.developerPrompt ?? []), ...(thread.developerPrompt ?? [])],
      mcpServers: [...(session.mcpServers ?? []), ...(thread.mcpServers ?? [])],
      dynamicTools: [...(session.dynamicTools ?? []), ...(thread.dynamicTools ?? [])],
    };
  }

  /** The host's MCP servers, checked against the transports the agent accepts. Their names stay exactly as the host chose them. */
  #mcpFor(launch: LaunchContext): LaunchMcpServer[] {
    if ((launch.dynamicTools ?? []).length > 0) throw callErrors.unsupported("tools.dynamicTools");
    const servers = launch.mcpServers ?? [];
    const accepted = this.capabilities().mcp.acceptsHostServers;
    for (const server of servers) {
      if (!accepted.includes(server.transport)) {
        throw callErrors.unsupported("mcp.acceptsHostServers", `The ACP agent does not accept ${server.transport} MCP servers (server ${server.name})`);
      }
    }
    return [...servers];
  }

  async #promptBlocks(agent: AcpConnection, content: readonly ContentBlock[]): Promise<Array<V1.ContentBlock | V2.ContentBlock>> {
    const blocks: Array<V1.ContentBlock | V2.ContentBlock> = [];
    const images = acceptsImages(agent.version, agent.handshake.agentCapabilities);
    for (const block of content) {
      if (block.type === "text") blocks.push({ type: "text", text: block.text });
      else if (block.type === "resource_link") {
        blocks.push({
          type: "resource_link",
          uri: block.uri,
          name: block.name ?? block.uri,
          ...(block.mimeType === undefined ? {} : { mimeType: block.mimeType }),
          ...(block.description === undefined ? {} : { description: block.description }),
          ...(block.size === undefined ? {} : { size: block.size }),
        } as V1.ContentBlock);
      } else if (block.type === "image" && images && block.data !== undefined) {
        const image = imageBlock(block);
        if (image !== undefined) blocks.push(image);
      } else if (block.type === "image" && block.url !== undefined) {
        blocks.push({ type: "resource_link", uri: block.url, name: "image", ...(block.mimeType === undefined ? {} : { mimeType: block.mimeType }) } as V1.ContentBlock);
      } else {
        // A file, or an image the host stores: the agent gets a link to the host's copy. A path grants no access by itself.
        const ref = block.type === "file" ? block.attachmentRef : block.type === "image" ? block.attachmentRef : undefined;
        if (ref === undefined) throw callErrors.validation([{ message: "an image needs data, url or attachmentRef", path: ["content"] }]);
        const resolved = await this.#host.attachments.resolve(ref);
        if (resolved === null) throw callErrors.attachmentUnreadable(ref, `The host cannot provide attachment ${ref}`);
        const name = block.type === "file" ? (block.name ?? resolved.path.split("/").pop() ?? ref) : (resolved.path.split("/").pop() ?? ref);
        blocks.push({ type: "resource_link", uri: `file://${resolved.path}`, name, mimeType: resolved.mime, size: resolved.size } as V1.ContentBlock);
      }
    }
    return blocks;
  }

  async #newNative(agent: AcpConnection, cwd: string, servers: readonly LaunchMcpServer[], systemPrompt: SystemPrompt | undefined): Promise<V1.NewSessionResponse | V2.NewSessionResponse> {
    const params = { cwd, mcpServers: mcpServers(agent.version, servers), ...(systemPrompt === undefined ? {} : { systemPrompt }) };
    try {
      return agent.version === 1 ? await agent.requestV1("session/new", params as V1.NewSessionRequest) : await agent.requestV2("session/new", params as V2.NewSessionRequest);
    } catch (error) {
      throw callErrorFrom(error, "session/new");
    }
  }

  /**
   * Loads a stored native session into the running agent, without replaying its history as live output. A v2 agent's
   * current-state snapshot, and what follows it, is held for `#applyResumed` once the caller has registered the thread.
   */
  async #resumeNative(
    agent: AcpConnection,
    nativeId: string,
    cwd: string,
    servers: readonly LaunchMcpServer[],
    systemPrompt: SystemPrompt | undefined,
  ): Promise<ResumedSession | undefined> {
    const params = { sessionId: nativeId, cwd, mcpServers: mcpServers(agent.version, servers), ...(systemPrompt === undefined ? {} : { systemPrompt }) };
    this.#replaying.add(nativeId);
    try {
      if (agent.version === 2) return await agent.requestV2("session/resume", params as V2.ResumeSessionRequest);
      const method = v1ResumeMethod(agent.handshake);
      if (method === undefined) throw callErrors.unsupported("acp.session/resume", "The ACP agent cannot resume or load sessions");
      if (method === "session/resume") return await agent.requestV1("session/resume", params as V1.ResumeSessionRequest);
      return (await agent.requestV1("session/load", params as V1.LoadSessionRequest)) ?? undefined;
    } catch (error) {
      this.#resumed.delete(nativeId);
      throw error;
    } finally {
      this.#replaying.delete(nativeId);
    }
  }

  /** Applies, in order, what a v2 agent sent from its resume snapshot on, now that the session's thread is registered. */
  #applyResumed(thread: ThreadState): void {
    const held = this.#resumed.get(thread.nativeId);
    if (held === undefined) return;
    this.#resumed.delete(thread.nativeId);
    const version = this.#current?.version ?? this.#settings.maxProtocolVersion;
    for (const params of held) this.#onUpdate(version, params);
  }

  /** How the host's instructions reach the agent: `system` on the request that opens the session when the agent takes a system prompt, the rest in the first prompt. */
  #instructions(agent: AcpConnection, launch: LaunchContext, context: { readonly system?: string; readonly developer?: string } | undefined): Instructions {
    const systemTexts = [...(launch.appendSystemPrompt ?? []), ...(context?.system === undefined ? [] : [context.system])].filter((text) => text !== "");
    const developerTexts = [...(launch.developerPrompt ?? []), ...(context?.developer === undefined ? [] : [context.developer])].filter((text) => text !== "");
    if (!agentTakesSystemPrompt(agent.handshake)) return { systemPrompt: undefined, firstMessage: [...systemTexts, ...developerTexts] };
    const systemPrompt: SystemPrompt | undefined = systemTexts.length === 0 ? undefined : { mode: "append", content: [{ type: "text", text: systemTexts.join("\n\n") }] };
    return { systemPrompt, firstMessage: developerTexts };
  }

  /** Keeps a thread's system prompt for reloads, and queues its first-message instructions once. */
  #giveInstructions(thread: ThreadState, instructions: Instructions): void {
    thread.systemPrompt = instructions.systemPrompt ?? thread.systemPrompt;
    thread.pendingInstructions = [...new Set([...thread.pendingInstructions, ...instructions.firstMessage])];
  }

  /** Loads a thread's session again after the agent process was restarted. */
  async #ensureLoaded(agent: AcpConnection, thread: ThreadState): Promise<void> {
    if (thread.generation === this.#generation) return;
    let reloaded: ResumedSession | undefined;
    try {
      reloaded = await this.#resumeNative(agent, thread.nativeId, thread.cwd, thread.mcp, thread.systemPrompt);
    } catch (error) {
      throw callErrors.invalidState("native_session_lost", `The ACP agent could not load session ${thread.nativeId} again after a restart: ${error instanceof Error ? error.message : String(error)}`);
    }
    thread.generation = this.#generation;
    this.#applyResumed(thread);
    // The new process opened the session afresh: the agent may be back in its own mode, so the thread's is set again.
    thread.modes = sessionModesOf(reloaded) ?? thread.modes;
    this.#setOptions(thread, reloaded?.configOptions ?? undefined);
    this.#refreshMode(thread);
    await this.#applyMode(agent, thread, thread.policy, true);
  }

  #register(nativeId: string, cwd: string, policy: RuntimePolicy, servers: readonly LaunchMcpServer[], title: string | undefined, forkedFrom: Thread["forkedFrom"] | undefined, modes: SessionModes | undefined): ThreadState {
    const id = deriveId({ kind: "thread", native: strong(nativeId), identityVersion: ACP_IDENTITY_VERSION });
    const thread: Thread = {
      id,
      native: strong(nativeId),
      cwd,
      status: "idle",
      handle: nativeId,
      identityVersion: ACP_IDENTITY_VERSION,
      ...(title === undefined ? {} : { title }),
      ...(forkedFrom === undefined ? {} : { forkedFrom }),
      effectiveMode: threadMode(policy, modeSwitch([], modes, this.#agentModes), this.#agentModes, this.#launchMode),
    };
    const state: ThreadState = {
      thread,
      nativeId,
      cwd,
      policy,
      modes,
      mcp: servers,
      pendingInstructions: [],
      systemPrompt: undefined,
      options: new Map(),
      active: undefined,
      generation: this.#generation,
      nextTurnOrdinal: 0,
      calls: new Map(),
      nextRequestOrdinal: 0,
    };
    this.#threads.set(id, state);
    this.#threadsByNative.set(nativeId, id);
    this.#emit({ type: "thread.upsert", thread }, { threadId: id });
    // The runtime modes declared follow the modes the agent offers.
    this.#refreshCapabilities();
    return state;
  }

  #setOptions(thread: ThreadState, options: readonly AcpConfigOption[] | undefined): void {
    if (options === undefined) return;
    thread.options.clear();
    for (const option of options) thread.options.set(configOptionId(option), { acp: option, ari: configOption(option, this.#settings.configDependencies) });
    const mapped = [...thread.options.values()].map((entry) => entry.ari);
    this.#settings.onConfigOptions?.(mapped);
    this.#emit({ type: "config.updated", options: mapped }, { threadId: thread.thread.id });
    // switchModel follows whether the agent offers a model option.
    this.#refreshCapabilities();
    this.#refreshMode(thread);
  }

  /** Records the thread's mode from its policy and the agent's report, and tells the host when it changed. */
  #refreshMode(thread: ThreadState): void {
    const effectiveMode = threadMode(thread.policy, this.#modeSwitch(thread), this.#agentModes, this.#launchMode);
    if (JSON.stringify(effectiveMode) === JSON.stringify(thread.thread.effectiveMode)) return;
    thread.thread = { ...thread.thread, effectiveMode };
    this.#emit({ type: "thread.upsert", thread: { id: thread.thread.id, effectiveMode } }, { threadId: thread.thread.id });
  }

  get #agentModes(): AcpAgentModes {
    return this.#settings.agentModes ?? ARI_NAMED_MODES;
  }

  /** The agent's mode switch for a thread, from the options and v1 modes it last reported. */
  #modeSwitch(thread: ThreadState): ModeSwitch | undefined {
    return modeSwitch(
      [...thread.options.values()].map((entry) => entry.ari),
      thread.modes,
      this.#agentModes,
    );
  }

  /**
   * The runtime modes the session declares: for an agent whose launch fixes
   * its mode, its launch modes; else the modes its threads' agents offer, and
   * before any thread exists the ones the flavor knows its agent offers.
   * Undefined for the client-boundary default.
   */
  #declaredModes(): AcpDeclaredModes | undefined {
    const agentModes = this.#agentModes;
    if (agentModes.launchModes !== undefined) return declaredModes(agentModes);
    if (this.#threads.size === 0) return agentModes.known === true ? declaredModes(agentModes) : undefined;
    const offered = new Set<string>();
    let offers = false;
    for (const thread of this.#threads.values()) {
      const found = this.#modeSwitch(thread);
      if (found === undefined) continue;
      offers = true;
      for (const value of found.values) offered.add(value);
    }
    return offers ? declaredModes(agentModes, [...offered]) : undefined;
  }

  /** For an agent whose launch fixes its mode: why the session's agent process cannot run a policy, or undefined when it can. */
  #launchRefusal(policy: RuntimePolicy | undefined): { capability: string; message: string } | undefined {
    const modes = this.#agentModes.launchModes;
    if (modes === undefined || policy === undefined) return undefined;
    if (policy.interaction !== "default") return { capability: "runtimePolicy.interactionModes", message: `The ACP agent starts only in the default interaction mode, not ${policy.interaction}` };
    if (policy.mode === undefined) return undefined;
    if (!modes.includes(policy.mode)) return { capability: `runtimePolicy.modes.${policy.mode}`, message: `The ACP agent starts only in runtime modes ${modes.join(", ")}, not ${policy.mode}` };
    if (!this.#launchDecided || policy.mode === this.#launchMode) return undefined;
    const runs = this.#launchMode === undefined ? "with no mode named, in the agent's own" : `in ${this.#launchMode}`;
    return {
      capability: "runtimePolicy.switchInSession",
      message: `The ACP agent's mode is fixed when the session's agent process starts, and this session's started ${runs}; ${policy.mode} needs another session`,
    };
  }

  #refuseLaunch(policy: RuntimePolicy | undefined): void {
    const refusal = this.#launchRefusal(policy);
    if (refusal !== undefined) throw callErrors.unsupported(refusal.capability, refusal.message);
  }

  /**
   * For an agent whose launch fixes its mode: the session's first
   * `createThread` or `resumeThread` decides the launch, restarting the agent
   * in that thread's mode before its session exists (the session opened with
   * none named). Later threads must name the same mode or none. Returns true
   * when it restarted the agent.
   */
  async #decideLaunch(policy: RuntimePolicy | undefined): Promise<boolean> {
    if (this.#agentModes.launchModes === undefined) return false;
    this.#refuseLaunch(policy);
    if (this.#launchDecided) return false;
    this.#launchDecided = true;
    if (policy?.mode === this.#launchMode) return false;
    this.#launchMode = policy?.mode;
    const connection = this.#connection;
    this.#connection = undefined;
    this.#current = undefined;
    if (connection !== undefined) await (await connection.catch(() => undefined))?.close();
    return true;
  }

  /** Refuses a host's mode that a session the agent just opened has no mode for, before the thread exists or changes. */
  #refuseUnoffered(policy: RuntimePolicy | undefined, response: unknown, known?: ThreadState): void {
    if (policy?.mode === undefined) return;
    const acpOptions = (response as ResumedSession | undefined)?.configOptions;
    const options =
      acpOptions === undefined || acpOptions === null
        ? [...(known?.options.values() ?? [])].map((entry) => entry.ari)
        : acpOptions.map((option) => configOption(option, this.#settings.configDependencies));
    const found = modeSwitch(options, sessionModesOf(response) ?? known?.modes, this.#agentModes);
    if (found === undefined || modeFor(policy, found, this.#agentModes) !== undefined) return;
    const refusal = noModeFor(policy, found, this.#agentModes);
    throw callErrors.unsupported(refusal.capability, refusal.message);
  }

  /** Refuses a policy the session's launch does not run, or a host's mode that the agent of a thread this session holds has no mode for. */
  #refuseHeld(thread: ThreadState, policy: RuntimePolicy, namesMode: boolean): void {
    this.#refuseLaunch(policy);
    if (!namesMode) return;
    const found = this.#modeSwitch(thread);
    if (found === undefined || modeFor(policy, found, this.#agentModes) !== undefined) return;
    const refusal = noModeFor(policy, found, this.#agentModes);
    throw callErrors.unsupported(refusal.capability, refusal.message);
  }

  /**
   * Puts the agent in the host's mode, for an agent that offers modes: its
   * mode option with `session/set_config_option`, else `session/set_mode`
   * (v1). Nothing is sent while the agent reports that mode already, unless
   * the session just opened and the flavor sets it then anyway. The thread's
   * `effectiveMode` follows the agent's answer. An agent that offers no modes
   * gets nothing: the driver enforces the mode in its permission replies.
   */
  async #applyMode(agent: AcpConnection, thread: ThreadState, policy: RuntimePolicy, opening: boolean): Promise<void> {
    if (policy.mode === undefined) return;
    const found = this.#modeSwitch(thread);
    if (found === undefined) return;
    const target = modeFor(policy, found, this.#agentModes);
    if (target === undefined) {
      const refusal = noModeFor(policy, found, this.#agentModes);
      throw callErrors.unsupported(refusal.capability, refusal.message);
    }
    if (target === found.current && !(opening && this.#agentModes.setOnOpen === true)) return;
    if (found.kind === "option") {
      await this.#setOption(agent, thread, found.configId!, target);
      return;
    }
    try {
      const response = await agent.requestV1("session/set_mode", { sessionId: thread.nativeId, modeId: target });
      this.#passMeta(response?._meta, "session/set_mode", "result", thread.nativeId);
    } catch (error) {
      throw callErrorFrom(error, "session/set_mode");
    }
    // The agent's answer confirms the mode; a later current_mode_update says when it changes again.
    thread.modes = { available: thread.modes?.available ?? [], current: target };
    this.#refreshMode(thread);
  }

  #currentConfig(thread: ThreadState): ConfigValues {
    const values: ConfigValues = {};
    for (const [id, entry] of thread.options) values[id] = entry.ari.current;
    return values;
  }

  /** Sets the config values the agent offers as options, with session/set_config_option. */
  async #applyConfig(thread: ThreadState, config: ConfigValues | undefined): Promise<void> {
    if (config === undefined) return;
    const agent = await this.#agent();
    for (const [configId, value] of Object.entries(config)) {
      const entry = thread.options.get(configId);
      if (entry === undefined || JSON.stringify(entry.ari.current) === JSON.stringify(value)) continue;
      const boolean = entry.ari.type === "boolean";
      if (boolean ? typeof value !== "boolean" : typeof value !== "string") {
        throw callErrors.validation([{ message: `config option ${configId} takes a ${boolean ? "boolean" : "value id"}`, path: ["config", configId] }]);
      }
      await this.#setOption(agent, thread, configId, value as string | boolean);
    }
  }

  /** Sets one config option with session/set_config_option, and takes the agent's answer as the thread's options. */
  async #setOption(agent: AcpConnection, thread: ThreadState, configId: string, value: string | boolean): Promise<void> {
    try {
      const response =
        agent.version === 1
          ? await agent.requestV1("session/set_config_option", (typeof value === "boolean" ? { sessionId: thread.nativeId, configId, type: "boolean", value } : { sessionId: thread.nativeId, configId, value }) as V1.SetSessionConfigOptionRequest)
          : await agent.requestV2("session/set_config_option", (typeof value === "boolean" ? { sessionId: thread.nativeId, configId, type: "boolean", value } : { sessionId: thread.nativeId, configId, type: "id", value }) as V2.SetSessionConfigOptionRequest);
      this.#passMeta(response._meta, "session/set_config_option", "result", thread.nativeId);
      this.#setOptions(thread, response.configOptions ?? undefined);
    } catch (error) {
      throw callErrorFrom(error, "session/set_config_option");
    }
  }

  #openTurn(thread: ThreadState, origin: "user" | "provider_initiated", host: { clientTurnKey?: string; hostTag?: string | undefined; policy: RuntimePolicy; prompt?: SentPrompt }): TurnState {
    const ordinal = thread.nextTurnOrdinal;
    thread.nextTurnOrdinal += 1;
    // ACP has no turn ids: a turn is its position in this session's thread.
    const native: NativeRef = { id: null, strength: "none", ordinal };
    const id = deriveId({ kind: "turn", native, identityVersion: ACP_IDENTITY_VERSION, scope: `${this.id}/${thread.thread.id}` });
    const envelope = { threadId: thread.thread.id, turnId: id, ...(host.hostTag === undefined ? {} : { hostTag: host.hostTag }) };
    const turn: TurnState = {
      id,
      threadId: thread.thread.id,
      idScope: id,
      itemTurnId: id,
      hostTag: host.hostTag,
      policy: host.policy,
      settled: false,
      sawActive: false,
      status: "running",
      messages: new Map(),
      anonymousRun: undefined,
      tools: new Map(),
      sessionCalls: thread.calls,
      plans: new Map(),
      unclaimedPrompt: undefined,
      userMessages: new Map(),
      nextItemOrdinal: 1,
      nextRequestOrdinal: 0,
      send: (body) => this.#emit(body, envelope),
      holds: () => envelope,
    };
    thread.active = turn;
    this.#turnsById.set(id, turn);
    this.#emit(
      {
        type: "turn.upsert",
        turn: {
          id,
          threadId: thread.thread.id,
          native,
          origin,
          status: "running",
          startedAt: new Date().toISOString(),
          ...(host.clientTurnKey === undefined ? {} : { clientTurnKey: host.clientTurnKey }),
          ...(host.hostTag === undefined ? {} : { hostTag: host.hostTag }),
        },
      },
      envelope,
    );
    if (host.prompt !== undefined) {
      const promptNative: NativeRef = { id: null, strength: "none", ordinal: 0 };
      const promptId = deriveId({ kind: "item", native: promptNative, identityVersion: ACP_IDENTITY_VERSION, scope: id });
      turn.unclaimedPrompt = { itemId: promptId, text: host.prompt.hostText, native: "", replaced: false, prompt: host.prompt };
      this.#emit({ type: "item.upsert", item: { id: promptId, kind: "user_message", native: promptNative, status: "completed", turnId: id, text: host.prompt.hostText } }, envelope);
    }
    return turn;
  }

  /** Ends a turn: settles what it left open, then emits its status and its one `turn.terminal`. */
  #settle(turn: TurnState, status: "completed" | "interrupted" | "failed", failure?: Failure, disposition: "reusable" | "broken" = "reusable"): void {
    const thread = this.#threads.get(turn.threadId);
    if (thread?.active === turn) thread.active = undefined;
    if (turn.settled) return;
    turn.settled = true;
    this.#keepCalls(turn);
    const envelope = this.#turnEnvelope(turn);
    this.#closeTranscript(turn, status);
    // A subtask runs inside its parent's turn: it ends with it at the latest. A child session may outlive the turn.
    for (const child of [...this.#childByKey.values()]) if (child.endsWithTurn && child.owner === turn) this.#endChild(child, { status });
    for (const pending of [...this.#requests.values()]) if (pending.turnId === turn.id && pending.childKey === undefined && !pending.resolved) this.#abandon(pending);
    this.#emit({ type: "turn.upsert", turn: { id: turn.id, status, completedAt: new Date().toISOString(), ...(failure === undefined ? {} : { failure }) } }, envelope);
    this.#emit({ type: "turn.terminal", turnId: turn.id, status, ...(failure === undefined ? {} : { failure }), threadDisposition: disposition }, envelope);
  }

  #finish(turn: TurnState, stopReason: string | null | undefined, error: { code?: unknown; message?: unknown } | null | undefined): void {
    if (turn.settled) return;
    const outcome = stopOutcome(stopReason, error);
    if (outcome.notice !== undefined) this.#emit({ type: "notice", level: "warning", code: `acp.stop.${String(stopReason)}`, text: outcome.notice }, this.#turnEnvelope(turn));
    this.#settle(turn, outcome.status, outcome.failure);
  }

  #itemId(transcript: Transcript, native: NativeRef): string {
    return deriveId({ kind: "item", native, identityVersion: ACP_IDENTITY_VERSION, scope: transcript.idScope });
  }

  /** The turn an item of a transcript names when it opens: a turn's own; a subagent's child scope sets its own. */
  #itemTurn(transcript: Transcript): { turnId?: string } {
    return transcript.itemTurnId === undefined ? {} : { turnId: transcript.itemTurnId };
  }

  /** Settles every message of a transcript: ACP has no end-of-message signal, so the next other update of that transcript, or its end, ends them. */
  #endMessages(transcript: Transcript, except?: string): void {
    for (const [key, message] of transcript.messages) {
      if (key === except || message.settled) continue;
      message.settled = true;
      transcript.send({ type: "item.upsert", item: { id: message.itemId, status: "completed", [message.field]: message.text } });
    }
    if (except === undefined || except !== transcript.anonymousRun) transcript.anonymousRun = undefined;
  }

  /** Ends what a transcript left open: its messages complete, its tool calls and plans take `status`. A call that ends can no longer prove a spawn. */
  #closeTranscript(transcript: Transcript, status: ItemStatus): void {
    this.#endMessages(transcript);
    for (const tool of transcript.tools.values()) {
      if (tool.settled) continue;
      tool.settled = true;
      tool.status = status;
      transcript.send({ type: "item.upsert", item: { id: tool.itemId, status } });
      // A subagent the call launched ends with it when its transcript ends with the call still open.
      for (const launch of tool.launches) this.#settleLaunch(launch, { status });
      this.#callEnded(transcript, tool.toolCallId);
    }
    for (const plan of transcript.plans.values()) {
      if (plan.settled) continue;
      plan.settled = true;
      transcript.send({ type: "item.upsert", item: { id: plan.itemId, status } });
    }
  }

  #message(turn: Transcript, kind: "assistant_message" | "reasoning", messageId: string | null | undefined): { key: string; message: MessageState | undefined; native: NativeRef } {
    const label = kind === "assistant_message" ? "agent_message" : "agent_thought";
    if (messageId !== null && messageId !== undefined && messageId !== "") {
      // Message ids are unique per message type, so the type goes into the reference.
      const key = `${label}:${messageId}`;
      return { key, message: turn.messages.get(key), native: { id: messageId, strength: "weak", fingerprint: label } };
    }
    const runKey = turn.anonymousRun;
    if (runKey !== undefined && runKey.startsWith(`${label}#`)) {
      const message = turn.messages.get(runKey);
      if (message !== undefined && !message.settled) return { key: runKey, message, native: { id: null, strength: "none", ordinal: 0 } };
    }
    const ordinal = turn.nextItemOrdinal;
    turn.nextItemOrdinal += 1;
    return { key: `${label}#${ordinal}`, message: undefined, native: { id: null, strength: "none", ordinal } };
  }

  #messageChunk(transcript: Transcript, kind: "assistant_message" | "reasoning", messageId: string | null | undefined, text: string): void {
    const { key, message, native } = this.#message(transcript, kind, messageId);
    this.#endMessages(transcript, key);
    if (messageId === null || messageId === undefined || messageId === "") transcript.anonymousRun = key;
    const field = kind === "assistant_message" ? "text" : "reasoning";
    if (message === undefined) {
      const itemId = this.#itemId(transcript, native);
      transcript.messages.set(key, { itemId, field, text, settled: false });
      transcript.send({ type: "item.upsert", item: { id: itemId, kind, native, status: "running", ...this.#itemTurn(transcript), [field]: text } });
      return;
    }
    message.text += text;
    // A chunk after the message settled is an upsert of its whole text, never a delta.
    if (message.settled) transcript.send({ type: "item.upsert", item: { id: message.itemId, [field]: message.text } });
    else transcript.send({ type: "item.delta", itemId: message.itemId, field, chunk: text });
  }

  /** v2 whole-message upsert: its content replaces what the chunks built, and the message is complete. */
  #wholeMessage(transcript: Transcript, kind: "assistant_message" | "reasoning", messageId: string, content: Array<V2.ContentBlock> | null | undefined): void {
    const { key, message, native } = this.#message(transcript, kind, messageId);
    this.#endMessages(transcript, key);
    const field = kind === "assistant_message" ? "text" : "reasoning";
    const text = content === undefined ? message?.text ?? "" : contentText(content);
    if (message === undefined) {
      const itemId = this.#itemId(transcript, native);
      transcript.messages.set(key, { itemId, field, text, settled: true });
      transcript.send({ type: "item.upsert", item: { id: itemId, kind, native, status: "completed", ...this.#itemTurn(transcript), [field]: text } });
      return;
    }
    message.text = text;
    const settles = !message.settled;
    message.settled = true;
    transcript.send({ type: "item.upsert", item: { id: message.itemId, [field]: text, ...(settles ? { status: "completed" } : {}) } });
  }

  /**
   * The item's `tool` field, whole: an ARI patch replaces it, so it always carries the stored input and result. Its
   * name is the agent's current programmatic name (ACP `name`), which "identifies which tool is being used"; a call
   * with none is named by its current title, display text, and a call with neither by the generic `tool`. A name or
   * title the agent cleared names nothing. ACP has no field that names a tool's MCP server, so there is no `server`.
   */
  #toolInvocation(tool: ToolState): { name: string; input?: unknown; result?: unknown } {
    return { name: tool.nativeName ?? tool.title ?? "tool", ...(tool.input === undefined ? {} : { input: tool.input }), ...(tool.rawOutput === undefined ? {} : { result: tool.rawOutput }) };
  }

  /**
   * A tool call update, applied as an ACP v2 patch (`ToolCallUpdate`): an omitted field keeps its value, `null` clears
   * it, a value replaces it, and `[]` clears a collection. A v1 update arrives here without its `null` fields
   * (`v1ToolUpdate`), so under v1 only a value or `[]` changes anything.
   */
  #tool(transcript: Transcript, update: AcpToolCall, appendContent?: ToolCallContent): void {
    this.#endMessages(transcript);
    const limit = this.#input.payloadLimits?.maxToolOutputBytes;
    const withDiffs = this.#input.emitDiffs !== false;
    let tool = transcript.tools.get(update.toolCallId);
    // A call its native session saw open before this transcript, such as background work of an earlier turn: this frame
    // patches it, so the item this transcript opens starts from the name, title, kind and input the call already had.
    const continued = tool === undefined ? transcript.sessionCalls.get(update.toolCallId)?.open : undefined;
    const content = appendContent !== undefined ? [...(tool?.content ?? []), appendContent] : update.content === undefined ? (tool?.content ?? []) : (update.content ?? []);
    const rawOutput = update.rawOutput === undefined ? tool?.rawOutput : (update.rawOutput ?? undefined);
    const outputText = rawOutput === undefined ? toolContentText(content) : typeof rawOutput === "string" ? rawOutput : JSON.stringify(rawOutput);
    const output = limit === undefined ? { text: outputText, truncated: false } : truncateUtf8(outputText, limit);
    const changes = toolFileChanges(content, withDiffs);
    const paths = update.locations === undefined ? undefined : (update.locations ?? []).map((location) => location.path);
    if (tool === undefined) {
      const native = strong(update.toolCallId);
      const status = toolItemStatus(update.status);
      const fields: CallFields =
        continued === undefined
          ? { title: update.title ?? undefined, name: update.name ?? undefined, kind: update.kind ?? undefined, input: update.rawInput ?? undefined, label: update.title ?? update.name ?? "tool" }
          : { ...continued };
      if (continued !== undefined) patchCallFields(fields, update);
      tool = {
        toolCallId: update.toolCallId,
        itemId: this.#itemId(transcript, native),
        kind: toolItemKind(fields.kind),
        name: fields.label,
        nativeName: fields.name,
        title: fields.title,
        acpKind: fields.kind,
        // A call its native session saw before is patched, not opened: a frame that leaves the kind out keeps it.
        everyKindExecute: everyKindExecuteAfter(transcript.sessionCalls.get(update.toolCallId), update.kind),
        seen: this.#settings.permissionCommand === undefined ? undefined : { names: new Set([update.name ?? undefined]), kinds: new Set([update.kind ?? undefined]), marked: this.#settings.permissionCommand.marked(update._meta ?? undefined) },
        meta: update._meta ?? undefined,
        status,
        input: fields.input,
        rawOutput,
        output: output.text,
        truncated: output.truncated,
        content: [...content],
        changes,
        settled: TERMINAL_ITEM_STATUSES.has(status),
        launches: [],
      };
      // A call the flavor knows spawns a subagent is a spawn item.
      if (this.#spawnOf(tool) !== undefined) tool.kind = "subagent_spawn";
      transcript.tools.set(update.toolCallId, tool);
      transcript.send({
          type: "item.upsert",
          item: {
            id: tool.itemId,
            kind: tool.kind,
            native,
            status,
            ...this.#itemTurn(transcript),
            ...(tool.title === undefined ? {} : { title: tool.title }),
            tool: this.#toolInvocation(tool),
            ...(output.text === "" ? {} : { output: output.text }),
            ...(output.truncated ? { truncated: true } : {}),
            ...(paths === undefined || paths.length === 0 ? {} : { paths }),
            ...(changes.length === 0 ? {} : { changes }),
          },
        });
      this.#launches(transcript, tool);
      this.#afterTool(transcript, tool, tool.settled);
      return;
    }
    const wasSettled = tool.settled;
    const patch: ItemPatch = { id: tool.itemId };
    const invokedAs = this.#toolInvocation(tool).name;
    let toolChanged = false;
    if (update.title !== undefined) {
      // A new title is the call's label, and names the tool only while the agent gives no name; a cleared title names nothing.
      patch.title = update.title;
      tool.title = update.title ?? undefined;
      if (update.title !== null) tool.name = update.title;
    }
    if (update.name !== undefined) tool.nativeName = update.name ?? undefined;
    if (this.#toolInvocation(tool).name !== invokedAs) toolChanged = true;
    if (update.kind !== undefined) tool.acpKind = update.kind ?? undefined;
    if (update.kind !== undefined && update.kind !== "execute") tool.everyKindExecute = false;
    if (tool.seen !== undefined) {
      if (update.name !== undefined) tool.seen.names.add(update.name ?? undefined);
      if (update.kind !== undefined) tool.seen.kinds.add(update.kind ?? undefined);
      if (this.#settings.permissionCommand?.marked(update._meta ?? undefined) === true) tool.seen.marked = true;
    }
    if (update.rawInput !== undefined) {
      tool.input = update.rawInput ?? undefined;
      toolChanged = true;
    }
    if (update.rawOutput !== undefined) {
      tool.rawOutput = rawOutput;
      toolChanged = true;
    }
    if (toolChanged) patch.tool = this.#toolInvocation(tool);
    tool.content = [...content];
    if (output.text !== tool.output) {
      tool.output = output.text;
      patch.output = output.text;
    }
    if (output.truncated !== tool.truncated) {
      tool.truncated = output.truncated;
      patch.truncated = output.truncated;
    }
    if (paths !== undefined) patch.paths = paths.length === 0 ? null : paths;
    if (JSON.stringify(changes) !== JSON.stringify(tool.changes)) {
      tool.changes = changes;
      patch.changes = changes.length === 0 ? null : changes;
    }
    if (update.status !== undefined && update.status !== null && !tool.settled) {
      const status = toolItemStatus(update.status);
      patch.status = status;
      tool.status = status;
      tool.settled = TERMINAL_ITEM_STATUSES.has(status);
    }
    if (Object.keys(patch).length > 1) transcript.send({ type: "item.upsert", item: patch });
    this.#launches(transcript, tool);
    this.#afterTool(transcript, tool, tool.settled && !wasSettled);
  }

  /** A tool call as a flavor reads it. */
  #toolView(tool: ToolState): AcpToolCallView {
    const text = toolContentText(tool.content);
    const output = tool.rawOutput === undefined ? text : typeof tool.rawOutput === "string" ? tool.rawOutput : JSON.stringify(tool.rawOutput);
    return { toolCallId: tool.toolCallId, name: tool.nativeName, title: tool.name, status: tool.status, input: tool.input, rawOutput: tool.rawOutput, output, text, meta: tool.meta };
  }

  /**
   * The subagents a tool call launched, as the flavor reads them (`AcpSubagentReader`). A launch opens under the
   * call once the call runs or completes, and settles once the reader gives its outcome.
   */
  #launches(transcript: Transcript, tool: ToolState): void {
    const read = this.#settings.subagents;
    if (read === undefined) return;
    const launches = read(this.#toolView(tool)) ?? [];
    const launched = tool.status === "running" || tool.status === "waiting" || tool.status === "completed";
    for (const [index, launch] of launches.entries()) {
      let opened = tool.launches[index];
      if (opened === undefined) {
        // Launches open in order: a later one never opens before an earlier one.
        if (!launched || index !== tool.launches.length) continue;
        const subagent = {
          id: deriveId({ kind: "subagent", native: launch.native, identityVersion: ACP_IDENTITY_VERSION, scope: tool.itemId }),
          native: launch.native,
          status: "running",
          ...(launch.name === undefined ? {} : { name: launch.name }),
          ...(launch.prompt === undefined ? {} : { prompt: launch.prompt }),
          startedAt: new Date().toISOString(),
        };
        opened = { scope: this.#children.open({ parentScope: transcript.holds(), spawnItemId: tool.itemId, subagent }), settled: false };
        tool.launches.push(opened);
      }
      if (launch.outcome !== undefined) this.#settleLaunch(opened, launch.outcome);
    }
  }

  #settleLaunch(launch: { readonly scope: ChildScope; settled: boolean }, outcome: SubagentOutcome): void {
    if (launch.settled) return;
    launch.settled = true;
    this.#children.settle(launch.scope, outcome);
  }

  /**
   * v2 user message upserts (`UserMessage`): a `user_message` with `content` replaces the message, a chunk appends to
   * it, and a new message id starts empty. The first one in a turn the host started is the agent's copy of the prompt
   * the driver sent, so it updates that turn's user item (`userItemText` keeps the driver's instructions out of it);
   * later ones open their own user items.
   */
  #userMessage(turn: TurnState, update: { sessionUpdate: string; messageId?: unknown; content?: unknown }): void {
    const messageId = typeof update.messageId === "string" ? update.messageId : undefined;
    if (messageId === undefined) return;
    const envelope = this.#turnEnvelope(turn);
    let message = turn.userMessages.get(messageId);
    if (message === undefined && turn.unclaimedPrompt !== undefined) {
      message = turn.unclaimedPrompt;
      turn.unclaimedPrompt = undefined;
      turn.userMessages.set(messageId, message);
    }
    const opened = message === undefined;
    if (message === undefined) {
      this.#endMessages(turn);
      message = { itemId: this.#itemId(turn, { id: messageId, strength: "weak", fingerprint: "user_message" }), text: "", native: "", replaced: false };
      turn.userMessages.set(messageId, message);
    }
    if (update.sessionUpdate === "user_message") {
      if (update.content !== undefined) {
        message.native = contentText((update.content ?? []) as V2.ContentBlock[]);
        message.replaced = true;
      }
    } else message.native += contentText([update.content as V2.ContentBlock]);
    const text = userItemText(message);
    if (opened) {
      message.text = text;
      const native: NativeRef = { id: messageId, strength: "weak", fingerprint: "user_message" };
      this.#emit({ type: "item.upsert", item: { id: message.itemId, kind: "user_message", native, status: "completed", turnId: turn.id, text } }, envelope);
      return;
    }
    if (text === message.text) return;
    message.text = text;
    this.#emit({ type: "item.upsert", item: { id: message.itemId, text } }, envelope);
  }

  #plan(transcript: Transcript, planId: string | null, kind: "todo_list" | "proposed_plan", payload: { todos?: ReturnType<typeof todos>; plan?: string }, removed = false): void {
    this.#endMessages(transcript);
    const key = planId ?? "";
    let plan = transcript.plans.get(key);
    if (plan === undefined) {
      if (removed) return;
      const native: NativeRef = planId === null ? { id: null, strength: "none", ordinal: transcript.nextItemOrdinal++ } : { id: planId, strength: "weak", fingerprint: "plan" };
      plan = { itemId: this.#itemId(transcript, native), settled: false };
      transcript.plans.set(key, plan);
      transcript.send({ type: "item.upsert", item: { id: plan.itemId, kind, native, status: "running", ...this.#itemTurn(transcript), ...payload } });
      return;
    }
    if (removed && !plan.settled) {
      plan.settled = true;
      transcript.send({ type: "item.upsert", item: { id: plan.itemId, status: "cancelled" } });
      return;
    }
    transcript.send({ type: "item.upsert", item: { id: plan.itemId, ...payload } });
  }

  #passMeta(meta: unknown, method: string, source: string, nativeSessionId?: string, extra: { updateKind?: string; nativeEntityId?: string; threadId?: string; turnId?: string } = {}): void {
    if (meta === null || meta === undefined || typeof meta !== "object" || Array.isArray(meta)) return;
    const version = this.#current?.version ?? this.#settings.maxProtocolVersion;
    const { threadId, turnId, ...fields } = extra;
    this.#emit(
      {
        type: "x:acp.meta",
        data: { protocolVersion: version, method, source, ...(nativeSessionId === undefined ? {} : { nativeSessionId }), ...fields, meta: meta },
        fallback: { title: "Agent metadata", text: `Vendor _meta on ${method} (${source})` },
      },
      { ...(threadId === undefined ? {} : { threadId }), ...(turnId === undefined ? {} : { turnId }) },
    );
  }

  #passUpdate(nativeSessionId: string, update: unknown, envelope: { threadId?: string; turnId?: string }): void {
    const version = this.#current?.version ?? this.#settings.maxProtocolVersion;
    const kind = (update as { sessionUpdate?: unknown }).sessionUpdate;
    this.#emit(
      { type: "x:acp.update", data: { protocolVersion: version, nativeSessionId, update: update }, fallback: { title: "Agent update", text: `An ACP ${String(kind)} update` } },
      envelope,
    );
  }

  #onNotification(connection: AcpConnection, method: string, params: unknown): void {
    if (connection !== this.#current) return;
    if (method === "session/update") {
      this.#onUpdate(connection.version, params as V1.SessionNotification | V2.UpdateSessionNotification);
      return;
    }
    if (method === "$/cancel_request") {
      // The agent no longer needs an answer to one of its requests (v2 cancels permission requests this way).
      const requestId = (params as { requestId?: unknown } | null)?.requestId;
      const pending = this.#requestsByRpcId.get(String(requestId));
      if (pending !== undefined && !pending.resolved) this.#abandon(pending);
      return;
    }
    // An agent's own notification can report a subagent (Grok's `subagent_spawned` and `subagent_finished`); it still reaches the host as it came.
    const notice = this.#dialect.notice?.(method, params);
    if (notice !== undefined) this.#onChildNotice(notice);
    if (method.startsWith("_")) {
      const sessionId = (params as { sessionId?: unknown } | null)?.sessionId;
      this.#passUpdate(typeof sessionId === "string" ? sessionId : "", { extensionNotification: method, params }, {});
    }
  }

  #onUpdate(version: AcpVersion, params: SessionParams): void {
    const held = this.#resumed.get(params.sessionId);
    if (held !== undefined) {
      held.push(params);
      return;
    }
    if (version === 2 && this.#replaying.has(params.sessionId) && (params.update as { sessionUpdate?: unknown }).sessionUpdate === "state_update") {
      // ACP v2: resume sends the session's current state after any replay and before its response. It and the
      // updates after it are live; they wait until the thread is registered (`#applyResumed`).
      this.#replaying.delete(params.sessionId);
      this.#resumed.set(params.sessionId, [params]);
      return;
    }
    const threadId = this.#threadsByNative.get(params.sessionId);
    const thread = threadId === undefined ? undefined : this.#threads.get(threadId);
    if (thread === undefined) {
      // A session this ARI session does not hold: a subagent's child session, or one the driver passes on.
      this.#onOtherSession(version, params);
      return;
    }
    // A frame of a subtask that runs inside this session goes to the subtask, before the session's own text can take it.
    const subtask = this.#replaying.has(params.sessionId) ? undefined : this.#dialect.frameChild?.(params.update);
    if (subtask !== undefined) {
      this.#onChildFrame(version, this.#subtask(thread, subtask), params);
      return;
    }
    const update = params.update as { sessionUpdate: string; _meta?: unknown; toolCallId?: unknown; messageId?: unknown };
    const turn = thread.active;
    const envelope = turn !== undefined ? this.#turnEnvelope(turn) : { threadId: thread.thread.id };
    const entity = typeof update.toolCallId === "string" ? update.toolCallId : typeof update.messageId === "string" ? update.messageId : undefined;
    this.#passMeta(params._meta, "session/update", "params", params.sessionId, { updateKind: update.sessionUpdate, ...envelope });
    this.#passMeta(update._meta, "session/update", "update", params.sessionId, { updateKind: update.sessionUpdate, ...(entity === undefined ? {} : { nativeEntityId: entity }), ...envelope });
    // History the agent replays for session/load is not live output. A child it announces is remembered, so the child's replayed frames stay history too.
    if (this.#replaying.has(params.sessionId)) {
      if (update.sessionUpdate === "subagent_update") this.#remember(params.sessionId, params.update as SubagentUpdate);
      return;
    }

    switch (update.sessionUpdate) {
      case "user_message_chunk":
      case "user_message":
        // v1 has no message upserts: the agent echoes the prompt, which the driver reported when the turn started.
        if (version === 1) return;
        break;
      case "available_commands_update": {
        const commands = (params.update as { availableCommands: Array<V1.AvailableCommand | V2.AvailableCommand> }).availableCommands;
        this.#emit({ type: "commands.updated", commands: slashCommands(commands) }, { threadId: thread.thread.id });
        return;
      }
      case "config_option_update":
        this.#setOptions(thread, (params.update as { configOptions: AcpConfigOption[] }).configOptions);
        return;
      case "current_mode_update":
        // The agent's report of its v1 session mode (v2 has none). The update still reaches the host as it came, below.
        if (version === 1) {
          thread.modes = { available: thread.modes?.available ?? [], current: (params.update as { currentModeId: string }).currentModeId };
          this.#refreshMode(thread);
        }
        break;
      case "session_info_update": {
        const title = (params.update as { title?: unknown }).title;
        if (typeof title === "string") {
          thread.thread = { ...thread.thread, title };
          this.#emit({ type: "thread.upsert", thread: { id: thread.thread.id, title } }, { threadId: thread.thread.id });
        }
        return;
      }
      case "state_update":
        if (version === 2) {
          this.#onState(thread, params.update as V2.StateUpdate);
          return;
        }
        break;
      case "subagent_update":
        // A child session this session owns, announced or patched; one a replay announces is history.
        this.#onSubagentUpdate(params.sessionId, params.update as SubagentUpdate);
        return;
      default:
        break;
    }

    if (turn === undefined) {
      // A v2 frame of a call while no turn is active, such as background work after idle, still says what the call is.
      if (version === 2 && (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update")) this.#noteCall(thread.calls, undefined, params.update as AcpToolCall);
      this.#passUpdate(params.sessionId, params.update, envelope);
      return;
    }
    switch (update.sessionUpdate) {
      case "user_message_chunk":
      case "user_message":
        this.#userMessage(turn, params.update as { sessionUpdate: string; messageId?: unknown; content?: unknown });
        return;
      case "agent_message_chunk":
      case "agent_thought_chunk": {
        const chunk = params.update as V1.ContentChunk | V2.ContentChunk;
        const text = contentText([chunk.content]);
        this.#messageChunk(turn, update.sessionUpdate === "agent_message_chunk" ? "assistant_message" : "reasoning", chunk.messageId, text);
        return;
      }
      case "agent_message":
      case "agent_thought": {
        const message = params.update as V2.AgentMessage;
        this.#wholeMessage(turn, update.sessionUpdate === "agent_message" ? "assistant_message" : "reasoning", message.messageId, message.content);
        return;
      }
      case "tool_call":
      case "tool_call_update":
        // v1: `null` leaves a field as it was; v2: `null` clears it.
        this.#tool(turn, version === 1 ? v1ToolUpdate(params.update as AcpToolCall) : (params.update as AcpToolCall));
        return;
      case "tool_call_content_chunk": {
        const chunk = params.update as V2.ToolCallContentChunk;
        this.#tool(turn, { toolCallId: chunk.toolCallId }, chunk.content as ToolCallContent);
        return;
      }
      case "plan":
        this.#plan(turn, null, "todo_list", { todos: todos((params.update as V1.Plan).entries) });
        return;
      case "plan_update": {
        const plan = (params.update as V1.PlanUpdate | V2.PlanUpdate).plan as { type?: string; planId?: string; entries?: V2.PlanEntry[]; content?: string };
        if (plan.type === "markdown") this.#plan(turn, plan.planId ?? null, "proposed_plan", { plan: plan.content ?? "" });
        else this.#plan(turn, plan.planId ?? null, "todo_list", { todos: todos(plan.entries ?? []) });
        return;
      }
      case "plan_removed":
        this.#plan(turn, (params.update as { planId?: string }).planId ?? null, "todo_list", {}, true);
        return;
      case "usage_update": {
        this.#endMessages(turn);
        const usage = params.update as V1.UsageUpdate | V2.UsageUpdate;
        const cost = usage.cost as { amount?: unknown; currency?: unknown } | null | undefined;
        this.#emit(
          {
            type: "usage.updated",
            usage: {
              scope: "thread",
              contextUsedTokens: usage.used,
              contextMaxTokens: usage.size,
              ...(cost !== null && cost !== undefined && cost.currency === "USD" && typeof cost.amount === "number" ? { costUsd: cost.amount } : {}),
            },
          },
          envelope,
        );
        return;
      }
      case "notice": {
        this.#endMessages(turn);
        const notice = params.update as V1.Notice;
        const level = notice.severity === "error" ? "error" : notice.severity === "warning" ? "warning" : "info";
        this.#emit({ type: "notice", level, text: notice.description === undefined || notice.description === null ? notice.title : `${notice.title}: ${notice.description}` }, envelope);
        return;
      }
      default:
        this.#passUpdate(params.sessionId, params.update, envelope);
        return;
    }
  }

  /** v2 foreground state: `running` and `requires_action` mean work is active, `idle` ends the turn that work belonged to. */
  #onState(thread: ThreadState, state: V2.StateUpdate): void {
    let turn = thread.active;
    if (state.state === "running" || state.state === "requires_action") {
      // Work the agent started on its own (a goal, a follow-up on background work) is a turn the provider started.
      turn ??= this.#openTurn(thread, "provider_initiated", { policy: thread.policy });
      turn.sawActive = true;
      const status = state.state === "running" ? "running" : "waiting";
      if (turn.status !== status) {
        turn.status = status;
        this.#emit({ type: "turn.upsert", turn: { id: turn.id, status } }, this.#turnEnvelope(turn));
      }
      return;
    }
    if (state.state === "idle") {
      // Only an idle state after this turn's work was active ends it; an idle snapshot before that is an earlier state repeated.
      if (turn === undefined || !turn.sawActive) return;
      const idle = state as { stopReason?: string | null; error?: { code?: unknown; message?: unknown } | null };
      this.#finish(turn, idle.stopReason, idle.error);
    }
  }

  // Subagents.

  get #dialect(): AcpChildTranscripts {
    return this.#settings.childTranscripts ?? {};
  }

  /** A frame of a session this ARI session does not hold: a subagent's, one waiting for the spawn call that names it, or one passed on as it came. */
  #onOtherSession(version: AcpVersion, params: SessionParams): void {
    const sessionId = params.sessionId;
    if (this.#replaying.has(sessionId)) {
      // A session the agent loads before its thread is registered: its frames pass on as they came, and a child it announces is remembered.
      if ((params.update as { sessionUpdate?: unknown }).sessionUpdate === "subagent_update") this.#remember(sessionId, params.update as SubagentUpdate);
      this.#passOn(params);
      return;
    }
    const known = this.#sessionChild(sessionId);
    if (known !== undefined || this.#replayedChildren.has(sessionId)) {
      const root = this.#rootNativeOf(sessionId);
      const held = root === undefined ? undefined : this.#resumed.get(root);
      if (held !== undefined) {
        held.push(params);
        return;
      }
      if (root !== undefined && this.#replaying.has(root)) {
        // A child's history, replayed with its root's: not live output either.
        if ((params.update as { sessionUpdate?: unknown }).sessionUpdate === "subagent_update") this.#remember(sessionId, params.update as SubagentUpdate);
        return;
      }
      const child = known ?? this.#revive(sessionId);
      if (child !== undefined) {
        this.#onChildFrame(version, child, params);
        return;
      }
    }
    if (this.#dialect.lateChildSessions === true && !this.#unboundPassed.has(sessionId)) {
      const waiting = this.#unbound.get(sessionId) ?? [];
      waiting.push(params);
      this.#unbound.set(sessionId, waiting);
      if (waiting.length <= MAX_PENDING_CHILD_EVENTS) return;
      // Past the bound, nothing named the session: its frames pass on, none lost.
      this.#unbound.delete(sessionId);
      this.#unboundPassed.add(sessionId);
      for (const frame of waiting) this.#passOn(frame);
      return;
    }
    this.#passOn(params);
  }

  /** Passes a frame of a session the driver does not hold on as it came, with its `_meta`. */
  #passOn(params: SessionParams): void {
    const update = params.update as { sessionUpdate: string; _meta?: unknown; toolCallId?: unknown; messageId?: unknown };
    const entity = typeof update.toolCallId === "string" ? update.toolCallId : typeof update.messageId === "string" ? update.messageId : undefined;
    this.#passMeta(params._meta, "session/update", "params", params.sessionId, { updateKind: update.sessionUpdate });
    this.#passMeta(update._meta, "session/update", "update", params.sessionId, { updateKind: update.sessionUpdate, ...(entity === undefined ? {} : { nativeEntityId: entity }) });
    this.#passUpdate(params.sessionId, params.update, {});
  }

  /** Frames still waiting for a spawn call to name their session pass on: the session ends. */
  #passOnUnbound(): void {
    for (const frames of this.#unbound.values()) for (const frame of frames) this.#passOn(frame);
    this.#unbound.clear();
  }

  /** The native id of the root session a session belongs to: its own for a held one, else its parent's, up the tree. */
  #rootNativeOf(sessionId: string): string | undefined {
    let id = sessionId;
    for (let depth = 0; depth < 64; depth += 1) {
      if (this.#threadsByNative.has(id) || this.#replaying.has(id) || this.#resumed.has(id)) return id;
      const child = this.#sessionChild(id);
      if (child !== undefined) return this.#threads.get(child.threadId)?.nativeId;
      const replayed = this.#replayedChildren.get(id);
      if (replayed === undefined) return undefined;
      id = replayed.ownerSessionId;
    }
    return undefined;
  }

  /** The subagent whose frames carry `sessionId` as their own session. */
  #sessionChild(sessionId: string): ChildState | undefined {
    const child = this.#childByKey.get(sessionId);
    return child?.ownSession === true ? child : undefined;
  }

  /** A child session a replay announced: remembered, not shown, since the replay is history. */
  #remember(ownerSessionId: string, update: SubagentUpdate): void {
    if (this.#childByKey.has(update.sessionId)) return;
    const name = typeof update.title === "string" ? update.title : this.#replayedChildren.get(update.sessionId)?.name;
    this.#replayedChildren.set(update.sessionId, { ownerSessionId, name });
  }

  /** A child a replay announced works on live: it goes under its parent, unlinked, since no call of this session spawned it. */
  #revive(sessionId: string): ChildState | undefined {
    const replayed = this.#replayedChildren.get(sessionId);
    if (replayed === undefined) return undefined;
    const child = this.#announce(replayed.ownerSessionId, sessionId, { name: replayed.name, status: "pending", proof: "none" });
    if (child !== undefined) this.#replayedChildren.delete(sessionId);
    return child;
  }

  /** The session that owns a child: its thread, the transcript a spawn call of it is in, and where the child goes. */
  #ownerOf(sessionId: string): { threadId: string; transcript: Transcript | undefined; holds: TurnPlace | ChildScope } | undefined {
    const threadId = this.#threadsByNative.get(sessionId);
    const thread = threadId === undefined ? undefined : this.#threads.get(threadId);
    if (thread !== undefined) {
      const turn = thread.active;
      return { threadId: thread.thread.id, transcript: turn, holds: turn === undefined ? { threadId: thread.thread.id } : this.#turnEnvelope(turn) };
    }
    const child = this.#sessionChild(sessionId) ?? this.#revive(sessionId);
    return child === undefined ? undefined : { threadId: child.threadId, transcript: child.transcript, holds: child.scope };
  }

  /**
   * A child session `ownerSessionId` owns. How a call can prove it spawned
   * the child: `reference`, a `session` reference from a call open now;
   * `named`, a flavor's spawn call that names it; `none`, no call.
   */
  #announce(ownerSessionId: string, key: string, info: { name: string | undefined; status: SubagentStatus; proof: "reference" | "named" | "none" }): ChildState | undefined {
    const owner = this.#ownerOf(ownerSessionId);
    if (owner === undefined) return undefined;
    return this.#openChild({ key, ownSession: true, threadId: owner.threadId, owner: owner.transcript, holds: owner.holds, name: info.name, status: info.status, proof: info.proof, record: true });
  }

  /** Opens a subagent's transcript and child scope, then applies the frames of its session that waited for it. */
  #openChild(input: {
    key: string;
    ownSession: boolean;
    threadId: string;
    owner: Transcript | undefined;
    holds: TurnPlace | ChildScope;
    name?: string | undefined;
    prompt?: string | undefined;
    status: SubagentStatus;
    proof: "reference" | "named" | "none";
    /** Whether its record goes out now; a subtask seen before its spawn call waits for the call's name and prompt. */
    record: boolean;
    spawnItemId?: string;
  }): ChildState {
    const candidates = input.proof === "reference" ? new Set([...(input.owner?.tools.values() ?? [])].filter((tool) => !tool.settled).map((tool) => tool.toolCallId)) : undefined;
    const idScope = `${input.threadId}/subagent:${input.key}`;
    let child: ChildState | undefined;
    const transcript: Transcript = {
      threadId: input.threadId,
      idScope,
      itemTurnId: undefined,
      messages: new Map(),
      anonymousRun: undefined,
      tools: new Map(),
      sessionCalls: new Map(),
      plans: new Map(),
      nextItemOrdinal: 1,
      send: (body) => this.#children.place(child!.scope, body),
      holds: () => child!.scope,
    };
    const subagentId = deriveId({ kind: "subagent", native: strong(input.key), identityVersion: ACP_IDENTITY_VERSION, scope: input.threadId });
    const opened: Omit<ChildState, "scope"> = {
      key: input.key,
      ownSession: input.ownSession,
      threadId: input.threadId,
      subagentId,
      owner: input.owner,
      transcript,
      candidates,
      endsWithTurn: !input.ownSession,
      status: input.status,
      name: input.name,
      prompt: input.prompt,
      startedAt: new Date().toISOString(),
      nextRequestOrdinal: 0,
    };
    const scope = this.#children.open({
      parentScope: input.holds,
      nativeChildKey: input.key,
      ...(input.spawnItemId === undefined ? {} : { spawnItemId: input.spawnItemId }),
      ...(input.record ? { subagent: this.#record(opened) } : {}),
    });
    child = { ...opened, scope };
    this.#childByKey.set(input.key, child);
    // No call can prove it (none was open when it was announced, or its parent runs no turn): it goes out unlinked now.
    if (input.spawnItemId === undefined && (input.proof === "none" || input.owner === undefined || candidates?.size === 0)) this.#children.release(scope);
    const waiting = this.#unbound.get(input.key);
    if (waiting !== undefined) {
      this.#unbound.delete(input.key);
      const version = this.#current?.version ?? this.#settings.maxProtocolVersion;
      for (const params of waiting) this.#onUpdate(version, params);
    }
    return child;
  }

  /** The subagent a subtask's frame belongs to; its first frame opens it when that comes before its spawn call. */
  #subtask(thread: ThreadState, key: string): ChildState {
    const known = this.#childByKey.get(key);
    if (known !== undefined) return known;
    const turn = thread.active;
    return this.#openChild({ key, ownSession: false, threadId: thread.thread.id, owner: turn, holds: turn === undefined ? { threadId: thread.thread.id } : this.#turnEnvelope(turn), status: "running", proof: "named", record: false });
  }

  /** One frame of a subagent's own transcript. */
  #onChildFrame(version: AcpVersion, child: ChildState, params: SessionParams): void {
    const update = params.update as { sessionUpdate: string; _meta?: unknown; toolCallId?: unknown; messageId?: unknown };
    const place = child.scope.place;
    const envelope = { threadId: place.threadId, ...(place.turnId === undefined ? {} : { turnId: place.turnId }) };
    const entity = typeof update.toolCallId === "string" ? update.toolCallId : typeof update.messageId === "string" ? update.messageId : undefined;
    this.#passMeta(params._meta, "session/update", "params", params.sessionId, { updateKind: update.sessionUpdate, ...envelope });
    this.#passMeta(update._meta, "session/update", "update", params.sessionId, { updateKind: update.sessionUpdate, ...(entity === undefined ? {} : { nativeEntityId: entity }), ...envelope });
    // A frame that names the call that gave the child its work proves that call spawned it, when the flavor reads the call as a spawn.
    const callId = this.#dialect.frameSpawnCall?.(params.update);
    const call = callId === undefined ? undefined : child.owner?.tools.get(callId);
    const spawn = call === undefined ? undefined : this.#spawnOf(call);
    if (call !== undefined && spawn !== undefined) this.#link(child, call, spawn);
    const transcript = child.transcript;
    switch (update.sessionUpdate) {
      case "subagent_update":
        if (!child.ownSession) break;
        this.#onSubagentUpdate(params.sessionId, params.update as SubagentUpdate);
        return;
      case "state_update":
        if (version !== 2) break;
        this.#childState(child, params.update as ChildStateUpdate);
        return;
      case "user_message_chunk":
      case "user_message":
        // The message that gives the child its work: the spawn call's input holds it, and it is not the user's.
        return;
      case "agent_message_chunk":
      case "agent_thought_chunk": {
        this.#childWorks(child);
        const chunk = params.update as V1.ContentChunk | V2.ContentChunk;
        this.#messageChunk(transcript, update.sessionUpdate === "agent_message_chunk" ? "assistant_message" : "reasoning", chunk.messageId, contentText([chunk.content]));
        return;
      }
      case "agent_message":
      case "agent_thought": {
        this.#childWorks(child);
        const message = params.update as V2.AgentMessage;
        this.#wholeMessage(transcript, update.sessionUpdate === "agent_message" ? "assistant_message" : "reasoning", message.messageId, message.content);
        return;
      }
      case "tool_call":
      case "tool_call_update":
        this.#childWorks(child);
        this.#tool(transcript, version === 1 ? v1ToolUpdate(params.update as AcpToolCall) : (params.update as AcpToolCall));
        return;
      case "tool_call_content_chunk": {
        this.#childWorks(child);
        const chunk = params.update as V2.ToolCallContentChunk;
        this.#tool(transcript, { toolCallId: chunk.toolCallId }, chunk.content as ToolCallContent);
        return;
      }
      case "plan":
        this.#plan(transcript, null, "todo_list", { todos: todos((params.update as V1.Plan).entries) });
        return;
      case "plan_update": {
        const plan = (params.update as V1.PlanUpdate | V2.PlanUpdate).plan as { type?: string; planId?: string; entries?: V2.PlanEntry[]; content?: string };
        if (plan.type === "markdown") this.#plan(transcript, plan.planId ?? null, "proposed_plan", { plan: plan.content ?? "" });
        else this.#plan(transcript, plan.planId ?? null, "todo_list", { todos: todos(plan.entries ?? []) });
        return;
      }
      case "plan_removed":
        this.#plan(transcript, (params.update as { planId?: string }).planId ?? null, "todo_list", {}, true);
        return;
      default:
        break;
    }
    this.#passUpdate(params.sessionId, params.update, envelope);
  }

  /** ACP's `subagent_update` on `ownerSessionId`: the first for a child announces it, and every one patches its label and state. */
  #onSubagentUpdate(ownerSessionId: string, update: SubagentUpdate): void {
    const title = typeof update.title === "string" ? update.title : undefined;
    let child = this.#sessionChild(update.sessionId) ?? this.#revive(update.sessionId);
    if (child === undefined) {
      child = this.#announce(ownerSessionId, update.sessionId, { name: title, status: childStatusOf(update.state) ?? "pending", proof: "reference" });
      if (child === undefined) return;
    } else if (title !== undefined && title !== child.name) {
      child.name = title;
      if (child.scope.subagentId !== undefined) this.#emit({ type: "subagent.upsert", subagent: { id: child.subagentId, name: title } }, child.scope.place);
    }
    if (update.state !== undefined && update.state !== null) this.#childState(child, update.state as ChildStateUpdate);
  }

  /** A flavor's notification of a child: one its owner spawned, or one that ended. */
  #onChildNotice(notice: AcpChildNotice): void {
    let child = this.#childByKey.get(notice.childKey);
    if (child === undefined) {
      const root = this.#rootNativeOf(notice.ownerSessionId);
      if (root !== undefined && (this.#replaying.has(root) || this.#resumed.has(root))) return;
      child = this.#announce(notice.ownerSessionId, notice.childKey, { name: notice.kind === "spawned" ? notice.name : undefined, status: "running", proof: "named" });
      if (child === undefined) return;
    }
    if (notice.kind === "ended") this.#endChild(child, notice.outcome);
  }

  /** A child's own state: running or waiting while it works, idle when its work ended. Each state comes twice on v2 (the child's and its parent's copy); the second changes nothing. */
  #childState(child: ChildState, state: ChildStateUpdate): void {
    const status = childStatusOf(state);
    if (status !== undefined) {
      this.#childStatus(child, status);
      return;
    }
    if (state.state !== "idle") return;
    // An idle child's work ended; it may get more later. ACP's `unknown` state says nothing of how its work went.
    const outcome = stopOutcome(state.stopReason, state.error);
    this.#endChild(child, { status: outcome.status, ...(outcome.failure === undefined ? {} : { failure: outcome.failure }) });
  }

  /** A frame of a child's own work shows it runs: one not yet running, or one that ended and got more work. */
  #childWorks(child: ChildState): void {
    if (child.status === "pending" || TERMINAL_ITEM_STATUSES.has(child.status)) this.#childStatus(child, "running");
  }

  #childStatus(child: ChildState, status: SubagentStatus): void {
    if (child.status === status) return;
    const reopened = TERMINAL_ITEM_STATUSES.has(child.status);
    child.status = status;
    if (child.scope.subagentId === undefined) return;
    this.#emit({ type: "subagent.upsert", subagent: { id: child.subagentId, status, ...(reopened ? { completedAt: null, outcome: null } : {}) } }, child.scope.place);
  }

  /** A child's work ended: what it left open closes, its requests are withdrawn, and its record gets the outcome. */
  #endChild(child: ChildState, outcome: SubagentOutcome): void {
    if (TERMINAL_ITEM_STATUSES.has(child.status)) return;
    child.status = outcome.status;
    this.#closeTranscript(child.transcript, closedItemStatus(outcome.status));
    for (const pending of [...this.#requests.values()]) if (pending.childKey === child.key && !pending.resolved) this.#abandon(pending);
    if (child.scope.subagentId === undefined) this.#children.bind(child.scope, { subagent: this.#record(child) });
    this.#children.settle(child.scope, outcome);
  }

  #record(child: Pick<ChildState, "key" | "subagentId" | "status" | "name" | "prompt" | "startedAt">): ChildRecord {
    return {
      id: child.subagentId,
      native: strong(child.key),
      status: child.status,
      ...(child.name === undefined ? {} : { name: child.name }),
      ...(child.prompt === undefined ? {} : { prompt: child.prompt }),
      startedAt: child.startedAt,
    };
  }

  /** The spawn a tool call is, as the flavor reads it. */
  #spawnOf(tool: ToolState): AcpSpawn | undefined {
    return this.#dialect.spawnOf?.(this.#toolView(tool));
  }

  /**
   * What a tool call's update proves of subagents. A `session` reference
   * proves the spawn of a child the call's transcript owns, when the call was
   * open when the child was announced. A flavor's spawn names its child, which
   * opens here when nothing announced it first, and may end it. A call that
   * ended can prove no more.
   */
  #afterTool(transcript: Transcript, tool: ToolState, ended: boolean): void {
    for (const key of sessionReferences(tool.content)) {
      const child = this.#sessionChild(key);
      if (child !== undefined && child.owner === transcript && child.candidates?.has(tool.toolCallId) === true) this.#link(child, tool, undefined);
    }
    const spawn = this.#spawnOf(tool);
    if (spawn?.childKey !== undefined) {
      const subtasks = this.#dialect.frameChild !== undefined;
      const child =
        this.#childByKey.get(spawn.childKey) ??
        this.#openChild({
          key: spawn.childKey,
          ownSession: !subtasks,
          threadId: transcript.threadId,
          owner: transcript,
          holds: transcript.holds(),
          name: spawn.name,
          prompt: spawn.prompt,
          status: "running",
          proof: "named",
          record: true,
          spawnItemId: tool.itemId,
        });
      if (child.owner === transcript) {
        this.#link(child, tool, spawn);
        if (spawn.ended !== undefined) this.#endChild(child, spawn.ended);
      }
    }
    if (ended) this.#callEnded(transcript, tool.toolCallId);
  }

  /** A call proved it spawned a child: the child goes under it, unless an earlier call did already. The call's input gives a record that has none its prompt. */
  #link(child: ChildState, tool: ToolState, spawn: AcpSpawn | undefined): void {
    const recorded = child.scope.subagentId !== undefined;
    if (!recorded) {
      child.name ??= spawn?.name;
      child.prompt ??= spawn?.prompt;
    }
    this.#children.bind(child.scope, { spawnItemId: tool.itemId, ...(recorded ? {} : { subagent: this.#record(child) }) });
    if (!recorded || child.scope.spawnItemId !== tool.itemId || spawn?.prompt === undefined || child.prompt !== undefined) return;
    child.prompt = spawn.prompt;
    this.#emit({ type: "subagent.upsert", subagent: { id: child.subagentId, prompt: spawn.prompt } }, child.scope.place);
  }

  /** A call ended: it can no longer prove the spawn of a child announced while it ran. A child that no open call can prove goes out unlinked. */
  #callEnded(transcript: Transcript, toolCallId: string): void {
    for (const child of this.#childByKey.values()) {
      if (child.owner !== transcript || child.candidates?.delete(toolCallId) !== true) continue;
      if (child.candidates.size === 0) this.#children.release(child.scope);
    }
  }

  #onRequest(connection: AcpConnection, method: string, params: unknown, context: JsonRpcRequestContext): unknown {
    if (connection !== this.#current) throw new JsonRpcError(-32603, "The session closed this connection");
    if (method === "session/request_permission") return this.#onPermission(connection.version, params as V1.RequestPermissionRequest | V2.RequestPermissionRequest, context);
    // The driver offers no client file system, terminal or elicitation, and handles no extension requests.
    throw new JsonRpcError(-32601, `Method not found: ${method}`);
  }

  #onPermission(version: AcpVersion, params: V1.RequestPermissionRequest | V2.RequestPermissionRequest, context: JsonRpcRequestContext): Promise<V1.RequestPermissionResponse | V2.RequestPermissionResponse> {
    const threadId = this.#threadsByNative.get(params.sessionId);
    // A child session's request is the child's: it names the child's tool call and goes out where the child's items do.
    const child = threadId === undefined ? this.#sessionChild(params.sessionId) : undefined;
    const thread = this.#threads.get(threadId ?? child?.threadId ?? "");
    if (thread === undefined) return Promise.resolve(CANCELLED_OUTCOME);
    const turn = thread.active;
    const transcript: Transcript | undefined = child?.transcript ?? turn;
    let toolCall: AcpToolCall | undefined;
    let command: string[] | undefined;
    let cwd = thread.cwd;
    let title: string | undefined;
    // A v2 `command` subject: ACP's own command and directory, when both are well formed (`commandSubject`).
    let subjectCommand: SubjectCommand | undefined;
    // A v2 `tool_call` subject's tool call, which ACP applies to the call as a notification would.
    let embeddedToolCall: AcpToolCall | undefined;
    if (version === 1) toolCall = (params as V1.RequestPermissionRequest).toolCall;
    else {
      const v2 = params as V2.RequestPermissionRequest;
      title = v2.title;
      const subject = v2.subject as { type?: string; toolCall?: V2.ToolCallUpdate; command?: unknown; cwd?: unknown; toolCallId?: unknown } | null | undefined;
      if (subject?.type === "tool_call") {
        toolCall = subject.toolCall;
        embeddedToolCall = subject.toolCall;
      }
      if (subject?.type === "command") {
        subjectCommand = commandSubject(subject);
        // The call it belongs to; ACP reads a `toolCallId` that is not a string as one left out.
        if (typeof subject.toolCallId === "string") toolCall = { toolCallId: subject.toolCallId };
      }
    }
    const known = toolCall === undefined || transcript === undefined ? undefined : transcript.tools.get(toolCall.toolCallId);
    // v2: what the native session's other frames said of the call: embedded tool calls, earlier turns, frames between turns.
    const sessionCalls = transcript?.sessionCalls ?? thread.calls;
    const earlier = toolCall === undefined || version !== 2 ? undefined : sessionCalls.get(toolCall.toolCallId);
    // A flavor that knows its agent's own command tool reads that call alone, whatever the request's subject; any
    // other call gets ACP's reading.
    const flavorCommand = toolCall === undefined ? undefined : this.#settings.permissionCommand?.read(toolCall, mergedSeen(known?.seen, earlier?.seen));
    if (flavorCommand !== undefined) {
      if (flavorCommand.command !== undefined) {
        command = [...flavorCommand.command];
        cwd = flavorCommand.cwd ?? cwd;
      }
    } else if (subjectCommand !== undefined) {
      // The subject's command, standalone or for a call the session never saw, or for one it saw only ever as an execute
      // call. A call the session saw as anything else, opening or later, in this turn or an earlier one, in a
      // notification or a permission request's embedded tool call, contradicts the subject, and the request names no
      // command; so does a call a flavor reads as a subagent launch.
      const contradicted = (known !== undefined && (!known.everyKindExecute || known.kind === "subagent_spawn")) || earlier?.everyKindExecute === false;
      if (subjectCommand.command !== undefined && !contradicted) {
        command = [subjectCommand.command];
        cwd = subjectCommand.cwd;
      }
    } else {
      const rawCommand = (toolCall?.rawInput as { command?: unknown } | undefined)?.command;
      if (command === undefined && typeof rawCommand === "string") command = [rawCommand];
      if (command === undefined && Array.isArray(rawCommand) && rawCommand.every((part) => typeof part === "string")) command = [...(rawCommand as string[])];
    }
    if (embeddedToolCall !== undefined) this.#noteCall(sessionCalls, transcript, embeddedToolCall);
    const toolKind = toolCall?.kind ?? undefined;
    const knownKind = known?.kind === "command_execution" ? "execute" : known?.kind === "file_change" ? "edit" : known?.kind === "file_read" ? "read" : undefined;
    // A command subject asks to run a command, with or without a command the host can use.
    const kind = subjectCommand !== undefined || (toolKind === undefined && knownKind === undefined && command !== undefined) ? "command" : requestKindForTool(toolKind ?? knownKind);
    const options = requestOptions(params.options);
    const scope = child?.transcript.idScope ?? turn?.id ?? thread.thread.id;
    // Each scope numbers its own requests: the subagent's, the turn's, or, while no turn is active, the thread's.
    const ordinal = child !== undefined ? child.nextRequestOrdinal++ : turn === undefined ? thread.nextRequestOrdinal++ : turn.nextRequestOrdinal++;
    const place: { threadId: string; turnId?: string; hostTag?: string } = child !== undefined ? child.scope.place : turn !== undefined ? this.#turnEnvelope(turn) : { threadId: thread.thread.id };
    // ACP permission requests have no id of their own; the tool call they guard and their order identify them.
    const native: NativeRef = { id: toolCall?.toolCallId ?? null, strength: "weak", ordinal };
    const paths = (toolCall?.locations ?? []).map((location) => location.path);
    const policy = turn?.policy ?? thread.policy;
    // A command subject whose command the host does not get (malformed, or its call contradicts it) is never accepted
    // for the host: under full_access it still reaches the user, who must answer it.
    const mustAsk = policy.mode === "full_access" && subjectCommand !== undefined && command === undefined;
    const request: Request = {
      id: deriveId({ kind: "request", native, identityVersion: ACP_IDENTITY_VERSION, scope }),
      native,
      kind,
      origin: {
        threadId: thread.thread.id,
        ...(place.turnId === undefined ? {} : { turnId: place.turnId }),
        ...(known === undefined ? {} : { itemId: known.itemId }),
        ...(child === undefined ? {} : { subagentId: child.subagentId }),
      },
      subject: {
        cwd,
        ...(command === undefined ? {} : { command }),
        ...(paths.length === 0 ? {} : { paths }),
        ...(toolCall === undefined ? {} : { tool: { name: toolCall.title ?? known?.name ?? title ?? "tool", ...(toolCall.rawInput === undefined ? {} : { input: toolCall.rawInput }) } }),
      },
      options,
      allowCustomAnswer: false,
      allowFeedback: false,
      response: { mode: "live" },
      survivesRestart: false,
      status: "pending",
      ...(mustAsk ? { fullAccessOverride: "provider_check" } : {}),
    };
    const envelope = place;
    this.#passMeta(params._meta, "session/request_permission", "params", params.sessionId, envelope);
    for (const option of params.options) this.#passMeta(option._meta, "session/request_permission", "option", params.sessionId, { nativeEntityId: option.optionId, ...envelope });

    // Under full_access the driver answers itself, with the narrowest accepting option only.
    if (policy.mode === "full_access" && !mustAsk) {
      const narrowest = narrowestAccepting(options);
      if (narrowest !== undefined) {
        this.#emit({ type: "request.upsert", request: { ...request, status: "resolved" } }, envelope);
        return Promise.resolve({ outcome: { outcome: "selected", optionId: narrowest.optionId } });
      }
    }

    return new Promise((resolve) => {
      const pending: PendingRequest = { request, threadId: thread.thread.id, turnId: place.turnId, rpcId: context.id, reply: resolve, childKey: child?.key, inFlight: undefined, resolved: false };
      this.#requests.set(request.id, pending);
      if (context.id !== null) this.#requestsByRpcId.set(String(context.id), pending);
      context.signal.addEventListener("abort", () => this.#abandon(pending), { once: true });
      this.#emit({ type: "request.upsert", request }, envelope);
    });
  }

  /**
   * Applies a v2 tool call frame that no transcript applies, a permission request's embedded tool call
   * (`ToolCallPermissionSubject.toolCall`) or a frame that came while no turn was active, as a `tool_call_update`
   * notification applies, to what is kept of the call: to the call's `ToolState` in `transcript` when it has one, else to
   * its `CallIdentity` in `calls`. A `ToolState` takes the frame's kind and identity, and its item takes the frame's
   * title, name and input. A `CallIdentity` takes the kind and identity, and, while the call is open, its fields
   * (`CallIdentity.open`), which an item a later turn opens for the call starts from. No item opens for a call only such
   * frames named, and the frame's status, content and output reach no item.
   */
  #noteCall(calls: Map<string, CallIdentity>, transcript: Transcript | undefined, update: AcpToolCall): void {
    if (typeof update?.toolCallId !== "string") return;
    const reader = this.#settings.permissionCommand;
    const tool = transcript?.tools.get(update.toolCallId);
    if (tool !== undefined && transcript !== undefined) {
      if (update.kind !== undefined && update.kind !== "execute") tool.everyKindExecute = false;
      if (tool.seen !== undefined) {
        if (update.name !== undefined) tool.seen.names.add(update.name ?? undefined);
        if (update.kind !== undefined) tool.seen.kinds.add(update.kind ?? undefined);
        if (reader?.marked(update._meta ?? undefined) === true) tool.seen.marked = true;
      }
      const patch: ItemPatch = { id: tool.itemId };
      const invokedAs = this.#toolInvocation(tool).name;
      if (update.title !== undefined) {
        patch.title = update.title;
        tool.title = update.title ?? undefined;
        if (update.title !== null) tool.name = update.title;
      }
      if (update.name !== undefined) tool.nativeName = update.name ?? undefined;
      if (update.kind !== undefined) tool.acpKind = update.kind ?? undefined;
      if (update.rawInput !== undefined) tool.input = update.rawInput ?? undefined;
      if (update.rawInput !== undefined || this.#toolInvocation(tool).name !== invokedAs) patch.tool = this.#toolInvocation(tool);
      if (Object.keys(patch).length > 1) transcript.send({ type: "item.upsert", item: patch });
      return;
    }
    // ACP: a call with a final status is over ("The Agent does not reopen a tool call that has a final status").
    const ended = TERMINAL_ITEM_STATUSES.has(toolItemStatus(update.status));
    const record = calls.get(update.toolCallId);
    if (record === undefined) {
      const seen = reader === undefined ? undefined : { names: new Set([update.name ?? undefined]), kinds: new Set([update.kind ?? undefined]), marked: reader.marked(update._meta ?? undefined) };
      const open = ended ? undefined : { title: update.title ?? undefined, name: update.name ?? undefined, kind: update.kind ?? undefined, input: update.rawInput ?? undefined, label: update.title ?? update.name ?? "tool" };
      calls.set(update.toolCallId, { everyKindExecute: update.kind === "execute", seen, open });
      return;
    }
    if (update.kind !== undefined && update.kind !== "execute") record.everyKindExecute = false;
    if (record.open !== undefined) {
      if (ended) record.open = undefined;
      else patchCallFields(record.open, update);
    }
    if (record.seen === undefined) return;
    if (update.name !== undefined) record.seen.names.add(update.name ?? undefined);
    if (update.kind !== undefined) record.seen.kinds.add(update.kind ?? undefined);
    if (reader?.marked(update._meta ?? undefined) === true) record.seen.marked = true;
  }

  /**
   * Folds what a settling turn's calls said of themselves into its native session's record (`sessionCalls`): ACP tool
   * call ids are the session's, and a call can go on as background work after the turn ends. Every call keeps its
   * identity. A call the agent left open also keeps its name, title, kind and input (`CallIdentity.open`) until it
   * reaches a final status; its output is never kept.
   */
  #keepCalls(transcript: Transcript): void {
    for (const tool of transcript.tools.values()) {
      const everyKindExecute = tool.everyKindExecute && tool.kind !== "subagent_spawn";
      const kept = transcript.sessionCalls.get(tool.toolCallId);
      const seen = tool.seen === undefined ? undefined : { names: new Set(tool.seen.names), kinds: new Set(tool.seen.kinds), marked: tool.seen.marked };
      // The turn has not closed its items yet, so `settled` here means the agent gave the call a final status.
      const open = tool.settled ? undefined : { title: tool.title, name: tool.nativeName, kind: tool.acpKind, input: tool.input, label: tool.name };
      if (kept === undefined) {
        transcript.sessionCalls.set(tool.toolCallId, { everyKindExecute, seen, open });
        continue;
      }
      kept.everyKindExecute &&= everyKindExecute;
      kept.open = open;
      if (seen === undefined) continue;
      if (kept.seen === undefined) {
        kept.seen = seen;
        continue;
      }
      for (const name of seen.names) kept.seen.names.add(name);
      for (const kind of seen.kinds) kept.seen.kinds.add(kind);
      kept.seen.marked ||= seen.marked;
    }
  }

  #forgetRequest(pending: PendingRequest): void {
    if (pending.rpcId !== null) this.#requestsByRpcId.delete(String(pending.rpcId));
  }

  /** Answers a request the host can no longer answer as cancelled, and says so. */
  #abandon(pending: PendingRequest): void {
    if (pending.resolved) return;
    pending.resolved = true;
    pending.reply(CANCELLED_OUTCOME);
    this.#forgetRequest(pending);
    this.#emit(
      { type: "request.upsert", request: { id: pending.request.id, status: "cancelled" } },
      { threadId: pending.threadId, ...(pending.turnId === undefined ? {} : { turnId: pending.turnId }) },
    );
  }

  /** The agent connection, starting the agent when none runs. */
  #agent(): Promise<AcpConnection> {
    this.#connection ??= this.#spawn().catch((error: unknown) => {
      this.#connection = undefined;
      throw error;
    });
    return this.#connection;
  }

  async #spawn(): Promise<AcpConnection> {
    const launch = await this.#settings.launch(this.#launchMode);
    let connection: AcpConnection | undefined;
    const opened = await AcpConnection.open(
      this.#host,
      launch,
      {
        maxProtocolVersion: this.#settings.maxProtocolVersion,
        timeoutMs: this.#input.handshakeTimeoutMs ?? 120_000,
        ...(this.#settings.advertiseSubagents === false ? { subagents: false } : {}),
        ...(this.#settings.onProtocolAnswer === undefined ? {} : { onAnswer: this.#settings.onProtocolAnswer }),
      },
      {
        onNotification: (method, params) => {
          if (connection !== undefined) this.#onNotification(connection, method, params);
        },
        onRequest: (method, params, context) => {
          if (connection === undefined) throw new JsonRpcError(-32603, "The connection is not ready");
          return this.#onRequest(connection, method, params, context);
        },
        onExit: (exit, byDriver) => {
          if (connection !== undefined) this.#onExit(connection, exit, byDriver);
        },
      },
    );
    connection = opened;
    this.#generation += 1;
    this.#current = opened;
    this.#refreshCapabilities();
    this.#passMeta(opened.handshake.meta, "initialize", "result");
    return opened;
  }

  #onExit(connection: AcpConnection, exit: ProcessExit, byDriver: boolean): void {
    if (byDriver || connection !== this.#current) return;
    this.#current = undefined;
    this.#connection = undefined;
    const message = `The ACP agent exited (${exit.code === null ? `signal ${String(exit.signal)}` : `code ${exit.code}`}).`;
    for (const thread of this.#threads.values()) {
      const active = thread.active;
      if (active !== undefined) this.#settle(active, "failed", { class: "transport_error", message, retryable: true }, "broken");
    }
    // A subagent's work ended with the process; how it went is not known.
    for (const child of this.#childByKey.values()) this.#endChild(child, { status: "interrupted" });
    this.#passOnUnbound();
    for (const pending of [...this.#requests.values()]) if (!pending.resolved) this.#abandon(pending);
    this.#emit({ type: "notice", level: "error", code: "acp.agent_exited", text: message });
  }
}

