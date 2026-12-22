# pi-agy-tether

Use your Google Antigravity subscription in [Pi](https://pi.dev) through the official agy ACP server; Pi runs your tools and keeps your history, with two parts of Pi's system prompt moved unchanged into the first user message, plus the client's own guidance and tether instructions.

## How it works

- **Client:** Uses the official agy ACP server.
- **Access:** Uses your Google Antigravity subscription.
- **System prompt:** Moves two parts of Pi's system prompt unchanged into the first user message.
- **Client guidance:** The client adds its own instructions or context.
- **Tether note:** The tether adds its own instructions to the system prompt.
- **Tools:** Pi runs your tools.
- **History:** Pi keeps your conversation history.

The tether starts `agy acp` in a temporary workspace outside your project, with a staged agent recipe. Pi runs requested tools in **your working directory** and returns the result to the same conversation. [Check Google’s terms](#privacy-and-terms) before you decide.

```mermaid
flowchart LR
  Pi["Pi"] -->|prompt| Tether["pi-agy-tether"]
  Tether --> Client["agy acp"]
  Client <--> Service["Google Antigravity"]
  Client -->|tool request| Tether
  Tether -->|run in Pi| Pi
```

The tether blocks Antigravity’s built-in task and resource tools. The moved passages are the “running inside Pi” line and the text inside `<docs>` when present; the delimiters are omitted. Moving them avoids a vendor `429` error. The recipe also adds a tool-routing note and an instruction used to check that `agy` loaded the recipe. The recipe asks `agy` to exclude its default components, but the client can still add timestamps to tool results and rewrite tool declarations or add its own. Strict mode refuses the change to the prompt role.

Follow-ups reuse the session. After a restart, the tether sends Pi’s saved history to a new session as labeled text and images. [The prompt cache may not carry over](https://github.com/kyraneth/pi-agy-tether/blob/main/docs/restart-cache.md).

## Requirements

- **Node.js:** 22.12 or later in the 22.x series, or 24+
- **Pi:** 1.5.0 or newer
- **Official client:** `agy` on your `PATH`. Sign-in and Pi tool calls were tested with 1.5.30.
- **Account:** An Antigravity subscription. Each tether home uses one account.

## Install and sign in

```sh
pi install npm:pi-agy-tether
```

**Run `/agy-login` even if you already use `agy`.** Pi sessions share a separate login in `~/.local/share/pi-agy-tether/agy-home` by default.

1. In Pi, run `/agy-login` and open the Google link in your browser.
2. Paste the authorization code or full redirect URL into Pi’s hidden input. Press Enter to finish or Escape to cancel.
3. Open `/model` and choose a model under **pi-agy-tether**.

Without an interactive Pi window, run the terminal command `/agy-login` prints. Bare `agy acp --login` signs in `~/.gemini` instead.

## Commands, tools and settings

| In Pi | When to use it |
| --- | --- |
| `/agy-login` | Sign in or renew your login and refresh the model list. |
| `/agy-cli` | See the client path and version, login home, last sign-in account, plan, available models and current selection. |
| `/agy-doctor` | Check sign-in, strict mode, client limits, Linux memory settings and the path to `transport.log`. |

Set these optional environment variables before starting Pi.

| Variable | Effect |
| --- | --- |
| `PI_AGY_TETHER_CLI` | Point to an `agy` executable outside `PATH`. Takes precedence over a pinned copy. |
| `PI_AGY_TETHER_HOME` | Use an absolute path for the tether’s data. Choose a new directory to isolate a different login. |
| `PI_AGY_TETHER_NATIVE_SEARCH=1` | Let Antigravity search the web. Pi shows queries as `[agy native search]`, not the results. Check citations independently. |
| `PI_AGY_TETHER_IMAGE_TOOL=1` | Add `agy_generate_image` for image generation and editing. |
| `PI_TETHER_RUNTIME_DIR` | Give the tether's private runtime directory (sockets and staged config) a base outside the session `TMPDIR`. Needed when a sandbox lets a session write only to its `TMPDIR` scratch; it must be an existing absolute directory owned by you with mode 0700. Without it, the tether uses `XDG_RUNTIME_DIR`, then `/tmp`. |
| `PI_AGY_TETHER_STRICT=1` | Refuse native search, prompt changes, ignored controls and unverified tool lists or result delivery. **This blocks ordinary prompts** because `agy` can’t verify the tool list; `/agy-login`, `/agy-cli` and `/agy-doctor` still work. |

The image tool runs separately without Pi tools and saves verified JPEGs. For edits, pass up to three `inputImages` from the same session’s artifact folder. The image model isn’t reported. If `agy` changes your prompt, name, paths or ratio, the request fails and Pi receives no image. **Don’t automatically retry an unconfirmed request** — the image may already exist.

### Pin a copy of agy

`agy` updates itself in the background, and one install is often shared: your own `agy` sessions can replace the binary the tether runs. The tether's own launches never update it, because they set Google's documented `AGY_CLI_DISABLE_AUTO_UPDATE=true`. To keep the tether on a build you have checked, copy the official binary (unchanged) somewhere private and name it in `agy-cli.json` in the tether's data directory (`$XDG_DATA_HOME/pi-agy-tether/`, by default `~/.local/share/pi-agy-tether/`, or `PI_AGY_TETHER_HOME`):

```json
{ "path": "/absolute/path/to/pi-agy-tether/agy/1.6.0/agy", "version": "1.6.0", "sha256": "<sha256 of the copy>", "source": "/absolute/path/to/the/official/agy" }
```

Only `path` is required, and it must name a regular executable file. New agy processes use the pin, so a Pi restart is not needed. If the pin can't be used (including a link whose target is gone), the tether stops with an error and doesn't fall back to `agy` on `PATH`. `/agy-cli` shows the `agy` the last launch used and where it came from. `/agy-doctor` checks the copy against the recorded `sha256`. To upgrade, copy the new build beside the old one and point the file at it. To roll back, point the file at the earlier copy again. Removing the file unpins: the tether goes back to `PI_AGY_TETHER_CLI` or `agy` on `PATH`.

### Details

- `PI_AGY_TETHER_VERIFY=always` checks every new session for Pi’s instructions instead of reusing a previous check.
- `PI_AGY_TETHER_MEMORY_GUARD` sets the Linux memory reserve in KiB. Use `off` to disable automatic stops under memory pressure.
- `PI_AGY_TETHER_DEBUG=1` writes diagnostics to standard error. `PI_AGY_TETHER_DUMP` saves messages, instructions and tool definitions to a directory. Keep dumps private.

## Models

Pi starts with the list agy last offered, or asks agy once. If agy offers no list (for example, the tether's home is not signed in), the tether offers no models; it never shows a built-in guess. An interactive Pi says so at start. A headless `pi -p --model pi-agy-tether/…` only reports Pi's "Model … not found". Either way, run `/agy-login` in an interactive Pi (not Pi's own `/login`), then choose a model. Each new session checks your selection against the models and thinking levels `agy` offers. Pi refuses unsupported levels rather than switching to a different one. Fixed-effort models have no thinking selector.

Both the model and your installed client must support images. Text-only models reject the message rather than silently dropping attachments.

## Usage and limits

- **Tokens:** Context size tells you how full the conversation is, not how many tokens you spent. The tether checks local `agy` records without changing them. Pi keeps available counts and flags discrepancies and unverified versions, including 1.5.30. If it can’t match usage to a tool call, that call’s count stays unknown.
- **Context window:** Gemini models are registered with 1,048,576 tokens, the window agy reports. Google documents "up to 512K" for Antigravity's Gemini models, and agy records 512,000 in its own conversation data; a correction is pending. The tether keeps each agy turn within 192,000 bytes of input, where the measured agy versions (1.5.12 to 1.5.24) cut a turn's input; a larger message is carried across parts (see *Long conversations*).
- **Cost:** Chat costs are estimates at Pi’s API list prices, not subscription charges. Without a rate or any counts Pi can price, cost is unknown. Pi marks estimates based on incomplete counts as partial. When `agy_generate_image` returns usage, it shows `0` for missing counts and cost, not a confirmed free request.
- **Long conversations:** The tether splits long history and summary requests into parts. A message you send that is too large for one agy turn (over the 192,000-byte turn budget) is carried across parts too, verbatim, with images kept whole. If an earlier saved entry is too large, replay stops before any of that history or the request is sent (the hidden check that agy loaded the tether's agent may already have run). Pi keeps your history.
- **Tools:** Antigravity does not hand long tool results to the model: older versions cut out the middle, and 1.5.30 replaces anything over 10,240 bytes with a link the model cannot read. So the tether delivers a text result over 10,162 bytes (the largest size every measured version keeps whole) as pages. The model gets page 1 with a note, and can read the rest with the tether's `pi_tether_result_page` tool, which answers from the result Pi already holds and runs nothing again. Pi's journal keeps the one full result, plus a `pi-agy-tether:result-page` entry (no content) for the paging and for each page agy read, naming the Pi tool call. **Antigravity 1.5.30, 1.6.0 and 1.6.1 show the model an image in a tool result only up to 10,240 bytes**; a larger image (for example any `read` of a typical render or screenshot) is replaced by a file link the model cannot open. The tether removes such an image and starts the result with one line telling the model it has not seen it and must not claim to have inspected it; the rest of the result is paged as usual, so that line arrives on page 1. If a result still cannot reach the model whole (for example long text beside an image that fits: a result with an image cannot be paged), the model is told the whole result was not delivered. Each case shows a notice in Pi and records a `pi-agy-tether:result-notice` entry (tool and sizes; no content); an image-removal entry also records the cap, the agy version it was measured on and whether it was measured on the running version. On an agy version not yet measured (agy updates itself), the tether applies the most recently measured cap the same way; the notice and journal entry name the version that cap was measured on and mark it unverified for the running version. Images you attach to your own prompt are not affected. Pages serve only the prompt that produced them, and the steps agy spends reading them count in that turn's usage. **Antigravity gives each Pi tool call 3 minutes** (documented; measured on 1.5.30, 1.6.0 and 1.6.1, other versions unmeasured). When a tool such as a long render is still running at 178 s, the model is told so (it has not failed and must not be run again; once Pi is done with the tool but has not handed its result over yet, the model is told it is no longer running, without claiming success or failure) and fetches the result with `pi_tether_result_page` when Pi has it; Pi runs the tool once and keeps its result. Within that turn, if the model calls the same tool again with identical arguments before reading the earlier result, it is pointed to that call's handle and nothing runs twice (calls made together before any of them was answered are separate calls; a call that differs in any argument, or comes after the result was read, runs normally). If agy's turn ends before the model read the result, Pi still keeps it, and your next message would start a fresh agy session from the history Pi sends with that message (after any compaction or branching). A notice, also recorded as a `pi-agy-tether:result-notice` entry, names each such call by tool and Pi call id (also when Pi's run settled, agy exited, the conversation was compacted or branched, or the model changed in between), says whether agy's turn ended or was stopped while the call was pending, and says whether that history includes its result or has none for it; nothing Pi removed is restored. If that history does not fit agy's per-turn input, the message is refused with how to continue (`/compact`, or `/tree` to continue from an earlier point); Pi keeps the history. Calls agy queued behind a running one, which Pi never ran, are dropped when agy's turn ends. If you abort a run while its tool is still running, or Pi's run settles without continuing agy's turn (for example a tool that ends the batch; Pi has settled only when no retry, compaction or extension continuation follows), or a request carrying the result fails before reaching agy, the agy prompt waiting on it is cancelled and the next message starts a fresh session. If agy's turn fails while Pi runs a tool, the results of exactly those calls end that step with the failure and nothing is replayed; any other next message starts a fresh session, and the earlier failure is shown as a notice. If agy exited before tool results reach it, the message carrying them (with or without your own text) fails without sending anything and is not retried; Pi keeps the results, and the next message starts a fresh session. After a tool may have run (including tool results followed by your own steering message, but not a new message after Pi's run settled), any error text Pi's transient-error retry would match goes to a notice and is kept out of the error text, so Pi does not retry it; a context overflow Pi recognises is kept as it is, so Pi can compact; the tether's own byte counts carry no thousands separators, so a refusal is never read as an HTTP status; a context overflow still lets Pi compact and continue, re-sending history, never re-running a tool. agy's totals for a prompt are kept once they arrive: on the Pi message when one carries them, otherwise (a hidden history-staging turn, the hidden marker turn that verifies agy loaded the tether's agent, a prompt ended by exit, retirement or a failure) as a `pi-agy-tether:prompt-terminal` entry, never added to step counts; staging and marker steps are marked as such. The marker turn's steps are read when the first prompt begins and again when the marker's usage is closed; only if none was readable by then does the next prompt's usage say a step recorded for it may be the marker turn's (a hidden staging turn that saw no step passes that on). The opt-in image tool records its marker and image prompts the same way; a successful image result carries its own prompt's usage once. When a prompt is cancelled or aborted, its session retired, or agy exits, a response agy wrote before exiting is still taken until agy's output ends; nothing new is sent then. A response agy never writes (killed, or not answering the cancel) stays unrecorded. Within one turn, this holds while Pi continues the same agy session with tool results only; a message that adds your own text to tool results starts a fresh session from Pi's history. The answer relies on Pi's event loop being free near 178 s: if it is blocked for more than about 2 s then, agy times the call out as before. A Pi tool named `pi_tether_result_page` is refused before anything is sent: the tether needs that name. The tether can’t verify that `agy` kept every tool definition intact.
- **Service errors:** Capacity notices go to the log. After `NOT_FOUND`, the next turn starts a new session.
- **Generation settings:** `agy` ignores `temperature`, `maxTokens` and `toolChoice`. Pi warns once per session if you set them.

## Privacy and terms

By default, the tether uses `$XDG_DATA_HOME/pi-agy-tether` or `~/.local/share/pi-agy-tether`. It keeps caches, a sign-in record, logs and an `artifacts/` folder for images there. `agy` keeps its login, conversations and app data in `agy-home/`; the tether doesn’t delete those conversations. For chats and image requests, the tether records the Pi session ID, `agy` conversation ID, client version and time in Pi’s journal. This entry contains no messages. Temporary workspaces are removed on exit.

The tether doesn’t read credentials or touch `~/.gemini`. It removes `GEMINI_API_KEY` and `GOOGLE_API_KEY` from the client environment and disables automatic updates.

This independent project isn’t affiliated with Google. [Google’s terms](https://antigravity.google/terms/) and [FAQ](https://antigravity.google/docs/faq/) allow supported uses of the unmodified client but prohibit using it just to relay model requests for an outside agent. Google hasn’t clarified how this design fits that rule. Third-party and open-source models have their own terms, including [Anthropic’s Commercial Terms](https://www.anthropic.com/legal/commercial-terms) for Claude, and separate quotas.

## Troubleshooting

- **`Authentication required`:** Run `/agy-login` in Pi. Check the home and account with `/agy-cli`.
- **`agy CLI not found on PATH`:** Install the official client or set `PI_AGY_TETHER_CLI`.
- **Home or settings refused:** Use a real `agy-home` directory you own, not a symlink. Set its permissions to `0700` (`chmod 700 agy-home` from its parent directory). In `agy-home/antigravity-cli/settings.json`, set `"toolPermission": "strict"`. The tether creates missing settings but never overwrites yours.
- **Tool denied or strict mode stopped a turn:** Read the error and run `/agy-doctor`. Unset `PI_AGY_TETHER_STRICT` only if you accept the limitations it reports.
- **Quota exhausted:** Pi won’t retry. Wait for the reset time if shown.
- **Linux memory pressure:** The [memory guard](https://github.com/kyraneth/pi-agy-tether/blob/main/docs/restart-cache.md#linux-memory-guard) can stop `agy` without retrying the turn. Check `/agy-doctor` before continuing.

## Versions

**0.1.12** updates the description to match how the connector handles Pi’s prompt, tools and history. [Changelog](https://github.com/kyraneth/pi-agy-tether/blob/main/CHANGELOG.md) · [Releases](https://github.com/kyraneth/pi-agy-tether/releases)

Part of the Pi tether family:

- [pi-tether-core](https://github.com/kyraneth/pi-tether-core) — shared library for building Pi tethers.
- [pi-claude-tether](https://github.com/kyraneth/pi-claude-tether) — Claude through Claude Code.
- [pi-muse-tether](https://github.com/kyraneth/pi-muse-tether) — Meta Muse through Muse Code.
- [pi-mistral-vibe-tether](https://github.com/kyraneth/pi-mistral-vibe-tether) — Mistral through Vibe.
- [pi-refuseless](https://github.com/kyraneth/pi-refuseless) (`pi-refuseless-tether` on npm) — Refuseless models and credits with an API key.

## License

[MIT](https://github.com/kyraneth/pi-agy-tether/blob/main/LICENSE) · [Source and attribution](https://github.com/kyraneth/pi-agy-tether/blob/main/SOURCE.md)
