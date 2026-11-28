import { test, before, after } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import { openDb, migrate } from '../src/db.ts';
import { importAgent } from '../src/registry.ts';
import { createRoom } from '../src/rooms.ts';
import { codexEngine } from '../src/engines/codex.ts';
import { claudeEngine } from '../src/engines/claude.ts';
import type { SpawnFn } from '../src/turn.ts';
import { createServer } from '../src/server.ts';

process.env.QUORUM_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'quorum-server-home-'));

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

/**
 * A git that answers everything the review routes ask. The server's own
 * tests have no business running the real one against this checkout.
 */
const fakeGit = async (_cwd: string, args: string[]) => {
  if (args[0] === 'rev-parse' && args.includes('--abbrev-ref')) {
    return { stdout: 'main\n', stderr: '', code: 0 };
  }
  if (args[0] === 'rev-parse') return { stdout: 'true\n', stderr: '', code: 0 };
  if (args[0] === 'status') return { stdout: '', stderr: '', code: 0 };
  if (args[0] === 'diff' || args[0] === 'show') {
    return { stdout: 'diff --git a/x b/x\n+x\n', stderr: '', code: 0 };
  }
  if (args[0] === 'worktree' && args[1] === 'add') {
    fs.mkdirSync(args[4]!, { recursive: true });
    return { stdout: '', stderr: '', code: 0 };
  }
  return { stdout: '', stderr: '', code: 0 };
};

let db: DatabaseSync;
let server: Server;
let base: string;
let roomId: number;
let reviewRoomId: number;

before(async () => {
  db = openDb(':memory:');
  migrate(db);
  const agent = importAgent(db, { engine: 'codex', model: 'gpt-5-codex', name: 'Nadia' });
  roomId = createRoom(db, {
    name: 'r', projectPath: process.cwd(), memberIds: [agent.id],
  }).id;
  const second = importAgent(db, { engine: 'codex', model: 'gpt-5-codex', name: 'Rex' });
  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quorum-server-'));
  fs.mkdirSync(path.join(projectDir, '.git', 'info'), { recursive: true });
  reviewRoomId = createRoom(db, {
    name: 'review', projectPath: projectDir, memberIds: [agent.id, second.id],
  }).id;
  server = createServer(db, {
    engines: { codex: codexEngine, claude: claudeEngine }, spawn: silentSpawn, git: fakeGit,
  });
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
  const created = await post('/api/agents', { engine: 'claude', model: 'sonnet', name: 'Ada' });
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
  assert.ok((await getJson<{ id: number }[]>('/api/rooms')).some(r => r.id === roomId));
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

// ---- Task 9: artifacts, reviews, decisions and membership ----------------

async function raw(method: string, path: string, body: unknown): Promise<Response> {
  return fetch(`${base}${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

test('a room exposes its own members, not the whole registry', async () => {
  const members = await getJson<{ name: string }[]>(`/api/rooms/${reviewRoomId}/members`);
  assert.deepEqual(members.map(m => m.name), ['Nadia', 'Rex']);
  const registry = await getJson<unknown[]>('/api/agents');
  assert.ok(registry.length >= members.length);
  const solo = await getJson<{ name: string }[]>(`/api/rooms/${roomId}/members`);
  assert.deepEqual(solo.map(m => m.name), ['Nadia']);
});

test('posting an artifact returns it proposed, and reviewing it returns the outcome', async () => {
  const artifact = await (await post(`/api/rooms/${reviewRoomId}/artifacts`,
    { title: 'cap the diff', diff: 'diff --git a/x b/x\n+x' })).json() as
    { id: number; state: string };
  assert.equal(artifact.state, 'proposed');

  const res = await (await post(`/api/artifacts/${artifact.id}/review`, {})).json() as
    { artifact: { state: string }; notices: string[]; polls: unknown[] };
  assert.ok(['merged', 'approved', 'rejected', 'escalated'].includes(res.artifact.state));
  assert.ok(Array.isArray(res.notices));
  assert.equal(res.polls.length, 1);
});

test('an artifact with neither a diff nor a ref is a 400 carrying the reason', async () => {
  const res = await raw('POST', `/api/rooms/${reviewRoomId}/artifacts`, { title: 't' });
  assert.equal(res.status, 400);
  assert.match((await res.json() as { error: string }).error, /nothing to review|ref|diff/);
});

test('the artifact list shows what the room has, newest first', async () => {
  await post(`/api/rooms/${reviewRoomId}/artifacts`, { title: 'newest', diff: 'd' });
  const list = await getJson<{ title: string }[]>(`/api/rooms/${reviewRoomId}/artifacts`);
  assert.equal(list[0]!.title, 'newest');
});

test('a /review message goes through the orchestrator, not plain mention routing', async () => {
  const body = await (await post(`/api/rooms/${reviewRoomId}/messages`,
    { author: 'dillan', text: '/review HEAD' })).json() as
    { message: { text: string }; review: { artifact: { gitRef: string } } | null };
  assert.equal(body.message.text, '/review HEAD');
  assert.ok(body.review, 'the round ran');
  assert.equal(body.review!.artifact.gitRef, 'HEAD');
});

test('decisions are listed and searchable, and an override posts back as the human decision', async () => {
  const artifact = await (await post(`/api/rooms/${reviewRoomId}/artifacts`,
    { title: 'overridable', diff: 'diff --git a/q b/q\n+q' })).json() as { id: number };
  const reviewed = await (await post(`/api/artifacts/${artifact.id}/review`, {})).json() as
    { polls: { id: number }[] };

  const decisions = await getJson<{ poll: { question: string } }[]>(
    `/api/rooms/${reviewRoomId}/decisions`);
  assert.ok(decisions.length >= 1);
  assert.equal(await getJson<unknown[]>(
    `/api/rooms/${reviewRoomId}/decisions?q=zzznothing`).then(d => d.length), 0);
  assert.ok(await getJson<unknown[]>(
    `/api/rooms/${reviewRoomId}/decisions?q=overridable`).then(d => d.length >= 1));

  const out = await post(`/api/polls/${reviewed.polls[0]!.id}/decision`,
    { choice: 'approve', reason: 'ships today' });
  const body = await out.json() as { artifact: { state: string } };
  assert.equal(out.status, 200);
  assert.ok(['approved', 'merged'].includes(body.artifact.state));
});

test('an override with a choice the poll does not offer is a 400', async () => {
  const artifact = await (await post(`/api/rooms/${reviewRoomId}/artifacts`,
    { title: 'bad choice', diff: 'diff --git a/w b/w\n+w' })).json() as { id: number };
  const reviewed = await (await post(`/api/artifacts/${artifact.id}/review`, {})).json() as
    { polls: { id: number }[] };
  const res = await raw('POST', `/api/polls/${reviewed.polls[0]!.id}/decision`,
    { choice: 'maybe' });
  assert.equal(res.status, 400);
  assert.match((await res.json() as { error: string }).error, /approve, reject/);
});

test('the stream carries artifact and poll events as well as messages', async () => {
  const controller = new AbortController();
  const stream = await fetch(`${base}/api/rooms/${reviewRoomId}/stream`,
    { signal: controller.signal });
  const reader = stream.body!.getReader();
  const decoder = new TextDecoder();
  const seen: string[] = [];

  const artifact = await (await post(`/api/rooms/${reviewRoomId}/artifacts`,
    { title: 'streamed', diff: 'diff --git a/s b/s\n+s' })).json() as { id: number };
  void post(`/api/artifacts/${artifact.id}/review`, {});

  // Bounded: a stream test that waits forever for an event that never comes
  // hangs the whole suite instead of failing it.
  const deadline = Date.now() + 5000;
  while ((!seen.includes('artifact') || !seen.includes('poll')) && Date.now() < deadline) {
    const chunk = await Promise.race([
      reader.read(),
      new Promise<null>(resolve => setTimeout(() => resolve(null), deadline - Date.now())),
    ]);
    if (chunk === null || chunk.done) break;
    for (const line of decoder.decode(chunk.value).split('\n')) {
      if (line.startsWith('event: ')) seen.push(line.slice(7).trim());
    }
  }
  controller.abort();
  assert.ok(seen.includes('artifact'));
  assert.ok(seen.includes('poll'));
});

test('an agent can be removed, and a removed one leaves the registry', async () => {
  const created = await post('/api/agents', { engine: 'claude', model: 'haiku', name: 'Spare' });
  const { id } = await created.json() as { id: number };
  const gone = await fetch(`${base}/api/agents/${id}`, { method: 'DELETE' });
  assert.equal(gone.status, 200);
  assert.equal((await gone.json() as { removed: string }).removed, 'deleted');
  const agents = await getJson<{ name: string }[]>('/api/agents');
  assert.ok(!agents.some(a => a.name === 'Spare'));
});

test('removing an agent that is not there is a 400, not a crash', async () => {
  const res = await fetch(`${base}/api/agents/99999`, { method: 'DELETE' });
  assert.equal(res.status, 400);
  assert.match((await res.json() as { error: string }).error, /no agent with id/);
});

test('a cross-origin delete is still refused', async () => {
  const res = await fetch(`${base}/api/agents/1`, {
    method: 'DELETE', headers: { origin: 'http://evil.example' },
  });
  assert.equal(res.status, 403);
});

test('the engines endpoint offers each engine its own models', async () => {
  const engines = await getJson<Record<string, { models: string[]; default: string }>>(
    '/api/engines');
  assert.ok(Array.isArray(engines.claude!.models));
  assert.ok(engines.claude!.models.includes('sonnet'));
  assert.ok(!engines.codex!.models.includes('sonnet'));
});

test('a room can be created with a ~ path from the api', async () => {
  const res = await post('/api/rooms', { name: 'home', projectPath: '~', memberIds: [] });
  assert.equal(res.status, 200);
  assert.equal((await res.json() as { projectPath: string }).projectPath, os.homedir());
});

/** A server of its own, so a test can choose what the CLI says back. */
async function serverWith(spawn: SpawnFn): Promise<{ url: string; close: () => void }> {
  const local = openDb(':memory:');
  migrate(local);
  const instance = createServer(local, {
    engines: { codex: codexEngine, claude: claudeEngine }, spawn, git: fakeGit,
  });
  await new Promise<void>(r => instance.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${(instance.address() as AddressInfo).port}`,
    close: () => { instance.closeAllConnections(); instance.close(); },
  };
}

function postTo(url: string, path: string, body: unknown): Promise<Response> {
  return fetch(`${url}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

const refusesModel: SpawnFn = async () => ({
  stdout: JSON.stringify({
    is_error: true,
    result: "There's an issue with the selected model (Sonnet 5.5)."
      + ' It may not exist or you may not have access to it.',
    usage: {},
  }),
  stderr: '',
  code: 1,
  timedOut: false,
  startError: null,
});

test('a model the engine refuses never reaches the registry', async () => {
  const s = await serverWith(refusesModel);
  try {
    const res = await postTo(s.url, '/api/agents', {
      engine: 'claude', model: 'Sonnet 5.5', name: 'Claudeus',
    });
    assert.equal(res.status, 400);
    assert.match((await res.json() as { error: string }).error, /selected model \(Sonnet 5\.5\)/);
    assert.deepEqual(await (await fetch(`${s.url}/api/agents`)).json(), [],
      'a member that cannot take a turn is not a member');
  } finally {
    s.close();
  }
});

test('a model Quorum itself suggested is imported without paying for a probe', async () => {
  let spawned = 0;
  const s = await serverWith(async (...args) => {
    spawned += 1;
    return silentSpawn(...args);
  });
  try {
    const res = await postTo(s.url, '/api/agents', {
      engine: 'claude', model: 'sonnet', name: 'Claudeus',
    });
    assert.equal(res.status, 200);
    assert.equal(spawned, 0, 'no CLI call to confirm what the dropdown offered');
  } finally {
    s.close();
  }
});

test('a members model can be repinned, and a refused one leaves it alone', async () => {
  let refuse = false;
  const s = await serverWith(async (...args) => (
    refuse ? refusesModel(...args) : silentSpawn(...args)
  ));
  const patch = (id: number, body: unknown): Promise<Response> => fetch(`${s.url}/api/agents/${id}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  try {
    const created = await postTo(s.url, '/api/agents', {
      engine: 'codex', model: 'gpt-5-codex', name: 'Codeuos',
    });
    const { id } = await created.json() as { id: number };

    const ok = await patch(id, { model: 'gpt-6.1-codex' });
    assert.equal(ok.status, 200);
    assert.equal((await ok.json() as { model: string }).model, 'gpt-6.1-codex');

    refuse = true;
    const bad = await patch(id, { model: 'sol' });
    assert.equal(bad.status, 400);
    const agents = await (await fetch(`${s.url}/api/agents`)).json() as { model: string }[];
    assert.equal(agents[0]!.model, 'gpt-6.1-codex', 'the member keeps the model that works');
  } finally {
    s.close();
  }
});
