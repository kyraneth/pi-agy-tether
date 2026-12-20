# Changelog

## 0.1.14

- Register Gemini Helium (`gemini-helium`, offered from agy 1.6.0) with its limits: 1,048,576-token context, 65,536-token output, image input. It was listed with fallback limits and as text-only, so a prompt with an image was refused before it reached agy.
- Keep removing images agy cannot show after agy updates itself. agy 1.6.0 shows the model tool-result images up to 10,240 bytes, the same as 1.5.30 (measured: 10,240 bytes seen, 10,241 bytes offloaded and not seen). 0.1.13 knew that cap for 1.5.30 only, so on any other version it kept over-cap images and told the model their delivery was unverified. Now 1.6.0 is recorded as measured, and a version not yet measured inherits the most recently measured cap: an image over it is removed with the same not-delivered line. The Pi notice says the cap was last measured on that version and is unverified for the running one, and the journal entry records `limitMeasuredOn` and `limitVerified`.
- Long text beside an image that fits is stated as not delivered on every agy version. A result with an image cannot be paged; this check used to run only when an image notice had been added, so a fitting image let over-budget text through.

## 0.1.13

- Never let the model believe it saw an image it was not shown. agy 1.5.30 attaches an image in a tool result for the model only up to 10,240 bytes; from 10,241 bytes the model gets only a file link it cannot open (measured with pixel-only images on Gemini 4 Neon: up to 10,240 bytes read correctly, 10,241 and more not visible). Pi's `read` of a render or screenshot is far larger, so the model saw none of them, and still reported visual checks. The tether now removes such an image and starts the result with one line telling the model it has not seen it and must not claim visual inspection; the rest is paged as usual, so the line always arrives on page 1, however many images were removed. A result that still cannot reach the model whole (long text beside an image that fits) is replaced by a short statement that it was not delivered. Pi shows a notice instead of only logging, and records a `pi-agy-tether:result-notice` entry with the tool, bytes and type. On agy versions not yet measured, images are kept and the model is told delivery is unverified. Images within the limit, and images attached to the prompt, still reach the model.

## 0.1.12

- Keep the npm description, README tagline and release card in sync with how the connector handles Pi’s prompt, tools and history. Update the shared core dependency to 0.1.4.

## 0.1.11

- Remove the built-in fallback model list. When neither the saved list nor agy answers, the tether offers no models instead of offering models agy never offered. An interactive Pi then tells you to run `/agy-login`; a headless `pi -p --model pi-agy-tether/…` reports Pi's "Model … not found". A mixed answer registers exactly the families and thinking levels agy offered, Gemini and others alike.
- Deliver long tool results whole. agy 1.5.30 replaces any tool result over 10,240 bytes with a file link the model cannot read (measured on the whole result, not per text block); older versions cut out the middle. A text result over 10,162 bytes now reaches agy as pages: page 1 with a note naming a handle, and later pages through the tether's `pi_tether_result_page` tool, answered from Pi's retained result without returning the turn to Pi or rerunning anything. Pi's journal records the paging and each page read as `pi-agy-tether:result-page` (Pi tool call id, tool, bytes, page counts; no content), including reads made while Pi runs another tool. The steps agy spends requesting pages count once in the turn's usage, at the next Pi tool call or the turn's end. Pages are readable only within the agy prompt that delivered them and are dropped when it ends or agy exits. Results that include an image are not paged, and the tether logs that it cannot verify their delivery.
- The page note now says reading on is part of the same tool call, not another tool action. Under a prompt saying "Do not run other tools", the old note got 0 of 8 runs past page 1 (Neon and Hydrogen, low); the new one got 8 of 8.
- The image tool now also requires agy's `generate_image` call to carry Pi's prompt unchanged, as it already did for the name, paths and ratio. A rewritten prompt is refused with no retry and nothing published: as `ambiguous` when agy's tool call shows the change, or as `no_image` when only agy's permission request shows it (the tether refuses the call, so agy finishes without an image). On every recorded live call (four on 1.5.16, one on 1.5.30) agy passed the prompt through byte-identical; exact matching would also refuse a harmless normalisation such as trimmed whitespace, visibly rather than silently.
- Tests for review gaps that survived mutation: removal of the abort listener, a sign-in link on another host, `/agy-login` with arguments or while Pi is busy, a native tool other than the declared one, and the image block in the image tool's result.

## 0.1.10

- Record which agy conversation served each Pi session in Pi's journal (`pi-agy-tether:conversation`: Pi session id, agy conversation id, agy version, time; no content). The tether neither exports nor deletes agy's conversations; they stay in the tether home. A vendor value that is not a conversation id or version is recorded as a gap, not copied. The record is written as soon as agy creates the conversation, before any later open check. If Pi's journal cannot record it, the turn continues and the transport log says the conversation stays unmapped.
- Record each ACP usage counter agy sends on its own, including on a partial terminal and an explicit 0; a counter it did not send is journaled as not reported instead of 0, in the Pi usage and in reconciliation records. Input and output are converted only when the total proves the convention (input without cache and output with thoughts, or the reverse); without a total, with input or output missing, or without a unique match (including a total both conventions fit with different splits), both are kept exactly as sent and the record says the convention is unknown; nothing is derived. With no priced counter reported, the price stays unavailable instead of 0. Comparisons with the step database use only reported counters, a partial terminal never replaces readable step rows, and a price computed with unreported counters says it is a partial estimate.
- Journal available agy usage on unchecked versions and after reconciliation mismatches, with explicit confidence, in Pi and the optional flattrace recorder. Each step is appended and confirmed on its own: a failed append is logged by error code only, the other steps are still recorded, and only the unconfirmed step is retried at the next observation; a failed exit checkpoint does not stop cleanup or other processes' checkpoints.

## 0.1.9

- **Sign in once more after updating:** run `/agy-login`. agy now runs in the tether's own persistent home, `~/.local/share/pi-agy-tether/agy-home` (passed with agy's built-in `--gemini-dir`), shared by every Pi process. `/agy-login` signs that home in with agy's official flow; agy keeps and renews the login there like any install. The tether no longer links your own `~/.gemini` login into a per-process directory. agy 1.5.30 replaces that link when it refreshes the login, which stopped every turn with a false "login metadata symlink replaced" error.
- A missing or expired login now stops with agy's own "Authentication required" and points to `/agy-login`. `/agy-cli` and `/agy-doctor` show the agy home, whether agy accepted its login, the plan agy reports, and the account agy named at the last sign-in.
- Each session's agent recipe and core-tool hook now live in that session's private workspace (`.agents/`), so concurrent sessions never share them and nothing accumulates in the shared home. The home holds only what agy keeps, plus the tether's `toolPermission: strict` setting, written atomically.
- Run Pi tools on Antigravity CLI 1.5.30, which routes them through its generic `call_mcp_tool`. The tether had refused every Pi tool call there. It still authorizes only tools Pi declared for the session, on its own `pi` server.
- A tool call the tether refuses no longer ends the turn as a silent success. Every refused call is recorded on the Pi message as a `tool-denied` diagnostic (names only), however the turn ends. If the turn produced no reply, Pi shows an error naming the denied call and keeps the reported usage.
- The agy home must be an absolute, private directory owned by you; the tether refuses a linked or shared one, ignores a relative `XDG_DATA_HOME`, and gives no terminal sign-in command for a home it would refuse.
- The tether creates agy's `settings.json` only when no file exists and never rewrites an existing one. An existing file that is unreadable, invalid or not already `toolPermission: strict` stops with a diagnostic naming it.
- Support Antigravity CLI 1.5.23 and 1.5.24 for per-turn tool-handoff token usage, single-text tool-result clip reporting, and single-turn input budgeting (192,000-byte cutoff). The 10,240-byte tool-result cap is unchanged; 1.5.24 no longer adds 78 bytes of timestamps to those results.
- Bind Pi tool-handoff token usage to the exact Antigravity conversation step. Report zero additional spend only for verified siblings in a parallel tool batch. Leave unmatched or ambiguous episodes unavailable, resume after the missing boundary is verified, and never fold an earlier episode's spend into the final reply.
- Keep agy's capacity retry notices out of assistant replies and replay history. Report notice-only failures as errors with unavailable usage; only let Pi retry capacity failures before a Pi tool may have run. Do not treat vendor failures as successful startup checks or history imports. Start a fresh ACP session for the next turn after the recognized vendor `NOT_FOUND` response.
- Include agy 1.5.24 in the README's verified usage and 192,000-byte single-turn input limit lists.
- Return an exhausted Antigravity subscription quota as a non-retryable Pi error with the reset countdown when available, rather than as an assistant reply.
- Use Google's documented `AGY_CLI_DISABLE_AUTO_UPDATE=true` when launching Antigravity.

## 0.1.8

- Report token usage for Pi tool turns when using Antigravity CLI 1.5.12.

## 0.1.7

- Use only documented ACP session fields and explain how the tether uses Antigravity under its terms of service.
- Block Antigravity’s task management and resource listing and reading tools with a documented hook in the tether’s private configuration. Pi continues to manage its own tools.

## 0.1.6

- Sign in to Google from Pi with `/agy-login`. The official Antigravity CLI shows the Google link and saves the login. Escape cancels the flow, and Pi checks the offered models after sign-in.

## 0.1.5

- Keep Antigravity out of Pi’s working directory so large projects no longer trigger a recursive workspace scan. Pi’s tools still use the original directory.
- On Linux, retire Antigravity under host or cgroup memory pressure instead of applying a fixed per-process memory cutoff. Run `/agy-doctor` to see the active policy, or set `PI_AGY_TETHER_MEMORY_GUARD` to an explicit host reserve in KiB or `off`.
- Include anonymous, file-backed, and shared memory in termination diagnostics. An unexplained kill is not reported as likely out of memory without supporting kernel evidence.

## 0.1.4

- Enable `PI_AGY_TETHER_IMAGE_TOOL=1` to generate and edit images with `agy_generate_image`. Outputs stay in the Pi session’s artifact directory; reference images are staged without overwriting them.
- Enable `PI_AGY_TETHER_NATIVE_SEARCH=1` to let Antigravity search the web. Pi shows the opt-in once and displays each query, but search results stay inside Antigravity. Strict mode refuses native search.
- Attribute Antigravity’s reported token use to each Pi assistant message, including messages that end at a tool call. When usage cannot be attributed, leave it and cost unavailable rather than report zero. Displayed cost is an API-price equivalent, not an Antigravity subscription charge.
- Retire an Antigravity process that approaches the available memory budget. Interruptions are shown without retrying prompts or tools; the next request can restore history from Pi. Signal-exit messages distinguish measured memory evidence from an unexplained kill.
- Keep standing transport limitations in the tether log and `/agy-doctor`, not in routine notifications. Actual clips still show byte counts. A request that explicitly sets an unsupported generation control warns once per Pi session. Strict mode is unchanged.

## 0.1.3

- Discover every model family and thinking level Antigravity advertises for your account, including Gemini, Orchestrator, Claude, and GPT-OSS. Refresh old model lists, preserve fixed thinking settings, and show API-equivalent costs where list prices exist. Text-only models reject images instead of silently dropping them.
- Give each session its own private agent recipe without writing it in your project or changing the working directory.
- Stop before inference if a single history entry is too large to replay. Pi keeps the journal intact and does not rerun tools.
- Warn when Antigravity adds to or clips tool results, or when results can only be replayed as history text. Pi keeps the full results and does not retry tools.
- Warn when the effective tool list cannot be verified, when requested generation controls are ignored, or when system instructions move into the first user prompt. Only tools declared by Pi for the active session are authorized. Set `PI_AGY_TETHER_STRICT=1` to refuse these cases and unverified tool-result delivery instead.
- Report signal termination explicitly. The Antigravity client and tool server now report the installed tether version.

## 0.1.2

- Send long conversation history and summaries across multiple turns in the same session. If an oversized message cannot be split, show an error instead of silently losing part of the message.

## 0.1.1

- Report token usage from Antigravity in Pi. Where Gemini API list prices are available, Pi shows the equivalent API cost, not a charge to your subscription.
- Keep temporary session and Antigravity files in Pi’s runtime directory, so sessions can work when the data directory is read-only.

## 0.1.0 — First release

- Use Google's official `agy acp` in Pi with an existing official Antigravity sign-in. No API keys or separate account management.
- Discover the Gemini model families and thinking levels agy advertises to the account. Keep Pi's tools, transcript and compaction, including image blocks across restart.
- Reuse a successful agent proof per agy version and recipe format, while checking for agy's fallback every session. `PI_AGY_TETHER_VERIFY=always` runs the marker each time.
- Put the gateway-refused Pi preface verbatim at the start of the first real user prompt, never in the system instructions or marker turn.
- Warm sessions reuse the live ACP conversation. Disk resume replays Pi's history; it is not an agy cache-resume guarantee.
