import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { PromptUsage } from '../src/prompt-usage.js';

const session = '54321000-0000-4000-a000-000000000001';
const foreign = '54321000-0000-4000-a000-000000000002';
const name = 'mcp_pi_read';
const witness = (toolCallId: string) => ({ toolCallId, toolName: name });
const scalar = (field: number, value: number) => [field << 3, value];
const message = (field: number, data: number[]) => {
  const tag = (field << 3) | 2;
  return [...(tag < 128 ? [tag] : [(tag & 127) | 128, tag >> 7]), data.length, ...data];
};
const str = (field: number, text: string) => message(field, [...Buffer.from(text)]);
const origin = (idx: number, execution: number, conversation = session) =>
  message(20, [...scalar(2, idx), ...scalar(3, execution), ...str(4, conversation)]);

function setup(run: (fixture: {
  prompt: PromptUsage;
  inference: (idx: number, exe: number, input: number, output: number, conversation?: string) => void;
  tool: (idx: number, exe: number, id: string, conversation?: string) => void;
}) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'sol-agy-witness-'));
  mkdirSync(join(dir, 'conversations'));
  const db = new DatabaseSync(join(dir, 'conversations', `${session}.db`));
  try {
    db.exec('CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB)');
    const insert = db.prepare('INSERT INTO steps VALUES(?, ?, ?)');
    const prompt = PromptUsage.begin(dir, session, '1.5.23');
    run({ prompt,
      inference: (idx, exe, input, output, conversation) => insert.run(idx, 15, Buffer.from([
        ...origin(idx, exe, conversation), ...message(9, [...scalar(2, input), ...scalar(3, output)]),
      ])),
      tool: (idx, exe, id, conversation) => insert.run(idx, 132, Buffer.from([
        ...origin(idx, exe, conversation), ...message(4, [...str(1, id), ...str(2, name)]),
      ])),
    });
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
}

it('rejects equal occupancy and matching call id when the tool execution is different', () => setup(({ prompt, inference, tool }) => {
  inference(3, 5, 65, 10);
  tool(4, 6, 'same-id');
  expect(prompt.handoff(75, witness('same-id')).present).toBe(false);
}));

it('rejects a duplicated tool id even if the earlier row looks exactly right', () => setup(({ prompt, inference, tool }) => {
  inference(3, 5, 65, 10);
  tool(4, 5, 'duplicate');
  tool(5, 5, 'duplicate');
  expect(prompt.handoff(75, witness('duplicate')).present).toBe(false);
}));

it('reports zero only for the second identified tool from a charged inference', () => setup(({ prompt, inference, tool }) => {
  inference(3, 5, 65, 10);
  tool(4, 5, 'first');
  expect(prompt.handoff(75, witness('first'))).toMatchObject({ present: true, totalTokens: 75 });
  tool(5, 5, 'second');
  expect(prompt.handoff(undefined, witness('second'))).toMatchObject({ present: true, totalTokens: 0 });
  expect(prompt.handoff(undefined, witness('missing')).present).toBe(false);
}));

it('recovers a delayed boundary only after the missing exact call and inference both appear', () => setup(({ prompt, inference, tool }) => {
  inference(3, 5, 65, 10);
  tool(4, 5, 'first');
  expect(prompt.handoff(75, witness('first')).totalTokens).toBe(75);
  expect(prompt.handoff(undefined, witness('delayed')).present).toBe(false);
  inference(5, 6, 55, 5);
  tool(6, 6, 'delayed');
  inference(7, 7, 85, 5);
  tool(8, 7, 'current');
  expect(prompt.handoff(90, witness('current'))).toMatchObject({ present: true, input: 85, totalTokens: 90 });
  inference(9, 8, 35, 5);
  expect(prompt.terminal({ inputTokens: 240, outputTokens: 25, totalTokens: 265 }, 40)).toMatchObject({ present: true, totalTokens: 40 });
}));

it('does not silently charge a foreign conversation row in an otherwise witnessed episode', () => setup(({ prompt, inference, tool }) => {
  inference(3, 4, 30, 5, foreign);
  inference(4, 5, 65, 10);
  tool(5, 5, 'local');
  const usage = prompt.handoff(75, witness('local'));
  if (usage.present) expect(usage).toMatchObject({ input: 65, output: 10, totalTokens: 75 });
}));

it('does not shift a late internal inference from an already witnessed interval onto terminal', () => setup(({ prompt, inference, tool }) => {
  // The tool and its originating inference persist first. A distinct internal
  // inference from BEFORE that witness becomes readable before the terminal.
  inference(4, 5, 65, 10);
  tool(5, 5, 'local');
  const first = prompt.handoff(75, witness('local'));
  if (first.present) expect(first.totalTokens).toBe(75);
  inference(3, 4, 30, 5);
  inference(6, 6, 85, 5);
  const terminal = prompt.terminal({ inputTokens: 180, outputTokens: 20, totalTokens: 200 }, 90);
  if (terminal.present) expect(terminal).toMatchObject({ input: 85, output: 5, totalTokens: 90 });
}));
