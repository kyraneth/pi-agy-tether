import { execSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { appDataDir, geminiDir } from "../src/data-dir.js";
import { preparePrivateConfig, spawnAcpProbe, writeWorkspaceHooks } from "../src/process-manager.js";

function installedHook(workspace = mkdtempSync(join(tmpdir(), "pat-ws-"))) {
  const path = join(workspace, ".agents", "hooks.json");
  expect(writeWorkspaceHooks(workspace)).toBe(path);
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

describe("shared agy home ownership", () => {
  it("creates only toolPermission in the shared home and accepts an existing strict file unchanged", () => {
    preparePrivateConfig();
    const settings = join(appDataDir(), "settings.json");
    expect(JSON.parse(readFileSync(settings, "utf8"))).toEqual({ toolPermission: "strict" });
    expect(statSync(geminiDir()).mode & 0o777).toBe(0o700);
    // Hooks and recipes are per session, never in the shared home.
    expect(existsSync(join(geminiDir(), "config", "hooks.json"))).toBe(false);
    expect(existsSync(join(geminiDir(), "config", "agents"))).toBe(false);

    expect(readdirSync(appDataDir()).filter((name: string) => name.endsWith(".tmp"))).toEqual([]);
    // An existing strict file is accepted as is, whatever else it holds.
    const strict = '{"toolPermission":"strict","big":9007199254740993}';
    writeFileSync(settings, strict);
    preparePrivateConfig();
    expect(readFileSync(settings, "utf8")).toBe(strict);
  });

  it("never rewrites or replaces an existing settings entry that is not already strict", () => {
    preparePrivateConfig();
    const settings = join(appDataDir(), "settings.json");
    const cases: [string, RegExp][] = [
      // Valid but missing the key: still never rewritten (that could drop a concurrent agy change or alter values).
      ['{"vendorPreference":"old","big":9007199254740993}', /does not set toolPermission\. .*never rewrites.*Set that key yourself, or remove the file/],
      ['{"toolPermission":"request-review","vendorPreference":1}', /sets toolPermission to "request-review"/],
      ["{not json", /is not valid JSON/],
      ["[1,2]", /is not a JSON object/],
      ["null", /is not a JSON object/],
    ];
    for (const [bytes, problem] of cases) {
      writeFileSync(settings, bytes);
      expect(() => preparePrivateConfig(), bytes).toThrow(problem);
      expect(readFileSync(settings, "utf8")).toBe(bytes);
    }
    // A dangling link is an existing entry: report it once, never loop or replace it.
    rmSync(settings);
    symlinkSync(join(appDataDir(), "missing-target.json"), settings);
    expect(() => preparePrivateConfig()).toThrow(/cannot be read \(ENOENT\)/);
    expect(lstatSync(settings).isSymbolicLink()).toBe(true);
    expect(existsSync(join(appDataDir(), "missing-target.json"))).toBe(false);
    rmSync(settings);
    const valid = '{"vendorPreference":1}';
    writeFileSync(settings, valid);
    chmodSync(settings, 0o000);
    try {
      expect(() => preparePrivateConfig()).toThrow(/cannot be read \(EACCES\).*never rewrites/);
    } finally {
      chmodSync(settings, 0o600);
    }
    expect(readFileSync(settings, "utf8")).toBe(valid);
    expect(readdirSync(appDataDir()).filter((name: string) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("never follows a linked app-data directory out of the home (serving and cold discovery)", () => {
    const root = mkdtempSync(join(tmpdir(), "pat-linked-app-"));
    const saved = process.env.PI_AGY_TETHER_HOME;
    process.env.PI_AGY_TETHER_HOME = join(root, "tether");
    try {
      mkdirSync(join(root, "tether", "agy-home"), { recursive: true, mode: 0o700 });
      mkdirSync(join(root, "outside"));
      symlinkSync(join(root, "outside"), join(root, "tether", "agy-home", "antigravity-cli"));
      expect(() => preparePrivateConfig()).toThrow(/antigravity-cli is not a directory \(a link/);
      expect(() => spawnAcpProbe(root)).toThrow(/antigravity-cli is not a directory \(a link/);
      expect(readdirSync(join(root, "outside"))).toEqual([]);
      // agy's own 0755 app-data directory is accepted inside the private home.
      rmSync(join(root, "tether", "agy-home", "antigravity-cli"));
      mkdirSync(join(root, "tether", "agy-home", "antigravity-cli"), { mode: 0o755 });
      chmodSync(join(root, "tether", "agy-home", "antigravity-cli"), 0o755);
      expect(preparePrivateConfig()).toBe(join(root, "tether", "agy-home", "antigravity-cli", "settings.json"));
    } finally {
      process.env.PI_AGY_TETHER_HOME = saved;
    }
  });

  it("gives each session workspace its own hook file", () => {
    const first = mkdtempSync(join(tmpdir(), "pat-ws-a-"));
    const second = mkdtempSync(join(tmpdir(), "pat-ws-b-"));
    installedHook(first);
    installedHook(second);
    expect(readFileSync(join(first, ".agents", "hooks.json"), "utf8"))
      .toBe(readFileSync(join(second, ".agents", "hooks.json"), "utf8"));
    expect(existsSync(join(geminiDir(), "config", "hooks.json"))).toBe(false);
  });
});
