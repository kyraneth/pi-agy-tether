/**
 * Lossless delivery of long Pi tool results through agy.
 *
 * agy does not hand a long MCP tool result to the model. Measured on the whole
 * result, not per text block:
 * - 1.5.16 and 1.5.23 added 78 bytes of timestamps and clipped the middle above
 *   10,240 rendered bytes, so 10,162 raw bytes was the largest intact result;
 * - 1.5.24 clipped the middle above 10,240 raw bytes;
 * - 1.5.30 delivers up to 10,240 raw bytes whole and replaces anything longer
 *   with a pointer to a private file, so the model sees none of it, even when
 *   the result is split into several text blocks.
 *
 * So a text result longer than PAGE_BYTES (the smallest intact size on every
 * measured build) reaches agy as numbered pages. Page 1 is delivered with the
 * result, and the model reads later pages through one tether tool that is
 * answered from Pi's retained result, never by running anything again. Pi's
 * journal keeps the one full result.
 */

import { randomBytes } from "node:crypto";
import type { HandoffResult } from "./handoff-broker.js";
import type { ToolDefinition } from "./mcp-config.js";

/** Largest whole result every measured agy build delivers intact (see above). */
export const PAGE_BYTES = 10_162;

export const PAGE_TOOL = "pi_tether_result_page";

/** Pi journal entry for each paged result and each page agy reads; never content. */
export const RESULT_PAGE_ENTRY = "pi-agy-tether:result-page";

/**
 * `toolCallId` is the Pi tool call whose retained result was paged. `waiting`:
 * agy was told the call is still running in Pi (bytes and pages are 0 until
 * the result exists); `repeat`: the model called it again with identical
 * arguments before reading that result, and was pointed to it instead of
 * running it again.
 */
export interface ResultPageEvent {
  event: "paged" | "read" | "waiting" | "repeat";
  toolCallId: string;
  tool: string;
  bytes: number;
  pages: number;
  page?: number;
}

export const PAGE_TOOL_DEFINITION: ToolDefinition = {
  name: PAGE_TOOL,
  description:
    "Continue reading a tool result that arrived in pages. It is part of the original tool call, not a new action: " +
    "it returns the rest of that call's retained result and runs nothing again. Call it with the handle and page " +
    "number named in the page note.",
  inputSchema: {
    type: "object",
    properties: {
      handle: { type: "string", description: "The handle named in the page note" },
      page: { type: "integer", minimum: 1, description: "Page number, starting at 1" },
    },
    required: ["handle", "page"],
    additionalProperties: false,
  },
};

const fmt = new Intl.NumberFormat("en-US").format;

function note(tool: string, handle: string, page: number, pages: number, start: number, end: number, total: number): string {
  const range = `bytes ${fmt(start)}–${fmt(end)} of ${fmt(total)}`;
  return page < pages
    ? `\n\n[${tool} result page ${page} of ${pages} (${range}). This is only part of the ${tool} result you asked for. ` +
      `Reading the rest is part of that same call, not another tool action: call ${PAGE_TOOL} with {"handle":"${handle}","page":${page + 1}} for the next page.]`
    : `\n\n[${tool} result page ${page} of ${pages} (${range}). End of result.]`;
}

/** Bytes of the widest page note a result of `total` bytes can carry (handles are 12 hex digits). */
export function widestNoteBytes(tool: string, total: number): number {
  return Buffer.byteLength(note(tool, "0".repeat(12), total, total + 1, total, total, total), "utf8");
}

/** Split at code-point boundaries, preferring a line end in the window's second half. */
function split(text: string, budget: number): { piece: string; start: number; end: number }[] {
  const bytes = Buffer.from(text, "utf8");
  const pieces: { piece: string; start: number; end: number }[] = [];
  let start = 0;
  while (start < bytes.length) {
    let end = Math.min(start + budget, bytes.length);
    if (end < bytes.length) {
      while (end > start && (bytes[end]! & 0xc0) === 0x80) end--;
      // Search only the window's second half, so long newline-free text stays linear.
      const from = start + Math.floor(budget / 2);
      const newline = bytes.subarray(from, end).lastIndexOf(0x0a);
      if (newline >= 0) end = from + newline + 1;
    }
    pieces.push({ piece: bytes.subarray(start, end).toString("utf8"), start, end });
    start = end;
  }
  return pieces;
}

export interface PagedResult {
  first: HandoffResult;
  event: ResultPageEvent;
}

/**
 * Retained pages for one agy session. A handle is valid only for the session
 * that delivered it and for as long as that session lives.
 */
export class ResultPages {
  private readonly results = new Map<string, { tool: string; toolCallId: string; bytes: number; pages: string[]; isError: boolean }>();
  /** Handles for calls still running in Pi: undefined until Pi's result arrives. */
  private readonly awaited = new Map<string, { tool: string; toolCallId: string; result?: HandoffResult }>();

  /** A handle for a call whose result Pi has not returned yet. */
  reserve(tool: string, toolCallId: string): string {
    const handle = randomBytes(6).toString("hex");
    this.awaited.set(handle, { tool, toolCallId });
    return handle;
  }

  /** Pi's result for a reserved handle: exactly what agy's call would have received. */
  fulfil(handle: string, result: HandoffResult): void {
    const entry = this.awaited.get(handle);
    if (entry) entry.result = result;
  }

  /** Whether a reserved handle still waits for Pi. */
  awaiting(args: Record<string, unknown>): { tool: string; toolCallId: string; handle: string } | undefined {
    const handle = typeof args.handle === "string" ? args.handle : undefined;
    const entry = handle ? this.awaited.get(handle) : undefined;
    return entry && !entry.result ? { tool: entry.tool, toolCallId: entry.toolCallId, handle: handle! } : undefined;
  }

  /** The result to hand agy: unchanged when it fits or cannot be paged. */
  page(tool: string, toolCallId: string, result: HandoffResult, keepOnFirstPage = 0): PagedResult | undefined {
    if (result.content.some(block => block.type !== "text")) return undefined;
    // Several text blocks are read as one text, in order, joined by a line end.
    const text = result.content.map(block => (block as { text: string }).text).join("\n");
    const total = Buffer.byteLength(text, "utf8");
    if (total <= PAGE_BYTES) return undefined;
    const handle = randomBytes(6).toString("hex");
    // Reserve room for the widest note this result can carry. The notes name
    // the tool; when that name would crowd out what must stay on page 1 (a
    // delivery notice), they say "tool" instead.
    const label = PAGE_BYTES - widestNoteBytes(tool, total) >= keepOnFirstPage ? tool : "tool";
    const reserve = widestNoteBytes(label, total);
    if (PAGE_BYTES - reserve < keepOnFirstPage) return undefined;
    const pieces = split(text, PAGE_BYTES - reserve);
    const pages = pieces.map(({ piece, start, end }, i) => piece + note(label, handle, i + 1, pieces.length, start, end, total));
    this.results.set(handle, { tool, toolCallId, bytes: total, pages, isError: result.isError === true });
    const first: HandoffResult = { content: [{ type: "text", text: pages[0]! }] };
    if (result.isError) first.isError = true;
    return { first, event: { event: "paged", toolCallId, tool, bytes: total, pages: pages.length } };
  }

  /** Answer the page tool. */
  read(args: Record<string, unknown>): { result: HandoffResult; event?: ResultPageEvent } {
    const awaited = typeof args.handle === "string" ? this.awaited.get(args.handle) : undefined;
    if (awaited?.result) {
      if (args.page !== 1)
        return { result: { content: [{ type: "text", text: "This handle has page 1 only; any further pages are named in that page's note." }], isError: true } };
      return { result: awaited.result, event: { event: "read", toolCallId: awaited.toolCallId, tool: awaited.tool, bytes: 0, pages: 1, page: 1 } };
    }
    const entry = typeof args.handle === "string" ? this.results.get(args.handle) : undefined;
    const page = args.page;
    if (!entry) return { result: { content: [{ type: "text", text: "Unknown or expired result handle." }], isError: true } };
    if (typeof page !== "number" || !Number.isInteger(page) || page < 1 || page > entry.pages.length)
      return { result: { content: [{ type: "text", text: `This result has pages 1 to ${entry.pages.length}.` }], isError: true } };
    const result: HandoffResult = { content: [{ type: "text", text: entry.pages[page - 1]! }] };
    if (entry.isError) result.isError = true;
    return { result, event: { event: "read", toolCallId: entry.toolCallId, tool: entry.tool, bytes: entry.bytes, pages: entry.pages.length, page } };
  }

  /** Forget every handle: pages serve only the prompt that produced them. */
  clear(): void {
    this.results.clear();
    this.awaited.clear();
  }
}
