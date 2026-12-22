import { describe, expect, it } from "vitest";
import { callState } from "./fixtures/cli-state.js";
import { PAGE_BYTES, PAGE_TOOL, PAGE_TOOL_DEFINITION, ResultPages } from "../src/result-pages.js";
import { agyTools, CliProcess } from "../src/cli-process.js";
import { resultLossNotices } from "../src/degradations.js";

const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });
const NOTE = /\n\n\[\w+ result page \d+ of \d+ \(bytes [\d,]+–[\d,]+ of [\d,]+\)\.[^\]]*\]$/;

function readAll(pages: ResultPages, first: string, count: number): string[] {
  const handle = /"handle":"([0-9a-f]+)"/.exec(first)![1]!;
  const all = [first];
  for (let page = 2; page <= count; page++) all.push((pages.read({ handle, page }).result.content[0] as { text: string }).text);
  return all;
}

describe("result pages", () => {
  it("leaves a result that fits, or one with an image, unchanged", () => {
    const pages = new ResultPages();
    expect(pages.page("read", "call-1", text("x".repeat(PAGE_BYTES)))).toBeUndefined();
    expect(pages.page("read", "call-1", { content: [{ type: "image", data: "", mimeType: "image/png" }, { type: "text", text: "x".repeat(40_000) }] })).toBeUndefined();
  });

  it("pages a long result losslessly, every page within the measured budget", () => {
    for (const body of ["abcd ".repeat(6_007), "line é ✓ 🦉\n".repeat(3_000), "é✓🦉".repeat(3_000), "x".repeat(PAGE_BYTES + 1)]) {
      const pages = new ResultPages();
      const paged = pages.page("read", "call-1", text(body))!;
      expect(paged.event.bytes).toBe(Buffer.byteLength(body));
      const all = readAll(pages, (paged.first.content[0] as { text: string }).text, paged.event.pages);
      for (const page of all) expect(Buffer.byteLength(page)).toBeLessThanOrEqual(PAGE_BYTES);
      expect(all.map(page => page.replace(NOTE, "")).join("")).toBe(body);
      expect(all.at(-1)).toMatch(/End of result\.\]$/);
      expect(all[0]).toContain(`call ${PAGE_TOOL} with {"handle":"`);
      // Measured on 1.5.30 under a "Do not run other tools" prompt: a note that only
      // said "the result continues" got 0 of 8 runs past page 1 (Neon and Hydrogen
      // low); saying reading on is part of the same call got 8 of 8.
      expect(all[0]).toContain("not another tool action");
    }
  });

  it("reads several text blocks as one text and keeps an error result an error", () => {
    const pages = new ResultPages();
    const paged = pages.page("bash", "call-1", { content: [{ type: "text", text: "a".repeat(8_000) }, { type: "text", text: "b".repeat(8_000) }], isError: true })!;
    expect(paged.first.isError).toBe(true);
    const all = readAll(pages, (paged.first.content[0] as { text: string }).text, paged.event.pages);
    expect(all.map(page => page.replace(NOTE, "")).join("")).toBe(`${"a".repeat(8_000)}\n${"b".repeat(8_000)}`);
    const handle = /"handle":"([0-9a-f]+)"/.exec(all[0]!)![1]!;
    expect(pages.read({ handle, page: 2 }).result.isError).toBe(true);
  });

  it("refuses an unknown handle, a page out of range, and everything after clear", () => {
    const pages = new ResultPages();
    const paged = pages.page("read", "call-1", text("x".repeat(30_000)))!;
    const first = (paged.first.content[0] as { text: string }).text;
    const handle = /"handle":"([0-9a-f]+)"/.exec(first)![1]!;
    expect(pages.read({ handle: "nope", page: 2 }).result.isError).toBe(true);
    expect(pages.read({ handle, page: 0 }).result.isError).toBe(true);
    expect(pages.read({ handle, page: paged.event.pages + 1 }).result.content[0]).toEqual({ type: "text", text: `This result has pages 1 to ${paged.event.pages}.` });
    expect(pages.read({ handle, page: "2" }).result.isError).toBe(true);
    pages.clear();
    expect(pages.read({ handle, page: 2 }).result.isError).toBe(true);
  });
});

describe("page tool offer", () => {
  it("describes the page tool as continuing the original call, not a new action", () => {
    expect(PAGE_TOOL_DEFINITION.description).toMatch(/part of the original tool call, not a new action/);
  });

  it("adds the page tool when Pi offers tools, never when it offers none or owns the name", () => {
    expect(agyTools([{ name: "read", inputSchema: {} }]).map(t => t.name)).toEqual(["read", PAGE_TOOL]);
    expect(agyTools([])).toEqual([]);
    expect(agyTools([{ name: PAGE_TOOL, inputSchema: {} }]).map(t => t.name)).toEqual([PAGE_TOOL]);
  });

  it("permits the page tool on the pi server and answers it without returning the turn to Pi", () => {
    const recorded: unknown[] = [];
    const self: any = Object.assign(Object.create(CliProcess.prototype), callState(), {
      sessionId: "bound", input: { tools: [{ name: "read", inputSchema: {} }], onResultPage: (e: unknown) => recorded.push(e) }, promptInFlight: true,
      activeAcpCalls: new Map(), resultPages: new ResultPages(), proc: { exitCode: null, signalCode: null, killed: false }, retired: false,
    });
    Object.defineProperty(self, "alive", { value: true });
    const rawInput = { ServerName: "pi", ToolName: PAGE_TOOL, Arguments: { handle: "h", page: 2 } };
    expect(self.decidePermission({ sessionId: "bound", toolCall: { name: "call_mcp_tool", toolCallId: "c1", rawInput } }).outcome).toBe("allowed");
    const first = (self.pageResult("read", "call-1", text("y".repeat(15_000))).first.content[0] as { text: string }).text;
    const handle = /"handle":"([0-9a-f]+)"/.exec(first)![1]!;
    // No Pi stream attached (Pi is running another tool): the read is still recorded.
    self.sink = undefined;
    self.buffered = [];
    let answer: any;
    self.onHandoffCall({ piCallId: "p1", name: PAGE_TOOL, arguments: { handle, page: 2 }, respond: (r: unknown) => { answer = r; } });
    expect(self.buffered).toEqual([]);
    expect(recorded).toEqual([{ event: "read", toolCallId: "call-1", tool: "read", bytes: 15_000, pages: 2, page: 2 }]);
    expect(answer.content[0].text).toMatch(/^y+\n\n\[read result page 2 of 2 .*End of result\.\]$/s);
  });

  it("serves pages only to the prompt that delivered them, and to nothing after the process exits", () => {
    const self: any = Object.assign(Object.create(CliProcess.prototype), callState(), {
      sessionId: "bound", input: { tools: [{ name: "read", inputSchema: {} }] }, promptInFlight: true,
      activeAcpCalls: new Map(), resultPages: new ResultPages(), retired: false,
    });
    Object.defineProperty(self, "alive", { value: true });
    const ask = () => {
      const first = (self.pageResult("read", "call-1", text("y".repeat(15_000))).first.content[0] as { text: string }).text;
      return /"handle":"([0-9a-f]+)"/.exec(first)![1]!;
    };
    const read = (handle: string) => {
      let answer: any;
      self.onHandoffCall({ piCallId: "p", name: PAGE_TOOL, arguments: { handle, page: 2 }, respond: (r: unknown) => { answer = r; } });
      return answer;
    };
    const handle = ask();
    expect(read(handle).isError).not.toBe(true);
    self.routeResult({ stopReason: "end_turn" });   // agy's prompt ends
    self.promptInFlight = true;                     // the next prompt in the same conversation
    expect(read(handle)).toEqual({ content: [{ type: "text", text: "Unknown or expired result handle." }], isError: true });
    const later = ask();
    self.handleExit(1, null);                       // agy exits abnormally
    expect(self.resultPages.read({ handle: later, page: 2 }).result.isError).toBe(true);
  });

  it("does not page when Pi itself owns the page tool's name", () => {
    const self: any = Object.assign(Object.create(CliProcess.prototype), callState(), { input: { tools: [{ name: PAGE_TOOL, inputSchema: {} }] } });
    expect(self.pageResult("read", "call-1", text("y".repeat(20_000)))).toBeUndefined();
  });
});

describe("1.5.30 unpaged loss", () => {
  it("says the result was replaced by a link, not clipped", () => {
    expect([...resultLossNotices("1.5.30", "read", text("x".repeat(10_240)))]).toEqual([]);
    expect([...resultLossNotices("1.5.30", "read", text("x".repeat(10_241)))].map(n => n.message)).toEqual([
      "agy replaced read's 10,241-byte result with a file link the model cannot read (limit 10,240 bytes); Pi kept the full result.",
    ]);
  });
});
