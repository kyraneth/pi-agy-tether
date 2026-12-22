import { replayPiMessages, type PromptBlock } from "./pi-context.js";

// agy 1.5.12, 1.5.16, 1.5.23, and 1.5.24 truncated assembled input after 192,000 bytes.
const OBSERVED_VERSION = "1.5.12";
const OBSERVED_BYTES = 192_000;
export const KNOWN_TURN_INPUT_LIMITS: ReadonlyMap<string, number | null> = new Map([
  [OBSERVED_VERSION, OBSERVED_BYTES],
  ["1.5.16", 192_000],
  ["1.5.23", 192_000],
  ["1.5.24", 192_000],
]);

export function turnInputLimitFor(version: string, limits = KNOWN_TURN_INPUT_LIMITS) {
  const bytes = limits.get(version);
  return bytes === null ? null : {
    bytes: bytes ?? OBSERVED_BYTES,
    observedVersion: bytes === undefined ? OBSERVED_VERSION : version,
  };
}

export interface TurnAssembly {
  appDataDirPath: string;
  prefaceText?: string;
  settingsChange?: { fromLabel: string; toLabel: string };
}

const bytes = (s: string) => Buffer.byteLength(s, "utf8");
const text = (text: string): PromptBlock => ({ type: "text", text });

export function measureTurn(blocks: readonly PromptBlock[], assembly: TurnAssembly) {
  let textBytes = 0;
  let imageLines = 0;
  let images = 0;
  for (const block of blocks) {
    // ACP text is concatenated without separators. Counting before agy's ANSI
    // stripping is conservative; the actual attachment binaries never count.
    if (block.type === "text") textBytes += bytes(block.text);
    else {
      images++;
      const ext = block.mimeType.split("/")[1]?.split(";")[0].trim() || "png";
      imageLines += bytes(assembly.appDataDirPath) + 91 + bytes(ext);
    }
  }
  // <USER_REQUEST>, <ADDITIONAL_METADATA> and timestamp; then optional
  // upload notice (header, count, path lines, footer) and settings notice.
  let framingBytes = 130 + bytes(assembly.prefaceText ?? "");
  if (images) framingBytes += 35 + String(images).length + imageLines + 74;
  if (assembly.settingsChange)
    framingBytes += 264 + bytes(assembly.settingsChange.fromLabel) + bytes(assembly.settingsChange.toLabel);
  return { totalBytes: textBytes + framingBytes, textBytes, framingBytes };
}

export class TurnLimitError extends Error {}

function assertFits(measured: ReturnType<typeof measureTurn>, limit: NonNullable<ReturnType<typeof turnInputLimitFor>>, version: string, reason?: string) {
  if (measured.totalBytes <= limit.bytes) return;
  // No thousands separators: Pi's retry rule would read a count such as
  // "192,500" as an HTTP 500 and retry a deterministic refusal.
  const n = (value: number) => String(value);
  const running = version === limit.observedVersion ? "" : `; running agy ${version}`;
  // Not a context-window overflow: asking Pi to auto-compact can loop here.
  throw new TurnLimitError(
    `pi-agy-tether refused to send a ${n(measured.totalBytes)}-byte turn ` +
    `(${n(measured.textBytes)} B prompt + ${n(measured.framingBytes)} B framing): ` +
    `agy truncates single-turn assembled input at ${n(limit.bytes)} bytes ` +
    `(observed in agy ${limit.observedVersion}${running})${reason ? ` (${reason})` : ""}.`,
  );
}

export function assertWithinTurnLimit(blocks: PromptBlock[], assembly: TurnAssembly, version: string) {
  const limit = turnInputLimitFor(version);
  if (limit) assertFits(measureTurn(blocks, assembly), limit, version);
}

/** Refuse a provably oversized historical entry without generating a marker.
 * Use the smallest possible assembly, not a guess at settings or staging
 * overhead. The full planner still checks actual frames before dispatch.
 */
export function assertHistoricalReplayFits(messages: readonly any[], assembly: TurnAssembly, version: string): void {
  if (!KNOWN_TURN_INPUT_LIMITS.has(version)) return;
  const limit = turnInputLimitFor(version);
  if (!limit) return;
  for (const [index, entry] of messages.entries()) {
    const role = entry?.role;
    if (role === "user" && index === messages.length - 1) continue;
    if (role !== "user" && role !== "assistant" && role !== "toolResult") continue;
    const label = role === "toolResult" ? "tool result" : `${role} message`;
    assertFits(measureTurn(replayPiMessages([entry]), assembly), limit, version,
      `historical ${label} ${index + 1}/${messages.length} cannot fit on its own; no historical tool was replayed. Use a provider that can restore this journal, or curate a Pi branch or summary`);
  }
}

function framed(blocks: PromptBlock[], index: number, total: number): PromptBlock[] {
  if (index === total) return [text(`[Pi tether context part ${total}/${total} (final). Combine all ${total} parts above in order and now follow the instructions below.]\n`), ...blocks];
  return [
    text(`[Pi tether context part ${index}/${total}. More context follows before the final request. Do not summarize, answer, or call tools yet; reply with only OK.]\n`),
    ...blocks,
    text(`\n[End of context part ${index}/${total}. Reply with only OK.]`),
  ];
}

/** Index where the verbatim instructions begin, if this is a Pi summary request. */
function instructionsAt(prompt: string): number | undefined {
  const xmlEnd = "\n</conversation>\n\n";
  const mdEnd = "\n\n# Instructions\n";
  if (prompt.startsWith("<conversation>\n")) {
    const end = prompt.lastIndexOf(xmlEnd);
    if (end < 0) return;
    const tail = end + xmlEnd.length;
    if (!prompt.startsWith("<previous-summary>\n", tail)) return tail;
    const summaryEnd = "\n</previous-summary>\n\n";
    const split = prompt.lastIndexOf(summaryEnd);
    if (split >= tail) return split + summaryEnd.length;
  } else if (prompt.startsWith("# Conversation\n")) {
    const end = prompt.lastIndexOf(mdEnd);
    if (end >= 0) return end + mdEnd.length;
  }
}

/** Take the largest useful slice, preferring serialized entries to lines to codepoints. */
function cutPrefix(prefix: string, budget: number, exact = false): number {
  let end = 0, used = 0;
  for (const cp of prefix) {
    used += bytes(cp);
    if (used > budget) break;
    end += cp.length;
  }
  if (exact || end === prefix.length || end === 0) return end;
  // Match against the full remainder so a boundary exactly at `end` counts.
  let boundary = 0;
  for (const match of prefix.matchAll(/\n\n(?=\[(?:User|Assistant|Assistant tool calls|Tool result)\]: )/g)) {
    if (match.index + 2 > end) break;
    boundary = match.index + 2;
  }
  if (boundary) return boundary;
  const candidate = prefix.slice(0, end);
  const paragraph = candidate.lastIndexOf("\n\n");
  return paragraph >= 0 ? paragraph + 2 : candidate.lastIndexOf("\n") + 1 || end;
}

export interface TurnPlan {
  stagedTurns: PromptBlock[][];
  finalTurn: PromptBlock[];
}

export function planTurns({ messages, toolCount, agentVersion, first, later }: {
  messages: any[];
  toolCount: number;
  agentVersion: string;
  first: TurnAssembly;
  later: TurnAssembly;
}): TurnPlan {
  const all = replayPiMessages(messages);
  const limit = turnInputLimitFor(agentVersion);
  const single = measureTurn(all, first);
  if (!limit || single.totalBytes <= limit.bytes) return { stagedTurns: [], finalTurn: all };
  const check = (blocks: PromptBlock[], assembly: TurnAssembly, reason: string) =>
    assertFits(measureTurn(blocks, assembly), limit, agentVersion, reason);
  const fits = (b: PromptBlock[], assembly: TurnAssembly) => measureTurn(b, assembly).totalBytes <= limit.bytes;

  const summary = toolCount === 0 && messages.length === 1 && messages[0].role === "user" && all.length === 2 && all[1].type === "text"
    ? all[1].text : undefined;
  const split = summary === undefined ? undefined : instructionsAt(summary);
  if (summary !== undefined && split !== undefined) {
    const prefix = "USER:" + summary.slice(0, split);
    const finalInstructions = text(summary.slice(split));
    for (let total = 2; ; total++) {
      check(framed([finalInstructions], total, total), later, "compaction instructions alone exceed one turn");
      const stagedTurns: PromptBlock[][] = [];
      let remaining = prefix;
      for (let index = 1; index < total; index++) {
        const assembly = index === 1 ? first : later;
        const room = limit.bytes - measureTurn(framed([], index, total), assembly).totalBytes;
        const cut = cutPrefix(remaining, room);
        if (!cut) {
          check(framed([text([...remaining][0] ?? "")], index, total), assembly, "no room for compaction context");
          break;
        }
        stagedTurns.push(framed([text(remaining.slice(0, cut))], index, total));
        remaining = remaining.slice(cut);
        const final = framed([text(remaining), finalInstructions], total, total);
        if (index === total - 1 && fits(final, later)) return { stagedTurns, finalTurn: final };
      }
    }
  }

  // History is staged in whole entries. The message being sent may not fit
  // one turn on its own (a large pasted file, say): its text is then carried
  // across parts too, cut to fit the part actually being filled, and the
  // final part keeps its end. An image is never split. The same packing is
  // tried keeping the message whole, then cutting it at entry, paragraph or
  // line boundaries, then at exact code points; only the last can refuse.
  const earlier = messages.slice(0, -1).map(m => replayPiMessages([m]));
  // An empty text block carries nothing: dropping it keeps the message exact.
  const lastBlocks = replayPiMessages(messages.slice(-1)).filter(b => b.type !== "text" || b.text);
  const lastName = `message ${messages.length}/${messages.length}`;
  // The final part always carries the message's last block, and of a text block its last code point.
  const lastBlock = lastBlocks.at(-1);
  const reserve = lastBlock?.type === "text" ? [...lastBlock.text].at(-1)?.length ?? 0 : 0;
  const bytesLimit = limit.bytes;
  const modes = [{ split: false, exact: false }, { split: true, exact: false }, { split: true, exact: true }];
  for (const [m, mode] of modes.entries()) {
    try {
      return pack(mode);
    } catch (error) {
      // Only an expected refusal moves on to the next way; anything else is a fault.
      if (m === modes.length - 1 || !(error instanceof TurnLimitError || error instanceof PackRefused)) throw error;
    }
  }
  throw new Error("unreachable");

  function pack({ split, exact }: { split: boolean; exact: boolean }): TurnPlan {
  for (let total = 2; ; total++) {
    const stagedTurns: PromptBlock[][] = [];
    let group = 0, block = 0, offset = 0, splitMessage = false;
    const rest = (): PromptBlock[] => [
      ...earlier.slice(group).flat(),
      ...lastBlocks.slice(block).map((b, i) => i === 0 && offset && b.type === "text" ? text(b.text.slice(offset)) : b),
    ];
    for (let index = 1; index < total; index++) {
      const assembly = index === 1 ? first : later;
      const frame = (blocks: PromptBlock[]) => framed(blocks, index, total);
      check(frame([]), assembly, `the framing of context part ${index}/${total} alone exceeds one turn`);
      const chunk: PromptBlock[] = [];
      let full = false;
      while (!full && group < earlier.length) {
        if (!fits(frame([...chunk, ...earlier[group]]), assembly)) { full = true; break; }
        chunk.push(...earlier[group++]);
      }
      while (split && !full && group === earlier.length && block < lastBlocks.length) {
        const current = lastBlocks[block]!;
        const isLast = block === lastBlocks.length - 1;
        if (current.type !== "text") {
          if (isLast || !fits(frame([...chunk, current]), assembly)) { full = true; break; }
          chunk.push(current); block++; continue;
        }
        const available = current.text.slice(offset, isLast ? current.text.length - reserve : undefined);
        if (!available) { full = true; break; }
        const room = bytesLimit - measureTurn(frame([...chunk, text("")]), assembly).totalBytes;
        const cut = room > 0 ? cutPrefix(available, room, exact) : 0;
        if (!cut) { full = true; break; }
        chunk.push(text(available.slice(0, cut)));
        splitMessage = true;
        if (offset + cut === current.text.length) { block++; offset = 0; }
        else { offset += cut; full = cut < available.length || isLast; }
      }
      // The first part carries a preface later parts do not: it alone may hold nothing.
      if (!chunk.length && !(index === 1 && first !== later)) {
        // A later part that can place nothing never will: the next entry, image
        // or code point does not fit an empty part. Refuse; nothing was sent.
        const next = group < earlier.length ? `message ${group + 1}/${messages.length}` : `${lastName}'s ${lastBlocks[block]?.type === "text" ? "text" : "image"}`;
        const unit = group < earlier.length ? earlier[group]!
          : lastBlocks[block]?.type === "text" ? [text([...(lastBlocks[block] as { text: string }).text.slice(offset)][0] ?? "")] : [lastBlocks[block]!];
        check(frame(unit), assembly, `${next} alone exceeds one turn`);
        throw new PackRefused(`pi-agy-tether refused to send: ${next} cannot be placed in context part ${index}/${total}; nothing was sent.`);
      }
      stagedTurns.push(frame(chunk.length ? chunk : [text("")]));
      if (index === total - 1) {
        const final = splitMessage ? framedContinuation(rest(), total) : framed(rest(), total, total);
        if (fits(final, later)) return { stagedTurns, finalTurn: final };
        // Everything but the message's end is staged: its own final part cannot fit.
        if (group === earlier.length && block === lastBlocks.length - 1 && (lastBlock?.type !== "text" || offset === lastBlock.text.length - reserve))
          check(final, later, `${lastName}'s end alone exceeds one turn`);
      }
    }
  }
  }
}

/** A packing that cannot place the next entry, image or code point in a part. */
class PackRefused extends Error {}

/** The final part when the message itself was split: the model joins every part, this one included, and answers that. */
function framedContinuation(blocks: PromptBlock[], total: number): PromptBlock[] {
  return [
    text(`[Pi tether context part ${total}/${total} (final). Your message was split across these ${total} parts. Join the content of all ${total} parts in order, including the content below, leaving out these bracketed part markers and your OK replies, and respond to the joined message as a whole.]\n`),
    ...blocks,
  ];
}
