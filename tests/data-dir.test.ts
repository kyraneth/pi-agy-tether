import { afterEach, describe, expect, it } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  APP_DATA_NAME,
  HOME_ENV,
  agentProofPath,
  appDataDir,
  ensureGeminiDir,
  geminiDir,
  sessionDir,
  tetherHome,
} from "../src/data-dir.js";
import { cleanupRuntimeDir, resetRuntimeDirForTests, runtimeDir } from "../src/runtime-dir.js";

const tempDirs: string[] = [];

afterEach(() => {
  cleanupRuntimeDir();
  resetRuntimeDirForTests();
  for (const dir of tempDirs.splice(0)) {
    try {
      chmodSync(dir, 0o700);
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best-effort test cleanup */
    }
  }
});

describe("tether home", () => {
  it("honours the override", () => {
    expect(tetherHome()).toBe(process.env[HOME_ENV]);
  });

  it("falls back to the XDG data home", () => {
    const saved = process.env[HOME_ENV];
    const dataHome = mkdtempSync(join(tmpdir(), "pat-xdg-"));
    tempDirs.push(dataHome);
    const savedData = process.env.XDG_DATA_HOME;
    process.env.XDG_DATA_HOME = dataHome;
    delete process.env[HOME_ENV];
    try {
      expect(tetherHome()).toBe(join(dataHome, "pi-agy-tether"));
    } finally {
      process.env[HOME_ENV] = saved;
      process.env.XDG_DATA_HOME = savedData;
    }
  });

  it("runs agy in the tether's own persistent home and keeps per-session state in the runtime directory", () => {
    expect(geminiDir()).toBe(join(tetherHome(), "agy-home"));
    expect(appDataDir()).toBe(join(tetherHome(), "agy-home", APP_DATA_NAME));
    expect(geminiDir().startsWith(runtimeDir())).toBe(false);
    expect(sessionDir("sess-1")).toBe(join(runtimeDir(), "sessions", "sess-1"));
    expect(sessionDir("sess-1").startsWith(tetherHome())).toBe(false);
  });

  it("never points agy at the user's own ~/.gemini", () => {
    const saved = process.env[HOME_ENV];
    const savedData = process.env.XDG_DATA_HOME;
    delete process.env[HOME_ENV];
    delete process.env.XDG_DATA_HOME;
    try {
      expect(geminiDir()).toBe(join(homedir(), ".local", "share", "pi-agy-tether", "agy-home"));
      expect(geminiDir().startsWith(join(homedir(), ".gemini"))).toBe(false);
    } finally {
      process.env[HOME_ENV] = saved;
      if (savedData !== undefined) process.env.XDG_DATA_HOME = savedData;
    }
  });

  it("refuses a relative override, a linked home and a home others can access", () => {
    const saved = process.env[HOME_ENV];
    const root = mkdtempSync(join(tmpdir(), "pat-inv-"));
    tempDirs.push(root);
    try {
      process.env[HOME_ENV] = "relative/home";
      expect(() => geminiDir()).toThrow(/must be an absolute path/);
      process.env[HOME_ENV] = join(root, "open");
      mkdirSync(join(root, "open", "agy-home"), { recursive: true, mode: 0o755 });
      chmodSync(join(root, "open", "agy-home"), 0o755);
      expect(() => ensureGeminiDir()).toThrow(/accessible to other users \(mode 755\).*chmod 700/);
      expect(statSync(join(root, "open", "agy-home")).mode & 0o777).toBe(0o755);
      process.env[HOME_ENV] = join(root, "linked");
      mkdirSync(join(root, "linked"));
      mkdirSync(join(root, "target"), { mode: 0o700 });
      symlinkSync(join(root, "target"), join(root, "linked", "agy-home"));
      expect(() => ensureGeminiDir()).toThrow(/not a directory \(a link/);
      expect(() => ensureGeminiDir()).not.toThrow(/chmod/);
      process.env[HOME_ENV] = join(root, "private");
      mkdirSync(join(root, "private", "agy-home"), { recursive: true, mode: 0o700 });
      expect(ensureGeminiDir()).toBe(join(root, "private", "agy-home"));
    } finally {
      process.env[HOME_ENV] = saved;
    }
  });

  it("ignores a relative XDG_DATA_HOME, as the XDG spec requires", () => {
    const saved = { home: process.env[HOME_ENV], xdg: process.env.XDG_DATA_HOME };
    try {
      delete process.env[HOME_ENV];
      process.env.XDG_DATA_HOME = "rel-data";
      expect(geminiDir()).toBe(join(homedir(), ".local", "share", "pi-agy-tether", "agy-home"));
      process.env.XDG_DATA_HOME = "/abs/data";
      expect(geminiDir()).toBe("/abs/data/pi-agy-tether/agy-home");
    } finally {
      process.env[HOME_ENV] = saved.home;
      if (saved.xdg === undefined) delete process.env.XDG_DATA_HOME; else process.env.XDG_DATA_HOME = saved.xdg;
    }
  });

  it("creates the agy home private to the user", () => {
    const home = mkdtempSync(join(tmpdir(), "pat-home-"));
    tempDirs.push(home);
    const saved = process.env[HOME_ENV];
    process.env[HOME_ENV] = join(home, "fresh");
    try {
      expect(ensureGeminiDir()).toBe(join(home, "fresh", "agy-home"));
      expect(statSync(geminiDir()).mode & 0o777).toBe(0o700);
    } finally {
      process.env[HOME_ENV] = saved;
    }
  });

  it("keeps the proof cache readable from a read-only home without moving session state back", () => {
    const roHome = mkdtempSync(join(tmpdir(), "pat-rohome-"));
    tempDirs.push(roHome);
    const key = "testkey";
    writeFileSync(join(roHome, `agent-proof-${key}`), "");
    chmodSync(roHome, 0o500);
    const saved = process.env[HOME_ENV];
    process.env[HOME_ENV] = roHome;
    try {
      expect(agentProofPath(key)).toBe(join(roHome, `agent-proof-${key}`));
      expect(sessionDir("sess-ro")).toBe(join(runtimeDir(), "sessions", "sess-ro"));
      expect(geminiDir()).toBe(join(roHome, "agy-home"));
      expect(appDataDir()).toBe(join(roHome, "agy-home", APP_DATA_NAME));
    } finally {
      process.env[HOME_ENV] = saved;
    }
  });

  it("names an unusable PI_TETHER_RUNTIME_DIR and how to fix it", () => {
    const roRun = mkdtempSync(join(tmpdir(), "pat-norun-"));
    tempDirs.push(roRun);
    chmodSync(roRun, 0o500);
    const saved = process.env.PI_TETHER_RUNTIME_DIR;
    process.env.PI_TETHER_RUNTIME_DIR = roRun;
    resetRuntimeDirForTests();
    try {
      expect(() => sessionDir("sess-none")).toThrow(roRun);
      expect(() => sessionDir("sess-none")).toThrow(/set PI_TETHER_RUNTIME_DIR \(or XDG_RUNTIME_DIR\)/);
      // The agy home does not depend on the runtime directory.
      expect(geminiDir()).toBe(join(tetherHome(), "agy-home"));
    } finally {
      if (saved === undefined) delete process.env.PI_TETHER_RUNTIME_DIR;
      else process.env.PI_TETHER_RUNTIME_DIR = saved;
      resetRuntimeDirForTests();
    }
  });
});
