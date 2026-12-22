# pi-agy-tether 0.1.15

**Long tool calls are no longer reported to the model as failed.**

Antigravity gives each Pi tool call 3 minutes. A render, build or test that ran longer was reported to the model as failed, so the model often ran it again, and the tether then started a new session. From this version, a call still running at 178 seconds gets an honest answer instead: the tool is still running in Pi, has not failed and must not be run again, and the model is asked to fetch the result with the tether's `pi_tether_result_page` tool once Pi has it. Pi runs the tool and keeps its normal tool call and result. Limits:

- If Antigravity's turn ends before the model reads the result, Pi still keeps it. Your next message starts a fresh Antigravity session from Pi's history, and a notice names the call.
- Within the turn, once a call has had that "still running" answer, a repeat of it with identical arguments, before its result was read, is pointed to that result instead of running again. Calls made together before any of them was answered, calls that differ in any argument, and calls after the result was read run normally.
- The answer at 178 seconds needs Pi's event loop to be responsive at that moment.
- The tether now reserves the name `pi_tether_result_page`. A Pi tool with that name is refused before anything is sent.

The 3-minute limit was measured on Antigravity 1.5.30, 1.6.0 and 1.6.1.

Also in this version:

- **Large messages are sent, not refused.** The tether keeps each Antigravity turn within 192,000 bytes of input, the point where the measured Antigravity versions cut a turn's input. A message larger than that, such as a big pasted file, is now carried verbatim and in order across several context parts that each fit, with images kept whole. If the tether has to replay an oversized earlier message as history (for example in a fresh session), it refuses the request before sending any of that history or the request.
- **Pin the agy the tether runs.** Antigravity updates itself, and your own `agy` sessions can replace the binary the tether uses; the tether's own launches never update it. To keep the tether on a build you have checked, copy the official `agy` binary (unchanged) to a private place and name it in `agy-cli.json` in the tether's data directory (see the README). The tether picks `agy` in this order: `PI_AGY_TETHER_CLI` if set, then the pin, then `agy` on your `PATH`. A pin that can't be used stops with an error and never falls back to another `agy`. `/agy-cli` shows which `agy` the last launch used and where it came from, and `/agy-doctor` checks the pinned copy against its recorded sha256 when one is recorded. The tether never installs, replaces or updates the `agy` on your `PATH`.
- **Antigravity 1.6.1 measured.** On 1.6.1, tool-result images up to 10,240 bytes reach the model, the 3-minute call limit applies, and the permission requests and usage records match 1.6.0. A 240-second Pi tool call completed once there. The recommended pin is an unchanged copy of the official 1.6.1.
- **Usage:** when Antigravity stops right after the model reads a result page (for example on a quota stop), that step's spend now stays in the turn's usage, flagged that anything after it is unknown.
- `/agy-doctor` and `/agy-cli` say the Antigravity allowance is unavailable: `agy usage` reports it only for your personal sign-in, not the tether's own.

- **Shared core 0.1.7.** The tether now uses `pi-tether-core` 0.1.7, the same core as the other current tethers, so Pi no longer warns at startup about two usage vocabularies and flattrace keeps one. Usage steps Pi's journal refuses are recorded at the next observation; a step whose write is uncertain is never written twice. The tether's private runtime directory is kept outside the session `TMPDIR`: a sandbox that lets a session write only there must provide one through `PI_TETHER_RUNTIME_DIR` (see the README).

Requires `pi-tether-core` 0.1.7 and Node `^22.12.0 || >=24.0.0`.
