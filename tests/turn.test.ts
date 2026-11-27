import { test } from 'node:test';
import assert from 'node:assert';
import type { DatabaseSync } from 'node:sqlite';
import { openDb, migrate } from '../src/db.ts';
import { importAgent } from '../src/registry.ts';
import { createRoom, roomMembers, type Room } from '../src/rooms.ts';
import type { Member } from '../src/rooms.ts';
import { codexEngine } from '../src/engines/codex.ts';
import type { EngineAdapter } from '../src/engines/types.ts';
import { STRICTER_REPROMPT } from '../src/reply.ts';
import { runTurn, type SpawnFn } from '../src/turn.ts';

const BLOCK = '\n\n```json\n{"mentions":[],"replyTo":null,"vote":null}\n```';

function codexStdout(text: string): string {
  return [
    `{"type":"item.completed","item":{"type":"agent_message","text":${JSON.stringify(text)}}}`,
    '{"type":"turn.completed","usage":{"input_tokens":100,"cached_input_tokens":40,"output_tokens":10}}',
  ].join('\n');
}

const okStdout = codexStdout(`Looks fine.${BLOCK}`);
const proseOnly = codexStdout('Looks fine, no block here.');

type Call = { cmd: string; argv: string[]; stdin: string; cwd: string };

function recorder(outputs: string[]) {
  const calls: Call[] = [];
  const fn: SpawnFn = async (cmd, argv, stdin, options) => {
    calls.push({ cmd, argv, stdin, cwd: options.cwd });
    const stdout = outputs[Math.min(calls.length - 1, outputs.length - 1)]!;
    return { stdout, stderr: '', code: 0, timedOut: false, startError: null };
  };
  return { fn, calls };
}

const hangingSpawn: SpawnFn = async () => ({
  stdout: '', stderr: '', code: null, timedOut: true, startError: null,
});

function fixture(): { db: DatabaseSync; room: Room; member: Member } {
  const db = openDb(':memory:');
  migrate(db);
  const agent = importAgent(db, { engine: 'codex', model: 'gpt-5-codex', name: 'Nadia' });
  const room = createRoom(db, { name: 'r', projectPath: process.cwd(), memberIds: [agent.id] });
  return { db, room, member: roomMembers(db, room.id)[0]! };
}

function countTurns(db: DatabaseSync, status: string): number {
  return (db.prepare('SELECT COUNT(*) AS n FROM turns WHERE status = ?')
    .get(status) as { n: number }).n;
}

function base(f: ReturnType<typeof fixture>, spawn: SpawnFn) {
  return {
    room: f.room, member: f.member, instruction: 'Review this.',
    artifact: null, summary: null, engines: { codex: codexEngine }, spawn,
  };
}

test('a compliant turn posts one message and records usage', async () => {
  const f = fixture();
  const spawn = recorder([okStdout]);
  const out = await runTurn(f.db, base(f, spawn.fn));
  assert.equal(out.status, 'ok');
  assert.equal(out.message!.author, 'Nadia');
  assert.equal(out.message!.text, 'Looks fine.');
  assert.equal(out.retried, false);
  assert.deepEqual(out.usage, { totalInput: 100, uncachedInput: 60, output: 10 });
  assert.equal(countTurns(f.db, 'ok'), 1);
  assert.equal(spawn.calls[0]!.cmd, 'codex');
  assert.ok(spawn.calls[0]!.argv.includes(f.room.projectPath));
  assert.equal(spawn.calls[0]!.cwd, f.room.projectPath);
});

// Review Focus 4
test('an unparseable reply is retried exactly once, then recorded as unparsed', async () => {
  const f = fixture();
  const spawn = recorder([proseOnly, proseOnly]);
  const out = await runTurn(f.db, base(f, spawn.fn));
  assert.equal(spawn.calls.length, 2);
  assert.ok(spawn.calls[1]!.stdin.includes(STRICTER_REPROMPT));
  assert.equal(out.retried, true);
  assert.equal(out.status, 'unparsed');
  assert.ok(out.message, 'the prose is still posted to the room');
  assert.equal(out.message!.text, 'Looks fine, no block here.');
});

test('a retry that complies the second time is an ok turn', async () => {
  const f = fixture();
  const spawn = recorder([proseOnly, okStdout]);
  const out = await runTurn(f.db, base(f, spawn.fn));
  assert.equal(spawn.calls.length, 2);
  assert.equal(out.status, 'ok');
  assert.equal(out.retried, true);
});

// Review Focus 1
test('a hung process is killed at the timeout and recorded as failed, not thrown', async () => {
  const f = fixture();
  const out = await runTurn(f.db, { ...base(f, hangingSpawn), timeoutMs: 50 });
  assert.equal(out.status, 'failed');
  assert.equal(out.message, null);
  assert.equal(countTurns(f.db, 'failed'), 1);
});

// Review Focus 1
test('an engine that throws is recorded as failed and never posts as the member', async () => {
  const f = fixture();
  const exploding: EngineAdapter = {
    ...codexEngine,
    parse() { throw new Error('Failed to authenticate'); },
  };
  const out = await runTurn(f.db, {
    ...base(f, recorder([okStdout]).fn), engines: { codex: exploding },
  });
  assert.equal(out.status, 'failed');
  assert.equal(out.message, null);
  assert.match(out.reason!, /Failed to authenticate/);
  assert.equal(countTurns(f.db, 'failed'), 1);
});

// Review Focus 1
test('a member whose engine has no adapter fails instead of throwing', async () => {
  const f = fixture();
  const out = await runTurn(f.db, { ...base(f, recorder([okStdout]).fn), engines: {} });
  assert.equal(out.status, 'failed');
  assert.equal(out.message, null);
});

test('the prompt carries only what the member has not seen', async () => {
  const f = fixture();
  const spawn = recorder([okStdout]);
  await runTurn(f.db, base(f, spawn.fn));
  const second = recorder([okStdout]);
  await runTurn(f.db, base(f, second.fn));
  assert.ok(!second.calls[0]!.stdin.includes('Looks fine.'),
    'its own previous message is not replayed to it');
});

// Found in live verification: codex writes "Reading prompt from stdin..." to
// stderr as progress, then reports the real error in its stdout stream. The
// exit code was checked first, so the human was shown the progress line.
test('a provider error in stdout beats progress noise on stderr', async () => {
  const f = fixture();
  const noisy: SpawnFn = async () => ({
    stdout: '{"type":"turn.failed","error":{"message":"model not in accessible catalog"}}',
    stderr: 'Reading prompt from stdin...\n',
    code: 1,
    timedOut: false,
    startError: null,
  });
  const out = await runTurn(f.db, { ...base(f, noisy), engines: { codex: codexEngine } });
  assert.equal(out.status, 'failed');
  assert.match(out.reason!, /accessible catalog/);
});

test('a non-zero exit with nothing useful anywhere still names the binary', async () => {
  const f = fixture();
  const bare: SpawnFn = async () => ({
    stdout: '', stderr: '', code: 3, timedOut: false, startError: null,
  });
  const out = await runTurn(f.db, base(f, bare));
  assert.match(out.reason!, /exited with code 3/);
});

// ---- Task 6: worktrees, votes and threading -------------------------------

import { appendMessage } from '../src/transcript.ts';
import { VOTE_REPROMPT } from '../src/reply.ts';
import { normaliseChoice } from '../src/polls.ts';
import { ZERO_USAGE } from '../src/engines/types.ts';
import type { RunArgs } from '../src/engines/types.ts';

const voteBlock = (vote: string | null): string =>
  `\n\n\`\`\`json\n{"mentions":[],"replyTo":null,"vote":${JSON.stringify(vote)}}\n\`\`\``;

const blockWithNullVote = codexStdout(`I would wait.${voteBlock(null)}`);
const blockWithApprove = codexStdout(`Ship it.${voteBlock('approve')}`);
const blockWithNonsenseVote = codexStdout(`Maybe later.${voteBlock('maybe later')}`);

const replyingTo = (id: number): string => codexStdout(
  `Answering that.\n\n\`\`\`json\n{"mentions":[],"replyTo":${id},"vote":null}\n\`\`\``,
);

/** An adapter that records the RunArgs it was handed. */
function recordingEngine(): EngineAdapter & { args: RunArgs[] } {
  const args: RunArgs[] = [];
  return {
    id: 'codex',
    args,
    argv(a: RunArgs) { args.push(a); return ['exec']; },
    parse: () => ({ text: `Fine.${BLOCK}`, usage: ZERO_USAGE }),
  } as EngineAdapter & { args: RunArgs[] };
}

test('a turn runs in the cwd it was given, not the room project folder', async () => {
  const f = fixture();
  const spawn = recorder([okStdout]);
  await runTurn(f.db, { ...base(f, spawn.fn), cwd: '/tmp/worktree' });
  assert.equal(spawn.calls[0]!.cwd, '/tmp/worktree');
});

test('a turn with no cwd still runs in the room project folder', async () => {
  const f = fixture();
  const spawn = recorder([okStdout]);
  await runTurn(f.db, base(f, spawn.fn));
  assert.equal(spawn.calls[0]!.cwd, f.room.projectPath);
});

test('write and cwd are passed to the adapter, and write is false unless asked for', async () => {
  const f = fixture();
  const engine = recordingEngine();
  const spawn = recorder([okStdout]);
  await runTurn(f.db, { ...base(f, spawn.fn), engines: { codex: engine } });
  assert.equal(engine.args[0]!.write, undefined);

  await runTurn(f.db, {
    ...base(f, spawn.fn), engines: { codex: engine }, write: true, cwd: '/tmp/worktree',
  });
  assert.equal(engine.args[1]!.write, true);
  assert.equal(engine.args[1]!.cwd, '/tmp/worktree');
});

// Review Focus 4
test('a reply with no usable vote is retried once with the vote re-prompt, then posted', async () => {
  const f = fixture();
  const spawn = recorder([blockWithNullVote, blockWithNullVote]);
  const out = await runTurn(f.db, {
    ...base(f, spawn.fn), voteOptions: ['approve', 'reject'],
  });
  assert.equal(spawn.calls.length, 2);
  assert.ok(spawn.calls[1]!.stdin.includes(VOTE_REPROMPT));
  assert.ok(!spawn.calls[1]!.stdin.includes(STRICTER_REPROMPT),
    'the block was there; only the vote was missing');
  assert.equal(out.status, 'ok');
  assert.ok(out.message, 'the prose is still posted');
  assert.equal(normaliseChoice(out.data!.vote, ['approve', 'reject']), null);
});

// Review Focus 4
test('a vote outside the options is retried, then recorded as it was said', async () => {
  const f = fixture();
  const spawn = recorder([blockWithNonsenseVote, blockWithApprove]);
  const out = await runTurn(f.db, {
    ...base(f, spawn.fn), voteOptions: ['approve', 'reject'],
  });
  assert.equal(spawn.calls.length, 2);
  assert.equal(out.data!.vote, 'approve');
  assert.equal(out.retried, true);
});

test('a usable vote is not retried, and a vote is only required when options are given', async () => {
  const f = fixture();
  const withVote = recorder([blockWithApprove]);
  await runTurn(f.db, { ...base(f, withVote.fn), voteOptions: ['approve', 'reject'] });
  assert.equal(withVote.calls.length, 1);

  const noOptions = recorder([blockWithNullVote]);
  await runTurn(f.db, base(f, noOptions.fn));
  assert.equal(noOptions.calls.length, 1);
});

// Review Focus 5
test('a replyTo that is not a message in this room is dropped, not stored', async () => {
  const f = fixture();
  const otherRoom = createRoom(f.db,
    { name: 'other', projectPath: process.cwd(), memberIds: [] });
  const elsewhere = appendMessage(f.db,
    { roomId: otherRoom.id, author: 'dillan', text: 'elsewhere' });

  const out = await runTurn(f.db, base(f, recorder([replyingTo(elsewhere.id)]).fn));
  assert.equal(out.message!.replyTo, null);

  const absurd = await runTurn(f.db, base(f, recorder([replyingTo(999999)]).fn));
  assert.equal(absurd.message!.replyTo, null);
});

test('a replyTo naming a real message in this room is kept', async () => {
  const f = fixture();
  const mine = appendMessage(f.db, { roomId: f.room.id, author: 'dillan', text: 'question' });
  const out = await runTurn(f.db, base(f, recorder([replyingTo(mine.id)]).fn));
  assert.equal(out.message!.replyTo, mine.id);
});
