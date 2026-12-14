import { describe, expect, it } from "vitest";
import { piToolRequest } from "../src/cli-process.js";

const tools = [{ name: "bash" }, { name: "read" }];

// Shape recorded from a real agy 1.5.30 session/request_permission (2026-12-13, #102/#105).
const generic = (overrides: Record<string, unknown> = {}) => ({
  sessionUpdate: "tool_call",
  toolCallId: "call_14839209803280981036",
  name: "call_mcp_tool",
  status: "pending",
  kind: "execute",
  title: "MCP Tool bash",
  args: { Arguments: { command: "echo tether-tool-ok" }, ServerName: "pi", ToolName: "bash" },
  rawInput: { Arguments: { command: "echo tether-tool-ok" }, ServerName: "pi", ToolName: "bash", ...overrides },
});

describe("agy 1.5.30 routes Pi tools through call_mcp_tool", () => {
  it("binds the generic call to the declared Pi tool and its Pi arguments", () => {
    expect(piToolRequest(generic(), tools)).toEqual({ tool: { name: "bash" }, args: { command: "echo tether-tool-ok" } });
  });

  it("still binds the eager mcp_pi_<tool> name of earlier builds", () => {
    expect(piToolRequest({ name: "mcp_pi_read", args: { path: "a" } }, tools)).toEqual({ tool: { name: "read" }, args: { path: "a" } });
  });

  it("refuses another server, an undeclared tool, a native tool or a malformed call", () => {
    expect(piToolRequest(generic({ ServerName: "other" }), tools)).toBeUndefined();
    expect(piToolRequest(generic({ ToolName: "write" }), tools)).toBeUndefined();
    expect(piToolRequest({ ...generic(), rawInput: "pi/bash", args: undefined }, tools)).toBeUndefined();
    expect(piToolRequest({ name: "manage_task", rawInput: { ServerName: "pi", ToolName: "bash" } }, tools)).toBeUndefined();
    expect(piToolRequest({ name: "mcp_other_bash" }, tools)).toBeUndefined();
    expect(piToolRequest(undefined, tools)).toBeUndefined();
  });

  it("requires the nested Pi arguments to be an object, and allows omitting them", () => {
    for (const Arguments of [null, "echo hi", ["echo"], 7, true])
      expect(piToolRequest(generic({ Arguments }), tools), JSON.stringify(Arguments)).toBeUndefined();
    const omitted = { ...generic(), args: undefined, rawInput: { ServerName: "pi", ToolName: "bash" } };
    expect(piToolRequest(omitted, tools)).toEqual({ tool: { name: "bash" }, args: {} });
  });
});
