#!/usr/bin/env node
// Offline ACP fixture for the external installed-Pi loading boundary.
const { appendFileSync, mkdirSync, readFileSync, readdirSync, realpathSync } = require('node:fs');
const { join } = require('node:path');
const assert = require('node:assert/strict');
const { createInterface } = require('node:readline');
const { randomUUID } = require('node:crypto');
const args = process.argv.slice(2);
if (args[0] !== 'acp') process.exit(1);
assert.equal(process.env.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');
const quota = process.env.SMOKE_QUOTA_FIXTURE ? JSON.parse(readFileSync(process.env.SMOKE_QUOTA_FIXTURE, 'utf8')) : null;
const recorded = process.env.SMOKE_USAGE_FIXTURE
  ? JSON.parse(readFileSync(process.env.SMOKE_USAGE_FIXTURE, 'utf8')).cases.search : null;
const arg = name => args.includes(name) ? args[args.indexOf(name)+1] : undefined;
// Let a caller prove which private runtime directory this fixture was given.
if (process.env.SMOKE_GEMINI_DIR_LOG) appendFileSync(process.env.SMOKE_GEMINI_DIR_LOG, `${arg('--gemini-dir')}\n`);
const agent = arg('--agent');
// The recipe and core-tool hook live in the session's private workspace.
const recipe = agent ? readFileSync(join(process.cwd(), '.agents', 'agents', agent, 'agent.md'), 'utf8') : '';
if (agent) assert.match(readFileSync(join(process.cwd(), '.agents', 'hooks.json'), 'utf8'), /PreToolUse/);
// empty: refusal then no reply; mixed: text then refusal; rpc: refusal then a failed prompt call.
const denied = process.env.SMOKE_DENIED;
let pendingPrompt;
const marker = recipe.match(/Tether session marker: (\w+)/)?.[1];
const sessionId = randomUUID();
const modelId = recorded ? 'gemini-4-neon' : 'gemini-4-hydrogen';
const modelName = recorded ? 'Gemini 4 Neon' : 'Gemini 4 Hydrogen';
function varint(value) {
  const out = [];
  for (; value > 127; value = Math.floor(value / 128)) out.push((value % 128) | 128);
  return Buffer.from([...out, value]);
}
const scalar = (tag, value) => Buffer.concat([varint(tag * 8), varint(value)]);
const nested = (tag, value) => Buffer.concat([varint(tag * 8 + 2), varint(value.length), value]);
function replayDb(create) {
  const { DatabaseSync } = require('node:sqlite');
  const dir = join(arg('--gemini-dir'), 'antigravity-cli', 'conversations');
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(join(dir, `${sessionId}.db`));
  try {
    if (create) {
      db.exec('CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB)');
      db.prepare('INSERT INTO steps VALUES(?, 15, ?)').run(recorded.baselineIndex, Buffer.alloc(0));
    } else {
      const insert = db.prepare('INSERT OR REPLACE INTO steps VALUES(?, 15, ?)');
      for (const {idx, sourceIdx, execution, counts: [input, output, cacheRead, cacheWrite, reasoning]} of recorded.inferences) {
        insert.run(idx, Buffer.concat([
          nested(1, Buffer.concat([scalar(1, 1797033600), scalar(2, idx * 1e6)])),
          nested(9, Buffer.concat([scalar(2, input), scalar(3, output), scalar(4, cacheWrite), scalar(5, cacheRead), scalar(9, reasoning)])),
          nested(20, Buffer.concat([scalar(2, sourceIdx), scalar(3, execution), nested(4, Buffer.from(sessionId))])),
        ]));
      }
    }
  } finally { db.close(); }
}
let model = modelId, effort = 'high';
const opts = () => [
  { id: 'model', currentValue: model, options: [{ value: modelId, name: modelName }] },
  { id: 'thought_level', currentValue: effort, options: ['minimal', 'low', 'medium', 'high'].map(value => ({ value, name: value })) },
];
const send = fields => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...fields })}\n`);
const update = value => send({method: 'session/update', params: {sessionId, update: value}});
createInterface({ input: process.stdin }).on('line', line => {
  const { method, id, params, result: answer } = JSON.parse(line);
  if (!method && id === 'perm-denied') {
    // agy 1.5.30 then ends the turn without a reply.
    assert.deepEqual(answer, { outcome: { outcome: 'cancelled' } });
    if (denied === 'rpc') send({ id: pendingPrompt, error: { code: -32603, message: 'fixture prompt failure' } });
    else send({ id: pendingPrompt, result: { stopReason: 'end_turn',
      usage: { inputTokens: 900, outputTokens: 40, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 10, totalTokens: 940 } } });
    return;
  }
  const respond = result => send({ id, result });
  switch (method) {
    case 'initialize':
      respond({ agentInfo: { version: quota ? '1.5.24' : recorded ? '1.5.25' : '1.5.16' }, agentCapabilities: {promptCapabilities: {image: true}} });
      break;
    case 'session/new':
      // The probe and conversation must not point agy's crawler at Pi's cwd.
      assert.equal(realpathSync(params.cwd), process.cwd());
      assert.notEqual(process.cwd(), process.env.SMOKE_PI_WORKSPACE);
      // Only the tether's own .agents, never Pi's files.
      assert.deepEqual(readdirSync(process.cwd()).filter(name => name !== '.agents'), []);
      if (recorded) replayDb(true);
      respond({ sessionId, configOptions: opts(), models: {availableModels: [{modelId, name: modelName}]} });
      break;
    case 'session/set_config_option':
      if (params.configId === 'model') model = params.value;
      if (params.configId === 'thought_level') effort = params.value;
      respond({ configOptions: opts() });
      break;
    case 'session/prompt': {
      const markerPrompt = params.prompt.some(block => block.text === 'Reply with the tether session marker only.');
      if (!markerPrompt && quota) {
        appendFileSync(process.env.SMOKE_QUOTA_PROMPTS, 'prompt\n');
        for (const text of quota.text) update({sessionUpdate: 'agent_message_chunk', content: {type: 'text', text}});
        respond({stopReason: quota.rawStopReason});
        break;
      }
      if (!markerPrompt && denied) {
        // agy 1.5.30's generic MCP call for a tool Pi never declared.
        pendingPrompt = id;
        if (denied === 'mixed') update({sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: 'I will check.'}});
        const rawInput = { ServerName: 'pi', ToolName: 'not_a_pi_tool', Arguments: { secret: 'must-not-leak' } };
        send({ id: 'perm-denied', method: 'session/request_permission', params: { sessionId, options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }],
          toolCall: { sessionUpdate: 'tool_call', toolCallId: 'call_denied', name: 'call_mcp_tool', status: 'pending', kind: 'execute', title: 'MCP Tool not_a_pi_tool', args: rawInput, rawInput } } });
        break;
      }
      if (!markerPrompt && recorded) {
        // Replay recorded counters with an unchecked version and a deliberately
        // wrong occupancy. No ACP spend split: Pi must get it from the DB.
        replayDb(false);
        if (process.env.SMOKE_USAGE_EXIT_MARKER) {
          // SQLite has closed after committing the rows. Leave the ACP request
          // pending, with neither a handoff nor a terminal usage observation.
          update({sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: process.env.SMOKE_USAGE_EXIT_MARKER}});
          break;
        }
        update({sessionUpdate: 'usage_update', used: recorded.used.at(-1) + 1, size: 131072});
      }
      if (!markerPrompt && /^tools: \[search_web\]$/m.test(recipe)) {
        update({sessionUpdate: 'tool_call', name: 'search_web', toolCallId: 'search-smoke', status: 'in_progress', rawInput: {query: 'smoke query'}});
        update({sessionUpdate: 'tool_call_update', toolCallId: 'search-smoke', status: 'completed', rawOutput: 'must not leak'});
      }
      update({sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: markerPrompt ? marker : 'ACP smoke OK'}});
      respond({stopReason: 'end_turn'});
      break;
    }
    default:
      send({id,error:{code:-32601,message:`Unexpected fixture method: ${method}`}});
  }
});
