import { endStreamWithError } from "pi-tether-core/pi-stream";
import { requestSignature, matchesPrefix } from "pi-tether-core/request";
/**
 * Pi owns prompts, tools and history. agy is a disposable live transport.
 *
 * Reuse a parked ACP connection only while its acknowledged Pi history matches.
 * Every replacement imports the full Pi transcript. A Pi tool call runs through
 * the handoff broker: agy blocks inside the MCP call, Pi executes the tool, and
 * the next provider call answers that same blocked call on the same process.
 */

import {
  type AssistantMessage,
  type AssistantMessageEventStream,
  createAssistantMessageEventStream,
  isContextOverflow,
  isRetryableAssistantError,
  type Model,
  type SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import { isOverflowError, OVERFLOW_PREFIX } from "./overflow.js";
import {
  piContext as normalizePiContext,
  historyHash,
} from "./pi-context.js";
import {
  CliProcess,
  getCliLifecycleRevision,
  parkCliProcess,
  reservedToolNames,
  takeParkedCliProcess,
  settleEndedRun,
  toolStartedThisRun,
  outstandingDisclosed,
  outstandingFor,
  type OutstandingCall,
  isParked,
  type EpisodeSink,
} from "./cli-process.js";
import { assertImageSupport } from "./cli-catalog.js";
import { splitRefusedPrompt } from "./agent-recipe.js";
import { acpUsage, createEventBridge, PROVIDER_ID, unavailableUsage } from "./event-bridge.js";
import { VendorPromptFailure } from "./vendor-notices.js";
import type { ToolDefinition } from "./mcp-config.js";
import type { HandoffResult } from "./handoff-broker.js";
import {
  EMPTY_CATALOG_FACT, GENERATION_CONTROLS_FACT, RESULT_FRAMING_FACT, TOOL_CATALOG_FACT,
  errorCode, guardResultImages, logTransportFact, outgoingTextBytes, resultLossNotices, strictTransport, undeliveredResult, transportNotice, type ResultLossNotice,
} from "./degradations.js";
import { PAGE_BYTES, type ResultPageEvent } from "./result-pages.js";
import { TurnLimitError, type TurnPlan } from "./turn-budget.js";
import { allowSearchArgs, nativeSearchEnabled, type NativeSearchSurface } from "./native-search.js";
import type { RecordUsageObservation } from "./prompt-usage.js";

/** Extended stream options: Pi's SimpleStreamOptions plus host plumbing. */
export type StreamViaAcpOptions = SimpleStreamOptions & {
  cwd?: string;
  /** User-visible disclosure, not model content or a transcript message. */
  notify?: (message: string) => void;
  /** Record every result disclosure in Pi’s journal, including suppressed repeats. */
  recordResultNotice?: (notice: ResultLossNotice) => void;
  /** Record a paged Pi result, or a page agy read, in Pi's journal. */
  recordResultPage?: (event: ResultPageEvent) => void;
  recordUsageObservation?: RecordUsageObservation;
  /** Record which agy conversation serves this Pi session (ids only). */
  recordConversation?: (conversationId: string, agentVersion: string) => void;
  search?: NativeSearchSurface;
  /**
   * Build the Pi tool surface from the effective (post-hook) request. The
   * provider calls this after `onPayload` so a replacement tool set is what agy
   * is actually offered.
   */
  prepareMcp?: (
    context: { messages: any[]; systemPrompt?: string; tools?: any[] },
  ) => Promise<{ tools: readonly ToolDefinition[]; handoffSocket: string }>;
};

/** Messages after the last assistant turn: what this call adds. */
function deltaMessages(messages: any[]): any[] {
  let lastAssistantIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === "assistant") {
      lastAssistantIdx = i;
      break;
    }
  }
  return messages.slice(lastAssistantIdx + 1);
}

/**
 * A parked agy session is stale when Pi's history moved on without it: an
 * assistant turn from another provider after — or with no — tether turn means
 * the vendor never saw that exchange. Reimport instead of continuing.
 */
function cliSessionIsStale(messages: any[]): boolean {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role !== "assistant") continue;
    return !(m?.provider === PROVIDER_ID || m?.api === PROVIDER_ID);
  }
  return false;
}

/** Pi can append this local failure after aborting a tool, without a vendor call. */
function isUnsentPiFailure(message: any): boolean {
  return (
    message?.role === "assistant" &&
    (message.provider === PROVIDER_ID || message.api === PROVIDER_ID) &&
    (message.stopReason === "error" || message.stopReason === "aborted") &&
    Array.isArray(message.content) &&
    message.content.length === 0 &&
    !!message.usage &&
    message.usage.totalTokens === 0 &&
    ["input", "output", "cacheRead", "cacheWrite"].every(
      (k) => message.usage[k] === 0 || message.usage[k] === null,
    )
  );
}

/**
 * Whether Pi may have run a tool for the request now being answered: a tool
 * call or result after your last message; or your own message (steering)
 * right after results answering the last reply's tool calls, unless Pi's run
 * settled after those results (then your message starts new work).
 */
function currentTurnMayHaveRunTool(messages: readonly any[]): boolean {
  let end = messages.length;
  while (end > 0 && messages[end - 1]?.role === "user") end--;
  if (end < messages.length) {
    if (messages[end - 1]?.role !== "toolResult") return false;
    let reply = end - 1;
    while (reply >= 0 && messages[reply]?.role === "toolResult") reply--;
    const calls = new Set((Array.isArray(messages[reply]?.content) ? messages[reply].content : [])
      .filter((block: any) => block?.type === "toolCall").map((block: any) => String(block.id)));
    return messages[reply]?.role === "assistant" &&
      messages.slice(reply + 1, end).some(m => calls.has(String(m?.toolCallId)));
  }
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role === "user") return false;
    if (m?.role === "toolResult" || (m?.role === "assistant" && Array.isArray(m.content) &&
      m.content.some((block: any) => block?.type === "toolCall"))) return true;
  }
  return false;
}

/** pi toolResult content → MCP tool result agy's blocked call receives. */
export function toHandoffResult(msg: any, modelId: string): HandoffResult {
  const content: HandoffResult["content"] = [];
  const raw = msg?.content;
  if (typeof raw === "string") {
    content.push({ type: "text", text: raw });
  } else if (Array.isArray(raw)) {
    assertImageSupport(modelId, raw);
    for (const block of raw) {
      if (!block || typeof block !== "object") continue;
      if (block.type === "text" && typeof block.text === "string") {
        content.push({ type: "text", text: block.text });
      } else if (
        block.type === "image" &&
        typeof block.data === "string" &&
        typeof block.mimeType === "string"
      ) {
        content.push({ type: "image", data: block.data, mimeType: block.mimeType });
      } else {
        try {
          content.push({ type: "text", text: JSON.stringify(block) });
        } catch {
          /* unserializable block — skip */
        }
      }
    }
  } else if (raw != null) {
    try {
      content.push({ type: "text", text: JSON.stringify(raw) });
    } catch {
      /* skip */
    }
  }
  if (content.length === 0) content.push({ type: "text", text: "" });
  return msg?.isError ? { content, isError: true } : { content };
}

/** What a parked connection was asked for; a mismatch retires it. */
const SIGNATURE_FIELDS = ["model", "systemPrompt", "cwd", "handoffSocket", "tools", "nativeTool"] as const;

function retireReasons(r: {
  stale: boolean;
  historyMatches: boolean;
  previous: string;
  next: string;
  turnActive: boolean;
}): string[] {
  const reasons: string[] = [];
  if (r.stale) reasons.push("staleHistory");
  if (!r.historyMatches) reasons.push("historyMismatch");
  if (r.previous !== r.next) {
    const a = JSON.parse(r.previous) as unknown[];
    const b = JSON.parse(r.next) as unknown[];
    SIGNATURE_FIELDS.forEach((name, i) => {
      if (JSON.stringify(a[i]) !== JSON.stringify(b[i])) reasons.push(name);
    });
  }
  if (reasons.length === 0)
    reasons.push(r.turnActive ? "handoffDeltaNotContinuable" : "deltaShape");
  return reasons;
}

const debug = (...args: unknown[]) => {
  if (process.env.PI_AGY_TETHER_DEBUG === "1") console.error("[agy-debug]", ...args);
};

function emptyMessage(model: Model<any>): any {
  return {
    role: "assistant",
    content: [],
    api: PROVIDER_ID,
    provider: model.provider,
    model: model.id,
    usage: unavailableUsage(),
    stopReason: "stop",
  };
}

/** Stream a response from `agy acp` as an AssistantMessageEventStream. */
export function streamViaAcp(
  model: Model<any>,
  context: { messages: any[]; systemPrompt?: string; tools?: any[] },
  options?: StreamViaAcpOptions,
): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream();
  const lifecycleRevision = getCliLifecycleRevision();
  const invalidated = () => lifecycleRevision !== getCliLifecycleRevision();
  const strict = strictTransport();
  // Disclosure is best-effort: a failing host callback must never stop an episode from ending.
  const notice = (message: string, once?: string) => {
    try {
      transportNotice(options?.sessionId, options?.notify, message, once);
    } catch (error) {
      logTransportFact(`A Pi notice could not be shown (${errorCode(error)}).`, { repeat: true });
    }
  };
  /**
   * Pi retries a transient-looking error by its errorMessage text. After a
   * tool may have run, such a message goes to a pi-agy-tether notice and is
   * kept out of that field. (A context overflow is not this rule: Pi may
   * compact and continue, re-sending its history, never re-running a tool.)
   */
  const notRetried = (message: string): string => {
    const failure = { stopReason: "error", errorMessage: message } as AssistantMessage;
    // Pi recognises an overflow before retrying, and compacts instead: keep it,
    // also when the tether's own normalization makes it one Pi recognises.
    // Pi's classifier decides, on the text Pi will see (a rate limit that
    // merely looks like an overflow stays out of this field).
    const seen = isOverflowError(message) ? { ...failure, errorMessage: `${OVERFLOW_PREFIX}: ${message}` } : failure;
    if (!toolRan() || isContextOverflow(seen, model.contextWindow ?? 0) ||
      !isRetryableAssistantError(seen)) return message;
    disclose(`agy: ${message}`);
    return "agy's turn failed while Pi ran its tools; agy's message is kept out of this field, in a pi-agy-tether notice, so Pi does not retry. Pi kept the tool results.";
  };
  /** A session fact Pi's journal keeps as well as shows: why agy restarted, or what agy said when it failed. */
  const disclose = (message: string, tool?: string, toolCallIds?: string[]) => {
    notice(message);
    try {
      options?.recordResultNotice?.({ surface: "screen", message, ...(tool ? { tool } : {}), ...(toolCallIds?.length ? { toolCallIds } : {}) });
    } catch (error) {
      logTransportFact(`A Pi journal notice could not be recorded (${errorCode(error)}).`, { repeat: true });
    }
  };

  // Preserve evidence of a dispatched tool even if a payload hook removes it;
  // decided before any hook or setup can fail.
  // Pi's own events decide whether a tool ran in this run; only a caller
  // without them (no registered extension) falls back to reading history.
  let mayHaveRunTool = currentTurnMayHaveRunTool(context.messages);
  const toolRan = () => (options?.sessionId ? toolStartedThisRun(options.sessionId) : undefined) ?? mayHaveRunTool;
  // Every error leaving for Pi passes here or endWithError: one retry boundary.
  function failPiRequest(error: string, reason: "error" | "aborted" = "error", failure?: VendorPromptFailure) {
    const output = emptyMessage(model);
    if (failure) failure.annotate(output);
    endStreamWithError(stream, output, reason === "error" ? notRetried(error) : error, reason);
  }

  debug("call", { aborted: options?.signal?.aborted, sessionId: options?.sessionId });
  if (options?.signal?.aborted) {
    failPiRequest("Request aborted", "aborted");
    return stream;
  }

  // The parked process this request took, if any: until an episode attaches
  // it, it is re-parked or retired, this request owns it, and a failure
  // settles exactly this instance (never whatever the session parks next).
  let taken: CliProcess | undefined;
  let tookParked = false;

  async function runOnce(): Promise<void> {
    const nativeSearch = nativeSearchEnabled();
    if (strict && nativeSearch) throw new Error(
      "PI_AGY_TETHER_STRICT refuses agy native search. Unset PI_AGY_TETHER_NATIVE_SEARCH; no prompt was sent.");
    // Model defaults live on the model. An explicit zero is still a control.
    const controls = ["temperature", "maxTokens", "toolChoice"] as const;
    const explicit = controls.filter(key => options?.[key] !== undefined);
    if (!strict) logTransportFact(GENERATION_CONTROLS_FACT);
    if (explicit.length) {
      const names = explicit.join(", ");
      if (strict) throw new Error(
        `agy cannot honor explicit generation controls: ${names}. No prompt was sent for this request. Remove the controls or use a provider that honors them.`);
      // Only fields supplied in this request change the user's result.
      notice(`agy ignored explicit generation controls: ${names}.`, "generation-controls");
    }
    let prepared = normalizePiContext(context);

    // A payload hook is a mutating boundary: apply its replacement before the
    // prompt, signature and tool schema are built.
    if (options?.onPayload) {
      const replacement = await options.onPayload(
        {
          system: prepared.systemPrompt,
          messages: prepared.messages,
          tools: prepared.tools,
        },
        model,
      );
      if (replacement !== undefined) {
        const payload = replacement as any;
        if (!payload || typeof payload !== "object" || !Array.isArray(payload.messages))
          throw new Error("before_provider_request returned an invalid payload");
        prepared = normalizePiContext({
          systemPrompt: payload.systemPrompt ?? payload.system,
          messages: payload.messages,
          tools: payload.tools,
        });
      }
    }

    const systemPrompt = prepared.systemPrompt ?? "";
    const { changes, preface } = splitRefusedPrompt(systemPrompt);
    if (changes.length) {
      const detail = changes.join(" and ");
      if (strict) throw new Error(
        `agy cannot preserve the Pi system role without the gateway workaround: ${detail}. No prompt was sent. Use a provider that can preserve the system instruction.`);
      logTransportFact(preface.length
        ? `agy moved Pi system lines to the first user prompt: ${detail}.`
        : `agy changed the Pi system prompt: ${detail}.`);
    }

    const cwd = options?.cwd ?? process.cwd();
    const piSessionId = options?.sessionId;
    debug("prepared", { messages: prepared.messages.length, level: options?.reasoning });
    const mcp = options?.prepareMcp
      ? await options.prepareMcp(prepared)
      : { tools: [] as readonly ToolDefinition[], handoffSocket: "" };
    const tools = mcp.tools;
    const handoffSocket = mcp.handoffSocket;
    const reserved = reservedToolNames(tools);
    if (reserved) {
      // A session parked mid-call cannot continue under this catalog: settle it, never leave its calls waiting.
      const parked = piSessionId ? takeParkedCliProcess(piSessionId) : undefined;
      if (parked) await parked.retire(["reserved_tool_name"]);
      failPiRequest(reserved);
      return;
    }
    if (tools.length > 0 && !handoffSocket) {
      failPiRequest("agy tether has no handoff broker socket; Pi tools cannot be proxied");
      return;
    }
    const messages = prepared.messages as any[];
    // Every later step replays this history (prefix match, handoff, Pi's
    // checkpoint): a malformed message fails here, before any parked prompt is
    // taken or any result, terminal or tool call is handed on.
    historyHash(messages);
    mayHaveRunTool ||= currentTurnMayHaveRunTool(messages);
    const stale = cliSessionIsStale(messages);
    let delta = deltaMessages(messages);
    const signature = requestSignature([
      model.id,
      systemPrompt,
      cwd,
      handoffSocket ?? null,
      JSON.stringify(tools),
      ...(nativeSearch ? ["search_web"] : []),
    ]);

    // ---- 1. Reuse the session's parked connection when this call continues it
    let mode: "spawn" | "turn" | "handoff" = "spawn";
    let cli = piSessionId ? takeParkedCliProcess(piSessionId) : undefined;
    tookParked = piSessionId !== undefined;
    // Calls agy's turn ended without, or stopped while pending: a connection
    // with a Pi session keeps them itself when retired (once, at retirement);
    // without one, this request carries them to its own restart notice.
    const unkept: OutstandingCall[] = [];
    const keep = (retired: CliProcess) => {
      if (!piSessionId) unkept.push(...retired.outstandingCalls);
    };
    taken = cli;
    // Results the model never read, which only this restart's history can carry.
    let carried: string | undefined;
    // A fresh session must replay Pi's history; whichever check refuses it
    // (the early per-entry check or the full planner), say what does not fit
    // and how to go on.
    const restartRefusal = (error: unknown): unknown => error instanceof TurnLimitError
      ? new TurnLimitError(`${error.message} ${carried
        ? `agy's turn ended before the model read the result of ${carried}, so agy's session must restart from Pi's history, and that history does not fit. Pi kept the result. To continue, run /compact, or use /tree to continue from before that result.`
        : "agy's session must restart from Pi's history, and that history does not fit. Pi kept it. To continue, run /compact, or use /tree to continue from an earlier point."}`)
      : error;
    const guardRestart = !!cli?.memoryRetirement;
    if (cli?.memoryRetirement) {
      await cli.retire(["memory_guard"]);
      keep(cli);
      cli = undefined;
    }
    if (cli) {
      if (!cli.alive && delta.some(m => m?.role === "toolResult")) {
        // The parked child already reported its own signal event on screen.
        const detail = cli.failure !== undefined
          ? `agy's turn failed while Pi ran its tools (${cli.failure}), then agy exited`
          : "agy exited before answering";
        await cli.retire(["exit_during_handoff"]);
        keep(cli);
        // Pi ran tools for this turn, whatever the newest message is.
        mayHaveRunTool = true;
        throw new Error(`${detail}. Pi retained the tool results; no tools were retried.`);
      }
      const checkpoint = cli.piHistory;
      const historyMatches = !!checkpoint && matchesPrefix(messages, checkpoint, historyHash);
      if (cli.alive && !stale && historyMatches && cli.signature === signature) {
        if (checkpoint) delta = messages.slice(checkpoint.length).filter((m) => !isUnsentPiFailure(m));
        const toolResults = delta.filter((m) => m?.role === "toolResult");
        const users = delta.filter((m) => m?.role === "user");
        const resultIds = toolResults.map((m) => String(m.toolCallId ?? ""));
        if (cli.failure !== undefined) {
          // A prompt that failed while Pi ran its tools: only the results of
          // those very calls continue into that failure; anything else starts
          // afresh, with the failure disclosed rather than attached to it.
          if (delta.every((m) => m?.role === "toolResult") && new Set(resultIds).size === resultIds.length &&
              resultIds.length === cli.failedCalls.size && resultIds.every(id => cli!.failedCalls.has(id)))
            mode = "handoff";
        }
        // A call agy was told is still running can outlast agy's turn.
        else if (cli.turnInFlight || cli.hasWaitingCalls) {
          if (delta.every((m) => m?.role === "toolResult") && cli.canContinueHandoff(resultIds))
            mode = "handoff";
        } else if (cli.unreadResults.size) {
          // The model ended its turn without reading these results; Pi holds
          // them, and only Pi's history can give them to it now.
        } else if (delta.every((m) => m?.role === "user") && users.length > 0) {
          mode = "turn";
        }
      }
      if (mode === "spawn") {
        // Whatever ends this session, say what the restart leaves behind.
        if (cli.failure !== undefined)
          disclose(`agy's previous turn failed while Pi ran its tools (${cli.failure}); a fresh agy session would start from the history Pi sends with this message.`);
        const retiring = cli;
        await cli.retire([
          ...(cli.failure !== undefined ? ["prompt_failed"] : []),
          ...(cli.unreadResults.size ? ["unread_result"] : []),
          ...(cli.owedResults.size ? ["owed_result"] : []),
          ...retireReasons({
            stale,
            historyMatches,
            previous: cli.signature,
            next: signature,
            turnActive: cli.turnInFlight,
          }),
        ]);
        keep(retiring);
        cli = undefined;
      }
    }

    mayHaveRunTool ||= mode === "handoff";
    if (mode !== "handoff") {
      const constraint = prepared.tools?.length ? TOOL_CATALOG_FACT : EMPTY_CATALOG_FACT;
      if (strict) {
        if (cli && piSessionId) parkCliProcess(piSessionId, cli, "unverified_tool_catalog");
        throw new Error(`${constraint} No prompt was sent. Use a provider with an exact tool catalog.`);
      }
      logTransportFact(constraint);
    }

    // Without the blocked call, replay would be history text, not a tool response.
    const unboundResults = mode !== "handoff" && delta.some(m => m?.role === "toolResult");
    if (unboundResults) {
      if (strict) throw new Error("agy cannot verify intact tool-result delivery without the matching blocked call. Pi retained the results; no tools were retried.");
      if (!guardRestart)
        notice("agy lost the matching blocked call; returning Pi tool results as part of the history sent to a fresh session, not native tool responses. Pi retained the results.");
    }

    // Reject known text-only input before a recipe proof or warm config readback.
    if (mode !== "handoff") {
      try {
        for (const message of mode === "spawn" ? messages : delta)
          if (Array.isArray(message?.content)) assertImageSupport(model.id, message.content);
      } catch (error) {
        if (cli && piSessionId) parkCliProcess(piSessionId, cli, "image_input_refused");
        throw error;
      }
    }

    // agy's turn ended without these calls' results; what the new session
    // will carry is whatever this message's history holds for each call.
    const outstanding = mode === "spawn" ? [...(piSessionId ? outstandingFor(piSessionId) : []), ...unkept] : [];
    if (outstanding.length) {
      const names = (tools: string[]) => [...new Set(tools)].join(", ");
      const present = new Set(messages.filter(m => m?.role === "toolResult").map(m => String(m.toolCallId ?? "")));
      const inHistory = outstanding.filter(([id]) => present.has(id));
      const absent = outstanding.filter(([id]) => !present.has(id));
      // Each call by tool and Pi's call id: two calls of one tool must stay distinguishable.
      const calls = (list: OutstandingCall[]) => list.map(([id, tool]) => `${tool} (call ${id})`).join(", ");
      const ids = (list: OutstandingCall[]) => list.map(([id]) => id);
      const tools = (list: OutstandingCall[]) => names(list.map(([, tool]) => tool));
      // `ended`: agy's turn finished without reading these; `stopped`: the turn
      // was cancelled, retired or exited while they were pending.
      for (const how of ["ended", "stopped"] as const) {
        const held = inHistory.filter(call => call[2] === how);
        const missing = absent.filter(call => call[2] === how);
        const turn = how === "ended" ? "agy's turn ended" : "agy's turn was stopped";
        if (held.length) {
          carried = [carried, calls(held)].filter(Boolean).join(", ");
          disclose(`${turn} before the model read the result of ${calls(held)}; the history Pi sends with this message includes that result, and a new agy session would start from it. Pi kept each result; no tool was run again.`, tools(held), ids(held));
        }
        if (missing.length)
          disclose(`${turn} without the result of ${calls(missing)}, and the history Pi sends with this message has none for that call; a new agy session would start from that history as it is.`, tools(missing), ids(missing));
      }
      if (piSessionId) outstandingDisclosed(piSessionId);
    }

    // ---- 2. Or open a fresh ACP session that imports Pi's full history
    if (!cli) {
      if (invalidated() || options?.signal?.aborted) {
        failPiRequest("Request aborted or invalidated by agy lifecycle", "aborted");
        return;
      }
      debug("opening");
      if (nativeSearch) options?.search?.announce();
      cli = await CliProcess.open({
        modelId: model.id,
        thinkingLevel: options?.reasoning,
        oneShot: tools.length === 0 && options?.cacheRetention === "none",
        systemPrompt,
        tools,
        signature,
        handoffSocket: handoffSocket!,
        signal: options?.signal,
        onProcessEvent: (message) => notice(message),
        onConversation: options?.recordConversation,
        recordUsageObservation: options?.recordUsageObservation,
        onResultPage: options?.recordResultPage,
        piSessionId,
        replayMessages: messages,
        ...(nativeSearch ? { nativeTool: "search_web", allowNativeArgs: allowSearchArgs, onNativeSearch: options?.search?.record } : {}),
      }).catch((error: unknown) => { throw restartRefusal(error); });
      if (invalidated() || options?.signal?.aborted) {
        await cli.retire(["abort"]);
        failPiRequest("Request aborted or invalidated by agy lifecycle", "aborted");
        return;
      }
      debug("opened", { sessionId: cli.sessionId, models: cli.offeredModels.length });
    }

    const live = cli;
    let plan: TurnPlan | undefined;
    if (mode !== "handoff") {
      if (mode === "turn" && !options?.signal?.aborted) {
        // This request owns its abort while agy reads back model and effort.
        const signal = options?.signal;
        let onAbort: (() => void) | undefined;
        const abortedWait = new Promise<"aborted">(resolve => {
          onAbort = () => resolve("aborted");
          signal?.addEventListener("abort", onAbort, { once: true });
        });
        const readback = live.ensureConfigured(options?.reasoning);
        readback.catch(() => {});
        try {
          await Promise.race([readback, abortedWait]);
        } catch (error) {
          if (!signal?.aborted) {
            await live.retire(["config_readback"]);
            throw error;
          }
        } finally {
          if (onAbort) signal?.removeEventListener("abort", onAbort);
        }
      }
      if (invalidated() || options?.signal?.aborted) {
        await live.retire(["abort"]);
        failPiRequest("Request aborted or invalidated by agy lifecycle", "aborted");
        return;
      }
      try {
        plan = live.planTurns(mode === "spawn" ? messages : delta, prepared.tools?.length ?? 0);
      } catch (error) {
        if (error instanceof TurnLimitError && mode === "turn" && piSessionId)
          parkCliProcess(piSessionId, live, "turn_limit_exceeded");
        else await live.retire(["turn_limit_exceeded"]);
        throw mode === "spawn" ? restartRefusal(error) : error;
      }
      try {
        for (const staged of plan.stagedTurns) {
          await live.sendStagedPrompt(staged, options?.signal, options?.recordUsageObservation);
          if (invalidated()) throw new Error("Staged context was invalidated by agy lifecycle");
        }
      } catch (error) {
        await live.retire([error instanceof VendorPromptFailure ? error.retirement : "staged_turn_failed"]);
        throw error;
      }
    }
    const bridge = createEventBridge(stream, model, { version: live.agentVersion });
    let streamEnded = false;
    let finished = false;
    let aborted = false;
    let resolveFinished!: () => void;
    let abortHandler: (() => void) | undefined;
    const finishedPromise = new Promise<void>((r) => (resolveFinished = r));

    function finishEpisode() {
      if (finished) return;
      finished = true;
      if (abortHandler) options?.signal?.removeEventListener("abort", abortHandler);
      live.detach();
      resolveFinished();
    }

    function endWithError(
      message: string,
      reason: "error" | "aborted",
      retirement: string[],
      includeMarker = true,
    ) {
      if (finished) return;
      if (reason === "error") message = notRetried(message);
      bridge.finalizeBlocks();
      discloseDenials();
      const output = bridge.getOutput();
      if (!streamEnded) {
        if (!Object.hasOwn(output.usage, "transport")) bridge.applyUsage(acpUsage(undefined));
        streamEnded = true;
        endStreamWithError(
          stream,
          {
            ...output,
            content: !includeMarker || output.content.length
              ? output.content
              : [{ type: "text" as const, text: `Error: ${message}` }],
          },
          message,
          reason,
        );
      }
      finishEpisode();
      void live.retire(retirement);
    }

    /**
     * Put every tool call the tether refused in this episode on the Pi message
     * itself (names only), whatever way the episode ends. The transport log is
     * best effort and is not the disclosure.
     */
    function discloseDenials(): string[] {
      const denied = [...new Set(live.takeDeniedCalls())];
      if (denied.length) {
        (bridge.getOutput().diagnostics ??= []).push({
          type: "tool-denied", timestamp: Date.now(), details: { calls: denied },
        });
        logTransportFact(`agy asked to run ${denied.join(", ")}, which Pi had not authorized for this session; this call was denied.`, { repeat: true });
      }
      return denied;
    }

    function endWithDone(reason: any, retirement?: string[]) {
      if (finished) return;
      discloseDenials();
      streamEnded = true;
      const output = bridge.getOutput();
      stream.push({ type: "done", reason, message: { ...output, stopReason: reason } });
      stream.end();
      finishEpisode();
      if (retirement) void live.retire(retirement);
      // Parked mid-prompt for a Pi tool call: aborting that Pi run cancels this prompt.
      else if (piSessionId) parkCliProcess(piSessionId, live, "idle", reason === "toolUse" ? options?.signal : undefined);
      else void live.retire(["noPiSession"]);
    }

    const sink: EpisodeSink = {
      onUpdate(update) {
        if (finished) return;
        bridge.handleUpdate(update);
      },
      onPromptResult(result) {
        if (finished) return;
        debug("prompt result", result);
        // ACP reports cumulative spend. Only terminal-episode counts can
        // distinguish a generated quote from a quota stop after a handoff.
        const counts = live.terminalUsage(result.usage, bridge.contextTokens());
        const failure = bridge.vendorFailure(result.stopReason, counts);
        const output = bridge.getOutput();
        if (!aborted && failure) {
          bridge.applyUsage(counts);
          failure.annotate(output);
          endWithError(failure.message, "error", [failure.retirement], false);
          return;
        }
        bridge.applyResult(result, counts);
        bridge.finalizeBlocks();
        const denied = discloseDenials();
        const acted = output.content.some(block =>
          (block.type === "text" && block.text.trim().length > 0) || block.type === "toolCall");
        if (!aborted && denied.length && !acted) {
          endWithError(
            `agy asked to run ${denied.join(", ")}, which Pi had not authorized for this session; this call was denied and the turn produced no reply. The reported usage is kept.`,
            "error", ["permission_denied"], false,
          );
          return;
        }
        if (output.stopReason === "toolUse") output.stopReason = "stop";
        const reason = aborted ? "aborted" : output.stopReason;
        live.piHistory = {
          length: messages.length + 1,
          hash: historyHash([...messages, output]),
        };
        endWithDone(reason, bridge.sawNotFound() ? ["agy_not_found"] : undefined);
      },
      onHandoffCall(invocation) {
        if (finished) return;
        if (aborted) {
          invocation.respond({
            content: [{ type: "text", text: "Pi aborted this turn; tool not executed" }],
            isError: true,
          });
          return;
        }
        discloseDenials();
        bridge.applyUsage(live.handoffUsage(bridge.contextTokens(), invocation.piCallId));
        bridge.pushToolCall({
          id: invocation.piCallId,
          name: invocation.name,
          arguments: invocation.arguments,
        });
        live.piHistory = {
          length: messages.length + 1,
          hash: historyHash([...messages, bridge.getOutput()]),
        };
        endWithDone("toolUse");
      },
      onClose(code, signal) {
        debug("close", code, signal, live.stderr());
        if (finished) return;
        const stderr = live.stderr();
        const message = signal
          ? live.describeKill(signal)
          : stderr
            ? `agy acp exited with code ${code}: ${stderr}`
            : `agy acp exited unexpectedly with code ${code}`;
        endWithError(message, "error", ["exit"]);
      },
      onFatal(message) {
        if (finished) return;
        if (live.memoryRetirement && piSessionId) parkCliProcess(piSessionId, live, "memory_guard");
        endWithError(message, aborted ? "aborted" : "error", ["episode_error"]);
      },
    };

    // ---- 3. Continue a parked connection: answer the blocked tool calls
    if (mode === "handoff" && live.failure === undefined) {
      // Validate the whole batch before answering any blocked tool call.
      let results: { id: string; tool: string; result: HandoffResult }[];
      try {
        results = delta
          .filter(m => m?.role === "toolResult")
          .map(m => ({ id: String(m.toolCallId ?? ""), tool: String(m.toolName ?? "tool"), result: toHandoffResult(m, model.id) }));
        if (strict) {
          live.cancel();
          const retained = results.map(({ tool }) => `Pi executed ${tool} and retained its result.`).join(" ");
          throw new Error(`agy ${live.agentVersion} cannot verify intact tool-result delivery. ${retained} No tool was retried. Use a provider with lossless tool results.`);
        }
      } catch (error) {
        await live.retire(["handoff_result_refused"]);
        throw error;
      }
      logTransportFact(RESULT_FRAMING_FACT);
      // Make any image the model cannot be shown explicit, page what agy would
      // receive, diagnose text delivery, and check that the first response
      // fits; otherwise say plainly that the result was not delivered, rather
      // than letting agy offload the warning itself.
      const prepared = results.map(({ id, tool, result }) => {
        // agy's turn already ended without this result: nothing goes to agy for it (Pi keeps it).
        if (live.isLate(id)) return { id, tool, result, facts: [] as ResultLossNotice[] };
        const guarded = guardResultImages(live.agentVersion, tool, result);
        let outgoing = guarded.result;
        // The delivery notice is the first block and must stay whole on page 1.
        const notice0 = guarded.notices.length ? Buffer.byteLength((outgoing.content[0] as { text: string }).text, "utf8") : 0;
        const paged = live.pageResult(tool, id, outgoing, notice0);
        // Text diagnostics: on the page agy receives, else on Pi's own result.
        let losses = [...resultLossNotices(live.agentVersion, tool, paged ? paged.first : result)];
        const refusal: ResultLossNotice[] = [];
        if (paged) {
          outgoing = paged.first;
        } else if ((guarded.notices.length || outgoing.content.some(block => block.type === "image")) &&
          outgoingTextBytes(outgoing) > PAGE_BYTES) {
          // A result holding an image cannot be paged, so too much text beside
          // it, or beside an image notice, is stated as not delivered.
          outgoing = undeliveredResult(result);
          // Nothing of Pi's result was sent, so no text clip or offload happened;
          // keep only the logged causes (error result, unmeasured version).
          losses = losses.filter(loss => loss.surface === "log");
          refusal.push({
            surface: "screen", tool,
            message: `agy's answer with ${tool}'s result is a refusal: ${guarded.notices.length ? "with its image notice it" : "it holds an image, so it could not be paged, and it"} is too large for one tool result${guarded.notices.length ? " and could not be paged" : ""}, so the refusal says the model has not seen it. Pi kept the full result.`,
          });
        }
        return { id, tool, result: outgoing, paged: paged?.event, facts: [...losses, ...guarded.notices, ...refusal] };
      });
      const deliveries = prepared.map(({ id, result }) => live.deliverHandoffResult(id, result));
      if (!deliveries.every(Boolean)) {
        failPiRequest("agy tether could not match a Pi tool result to its blocked call");
        await live.retire(["handoff_unconfirmed"]);
        return;
      }
      // Facts describe the answer prepared for agy, and only answers that went
      // to agy now or wait for the model's read in this turn; a result agy's
      // turn ended without goes nowhere (Pi keeps it).
      prepared.forEach(({ tool, paged, facts }, index) => {
        if (paged) {
          logTransportFact(`agy's answer with ${tool}'s ${paged.bytes}-byte result is ${paged.pages} pages; Pi kept the full result.`, { repeat: true });
          options?.recordResultPage?.(paged);
        }
        for (const loss of facts) {
          options?.recordResultNotice?.(loss);
          if (loss.surface === "screen") notice(loss.message);
          else logTransportFact(loss.message);
        }
      });
    }

    // Listen for an abort before replaying anything buffered: a replayed
    // handoff or prompt end can finish the episode synchronously.
    if (options?.signal) {
      abortHandler = () => {
        if (finished) return;
        aborted = true;
        live.cancel();
        endWithError("Request aborted", "aborted", ["abort"]);
      };
      options.signal.addEventListener("abort", abortHandler, { once: true });
      if (options.signal.aborted) { abortHandler(); return; }
    }

    live.attach(sink);

    if (plan && !finished) {
      try {
        options?.signal?.throwIfAborted();
        live.sendPrompt(plan.finalTurn, options?.recordUsageObservation);
      } catch (error) {
        finishEpisode();
        await live.retire([plan.stagedTurns.length ? "staged_turn_failed" : "prompt_not_sent"]);
        throw error;
      }
    }

    await finishedPromise;
  }

  (async () => {
    try {
      await runOnce();
    } catch (error: unknown) {
      // A request that failed leaves no prompt waiting on it: the instance it
      // took is settled unless an episode, the park or a retirement owns it;
      // before taking, the prompt it would have continued is settled.
      if (taken) {
        if (!taken.retired && !taken.attached && !isParked(taken)) {
          taken.cancel();
          void taken.retire(["request_failed"]);
        }
      } else if (!tookParked && options?.sessionId) settleEndedRun(options.sessionId);
      if (options?.signal?.aborted) failPiRequest("Request aborted", "aborted");
      else if (error instanceof VendorPromptFailure)
        failPiRequest(error.message, "error", error);
      // One boundary for every error that reaches Pi: after a tool may have run, nothing retryable stays in errorMessage.
      else failPiRequest(error instanceof Error ? error.message : "Unexpected error in streamViaAcp");
    }
  })();

  return stream;
}
