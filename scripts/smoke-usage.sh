#!/usr/bin/env bash
# Real Pi with the source extension and an isolated recorded-data ACP fixture; no install.
# With a flattrace-pi extension path, verify terminal observations in its run too.
#
# This runs under `npm test`. It uses the Pi build this checkout pins in
# devDependencies (`npm ci` installs node_modules/.bin/pi) instead of whatever
# `pi` happens to be on PATH, so the guard tests the same build every time.
set -euo pipefail
repo=$(cd "$(dirname "$0")/.." && pwd)
pi=$repo/node_modules/.bin/pi
[[ -x $pi ]] || {
  printf 'Missing the pinned Pi dev CLI at %s; run npm ci first.\n' "$pi" >&2
  exit 1
}
recorder=${1:-}
# pi-tether-core's runtime directory holds the handoff unix socket, whose path
# the kernel bounds (sockaddr_un.sun_path: 108 bytes on Linux, 104 on macOS).
# Keep this script's own root short: /tmp is the shortest conventional base, and
# the inherited TMPDIR is used only when this process may not create a directory
# there. No path length is enforced here; the kernel bounds the socket and the
# core picks the base (see pi-tether-core src/runtime.ts). agy itself runs in the
# tether's persistent home under XDG_DATA_HOME.
proof=$(mktemp -d /tmp/pi-agy.XXXXXX 2>/dev/null) ||
  proof=$(mktemp -d "${TMPDIR:-/tmp}/pi-agy.XXXXXX")
trap 'rm -rf -- "$proof"' EXIT
printf 'Pinned Pi dev CLI: %s (%s)\n' "$pi" "$("$pi" --version 2>/dev/null || printf 'version unavailable')"
run_pi() (
  root=$1 marker=$2
  shift 2
  mkdir -p "$root"/{user-home/.gemini/antigravity-cli,agent,cwd,data,config,cache,state,runtime,tmp,trace,bin}
  chmod 700 "$root/runtime"
  : > "$root/user-home/.gemini/antigravity-cli/antigravity-oauth-token"
  cp "$repo/tests/fixtures/installed-acp.cjs" "$root/bin/agy"
  chmod +x "$root/bin/agy"
  printf '{"retry":{"enabled":false}}\n' > "$root/agent/settings.json"
  cd "$root/cwd"
  env -i PATH="$PATH" HOME="$root/user-home" TMPDIR="$root/tmp" \
    XDG_CONFIG_HOME="$root/config" XDG_DATA_HOME="$root/data" XDG_CACHE_HOME="$root/cache" \
    XDG_STATE_HOME="$root/state" XDG_RUNTIME_DIR="$root/runtime" PI_CODING_AGENT_DIR="$root/agent" \
    PI_AGY_TETHER_CLI="$root/bin/agy" PI_SKIP_VERSION_CHECK=1 PI_TELEMETRY=0 PI_OFFLINE=1 CI=1 \
    SMOKE_PI_WORKSPACE="$root/cwd" SMOKE_USAGE_FIXTURE="$repo/tests/fixtures/agy-1.5.24.json" \
    SMOKE_USAGE_EXIT_MARKER="$marker" SMOKE_GEMINI_DIR_LOG="$root/gemini-dirs.txt" \
    FLATTRACE_DIR="$root/trace" FLATTRACE_PI_STRICT=1 \
    ${PI_TETHER_RUNTIME_DIR:+"PI_TETHER_RUNTIME_DIR=$PI_TETHER_RUNTIME_DIR"} \
    "$pi" -ne -ns -np -nc --no-mcp --no-tools -e "$repo/index.ts" "$@" \
    --session "$root/turn.jsonl" --model pi-agy-tether/gemini-4-neon --mode json 'Recorded usage test.' \
    < /dev/null > "$root/events.jsonl"
)
extra=()
[[ ! $recorder ]] || extra+=(-e "$recorder")
run_pi "$proof/terminal" "" "${extra[@]}"
run_pi "$proof/checkpoint" "Fixture committed usage without an ACP terminal." \
  -e "$repo/tests/fixtures/exit-on-usage-marker.ts"
node - "$proof" "$recorder" "$repo/tests/fixtures/agy-1.5.24.json" <<'JS'
const assert = require('node:assert/strict');
const fs = require('node:fs');
const [proof, recorder, source] = process.argv.slice(2);
const root = `${proof}/terminal`;
const fixture = JSON.parse(fs.readFileSync(source, 'utf8')).cases.search;
const jsonl = file => fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
const usageRecords = journal => journal.filter(e => e.customType === 'pi-tether-core:usage/v1');
const journal = jsonl(`${root}/turn.jsonl`);
const sessionId = journal[0].id;
// The join key an archiving tool uses to find agy's own records for this Pi
// session: ids, version and time only, written when agy created the conversation.
const joins = journal.filter(e => e.type === 'custom' && e.customType === 'pi-agy-tether:conversation');
assert.ok(joins.length >= 1, 'journal records which agy conversation served this Pi session');
for (const { data } of joins) {
  assert.deepEqual(Object.keys(data).sort(), ['agyVersion', 'conversationId', 'piSessionId', 'timestamp']);
  assert.equal(data.piSessionId, sessionId);
  assert.match(data.conversationId, /^[0-9a-f-]{36}$/);
}
const stepSources = usageRecords(journal).map(e => e.data.source?.conversationId).filter(Boolean);
assert.ok(stepSources.length > 0 && stepSources.every(id => joins.some(j => j.data.conversationId === id)),
  'every step usage record names a recorded conversation');
const assistant = journal.find(e => e.type === 'message' && e.message?.role === 'assistant');
assert.equal(assistant.message.stopReason, 'stop');
const observations = usageRecords(journal).map(e => e.data);
const [a, b, turn] = observations;
assert.equal(observations.length, 3);
const keys = ['input', 'output', 'cacheRead', 'cacheWrite', 'reasoning', 'totalTokens'];
for (const [i, step] of [a, b].entries()) {
  assert.equal(step.scope, 'step');
  assert.equal(step.idx, fixture.inferences[i].idx);
  assert.deepEqual(keys.map(k => step[k]), fixture.inferences[i].counts);
  assert.equal(step.timestamp, new Date(1797033600000 + step.idx).toISOString());
  assert.equal(step.reconciliation.baselineIdx, fixture.baselineIndex);
  assert.match(step.source.conversationId, /^[0-9a-f-]{36}$/);
}
assert.equal(turn.scope, 'turn');
assert.equal(turn.messageEntryId, assistant.id);
assert.ok(journal.some(e => e.id === turn.turn.parentEntryId));
assert.deepEqual(keys.map(k => turn[k]), fixture.expectedEpisodes[0]);
assert.deepEqual(turn.reconciliation.contextTokens, { agyStep: fixture.used.at(-1), acp: fixture.used.at(-1) + 1 });
assert.equal(assistant.message.usage.transport.versionVerified, false);
assert.equal(assistant.message.usage.totalTokens, turn.contextTokens);
assert.equal(assistant.message.usage.cacheRead, turn.cacheRead);
assert.ok(journal.findIndex(e => e.data === a) < journal.indexOf(assistant));
for (const fact of observations) {
  assert.equal(fact.sessionId, sessionId);
  assert.deepEqual(fact.turn, turn.turn);
  assert.equal(fact.versionVerified, false);
  assert.equal(fact.basis, 'agy-step-db');
  assert.match(fact.reason, /not been verified/);
}
const agyHomes = arm => {
  // Since 0.1.9 agy runs in the tether's persistent home under XDG_DATA_HOME,
  // never in the per-run runtime directory, and the tether deletes nothing there
  // (it holds the login). Every arm must use exactly that home and leave it in place.
  const lines = fs.readFileSync(`${proof}/${arm}/gemini-dirs.txt`, 'utf8').trim().split('\n').filter(Boolean);
  assert.ok(lines.length > 0, `${arm} arm recorded agy's home`);
  for (const dir of lines) {
    assert.equal(dir, `${proof}/${arm}/data/pi-agy-tether/agy-home`, `${arm} used the tether's own agy home`);
    assert.ok(fs.statSync(dir).isDirectory(), `${arm} left agy's persistent home in place: ${dir}`);
  }
  return lines;
};
agyHomes('terminal');
if (recorder) {
  const files = fs.readdirSync(`${root}/trace`, { recursive: true }).filter(x => x.endsWith('.jsonl'));
  const rows = files.flatMap(file => jsonl(`${root}/trace/${file}`));
  const observed = rows.filter(e => e.event === 'tether.usage');
  assert.deepEqual(observed.map(e => e.data), observations);
  assert.equal(new Set(observed.map(e => e.run)).size, 1);
}
console.log(`Pi journal ${recorder ? 'and selected flattrace run ' : ''}retain ${observations.length} agy usage records; totals ${keys.map(k => `${k}=${turn[k]}`).join(', ')}; version and mismatch flagged.`);

const interrupted = jsonl(`${proof}/checkpoint/turn.jsonl`);
const ready = interrupted.findIndex(e => e.customType === 'test:exit-checkpoint-ready');
assert.ok(ready >= 0, 'test reached process.exit() while ACP prompt was pending');
assert.ok(!interrupted.some(e => e.type === 'message' && e.message?.role === 'assistant'),
  'interrupted prompt did not persist a completed assistant message');
agyHomes('checkpoint');
const checkpoint = usageRecords(interrupted);
assert.equal(checkpoint.length, fixture.inferences.length, 'synchronous exit checkpoint must retain all late DB steps');
for (const [i, entry] of checkpoint.entries()) {
  const step = entry.data;
  assert.ok(interrupted.indexOf(entry) > ready, 'no late usage was journaled before process.exit()');
  assert.equal(step.scope, 'step');
  assert.equal(step.sessionId, interrupted[0].id);
  assert.equal(step.idx, fixture.inferences[i].idx);
  assert.deepEqual(keys.map(k => step[k]), fixture.inferences[i].counts);
  assert.equal(step.reconciliation.phase, 'retired');
  assert.equal(step.reconciliation.baselineIdx, fixture.baselineIndex);
  assert.equal(step.basis, 'agy-step-db');
  assert.equal(step.versionVerified, false);
  assert.match(step.reason, /without an observed ACP terminal/);
  assert.equal(step.messageEntryId, null);
  assert.ok(interrupted.some(e => e.id === step.turn?.parentEntryId), 'late usage stays bound to its initiating Pi turn');
}
console.log(`Pi synchronous exit checkpoint retained ${checkpoint.length} late DB steps; no ACP terminal or Pi assistant completion.`);
JS
