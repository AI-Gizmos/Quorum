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
