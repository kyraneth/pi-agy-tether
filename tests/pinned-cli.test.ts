import { chmodSync, mkdirSync, mkdtempSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CLI_ENV, PINNED_CLI_FILE, pinnedCliCheck, resolveCliWithSource, spawnAcpProbe, stopProcess } from "../src/process-manager.js";
import { cliStatus, recordStatus } from "../src/cli-status.js";
import { terminalLoginCommand } from "../src/login-command.js";
import { tetherHome } from "../src/data-dir.js";

// A pinned agy keeps the tether on the build that was checked, whatever another
// install of agy does to itself. It is read from the tether's data directory.
let dir: string;
const executable = (name: string, body = "#!/bin/sh\nexit 0\n") => {
  const path = join(dir, name);
  writeFileSync(path, body);
  chmodSync(path, 0o700);
  return path;
};
const pin = (value: unknown) => writeFileSync(join(tetherHome(), PINNED_CLI_FILE), typeof value === "string" ? value : JSON.stringify(value));

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pat-pin-"));
  vi.stubEnv(CLI_ENV, "");
  // agy on PATH, as an ordinary install.
  vi.stubEnv("PATH", dir);
  executable("agy");
});
afterEach(() => vi.unstubAllEnvs());

it("uses agy on PATH when there is no pin", () => {
  expect(resolveCliWithSource()).toEqual({ path: join(dir, "agy"), source: "path" });
});

it("runs the pinned copy instead of agy on PATH", () => {
  const pinned = executable("agy-1.6.0");
  pin({ path: pinned, version: "1.6.0" });
  expect(resolveCliWithSource()).toEqual({ path: pinned, source: "pinned" });
});

it("lets the environment variable override the pin", () => {
  pin({ path: executable("agy-1.6.0") });
  const other = executable("other-agy");
  vi.stubEnv(CLI_ENV, other);
  expect(resolveCliWithSource()).toEqual({ path: other, source: "env" });
});

it.each([
  ["not JSON", "{path"],
  ["no path", { version: "1.6.0" }],
  ["a relative path", { path: "agy" }],
])("stops on a pin that is %s, never falling back to PATH", (_label, value) => {
  pin(value);
  expect(() => resolveCliWithSource()).toThrow(new RegExp(`${PINNED_CLI_FILE}.*absolute path to agy`));
});

it("stops when the pinned file is missing or not executable", () => {
  pin({ path: join(dir, "gone") });
  expect(() => resolveCliWithSource()).toThrow(/pinned agy .*gone.* is not an executable file \(ENOENT\)/);
  const plain = join(dir, "plain");
  writeFileSync(plain, "");
  chmodSync(plain, 0o600);
  pin({ path: plain });
  expect(() => resolveCliWithSource()).toThrow(/is not an executable file \(EACCES\)/);
});

it("checks the pinned file against the sha256 recorded when it was placed", async () => {
  const body = "#!/bin/sh\necho pinned\n";
  const pinned = executable("agy-1.6.0", body);
  const sha = createHash("sha256").update(body).digest("hex");
  pin({ path: pinned, version: "1.6.0", sha256: sha, source: "/usr/local/bin/agy" });
  expect(await pinnedCliCheck()).toBe(`pinned agy: ${pinned}, version 1.6.0 as recorded, copied from /usr/local/bin/agy; sha256 matches the record (${sha.slice(0, 16)}…)`);
  writeFileSync(pinned, `${body}# changed\n`);
  expect(await pinnedCliCheck()).toMatch(/sha256 DIFFERS from the record: [0-9a-f]{64} now, [0-9a-f]{64} recorded/);
  pin({ path: pinned });
  expect(await pinnedCliCheck()).toMatch(/no sha256 recorded, so the file is not checked$/);
});

it("says when there is no pin and where agy comes from", async () => {
  expect(await pinnedCliCheck()).toBe(`pinned agy: none (${join(tetherHome(), PINNED_CLI_FILE)} absent); agy comes from PATH`);
});

it("treats a pin file whose link target is gone as a broken pin, not as no pin", () => {
  const real = join(dir, "pin.json");
  writeFileSync(real, JSON.stringify({ path: executable("agy-1.6.0") }));
  symlinkSync(real, join(tetherHome(), PINNED_CLI_FILE));
  expect(resolveCliWithSource().source).toBe("pinned");
  renameSync(real, join(dir, "moved.json"));
  expect(() => resolveCliWithSource()).toThrow(new RegExp(`${PINNED_CLI_FILE} cannot be read \\(ENOENT\\)`));
});

it("refuses a pin or override that names a directory", () => {
  mkdirSync(join(dir, "folder"));
  pin({ path: join(dir, "folder") });
  expect(() => resolveCliWithSource()).toThrow(/is not an executable file \(not a regular file\)/);
  vi.stubEnv(CLI_ENV, join(dir, "folder"));
  expect(() => resolveCliWithSource()).toThrow(/PI_AGY_TETHER_CLI names .*folder, which is not an executable file \(not a regular file\)/);
});

it("never prints a sign-in command for another agy when the pin is broken", () => {
  pin({ path: join(dir, "gone") });
  expect(() => terminalLoginCommand()).toThrow(/pinned agy .*gone.* is not an executable file \(ENOENT\)/);
});

it("prints the sign-in command for the pinned agy with its updater off", () => {
  const pinned = executable("agy-1.6.0");
  pin({ path: pinned });
  expect(terminalLoginCommand()).toMatch(new RegExp(`^AGY_CLI_DISABLE_AUTO_UPDATE=true ${pinned} acp --login `));
});

it("shows the agy each launch actually used after a re-pin", async () => {
  const a = executable("agy-a"), b = executable("agy-b");
  pin({ path: a });
  recordStatus({ binary: resolveCliWithSource().path, binarySource: "pinned" });
  pin({ path: b });
  const child = spawnAcpProbe(dir);
  await stopProcess(child);
  expect(cliStatus()).toMatchObject({ binary: b, binarySource: "pinned" });
});

it("labels the pin inactive while the environment variable overrides it", async () => {
  pin({ path: executable("agy-1.6.0") });
  vi.stubEnv(CLI_ENV, executable("other-agy"));
  expect(await pinnedCliCheck()).toMatch(/^pinned agy \(inactive: PI_AGY_TETHER_CLI takes precedence\): /);
});

it("keeps the last launch when the newly pinned agy fails to start", async () => {
  const a = executable("agy-a");
  pin({ path: a });
  const first = spawnAcpProbe(dir);
  await stopProcess(first);
  expect(cliStatus().binary).toBe(a);
  // A regular executable file whose interpreter does not exist: spawn fails, no child runs.
  const broken = executable("agy-broken", "#!/nonexistent/interpreter\n");
  pin({ path: broken });
  const failed = spawnAcpProbe(dir);
  await new Promise(resolve => failed.once("error", resolve));
  expect(failed.pid).toBeUndefined();
  expect(cliStatus()).toMatchObject({ binary: a, binarySource: "pinned" });
});
