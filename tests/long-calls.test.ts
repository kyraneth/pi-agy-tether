import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CliProcess } from "../src/cli-process.js";
import { PAGE_TOOL, ResultPages } from "../src/result-pages.js";
import { ANSWER_BEFORE_MS } from "../src/long-calls.js";
import { callState } from "./fixtures/cli-state.js";

const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });

/** A live session in a prompt, with Pi's read tool (so the page tool is offered). */
function session() {
  const recorded: any[] = [];
  const surfaced: string[] = [];
  const self: any = Object.assign(Object.create(CliProcess.prototype), callState(), {
    sessionId: "bound", promptInFlight: true, retired: false,
    input: { tools: [{ name: "bash", inputSchema: {} }], onResultPage: (e: unknown) => recorded.push(e) },
    activeAcpCalls: new Map(), handoffWitnesses: new Map(), resultPages: new ResultPages(),
  });
  Object.defineProperty(self, "alive", { get: () => !self.retired });
  const sink = {
    onUpdate() {}, onPromptResult() {}, onClose() {}, onFatal() {},
    onHandoffCall(call: any) { surfaced.push(call.piCallId); },
  };
  return { self, recorded, surfaced, sink };
}

function call(self: any, piCallId: string, name = "bash", args: Record<string, unknown> = { command: "sleep 240; echo done" }) {
  const answers: any[] = [];
  self.onHandoffCall({ piCallId, name, arguments: args, receivedAt: Date.now(), respond: (r: unknown) => answers.push(r) });
  return answers;
}

const handleOf = (answer: any) => /"handle":"([0-9a-f]+)"/.exec(answer.content[0].text)![1]!;

describe("Pi tool calls longer than agy's per-call limit", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("answers a still-running call before agy's limit, honestly and not as a failure", () => {
    const { self, recorded, sink } = session();
    self.attach(sink);
    const answers = call(self, "c1");
    vi.advanceTimersByTime(ANSWER_BEFORE_MS - 1);
    expect(answers).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(answers).toHaveLength(1);
    expect(answers[0].isError).toBeUndefined();
    expect(answers[0].content[0].text).toMatch(/^\[bash is still running in Pi \(178 s so far\)\. It has not failed\. Do not call bash again for this: it runs once\./);
    expect(answers[0].content[0].text).toContain(`call ${PAGE_TOOL} with {"handle":"`);
    expect(recorded).toEqual([{ event: "waiting", toolCallId: "c1", tool: "bash", bytes: 0, pages: 0 }]);
    expect(self.canContinueHandoff(["c1"])).toBe(true);
    expect(self.hasWaitingCalls).toBe(true);
  });

  it("holds a page read until Pi's result arrives, then gives it exactly that result", () => {
    const { self, recorded, sink } = session();
    self.attach(sink);
    const first = call(self, "c1");
    vi.advanceTimersByTime(ANSWER_BEFORE_MS);
    self.detach();   // Pi is running bash; no episode attached
    const read = call(self, "r1", PAGE_TOOL, { handle: handleOf(first[0]), page: 1 });
    vi.advanceTimersByTime(60_000);
    expect(read).toEqual([]);
    expect(self.deliverHandoffResult("c1", text("done"))).toBe("handle");
    expect(read).toEqual([text("done")]);
    expect(recorded.at(-1)).toEqual({ event: "read", toolCallId: "c1", tool: "bash", bytes: 0, pages: 1, page: 1 });
    expect(self.hasWaitingCalls).toBe(false);
  });

  it("answers a waiting page read again before agy's limit, with the same handle", () => {
    const { self, sink } = session();
    self.attach(sink);
    const first = call(self, "c1");
    vi.advanceTimersByTime(ANSWER_BEFORE_MS);
    const handle = handleOf(first[0]);
    const read = call(self, "r1", PAGE_TOOL, { handle, page: 1 });
    vi.advanceTimersByTime(ANSWER_BEFORE_MS);
    expect(read).toHaveLength(1);
    expect(read[0].isError).toBeUndefined();
    expect(read[0].content[0].text).toMatch(/^\[bash is still running in Pi \(356 s so far\)/);
    expect(handleOf(read[0])).toBe(handle);
  });

  it("keeps a result that arrived before the model asked, for its first read", () => {
    const { self, sink } = session();
    self.attach(sink);
    const first = call(self, "c1");
    vi.advanceTimersByTime(ANSWER_BEFORE_MS);
    expect(self.deliverHandoffResult("c1", text("done"))).toBe("handle");
    const read = call(self, "r1", PAGE_TOOL, { handle: handleOf(first[0]), page: 1 });
    expect(read).toEqual([text("done")]);
    expect(self.hasWaitingCalls).toBe(false);
  });

  it("says a call Pi has not started is waiting to start, and surfaces it to Pi exactly once", () => {
    const { self, surfaced, sink } = session();
    // Pi is still running an earlier tool: nothing attached.
    const answers = call(self, "c2");
    vi.advanceTimersByTime(ANSWER_BEFORE_MS);
    expect(answers[0].content[0].text).toMatch(/^\[bash has not started yet: Pi runs it after earlier tool calls if this turn continues\. It has not failed\./);
    expect(self.canContinueHandoff(["c2"])).toBe(false);   // Pi has not been given it yet
    self.attach(sink);
    expect(surfaced).toEqual(["c2"]);
    expect(self.canContinueHandoff(["c2"])).toBe(true);
  });

  it("leaves a result that arrives after agy's turn ended to Pi's history, never to a later prompt", () => {
    const { self, sink } = session();
    self.attach(sink);
    call(self, "c1");
    vi.advanceTimersByTime(ANSWER_BEFORE_MS);
    self.routeResult({ stopReason: "end_turn" });   // the model ended its turn without the result
    expect(self.canContinueHandoff(["c1"])).toBe(true);
    expect(self.deliverHandoffResult("c1", text("done"))).toBe("late");
    expect(self.hasWaitingCalls).toBe(false);
    expect([...self.unreadResults.values()]).toEqual(["bash"]);
  });

  it("answers a quick call normally and never with a still-running note", () => {
    const { self, sink } = session();
    self.attach(sink);
    const answers = call(self, "c1");
    vi.advanceTimersByTime(ANSWER_BEFORE_MS - 1);
    expect(self.deliverHandoffResult("c1", text("ok"))).toBe("answered");
    vi.advanceTimersByTime(ANSWER_BEFORE_MS);
    expect(answers).toEqual([text("ok")]);
  });

  it("replays what arrived while detached in order; a call agy's ended turn no longer waits on never surfaces", () => {
    const { self } = session();
    const seen: string[] = [];
    const episode = (label: string) => ({
      onUpdate: () => seen.push(`${label}:update`),
      onPromptResult: () => { seen.push(`${label}:end`); self.detach(); },
      onHandoffCall: (c: any) => { seen.push(`${label}:call ${c.piCallId}`); self.detach(); },
      onClose() {}, onFatal() {},
    });
    self.routeUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "waiting" } });
    const c2 = call(self, "c2");
    self.routeResult({ stopReason: "end_turn" });
    self.attach(episode("first"));
    expect(seen).toEqual(["first:update", "first:end"]);
    expect(c2).toEqual([{ content: [{ type: "text", text: "This turn ended before Pi's result arrived; it was not delivered." }], isError: true }]);
  });

  it("releases every wait when the session is retired", async () => {
    const { self, sink } = session();
    Object.assign(self, { client: { dispose() {}, close() {} }, sessionKey: "k", exitCode: 0, exitSignal: null });
    self.attach(sink);
    const first = call(self, "c1");
    vi.advanceTimersByTime(ANSWER_BEFORE_MS);
    const read = call(self, "r1", PAGE_TOOL, { handle: handleOf(first[0]), page: 1 });
    await self.retire(["test"]).catch(() => {});
    expect(read[0]).toEqual({ content: [{ type: "text", text: "Pi tether retired the session before this result arrived" }], isError: true });
    expect(self.hasWaitingCalls).toBe(false);
  });
});
