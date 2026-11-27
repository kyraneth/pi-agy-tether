import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import extension from "../index.js";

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
  fs.writeFileSync(path.join(process.env.HOME, 'login.pid'), String(process.pid));
  console.error('do-not-display-vendor-stderr');
  console.log('https://example.invalid/o/oauth2/auth');
  console.log('Open this link in a browser to log in with Google:');
  process.stdout.write('  https://accounts.google.com/o/oauth2/');
  setImmediate(() => console.log('auth?state=example'));
  readline.createInterface({input: process.stdin}).once('line', (line) => {
    if (line !== ${JSON.stringify(FIXTURE_CODE)}) process.exit(3);
    const dir = path.join(process.env.HOME, '.gemini', 'antigravity-cli');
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

async function drive(action: "submit" | "cancel") {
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
  await command!.handler("", {
    hasUI: true, isIdle: () => true,
    ui: { notify, custom: (factory: Function) => new Promise(resolve => {
      const tui = { requestRender() {
        const frame = component.render(80).join("\n");
        frames.push(frame);
        if (!acted && frame.includes(AUTH_URL)) {
          acted = true;
          if (action === "cancel") component.handleInput("\x1b");
          else {
            component.handleInput(`\x1b[200~${FIXTURE_CODE}\x1b[201~`);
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
  expect(display).not.toMatch(/synthetic-authorization-code|do-not-display|example\.invalid/);
  return { display, registerProvider };
}

it("drives the official Google prompt without rendering the authorization code, then refreshes offered models", async () => {
  const { display, registerProvider } = await drive("submit");
  expect(display).toContain(FIXTURE_ACCOUNT);
  expect(display).toContain("offered-model");
  expect(registerProvider.mock.lastCall?.[1].models.map((model: any) => model.id)).toEqual(["offered-model"]);
});

it("cancels and reaps agy while it waits for browser sign-in", async () => {
  const { display } = await drive("cancel");
  expect(display).toMatch(/cancelled/i);
  expect(existsSync(join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token"))).toBe(false);
});
