import { execSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { geminiDir } from "../src/data-dir.js";
import { preparePrivateConfig } from "../src/process-manager.js";

function installedHook() {
  preparePrivateConfig();
  const path = join(geminiDir(), "config", "hooks.json");
  expect(existsSync(path)).toBe(true);
  expect(statSync(path).mode & 0o777).toBe(0o600);
  const config = JSON.parse(readFileSync(path, "utf8"));
  expect(Object.keys(config)).toHaveLength(1);
  const [definition] = Object.values(config) as { PreToolUse: { matcher: string; hooks: { type: string; command: string }[] }[] }[];
  expect(definition.PreToolUse).toHaveLength(1);
  return definition.PreToolUse[0];
}

const nativeTools = ["manage_task", "list_resources", "read_resource"];

describe("private Antigravity core-tool hook", () => {
  it("installs a documented pre-tool hook whose shipped command denies a call", () => {
    const { hooks } = installedHook();
    expect(hooks).toHaveLength(1);
    expect(hooks[0].type).toBe("command");
    const output = execSync(hooks[0].command, {
      input: JSON.stringify({ toolCall: { name: "manage_task", args: { Action: "list" } } }),
      encoding: "utf8",
    });
    expect(JSON.parse(output)).toEqual({ decision: "deny", reason: "Pi owns tools in this session; use the pi MCP tools." });
  });

  it("matches only the three native names, never Pi or MCP tool names", () => {
    const matcher = new RegExp(installedHook().matcher);
    for (const name of nativeTools) expect(matcher.test(name), name).toBe(true);
    for (const name of ["read", "bash", "call_mcp_tool", "mcp_pi_read", "mcp_pi_bash", "search_web", "generate_image",
      ...nativeTools.flatMap(tool => [`pi_${tool}`, `mcp_pi_${tool}`, `mcp_other_${tool}`, `${tool}_extra`])]) {
      expect(matcher.test(name), name).toBe(false);
    }
  });
});
