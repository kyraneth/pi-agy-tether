import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Input, matchesKey, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { createInterface } from "node:readline";
import { privateWorkspace } from "./data-dir.js";
import { loginArgs, preparePrivateConfig, resolveCli, spawnAgyLogin, registerProcess, stopProcess } from "./process-manager.js";

/**
 * The terminal equivalent of /agy-login: the official sign-in aimed at the
 * tether's own agy home. A bare `agy acp --login` would sign in the user's own
 * ~/.gemini installation instead and leave the tether signed out.
 */
export function terminalLoginCommand(args?: readonly string[]): string {
  // Never hand out a command for a home the tether itself would refuse, and
  // have the strict settings file in place before agy first runs there.
  if (!args) {
    preparePrivateConfig();
    args = loginArgs();
  }
  const quote = (arg: string) => /^[A-Za-z0-9_./:=@%+-]+$/.test(arg) ? arg
    : process.platform === "win32" ? `"${arg.replaceAll('"', '\\"')}"`
    : `'${arg.replaceAll("'", "'\\''")}'`;
  // The same agy the tether runs (a pinned copy when there is one), with its
  // updater off as in every tether launch; if it cannot be resolved, the
  // caller says why instead of suggesting another agy. POSIX shells only:
  // Windows shells have no inline environment form.
  const command = [resolveCli(), ...args].map(quote).join(" ");
  return process.platform === "win32" ? command : `AGY_CLI_DISABLE_AUTO_UPDATE=true ${command}`;
}

function failureDetail(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Render only Google's authorization link, not arbitrary child output. */
function authorizationUrl(line: string): string | undefined {
  const value = line.trim();
  if (!/^https:\/\/accounts\.google\.com\/o\/oauth2\/(?:v2\/)?auth\?[!-~]+$/.test(value)) return;
  const url = new URL(value);
  if (!url.hash && url.search) return value;
}

export function registerLoginCommand(
  pi: ExtensionAPI,
  readback: (account: string | undefined, signal: AbortSignal) => Promise<string>,
): void {
  pi.registerCommand("agy-login", {
    description: "Sign in with Google using the official agy terminal login",
    async handler(args, ctx) {
      if (!ctx.hasUI) {
        let message: string;
        try {
          message = `Run \`${terminalLoginCommand()}\` in an interactive terminal to sign in the tether's agy home.`;
        } catch (error) {
          message = `Cannot prepare agy sign-in: ${failureDetail(error)}`;
        }
        ctx.ui.notify(message, "info");
        return;
      }
      if (args.trim() || !ctx.isIdle()) {
        ctx.ui.notify("Run /agy-login without arguments when Pi is idle. Paste any code only in the sign-in prompt.", "warning");
        return;
      }
      const controller = new AbortController();
      const { signal } = controller;
      let message: string;
      try {
        message = await ctx.ui.custom<string>((tui, _theme, _bindings, done) => {
          const child = spawnAgyLogin(privateWorkspace("login"));
          if (child.pid) registerProcess(child);
          const input = new Input();
          let url: string | undefined;
          let account: string | undefined;
          let submitted = false;
          let vendorSucceeded = false;
          let phase = "Waiting for agy's Google sign-in link…";
          const cancel = () => controller.abort();
          signal.addEventListener("abort", () => { void stopProcess(child); }, { once: true });
          child.stderr?.resume();
          child.stdin?.on("error", () => { /* child close reports failure */ });
          child.on("error", () => { /* child close also follows a spawn failure */ });
          const lines = createInterface({ input: child.stdout! });
          lines.on("line", line => {
            if (!url) {
              url = authorizationUrl(line);
              if (url) tui.requestRender();
            }
            account = /^Logged in as ([A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9.-]+)\.$/.exec(line)?.[1] ?? account;
          });
          child.once("close", async code => {
            lines.close();
            // Settle the dialog exactly once, whatever fails while preparing the message.
            const failed = () => {
              try {
                return `agy sign-in did not complete. To see the official diagnostic, run \`${terminalLoginCommand()}\` in a terminal.`;
              } catch (error) {
                return `agy sign-in did not complete, and the tether cannot prepare a terminal sign-in: ${failureDetail(error)}`;
              }
            };
            if (!signal.aborted && code === 0) {
              vendorSucceeded = true;
              url = undefined;
              phase = "agy finished. Checking the offered models…";
              tui.requestRender();
              try {
                const result = await readback(account, signal);
                if (!signal.aborted) return done(result);
              } catch { /* report readback as unobserved, not a failed sign-in */ }
            }
            done(vendorSucceeded
              ? "agy finished sign-in, but the account/catalog check did not complete."
              : signal.aborted ? "agy sign-in cancelled."
              : failed());
          });
          input.onSubmit = value => {
            const code = value.trim();
            if (!url || submitted || !code || /[\x00-\x1f\x7f-\x9f]/.test(code)) return;
            submitted = true;
            input.setValue("");
            phase = "Waiting for agy to finish sign-in…";
            child.stdin!.end(`${code}\n`);
          };
          return {
            invalidate() {},
            dispose: cancel,
            handleInput(data) {
              if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) cancel();
              else if (url && !submitted && !signal.aborted) input.handleInput(data);
              tui.requestRender();
            },
            render(width) {
              const wrap = (line: string) => wrapTextWithAnsi(line, width);
              const lines = url && !submitted
                ? [...wrap("Open this Google sign-in link in your browser:"),
                  ...wrap(url).map(part => `\x1b]8;;${url}\x1b\\${part}\x1b]8;;\x1b\\`),
                  ...wrap(input.getValue() ? "Code or redirect URL entered (hidden). Press Enter to submit."
                    : "Paste the authorization code or full redirect URL, then press Enter.")]
                : wrap(phase);
              return [...lines, ...wrap("Esc to cancel")];
            },
          };
        }, { blocked: { kind: "auth", message: "Google sign-in for agy" } });
      } catch (error) {
        controller.abort();
        message = `Cannot start agy sign-in: ${failureDetail(error)}`;
      }
      ctx.ui.notify(message, "info");
    },
  });
}
