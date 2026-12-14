import type { AssistantMessage } from "@earendil-works/pi-ai";
import { logTransportFact } from "./degradations.js";
import type { AcpPromptResult } from "./event-bridge.js";

type QuotaNotice = { code: "quota-exhausted"; message: string; line: string; resetIn?: string };
export type AgyVendorNotice = { code: 404 | 503; message: string; line: string } | QuotaNotice;

export class VendorPromptFailure extends Error {
  readonly retirement: "agy_not_found" | "agy_unavailable" | "agy_quota_exhausted";

  constructor(readonly notice: AgyVendorNotice) {
    super(notice.code === "quota-exhausted" ? `agy [quota-exhausted]: ${notice.message}` : `agy: ${notice.message}`);
    this.retirement = notice.code === "quota-exhausted" ? "agy_quota_exhausted"
      : notice.code === 404 ? "agy_not_found" : "agy_unavailable";
  }

  annotate(output: AssistantMessage): void {
    output.rawStopReason = "end_turn";
    if (this.notice.code === "quota-exhausted") {
      const { resetIn } = this.notice;
      (output.diagnostics ??= []).push({ type: "quota-exhausted", timestamp: Date.now(),
        details: { retryable: false, ...(resetIn ? { resetIn } : {}) } });
    }
  }
}

// Recorded newline-framed notices preceded any model content. The Dec 3 run
// did not retain its handshake (contemporary normal route: 1.5.12). The same
// retry template exists in 1.5.23 and 1.5.24. Recognition is replay-tested on
// these build IDs, not evidence that a live failure was induced on each build.
const noticeVersions = new Set(["1.5.12", "1.5.23", "1.5.24"]);
const retryPrefix = "\n⚠ API error (attempt ";
const notFound = "NOT_FOUND (code 404): Requested entity was not found.";
const notFoundFrame = `\n⚠ ${notFound}\n`;
const retryLine = /^\n⚠ API error \(attempt [1-9]\d*\): (UNAVAILABLE \(code 503\): No capacity available for model [a-z0-9][a-z0-9.-]* on the server)\n$/;
// The individual warning is journal-observed; the other exact messages and
// newline framing are from the Antigravity CLI 1.5.24 binary. Unlike the
// capacity notices, quota recognition does not require the build handshake.
const quotaPrefixes = [
  "Individual quota reached. Please upgrade your subscription to increase your limits.",
  "You have exhausted your quota on this model.",
  "Your AI credits balance is too low to continue.",
  "Your organization's prepaid balance is insufficient. Contact your administrator to add funds.",
].map(message => `\n⚠ ${message}`);
const quotaTail = /^(?: Resets in (\d+(?:\.\d+)?ms|(?=\d)(?:\d+d)?(?:\d+h)?(?:\d+m)?(?:\d+(?:\.\d+)?s)?)\.)?\n$/;

export function hasGeneratedOutput(output: number | undefined, thoughts: number | undefined): boolean {
  return (output ?? 0) > 0 || (thoughts ?? 0) > 0;
}

/** Separate the notice prefix from model text for one prompt (or Pi handoff episode). */
export function trackVendorNotices(
  version: string | undefined,
  emit: (text: string) => void,
  observe = (notice: AgyVendorNotice) => logTransportFact(`agy ${version}: ${notice.line}`, { repeat: true }),
) {
  // ACP can split the prefix and line at any point. Unknown text passes verbatim.
  const capacity = version !== undefined && noticeVersions.has(version);
  let head = version === undefined ? undefined : "";
  let failure: AgyVendorNotice | undefined;
  // Once quota is plausible, hold the recognized prefix until the terminal.
  // Anything after it might be part of a verbatim model quote.
  let pending: AgyVendorNotice[] = [];
  let quotaCandidate: QuotaNotice | undefined;
  function flush() {
    const text = pending.map(notice => `\n${notice.line}\n`).join("") + (head ?? "");
    head = undefined;
    quotaCandidate = undefined;
    pending = [];
    if (text) emit(text);
  }
  function push(text: string) {
    if (head === undefined) { if (text) emit(text); return; }
    head += text;
    while (head) {
      const remaining = head;
      if (quotaPrefixes.some(prefix => prefix.startsWith(remaining)) || (capacity && (retryPrefix.startsWith(remaining) ||
          (notFoundFrame.startsWith(remaining) && notFoundFrame !== remaining)))) return;
      const quotaPrefix = quotaPrefixes.find(prefix => remaining.startsWith(prefix));
      if (!quotaPrefix && !(capacity && (head.startsWith(retryPrefix) || head.startsWith(notFoundFrame)))) break;
      const end = head.indexOf("\n", 1);
      if (end === -1) return;
      const frame = head.slice(0, end + 1);
      const line = frame.slice(1, -1);
      const reset = quotaPrefix ? quotaTail.exec(frame.slice(quotaPrefix.length)) : null;
      const retry = capacity ? retryLine.exec(frame) : null;
      const notice: AgyVendorNotice | undefined = reset ? { code: "quota-exhausted", message: line.slice(2), line, resetIn: reset[1] }
        : retry ? { code: 503, message: retry[1]!, line }
          : frame === notFoundFrame ? { code: 404, message: notFound, line } : undefined;
      if (!notice) break;
      if (notice.code === "quota-exhausted" && (!quotaCandidate?.resetIn || notice.resetIn)) quotaCandidate = notice;
      if (quotaCandidate) pending.push(notice);
      else {
        observe(notice);
        // A lost conversation wins over earlier or later retry notices.
        if (failure?.code !== 404) failure = notice;
      }
      head = head.slice(end + 1);
    }
    if (head && (!quotaCandidate || head.trim())) flush();
  }
  return {
    push,
    flush,
    sawNotFound: () => failure?.code === 404,
    terminalFailure(stopReason: string | undefined, generated: boolean, hasModelOutput: () => boolean) {
      const ended = stopReason === "end_turn";
      if (quotaCandidate && ended && !generated && !hasModelOutput() && !head?.trim()) {
        const failure = new VendorPromptFailure(quotaCandidate);
        for (const notice of pending) observe(notice);
        pending = [];
        quotaCandidate = undefined;
        head = undefined;
        return failure;
      }
      flush();
      // Preserve ACP errors and non-success stop reasons over any text inference.
      return ended && !hasModelOutput() && failure ? new VendorPromptFailure(failure) : undefined;
    },
  };
}

/** Hidden prompts must not acknowledge or warm a conversation that reported NOT_FOUND. */
export function inspectVendorPrompt(version: string, text: string, result: AcpPromptResult | undefined) {
  let modelText = "";
  const notices = trackVendorNotices(version, chunk => { modelText += chunk; });
  notices.push(text);
  const generated = hasGeneratedOutput(result?.usage?.outputTokens, result?.usage?.thoughtTokens);
  const failure = notices.terminalFailure(result?.stopReason, generated, () => !!modelText.trim() && !notices.sawNotFound());
  return { text: modelText, failure };
}
