import { lstatSync } from "node:fs";
import { join } from "node:path";
import { errorCode, logTransportFact } from "./degradations.js";
import { acpUsage, reportedCounters, type AcpPromptResult, type ReportedCounters, type AgyUsage as Counts, type UsageConfidence, type UsageCounters } from "./event-bridge.js";

type StepOrigin = { stepIdx: number; executionIdx: number; conversationId: string };
type DecodedInference = { idx: number; kind: "inference"; counts?: Counts; origin?: StepOrigin; timestamp: string | null };

type StepUsageRow = { idx: number; timestamp: string | null; origin: StepOrigin | null } & {
  [K in Exclude<keyof UsageCounters, "totalTokens">]: number | null;
};

/** Journal entry for an ACP prompt terminal that no Pi message carries. */
export const PROMPT_TERMINAL_ENTRY = "pi-agy-tether:prompt-terminal";

export interface UsageObservation {
  conversationId: string;
  baselineIdx: number | null;
  phase: "handoff" | "terminal" | "retired";
  /**
   * `staged`: a hidden context turn that replays Pi's history; `verify`: the
   * hidden marker turn that checks agy loaded the tether's agent. Neither has
   * a Pi message of its own.
   */
  purpose: "prompt" | "staged" | "verify" | "between";
  /**
   * Set on one extra observation when an ACP terminal reaches no Pi message
   * (a staged turn, or a prompt retired with its result unread): its raw
   * counters are the only record of that terminal. Cumulative for the prompt;
   * never add them to step rows.
   */
  unattached?: true;
  /** New or changed observations; upsert by conversationId/idx, never sum with turns. */
  rows: StepUsageRow[];
  databaseReadable: boolean;
  confidence: UsageConfidence;
  acpContextTokens: number | null;
  acpTerminalUsage?: { [K in keyof NonNullable<AcpPromptResult["usage"]>]-?: number | null };
}
export type RecordUsageObservation = (observation: UsageObservation) => void;
type DecodedToolCall = {
  idx: number; kind: "tool";
  ids: ReadonlySet<string>;
  toolName?: string;
  origin?: StepOrigin;
};
type DecodedRow = DecodedInference | DecodedToolCall;
type PendingWitness = { toolCallId: string; toolName?: string } | null;

export interface HandoffWitness {
  toolCallId: string | undefined;
  toolName?: string;
}

const counters = ["input", "output", "cacheRead", "cacheWrite", "reasoning", "totalTokens"] as const;
// Exact versions whose usage and tool witness schemas reconciled with live ACP terminals.
const verifiedStepUsageVersions = new Set(["1.5.12", "1.5.16", "1.5.23", "1.5.24"]);
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

function zeroSpend(): Counts {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 0, present: true };
}

type WireValue = number | Uint8Array | undefined;

/** Read only requested protobuf scalars / a nested message; never decode step content. */
function* wireFields(bytes: Uint8Array, wanted: readonly number[]): Iterable<[number, WireValue]> {
  let i = 0;
  const take = (n: number) => {
    if (n < 0 || n > bytes.length - i) throw new Error("truncated protobuf");
    i += n;
  };
  function varint(): bigint {
    let value = 0n;
    // Protobuf uint64 wire format permits at most ten bytes.
    for (let shift = 0n; shift <= 63n; shift += 7n) {
      take(1);
      const byte = bytes[i - 1]!;
      value |= BigInt(byte & 127) << shift;
      if (byte < 128 && (shift < 63n || byte < 2)) return value;
    }
    throw new Error("malformed varint");
  }
  while (i < bytes.length) {
    const tag = Number(varint());
    if (!Number.isSafeInteger(tag) || tag < 8) throw new Error("invalid protobuf tag");
    const wire = tag % 8;
    const field = (tag - wire) / 8;
    let value: number | Uint8Array | undefined;
    if (wire === 0) value = Number(varint());
    else if (wire === 2) {
      const n = Number(varint());
      take(n);
      value = bytes.subarray(i - n, i);
    } else if (wire === 1 || wire === 5) take(wire === 1 ? 8 : 4);
    else throw new Error("unknown protobuf wire type");
    if (wanted.includes(field)) yield [field, value];
  }
}

function fields(bytes: Uint8Array, wanted: readonly number[]) {
  const out = new Map<number, Exclude<WireValue, undefined>>();
  for (const [field, value] of wireFields(bytes, wanted)) {
    if (out.has(field) || value === undefined) throw new Error("invalid metadata field");
    out.set(field, value);
  }
  return out;
}

function utf8(value: number | Uint8Array | undefined): string {
  if (!(value instanceof Uint8Array)) throw new Error("expected protobuf string");
  const text = utf8Decoder.decode(value);
  if (!text) throw new Error("empty protobuf string");
  return text;
}

function stepUsage(top: Map<number, number | Uint8Array>): Counts {
  // Verified trajectory schema: LLM step (type 15), StepMetadata.usage (9).
  // `usage_update.used` checks the latest step total, not the spend breakdown.
  const bytes = top.get(9);
  if (!(bytes instanceof Uint8Array)) throw new Error("no step usage");
  const tags = fields(bytes, [2, 3, 4, 5, 9]);
  const get = (tag: number) => {
    const value = tags.get(tag) ?? 0; // default scalar omitted by protobuf
    if (typeof value !== "number" || !Number.isSafeInteger(value)) throw new Error("invalid token count");
    return value;
  };
  const input = get(2), output = get(3), cacheWrite = get(4), cacheRead = get(5), reasoning = get(9);
  const totalTokens = input + output + cacheRead + cacheWrite;
  if (!Number.isSafeInteger(totalTokens)) throw new Error("invalid step usage");
  return { input, output, cacheRead, cacheWrite, reasoning, totalTokens, present: totalTokens > 0 || reasoning > 0 };
}

function stepTimestamp(top: Map<number, number | Uint8Array>): string | null {
  // StepMetadata field 1 holds the vendor step time (protobuf Timestamp).
  const bytes = top.get(1);
  if (!(bytes instanceof Uint8Array)) return null;
  const tags = fields(bytes, [1, 2]);
  const seconds = tags.get(1);
  const nanos = tags.get(2) ?? 0;
  if (typeof seconds !== "number" || !Number.isSafeInteger(seconds) ||
      typeof nanos !== "number" || !Number.isInteger(nanos) || nanos < 0 || nanos >= 1e9) return null;
  const date = new Date(seconds * 1000 + Math.floor(nanos / 1e6));
  return Number.isNaN(date.valueOf()) ? null : date.toISOString();
}

function stepOrigin(top: Map<number, number | Uint8Array>): StepOrigin {
  // StepMetadata.source (20): step index (2), execution index (3), conversation id (4).
  const bytes = top.get(20);
  if (!(bytes instanceof Uint8Array)) throw new Error("no step origin");
  const tags = fields(bytes, [2, 3, 4]);
  const num = (tag: number) => {
    const value = tags.get(tag) ?? 0; // default scalar omitted by protobuf
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
      throw new Error("invalid step origin scalar");
    return value;
  };
  return { stepIdx: num(2), executionIdx: num(3), conversationId: utf8(tags.get(4)) };
}

function decodeToolCall(idx: number, metadata: Uint8Array): DecodedToolCall {
  // StepMetadata.tool_call (4) on MCP tool-call steps (type 132): id (1), name (2).
  // Never decode tool arguments (3) or signature payload (7).
  const row: DecodedToolCall = { idx, kind: "tool", ids: new Set<string>() };
  try {
    const top = fields(metadata, [4, 20]);
    const header = top.get(4);
    if (!(header instanceof Uint8Array)) throw new Error("no tool call metadata");
    const tags = fields(header, [1, 2]);
    const id = utf8(tags.get(1));
    const name = utf8(tags.get(2));
    const origin = stepOrigin(top);
    return { ...row, ids: new Set([id]), toolName: name, origin };
  } catch {
    // A malformed row is not a witness. But any legible IDs still make an
    // otherwise valid row for the same call ambiguous, even on a bad tail.
    const ids = new Set<string>();
    try {
      for (const [, header] of wireFields(metadata, [4])) {
        if (!(header instanceof Uint8Array)) continue;
        try {
          for (const [, id] of wireFields(header, [1])) {
            try { ids.add(utf8(id)); } catch { /* not a legible ID */ }
          }
        } catch { /* keep IDs parsed before the malformed field */ }
      }
    } catch { /* keep IDs parsed before the malformed field */ }
    return { ...row, ids };
  }
}

function readDatabase<T>(path: string, read: (db: import("node:sqlite").DatabaseSync) => T): T | undefined {
  try {
    // Never create a database or follow a redirected file. No daemon or open
    // SQLite connection is held across prompts, and no busy timeout is set.
    if (!lstatSync(path).isFile()) return;
    const sqlite = process.getBuiltinModule?.("node:sqlite") as typeof import("node:sqlite") | undefined;
    if (!sqlite) return;
    const db = new sqlite.DatabaseSync(path, { readOnly: true });
    try { return read(db); }
    finally { db.close(); }
  } catch {
    // An unavailable, changing or unknown vendor schema is not zero spend.
    return undefined;
  }
}

function readPromptSteps(path: string, afterIdx: number): DecodedRow[] | undefined {
  return readDatabase(path, connection => decodeSteps(connection, afterIdx));
}

function decodeSteps(connection: import("node:sqlite").DatabaseSync, afterIdx: number): DecodedRow[] | undefined {
  {
    const out: DecodedRow[] = [];
    for (const row of connection.prepare(
      "SELECT idx, step_type, metadata FROM steps WHERE step_type IN (15, 132) AND idx > ? ORDER BY idx",
    ).iterate(afterIdx)) {
      if (typeof row.idx !== "number" || !Number.isSafeInteger(row.idx)) return undefined;
      if (row.step_type === 15) {
        let counts: Counts | undefined;
        let origin: StepOrigin | undefined;
        let timestamp: string | null = null;
        if (row.metadata instanceof Uint8Array) {
          // Decode each available field independently: a bad timestamp or
          // origin is not a reason to lose otherwise readable counters.
          try {
            for (const [field, value] of wireFields(row.metadata, [1, 9, 20])) {
              if (value === undefined) continue;
              const top = new Map([[field, value]]);
              try {
                if (field === 1) timestamp = stepTimestamp(top);
                else if (field === 9) counts = stepUsage(top);
                else origin = stepOrigin(top);
              } catch { /* keep the other fields */ }
            }
          } catch { /* keep fields decoded before a malformed tail */ }
        }
        out.push({ idx: row.idx, kind: "inference", counts, origin, timestamp });
      } else if (row.step_type === 132) {
        out.push(row.metadata instanceof Uint8Array
          ? decodeToolCall(row.idx, row.metadata)
          : { idx: row.idx, kind: "tool", ids: new Set() });
      }
    }
    return out;
  }
}

/** The journal row for one inference step, and the signature that says whether it changed. */
function stepRow({ idx, timestamp, origin, counts: step }: { idx: number; timestamp?: string | null; origin?: StepOrigin; counts?: Counts }): StepUsageRow {
  return { idx, timestamp: timestamp ?? null, origin: origin ?? null, input: step?.input ?? null, output: step?.output ?? null,
    cacheRead: step?.cacheRead ?? null, cacheWrite: step?.cacheWrite ?? null, reasoning: step?.reasoning ?? null };
}

function stepSignature(row: DecodedInference): string {
  return JSON.stringify(stepRow(row));
}

function hasSessionOrigin(row: DecodedRow, sessionId: string): row is DecodedRow & { origin: StepOrigin } {
  return (
    row.origin !== undefined &&
    row.origin.stepIdx === row.idx &&
    row.origin.conversationId === sessionId
  );
}

/**
 * Validate every inference row counted in a witnessed episode interval:
 * exact session conversation, matching step index, valid usage counts,
 * strictly increasing execution index after the prior anchor, and unique
 * execution index across all observed inference rows.
 */
function validateWitnessedSlice(
  allRows: readonly DecodedRow[],
  slice: readonly DecodedInference[],
  sessionId: string,
  prevExecutionIdx: number | undefined,
): boolean {
  if (slice.length === 0) return false;
  let lastExe = prevExecutionIdx;
  for (const row of slice) {
    if (!row.counts?.present || !hasSessionOrigin(row, sessionId)) return false;
    const exe = row.origin.executionIdx;
    if (lastExe !== undefined && exe <= lastExe) return false;
    for (const other of allRows) {
      if (
        other.kind === "inference" &&
        other.idx !== row.idx &&
        other.origin?.executionIdx === exe
      ) return false;
    }
    lastExe = exe;
  }
  return true;
}

/**
 * Bind an ACP tool call to its exact originating LLM inference row (step_type = 15)
 * using the persisted MCP tool-call step (step_type = 132) and shared execution origin.
 */
function bindToolCall(
  rows: readonly DecodedRow[],
  sessionId: string,
  witness: { toolCallId: string; toolName?: string },
): { inference: DecodedInference & { origin: StepOrigin }; tool: DecodedToolCall & { origin: StepOrigin } } | undefined {
  let tool: DecodedToolCall | undefined;
  let toolPos = -1;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    if (row.kind !== "tool" || !row.ids.has(witness.toolCallId)) continue;
    if (tool) return undefined; // duplicate toolCallId is ambiguous
    tool = row;
    toolPos = i;
  }
  if (!tool?.toolName || !hasSessionOrigin(tool, sessionId)) return undefined;
  if (witness.toolName !== undefined && tool.toolName !== witness.toolName) return undefined;

  let inference: DecodedInference | undefined;
  for (let i = toolPos - 1; i >= 0; i--) {
    const row = rows[i]!;
    if (row.kind === "inference") {
      inference = row;
      break;
    }
  }
  if (!inference || !hasSessionOrigin(inference, sessionId)) return undefined;
  if (inference.origin.executionIdx !== tool.origin.executionIdx) return undefined;

  for (const row of rows) {
    if (
      row.kind === "inference" &&
      row.idx !== inference.idx &&
      row.origin?.executionIdx === inference.origin.executionIdx
    ) return undefined;
  }

  return { inference, tool };
}

function sumRows(rows: readonly DecodedInference[]): Counts {
  const sum = zeroSpend();
  for (const row of rows) {
    for (const key of counters) sum[key] += row.counts![key];
  }
  return sum;
}

function inferences(rows: readonly DecodedRow[] = []): DecodedInference[] {
  return rows.filter((row): row is DecodedInference => row.kind === "inference");
}

function observedCounters(counts: Counts): ReportedCounters {
  return reportedCounters(counts);
}

function numericOrNull(value: number | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function rawTerminal(acp: AcpPromptResult["usage"]) {
  return {
    inputTokens: numericOrNull(acp?.inputTokens), outputTokens: numericOrNull(acp?.outputTokens),
    cachedReadTokens: numericOrNull(acp?.cachedReadTokens), cachedWriteTokens: numericOrNull(acp?.cachedWriteTokens),
    thoughtTokens: numericOrNull(acp?.thoughtTokens), totalTokens: numericOrNull(acp?.totalTokens),
  };
}

/** One ACP prompt spans N Pi tool-use episodes plus one terminal episode. */
export class PromptUsage {
  private anchoredSteps = new Set<number>();
  // Occupancy for an exactly witnessed row whose usage scalars are unreadable.
  // Used only to check completeness, never as that row's spend or identity.
  private boundOccupancy = new Map<number, number>();
  private seenToolCallIds = new Set<string>();
  /**
   * Tool calls the tether answered itself inside agy's turn (result pages).
   * Their inference steps belong to no Pi tool call, so the next Pi boundary
   * carries them once.
   */
  private internalCalls: { toolCallId: string; toolName?: string }[] = [];

  internal(witness: HandoffWitness): void {
    if (witness.toolCallId) this.internalCalls.push({ toolCallId: witness.toolCallId, toolName: witness.toolName });
  }
  private unanchoredCalls: PendingWitness[] = [];
  private handoffs = 0;
  private lastExecutionIdx?: number;
  private terminalObserved = false;
  /** What this prompt is for; set once after `begin`. */
  purpose: UsageObservation["purpose"] = "prompt";
  private cursor?: number;
  private lastToolIdx?: number;

  private constructor(
    private readonly path: string | undefined,
    private readonly sessionId: string,
    private readonly version: string,
    private readonly baseline: number | undefined,
    private record: RecordUsageObservation | undefined,
    private readonly observed: Map<number, string>,
  ) {
    this.cursor = this.lastToolIdx = baseline;
  }

  /**
   * The prompt's interval is what the database holds after this sample. Any
   * step at or below the sample that no observer has recorded (committed
   * after an earlier observer's last read, or while its read failed) is
   * journaled once here as `between`: kept, charged to no Pi turn.
   */
  static begin(path: string, sessionId: string, version: string, record?: RecordUsageObservation,
    observed = new Map<number, string>(),
    /**
     * Set after an earlier observer on this conversation in this process: the
     * first baseline any of them read (`null` if that read failed). Steps above
     * it and at or below this sample that nobody recorded are journaled as
     * `between`; steps at or below it predate the process and are not its own.
     */
    firstBaseline?: number | null,
  ): PromptUsage {
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(sessionId))
      return new PromptUsage(undefined, sessionId, version, undefined, record, observed);
    const db = join(path, "conversations", `${sessionId}.db`);
    // The sample and the steps no observer recorded come from one read
    // snapshot: neither can see a commit the other misses.
    let earlierRows: DecodedRow[] | undefined;
    let cursor = readDatabase(db, connection => {
      connection.exec("BEGIN");
      try {
        const sampled = connection.prepare("SELECT coalesce(max(idx), -1) AS cursor FROM steps").get()?.cursor;
        if (firstBaseline !== undefined && record && typeof sampled === "number" && sampled >= 0) {
          const rows = decodeSteps(connection, firstBaseline ?? -1);
          if (!rows) return undefined;
          earlierRows = rows.filter(row => row.idx <= sampled);
        }
        return sampled;
      } finally {
        connection.exec("COMMIT");
      }
    });
    if (cursor === undefined) {
      try { lstatSync(db); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") cursor = -1;
      }
    }
    const baseline = typeof cursor === "number" && Number.isSafeInteger(cursor) ? cursor : undefined;
    if (earlierRows && baseline !== undefined) {
      const earlier = new PromptUsage(db, sessionId, version, undefined, record, observed);
      earlier.purpose = "between";
      earlier.recordUnrecorded(earlierRows, firstBaseline === null);
    }
    const usage = new PromptUsage(db, sessionId, version, baseline, record, observed);
    if (typeof firstBaseline === "number") usage.floor = firstBaseline;
    return usage;
  }

  /** Steps at or below this predate this process: an unbound read (unreadable sample) starts above it. */
  private floor?: number;

  /**
   * Journal every step before this prompt's sample that no observer recorded,
   * or recorded with different contents (counters that became readable),
   * charged to no turn.
   */
  private recordUnrecorded(rows: DecodedRow[], floorUnknown: boolean): void {
    if (!inferences(rows).some(row => this.observed.get(row.idx) !== stepSignature(row))) return;
    this.observe("retired", rows, { ...acpUsage(undefined), confidence: this.confidence(
      "step committed before this prompt began that no earlier observation recorded; charged to no Pi turn" +
      (floorUnknown ? "; the first observer's baseline was unreadable, so this step may predate this process" : "")) });
  }

  // With no baseline, the conversation is readable evidence but not a prompt
  // interval. The adapter leaves such observations unbound to a Pi turn.
  /** The step this prompt's interval starts after; undefined if the sample failed. */
  get baselineIdx(): number | undefined {
    return this.baseline;
  }

  private read() { return this.path ? readPromptSteps(this.path, this.baseline ?? this.floor ?? -1) : undefined; }

  private confidence(
    reason: string | null,
    reconciliation?: UsageConfidence["reconciliation"],
    basis: UsageConfidence["basis"] = "agy-step-db",
  ): UsageConfidence {
    const versionVerified = verifiedStepUsageVersions.has(this.version);
    const versionReason = versionVerified ? null : "agy version has not been verified against live ACP";
    return {
      basis, agyVersion: this.version, versionVerified,
      reason: [versionReason, this.uncertainty, reason].filter(Boolean).join("; ") || null,
      ...(reconciliation ? { reconciliation } : {}),
    };
  }

  /** Uncertainty inherited from an earlier prompt on this conversation, stated on every observation. */
  uncertainty?: string;
  private sawInference = false;

  /** Whether no step of this prompt was readable by the time it was retired. */
  get stepsUnseen(): boolean {
    return this.path !== undefined && !this.sawInference;
  }

  private observe(
    phase: UsageObservation["phase"], rows: DecodedRow[] | undefined, counts: Counts,
    contextTokens?: number, acp?: AcpPromptResult["usage"], unattached = false,
  ): Counts {
    if (this.record) {
      const updates: StepUsageRow[] = [];
      const signatures = new Map<number, string>();
      for (const { idx, timestamp, origin, counts: step } of inferences(rows)) {
        this.sawInference = true;
        const row = stepRow({ idx, timestamp, origin, counts: step });
        const signature = JSON.stringify(row);
        if (this.observed.get(idx) !== signature) {
          signatures.set(idx, signature);
          updates.push(row);
        }
      }
      if (phase === "retired" && this.terminalObserved && !updates.length) return counts;
      const observation = {
        conversationId: this.sessionId, baselineIdx: this.baseline ?? null,
        phase, purpose: this.purpose, databaseReadable: rows !== undefined,
        confidence: counts.confidence!, acpContextTokens: contextTokens ?? null,
        ...(phase === "terminal" ? { acpTerminalUsage: rawTerminal(acp) } : {}),
      };
      // Pi appends each step separately: confirm each one on its own, keep
      // going after a failure, and leave only unconfirmed rows to retry.
      const attempt = (stepRows: StepUsageRow[]) => {
        try {
          this.record!({ ...observation, rows: stepRows });
          return true;
        } catch (error) {
          logTransportFact(`Pi's journal did not record an agy usage step (${phase}, error code ${errorCode(error)}); it stays unrecorded until a later observation records it.`, { repeat: true });
          return false;
        }
      };
      if (unattached) {
        try {
          this.record({ ...observation, rows: [], unattached: true });
        } catch (error) {
          logTransportFact(`Pi's journal did not record an agy prompt terminal that reached no Pi message (error code ${errorCode(error)}).`, { repeat: true });
        }
      } else if (!updates.length) attempt([]);
      for (const row of updates)
        if (attempt([row])) this.observed.set(row.idx, signatures.get(row.idx)!);
    }
    return counts;
  }

  /** agy's ACP terminal for this prompt, held from the moment it arrives until something consumes it. */
  private receivedTerminal?: { usage: AcpPromptResult["usage"] };

  /**
   * Record that agy's prompt ended with these totals. A Pi message consumes
   * them through `terminal`; anything that ends this prompt otherwise (exit,
   * retirement, a failure that wins the race, a staged turn) journals them
   * once at `retired`, so received evidence is never dropped.
   */
  received(usage: AcpPromptResult["usage"]): void {
    if (this.terminalObserved) return;
    // Already finalized (an exit or retirement processed first): journal it now, once.
    if (this.finalRecord) {
      this.record = this.finalRecord;
      this.finalRecord = undefined;
      this.terminal(usage, undefined, true);
      this.record = undefined;
      return;
    }
    this.receivedTerminal = { usage };
  }

  /** The journal sink kept after `retired`, only for a terminal that arrives later. */
  private finalRecord?: RecordUsageObservation;

  retired(): void {
    if (!this.record) return;
    if (this.receivedTerminal && !this.terminalObserved) this.terminal(this.receivedTerminal.usage, undefined, true);
    this.observe("retired", this.read(), { ...acpUsage(undefined),
      confidence: this.confidence(this.terminalObserved ? "step became observable after ACP terminal"
        : "prompt retired without an observed ACP terminal") });
    if (!this.terminalObserved) this.finalRecord = this.record;
    this.record = undefined;
  }

  /**
   * Resolve all previously unanchored handoffs in exact order using their ACP
   * toolCallId witnesses. Never advances the cursor past an unanchored boundary.
   */
  private resolveUnanchored(rows: readonly DecodedRow[]): boolean {
    if (this.unanchoredCalls.length === 0) return true;
    if (!this.sessionId || this.cursor === undefined || this.lastToolIdx === undefined) return false;
    if (this.unanchoredCalls.some(call => call === null)) return false;

    let nextCursor = this.cursor;
    let nextToolIdx = this.lastToolIdx;
    let nextExecutionIdx = this.lastExecutionIdx;
    const anchored: number[] = [];
    for (const call of this.unanchoredCalls) {
      const bound = bindToolCall(rows, this.sessionId, call!);
      if (!bound || bound.inference.idx < nextCursor || bound.tool.idx <= nextToolIdx) return false;
      if (bound.inference.idx === nextCursor) {
        if (nextExecutionIdx !== undefined && bound.inference.origin.executionIdx !== nextExecutionIdx) return false;
      } else {
        if (bound.inference.idx <= nextToolIdx) return false;
        if (nextExecutionIdx !== undefined && bound.inference.origin.executionIdx <= nextExecutionIdx) return false;
      }
      nextCursor = bound.inference.idx;
      nextToolIdx = bound.tool.idx;
      nextExecutionIdx = bound.inference.origin.executionIdx;
      anchored.push(bound.inference.idx);
    }
    this.cursor = nextCursor;
    this.lastToolIdx = nextToolIdx;
    this.lastExecutionIdx = nextExecutionIdx;
    for (const idx of anchored) this.anchoredSteps.add(idx);
    this.unanchoredCalls = [];
    return true;
  }

  handoff(contextTokens?: number, witness?: HandoffWitness): Counts {
    this.handoffs++;
    const rows = this.read();
    const finish = (counts: Counts, reason: string | null, reconciliation?: UsageConfidence["reconciliation"]) =>
      this.observe("handoff", rows, { ...counts, confidence: this.confidence(reason, reconciliation) }, contextTokens);
    const unknown = (reason: string) => finish(acpUsage(undefined), reason);
    if (this.baseline === undefined || this.cursor === undefined || this.lastToolIdx === undefined ||
        !witness?.toolCallId || this.seenToolCallIds.has(witness.toolCallId)) {
      this.unanchoredCalls.push(null);
      return unknown("cannot identify this handoff's inference (missing baseline or unique ACP tool witness)");
    }

    this.seenToolCallIds.add(witness.toolCallId);
    const call = { toolCallId: witness.toolCallId, toolName: witness.toolName };
    if (!rows || !this.resolveUnanchored(rows)) {
      this.unanchoredCalls.push(call);
      return unknown(rows ? "previous handoff boundary is unresolved" : "step database unreadable");
    }

    const bound = bindToolCall(rows, this.sessionId, call);
    if (!bound || bound.inference.idx < this.cursor || bound.tool.idx <= this.lastToolIdx) {
      this.unanchoredCalls.push(call);
      return unknown("no unique ordered step for the ACP tool witness");
    }

    const { inference, tool } = bound;
    if (inference.idx === this.cursor) {
      if (!this.anchoredSteps.has(inference.idx) || this.lastExecutionIdx !== inference.origin.executionIdx) {
        this.unanchoredCalls.push(call);
        return unknown("same-step handoff is not anchored");
      }
      this.lastToolIdx = tool.idx;
      return contextTokens === undefined ? finish(zeroSpend(), null)
        : unknown("same-step handoff unexpectedly received a new ACP occupancy update");
    }

    if (inference.idx <= this.lastToolIdx ||
        (this.lastExecutionIdx !== undefined && inference.origin.executionIdx <= this.lastExecutionIdx)) {
      this.unanchoredCalls.push(call);
      return unknown("step execution does not follow the preceding handoff");
    }

    const previous = this.cursor;
    this.cursor = inference.idx;
    this.lastToolIdx = tool.idx;
    this.lastExecutionIdx = inference.origin.executionIdx;
    this.anchoredSteps.add(inference.idx);

    if (!inference.counts?.present) {
      if (contextTokens) this.boundOccupancy.set(inference.idx, contextTokens);
      return unknown("witnessed inference has no decodable counters");
    }
    const mismatch = inference.counts.totalTokens !== contextTokens;
    // Steps between the previous boundary and this one are carried here only
    // when each made a witnessed internal call (a result page): then they are
    // this turn's spend, counted once. Anything else stays a flagged gap.
    const between = inferences(rows).filter(row => row.idx > previous && row.idx < inference.idx);
    const internal = new Set(this.internalCalls.map(call => bindToolCall(rows, this.sessionId, call)?.inference.idx));
    const carried = between.length > 0 && between.every(row => internal.has(row.idx) && row.counts?.present);
    const gap = between.length > 0 && !carried;
    return finish(carried ? sumRows([...between, inference]) : inference.counts,
      [gap ? "additional inference rows are not attributed to this handoff" : null,
        mismatch ? "step total differs from available ACP context occupancy" : null].filter(Boolean).join("; ") || null,
      mismatch ? { contextTokens: { agyStep: inference.counts.totalTokens, acp: contextTokens ?? null } } : undefined);
  }

  /**
   * `unattached`: this terminal reaches no Pi message (a staged turn, or a
   * prompt retired with its result unread); its raw counters are journaled
   * once on their own.
   */
  terminal(usage: AcpPromptResult["usage"], contextTokens?: number, unattached = false): Counts {
    this.terminalObserved = true;
    const acp = acpUsage(usage);
    const rows = this.read();
    const finish = (counts: Counts, reason: string | null, reconciliation?: UsageConfidence["reconciliation"],
      basis?: UsageConfidence["basis"]) => this.observe("terminal", rows,
      { ...counts, confidence: this.confidence(reason, { ...reconciliation, acpTerminal: rawTerminal(usage) }, basis) }, contextTokens, usage, unattached);
    const unknown = (reason: string) => finish(acpUsage(undefined), reason);
    if (!rows || this.baseline === undefined || this.lastToolIdx === undefined || !this.resolveUnanchored(rows)) {
      const reason = !rows ? "step database unreadable" : "prompt or last handoff has no known step boundary";
      return !this.handoffs && acp.present ? finish(acp, reason, undefined, "agy-acp-terminal") : unknown(reason);
    }

    const all = inferences(rows);
    const tail = all.filter(row => row.idx > this.lastToolIdx!);
    const validTail = validateWitnessedSlice(rows, tail, this.sessionId, this.lastExecutionIdx);
    const latest = validTail ? tail.at(-1) : undefined;
    // The turn can end right after the last step made an internal result-page
    // call the tether answered (a quota stop, say) with no later step. That
    // step is still this turn's witnessed spend; what followed is unknown.
    const after = latest ? rows.filter(row => row.kind === "tool" && row.idx > latest.idx) : [];
    const endedOnInternalCall = after.length > 0 && after.every(row => this.internalCalls.some(call => {
      const bound = bindToolCall(rows, this.sessionId, call);
      return bound?.tool.idx === row.idx && bound.inference.idx === latest!.idx;
    }));
    if (!latest || (after.length > 0 && !endedOnInternalCall)) {
      const reason = "no attributable terminal step interval";
      return !this.handoffs && acp.present ? finish(acp, reason, undefined, "agy-acp-terminal") : unknown(reason);
    }

    // ACP terminal totals are cumulative. Preserve the DB episode even if the
    // prompt-wide sum disagrees; never allocate a cumulative total to a suffix.
    const readable = all.filter(row => row.counts?.present);
    const total = sumRows(readable);
    const unreadableOccupancy = all.reduce((n, row) => n + (row.counts?.present ? 0 : this.boundOccupancy.get(row.idx) ?? 0), 0);
    const incomplete = all.some(row => !hasSessionOrigin(row, this.sessionId) ||
      (!row.counts?.present && !this.boundOccupancy.has(row.idx)));
    // Compare only what agy reported; an omitted counter is unknown, not 0.
    const reported = counters.filter(key => !acp.missing?.includes(key));
    const mismatchedCounters = !acp.present ||
      (reported.includes("totalTokens") && total.totalTokens + unreadableOccupancy !== acp.totalTokens) ||
      reported.some(key => unreadableOccupancy ? total[key] > acp[key] : total[key] !== acp[key]);
    let previousExecution = this.lastExecutionIdx;
    const gapAfterUnreadable = unreadableOccupancy && tail.some(row => {
      const gap = previousExecution !== undefined && row.origin!.executionIdx !== previousExecution + 1;
      previousExecution = row.origin!.executionIdx;
      return gap;
    });
    const promptMismatch = incomplete || mismatchedCounters || gapAfterUnreadable;
    const contextMismatch = contextTokens !== latest.counts!.totalTokens;
    const reconciliation = promptMismatch || contextMismatch ? {
      ...(promptMismatch ? { prompt: { agyStep: observedCounters(total),
        acp: acp.present ? observedCounters(acp) : null, unreadableOccupancy } } : {}),
      ...(contextMismatch ? { contextTokens: { agyStep: latest.counts!.totalTokens, acp: contextTokens ?? null } } : {}),
    } : undefined;
    const reason = [promptMismatch ? "step database and ACP prompt totals did not reconcile" : null,
      contextMismatch ? "terminal step differs from available ACP context occupancy" : null,
      endedOnInternalCall ? "agy's turn ended after a call the tether answered itself (a result page or a repeated call) with no later step; any spend after it is unknown" : null].filter(Boolean).join("; ") || null;
    // A terminal without input, output and total is not a whole-turn figure:
    // the readable step database is, and the terminal stays in reconciliation.
    const acpWhole = acp.present && !acp.notes?.length &&
      !(["input", "output", "totalTokens"] as const).some(key => acp.missing?.includes(key));
    // Whichever figure is used, a turn that ended on such a call is marked as one.
    const counted = !this.handoffs && acpWhole ? finish(acp, reason, reconciliation, "agy-acp-terminal")
      : finish(sumRows(tail), reason, reconciliation);
    return endedOnInternalCall ? { ...counted, endsOnCall: true } : counted;
  }
}
