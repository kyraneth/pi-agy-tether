import { createLifecycleRevision } from "pi-tether-core/lifecycle";
/**
 * One live `agy acp` connection that outlives a single Pi call.
 *
 * Pi owns the transcript; this connection caches the acknowledged prefix and
 * the vendor session that produced it. It stays alive:
 * - through a handoff: agy blocks inside a Pi MCP tool call, Pi's stream ends
 *   at `toolcall_end`, and the next Pi call answers the same blocked call;
 * - between turns: after the prompt terminal the process is parked and the next
 *   user message is sent to the same ACP session.
 *
 * Exactly one episode (one Pi call) is attached at a time. Updates that arrive
 * while nothing is attached are buffered and replayed to the next episode.
 * Permission requests are answered here, attached or not: agy must never wait
 * on one.
 */

import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { copyFileSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { AcpClient, CLIENT_CAPABILITIES, CLIENT_INFO } from "./acp-client.js";
import type { AcpPromptResult } from "./event-bridge.js";
import {
  fallbackLogProblem,
  gatewayRefusalProblem,
  markerProblem,
  newMarker,
  proofKey,
  writeAgentRecipe,
  type NativeTool,
} from "./agent-recipe.js";
import { agentProofPath, appDataDir, geminiDir, privateWorkspace, sessionDir } from "./data-dir.js";
import {
  MCP_SERVER_NAME,
  removeSessionFiles,
  sessionMcpServer,
  writeToolSchema,
  type ToolDefinition,
} from "./mcp-config.js";
import {
  handoffSecretFile,
  registerHandoffTarget,
  unregisterHandoffTarget,
  type HandoffInvocation,
  type HandoffResult,
} from "./handoff-broker.js";
import { assertImageSupport } from "./cli-catalog.js";
import { PromptUsage, type HandoffWitness, type RecordUsageObservation } from "./prompt-usage.js";
import { watchAgyMemory } from "./agy-memory.js";
import { acpUsage } from "./event-bridge.js";
import { rememberOfferedFamilies } from "./model-discovery.js";
import { recordStatus } from "./cli-status.js";
import {
  captureStderr,
  forceKillProcess,
  preparePrivateConfig,
  writeWorkspaceHooks,
  registerProcess,
  spawnAgy,
  stopProcess,
} from "./process-manager.js";
import {
  configureSession,
  desiredConfig,
  verifyPromptConfig,
  type ConfigOption,
} from "./thinking-config.js";
import type { PromptBlock } from "./pi-context.js";
import { watchNativeSearch, type NativeSearchSurface } from "./native-search.js";
import { assertHistoricalReplayFits, assertWithinTurnLimit, planTurns, TurnLimitError, type TurnAssembly } from "./turn-budget.js";
import { inspectVendorPrompt, VendorPromptFailure } from "./vendor-notices.js";
import { errorCode, logTransportFact } from "./degradations.js";
import { PAGE_TOOL, PAGE_TOOL_DEFINITION, ResultPages, type PagedResult, type ResultPageEvent } from "./result-pages.js";
import { ANSWER_BEFORE_MS, repeatedCallResult, stillRunningResult, type PiCallState } from "./long-calls.js";

/**
 * The tools agy is offered: Pi's, plus the tether's result-page tool whenever
 * Pi offers any tool (a tool result can then be long, or outlast agy's
 * per-call limit). The page tool's name is reserved: see reservedToolNames.
 */
export function agyTools(tools: readonly ToolDefinition[]): readonly ToolDefinition[] {
  return pagesOffered(tools) ? [...tools, PAGE_TOOL_DEFINITION] : tools;
}

function pagesOffered(tools: readonly ToolDefinition[]): boolean {
  return tools.length > 0 && !tools.some(({ name }) => name === PAGE_TOOL);
}

/**
 * Refuse, before anything is sent, a Pi tool that takes a name the tether
 * needs for its own tools: without them long results are not delivered and
 * a long-running call would again be reported to the model as failed.
 */
export function reservedToolNames(tools: readonly ToolDefinition[]): string | undefined {
  const taken = tools.filter(({ name }) => name === PAGE_TOOL).map(({ name }) => name);
  return taken.length
    ? `Pi offers a tool named ${taken.join(", ")}, a name pi-agy-tether reserves for its own tool. Rename that Pi tool; no prompt was sent.`
    : undefined;
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(v => (v === undefined ? "null" : canonicalJson(v))).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

/** agy injects a synthetic `toolSummary` into ACP args and strips it before MCP `tools/call`. */
export function acpArgsMatch(acpArgs: unknown, piArgs: Record<string, unknown>): boolean {
  const raw = acpArgs && typeof acpArgs === "object" && !Array.isArray(acpArgs)
    ? (acpArgs as Record<string, unknown>) : {};
  const filtered = Object.prototype.hasOwnProperty.call(piArgs, "toolSummary")
    ? raw
    : Object.fromEntries(Object.entries(raw).filter(([k]) => k !== "toolSummary"));
  return canonicalJson(filtered) === canonicalJson(piArgs);
}

function modelLabel(options: readonly ConfigOption[] | undefined): string {
  const label = (id: string) => {
    const config = options?.find(o => o.id === id);
    return config?.options?.find(o => o.value === config.currentValue)?.name ?? config?.currentValue;
  };
  const model = label("model");
  const effort = label("thought_level");
  return model ? (effort ? `${model} (${effort})` : model) : "None";
}

function assemblyFor(path: string, fromLabel: string, toLabel: string, prefaceText?: string): TurnAssembly {
  return { appDataDirPath: path, prefaceText, settingsChange: fromLabel === toLabel ? undefined : { fromLabel, toLabel } };
}

function requestPrompt(client: AcpClient, sessionId: string, blocks: PromptBlock[], assembly: TurnAssembly, version: string, modelId: string): Promise<any> {
  assertWithinTurnLimit(blocks, assembly, version);
  assertImageSupport(modelId, blocks);
  const prompt = assembly.prefaceText ? [{ type: "text", text: assembly.prefaceText }, ...blocks] : blocks;
  return client.request("session/prompt", { sessionId, prompt });
}

/** What an attached episode receives. */
/** Pi's open ended (abort, memory guard) before agy finished opening. */
class OpenEnded extends Error {}

export interface EpisodeSink {
  onUpdate(update: any): void;
  /** The ACP prompt terminal (`{stopReason, usage}`). */
  onPromptResult(result: AcpPromptResult): void;
  onHandoffCall(invocation: HandoffInvocation): void;
  onClose(code: number | null, signal: NodeJS.Signals | null): void;
  onFatal(message: string): void;
}

export interface OpenInput {
  /** Private workspace for native image input/output; ordinary tools run in Pi. */
  imageWorkspace?: string;
  modelId: string;
  /** Pi's requested thinking level (`off`/`minimal` mean "no specific level"). */
  thinkingLevel?: string;
  /** Pi opted out of caching for a standalone, tool-less request. */
  oneShot?: boolean;
  /** Pi's system prompt, written into the agent recipe body. */
  systemPrompt: string;
  tools: readonly ToolDefinition[];
  signature: string;
  handoffSocket: string;
  signal?: AbortSignal;
  /** Cold Pi history, checked against the live build before recipe proof. */
  replayMessages?: readonly any[];
  nativeTool?: NativeTool;
  onNativeSearch?: NativeSearchSurface["record"];
  /** Authorize exact arguments for this native call when ACP asks. */
  allowNativeArgs?: (update: unknown) => boolean;
  /** Recognize a native tool's terminal failure during the marker turn. */
  preflightProblem?: (text: string) => string | undefined;
  /** An event that occurred between Pi provider episodes, not a session notice. */
  onProcessEvent?: (message: string) => void;
  /** agy created this conversation for the Pi session (ids only, never content). */
  onConversation?: (conversationId: string, agentVersion: string) => void;
  /** Journal sink for agy spend with no Pi message of its own (the setup marker turn). */
  recordUsageObservation?: RecordUsageObservation;
  /** The Pi session this connection serves: its retirement keeps unread call ids there. */
  piSessionId?: string;
  /** Record a page agy read in Pi's journal, whether or not a Pi stream is attached. */
  onResultPage?: (event: ResultPageEvent) => void;
}

const lifecycle = createLifecycleRevision();
export const getCliLifecycleRevision = lifecycle.current;

const live = new Set<CliProcess>();
/**
 * Setup marker usage from the moment its turn begins until its session takes
 * it over or it is retired (an open that ended closes it when agy exits).
 * The exit checkpoint and session shutdown close whatever is still here.
 */
const openingUsage = new Set<() => void>();
const parked = new Map<string, { cli: CliProcess; cause: string; disarm?: () => void }>();

function checkFallback(logFile: string, proofPath: string | undefined): void {
  const problem = fallbackLogProblem(logFile);
  if (!problem) return;
  if (proofPath) {
    try {
      rmSync(proofPath, { force: true });
    } catch {
      /* disposable cache */
    }
  }
  throw new Error(problem);
}

/**
 * agy answers `session/new` with JSON-RPC -32000 "Authentication required" when
 * its home has no usable login. Name the remedy; the tether never repairs it.
 */
export function signInRequired(error: unknown): Error | undefined {
  const message = error instanceof Error ? error.message : String(error);
  if (!/\(code -32000\)$/.test(message) || !/authenticat|sign[ -]?in|log[ -]?in/i.test(message)) return;
  return new Error(
    `agy is not signed in for Pi (${message}). Run /agy-login in Pi to sign the tether's own agy home (${geminiDir()}) in with Google.`,
    { cause: error },
  );
}

/**
 * The declared Pi tool an agy permission request asks to run, and its Pi
 * arguments. agy names an eagerly registered MCP tool `mcp_<server>_<tool>`;
 * agy 1.5.30 instead routes Pi tools through its generic `call_mcp_tool`, with
 * the server, tool and Pi arguments in the call's input. Both bind to the `pi`
 * server and a tool Pi declared for this session, nothing else.
 */
export function piToolRequest(
  toolCall: any,
  tools: readonly { name: string }[],
): { tool: { name: string }; args: unknown } | undefined {
  const name = toolCall?.name;
  if (typeof name !== "string") return undefined;
  const direct = tools.find(tool => name === `mcp_${MCP_SERVER_NAME}_${tool.name}`);
  if (direct) return { tool: direct, args: toolCall.args ?? toolCall.rawInput ?? {} };
  if (name !== "call_mcp_tool") return undefined;
  const input = toolCall.rawInput ?? toolCall.args;
  if (!input || typeof input !== "object" || input.ServerName !== MCP_SERVER_NAME) return undefined;
  const tool = tools.find(candidate => candidate.name === input.ToolName);
  // Pi tool arguments are a JSON object (the handoff broker's contract); a
  // no-argument call may omit them.
  const args = input.Arguments === undefined ? {} : input.Arguments;
  if (!args || typeof args !== "object" || Array.isArray(args)) return undefined;
  return tool ? { tool, args } : undefined;
}

/** A refused call's tool identity for disclosure: names only, never arguments. */
export function deniedCallLabel(toolCall: any): string {
  const name = typeof toolCall?.name === "string" ? toolCall.name : "unnamed tool";
  const input = toolCall?.rawInput ?? toolCall?.args;
  return name === "call_mcp_tool" && input && typeof input === "object"
    && typeof input.ServerName === "string" && typeof input.ToolName === "string"
    ? `call_mcp_tool ${input.ServerName}/${input.ToolName}`
    : name;
}

export class CliProcess {
  readonly signature: string;
  readonly modelId: string;
  readonly agentVersion: string;
  readonly offeredModels: string[];
  readonly marker: string;
  readonly logFile: string;
  readonly toolsPath: string;
  readonly sessionKey: string;

  /** ACP session id (agy's own handle). */
  sessionId = "";
  piHistory: { length: number; hash: string } | undefined;
  retired = false;
  turnActive = false;
  exitCode: number | null = null;
  exitSignal: NodeJS.Signals | null = null;
  memoryRetirement?: string;

  private retirement?: Promise<void>;
  private sink: EpisodeSink | undefined;
  private promptInFlight = false;
  private stagedCapture: { text: string; fail: (message: string) => void } | undefined;
  /** What arrived while no episode was attached, in arrival order. */
  private buffered: any[] = [];
  /** A prompt that failed while no episode was attached: the matching continuation ends with it. */
  failure: string | undefined;
  /** The calls Pi had been given when that prompt failed: only their results continue into the failure. */
  readonly failedCalls = new Set<string>();
  private pending = new Map<string, HandoffInvocation>();
  /** Pi calls agy was told are still running: their handle, and Pi's result once it arrives unread. */
  private waiting = new Map<string, { handle: string; tool: string; args: Record<string, unknown>; result?: HandoffResult }>();
  /** Pi calls already surfaced to Pi as tool calls. */
  private emitted = new Set<string>();
  /** Each blocked call's "still running" timer. */
  private deadlines = new Map<string, NodeJS.Timeout>();
  /** Page-tool calls waiting for a result Pi has not returned yet. */
  private pageWaiters = new Map<string, { invocation: HandoffInvocation; timer: NodeJS.Timeout }[]>();
  /** Calls whose result arrives after agy's turn ended; the model gets it with the next prompt. */
  /**
   * Calls the model did not read before its turn ended: Pi still owes the
   * result (`late`), or it arrived and was never read (`unread`). Nothing
   * carries them into a later prompt: the next message restarts the session
   * with Pi's history, which holds every result (see provider).
   */
  private late = new Map<string, string>();
  private unread = new Map<string, string>();
  private activeAcpCalls = new Map<string, { toolCallId: string; mcpName: string; piName: string; args: unknown }>();
  private handoffWitnesses = new Map<string, HandoffWitness>();
  /** Pages of this prompt's long results; cleared when the prompt ends. */
  private readonly resultPages = new ResultPages();
  private retiredReasons: string[] = [];
  // Declared before the promise below: its initializer sets this resolver.
  private noticeRetired!: (error: Error) => void;
  /** Rejects when the session is retired: a wait before a caller attaches (configuration) ends then too. */
  private readonly retirementNotice: Promise<never> = (() => {
    const notice = new Promise<never>((_, reject) => { this.noticeRetired = reject; });
    notice.catch(() => {});
    return notice;
  })();
  private readonly getStderr: () => string;
  readonly describeKill: (signal: NodeJS.Signals) => string;

  private constructor(
    readonly proc: ChildProcess,
    private readonly client: AcpClient,
    readonly input: OpenInput,
    private firstPromptPreface: string[],
    private readonly proofPath: string | undefined,
    private readonly appDataDirPath: string,
    private currentModelLabel: string,
    private lastPromptLabel: string,
    init: {
      sessionKey: string;
      agentVersion: string;
      offeredModels: string[];
      marker: string;
      toolsPath: string;
      logFile: string;
      getStderr: () => string;
      describeKill: (signal: NodeJS.Signals) => string;
    },
  ) {
    this.sessionKey = init.sessionKey;
    this.agentVersion = init.agentVersion;
    this.offeredModels = init.offeredModels;
    this.marker = init.marker;
    this.toolsPath = init.toolsPath;
    this.logFile = init.logFile;
    this.getStderr = init.getStderr;
    this.describeKill = init.describeKill;
    this.signature = input.signature;
    this.modelId = input.modelId;
  }

  /** Pi's tools plus the tether's page tool, as declared to agy. */
  get agyTools(): readonly ToolDefinition[] {
    return agyTools(this.input.tools);
  }

  private get pagesOffered(): boolean {
    return pagesOffered(this.input.tools);
  }

  /**
   * The result agy's blocked call receives: a long text result becomes page 1
   * of retained pages when this session offers the page tool.
   */
  pageResult(tool: string, toolCallId: string, result: HandoffResult, keepOnFirstPage = 0): PagedResult | undefined {
    if (!this.pagesOffered) return undefined;
    return this.resultPages.page(tool, toolCallId, result, keepOnFirstPage);
  }

  /**
   * Open a session: private config, login link and per-session agent recipe,
   * ACP initialize/new, model and effort with readback, and a marker turn
   * if this binary and recipe format have no saved proof.
   */
  static async open(input: OpenInput): Promise<CliProcess> {
    const sessionKey = randomUUID();
    const logFile = join(sessionDir(sessionKey), "agy.log");
    const marker = newMarker();
    let recipe: ReturnType<typeof writeAgentRecipe> | undefined;
    const cleanup = () => {
      recipe?.dispose();
      removeSessionFiles(sessionKey);
    };
    const { toolsPath, server, ownedRecipe, cwd } = await (async () => {
      try {
        input.signal?.throwIfAborted();
        preparePrivateConfig();
        const cwd = input.imageWorkspace ?? privateWorkspace(sessionKey);
        writeWorkspaceHooks(cwd);
        input.signal?.throwIfAborted();
        const offered = agyTools(input.tools);
        const toolsPath = writeToolSchema(sessionKey, offered);
        const server = offered.length ? sessionMcpServer({
          toolsPath,
          socketPath: input.handoffSocket,
          sessionId: sessionKey,
          secretPath: handoffSecretFile(),
        }) : undefined;
        const ownedRecipe = recipe = writeAgentRecipe({
          sessionKey, workspace: cwd, marker, systemPrompt: input.systemPrompt, mcpServer: server,
          mcpToolNames: offered.map(({ name }) => name), nativeTool: input.nativeTool,
        });
        if (process.env.PI_AGY_TETHER_DUMP) {
          try {
            copyFileSync(ownedRecipe.path, join(process.env.PI_AGY_TETHER_DUMP, "agent.md"));
            copyFileSync(toolsPath, join(process.env.PI_AGY_TETHER_DUMP, "tools.json"));
          } catch {
            /* diagnostic only */
          }
        }
        return { toolsPath, server, ownedRecipe, cwd };
      } catch (error) {
        cleanup();
        throw error;
      }
    })();
    let proc: ChildProcess;
    try {
      input.signal?.throwIfAborted();
      // Pi's signal is not given to spawn: Node would kill agy and fail the
      // connection at once, discarding a terminal agy writes on its way out.
      // Opening listens for it below; once open, the provider owns the abort.
      proc = spawnAgy({ cwd, sessionId: sessionKey, logFile, agentName: ownedRecipe.name });
    } catch (error) {
      cleanup();
      throw error;
    }
    // A failed spawn emits close without exit. Don't remove a running child's files.
    proc.once("exit", cleanup);
    proc.once("close", cleanup);
    registerProcess(proc);
    const getStderr = captureStderr(proc);

    let phase: "open" | "ready" = "open";
    let preflightText = "";
    const preflightProblem = input.preflightProblem ?? gatewayRefusalProblem;
    let cancelTarget: string | undefined;
    const observeSearch = input.nativeTool === "search_web" && input.onNativeSearch
      ? watchNativeSearch(input.onNativeSearch) : undefined;
    let instance: CliProcess | undefined;
    let guardMessage: string | undefined;
    const memory = watchAgyMemory(proc, reason => {
      guardMessage = `agy memory guard retired the process: ${reason}. Termination uses SIGTERM (SIGKILL if needed). The next request starts a new agy and replays Pi history; no prompt or tool was retried.`;
      if (instance) instance.guardMemory(guardMessage);
      else endOpen(guardMessage);
    });
    const client = new AcpClient(proc, {
      onUpdate(update, params) {
        if (params?.sessionId && cancelTarget && params.sessionId !== cancelTarget) return;
        if (cancelTarget && !instance?.retired) observeSearch?.(update, cancelTarget);
        if (phase === "open") {
          if (
            update?.sessionUpdate === "agent_message_chunk" &&
            typeof update.content?.text === "string"
          ) {
            preflightText += update.content.text;
            // agy retries a gateway refusal for minutes with backoff. The
            // refusal is already visible in the stream, so stop waiting for a
            // marker that will never arrive instead of holding Pi's turn open.
            if (cancelTarget && preflightProblem(preflightText))
              client.notify("session/cancel", { sessionId: cancelTarget });
          }
          return;
        }
        instance?.routeUpdate(update);
      },
      onPermissionRequest(params) {
        // No instance yet (initialize time) means nothing of ours can be
        // authorized; deny by returning a cancelled outcome.
        return instance ? instance.decidePermission(params) : { outcome: "denied" };
      },
      onDiagnostic(message, level) {
        if (level === "error") instance?.diagnostic(message);
        else if (process.env.PI_AGY_TETHER_DEBUG === "1")
          console.error(`[pi-agy-tether] ${message}`);
      },
    }, memory.describeKill);

    // The setup marker turn's usage owner. It stays open until the session's
    // next prompt begins (steps agy commits late are read at that transition),
    // or until setup fails; its observed rows are the session's from then on.
    let setupUsage: PromptUsage | undefined;
    const setupRows = new Map<number, string>();
    const retireSetupUsage = () => {
      openingUsage.delete(retireSetupUsage);
      const usage = setupUsage;
      setupUsage = undefined;
      try {
        usage?.retired();
      } catch (error) {
        logTransportFact(`agy's setup marker turn usage could not be checkpointed (error code ${errorCode(error)}); it stays unrecorded.`, { repeat: true });
      }
    };
    // Pi aborts, or the memory guard stops agy, while it opens: the open ends
    // now, agy takes no new work and is stopped. An answer it writes on its
    // way out (the marker turn's terminal) is still read in the background
    // until its output ends; Pi never waits for that. Removed once open.
    let endOpen: (message: string) => void = () => {};
    const ended = new Promise<never>((_, reject) => {
      endOpen = (message: string) => {
        client.close(message);
        forceKillProcess(proc);
        reject(new OpenEnded(message));
      };
    });
    ended.catch(() => {});
    const step = <T>(work: Promise<T>): Promise<T> => Promise.race([work, ended]);
    const abortOpen = () => endOpen("Request aborted");
    input.signal?.addEventListener("abort", abortOpen, { once: true });
    const disposeOnFailure = async (error: unknown): Promise<never> => {
      input.signal?.removeEventListener("abort", abortOpen);
      if (error instanceof OpenEnded) {
        // The marker's usage closes when agy has exited (its last database
        // write is then done), or at Pi's exit checkpoint if that comes
        // first. A terminal read later is still journaled once.
        await stopProcess(proc);
        retireSetupUsage();
      } else {
        retireSetupUsage();
        client.dispose();
        await stopProcess(proc);
      }
      if (!guardMessage && error instanceof VendorPromptFailure) {
        recordStatus({ lastRetirement: [error.retirement] });
        throw error;
      }
      // A refusal to send keeps its type: the caller adds how to go on.
      if (!guardMessage && error instanceof TurnLimitError) throw error;
      const detail = guardMessage ?? (error instanceof Error ? error.message : String(error));
      const stderr = getStderr();
      throw new Error(stderr ? `${detail}: ${stderr}` : detail);
    };

    try {
      const initialized = await step(client.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: CLIENT_CAPABILITIES,
        clientInfo: CLIENT_INFO,
      }));
      const reportedVersion = initialized?.agentInfo?.version;
      const agentVersion = typeof reportedVersion === "string" ? reportedVersion : "unknown";
      if (input.replayMessages)
        assertHistoricalReplayFits(input.replayMessages, { appDataDirPath: appDataDir() }, agentVersion);
      const key = proofKey(agentVersion, input.modelId, input.nativeTool);
      const proofPath = key ? agentProofPath(key) : undefined;

      // agy creates a conversation in the shared home as soon as session/new
      // succeeds: record its owner (ids only) before any later check can fail
      // the open. A failed record never aborts setup.
      const conversationOpened = (opened: any) => {
        const id = String(opened?.sessionId ?? "");
        if (!id) return opened;
        cancelTarget = id;
        try {
          input.onConversation?.(id, agentVersion);
        } catch (error) {
          logTransportFact(`Pi's journal did not record which agy conversation serves this Pi session (error code ${errorCode(error)}); it stays in the tether home as unmapped.`, { repeat: true });
        }
        return opened;
      };
      const opened = await step(client.request("session/new", {
        cwd,
        mcpServers: server ? [server] : [],
      }).then(conversationOpened, (error: unknown) => {
        const signIn = signInRequired(error);
        if (signIn) recordStatus({ signedIn: false });
        throw signIn ?? error;
      }).finally(() => checkFallback(logFile, proofPath)));
      const sessionId = String(opened?.sessionId ?? "");
      if (!sessionId) throw new Error("agy session/new returned no sessionId");
      const offeredModels = (opened?.models?.availableModels ?? [])
        .map((m: any) => m?.modelId)
        .filter((id: unknown): id is string => typeof id === "string" && id.length > 0);
      // This answer is the newest statement of what agy offers: adopt it for
      // this process and keep it for the next start.
      rememberOfferedFamilies(opened);

      const verify = process.env.PI_AGY_TETHER_VERIFY === "always"
        || !proofPath || !existsSync(proofPath);
      const desired = desiredConfig(input.modelId, input.thinkingLevel);
      let options = opened?.configOptions;
      const set = async (configId: string, value: string) => options = (await step(client.request(
        "session/set_config_option", { sessionId, configId, value },
      )))?.configOptions;
      const path = appDataDir();
      let lastPromptLabel = "None";
      let applied = await configureSession(set, desired, options, verify && input.oneShot === true);

      // `session/new` succeeds even when agy silently loads its stock agent.
      if (verify) {
        // The marker turn is real spend with no Pi message: journal its steps
        // and ACP terminal on their own, whatever the check concludes.
        const markerUsage = setupUsage = PromptUsage.begin(path, sessionId, agentVersion, input.recordUsageObservation, setupRows);
        openingUsage.add(retireSetupUsage);
        markerUsage.purpose = "verify";
        try {
          const label = modelLabel(options);
          const preflight = await step(requestPrompt(client, sessionId,
            [{ type: "text", text: "Reply with the tether session marker only." }],
            assemblyFor(path, lastPromptLabel, label), agentVersion, input.modelId)
            .then(answer => { markerUsage.received(answer?.usage); return answer; }));
          lastPromptLabel = label;
          checkFallback(logFile, proofPath);
          const problem = preflightProblem(preflightText);
          if (problem) throw new Error(problem);
          const captured = inspectVendorPrompt(agentVersion, preflightText, preflight);
          if (captured.failure) throw captured.failure;
          const mismatch = markerProblem(captured.text, marker);
          if (mismatch) throw new Error(mismatch);
          if (preflight?.stopReason === "cancelled")
            throw new Error("agy cancelled the agent marker turn");
          if (proofPath) {
            try {
              writeFileSync(proofPath, "", { mode: 0o600 });
            } catch {
              /* disposable cache: failing to persist the marker only costs a check next time */
            }
          }
        } catch (error) {
          if (proofPath) {
            try {
              rmSync(proofPath, { force: true });
            } catch {
              /* disposable cache */
            }
          }
          throw error;
        }
        if (applied.effort !== desired.effort) applied = await verifyPromptConfig(set, desired);
      }

      input.signal?.throwIfAborted();
      if (proc.signalCode) throw new Error(memory.describeKill(proc.signalCode));
      if (proc.exitCode !== null) throw new Error("agy exited during session setup");
      instance = new CliProcess(proc, client, input, ownedRecipe.preface, proofPath, path, modelLabel(options), lastPromptLabel, {
        sessionKey,
        agentVersion,
        offeredModels,
        marker,
        toolsPath,
        logFile,
        getStderr,
        describeKill: memory.describeKill,
      });
      instance.sessionId = sessionId;
      instance.adoptSetupUsage(setupUsage, setupRows);
      setupUsage = undefined;
      openingUsage.delete(retireSetupUsage);
      phase = "ready";
      live.add(instance);
      if (server) registerHandoffTarget(sessionKey, instance, instance.agyTools.map(({ name }) => name));
      recordStatus({
        agentVersion,
        agentName: ownedRecipe.name,
        agentProof: verify ? "marker" : "cached",
        offeredModels,
        configured: { model: input.modelId, effort: applied.effort ?? "unset" },
        signedIn: true,
        ...(typeof opened?._meta?.antigravity?.tier?.name === "string"
          ? { plan: opened._meta.antigravity.tier.name }
          : {}),
      });

      proc.once("exit", (code, signal) => instance?.handleExit(code, signal));
      proc.once("error", (error) => instance?.fatal(error.message));
      input.signal?.removeEventListener("abort", abortOpen);

      return instance;
    } catch (error) {
      return disposeOnFailure(error);
    }
  }

  get alive(): boolean {
    return !this.retired && this.exitCode === null && this.exitSignal === null;
  }

  get hasPendingHandoffs(): boolean {
    return this.pending.size > 0;
  }

  get turnInFlight(): boolean {
    return this.promptInFlight;
  }

  stderr(): string {
    return this.getStderr();
  }

  diagnostic(message: string): void {
    this.fatal(message);
  }

  fatal(message: string): void {
    if (this.stagedCapture) this.stagedCapture.fail(message);
    else this.sink?.onFatal(message);
  }

  private guardMemory(message: string): void {
    if (!this.alive) return;
    this.memoryRetirement = message;
    const awaitingPiTool = this.hasPendingHandoffs;
    const attached = Boolean(this.sink || this.stagedCapture);
    // retire() ends an attached caller with this message; a staged prompt is ended here.
    void this.retire(["memory_guard"]);
    if (this.stagedCapture) this.fatal(message);
    else if (!attached) this.input.onProcessEvent?.(awaitingPiTool
      ? `${message} In-flight tool results cannot resume their blocked call.` : message);
  }

  private handleExit(code: number | null, signal: NodeJS.Signals | null = null): void {
    this.exitCode = code;
    this.exitSignal = signal;
    unregisterHandoffTarget(this.sessionKey);
    this.resultPages.clear();
    this.releaseWaits("agy exited before this result arrived");
    if (this.retired) return; // retire() checkpoints after observing exit.
    // A caller still deciding the prompt's outcome keeps its usage owner until it retires.
    if (!this.usageHeld) {
      live.delete(this);
      this.finalizeUsageEvidence();
    }
    for (const [, call] of this.pending)
      call.respond({
        content: [{ type: "text", text: "agy exited before Pi answered this tool call" }],
        isError: true,
      });
    this.pending.clear();
    if (this.sink) this.sink.onClose(code, signal);
    else if (signal && !this.stagedCapture) this.input.onProcessEvent?.(this.describeKill(signal));
  }

  /**
   * ACP asks whether the model may run one tool call. Pi's authority is the
   * broker: authorize only the exact declared Pi proxy on the active ACP
   * session. Recipe settings about what agy should offer are not authority.
   */
  decidePermission(params: any): { outcome: "allowed" | "denied" } {
    const name = params?.toolCall?.name;
    const request = piToolRequest(params?.toolCall, agyTools(this.input.tools));
    const piTool = request?.tool;
    const allowed = !this.retired && !this.stagedCapture && this.promptInFlight &&
      params?.sessionId === this.sessionId &&
      ((this.input.nativeTool !== undefined && name === this.input.nativeTool &&
        this.input.allowNativeArgs?.(params.toolCall) === true) ||
        piTool !== undefined);
    if (!allowed && !this.retired) {
      // Disclose, never swallow: the episode must not end as a clean stop
      // with the model's only action silently refused. Only this session's
      // real prompt is charged; staged history prompts deny by design.
      if (params?.sessionId === this.sessionId && this.promptInFlight && !this.stagedCapture)
        (this.deniedCalls ??= []).push(deniedCallLabel(params?.toolCall));
      else if (params?.sessionId !== this.sessionId)
        logTransportFact(`agy asked to run ${deniedCallLabel(params?.toolCall)} for an ACP session this Pi turn does not own; it was denied.`, { repeat: true });
    }
    if (allowed && piTool) {
      const toolCallId = params?.toolCall?.toolCallId;
      if (typeof toolCallId === "string" && toolCallId.length > 0) {
        this.activeAcpCalls?.set(toolCallId, {
          toolCallId,
          mcpName: name,
          piName: piTool.name,
          args: request!.args,
        });
      }
    }
    return { outcome: allowed ? "allowed" : "denied" };
  }

  /** Tool calls refused since the last call; names only, never arguments. */
  deniedCalls?: string[];

  takeDeniedCalls(): string[] {
    const calls = this.deniedCalls ?? [];
    this.deniedCalls = undefined;
    return calls;
  }

  /**
   * Replay what arrived while detached, in arrival order. A handoff or the
   * prompt end finishes the episode; what follows stays for the next one.
   */
  attach(sink: EpisodeSink): void {
    if (this.retired) {
      // Retired while the caller was still getting ready (a readback or staged
      // prompt answered as the session went): end that caller, never wait on it.
      sink.onFatal(this.memoryRetirement ?? `Pi tether retired this agy session (${this.retiredReasons.join(", ") || "retired"}) before its turn finished; no tool was run again.`);
      return;
    }
    this.sink = sink;
    while (this.sink === sink && this.buffered.length) {
      const item = this.buffered.shift();
      if (item.type === "update") sink.onUpdate(item.update);
      else if (item.type === "result") sink.onPromptResult(item.result);
      else if (item.type === "handoff") this.surface(item.invocation);
      else if (item.type === "fatal") sink.onFatal(item.message);
    }
  }

  private surface(invocation: HandoffInvocation): void {
    this.emitted.add(invocation.piCallId);
    this.sink!.onHandoffCall(invocation);
  }

  detach(): void {
    this.sink = undefined;
  }

  private routeUpdate(update: any): void {
    const staged = this.stagedCapture;
    if (staged) {
      if (update?.sessionUpdate === "agent_message_chunk" && typeof update.content?.text === "string") {
        staged.text += update.content.text;
        const problem = gatewayRefusalProblem(staged.text);
        if (problem) {
          this.cancel();
          staged.fail(problem);
        }
      }
      return;
    }
    if (
      update?.sessionUpdate === "tool_call_update" &&
      (update.status === "completed" || update.status === "failed" || update.status === "cancelled") &&
      typeof update.toolCallId === "string"
    ) {
      this.activeAcpCalls.delete(update.toolCallId);
    }
    if (this.sink) this.sink.onUpdate(update);
    else this.buffered.push({ type: "update", update });
  }

  private routeResult(result: AcpPromptResult): void {
    this.promptInFlight = false;
    this.turnActive = false;
    // The turn ended without these results being read.
    // A call that never reached Pi (queued behind another) never runs: it is simply dropped.
    for (const [piCallId, call] of this.waiting)
      if (call.result) this.unread.set(piCallId, call.tool);
      else if (this.emitted.has(piCallId)) this.late.set(piCallId, call.tool);
    this.waiting.clear();
    // agy's turn ended while it still waited on these calls: nothing it asked
    // for can be answered any more. A call Pi was given is owed (Pi keeps its
    // result for the next message); one Pi was not given never surfaces.
    for (const [piCallId, call] of this.pending) {
      clearTimeout(this.deadlines.get(piCallId));
      this.deadlines.delete(piCallId);
      if (this.emitted.has(piCallId)) this.late.set(piCallId, call.name);
      call.respond({ content: [{ type: "text", text: "This turn ended before Pi's result arrived; it was not delivered." }], isError: true });
    }
    this.pending.clear();
    this.buffered = this.buffered.filter(item => item.type !== "handoff");
    for (const [handle, waiters] of this.pageWaiters) {
      for (const { invocation, timer } of waiters) {
        clearTimeout(timer);
        invocation.respond({ content: [{ type: "text", text: "This turn has ended before the result was read; it was not delivered in this turn." }], isError: true });
      }
      this.pageWaiters.delete(handle);
    }
    // Pages serve only the prompt that delivered them.
    this.resultPages.clear();
    if (this.sink) this.sink.onPromptResult(result);
    else this.buffered.push({ type: "result", result });
  }

  /** A call the tether answers itself: its inference step is this turn's spend, carried at the next Pi boundary. */
  private witnessInternal(tool: string, args: Record<string, unknown>): void {
    for (const [id, entry] of this.activeAcpCalls)
      if (entry.piName === tool && acpArgsMatch(entry.args, args)) {
        this.activeAcpCalls.delete(id);
        this.promptUsage?.internal({ toolCallId: entry.toolCallId, toolName: entry.mcpName });
        return;
      }
  }

  /** Broker callback: a Pi tool call is blocked and waiting for Pi. */
  onHandoffCall(invocation: HandoffInvocation): void {
    if (!this.alive || this.stagedCapture || !this.promptInFlight) {
      invocation.respond({ content: [{ type: "text", text: "Pi is not accepting tool calls; tool not executed" }], isError: true });
      return;
    }
    if (invocation.name === PAGE_TOOL && this.pagesOffered) {
      // Answered here from the retained result: Pi already holds it whole and
      // runs nothing again, so the turn does not return to Pi.
      this.witnessInternal(PAGE_TOOL, invocation.arguments);
      const awaited = this.resultPages.awaiting(invocation.arguments);
      if (awaited) {
        if (invocation.arguments.page !== 1) {
          invocation.respond({ content: [{ type: "text", text: `${awaited.tool}'s result is not ready yet; call ${PAGE_TOOL} with page 1 to wait for it.` }], isError: true });
          return;
        }
        this.holdForResult(invocation, awaited.handle, awaited.tool, awaited.toolCallId);
        return;
      }
      const { result, event } = this.resultPages.read(invocation.arguments);
      if (event?.page === 1)
        for (const [piCallId, call] of this.waiting)
          if (call.handle === invocation.arguments.handle) this.waiting.delete(piCallId);
      if (event) {
        logTransportFact(`agy read page ${event.page} of ${event.pages} of a paged ${event.tool} result.`, { repeat: true });
        this.input.onResultPage?.(event);
      } else logTransportFact("agy asked for a result page that does not exist; it was told so.", { repeat: true });
      invocation.respond(result);
      return;
    }
    // The model calling a tool again, with identical arguments, while an
    // earlier call it was told is still running has not been read: point it
    // to that call's handle, never run it twice, and never pass the earlier
    // result off as a fresh one. Once that result is read, a repeat runs anew.
    for (const [original, call] of this.waiting)
      if (call.tool === invocation.name && canonicalJson(call.args) === canonicalJson(invocation.arguments)) {
        this.witnessInternal(invocation.name, invocation.arguments);
        logTransportFact(`agy repeated ${call.tool} with identical arguments before reading the earlier call's result; it was pointed to that result and nothing was run again.`, { repeat: true });
        this.input.onResultPage?.({ event: "repeat", toolCallId: original, tool: call.tool, bytes: 0, pages: 0 });
        invocation.respond(repeatedCallResult(call.tool, call.handle,
          call.result !== undefined ? "ready" : this.piCallState(original)));
        return;
      }
    this.pending.set(invocation.piCallId, invocation);
    this.callStarts.set(invocation.piCallId, invocation.receivedAt);
    if (this.pagesOffered)
      this.deadlines.set(invocation.piCallId, setTimeout(() => this.answerStillRunning(invocation),
        Math.max(0, invocation.receivedAt + ANSWER_BEFORE_MS - Date.now())));
    const matches = [...this.activeAcpCalls.values()].filter(
      entry => entry.piName === invocation.name && acpArgsMatch(entry.args, invocation.arguments),
    );
    if (matches.length === 1) {
      const match = matches[0]!;
      this.activeAcpCalls.delete(match.toolCallId);
      this.handoffWitnesses.set(invocation.piCallId, { toolCallId: match.toolCallId, toolName: match.mcpName });
    } else {
      this.handoffWitnesses.set(invocation.piCallId, {
        toolCallId: undefined,
        toolName: `mcp_${MCP_SERVER_NAME}_${invocation.name}`,
      });
    }
    if (this.sink) this.surface(invocation);
    else this.buffered.push({ type: "handoff", invocation });
  }

  private readonly callStarts = new Map<string, number>();

  /**
   * Hold an MCP call until Pi's result for `toolCallId` arrives, or answer
   * "still running" again before agy's limit (the same handle stays valid).
   */
  private holdForResult(invocation: HandoffInvocation, handle: string, tool: string, toolCallId: string): void {
    const waiters = this.pageWaiters.get(handle) ?? [];
    const timer = setTimeout(() => {
      const list = this.pageWaiters.get(handle) ?? [];
      const at = list.findIndex(w => w.invocation === invocation);
      if (at < 0) return;
      list.splice(at, 1);
      logTransportFact(`agy was told again that ${tool} ${({ running: "is still running in Pi", pending: "is no longer running in Pi, its result not yet handed over", queued: "has not started yet" } as const)[this.piCallState(toolCallId)]}.`, { repeat: true });
      this.input.onResultPage?.({ event: "waiting", toolCallId, tool, bytes: 0, pages: 0 });
      invocation.respond(stillRunningResult(tool, handle, Date.now() - this.callStart(toolCallId), this.piCallState(toolCallId)));
    }, Math.max(0, invocation.receivedAt + ANSWER_BEFORE_MS - Date.now()));
    waiters.push({ invocation, timer });
    this.pageWaiters.set(handle, waiters);
  }

  /** Calls Pi reports finished whose result has not been handed to agy yet. */
  private readonly finishedInPi = new Set<string>();

  /** Pi finished running this call (tool_execution_end); its result may not have reached the tether yet. */
  noteFinished(piCallId: string): void {
    if (this.emitted.has(piCallId)) this.finishedInPi.add(piCallId);
  }

  private piCallState(piCallId: string): PiCallState {
    return this.finishedInPi.has(piCallId) ? "pending" : this.emitted.has(piCallId) ? "running" : "queued";
  }

  private callStart(piCallId: string): number {
    return this.callStarts.get(piCallId) ?? Date.now();
  }

  /**
   * agy is about to fail a call Pi is still running (or has not started).
   * Answer it honestly instead; Pi's result goes to the handle.
   */
  private answerStillRunning(invocation: HandoffInvocation): void {
    const { piCallId, name } = invocation;
    this.deadlines.delete(piCallId);
    if (this.pending.get(piCallId) !== invocation || !this.alive) return;
    this.pending.delete(piCallId);
    const handle = this.resultPages.reserve(name, piCallId);
    this.waiting.set(piCallId, { handle, tool: name, args: invocation.arguments });
    const state = this.piCallState(piCallId);
    invocation.respond(stillRunningResult(name, handle, Date.now() - invocation.receivedAt, state));
    logTransportFact(`agy's per-call limit is near: agy's answer says ${name} ${({ running: "is still running", pending: "is no longer running, its result not yet handed over,", queued: "is waiting to start" } as const)[state]} in Pi and to fetch its result later; nothing was run again.`, { repeat: true });
    this.input.onResultPage?.({ event: "waiting", toolCallId: piCallId, tool: name, bytes: 0, pages: 0 });
  }

  /**
   * Give Pi's result to the call that asked for it: the blocked MCP call, or
   * the handle of a call agy was told is still running. `late`: agy's turn has
   * ended, so the next prompt carries it.
   */
  /** A prompt result arrived while nothing was attached, and nothing has read it yet. */
  get hasBufferedResult(): boolean {
    return this.buffered.some(item => item.type === "result");
  }

  /** Whether an episode is attached (it owns errors from here on). */
  get attached(): boolean {
    return this.sink !== undefined;
  }

  /** Whether agy's turn ended before this call's result arrived: nothing more goes to agy for it. */
  isLate(piCallId: string): boolean {
    return this.late.has(piCallId);
  }

  deliverHandoffResult(piCallId: string, result: HandoffResult): "answered" | "handle" | "late" | false {
    clearTimeout(this.deadlines.get(piCallId));
    this.deadlines.delete(piCallId);
    this.emitted.delete(piCallId);
    this.finishedInPi.delete(piCallId);
    this.callStarts.delete(piCallId);
    const call = this.pending.get(piCallId);
    if (call) {
      this.pending.delete(piCallId);
      call.respond(result);
      return "answered";
    }
    const tool = this.waiting.get(piCallId);
    if (tool) {
      this.resultPages.fulfil(tool.handle, result);
      const waiters = this.pageWaiters.get(tool.handle) ?? [];
      this.pageWaiters.delete(tool.handle);
      if (waiters.length) this.waiting.delete(piCallId);
      else tool.result = result;
      for (const { invocation, timer } of waiters) {
        clearTimeout(timer);
        invocation.respond(result);
        this.input.onResultPage?.({ event: "read", toolCallId: piCallId, tool: tool.tool, bytes: 0, pages: 1, page: 1 });
      }
      return "handle";
    }
    const late = this.late.get(piCallId);
    if (late !== undefined) {
      // Pi keeps the result; the model never read it, so the next message restarts with history.
      this.late.delete(piCallId);
      this.unread.set(piCallId, late);
      return "late";
    }
    return false;
  }

  /** Calls Pi is running that agy was told are still running. */
  get hasWaitingCalls(): boolean {
    return this.waiting.size > 0 || this.late.size > 0;
  }

  /** Pi's results answer exactly the calls Pi was given, blocked or waiting. */
  canContinueHandoff(ids: string[]): boolean {
    const open = [...this.pending.keys(), ...this.waiting.keys(), ...this.late.keys()].filter(id => this.emitted.has(id));
    return ids.length > 0 && ids.length === open.length && ids.every(id => open.includes(id));
  }

  /** Verify live model and effort before a new prompt; never trust a default. */
  async ensureConfigured(thinkingLevel: string | undefined): Promise<void> {
    let options: readonly ConfigOption[] | undefined;
    await verifyPromptConfig(async (configId, value) => options = (await Promise.race([this.client.request(
      "session/set_config_option", { sessionId: this.sessionId, configId, value },
    ), this.retirementNotice]))?.configOptions, desiredConfig(this.modelId, thinkingLevel));
    this.currentModelLabel = modelLabel(options);
  }

  private nextAssembly(): TurnAssembly {
    return assemblyFor(this.appDataDirPath, this.lastPromptLabel, this.currentModelLabel, this.firstPromptPreface.join("\n"));
  }

  planTurns(messages: any[], toolCount: number) {
    return planTurns({ messages, toolCount, agentVersion: this.agentVersion, first: this.nextAssembly(), later: { appDataDirPath: this.appDataDirPath } });
  }

  private startPrompt(blocks: PromptBlock[]): Promise<AcpPromptResult> {
    if (this.promptInFlight) throw new Error("agy session already has a prompt in flight");
    checkFallback(this.logFile, this.proofPath);
    // The usage owner holds agy's terminal as soon as it arrives, before any
    // failure, abort or exit arbitration can discard it.
    const usage = this.promptUsage;
    const result = requestPrompt(this.client, this.sessionId, blocks, this.nextAssembly(), this.agentVersion, this.modelId)
      .then(answer => { usage?.received(answer?.usage); return answer; });
    this.promptInFlight = true;
    this.turnActive = true;
    this.firstPromptPreface = [];
    this.lastPromptLabel = this.currentModelLabel;
    return result.finally(() => checkFallback(this.logFile, this.proofPath));
  }

  /** A hidden context-only turn. Never buffer updates or allow a tool handoff. */
  async sendStagedPrompt(blocks: PromptBlock[], signal?: AbortSignal, record?: RecordUsageObservation): Promise<void> {
    signal?.throwIfAborted();
    if (this.sink || this.promptInFlight || this.stagedCapture)
      throw new Error("agy must be idle before staging context");
    this.finalizeUsageEvidence();
    // A staged turn is real spend with no Pi message: its steps and terminal
    // are journaled on their own, through refusal, abort and teardown.
    this.activeAcpCalls.clear();
    this.handoffWitnesses.clear();
    this.promptUsage = this.beginUsage(record);
    this.promptUsage.purpose = "staged";
    let fail!: (message: string) => void;
    const failed = new Promise<never>((_, reject) => { fail = message => reject(new Error(message)); });
    const abort = () => { this.cancel(); fail("Request aborted"); };
    this.stagedCapture = { text: "", fail };
    signal?.addEventListener("abort", abort, { once: true });
    try {
      const result = await Promise.race([failed, this.startPrompt(blocks)]);
      signal?.throwIfAborted();
      const { failure } = inspectVendorPrompt(this.agentVersion, this.stagedCapture.text, result);
      if (failure) throw failure;
      if (result.stopReason !== "end_turn")
        throw new Error(`agy did not finish the staged context turn (${result.stopReason ?? "missing stop reason"})`);
    } finally {
      signal?.removeEventListener("abort", abort);
      this.stagedCapture = undefined;
      this.promptInFlight = false;
      this.turnActive = false;
    }
  }

  private promptUsage?: PromptUsage;
  private observedUsageRows = new Map<number, string>();
  /** The first observer's baseline in this process (null: its sample failed); undefined before any. */
  private firstUsageBaseline?: number | null;

  /** Continue the setup marker turn's usage evidence: same observed rows, retired when the next prompt begins. */
  adoptSetupUsage(usage: PromptUsage | undefined, observed: Map<number, string>): void {
    this.observedUsageRows = observed;
    if (usage && this.firstUsageBaseline === undefined) this.firstUsageBaseline = usage.baselineIdx ?? null;
    this.promptUsage = usage;
  }

  /** Set when the setup marker turn retired with no readable step: said on the next prompt's evidence. */
  private inheritedUncertainty?: string;

  /** Begin the next prompt's usage owner, carrying any uncertainty an earlier hidden turn left. */
  private beginUsage(record?: RecordUsageObservation): PromptUsage {
    // Only after an earlier observer on this conversation (whether or not it
    // could read) can a step be committed that no observer recorded; steps
    // below the first observer's baseline were there before this process.
    const firstBaseline = this.firstUsageBaseline;
    const usage = PromptUsage.begin(this.appDataDirPath, this.sessionId, this.agentVersion, record, this.observedUsageRows, firstBaseline);
    if (firstBaseline === undefined) this.firstUsageBaseline = usage.baselineIdx ?? null;
    usage.uncertainty = this.inheritedUncertainty;
    this.inheritedUncertainty = undefined;
    return usage;
  }

  private usageHeld = false;

  /**
   * The caller decides this prompt's outcome after its terminal (the image
   * tool verifies its file): exit leaves the usage owner to retirement, so the
   * terminal is carried by the result or journaled once, never both.
   */
  holdUsageUntilRetired(): void {
    this.usageHeld = true;
  }

  /** The caller has decided the outcome: once the session has ended, its usage evidence closes now. */
  releaseUsage(): void {
    if (!this.usageHeld) return;
    this.usageHeld = false;
    // Only once agy has exited: a stop still under way reads its last steps at exit.
    if (this.exitCode !== null || this.exitSignal !== null) {
      live.delete(this);
      this.finalizeUsageEvidence();
    }
  }

  finalizeUsageEvidence(): void {
    const usage = this.promptUsage;
    this.promptUsage = undefined;
    // One process's checkpoint fault must not skip cleanup or other checkpoints.
    try {
      usage?.retired();
    } catch (error) {
      logTransportFact(`agy step usage could not be checkpointed (error code ${errorCode(error)}); those steps stay unrecorded.`, { repeat: true });
    }
    // Decided after retirement's own read, so only a marker whose step was
    // still unreadable (or whose read failed) passes the doubt on.
    if (usage?.purpose === "verify" && usage.stepsUnseen)
      this.inheritedUncertainty = "agy's hidden setup marker turn had no readable step when this prompt began; a step recorded here may be that turn's";
    // A hidden staging turn that saw no step either has not spent that doubt: pass it on.
    else if (usage?.purpose === "staged" && usage.stepsUnseen && usage.uncertainty)
      this.inheritedUncertainty = usage.uncertainty;
  }

  handoffUsage(contextTokens?: number, piCallId?: string) {
    const witness: HandoffWitness = piCallId !== undefined
      ? (this.handoffWitnesses.get(piCallId) ?? { toolCallId: undefined })
      : { toolCallId: undefined };
    if (piCallId !== undefined) this.handoffWitnesses.delete(piCallId);
    return this.promptUsage?.handoff(contextTokens, witness) ?? acpUsage(undefined);
  }

  terminalUsage(usage: AcpPromptResult["usage"], contextTokens?: number) {
    const counts = this.promptUsage?.terminal(usage, contextTokens) ?? acpUsage(usage);
    this.activeAcpCalls.clear();
    this.handoffWitnesses.clear();
    return counts;
  }

  /** Send the final prompt; results and updates route to the attached episode. */
  sendPrompt(blocks: PromptBlock[], record?: RecordUsageObservation): void {
    this.finalizeUsageEvidence();
    // Baseline after marker and staging: never charge their steps to Pi turns.
    this.activeAcpCalls.clear();
    this.handoffWitnesses.clear();
    this.deniedCalls = undefined;
    this.promptUsage = this.beginUsage(record);
    void this.startPrompt(blocks)
      .then((result) => {
        if (this.retired) return;
        this.routeResult(result ?? {});
      })
      .catch((error) => {
        this.promptInFlight = false;
        this.turnActive = false;
        if (this.retired) return;
        const message = error instanceof Error ? error.message : String(error);
        if (this.sink) { this.sink.onFatal(message); return; }
        // While Pi runs a tool no episode is attached. The prompt is gone, so
        // nothing it asked for may still reach Pi: release every call Pi has
        // not been given, and end the next episode with this failure.
        this.failure = message;
        // Before any of them is answered: the next restart notice names each.
        this.releasedOutstanding = this.outstandingCalls;
        for (const id of this.emitted) this.failedCalls.add(id);
        const notRun = "agy's turn failed; this tool call was not run";
        const undelivered = "agy's turn failed before this result could be delivered";
        // Calls Pi was never given leave the queue; each unanswered call is answered once.
        this.buffered = this.buffered.filter(item => item.type !== "handoff");
        for (const [id, call] of this.pending)
          call.respond({ content: [{ type: "text", text: this.emitted.has(id) ? undelivered : notRun }], isError: true });
        this.pending.clear();
        this.releaseWaits(undelivered);
        this.buffered.push({ type: "fatal", message });
      });
  }

  /** Tools whose result arrived but the model did not read before its turn ended (Pi holds each). */
  get unreadResults(): ReadonlyMap<string, string> {
    return this.unread;
  }

  /** Tools Pi is still running after agy's turn ended without their result. */
  get owedResults(): ReadonlyMap<string, string> {
    return this.late;
  }

  private releasedOutstanding: OutstandingCall[] = [];

  /**
   * Calls of Pi's that agy's turn ended without (`ended`: unread or owed), or
   * that were still pending when the turn was stopped (`stopped`: cancelled,
   * retired or exited). Ids and tool names only, kept through retirement and exit.
   */
  get outstandingCalls(): OutstandingCall[] {
    const current: OutstandingCall[] = [];
    for (const [id, tool] of this.unread) current.push([id, tool, "ended"]);
    for (const [id, tool] of this.late) current.push([id, tool, "ended"]);
    // As routeResult counts them: a delivered result, or a call Pi was given.
    for (const [id, call] of this.waiting) if (call.result || this.emitted.has(id)) current.push([id, call.tool, "stopped"]);
    for (const [id, call] of this.pending) if (this.emitted.has(id)) current.push([id, call.name, "stopped"]);
    return mergeOutstanding(this.releasedOutstanding, current);
  }

  /** Answer everything still waiting on this session; nothing can be delivered any more. */
  private releaseWaits(text: string): void {
    // The next restart notice still names every call this leaves unanswered.
    this.releasedOutstanding = this.outstandingCalls;
    for (const timer of this.deadlines.values()) clearTimeout(timer);
    this.deadlines.clear();
    for (const waiters of this.pageWaiters.values())
      for (const { invocation, timer } of waiters) {
        clearTimeout(timer);
        invocation.respond({ content: [{ type: "text", text }], isError: true });
      }
    this.pageWaiters.clear();
    this.waiting.clear();
    this.late.clear();
    this.unread.clear();
    this.emitted.clear();
    this.finishedInPi.clear();
    this.callStarts.clear();
  }

  /** Ask agy to cancel the running turn; the prompt terminal follows. */
  cancel(): void {
    if (!this.alive) return;
    try {
      this.client.notify("session/cancel", { sessionId: this.sessionId });
    } catch {
      /* the process is already gone; exit handling owns the message */
    }
  }

  async retire(reasons: string[] = []): Promise<void> {
    if (this.retired) return this.retirement;
    this.retired = true;
    this.retiredReasons = reasons;
    // Whatever retires it, the session's next restart notice names its unread calls.
    if (this.input.piSessionId) keepOutstanding(this.input.piSessionId, this);
    recordStatus({ lastRetirement: reasons });
    unregisterHandoffTarget(this.sessionKey);
    this.resultPages.clear();
    this.releaseWaits("Pi tether retired the session before this result arrived");
    for (const [, call] of this.pending)
      call.respond({
        content: [
          {
            type: "text",
            text: "Pi tether retired the session before answering this tool call",
          },
        ],
        isError: true,
      });
    this.pending.clear();
    this.client.close("agy tether session retired");
    // Retired from outside (model change, compaction, memory guard) while a
    // caller waits on this session: end that caller once, now. A terminal
    // agy still writes is collected below all the same.
    const message = this.memoryRetirement ?? `Pi tether retired this agy session (${reasons.join(", ") || "retired"}) before its turn finished; no tool was run again.`;
    const sink = this.sink;
    this.sink = undefined;
    sink?.onFatal(message);
    // A caller not yet attached (configuring, or sending a staged part) ends now as well.
    this.stagedCapture?.fail(message);
    this.noticeRetired(new Error(message));
    this.retirement = (async () => {
      try {
        if (this.exitCode === null && this.exitSignal === null) await stopProcess(this.proc);
      } finally {
        // A caller still deciding the prompt's outcome keeps the usage owner until it releases it.
        if (!this.usageHeld) {
          live.delete(this);
          this.finalizeUsageEvidence();
        }
      }
    })();
    return this.retirement;
  }

  retirementReasons(): string[] {
    return [...this.retiredReasons];
  }
}

/**
 * Keep a warm connection for the session's next call. There is no expiry of
 * our own: the next turn's signature/history mismatch retires it, and Pi's
 * session lifecycle events retire it explicitly.
 */
/**
 * Keep a process for the Pi session's next request. `signal`: the Pi run
 * whose tool call the process's prompt is waiting on. Aborting that run
 * cancels exactly that prompt and retires its process, so agy is never told
 * an aborted tool is still running; the next request starts fresh.
 */
export function parkCliProcess(
  piSessionId: string,
  cli: CliProcess,
  cause: string,
  signal?: AbortSignal,
): void {
  takeParkedCliProcess(piSessionId);
  const entry: { cli: CliProcess; cause: string; disarm?: () => void } = { cli, cause };
  parked.set(piSessionId, entry);
  if (!signal) return;
  const onAbort = () => {
    if (parked.get(piSessionId) === entry) settleParked(piSessionId, "abort_while_parked");
  };
  if (signal.aborted) { onAbort(); return; }
  signal.addEventListener("abort", onAbort, { once: true });
  entry.disarm = () => signal.removeEventListener("abort", onAbort);
}

/** Cancel exactly the parked prompt for this Pi session and retire its process. */
export type OutstandingCall = [id: string, tool: string, how: "ended" | "stopped"];

function mergeOutstanding(a: OutstandingCall[], b: OutstandingCall[]): OutstandingCall[] {
  const byId = new Map<string, OutstandingCall>();
  for (const call of [...a, ...b]) if (!byId.has(call[0])) byId.set(call[0], call);
  return [...byId.values()];
}

/**
 * Per Pi session: calls of retired connections that no restart notice has
 * named yet. Kept across every retirement path until a restart discloses them.
 */
const settledOutstanding = new Map<string, OutstandingCall[]>();

/** Keep a retired connection's outstanding calls for the session's next restart notice. */
export function keepOutstanding(piSessionId: string, cli: CliProcess): void {
  const calls = mergeOutstanding(settledOutstanding.get(piSessionId) ?? [], cli.outstandingCalls);
  if (calls.length) settledOutstanding.set(piSessionId, calls);
}

export function outstandingFor(piSessionId: string): OutstandingCall[] {
  return settledOutstanding.get(piSessionId) ?? [];
}

/** A restart notice named these calls. */
export function outstandingDisclosed(piSessionId: string): void {
  settledOutstanding.delete(piSessionId);
}

function settleParked(piSessionId: string, reason: string): void {
  const entry = parked.get(piSessionId);
  if (!entry) return;
  parked.delete(piSessionId);
  entry.disarm?.();
  entry.cli.cancel();
  // Its retirement keeps the outstanding calls for the session's next restart notice.
  void entry.cli.retire([reason]);
}

/**
 * Whether Pi started a tool in the session's current run, from Pi's own
 * events: set on tool_execution_start, cleared when the session starts and
 * when its run settles (retries, compaction and continuations stay inside a
 * run). Absent for a session this process has no events for.
 */
const runToolEvidence = new Map<string, boolean>();

export function noteToolStarted(piSessionId: string): void {
  runToolEvidence.set(piSessionId, true);
}

/** A run boundary: the session started, or its run settled (no retry, compaction or continuation follows). */
export function noteRunBoundary(piSessionId: string): void {
  runToolEvidence.set(piSessionId, false);
}

export function toolStartedThisRun(piSessionId: string): boolean | undefined {
  return runToolEvidence.get(piSessionId);
}

/** Pi's run for this session has settled: settle its parked prompt and start a new run boundary. */
export function runSettled(piSessionId: string): void {
  noteRunBoundary(piSessionId);
  settleEndedRun(piSessionId);
}

/** The session is gone: drop its per-session state. */
export function forgetPiSession(piSessionId: string): void {
  runToolEvidence.delete(piSessionId);
  settledOutstanding.delete(piSessionId);
}

/**
 * Pi's run for this session has settled (agent_settled: no retry, compaction
 * or continuation follows), or a request failed before continuing it. A
 * prompt still parked mid-turn for a Pi tool call, or holding an unread
 * prompt result, can never be continued by that run (for example a tool that
 * ended the batch with `terminate`), so it is cancelled and its evidence
 * journaled rather than left telling agy the tool still runs. An idle,
 * finished connection stays warm for the next run.
 */
export function settleEndedRun(piSessionId: string): void {
  const entry = parked.get(piSessionId);
  if (!entry) return;
  if (entry.cli.turnInFlight || entry.cli.hasBufferedResult) settleParked(piSessionId, "run_ended_while_parked");
  else { entry.disarm?.(); entry.disarm = undefined; }
}

/** A call Pi finished (Pi's tool_execution_end) in this session: answers to agy stop saying it is running. */
export function noteToolFinished(piSessionId: string, piCallId: string): void {
  // While Pi runs its tools the process serving them is parked for that session.
  parked.get(piSessionId)?.cli.noteFinished(piCallId);
}

/** Whether this process is parked for its Pi session right now. */
export function isParked(cli: CliProcess): boolean {
  for (const entry of parked.values()) if (entry.cli === cli) return true;
  return false;
}

export function takeParkedCliProcess(
  piSessionId: string,
): CliProcess | undefined {
  const entry = parked.get(piSessionId);
  if (!entry) return undefined;
  parked.delete(piSessionId);
  entry.disarm?.();
  return entry.cli;
}

/**
 * Close the setup marker usage of every open still in progress or ending:
 * its received terminal and committed steps are journaled now. A terminal
 * read later is still journaled once by its own owner.
 */
export function closeOpeningUsage(): void {
  for (const retire of [...openingUsage]) retire();
}

/** Synchronous last observation before the process exit hook deletes runtime storage. */
export function checkpointLiveUsage(): void {
  for (const cli of live) cli.finalizeUsageEvidence();
  closeOpeningUsage();
}

export async function retireAllCliProcesses(reason: string): Promise<void> {
  // Only a real teardown invalidates in-flight calls. An ordinary
  // session_start with nothing to retire must not abort the turn that follows.
  const before = live.size + parked.size;
  for (const key of [...parked.keys()]) {
    const entry = parked.get(key);
    parked.delete(key);
    if (!entry) continue;
    entry.disarm?.();
    await entry.cli.retire([reason, entry.cause]);
  }
  const all = [...live];
  await Promise.all(all.map((cli) => cli.retire([reason])));
  if (before > 0) lifecycle.invalidate();
}
