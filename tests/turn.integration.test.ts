// Drives runTurn through the REAL nodeSpawn against /bin/sh stubs.
// Every other turn test injects a fake spawn, so none of them touches a real
// pipe, a real exit code or a real working directory. Three defects lived in
// exactly that gap.
import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { openDb, migrate } from '../src/db.ts';
import { importAgent } from '../src/registry.ts';
import { createRoom, roomMembers, type Member, type Room } from '../src/rooms.ts';
import type { EngineAdapter } from '../src/engines/types.ts';
import { ZERO_USAGE } from '../src/engines/types.ts';
import { runTurn, nodeSpawn } from '../src/turn.ts';

/** An adapter that runs an arbitrary shell command instead of a real CLI. */
function shellEngine(script: string, id: 'codex' | 'claude' = 'codex'): EngineAdapter {
  return {
    id,
    command: '/bin/sh',
    argv: () => ['-c', script],
    parse: (stdout: string) => ({ text: stdout.trim(), usage: ZERO_USAGE }),
  };
}

function fixture(projectPath = process.cwd()): { db: DatabaseSync; room: Room; member: Member } {
  const db = openDb(':memory:');
  migrate(db);
  const agent = importAgent(db, { engine: 'codex', model: 'm', name: 'Nadia' });
  const room = createRoom(db, { name: 'r', projectPath, memberIds: [agent.id] });
  return { db, room, member: roomMembers(db, room.id)[0]! };
}

function turnInput(f: ReturnType<typeof fixture>, engine: EngineAdapter, instruction = 'go') {
  return {
    room: f.room, member: f.member, instruction, artifact: null, summary: null,
    engines: { codex: engine }, timeoutMs: 4000,
  };
}

// Review Focus 1
test('a large prompt to a process that exits immediately does not crash the server', async () => {
  const f = fixture();
  // The real failure: >64KB of stdin to a child that never drains it raises
  // EPIPE on the stdin stream, which without a listener is an uncaught
  // exception that takes the whole process down.
  await runTurn(f.db, {
    ...turnInput(f, shellEngine('exit 0')),
    instruction: 'x'.repeat(200_000),
  });
  assert.ok(true, 'still running');
});

test('a binary that is not on PATH fails with a reason and does not retry', async () => {
  const f = fixture();
  const missing: EngineAdapter = {
    id: 'codex',
    command: 'quorum-no-such-binary-xyz',
    argv: () => [],
    parse: () => ({ text: '', usage: ZERO_USAGE }),
  };
  const out = await runTurn(f.db, {
    ...turnInput(f, missing),
  });
  assert.equal(out.status, 'failed');
  assert.equal(out.message, null);
  assert.match(out.reason ?? '', /could not start|ENOENT/i);
});

// Review Focus 1
test('a non-zero exit fails with the stderr text as the reason', async () => {
  const f = fixture();
  const out = await runTurn(f.db, turnInput(f,
    shellEngine('echo "model not in accessible catalog" >&2; exit 2')));
  assert.equal(out.status, 'failed');
  assert.equal(out.message, null);
  assert.match(out.reason ?? '', /accessible catalog/);
});

// Review Focus 1
test('a hung process is killed at the timeout without an uncaught error', async () => {
  const f = fixture();
  const out = await runTurn(f.db, {
    ...turnInput(f, shellEngine('sleep 30')),
    instruction: 'y'.repeat(200_000),
    timeoutMs: 300,
  });
  assert.equal(out.status, 'failed');
  assert.match(out.reason ?? '', /timed out/i);
});

test('the member process runs in the room project folder, not the server cwd', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quorum-project-'));
  const f = fixture(dir);
  const out = await runTurn(f.db, turnInput(f, {
    ...shellEngine('pwd'),
    parse: (stdout: string) => ({
      text: `${stdout.trim()}\n\n\`\`\`json\n{"mentions":[],"replyTo":null,"vote":null}\n\`\`\``,
      usage: ZERO_USAGE,
    }),
  }));
  assert.equal(out.status, 'ok');
  assert.equal(fs.realpathSync(out.message!.text), fs.realpathSync(dir));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a process that says nothing fails rather than posting an empty message', async () => {
  const f = fixture();
  const out = await runTurn(f.db, turnInput(f, shellEngine('exit 0')));
  assert.equal(out.status, 'failed');
  assert.equal(out.message, null);
});
