import { lstatSync as realLstat, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

// Another process creates settings.json after the tether saw no entry: the
// tether's create must not replace it, and the winner is checked exactly once.
let winner: ((path: string) => void) | undefined;
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  const lstatSync = ((path: string, ...rest: unknown[]) => {
    if (winner && String(path).endsWith("settings.json")) {
      const create = winner;
      winner = undefined;
      create(String(path));
      throw Object.assign(new Error("ENOENT (simulated: seen before the other writer)"), { code: "ENOENT" });
    }
    return (fs.lstatSync as Function)(path, ...rest);
  }) as typeof fs.lstatSync;
  return { ...fs, default: { ...fs, lstatSync }, lstatSync };
});

const { appDataDir } = await import("../src/data-dir.js");
const { preparePrivateConfig } = await import("../src/process-manager.js");
const settings = () => join(appDataDir(), "settings.json");

describe("settings creation race", () => {
  afterEach(() => rmSync(settings(), { force: true }));

  it("keeps a strict file another process created first", () => {
    const bytes = '{"toolPermission":"strict","other":"writer"}';
    winner = path => writeFileSync(path, bytes);
    expect(preparePrivateConfig()).toBe(settings());
    expect(readFileSync(settings(), "utf8")).toBe(bytes);
    expect(readdirSync(appDataDir()).filter(name => name.endsWith(".tmp"))).toEqual([]);
  });

  it("reports, without replacing, a file another process created without strict", () => {
    const bytes = '{"vendorPreference":"new"}';
    winner = path => writeFileSync(path, bytes);
    expect(() => preparePrivateConfig()).toThrow(/does not set toolPermission/);
    expect(readFileSync(settings(), "utf8")).toBe(bytes);
  });

  it("reports a dangling link created meanwhile once, with no retry loop", () => {
    winner = path => symlinkSync(join(appDataDir(), "nowhere.json"), path);
    expect(() => preparePrivateConfig()).toThrow(/cannot be read \(ENOENT\)/);
    expect(realLstat(settings()).isSymbolicLink()).toBe(true);
  });
});
