import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DatabaseSync } from 'node:sqlite';
import { openDb, migrate } from './db.ts';
import { importAgent, listAgents, removeAgent, renameAgent, setModel } from './registry.ts';
import { engineModels, isSuggestedModel } from './models.ts';
import { probeModel, probeRepo } from './probe.ts';
import { quorumHome } from './home.ts';
import type { Engine } from './registry.ts';
import { createRoom, listRooms } from './rooms.ts';
import { messagesAfter } from './transcript.ts';
import { claudeEngine } from './engines/claude.ts';
import { codexEngine } from './engines/codex.ts';
import type { RoomEvent } from './router.ts';
import { postHumanMessage } from './router.ts';
import { getArtifact, listArtifacts } from './artifacts.ts';
import { searchDecisions } from './polls.ts';
import type { ReviewDeps } from './review.ts';
import { handleCommand, humanDecision, parseCommand, proposeArtifact, runReview } from './review.ts';
import { roomMembers } from './rooms.ts';

const UI_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'ui');
const MAX_BODY_BYTES = 1_000_000;
const KEEPALIVE_MS = 30_000;

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
};

/** One SSE subscriber list per room. */
class Rooms {
  private listeners = new Map<number, Set<http.ServerResponse>>();

  add(roomId: number, res: http.ServerResponse): void {
    const set = this.listeners.get(roomId) ?? new Set();
    set.add(res);
    this.listeners.set(roomId, set);
  }

  remove(roomId: number, res: http.ServerResponse): void {
    this.listeners.get(roomId)?.delete(res);
  }

  send(roomId: number, event: RoomEvent): void {
    const frame = `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
    for (const res of this.listeners.get(roomId) ?? []) res.write(frame);
  }
}

/**
 * Refuse a mutating request that did not come from Quorum's own page.
 *
 * Requiring a JSON content-type forces a CORS preflight, which a drive-by
 * page cannot satisfy; checking Origin closes the rest. Without both, any
 * site the user has open while Quorum runs can spend their rate-limit
 * allowance and run agent CLIs over their repository. The response body is
 * unreadable to the attacker either way, but the side effect still lands.
 */
function crossOriginRefusal(
  req: http.IncomingMessage,
): { status: number; error: string } | null {
  const method = req.method ?? 'GET';
  if (method === 'GET' || method === 'HEAD') return null;

  // DELETE carries no body, so it cannot be required to declare a JSON one;
  // the Origin check below is what refuses a drive-by page either way, and a
  // simple cross-origin DELETE is not something a form can send.
  if (method !== 'DELETE') {
    const type = (req.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
    if (type !== 'application/json') {
      return { status: 415, error: 'mutating requests must be application/json' };
    }
  }

  const origin = req.headers.origin;
  if (origin !== undefined) {
    const host = req.headers.host ?? '';
    const allowed = new Set([`http://${host}`, `https://${host}`]);
    if (!allowed.has(origin)) {
      return { status: 403, error: 'cross-origin requests are refused' };
    }
  }
  return null;
}

/** An artifact, or a thrown Error the handler turns into a 400. */
function getArtifactOr404(db: DatabaseSync, id: number): { roomId: number } {
  const artifact = getArtifact(db, id);
  if (!artifact) throw new Error(`no artifact with id ${id}`);
  return artifact;
}

function json(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

async function readJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new Error('request body too large');
    chunks.push(chunk as Buffer);
  }
  if (chunks.length === 0) return {};
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('request body must be a json object');
    }
    return parsed as Record<string, unknown>;
  } catch (error) {
    throw new Error(error instanceof Error ? error.message : 'unreadable request body');
  }
}

/** Serve a file from ui/, refusing anything that escapes it. */
function serveStatic(res: http.ServerResponse, urlPath: string): void {
  const requested = urlPath === '/' ? '/index.html' : urlPath;
  const resolved = path.resolve(UI_DIR, `.${requested}`);
  if (resolved !== UI_DIR && !resolved.startsWith(UI_DIR + path.sep)) {
    json(res, 404, { error: 'not found' });
    return;
  }
  fs.readFile(resolved, (error, body) => {
    if (error) {
      json(res, 404, { error: 'not found' });
      return;
    }
    res.writeHead(200, { 'content-type': MIME[path.extname(resolved)] ?? 'application/octet-stream' });
    res.end(body);
  });
}

export function createServer(db: DatabaseSync, deps: ReviewDeps): http.Server {
  const rooms = new Rooms();

  /**
   * Refuse a model the member's own CLI cannot use, at the moment it is
   * typed rather than mid-review.
   *
   * Skipped for the models Quorum itself offered: those came from the
   * dropdown or from the user's Codex config, and a probe costs a real
   * (small) call. Everything else is hand-typed, and hand-typed is where
   * `Sonnet 5.5` comes from — a member pinned to one fails every turn it
   * is ever asked to take.
   */
  async function assertUsableModel(engine: Engine, model: string): Promise<void> {
    if (isSuggestedModel(engine, model)) return;
    const adapter = deps.engines[engine];
    if (!adapter) throw new Error(`no adapter for engine "${engine}"`);
    const cwd = await probeRepo(quorumHome(), deps.git);
    const probe = await probeModel({ engine: adapter, model, cwd, spawn: deps.spawn });
    if (!probe.ok) throw new Error(`${engine} cannot use "${model}": ${probe.reason}`);
  }

  const withEvents: ReviewDeps = {
    ...deps,
    onEvent: (roomId, event) => {
      deps.onEvent?.(roomId, event);
      rooms.send(roomId, event);
    },
  };

  return http.createServer((req, res) => {
    void handle(req, res).catch(error => {
      // A domain module throwing is a bad request, not a crash: the messages
      // are written for the person who typed the thing that caused them.
      if (!res.headersSent) {
        json(res, 400, { error: error instanceof Error ? error.message : String(error) });
      } else {
        res.end();
      }
    });
  });

  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const parts = url.pathname.split('/').filter(Boolean);
    const method = req.method ?? 'GET';

    if (parts[0] !== 'api') {
      serveStatic(res, url.pathname);
      return;
    }

    const refusal = crossOriginRefusal(req);
    if (refusal) return json(res, refusal.status, { error: refusal.error });

    if (parts[1] === 'agents' && parts.length === 2) {
      if (method === 'GET') return json(res, 200, listAgents(db));
      if (method === 'POST') {
        const body = await readJson(req);
        const engine = body.engine as Engine;
        const model = String(body.model ?? '').trim();
        await assertUsableModel(engine, model);
        return json(res, 200, importAgent(db, {
          engine,
          model,
          name: body.name === undefined ? undefined : String(body.name),
          persona: body.persona === undefined ? undefined : String(body.persona),
        }));
      }
    }

    if (parts[1] === 'agents' && parts.length === 3 && method === 'PATCH') {
      const id = Number(parts[2]);
      const body = await readJson(req);
      // A model is checked the same way an import is, so a member cannot be
      // repinned to something its CLI refuses either.
      if (body.model !== undefined) {
        const model = String(body.model).trim();
        const agent = listAgents(db).find(candidate => candidate.id === id);
        if (!agent) throw new Error(`no agent with id ${id}`);
        await assertUsableModel(agent.engine, model);
        const updated = setModel(db, id, model);
        return json(res, 200, body.name === undefined
          ? updated
          : renameAgent(db, id, String(body.name)));
      }
      return json(res, 200, renameAgent(db, id, String(body.name ?? '')));
    }

    if (parts[1] === 'agents' && parts.length === 3 && method === 'DELETE') {
      return json(res, 200, removeAgent(db, Number(parts[2])));
    }

    // Model suggestions per engine, so the form cannot offer a Claude model
    // to a Codex member — a mistake that fails every turn that member takes.
    if (parts[1] === 'engines' && parts.length === 2 && method === 'GET') {
      return json(res, 200, engineModels());
    }

    if (parts[1] === 'rooms' && parts.length === 2) {
      if (method === 'GET') return json(res, 200, listRooms(db));
      if (method === 'POST') {
        const body = await readJson(req);
        return json(res, 200, createRoom(db, {
          name: String(body.name ?? ''),
          projectPath: String(body.projectPath ?? ''),
          memberIds: Array.isArray(body.memberIds) ? body.memberIds.map(Number) : [],
        }));
      }
    }

    if (parts[1] === 'rooms' && parts.length === 4 && parts[3] === 'messages') {
      const roomId = Number(parts[2]);
      if (method === 'GET') return json(res, 200, messagesAfter(db, roomId, 0));
      if (method === 'POST') {
        const body = await readJson(req);
        const text = String(body.text ?? '');
        const author = String(body.author ?? 'you');
        // A slash command is an orchestrated round, not mention routing: the
        // composer is the only place a human types, so it has to carry both.
        const result = parseCommand(text)
          ? await handleCommand(db, { roomId, author, text, deps: withEvents })
          : await postHumanMessage(db, { roomId, author, text, deps: withEvents });
        return json(res, 200, result);
      }
    }

    // The room's own members, which is what the composer autocompletes from.
    // Offering every registered agent suggests names that cannot answer here.
    if (parts[1] === 'rooms' && parts.length === 4 && parts[3] === 'members' && method === 'GET') {
      return json(res, 200, roomMembers(db, Number(parts[2])));
    }

    if (parts[1] === 'rooms' && parts.length === 4 && parts[3] === 'artifacts') {
      const roomId = Number(parts[2]);
      if (method === 'GET') return json(res, 200, listArtifacts(db, roomId));
      if (method === 'POST') {
        const body = await readJson(req);
        const artifact = await proposeArtifact(db, {
          roomId,
          title: String(body.title ?? body.ref ?? 'untitled'),
          ref: body.ref === undefined ? null : String(body.ref),
          diff: body.diff === undefined ? null : String(body.diff),
          branch: body.branch === undefined ? null : String(body.branch),
          proposerAgentId: body.proposerAgentId === undefined
            ? null
            : Number(body.proposerAgentId),
          git: withEvents.git,
        });
        rooms.send(roomId, { type: 'artifact', artifact });
        return json(res, 200, artifact);
      }
    }

    if (parts[1] === 'rooms' && parts.length === 4 && parts[3] === 'decisions' && method === 'GET') {
      return json(res, 200, searchDecisions(db, {
        roomId: Number(parts[2]),
        query: url.searchParams.get('q') ?? undefined,
      }));
    }

    if (parts[1] === 'artifacts' && parts.length === 4 && parts[3] === 'review' && method === 'POST') {
      await readJson(req);
      const artifactId = Number(parts[2]);
      const artifact = getArtifactOr404(db, artifactId);
      return json(res, 200, await runReview(db, {
        roomId: artifact.roomId, artifactId, deps: withEvents,
      }));
    }

    if (parts[1] === 'polls' && parts.length === 4 && parts[3] === 'decision' && method === 'POST') {
      const body = await readJson(req);
      return json(res, 200, await humanDecision(db, {
        pollId: Number(parts[2]),
        choice: String(body.choice ?? ''),
        reason: body.reason === undefined ? undefined : String(body.reason),
        deps: withEvents,
      }));
    }

    if (parts[1] === 'rooms' && parts.length === 4 && parts[3] === 'stream' && method === 'GET') {
      const roomId = Number(parts[2]);
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
      res.write(': open\n\n');
      rooms.add(roomId, res);
      const keepalive = setInterval(() => res.write(': ping\n\n'), KEEPALIVE_MS);
      // Unref'd: a forgotten stream should not keep the server alive at exit.
      keepalive.unref();
      req.on('close', () => {
        clearInterval(keepalive);
        rooms.remove(roomId, res);
      });
      return;
    }

    json(res, 404, { error: 'not found' });
  }
}

/** `npm start`. Binds loopback only: Quorum is single-user by default. */
function main(): void {
  const home = quorumHome();
  fs.mkdirSync(home, { recursive: true });
  const db = openDb(path.join(home, 'quorum.db'));
  migrate(db);

  const port = Number(process.env.QUORUM_PORT ?? 7777);
  const server = createServer(db, { engines: { claude: claudeEngine, codex: codexEngine } });
  server.listen(port, '127.0.0.1', () => {
    process.stdout.write(`Quorum is at http://127.0.0.1:${port}\n`);
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main();
}
