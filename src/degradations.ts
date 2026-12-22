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
    `agy does not deliver long tool results whole, so text results over ${PAGE_BYTES.toLocaleString("en-US")} bytes reach it as pages the model reads with ${PAGE_TOOL}. Pi keeps full results. ${measuredImageCaps()}; a larger image is removed and the result starts with a line telling the model it has not seen it. An unmeasured agy version gets the most recently measured cap, and the notice says so. A result that still cannot reach the model whole is stated as not delivered.`,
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

// Measured image blocks in MCP tool results, with pixel-only probes on a real
// model: on 1.5.30 an image of up to 10,240 decoded bytes is attached for the
// model, and from 10,241 bytes agy saves it to a private file and the model
// gets only a "[Resource offloaded to file://…]" line it cannot open. The
// result's text does not count toward the limit. 1.6.0 and 1.6.1 measured the
// same (10,240 B seen, 10,241 B offloaded and not seen).
const measuredImageLimitBytes: ReadonlyMap<string, number> = new Map([["1.5.30", 10_240], ["1.6.0", 10_240], ["1.6.1", 10_240]]);

/** The measured caps in words, grouped by cap, e.g. "agy 1.5.30, 1.6.0 and 1.6.1 show the model images in tool results only up to 10,240 bytes". */
function measuredImageCaps(measured: ReadonlyMap<string, number> = measuredImageLimitBytes): string {
  const byCap = new Map<number, string[]>();
  for (const version of [...measured.keys()].sort(compareVersions)) byCap.set(measured.get(version)!, [...(byCap.get(measured.get(version)!) ?? []), version]);
  const list = (items: string[]) => items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
  return [...byCap].map(([cap, versions]) => `agy ${list(versions)} ${versions.length === 1 ? "shows" : "show"} the model images in tool results only up to ${formatBytes(cap)} bytes`).join("; ");
}

// Measurement keys are complete numeric release versions ("1.6.0"); the
// ordering below is defined only for those. A running version is never
// sorted, only looked up.
const versionParts = (version: string) => version.split(".").map(part => Number.parseInt(part, 10) || 0);
function compareVersions(a: string, b: string): number {
  const x = versionParts(a), y = versionParts(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
  return 0;
}

/**
 * The image cap for this agy build: its own measurement, or else (agy updates
 * itself) the most recently measured build's cap, marked unverified for this
 * build. Images over the cap are removed either way, never passed on in hope.
 */
export function imageLimitFor(version: string, measured: ReadonlyMap<string, number> = measuredImageLimitBytes): { bytes: number; measuredOn: string; verified: boolean } {
  const own = measured.get(version);
  if (own !== undefined) return { bytes: own, measuredOn: version, verified: true };
  const latest = [...measured.keys()].sort(compareVersions).at(-1)!;
  return { bytes: measured.get(latest)!, measuredOn: latest, verified: false };
}

export type ImageNotDelivered = {
  bytes: number;
  mimeType: string;
  agyVersion: string;
  /** Over the cap: removed, never sent. */
  delivery: "withheld";
  limitBytes: number;
  /** The agy build the cap was measured on; equals `agyVersion` when `limitVerified`. */
  limitMeasuredOn: string;
  /** False when this build is unmeasured and inherited the most recently measured cap. */
  limitVerified: boolean;
};
export type ResultLossNotice = {
  message: string;
  surface: "log" | "screen";
  tool?: string;
  /** Pi's call ids the notice is about, so two calls of one tool stay distinguishable. */
  toolCallIds?: string[];
  image?: ImageNotDelivered;
};

type ResultBlock = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

/**
 * One count-and-size phrase, bounded however many images there are. It
 * carries numbers only: tool names, MIME strings and agy's version are
 * free-form and stay in Pi's facts, never in the model-facing line.
 */
function imageList(images: ImageNotDelivered[]): string {
  const n = images.length;
  const total = images.reduce((sum, image) => sum + image.bytes, 0);
  if (n === 1) return `an image of ${formatBytes(total)} bytes`;
  if (n <= 3) return `${n} images (${images.map(image => formatBytes(image.bytes)).join(", ")} bytes)`;
  return `${n} images (${formatBytes(total)} bytes in total)`;
}

/**
 * Make an image the model cannot be shown explicit to the model and to Pi.
 *
 * An image over agy's cap is removed; an unmeasured agy build inherits the
 * most recently measured cap. One bounded line goes first in the result, so
 * it survives paging on page 1, and each such image yields a screen notice
 * with its own facts, including which build the cap was measured on. Images
 * within the cap pass unchanged.
 */
export function guardResultImages<R extends { content: ResultBlock[]; isError?: boolean }>(
  version: string,
  tool: string,
  result: R,
): { result: R; notices: ResultLossNotice[] } {
  if (!result.content.some(block => block.type === "image")) return { result, notices: [] };
  const cap = imageLimitFor(version);
  const limit = cap.bytes;
  const affected: ImageNotDelivered[] = [];
  const content: ResultBlock[] = [];
  for (const block of result.content) {
    if (block.type !== "image") { content.push(block); continue; }
    const bytes = Buffer.from(block.data, "base64").length;
    if (bytes <= limit) { content.push(block); continue; }
    affected.push({
      bytes, mimeType: block.mimeType, agyVersion: version,
      delivery: "withheld", limitBytes: limit, limitMeasuredOn: cap.measuredOn, limitVerified: cap.verified,
    });
  }
  if (!affected.length) return { result, notices: [] };
  const them = affected.length === 1 ? "it" : "them";
  const line = `[Image not delivered: this tool result contained ${imageList(affected)}, but agy shows the model only images of up to ${formatBytes(limit)} bytes. ` +
      `You have not seen ${them}. Do not describe ${them} or claim any visual inspection of ${them}; say that you could not see ${them}.]`;
  const notices = affected.map((image): ResultLossNotice => ({
    surface: "screen", tool, image,
    message: `agy ${version} cannot show the model ${tool}'s ${formatBytes(image.bytes)}-byte image (limit ${formatBytes(limit)} bytes${cap.verified ? "" : `, last measured on agy ${cap.measuredOn}; unverified for ${version}`}); agy's answer with that result leaves it out and says the model has not seen it. Pi kept the full result.`,
  }));
  return { result: { ...result, content: [{ type: "text", text: line }, ...content] }, notices };
}

/** Text bytes agy would receive, joined as paging joins them. */
export function outgoingTextBytes(result: { content: ResultBlock[] }): number {
  return Buffer.byteLength(result.content.filter(block => block.type === "text").map(block => (block as { text: string }).text).join("\n"), "utf8");
}

/**
 * The whole result, stated as not delivered, when what agy would receive
 * still cannot be shown whole: it never exceeds the page budget.
 */
export function undeliveredResult<R extends { content: ResultBlock[]; isError?: boolean }>(original: R): R {
  const images = original.content.filter(block => block.type === "image").length;
  const text = outgoingTextBytes(original);
  return { ...original, content: [{ type: "text", text:
    `[Result not delivered: this tool result (${formatBytes(text)} bytes of text${images ? ` and ${images === 1 ? "an image" : `${images} images`}` : ""}) cannot be shown to you in one tool result, and the tether could not page it. ` +
    "Pi kept the full result. You have not seen any of it; do not describe it or claim to have inspected it.]" }] };
}

export const RESULT_NOTICE_ENTRY = "pi-agy-tether:result-notice";

/** Journal one result notice; a failed write is logged by error code only and never stops the turn. */
export function journalResultNotice(
  append: (customType: string, data: unknown) => void,
  sessionId: string | undefined,
  notice: ResultLossNotice,
): void {
  try {
    append(RESULT_NOTICE_ENTRY, { ...notice, sessionId });
  } catch (error) {
    logTransportFact(`Pi's journal did not record a result notice for ${notice.tool ?? "a tool"} (error code ${errorCode(error)}); the notice was still shown.`, { repeat: true });
  }
}

export function* resultLossNotices(
  version: string,
  tool: string,
  result: { content: ({ type: "text"; text: string } | { type: "image" })[]; isError?: boolean },
): Iterable<ResultLossNotice> {
  const causes: string[] = [];
  const timestampBytes = measuredTimestampBytes.get(version);
  if (timestampBytes === undefined) causes.push("unmeasured agy version");
  if (result.isError) causes.push("error result");
  // Images are made explicit by guardResultImages; here only text is checked.
  const hasImage = result.content.some(block => block.type === "image");
  if (!hasImage && result.content.length !== 1) causes.push("non-single-text result");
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
