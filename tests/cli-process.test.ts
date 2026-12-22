import { describe, expect, it } from "vitest";
import { callState } from "./fixtures/cli-state.js";
import { CliProcess } from "../src/cli-process.js";

describe("eager MCP permission", () => {
  function decide(name: string, sessionId = "bound", flags: object = {}) {
    return CliProcess.prototype.decidePermission.call(
      { sessionId: "bound", input: { tools: [{ name: "read" }] }, promptInFlight: true, ...flags },
      { sessionId, toolCall: { name, args: { path: "file.txt" } } },
    ).outcome;
  }

  it("permits direct calls for the exact staged Pi tool in the current session", () => {
    expect(decide("mcp_pi_read")).toBe("allowed");
    expect(decide("mcp_pi_read", "other")).toBe("denied");
    expect(decide("mcp_pi_read_other")).toBe("denied");
    expect(decide("mcp_other_read")).toBe("denied");
    expect(decide("mcp_pi_read", "bound", { stagedCapture: {} })).toBe("denied");
    expect(decide("mcp_pi_read", "bound", { promptInFlight: false })).toBe("denied");
  });
});

describe("native tool permission", () => {
  it("allows only the one native tool the session declared, never another native name", () => {
    const decide = (name: string) => CliProcess.prototype.decidePermission.call(
      { sessionId: "bound", input: { tools: [], nativeTool: "search_web", allowNativeArgs: () => true }, promptInFlight: true },
      { sessionId: "bound", toolCall: { name, rawInput: { query: "q" } } },
    ).outcome;
    expect(decide("search_web")).toBe("allowed");
    expect(decide("generate_image")).toBe("denied");
    expect(decide("read_url_content")).toBe("denied");
  });
});

describe("agy 1.5.30 generic MCP permission", () => {
  function decide(rawInput: object, sessionId = "bound", flags: object = {}) {
    const self: any = { sessionId: "bound", input: { tools: [{ name: "read" }] }, promptInFlight: true, activeAcpCalls: new Map(), ...flags };
    const outcome = CliProcess.prototype.decidePermission.call(self, {
      sessionId,
      toolCall: { name: "call_mcp_tool", toolCallId: "call_1", args: rawInput, rawInput },
    }).outcome;
    return { outcome, bound: self.activeAcpCalls.get("call_1") };
  }

  it("permits call_mcp_tool for a staged Pi tool on the pi server and binds Pi's arguments for the handoff", () => {
    const { outcome, bound } = decide({ ServerName: "pi", ToolName: "read", Arguments: { path: "file.txt" } });
    expect(outcome).toBe("allowed");
    expect(bound).toEqual({ toolCallId: "call_1", mcpName: "call_mcp_tool", piName: "read", args: { path: "file.txt" } });
  });

  it("denies another server, an undeclared tool, another session or no prompt in flight", () => {
    const read = { ServerName: "pi", ToolName: "read", Arguments: { path: "file.txt" } };
    expect(decide({ ...read, ServerName: "other" }).outcome).toBe("denied");
    expect(decide({ ...read, ToolName: "bash" }).outcome).toBe("denied");
    expect(decide(read, "other").outcome).toBe("denied");
    expect(decide(read, "bound", { promptInFlight: false }).outcome).toBe("denied");
  });
});

describe("denied-call attribution", () => {
  const request = (sessionId: string) => ({
    sessionId, toolCall: { name: "call_mcp_tool", toolCallId: "c", rawInput: { ServerName: "pi", ToolName: "write", Arguments: {} } },
  });
  it("charges only this session's real prompt: staged, foreign and drained calls never reach the next episode", () => {
    const self: any = Object.assign(Object.create(CliProcess.prototype), callState(), {
      sessionId: "bound", input: { tools: [{ name: "read" }] }, promptInFlight: true, activeAcpCalls: new Map(),
      stagedCapture: {},
    });
    self.decidePermission(request("bound"));           // staged history prompt: denied by design
    expect(self.takeDeniedCalls()).toEqual([]);
    self.stagedCapture = undefined;                     // the real prompt
    self.decidePermission(request("other-session"));    // another session's request
    expect(self.takeDeniedCalls()).toEqual([]);
    self.decidePermission(request("bound"));
    expect(self.takeDeniedCalls()).toEqual(["call_mcp_tool pi/write"]);
    expect(self.takeDeniedCalls()).toEqual([]);         // drained: the next episode starts clean
  });

  it("starts each sent prompt with no denials left over from an undrained episode", () => {
    const self: any = Object.assign(Object.create(CliProcess.prototype), callState(), {
      sessionId: "bound", input: { tools: [{ name: "read" }] }, promptInFlight: true, activeAcpCalls: new Map(),
      handoffWitnesses: new Map(), appDataDirPath: "/nonexistent", agentVersion: "1.5.30",
      startPrompt: () => new Promise(() => {}),
    });
    self.decidePermission(request("bound"));            // denied, never drained (e.g. the episode was abandoned)
    self.sendPrompt([{ type: "text", text: "next" }]);
    expect(self.takeDeniedCalls()).toEqual([]);
  });
});

describe("exit checkpoint", () => {
  it("contains a failed usage checkpoint to its own process", () => {
    const owner = { sessionId: "conv", promptUsage: { retired() { throw new Error("EISDIR: illegal operation on a directory"); } } };
    expect(() => CliProcess.prototype.finalizeUsageEvidence.call(owner as any)).not.toThrow();
    expect(owner.promptUsage).toBeUndefined();
  });
});
