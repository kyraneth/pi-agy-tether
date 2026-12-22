/**
 * ACP `session/update` → Pi's AssistantMessageEventStream.
 *
 * The bridge is the only writer of Pi's assistant message. It materializes
 * text and thinking blocks from agy's chunk updates, and materializes a Pi
 * `toolCall` only when the handoff broker surfaced one of Pi's own tools —
 * ACP `tool_call` updates for vendor tools never become Pi tool calls.
 */

import {
  calculateCost,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type Model,
  type TextContent,
  type ThinkingContent,
  type ToolCall,
} from "@earendil-works/pi-ai";
import { applyTetherUsage, type TetherUsageInput } from "pi-tether-core/usage";
import { hasGeneratedOutput, trackVendorNotices, type AgyVendorNotice, type VendorPromptFailure } from "./vendor-notices.js";

export const PROVIDER_ID = "pi-agy-tether";

/** ACP prompt terminal: `{stopReason, usage}`. */
export interface AcpPromptResult {
  stopReason?: string;
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    cachedReadTokens?: number;
    cachedWriteTokens?: number;
    thoughtTokens?: number;
    totalTokens?: number;
  };
}

export interface EventBridge {
  handleUpdate(update: any): void;
  /** Materialize a Pi tool call backed by a blocked MCP invocation. */
  pushToolCall(call: {
    id: string;
    name: string;
    arguments: Record<string, unknown>;
  }): void;
  /** ACP occupancy, never spend. */
  contextTokens(): number | undefined;
  applyUsage(counts: ReturnType<typeof acpUsage>): void;
  /** Apply the prompt terminal, net of earlier Pi handoff usage. */
  applyResult(result: AcpPromptResult, counts?: ReturnType<typeof acpUsage>): void;
  /** Append a provider diagnostic as a text block (used for exit detail). */
  appendMarker(text: string): void;
  /** Classify terminal notices or release any buffered model text. */
  vendorFailure(stopReason: string | undefined, counts: ReturnType<typeof acpUsage>): VendorPromptFailure | undefined;
  sawNotFound(): boolean;
  /** Close any open text/thinking block before `toolcall_end` or `done`. */
  finalizeBlocks(): void;
  getOutput(): AssistantMessage;
  started(): boolean;
}

function finite(n: unknown): n is number {
  return typeof n === "number" && Number.isFinite(n) && n >= 0;
}

export interface UsageConfidence {
  basis: "agy-step-db" | "agy-acp-terminal";
  agyVersion: string;
  versionVerified: boolean;
  /** Null when the known version and available cross-checks agree. */
  reason: string | null;
  reconciliation?: {
    contextTokens?: { agyStep: number; acp: number | null };
    prompt?: { agyStep: ReportedCounters; acp: ReportedCounters | null; unreadableOccupancy: number };
    acpTerminal?: Record<string, number | null>;
  };
}

export interface UsageCounters {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
  totalTokens: number;
}
/** Counters as journaled: null when agy did not report that counter. */
export type ReportedCounters = Record<keyof UsageCounters, number | null>;
export interface AgyUsage extends UsageCounters {
  present: boolean;
  confidence?: UsageConfidence;
  /** Counters the ACP payload did not carry: unknown, not zero. Arithmetic uses 0 for them. */
  missing?: (keyof UsageCounters)[];
  /** Uncertainty about how the reported counters relate, for the journal. */
  notes?: string[];
  /**
   * The last counted step made a call and no later step was recorded: these
   * counts include no generated reply, so they cannot show that text after
   * it was the model's own rather than an agy notice.
   */
  endsOnCall?: true;
}

/**
 * ACP native usage → Pi usage. agy can report input with or without cache;
 * only the total shows which (every recorded agy build sends one). Each
 * counter stands on its own: one agy sent (including an explicit 0) is kept,
 * one it omitted is listed in `missing` (arithmetic uses 0 for it). Without a
 * total, input and output are kept exactly as sent, nothing is derived, and
 * `notes` records that their accounting convention is unknown.
 */
export function acpUsage(u: AcpPromptResult["usage"]): AgyUsage {
  const value = (n: number | undefined) => finite(n) ? n! : null;
  const input = value(u?.inputTokens), completion = value(u?.outputTokens), cached = value(u?.cachedReadTokens);
  const writes = value(u?.cachedWriteTokens), reasoning = value(u?.thoughtTokens), total = value(u?.totalTokens);
  // Convert only on positive evidence from the total: either input excludes
  // cache and output already includes thoughts (total = input + cache +
  // output, the measured 1.5.x terminal), or input includes cache and output
  // excludes thoughts (total = input + output + thoughts). Without a total, a
  // missing input or output, or no unique match, keep both as sent.
  const cache = (cached ?? 0) + (writes ?? 0);
  const whole = total !== null && input !== null && completion !== null;
  const uncached = whole && total === input + cache + completion;
  const inclusive = whole && total === input + completion + (reasoning ?? 0);
  // Both fit only when cache equals thoughts; the splits then differ unless both are 0.
  const tie = uncached && inclusive && (cache !== 0 || (reasoning ?? 0) !== 0);
  const convention = tie ? undefined : uncached ? "uncached" : inclusive ? "inclusive" : undefined;
  const counters: Record<keyof UsageCounters, number | null> = {
    input: input === null ? null : convention === "inclusive" ? Math.max(0, input - cache) : input,
    output: completion === null ? null : convention === "inclusive" ? completion + (reasoning ?? 0) : completion,
    cacheRead: cached, cacheWrite: writes, reasoning, totalTokens: total,
  };
  const present = [input, completion, cached, writes, reasoning, total].some(n => n !== null);
  const missing = (Object.keys(counters) as (keyof UsageCounters)[]).filter(key => counters[key] === null);
  return {
    input: counters.input ?? 0, output: counters.output ?? 0, cacheRead: counters.cacheRead ?? 0,
    cacheWrite: counters.cacheWrite ?? 0, reasoning: counters.reasoning ?? 0, totalTokens: counters.totalTokens ?? 0,
    present,
    ...(missing.length ? { missing } : {}),
    ...(present && !convention && (input !== null || completion !== null) ? { notes: [total === null
      ? "agy sent no total, so whether its input includes cache and its output includes thoughts is unknown; input and output are kept as sent"
      : "agy's counters do not show whether its input includes cache and its output includes thoughts; input and output are kept as sent"] } : {}),
  };
}

/** The counters to journal: a counter agy did not send is null (not reported), never 0. */
export function reportedCounters({ present: _, confidence: __, missing, notes: ___, ...counters }: AgyUsage): ReportedCounters {
  const reported: ReportedCounters = { ...counters };
  for (const key of missing ?? []) reported[key] = null;
  return reported;
}

export function mapStopReason(reason: string | undefined): "stop" | "length" | "toolUse" | "aborted" {
  switch (reason) {
    case "max_tokens":
    case "max_output_tokens":
      return "length";
    case "cancelled":
      return "aborted";
    case "end_turn":
    default:
      return "stop";
  }
}

const UNAVAILABLE_COST = {
  input: null, output: null, cacheRead: null, cacheWrite: null, total: null, basis: "unavailable",
} as const;

// Pi 1.5/1.6 require number slots but have no unknown sentinel. Null retains an
// explicit unknown in JSON and does not poison Pi's numeric sums like NaN would.
// Keep the shape (including cost) and leave positive occupancy in totalTokens.
export function unavailableUsage(): AssistantMessage["usage"] {
  return {
    input: null, output: null, cacheRead: null, cacheWrite: null, reasoning: null, totalTokens: 0,
    availability: "unavailable", cost: { ...UNAVAILABLE_COST },
  } as unknown as AssistantMessage["usage"];
}

export function createEventBridge(
  stream: Pick<AssistantMessageEventStream, "push">,
  model: Model<any>,
  vendor?: { version: string; onNotice?: (notice: AgyVendorNotice) => void },
): EventBridge {
  const notices = trackVendorNotices(vendor?.version, appendText, vendor?.onNotice);
  let started = false;
  let textBlock: { index: number; text: string } | undefined;
  let thinkingBlock: { index: number; text: string } | undefined;
  let lastStepUsed: number | undefined;

  const output: AssistantMessage = {
    role: "assistant",
    content: [],
    api: PROVIDER_ID as any,
    provider: model.provider,
    model: model.id,
    usage: unavailableUsage(),
    stopReason: "stop",
    timestamp: Date.now(),
  };

  function start(): void {
    if (started) return;
    started = true;
    stream.push({ type: "start", partial: output });
  }

  function closeBlocks(): void {
    if (thinkingBlock) {
      stream.push({
        type: "thinking_end",
        contentIndex: thinkingBlock.index,
        content: thinkingBlock.text,
        partial: output,
      });
      thinkingBlock = undefined;
    }
    if (textBlock) {
      stream.push({
        type: "text_end",
        contentIndex: textBlock.index,
        content: textBlock.text,
        partial: output,
      });
      textBlock = undefined;
    }
  }

  function appendText(text: string): void {
    if (!text) return;
    start();
    if (thinkingBlock) {
      stream.push({
        type: "thinking_end",
        contentIndex: thinkingBlock.index,
        content: thinkingBlock.text,
        partial: output,
      });
      thinkingBlock = undefined;
    }
    if (!textBlock) {
      const index = output.content.length;
      output.content.push({ type: "text", text: "" } as TextContent);
      textBlock = { index, text: "" };
      stream.push({ type: "text_start", contentIndex: index, partial: output });
    }
    textBlock.text += text;
    (output.content[textBlock.index] as TextContent).text = textBlock.text;
    stream.push({
      type: "text_delta",
      contentIndex: textBlock.index,
      delta: text,
      partial: output,
    });
  }

  function appendThinking(text: string): void {
    if (!text) return;
    start();
    if (textBlock) {
      stream.push({
        type: "text_end",
        contentIndex: textBlock.index,
        content: textBlock.text,
        partial: output,
      });
      textBlock = undefined;
    }
    if (!thinkingBlock) {
      const index = output.content.length;
      output.content.push({ type: "thinking", thinking: "" } as ThinkingContent);
      thinkingBlock = { index, text: "" };
      stream.push({ type: "thinking_start", contentIndex: index, partial: output });
    }
    thinkingBlock.text += text;
    (output.content[thinkingBlock.index] as ThinkingContent).thinking = thinkingBlock.text;
    stream.push({
      type: "thinking_delta",
      contentIndex: thinkingBlock.index,
      delta: text,
      partial: output,
    });
  }

  function handleUpdate(update: any): void {
    if (!update || typeof update !== "object") return;
    switch (update.sessionUpdate) {
      case "agent_message_chunk":
        if (update.content?.type === "text" && typeof update.content.text === "string")
          notices.push(update.content.text);
        return;
      case "agent_thought_chunk":
        if (update.content?.type === "text" && typeof update.content.text === "string" && update.content.text) {
          notices.flush();
          appendThinking(update.content.text);
        }
        return;
      case "usage_update":
        // agy emits each inference step's total token count (`used`) before
        // tool_call and before the prompt terminal. Record it so toolUse turns
        // carry real per-step context tokens and the final assistant message
        // reports the last step's context rather than the multi-step sum.
        // It carries no spend counters on 1.5.16; the live prompt owner
        // separately attributes the spend at each Pi episode boundary.
        if (finite(update.used) && update.used > 0) {
          lastStepUsed = update.used;
          output.usage.totalTokens = update.used;
        }
        return;
      default:
        // user_message_chunk, tool_call, tool_call_update, plan,
        // available_commands_update, config_option_update, session_info_update:
        // transport state, never assistant content.
        return;
    }
  }

  function pushToolCall(call: {
    id: string;
    name: string;
    arguments: Record<string, unknown>;
  }): void {
    notices.flush();
    start();
    closeBlocks();
    const index = output.content.length;
    const toolCall: ToolCall = {
      type: "toolCall",
      id: call.id,
      name: call.name,
      arguments: call.arguments as any,
    };
    output.content.push(toolCall);
    stream.push({ type: "toolcall_start", contentIndex: index, partial: output });
    stream.push({ type: "toolcall_end", contentIndex: index, toolCall, partial: output });
    output.stopReason = "toolUse";
  }

  function applyUsage(counts: AgyUsage): void {
    const { present, confidence } = counts;
    const counters = reportedCounters(counts);
    let cost: TetherUsageInput["cost"];
    // A price needs at least one priced counter agy actually reported; with none
    // the cost stays unavailable rather than an estimate of 0.
    const priceable = (["input", "output", "cacheRead", "cacheWrite"] as const).some(key => !counts.missing?.includes(key));
    if (present && priceable && model.cost && Object.values(model.cost).some(rate => typeof rate === "number" && rate > 0)) {
      // Unreported counters price as 0 here; core flags them as not reported.
      const { present: _, confidence: __, missing: ___, notes: ____, ...numeric } = counts;
      const estimate = calculateCost(model, { ...numeric, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } });
      cost = { ...estimate, basis: "list-price-estimate" };
    }
    applyTetherUsage(output, {
      ...(present ? counters : {}), contextTokens: lastStepUsed,
      basis: confidence?.basis ?? "agy-acp-terminal", versionVerified: confidence?.versionVerified ?? null,
      reason: [confidence?.reason ?? (present ? null : "agy did not report attributable spend"),
        present && counts.missing?.length ? `${counts.missing.join(", ")} not reported by agy` : null,
        ...(present ? counts.notes ?? [] : []),
        cost && counts.missing?.length ? "price is a partial estimate: unreported counters are priced as 0" : null]
        .filter(Boolean).join("; ") || null,
      reconciliation: confidence ? { agyVersion: confidence.agyVersion, ...confidence.reconciliation } : undefined,
      cost,
    });
  }

  function applyResult(result: AcpPromptResult, counts = acpUsage(result.usage)): void {
    start();
    applyUsage(counts);
    const mapped = mapStopReason(result.stopReason);
    // A handoff already claimed this episode: the turn continues in Pi.
    if (output.stopReason !== "toolUse") output.stopReason = mapped;
    output.rawStopReason = result.stopReason;
  }

  function appendMarker(text: string): void {
    appendText(`\n\n[agy tether] ${text}`);
  }

  return {
    handleUpdate,
    contextTokens: () => lastStepUsed,
    pushToolCall,
    applyUsage,
    applyResult,
    appendMarker,
    vendorFailure: (stopReason, counts) => notices.terminalFailure(
      stopReason, !counts.endsOnCall && hasGeneratedOutput(counts.output, counts.reasoning), () => output.content.length > 0,
    ),
    sawNotFound: notices.sawNotFound,
    finalizeBlocks() { notices.flush(); closeBlocks(); },
    getOutput: () => output,
    started: () => started,
  };
}
