import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import extension from "../index.js";
import { geminiDir } from "../src/data-dir.js";
import { readSignInRecord } from "../src/cli-status.js";
import { resolveCli } from "../src/process-manager.js";

const AUTH_URL = "https://accounts.google.com/o/oauth2/auth?state=example";
const FIXTURE_CODE = "synthetic-authorization-code";
const FIXTURE_ACCOUNT = ["tester", "example.test"].join("@");
let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "agy-login-test-"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  vi.stubEnv("PI_AGY_TETHER_CLI", join(home, "agy"));
  writeFileSync(join(home, "agy"), `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const args = process.argv.slice(2);
if (args[0] !== 'acp') process.exit(2);
if (args.includes('--login')) {
  // The tether's strict settings file must exist before agy first runs in the home.
  const home = args[args.indexOf('--gemini-dir') + 1], app = args[args.indexOf('--app-data-dir') + 1];
  if (JSON.parse(fs.readFileSync(path.join(home, app, 'settings.json'), 'utf8')).toolPermission !== 'strict') process.exit(5);
  fs.writeFileSync(path.join(process.env.HOME, 'login.pid'), String(process.pid));
  fs.writeFileSync(path.join(process.env.HOME, 'login.argv'), JSON.stringify(args));
  console.error('do-not-display-vendor-stderr');
  console.log('https://example.invalid/o/oauth2/auth');
  // A well-formed link on another host must never be shown as the sign-in link.
  console.log('https://accounts.example.invalid/o/oauth2/auth?state=example');
  console.log('Open this link in a browser to log in with Google:');
  process.stdout.write('  https://accounts.google.com/o/oauth2/');
  setImmediate(() => console.log('auth?state=example'));
  readline.createInterface({input: process.stdin}).once('line', (line) => {
    if (line === 'invalidate-settings') {
      // Something breaks the settings while sign-in runs, then agy fails.
      fs.writeFileSync(path.join(home, app, 'settings.json'), '{not json');
      process.exit(3);
    }
    if (line !== ${JSON.stringify(FIXTURE_CODE)}) process.exit(3);
    const geminiDir = args[args.indexOf('--gemini-dir') + 1];
    const appData = args[args.indexOf('--app-data-dir') + 1];
    if (!args.includes('--gemini-dir') || !geminiDir || !appData) process.exit(4);
    const dir = path.join(geminiDir, appData);
    fs.mkdirSync(dir, {recursive:true});
    fs.writeFileSync(path.join(dir, 'antigravity-oauth-token'), 'fixture only');
    console.log(${JSON.stringify(`Logged in as ${FIXTURE_ACCOUNT}.`)});
  });
} else {
  readline.createInterface({input:process.stdin}).on('line', (line) => {
    const msg = JSON.parse(line);
    const result = msg.method === 'initialize' ? {agentCapabilities:{promptCapabilities:{image:true}}}
      : {models:{availableModels:[{modelId:'offered-model',name:'Offered model'}]}};
    console.log(JSON.stringify({jsonrpc:'2.0',id:msg.id,result}));
  });
}
`);
  chmodSync(join(home, "agy"), 0o700);
});

afterEach(() => vi.unstubAllEnvs());

async function register() {
  const commands = new Map<string, { handler: Function }>();
  await extension({
    on() {}, registerProvider: vi.fn(),
    registerCommand: (name: string, command: { handler: Function }) => commands.set(name, command),
  } as unknown as ExtensionAPI);
  return commands.get("agy-login")!;
}

// The only terminal remedy that signs in the tether: the official login aimed at its own home.
function expectTetherRemedy(text: string) {
  // The executable the tether itself runs, with its updater off as in every tether launch.
  expect(text).toContain(`AGY_CLI_DISABLE_AUTO_UPDATE=true ${resolveCli()} acp --login --app-data-dir antigravity-cli --gemini-dir ${geminiDir()}`);
  expect(text).not.toMatch(/agy acp --login`/);
}

async function drive(action: "submit" | "cancel" | "wrong-code" | "invalidate-settings") {
  const commands = new Map<string, { handler: Function }>();
  const registerProvider = vi.fn();
  const notify = vi.fn();
  const frames: string[] = [];
  let acted = false;
  await extension({
    on() {}, registerProvider,
    registerCommand: (name: string, command: { handler: Function }) => commands.set(name, command),
  } as unknown as ExtensionAPI);
  const command = commands.get("agy-login");
  expect(command, "the installed extension must register /agy-login").toBeDefined();
  // Sign-in itself must put the strict settings in place before agy runs (the fixture checks).
  rmSync(join(geminiDir(), "antigravity-cli", "settings.json"), { force: true });
  await command!.handler("", {
    hasUI: true, isIdle: () => true,
    ui: { notify, custom: (factory: Function) => new Promise(resolve => {
      const tui = { requestRender() {
        const frame = component.render(80).join("\n");
        frames.push(frame);
        // A foreign link shown as the sign-in link ends the dialog, so the
        // display assertion below fails instead of the test timing out.
        if (!acted && /example\.invalid/.test(frame)) { acted = true; component.handleInput("\x1b"); return; }
        if (!acted && frame.includes(AUTH_URL)) {
          acted = true;
          if (action === "cancel") component.handleInput("\x1b");
          else {
            const code = action === "wrong-code" ? "rejected-code" : action === "invalidate-settings" ? action : FIXTURE_CODE;
            component.handleInput(`\x1b[200~${code}\x1b[201~`);
            component.handleInput("\r");
          }
        }
      } };
      const component = factory(tui, undefined, undefined, resolve);
    }) },
  });
  expect(acted).toBe(true);
  const pid = Number(readFileSync(join(home, "login.pid"), "utf8"));
  expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
  const display = [...frames, ...notify.mock.calls.flat()].join("\n");
  expect(display).not.toMatch(/synthetic-authorization-code|rejected-code|do-not-display|example\.invalid/);
  return { display, registerProvider };
}

it("drives the official Google prompt without rendering the authorization code, then refreshes offered models", async () => {
  const { display, registerProvider } = await drive("submit");
  // Exactly the official login aimed at the tether's own home, nothing more.
  expect(JSON.parse(readFileSync(join(home, "login.argv"), "utf8")))
    .toEqual(["acp", "--login", "--app-data-dir", "antigravity-cli", "--gemini-dir", geminiDir()]);
  expect(display).toContain(FIXTURE_ACCOUNT);
  expect(display).toContain("offered-model");
  expect(registerProvider.mock.lastCall?.[1].models.map((model: any) => model.id)).toEqual(["offered-model"]);
  // agy saved the login in the tether's own home, never the user's ~/.gemini.
  expect(existsSync(join(geminiDir(), "antigravity-cli", "antigravity-oauth-token"))).toBe(true);
  expect(existsSync(join(home, ".gemini"))).toBe(false);
  expect(readSignInRecord()?.account).toBe(FIXTURE_ACCOUNT);
});

it.each([
  ["with arguments", "pasted-code", true],
  ["while Pi is busy", "", false],
])("refuses /agy-login %s and starts no sign-in", async (_case, args, idle) => {
  const notify = vi.fn();
  const custom = vi.fn();
  await (await register()).handler(args, { hasUI: true, isIdle: () => idle, ui: { notify, custom } });
  expect(custom).not.toHaveBeenCalled();
  expect(existsSync(join(home, "login.pid"))).toBe(false);
  expect(notify).toHaveBeenCalledWith("Run /agy-login without arguments when Pi is idle. Paste any code only in the sign-in prompt.", "warning");
});

it("cancels and reaps agy while it waits for browser sign-in", async () => {
  const { display } = await drive("cancel");
  expect(display).toMatch(/cancelled/i);
  expect(existsSync(join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token"))).toBe(false);
  expect(existsSync(join(geminiDir(), "antigravity-cli", "antigravity-oauth-token"))).toBe(false);
});

it("points a failed sign-in at the tether's own agy home, never the user's ~/.gemini", async () => {
  const { display } = await drive("wrong-code");
  expect(display).toMatch(/sign-in did not complete/);
  expectTetherRemedy(display);
  expect(existsSync(join(geminiDir(), "antigravity-cli", "antigravity-oauth-token"))).toBe(false);
});

it("gives the tether-home terminal command when Pi has no UI", async () => {
  const notify = vi.fn();
  await (await register()).handler("", { hasUI: false, isIdle: () => true, ui: { notify } });
  expect(notify).toHaveBeenCalledTimes(1);
  expectTetherRemedy(notify.mock.calls[0][0]);
});

it("settles a failed sign-in with the diagnostic when the settings became invalid meanwhile", async () => {
  const { display } = await drive("invalidate-settings");
  expect(display).toMatch(/sign-in did not complete, and the tether cannot prepare a terminal sign-in: .*settings\.json is not valid JSON/s);
  expect(display).not.toMatch(/--gemini-dir/);
  rmSync(join(geminiDir(), "antigravity-cli", "settings.json"), { force: true });
});

it("never writes through a linked app-data directory when signing in or printing the command", async () => {
  const root = mkdtempSync(join(tmpdir(), "agy-login-linked-"));
  mkdirSync(join(root, "agy-home"), { mode: 0o700 });
  mkdirSync(join(root, "outside"));
  symlinkSync(join(root, "outside"), join(root, "agy-home", "antigravity-cli"));
  vi.stubEnv("PI_AGY_TETHER_HOME", root);
  const notify = vi.fn();
  await (await register()).handler("", { hasUI: false, isIdle: () => true, ui: { notify } });
  expect(notify.mock.calls.at(-1)![0]).toMatch(/Cannot prepare agy sign-in: .*antigravity-cli is not a directory \(a link/);
  await (await register()).handler("", {
    hasUI: true, isIdle: () => true,
    ui: { notify, custom: (factory: Function) => new Promise(resolve => factory({ requestRender() {} }, undefined, undefined, resolve)) },
  });
  expect(notify.mock.calls.at(-1)![0]).toMatch(/Cannot start agy sign-in: .*antigravity-cli is not a directory \(a link/);
  expect(readdirSync(join(root, "outside"))).toEqual([]);
  expect(existsSync(join(home, "login.pid"))).toBe(false);
  vi.unstubAllEnvs();
});

it("gives no sign-in command for a home the tether would refuse", async () => {
  const root = mkdtempSync(join(tmpdir(), "agy-login-open-"));
  mkdirSync(join(root, "agy-home"), { mode: 0o755 });
  chmodSync(join(root, "agy-home"), 0o755);
  vi.stubEnv("PI_AGY_TETHER_HOME", root);
  const notify = vi.fn();
  await (await register()).handler("", { hasUI: false, isIdle: () => true, ui: { notify } });
  const [message] = notify.mock.calls.at(-1)!;
  expect(message).toMatch(/Cannot prepare agy sign-in: .*accessible to other users \(mode 755\)/);
  expect(message).not.toMatch(/--gemini-dir/);
  vi.unstubAllEnvs();
});

it("keeps the actionable agy home error when the home cannot be created", async () => {
  const readOnly = mkdtempSync(join(tmpdir(), "agy-login-ro-"));
  mkdirSync(join(readOnly, "home"));
  chmodSync(join(readOnly, "home"), 0o500);
  vi.stubEnv("PI_AGY_TETHER_HOME", join(readOnly, "home"));
  try {
    const notify = vi.fn();
    await (await register()).handler("", {
      hasUI: true, isIdle: () => true,
      ui: { notify, custom: (factory: Function) => new Promise(resolve => factory({ requestRender() {} }, undefined, undefined, resolve)) },
    });
    const [message] = notify.mock.calls.at(-1)!;
    expect(message).toMatch(/Cannot start agy sign-in: The tether's agy home .*agy-home cannot be created \(EACCES\).*PI_AGY_TETHER_HOME/s);
    expect(message).not.toMatch(/agy acp --login`/);
    expect(existsSync(join(home, "login.pid"))).toBe(false);
  } finally {
    chmodSync(join(readOnly, "home"), 0o700);
  }
});
