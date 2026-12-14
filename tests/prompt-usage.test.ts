import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { acpArgsMatch } from "../src/cli-process.js";
import { createEventBridge } from "../src/event-bridge.js";
import { PromptUsage, type HandoffWitness, type UsageObservation } from "../src/prompt-usage.js";
import recording from "./fixtures/agy-1.5.16-usage.json";
import parallelRecording from "./fixtures/agy-parallel-usage.json";
import { pbOrigin as origin, pbInference as inferenceRow, pbTool as toolRow } from "./fixtures/usage-witness.js";

const id = "54321000-0000-4000-a000-000000000001";
const foreignId = "54321000-0000-4000-a000-000000000002";
const model = {
  id: "gemini-4-hydrogen", provider: "pi-agy-tether",
  cost: { input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 0 },
} as any;
const counters = {
  input: "inputTokens", output: "outputTokens", cacheWrite: "cachedWriteTokens",
  cacheRead: "cachedReadTokens", reasoning: "thoughtTokens", totalTokens: "totalTokens",
} as const;

type ParallelCase = (typeof parallelRecording.cases)[keyof typeof parallelRecording.cases];

const pbInference = (idx: number, execution: number, usageHex: string, conversation = id) =>
  inferenceRow(idx, execution, usageHex, conversation);
const pbTool = (idx: number, execution: number, toolCallId: string, toolName = "mcp_pi_read", conversation = id) =>
  toolRow(idx, execution, toolCallId, toolName, conversation);

function withStepsDb<T>(baselineIndex: number, fn: (dir: string, db: DatabaseSync) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "agy-spend-fixture-"));
  mkdirSync(join(dir, "conversations"));
  const db = new DatabaseSync(join(dir, "conversations", `${id}.db`));
  try {
    db.exec("CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB)");
    db.prepare("INSERT INTO steps VALUES(?, 15, ?)").run(baselineIndex, Buffer.from([]));
    return fn(dir, db);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

it("exports otherwise unattributed rows once, then captures a late row at retirement", () => {
  const { baselineIndex, steps: [a, b] } = parallelRecording.cases["1.5.23_parallel3"];
  withStepsDb(baselineIndex, (dir, db) => {
    const observations: UsageObservation[] = [];
    const p = PromptUsage.begin(dir, id, "1.5.25", o => observations.push(o));
    const insert = db.prepare("INSERT INTO steps VALUES(?, 15, ?)");
    insert.run(a!.idx, pbInference(a!.idx, 1, a!.metadataHex));
    expect(p.handoff()).toMatchObject({ present: false }); // no exact tool witness
    expect(p.handoff()).toMatchObject({ present: false }); // retry reads the same row
    insert.run(b!.idx, pbInference(b!.idx, 2, b!.metadataHex));
    p.retired();
    p.retired();
    expect(observations.map(o => [o.phase, o.confidence.versionVerified, o.rows.map(r => [r.idx, r.input])]))
      .toEqual([["handoff", false, [[a!.idx, a!.counts.input]]], ["handoff", false, []],
        ["retired", false, [[b!.idx, b!.counts.input]]]]);
  });
});

describe("one journal append per step", () => {
  const { baselineIndex, steps: [a, b] } = parallelRecording.cases["1.5.23_parallel3"];
  // A recorder that fails the listed attempts (1-based) and keeps the rest.
  const run = (failing: number[], phases: (p: PromptUsage) => void) => withStepsDb(baselineIndex, (dir, db) => {
    const accepted: [string, number[]][] = [];
    let attempt = 0;
    const p = PromptUsage.begin(dir, id, "1.5.25", o => {
      if (failing.includes(++attempt)) throw Object.assign(new Error("EISDIR: open '/private/path'"), { code: "EISDIR" });
      accepted.push([o.phase, o.rows.map(r => r.idx)]);
    });
    const insert = db.prepare("INSERT INTO steps VALUES(?, 15, ?)");
    insert.run(a!.idx, pbInference(a!.idx, 1, a!.metadataHex));
    insert.run(b!.idx, pbInference(b!.idx, 2, b!.metadataHex));
    phases(p);
    return accepted;
  });

  it("retries only the step whose append failed after a sibling succeeded, never the durable one", () => {
    expect(run([2], p => { p.handoff(); p.retired(); })).toEqual([["handoff", [a!.idx]], ["retired", [b!.idx]]]);
  });

  it("still attempts later steps when an earlier append fails at the final checkpoint", () => {
    expect(run([1], p => { expect(() => p.retired()).not.toThrow(); })).toEqual([["retired", [b!.idx]]]);
  });

  it("logs a failed append by error code only", () => {
    run([1], p => p.retired());
    const log = readFileSync(join(process.env.PI_AGY_TETHER_HOME!, "transport.log"), "utf8");
    expect(log).toMatch(/did not record an agy usage step \(retired, error code EISDIR\)/);
    expect(log).not.toContain("/private/path");
  });
});

describe("partial ACP terminal against a readable step database", () => {
  // One recorded 1.5.23 inference, no tool handoff.
  const step = { idx: 5, hex: "4a0710800e18704830", counts: { input: 1792, output: 112, cacheRead: 0, cacheWrite: 0, reasoning: 48, totalTokens: 1904 } };
  const terminalFor = (usage: object) => withStepsDb(3, (dir, db) => {
    const prompt = PromptUsage.begin(dir, id, "1.5.30", () => {});
    db.prepare("INSERT INTO steps VALUES(?, 15, ?)").run(step.idx, pbInference(step.idx, 1, step.hex));
    return prompt.terminal(usage as any, step.counts.totalTokens);
  });

  it("keeps the step rows when the terminal lacks input, output or total", () => {
    const result = terminalFor({ inputTokens: 1792 });
    expect(result).toMatchObject({ ...step.counts, present: true });
    expect(result.confidence?.basis).not.toBe("agy-acp-terminal");
  });

  it("keeps omitted counters null, not 0, in a mismatch's reconciliation record", () => {
    const result = terminalFor({ inputTokens: 1792, outputTokens: 112, totalTokens: 1999 });
    expect(result.confidence?.reason).toMatch(/did not reconcile/);
    expect(result.confidence?.reconciliation?.prompt?.acp).toMatchObject({
      input: 1792, output: 112, totalTokens: 1999, cacheRead: null, cacheWrite: null, reasoning: null,
    });
  });

  it("does not call a counter agy omitted a mismatch", () => {
    const result = terminalFor({ inputTokens: 1792, outputTokens: 112, cachedReadTokens: 0, cachedWriteTokens: 0, totalTokens: 1904 });
    expect(result.confidence?.basis).toBe("agy-acp-terminal");
    expect(result.confidence?.reason ?? "").not.toMatch(/did not reconcile/);
    expect(result.missing).toEqual(["reasoning"]);
  });
});

it("salvages unreadable-baseline evidence unbound without emitting already observed conversation rows twice", () => {
  const { baselineIndex, steps: [a, b] } = parallelRecording.cases["1.5.23_parallel3"];
  withStepsDb(baselineIndex, (dir, db) => {
    const observations: UsageObservation[] = [];
    const observed = new Map<number, string>();
    const record = (event: UsageObservation) => observations.push(event);
    const first = PromptUsage.begin(dir, id, "1.5.25", record, observed);
    const bytes = pbInference(a!.idx, 1, a!.metadataHex);
    db.prepare("INSERT INTO steps VALUES(?, 15, ?)").run(a!.idx, bytes);
    first.terminal(undefined);
    first.retired();
    db.exec("DROP TABLE steps");
    const unbound = PromptUsage.begin(dir, id, "1.5.25", record, observed);
    db.exec("CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB)");
    const insert = db.prepare("INSERT INTO steps VALUES(?, 15, ?)");
    insert.run(a!.idx, bytes);
    insert.run(b!.idx, pbInference(b!.idx, 2, b!.metadataHex));
    expect(unbound.terminal(undefined).present).toBe(false);
    expect(observations.map(o => [o.baselineIdx, o.rows.map(r => r.idx)]))
      .toEqual([[baselineIndex, [a!.idx]], [null, [b!.idx]]]);
  });
});

function replayParallelCase(
  c: ParallelCase,
  opts?: {
    version?: string;
    overrideUpdate?: (epIndex: number, update: any) => any;
    overrideWitness?: (epIndex: number, witness: HandoffWitness) => HandoffWitness | undefined;
    corruptStepIdx?: number;
    delayStepIdx?: number;
    delayToolAtEpisode?: number;
    releaseToolBeforeEpisode?: number;
    skipInsertAt?: Set<number>;
    overrideTerminalUsage?: (u: any) => any;
  },
) {
  return withStepsDb(c.baselineIndex, (dir, db) => {
    const insert = db.prepare("INSERT INTO steps VALUES(?, ?, ?)");
    const stepByIdx = new Map(c.steps.map(s => [s.idx, s]));
    const execByStepIdx = new Map(c.steps.map((s, idx) => [s.idx, idx + 1]));
    const delayedSteps: Array<{ idx: number; stepType: number; metadata: Buffer; releaseAt?: number }> = [];
    const prompt = PromptUsage.begin(dir, id, opts?.version ?? c.version);
    const episodes: ReturnType<ReturnType<typeof createEventBridge>["getOutput"]>["usage"][] = [];

    let currentStepIdx = c.baselineIndex;
    let currentExec = 0;
    let toolOffset = 0;

    for (const [i, ep] of c.episodes.entries()) {
      // Flush any previously delayed rows whose release condition is met.
      for (let j = delayedSteps.length - 1; j >= 0; j--) {
        const prev = delayedSteps[j]!;
        const ready = prev.releaseAt !== undefined ? i >= prev.releaseAt : ep.stepIdx !== null;
        if (ready) {
          insert.run(prev.idx, prev.stepType, prev.metadata);
          delayedSteps.splice(j, 1);
        }
      }
      if (ep.stepIdx !== null) {
        currentStepIdx = ep.stepIdx;
        currentExec = execByStepIdx.get(ep.stepIdx)!;
        toolOffset = 0;
        if (!opts?.skipInsertAt?.has(ep.stepIdx)) {
          const step = stepByIdx.get(ep.stepIdx)!;
          if (opts?.delayStepIdx === ep.stepIdx) {
            delayedSteps.push({
              idx: step.idx,
              stepType: 15,
              metadata: pbInference(step.idx, currentExec, step.metadataHex),
            });
          } else if (opts?.corruptStepIdx === ep.stepIdx) {
            // Keep valid origin (field 20) while corrupting usage (missing field 9).
            insert.run(step.idx, 15, Buffer.concat([origin(step.idx, currentExec, id), Buffer.from([0x08, 0x01])]));
          } else {
            insert.run(step.idx, 15, pbInference(step.idx, currentExec, step.metadataHex));
          }
        }
      }
      const bridge = createEventBridge({ push() {} }, model);
      const rawUpdate = ep.update?.params?.update;
      const effectiveUpdate = opts?.overrideUpdate ? opts.overrideUpdate(i, rawUpdate) : rawUpdate;
      if (effectiveUpdate) bridge.handleUpdate(effectiveUpdate);
      if (ep.kind === "handoff") {
        toolOffset++;
        const toolIdx = currentStepIdx + toolOffset;
        const callId = `call_${i}`;
        const toolRow = {
          idx: toolIdx,
          stepType: 132,
          metadata: pbTool(toolIdx, currentExec, callId, "mcp_pi_read"),
        };
        if (opts?.delayToolAtEpisode === i) {
          delayedSteps.push({ ...toolRow, releaseAt: opts.releaseToolBeforeEpisode });
        } else if (opts?.delayStepIdx === currentStepIdx && ep.stepIdx !== null) {
          delayedSteps.push(toolRow);
        } else if (!opts?.skipInsertAt?.has(currentStepIdx)) {
          insert.run(toolRow.idx, toolRow.stepType, toolRow.metadata);
        }
        const defaultWitness: HandoffWitness = { toolCallId: callId, toolName: "mcp_pi_read" };
        const effectiveWitness = opts?.overrideWitness ? opts.overrideWitness(i, defaultWitness) : defaultWitness;
        bridge.applyUsage(prompt.handoff(bridge.contextTokens(), effectiveWitness));
        bridge.pushToolCall({ id: String(i), name: "read", arguments: {} });
      } else {
        const term = opts?.overrideTerminalUsage
          ? { ...c.terminal.result, usage: opts.overrideTerminalUsage(c.terminal.result.usage) }
          : c.terminal.result;
        bridge.applyResult(term, prompt.terminal(term.usage, bridge.contextTokens()));
      }
      episodes.push(bridge.getOutput().usage);
    }
    return episodes;
  });
}

it("attributes recorded handoffs before MCP resumes and reconciles the ACP terminal without double counting", () => {
  withStepsDb(recording.baselineIndex, (dir, db) => {
    const insert = db.prepare("INSERT INTO steps VALUES(?, ?, ?)");
    const prompt = PromptUsage.begin(dir, id, "1.5.16");
    const terminal = recording.frames.at(-1)!.result!;
    const usage = recording.steps.map(({ idx, field9Hex }, i) => {
      const fields = Buffer.from(field9Hex, "hex");
      const usageHex = Buffer.concat([Buffer.from([0x4a, fields.length]), fields]).toString("hex");
      insert.run(idx, 15, pbInference(idx, i + 1, usageHex));
      const bridge = createEventBridge({ push() {} }, model);
      const update = recording.frames[i].params!.update;
      bridge.handleUpdate(update);
      if (i < recording.steps.length - 1) {
        const toolCallId = `recorded_${i}`;
        insert.run(idx + 1, 132, pbTool(idx + 1, i + 1, toolCallId));
        bridge.applyUsage(prompt.handoff(bridge.contextTokens(), { toolCallId, toolName: "mcp_pi_read" }));
        bridge.pushToolCall({ id: String(i), name: "read", arguments: {} });
      } else bridge.applyResult(terminal, prompt.terminal(terminal.usage, bridge.contextTokens()));
      const actual = bridge.getOutput().usage;
      expect(actual.totalTokens).toBe(update.used);
      expect(actual.input).toBeGreaterThan(0);
      expect(actual.output).toBeGreaterThan(0);
      expect(actual.cost).toMatchObject({ basis: "list-price-estimate", totalFromProvider: false });
      return actual;
    });
    expect(usage.map(u => [u.input, u.output, u.cacheRead])).toEqual([
      [2287, 98, 17021], [2244, 57, 17259], [2203, 36, 17454],
    ]);
    for (const [piKey, acpKey] of [
      ["input", "inputTokens"], ["output", "outputTokens"], ["cacheRead", "cachedReadTokens"],
      ["cacheWrite", "cachedWriteTokens"], ["reasoning", "thoughtTokens"],
    ] as const) expect(usage.reduce((n, u) => n + u[piKey]!, 0)).toBe(terminal.usage[acpKey]);
    expect(PromptUsage.begin(dir, id, "future").handoff(19406).present).toBe(false);
    const missing = PromptUsage.begin(dir, id, "1.5.16");
    expect(missing.handoff(19406).present).toBe(false);
    expect(missing.terminal(terminal.usage).present).toBe(false);
  });
});

describe("parallel multi-tool steps and exact cursor resync", () => {
  it.each(Object.keys(parallelRecording.cases) as (keyof typeof parallelRecording.cases)[])(
    "attributes same-step parallel handoffs as zero new spend and reconciles exactly (%s)",
    caseName => {
      const c = parallelRecording.cases[caseName];
      const stepByIdx = new Map(c.steps.map(s => [s.idx, s]));
      const episodes = replayParallelCase(c);
      expect(episodes).toHaveLength(c.episodes.length);

      for (const [i, ep] of c.episodes.entries()) {
        const actual = episodes[i]!;
        if (ep.stepIdx === null) {
          expect(actual).toMatchObject({
            availability: "reported",
            input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, basis: "list-price-estimate" },
          });
        } else {
          const expected = stepByIdx.get(ep.stepIdx)!.counts;
          expect(actual).toMatchObject({ availability: "reported", ...expected });
          expect(actual.totalTokens).toBe(ep.update!.params.update.used);
        }
      }

      for (const [piKey, acpKey] of Object.entries(counters)) {
        const sum = episodes.reduce((n, u) => n + (u as unknown as Record<string, number>)[piKey]!, 0);
        expect(sum).toBe(c.terminal.result.usage[acpKey]);
      }
    },
  );

  it("isolates a single mismatched contextTokens without poisoning later episodes or terminal", () => {
    const c = parallelRecording.cases["1.5.23_mixed10"];
    const stepByIdx = new Map(c.steps.map(s => [s.idx, s]));
    // Corrupt usage_update on episode index 1 (step 11, which also has a same-step handoff at index 2).
    const episodes = replayParallelCase(c, {
      overrideUpdate: (i, u) => (i === 1 ? { ...u, used: u.used + 77 } : u),
    });

    const step = stepByIdx.get(c.episodes[1]!.stepIdx!)!.counts;
    expect(episodes[1]).toMatchObject({ ...step, availability: "reported", totalTokens: step.totalTokens + 77,
      transport: { totalTokens: step.totalTokens, reconciliation: {
        contextTokens: { agyStep: step.totalTokens, acp: step.totalTokens + 77 },
      } } });
    // Every other episode — including episode 0, same-step episode 2, all later episodes, and terminal — reports exact spend.
    for (const [i, ep] of c.episodes.entries()) {
      if (i === 1) continue;
      if (ep.stepIdx === null) {
        expect(episodes[i]).toMatchObject({ availability: "reported", input: 0, output: 0, totalTokens: 0 });
      } else {
        expect(episodes[i]).toMatchObject({ availability: "reported", ...stepByIdx.get(ep.stepIdx)!.counts });
      }
    }
    for (const [piKey, acpKey] of Object.entries(counters)) {
      const sum = episodes.reduce((n, u) => n + (piKey === "totalTokens"
        ? (u as unknown as { transport: { totalTokens: number } }).transport.totalTokens
        : (u as unknown as Record<string, number>)[piKey]!), 0);
      expect(sum).toBe(c.terminal.result.usage[acpKey]);
    }
  });

  it("isolates a missing usage_update when a new DB step exists and resyncs on later episodes", () => {
    const c = parallelRecording.cases["1.5.23_mixed10"];
    const stepByIdx = new Map(c.steps.map(s => [s.idx, s]));
    // Drop usage_update on episode index 3 (step 14).
    const episodes = replayParallelCase(c, {
      overrideUpdate: (i, u) => (i === 3 ? undefined : u),
    });
    const step = stepByIdx.get(c.episodes[3]!.stepIdx!)!.counts;
    expect(episodes[3]).toMatchObject({ availability: "reported", ...step, transport: {
      reconciliation: { contextTokens: { agyStep: step.totalTokens, acp: null } },
    } });
    for (const [i, ep] of c.episodes.entries()) {
      if (i === 3) continue;
      if (ep.stepIdx === null) {
        expect(episodes[i]).toMatchObject({ availability: "reported", input: 0, output: 0, totalTokens: 0 });
      } else {
        expect(episodes[i]).toMatchObject({ availability: "reported", ...stepByIdx.get(ep.stepIdx)!.counts });
      }
    }
  });

  it("isolates a corrupt step protobuf row without poisoning same-step handoffs, later episodes, or terminal", () => {
    const c = parallelRecording.cases["1.5.23_mixed10"];
    const stepByIdx = new Map(c.steps.map(s => [s.idx, s]));
    // Corrupt step idx 11 (episode 1, followed by same-step handoff at episode 2 and clean step 14 at episode 3).
    const episodes = replayParallelCase(c, { corruptStepIdx: 11 });
    expect(episodes[1]).toMatchObject({ availability: "unavailable", input: null });
    expect(episodes[2]).toMatchObject({ availability: "reported", input: 0, output: 0, totalTokens: 0 });
    for (const [i, ep] of c.episodes.entries()) {
      if (i === 1) continue;
      if (ep.stepIdx === null) {
        expect(episodes[i]).toMatchObject({ availability: "reported", input: 0, output: 0, totalTokens: 0 });
      } else {
        expect(episodes[i]).toMatchObject({ availability: "reported", ...stepByIdx.get(ep.stepIdx)!.counts });
      }
    }
  });

  it("resyncs exactly after a delayed DB flush on a single handoff", () => {
    const c = parallelRecording.cases["1.5.23_mixed10"];
    const stepByIdx = new Map(c.steps.map(s => [s.idx, s]));
    // Delay step idx 17 (episode 5, followed directly by step 19 at episode 6) so DB has 0 new rows at ep 5,
    // then both step 17 and step 19 are visible at ep 6.
    const episodes = replayParallelCase(c, { delayStepIdx: 17 });
    expect(episodes[5]).toMatchObject({ availability: "unavailable", input: null });
    for (const [i, ep] of c.episodes.entries()) {
      if (i === 5) continue;
      if (ep.stepIdx === null) {
        expect(episodes[i]).toMatchObject({ availability: "reported", input: 0, output: 0, totalTokens: 0 });
      } else {
        expect(episodes[i]).toMatchObject({ availability: "reported", ...stepByIdx.get(ep.stepIdx)!.counts });
      }
    }
  });

  it("fails closed without guessing when an unanchored gap is ambiguous, then resyncs on the next clean step", () => {
    const c = parallelRecording.cases["1.5.23_mixed10"];
    const stepByIdx = new Map(c.steps.map(s => [s.idx, s]));
    // Delay step 17 and keep episode 5's tool witness delayed past episode 6 so episode 6
    // cannot safely resolve episode 5, then release the witness before episode 7.
    const episodes = replayParallelCase(c, {
      delayStepIdx: 17,
      delayToolAtEpisode: 5,
      releaseToolBeforeEpisode: 7,
    });
    expect(episodes[5]).toMatchObject({ availability: "unavailable", input: null });
    expect(episodes[6]).toMatchObject({ availability: "unavailable", input: null });
    for (let i = 7; i < c.episodes.length; i++) {
      const ep = c.episodes[i]!;
      if (ep.stepIdx === null) {
        expect(episodes[i]).toMatchObject({ availability: "reported", input: 0, output: 0, totalTokens: 0 });
      } else {
        expect(episodes[i]).toMatchObject({ availability: "reported", ...stepByIdx.get(ep.stepIdx)!.counts });
      }
    }
  });

  it("keeps witnessed usage on an unverified build and never fabricates it when the row is absent", () => {
    const c = parallelRecording.cases["1.5.23_parallel3"];
    const unverified = replayParallelCase(c, { version: "1.5.25" });
    expect(unverified[0]).toMatchObject({ availability: "reported", ...c.steps[0]!.counts });
    for (const u of unverified) expect(u).toMatchObject({ transport: { versionVerified: false } });

    // First handoff with no usage_update and no DB step row must be unavailable, not zero spend.
    withStepsDb(c.baselineIndex, dir => {
      const prompt = PromptUsage.begin(dir, id, "1.5.23");
      expect(prompt.handoff(undefined).present).toBe(false);
    });

    // After an unanchored failure (e.g. delayed DB flush on step 2), a follow-up handoff with
    // no usage_update and still 0 new DB rows must stay unavailable rather than fabricating zero.
    const [step1, step2] = c.steps;
    withStepsDb(c.baselineIndex, (dir, db) => {
      const prompt = PromptUsage.begin(dir, id, "1.5.23");
      const insert = db.prepare("INSERT INTO steps VALUES(?, ?, ?)");
      insert.run(step1!.idx, 15, pbInference(step1!.idx, 1, step1!.metadataHex));
      insert.run(step1!.idx + 1, 132, pbTool(step1!.idx + 1, 1, "setup"));
      expect(prompt.handoff(step1!.counts.totalTokens, { toolCallId: "setup", toolName: "mcp_pi_read" }).present).toBe(true);
      expect(prompt.handoff(step2!.counts.totalTokens).present).toBe(false); // unanchored (step2 not flushed yet)
      expect(prompt.handoff(undefined).present).toBe(false); // must NOT fabricate zero while unanchored
    });
  });

  it("keeps terminal counts and identifies missing occupancy or contradictory ACP totals", () => {
    const c = parallelRecording.cases["1.5.23_mixed10"];
    const terminal = c.steps.at(-1)!.counts;
    const noTermUpdate = replayParallelCase(c, {
      overrideUpdate: (i, u) => i === c.episodes.length - 1 ? undefined : u,
    });
    expect(noTermUpdate.at(-1)).toMatchObject({ availability: "reported", ...terminal, transport: {
      reconciliation: { contextTokens: { agyStep: terminal.totalTokens, acp: null } },
    } });
    const badTerm = replayParallelCase(c, {
      overrideTerminalUsage: u => ({ ...u, inputTokens: u.inputTokens + 99, totalTokens: u.totalTokens + 99 }),
    });
    expect(badTerm.at(-1)).toMatchObject({ availability: "reported", ...terminal, transport: {
      reconciliation: { prompt: { agyStep: { totalTokens: c.terminal.result.usage.totalTokens },
        acp: { totalTokens: c.terminal.result.usage.totalTokens + 99 } } },
    } });
  });

  it("resyncs terminal directly after a delayed DB flush on the final handoff", () => {
    const c = parallelRecording.cases["1.5.23_mixed10"];
    const stepByIdx = new Map(c.steps.map(s => [s.idx, s]));
    // Delay the final handoff step (idx 25, episode 10); both 25 and terminal 27 are present at terminal (episode 11).
    const episodes = replayParallelCase(c, { delayStepIdx: 25 });
    expect(episodes[10]).toMatchObject({ availability: "unavailable", input: null });
    expect(episodes[11]).toMatchObject({
      availability: "reported",
      ...stepByIdx.get(27)!.counts,
    });
  });

  it("recovers after a transient DB read failure on a same-step handoff when the next handoff has one exact row", () => {
    const c = parallelRecording.cases["1.5.23_parallel3"];
    const [step1, step2] = c.steps;
    withStepsDb(c.baselineIndex, (dir, db) => {
      const insert = db.prepare("INSERT INTO steps VALUES(?, ?, ?)");
      const prompt = PromptUsage.begin(dir, id, "1.5.23");
      insert.run(step1!.idx, 15, pbInference(step1!.idx, 1, step1!.metadataHex));
      insert.run(step1!.idx + 1, 132, pbTool(step1!.idx + 1, 1, "call_1"));
      expect(prompt.handoff(step1!.counts.totalTokens, { toolCallId: "call_1", toolName: "mcp_pi_read" }))
        .toMatchObject({ present: true, ...step1!.counts });

      // Simulate transient DB unavailability on same-step handoff 2.
      db.exec("DROP TABLE steps");
      expect(prompt.handoff(undefined, { toolCallId: "call_2", toolName: "mcp_pi_read" }).present).toBe(false);

      db.exec("CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB)");
      const reinsert = db.prepare("INSERT INTO steps VALUES(?, ?, ?)");
      reinsert.run(c.baselineIndex, 15, Buffer.from([]));
      reinsert.run(step1!.idx, 15, pbInference(step1!.idx, 1, step1!.metadataHex));
      reinsert.run(step1!.idx + 1, 132, pbTool(step1!.idx + 1, 1, "call_1"));
      reinsert.run(step1!.idx + 2, 132, pbTool(step1!.idx + 2, 1, "call_2"));
      reinsert.run(step2!.idx, 15, pbInference(step2!.idx, 2, step2!.metadataHex));

      // Terminal resolves call_2 to step1 and verifies step2 cleanly.
      expect(prompt.terminal(c.terminal.result.usage, step2!.counts.totalTokens)).toMatchObject({
        present: true,
        ...step2!.counts,
      });
    });
  });

  it("refuses to guess when an unanchored expected token count matches more than one earlier row", () => {
    const c = parallelRecording.cases["1.5.23_mixed10"];
    const [s0, s1, s2, s3] = c.steps;
    withStepsDb(c.baselineIndex, (dir, db) => {
      const insert = db.prepare("INSERT INTO steps VALUES(?, ?, ?)");
      const prompt = PromptUsage.begin(dir, id, "1.5.23");
      insert.run(s0!.idx, 15, pbInference(s0!.idx, 1, s0!.metadataHex));
      insert.run(s0!.idx + 1, 132, pbTool(s0!.idx + 1, 1, "call_0"));
      expect(prompt.handoff(s0!.counts.totalTokens, { toolCallId: "call_0", toolName: "mcp_pi_read" }))
        .toMatchObject({ present: true, ...s0!.counts });

      // Handoff 2 misses its row (delayed) and the update's occupancy is wrong.
      expect(prompt.handoff(s1!.counts.totalTokens + 1, { toolCallId: "call_1", toolName: "mcp_pi_read" }).present).toBe(false);

      // Before handoff 3, TWO prior rows exist with identical totalTokens === s1.totalTokens, plus s2 + call_2,
      // while call_1's tool witness is still missing -> refuses to guess on handoff 3.
      insert.run(s1!.idx, 15, pbInference(s1!.idx, 2, s1!.metadataHex));
      insert.run(s1!.idx + 1, 15, pbInference(s1!.idx + 1, 3, s1!.metadataHex));
      insert.run(s2!.idx, 15, pbInference(s2!.idx, 4, s2!.metadataHex));
      insert.run(s2!.idx + 1, 132, pbTool(s2!.idx + 1, 4, "call_2"));
      expect(prompt.handoff(s2!.counts.totalTokens, { toolCallId: "call_2", toolName: "mcp_pi_read" }).present).toBe(false);

      // Once call_1's exact witness row arrives binding it to s1.idx + 1 (execution 3), next step (s3) resyncs cleanly.
      insert.run(s1!.idx + 2, 132, pbTool(s1!.idx + 2, 3, "call_1"));
      insert.run(s3!.idx, 15, pbInference(s3!.idx, 5, s3!.metadataHex));
      insert.run(s3!.idx + 1, 132, pbTool(s3!.idx + 1, 5, "call_3"));
      expect(prompt.handoff(s3!.counts.totalTokens, { toolCallId: "call_3", toolName: "mcp_pi_read" }))
        .toMatchObject({ present: true, ...s3!.counts });
    });
  });

  it("keeps the no-witness path honest (unavailable) on parallel same-step calls and unanchored gaps", () => {
    const c = parallelRecording.cases["1.5.23_parallel3"];
    // Missing toolCallId on the production witness path must never fabricate zero spend or guess across gaps.
    const noId = replayParallelCase(c, {
      overrideWitness: (_i, w) => ({ toolCallId: undefined, toolName: w.toolName }),
    });
    for (const u of noId) expect(u).toMatchObject({ availability: "unavailable", input: null });

    // After a witnessed first call, even real parallel siblings with no passed
    // witness stay unavailable. No-witness calls cannot advance the boundary.
    const unwitnessed = replayParallelCase(c, { overrideWitness: (i, w) => i === 0 ? w : undefined });
    expect(unwitnessed[0]).toMatchObject({ availability: "reported", ...c.steps[0]!.counts });
    expect(unwitnessed[1]).toMatchObject({ availability: "unavailable", input: null });
    expect(unwitnessed[2]).toMatchObject({ availability: "unavailable", input: null });
    expect(unwitnessed[3]).toMatchObject({ availability: "unavailable", input: null });
  });

  it("validates conversation and execution for every row in handoff and terminal intervals", () => {
    const c = parallelRecording.cases["1.5.23_parallel3"];
    const [step1, step2] = c.steps;
    const mkUsage = (input: number, output: number) =>
      Buffer.from([0x4a, 4, 0x10, input, 0x18, output]).toString("hex");

    // Foreign rows remain evidence; only the exact tool witness is attributable.
    withStepsDb(c.baselineIndex, (dir, db) => {
      const insert = db.prepare("INSERT INTO steps VALUES(?, ?, ?)");
      const prompt = PromptUsage.begin(dir, id, "1.5.23");
      insert.run(2, 15, pbInference(2, 1, mkUsage(30, 5), foreignId));
      insert.run(step1!.idx, 15, pbInference(step1!.idx, 2, step1!.metadataHex));
      insert.run(step1!.idx + 1, 132, pbTool(step1!.idx + 1, 2, "call_1"));
      expect(prompt.handoff(step1!.counts.totalTokens, { toolCallId: "call_1", toolName: "mcp_pi_read" }))
        .toMatchObject({ present: true, ...step1!.counts, confidence: { reason: expect.stringMatching(/additional inference/) } });
    });

    // An unjoined non-monotonic step is not added to the exact witness.
    withStepsDb(c.baselineIndex, (dir, db) => {
      const insert = db.prepare("INSERT INTO steps VALUES(?, ?, ?)");
      const prompt = PromptUsage.begin(dir, id, "1.5.23");
      insert.run(2, 15, pbInference(2, 9, mkUsage(30, 5)));
      insert.run(step1!.idx, 15, pbInference(step1!.idx, 2, step1!.metadataHex));
      insert.run(step1!.idx + 1, 132, pbTool(step1!.idx + 1, 2, "call_1"));
      expect(prompt.handoff(step1!.counts.totalTokens, { toolCallId: "call_1", toolName: "mcp_pi_read" }))
        .toMatchObject({ present: true, ...step1!.counts, confidence: { reason: expect.stringMatching(/additional inference/) } });
    });

    // Foreign-conversation row in terminal interval is never billed.
    withStepsDb(c.baselineIndex, (dir, db) => {
      const insert = db.prepare("INSERT INTO steps VALUES(?, ?, ?)");
      const prompt = PromptUsage.begin(dir, id, "1.5.23");
      insert.run(step1!.idx, 15, pbInference(step1!.idx, 1, step1!.metadataHex));
      insert.run(step1!.idx + 1, 132, pbTool(step1!.idx + 1, 1, "call_1"));
      expect(prompt.handoff(step1!.counts.totalTokens, { toolCallId: "call_1", toolName: "mcp_pi_read" }).present)
        .toBe(true);
      insert.run(6, 15, pbInference(6, 2, mkUsage(30, 5), foreignId));
      insert.run(step2!.idx, 15, pbInference(step2!.idx, 3, step2!.metadataHex));
      expect(prompt.terminal({
        ...c.terminal.result.usage,
        inputTokens: c.terminal.result.usage.inputTokens + 30,
        outputTokens: c.terminal.result.usage.outputTokens + 5,
        totalTokens: c.terminal.result.usage.totalTokens + 35,
      }, step2!.counts.totalTokens).present).toBe(false);
    });

    // Late-visible earlier internal row is never folded into terminal, and a missing earlier row fails closed.
    withStepsDb(-1, (dir, db) => {
      const insert = db.prepare("INSERT INTO steps VALUES(?, ?, ?)");
      const prompt = PromptUsage.begin(dir, id, "1.5.23");
      insert.run(4, 15, pbInference(4, 5, mkUsage(65, 10)));
      insert.run(5, 132, pbTool(5, 5, "call_local"));
      expect(prompt.handoff(75, { toolCallId: "call_local", toolName: "mcp_pi_read" }))
        .toMatchObject({ present: true, input: 65, output: 10, totalTokens: 75 });
      insert.run(6, 15, pbInference(6, 6, mkUsage(85, 5)));
      // Missing earlier 35-token row -> DB sum 165 != ACP 200; terminal still retains only its 90.
      expect(prompt.terminal({ inputTokens: 180, outputTokens: 20, totalTokens: 200 }, 90))
        .toMatchObject({ present: true, totalTokens: 90, confidence: { reason: expect.stringMatching(/did not reconcile/) } });
      // Once earlier row idx 3 becomes visible, DB reconciles and terminal reports exact 90 (not 125).
      insert.run(3, 15, pbInference(3, 4, mkUsage(30, 5)));
      expect(prompt.terminal({ inputTokens: 180, outputTokens: 20, totalTokens: 200 }, 90))
        .toMatchObject({ present: true, input: 85, output: 5, totalTokens: 90 });
    });
  });

  it("matches ACP tool arguments canonically while ignoring agy-injected toolSummary", () => {
    expect(acpArgsMatch({ toolSummary: "Read file", b: 2, a: 1 }, { a: 1, b: 2 })).toBe(true);
    expect(acpArgsMatch({ toolSummary: "Read file", path: "a.txt" }, { path: "b.txt" })).toBe(false);
    expect(acpArgsMatch({ toolSummary: "x", path: "a.txt" }, { toolSummary: "y", path: "a.txt" })).toBe(false);
  });
});
