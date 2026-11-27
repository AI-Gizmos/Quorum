import { test } from 'node:test';
import assert from 'node:assert';
import type { DatabaseSync } from 'node:sqlite';
import { openDb, migrate } from '../src/db.ts';
import { importAgent } from '../src/registry.ts';
import { createRoom } from '../src/rooms.ts';
import { codexEngine } from '../src/engines/codex.ts';
import type { SpawnFn } from '../src/turn.ts';
import { postHumanMessage, type Deps } from '../src/router.ts';

function reply(text: string, mentions: string[] = []): string {
  const body = `${text}\n\n\`\`\`json\n${JSON.stringify({ mentions, replyTo: null, vote: null })}\n\`\`\``;
  return [
    `{"type":"item.completed","item":{"type":"agent_message","text":${JSON.stringify(body)}}}`,
    '{"type":"turn.completed","usage":{"input_tokens":100,"cached_input_tokens":40,"output_tokens":10}}',
  ].join('\n');
}

/** Which member a prompt belongs to: the prompt tells the member its own name. */
function addressee(stdin: string, names: string[]): string {
  return names.find(n => stdin.includes(`You are @${n} in this room.`)) ?? '';
}

function world(names: string[]) {
  const db = openDb(':memory:');
  migrate(db);
  const ids = names.map(name => importAgent(db, { engine: 'codex', model: 'gpt-5-codex', name }).id);
  const room = createRoom(db, { name: 'r', projectPath: process.cwd(), memberIds: ids });
  return { db, roomId: room.id, names };
}

/** A spawn that answers per member, and records how many ran at once. */
function scripted(names: string[], script: Record<string, { text: string; mentions?: string[] }>) {
  let inFlight = 0;
  let peak = 0;
  let started = 0;
  const fn: SpawnFn = async (_cmd, _argv, stdin) => {
    inFlight++;
    started++;
    peak = Math.max(peak, inFlight);
    await new Promise(r => setTimeout(r, 5));
    const who = addressee(stdin, names);
    const line = script[who] ?? { text: 'nothing to add' };
    inFlight--;
    return {
      stdout: reply(line.text, line.mentions ?? []),
      stderr: '', code: 0, timedOut: false, startError: null,
    };
  };
  return { fn, peak: () => peak, calls: () => started };
}

function deps(spawn: SpawnFn, extra: Partial<Deps> = {}): Deps {
  return { engines: { codex: codexEngine }, spawn, ...extra };
}

test('only tagged members take a turn', async () => {
  const w = world(['Nadia', 'Ada']);
  const s = scripted(w.names, { Nadia: { text: 'thoughts' } });
  const res = await postHumanMessage(w.db, {
    roomId: w.roomId, author: 'dillan', text: '@Nadia thoughts?', deps: deps(s.fn),
  });
  assert.deepEqual(res.turns.map(t => t.message!.author), ['Nadia']);
});

test('an untagged message produces no turns at all', async () => {
  const w = world(['Nadia']);
  const s = scripted(w.names, {});
  const res = await postHumanMessage(w.db, {
    roomId: w.roomId, author: 'dillan', text: 'thinking out loud', deps: deps(s.fn),
  });
  assert.equal(res.turns.length, 0);
  assert.equal(res.message.text, 'thinking out loud');
});

// Review Focus 3
test('an unknown mention becomes a notice rather than silence', async () => {
  const w = world(['Nadia']);
  const s = scripted(w.names, {});
  const res = await postHumanMessage(w.db, {
    roomId: w.roomId, author: 'dillan', text: '@Nobody hello', deps: deps(s.fn),
  });
  assert.equal(res.turns.length, 0);
  assert.ok(res.notices.some(n => /Nobody/.test(n)));
});

test('a member tagging back is followed once, then the depth cap stops it', async () => {
  const w = world(['Nadia', 'Ada']);
  const s = scripted(w.names, {
    Nadia: { text: 'Ada should look', mentions: ['Ada'] },
    Ada: { text: 'back to you', mentions: ['Nadia'] },
  });
  const res = await postHumanMessage(w.db, {
    roomId: w.roomId, author: 'dillan', text: '@Nadia start', deps: deps(s.fn),
  });
  assert.deepEqual(res.turns.map(t => t.message!.author), ['Nadia', 'Ada']);
  assert.ok(res.notices.some(n => /cascade depth/.test(n)));
});

test('fan-out runs a round concurrently but never wider than the limit', async () => {
  const w = world(['Nadia', 'Ada', 'Rex']);
  const s = scripted(w.names, {});
  const res = await postHumanMessage(w.db, {
    roomId: w.roomId, author: 'dillan', text: '@Nadia @Ada @Rex go',
    deps: deps(s.fn, { fanOut: 2 }),
  });
  assert.equal(res.turns.length, 3);
  assert.ok(s.peak() <= 2, `peak concurrency was ${s.peak()}`);
  assert.ok(s.peak() > 1, 'but it does run more than one at a time');
});

test('the round turn budget ends a cascade with a notice', async () => {
  const w = world(['Nadia', 'Ada']);
  const s = scripted(w.names, {
    Nadia: { text: 'over to Ada', mentions: ['Ada'] },
    Ada: { text: 'over to Nadia', mentions: ['Nadia'] },
  });
  const res = await postHumanMessage(w.db, {
    roomId: w.roomId, author: 'dillan', text: '@Nadia start',
    deps: deps(s.fn, { limits: { maxRoundTurns: 1, maxDepth: 9, maxDailyTurns: 99 } }),
  });
  assert.equal(res.turns.length, 1);
  assert.ok(res.notices.some(n => /round turn budget/.test(n)));
});

test('a member tagging inline in prose still routes, even without the json array', async () => {
  const w = world(['Nadia', 'Ada']);
  const s = scripted(w.names, { Nadia: { text: '@Ada can you check this?' } });
  const res = await postHumanMessage(w.db, {
    roomId: w.roomId, author: 'dillan', text: '@Nadia start', deps: deps(s.fn),
  });
  assert.deepEqual(res.turns.map(t => t.message!.author), ['Nadia', 'Ada']);
});

test('the daily budget refuses the first turn and says so', async () => {
  const w = world(['Nadia']);
  const s = scripted(w.names, {});
  const res = await postHumanMessage(w.db, {
    roomId: w.roomId, author: 'dillan', text: '@Nadia go',
    deps: deps(s.fn, { limits: { maxRoundTurns: 9, maxDepth: 9, maxDailyTurns: 0 } }),
  });
  assert.equal(res.turns.length, 0);
  assert.ok(res.notices.some(n => /daily turn budget/.test(n)));
});

function failingSpawn(reason: string): SpawnFn {
  return async () => ({
    stdout: '', stderr: reason, code: 2, timedOut: false, startError: null,
  });
}

test('a failed turn names the member and the reason', async () => {
  const w = world(['Nadia']);
  const res = await postHumanMessage(w.db, {
    roomId: w.roomId, author: 'dillan', text: '@Nadia go',
    deps: deps(failingSpawn('model not in accessible catalog')),
  });
  assert.equal(res.turns[0]!.status, 'failed');
  assert.ok(res.notices.some(n => /Nadia/.test(n)), `notices were ${JSON.stringify(res.notices)}`);
  assert.ok(res.notices.some(n => /accessible catalog/.test(n)));
});

// Review Focus 4: "record and surface it" -- only the recording half existed.
test('an unparsed turn is surfaced, not just recorded', async () => {
  const w = world(['Nadia']);
  const proseOnly: SpawnFn = async () => ({
    stdout: '{"type":"item.completed","item":{"type":"agent_message","text":"no block here"}}\n'
      + '{"type":"turn.completed","usage":{"input_tokens":1,"cached_input_tokens":0,"output_tokens":1}}',
    stderr: '', code: 0, timedOut: false, startError: null,
  });
  const res = await postHumanMessage(w.db, {
    roomId: w.roomId, author: 'dillan', text: '@Nadia go', deps: deps(proseOnly),
  });
  assert.equal(res.turns[0]!.status, 'unparsed');
  assert.ok(res.notices.some(n => /Nadia/.test(n)));
});

test('turn events carry the member name and the failure reason', async () => {
  const w = world(['Nadia']);
  const events: unknown[] = [];
  await postHumanMessage(w.db, {
    roomId: w.roomId, author: 'dillan', text: '@Nadia go',
    deps: deps(failingSpawn('boom'), { onEvent: (_room, event) => events.push(event) }),
  });
  const turnEvent = events.find((e): e is { type: string; author: string; reason: string } =>
    (e as { type: string }).type === 'turn');
  assert.equal(turnEvent!.author, 'Nadia');
  assert.match(turnEvent!.reason, /boom/);
});

// ---- Task 8: the router honours a rejection ------------------------------

import { createArtifact, transition } from '../src/artifacts.ts';

/** An artifact this member proposed and the room rejected. */
function rejectedArtifactBy(db: DatabaseSync, roomId: number, agentId: number): number {
  const artifact = createArtifact(db,
    { roomId, title: 'cap the diff', diff: 'd', proposerAgentId: agentId });
  for (const to of ['proposed', 'under_review', 'voted', 'rejected'] as const) {
    transition(db, artifact.id, to);
  }
  return artifact.id;
}

function agentIdOf(db: DatabaseSync, name: string): number {
  return (db.prepare('SELECT id FROM agents WHERE name = ?').get(name) as { id: number }).id;
}

test('a member with a rejected change is refused turns, with the reason said out loud', async () => {
  const w = world(['Nadia', 'Ada']);
  const spawn = scripted(w.names, { Nadia: { text: 'hello' }, Ada: { text: 'hi' } });
  rejectedArtifactBy(w.db, w.roomId, agentIdOf(w.db, 'Nadia'));

  const res = await postHumanMessage(w.db, {
    roomId: w.roomId, author: 'dillan', text: '@Nadia what about the other thing?',
    deps: { engines: { codex: codexEngine }, spawn: spawn.fn },
  });
  assert.equal(res.turns.length, 0);
  assert.ok(res.notices.some(n => /Nadia/.test(n) && /rework/.test(n)));
  assert.equal(spawn.calls(), 0, 'no turn was spent');
});

test('the block is per member: everyone else still answers', async () => {
  const w = world(['Nadia', 'Ada']);
  const spawn = scripted(w.names, { Nadia: { text: 'hello' }, Ada: { text: 'hi' } });
  rejectedArtifactBy(w.db, w.roomId, agentIdOf(w.db, 'Nadia'));

  const res = await postHumanMessage(w.db, {
    roomId: w.roomId, author: 'dillan', text: '@Nadia @Ada thoughts?',
    deps: { engines: { codex: codexEngine }, spawn: spawn.fn },
  });
  assert.deepEqual(res.turns.map(t => t.message!.author), ['Ada']);
});

test('a blocked member is also skipped when another member tags it', async () => {
  const w = world(['Nadia', 'Ada']);
  const spawn = scripted(w.names, {
    Nadia: { text: 'bringing in Ada', mentions: ['Ada'] },
    Ada: { text: 'here' },
  });
  rejectedArtifactBy(w.db, w.roomId, agentIdOf(w.db, 'Ada'));

  const res = await postHumanMessage(w.db, {
    roomId: w.roomId, author: 'dillan', text: '@Nadia bring in Ada',
    deps: { engines: { codex: codexEngine }, spawn: spawn.fn },
  });
  assert.deepEqual(res.turns.map(t => t.message!.author), ['Nadia']);
  assert.ok(res.notices.some(n => /Ada/.test(n) && /rework/.test(n)));
});

test('the block lifts once the artifact moves on', async () => {
  const w = world(['Nadia', 'Ada']);
  const spawn = scripted(w.names, { Nadia: { text: 'back at it' }, Ada: { text: 'hi' } });
  const artifactId = rejectedArtifactBy(w.db, w.roomId, agentIdOf(w.db, 'Nadia'));
  transition(w.db, artifactId, 'rework');

  const res = await postHumanMessage(w.db, {
    roomId: w.roomId, author: 'dillan', text: '@Nadia again?',
    deps: { engines: { codex: codexEngine }, spawn: spawn.fn },
  });
  assert.deepEqual(res.turns.map(t => t.message!.author), ['Nadia']);
});
