import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { tetherHome } from "./data-dir.js";
import { PAGE_BYTES, PAGE_TOOL } from "./result-pages.js";

export const GENERATION_CONTROLS_FACT = "ACP does not carry Pi's temperature, maxTokens, or toolChoice.";
export const RESULT_FRAMING_FACT = "agy adds Created At and Completed At timestamps to Pi tool results on every measured build except 1.5.24.";
export const TOOL_CATALOG_FACT = "agy cannot verify the exact Pi tool catalog; it can omit or rewrite Pi declarations and add native tools.";
export const EMPTY_CATALOG_FACT = "agy cannot verify an empty tool catalog; native tools may still be offered.";

export function transportLogPath(): string {
  return join(tetherHome(), "transport.log");
}

const loggedFacts = new Set<string>();

/**
 * A failure's error code for the transport log, never its message: messages
 * can carry local paths or other text the log must not hold.
 */
export function errorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[A-Z][A-Z0-9_]{1,31}$/.test(code) ? code : "unknown";
}

export function logTransportFact(message: string, { repeat = false } = {}): void {
  const path = transportLogPath();
  const key = `${path}\0${message}`;
  if (!repeat && loggedFacts.has(key)) return;
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    appendFileSync(path, `${new Date().toISOString()} ${message}\n`, { mode: 0o600 });
    if (!repeat) loggedFacts.add(key);
  } catch {
    // Diagnostics must neither block inference nor fall back to the screen.
  }
}

export function transportDoctor(): string {
  return [
    `Strict mode: ${strictTransport() ? "on" : "off"}.`,
    "When present, agy moves Pi's ‘running inside Pi’ line and <docs> text to the first user prompt to work around the gateway.",
    TOOL_CATALOG_FACT, EMPTY_CATALOG_FACT, GENERATION_CONTROLS_FACT, RESULT_FRAMING_FACT,
    `agy does not deliver long tool results whole, so text results over ${PAGE_BYTES.toLocaleString("en-US")} bytes reach it as pages the model reads with ${PAGE_TOOL}. Pi keeps full results. Results that include an image are not paged, and their delivery is not verified.`,
    `Route diagnostics (when writable): ${transportLogPath()}`,
  ].join("\n");
}

// Scope one-time notices to Pi's session, not the disposable ACP connection.
const seenBySession = new Map<string, Set<string>>();

export function strictTransport(): boolean {
  return process.env.PI_AGY_TETHER_STRICT === "1";
}

export function rememberTransportNotice(sessionId: string, key: string): boolean {
  const seen = seenBySession.get(sessionId) ?? new Set<string>();
  if (seen.has(key)) return false;
  seen.add(key);
  seenBySession.set(sessionId, seen);
  return true;
}

export function transportNotice(
  sessionId: string | undefined,
  notify: ((message: string) => void) | undefined,
  message: string,
  once?: string,
): void {
  if (once && sessionId && !rememberTransportNotice(sessionId, once)) return;
  if (notify) notify(message);
  else console.warn(`[pi-agy-tether] ${message}`);
}

// Measured single-text MCP reads: on 1.5.16 and 1.5.23, 10,162 raw bytes
// plus timestamps fit and 10,163 clipped. On 1.5.24, timestamps are absent:
// 10,240 fit and 10,241 clipped. The 30,035-byte probe clipped on all those
// builds, and the rendered excerpt can be slightly smaller than the cap. On
// 1.5.30 the timestamps return but do not count: 10,240 raw bytes arrive whole
// and 10,241 are replaced by a link to a private file, whole result not per
// block. Long text results are paged (result-pages.ts); this covers the rest.
const RENDERED_TEXT_LIMIT_BYTES = 10_240;
const measuredTimestampBytes: ReadonlyMap<string, number> = new Map([
  ["1.5.12", 78],
  ["1.5.16", 78],
  ["1.5.23", 78],
  ["1.5.24", 0],
  ["1.5.30", 0],
]);
const replacedByLink: ReadonlySet<string> = new Set(["1.5.30"]);
const formatBytes = new Intl.NumberFormat("en-US").format;

export type ResultLossNotice = { message: string; surface: "log" | "screen" };
export const RESULT_NOTICE_ENTRY = "pi-agy-tether:result-notice";

export function* resultLossNotices(
  version: string,
  tool: string,
  result: { content: ({ type: "text"; text: string } | { type: "image" })[]; isError?: boolean },
): Iterable<ResultLossNotice> {
  const causes: string[] = [];
  const timestampBytes = measuredTimestampBytes.get(version);
  if (timestampBytes === undefined) causes.push("unmeasured agy version");
  if (result.isError) causes.push("error result");
  if (result.content.some(block => block.type === "image")) causes.push("image result");
  else if (result.content.length !== 1) causes.push("non-single-text result");
  if (causes.length || timestampBytes === undefined) {
    for (const cause of causes) {
      yield {
        surface: "log",
        message: `agy cannot verify intact delivery of ${tool} (${cause}); Pi kept the full result.`,
      };
    }
    return;
  }
  const block = result.content[0];
  if (block?.type !== "text") return;
  const bytes = Buffer.byteLength(block.text, "utf8");
  if (bytes + timestampBytes > RENDERED_TEXT_LIMIT_BYTES) {
    yield {
      surface: "screen",
      message: replacedByLink.has(version)
        ? `agy replaced ${tool}'s ${formatBytes(bytes)}-byte result with a file link the model cannot read (limit ${formatBytes(RENDERED_TEXT_LIMIT_BYTES)} bytes); Pi kept the full result.`
        : `agy clipped ${tool} from ${formatBytes(bytes)} to a ${formatBytes(RENDERED_TEXT_LIMIT_BYTES)}-byte limit; Pi kept the full result.`,
    };
  }
}
