import { test, before, after } from 'node:test';
import assert from 'node:assert';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import { openDb, migrate } from '../src/db.ts';
import { importAgent } from '../src/registry.ts';
import { createRoom } from '../src/rooms.ts';
import { codexEngine } from '../src/engines/codex.ts';
import type { SpawnFn } from '../src/turn.ts';
import { createServer } from '../src/server.ts';

const silentSpawn: SpawnFn = async () => ({
  stdout: [
    '{"type":"item.completed","item":{"type":"agent_message","text":"ok\\n\\n```json\\n{\\"mentions\\":[],\\"replyTo\\":null,\\"vote\\":null}\\n```"}}',
    '{"type":"turn.completed","usage":{"input_tokens":10,"cached_input_tokens":0,"output_tokens":1}}',
  ].join('\n'),
  stderr: '',
  code: 0,
  timedOut: false,
  startError: null,
});

let db: DatabaseSync;
let server: Server;
let base: string;
let roomId: number;

before(async () => {
  db = openDb(':memory:');
  migrate(db);
  const agent = importAgent(db, { engine: 'codex', model: 'gpt-5-codex', name: 'Nadia' });
  roomId = createRoom(db, {
    name: 'r', projectPath: process.cwd(), memberIds: [agent.id],
  }).id;
  server = createServer(db, { engines: { codex: codexEngine }, spawn: silentSpawn });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => {
  server.closeAllConnections();
  server.close();
});

async function getJson<T>(path: string): Promise<T> {
  return await (await fetch(`${base}${path}`)).json() as T;
}

function post(path: string, body: unknown): Promise<Response> {
  return fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

test('a posted message returns the message, its turns and any notices', async () => {
  const res = await post(`/api/rooms/${roomId}/messages`, { author: 'dillan', text: '@Nadia hi' });
  assert.equal(res.status, 200);
  const body = await res.json() as {
    message: { text: string }; turns: unknown[]; notices: unknown[];
  };
  assert.equal(body.message.text, '@Nadia hi');
  assert.equal(body.turns.length, 1);
  assert.ok(Array.isArray(body.notices));
});

test('creating a room with a bad path is a 400 carrying the reason', async () => {
  const res = await post('/api/rooms', { name: 'x', projectPath: '/nope', memberIds: [] });
  assert.equal(res.status, 400);
  assert.match((await res.json() as { error: string }).error, /does not exist/);
});

test('the stream emits a message event when the room gains a message', async () => {
  const controller = new AbortController();
  try {
    const res = await fetch(`${base}/api/rooms/${roomId}/stream`, { signal: controller.signal });
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    const readEvent = (async () => {
      let buffer = '';
      // Comment frames (": open", ": ping") are keep-alives, not events.
      while (!/event: \w+/.test(buffer)) {
        const { value, done } = await reader.read();
        if (done) throw new Error('stream closed before any event arrived');
        buffer += decoder.decode(value, { stream: true });
      }
      return { type: /event: (\w+)/.exec(buffer)![1] };
    })();

    await post(`/api/rooms/${roomId}/messages`, { author: 'dillan', text: 'hello' });
    const seen = await Promise.race([
      readEvent,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('no event within 5s')), 5000).unref()),
    ]);
    assert.equal(seen.type, 'message');
  } finally {
    controller.abort();
  }
});

test('the agent and room listings round-trip through the api', async () => {
  const created = await post('/api/agents', { engine: 'claude', model: 'sonnet-5-5', name: 'Ada' });
  assert.equal(created.status, 200);
  const agents = await getJson<{ name: string }[]>('/api/agents');
  assert.ok(agents.some(a => a.name === 'Ada'));
  const { id } = await created.json() as { id: number };
  const renamed = await fetch(`${base}/api/agents/${id}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Ada Lovelace' }),
  });
  assert.equal((await renamed.json() as { name: string }).name, 'Ada Lovelace');
  assert.equal((await getJson<unknown[]>('/api/rooms')).length, 1);
  assert.ok((await getJson<unknown[]>(`/api/rooms/${roomId}/messages`)).length > 0);
});

test('a duplicate agent name is a 400, and an unknown route is a 404', async () => {
  await post('/api/agents', { engine: 'codex', model: 'gpt-5-codex', name: 'Dup' });
  const again = await post('/api/agents', { engine: 'codex', model: 'gpt-5-codex', name: 'Dup' });
  assert.equal(again.status, 400);
  assert.match((await again.json() as { error: string }).error, /already in use/);
  assert.equal((await fetch(`${base}/api/nothing-here`)).status, 404);
});

test('a path outside ui/ is not reachable', async () => {
  const res = await fetch(`${base}/../package.json`, { redirect: 'manual' });
  assert.ok(res.status === 404 || res.status === 400, `got ${res.status}`);
});

// A page the user has open while Quorum runs could otherwise post messages,
// spend their rate-limit allowance and run agent CLIs over their repository.
test('a cross-origin post is refused', async () => {
  const res = await fetch(`${base}/api/rooms/${roomId}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
    body: JSON.stringify({ author: 'attacker', text: 'hello' }),
  });
  assert.equal(res.status, 403);
});

test('a mutating post without a json content-type is refused', async () => {
  const res = await fetch(`${base}/api/rooms/${roomId}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'text/plain' },
    body: JSON.stringify({ author: 'attacker', text: 'hello' }),
  });
  assert.equal(res.status, 415);
});

test('a same-origin post is still accepted', async () => {
  const res = await fetch(`${base}/api/rooms/${roomId}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify({ author: 'dillan', text: 'still fine' }),
  });
  assert.equal(res.status, 200);
});
