import { spawn as spawnProcess } from 'node:child_process';
import type { DatabaseSync } from 'node:sqlite';
import type { Member, Room } from './rooms.ts';
import type { Message } from './transcript.ts';
import { appendMessage, lastMessageIdBy, messagesAfter } from './transcript.ts';
import { buildPrompt } from './prompt.ts';
import { STRICTER_REPROMPT, parseReply } from './reply.ts';
import type { ReplyData } from './reply.ts';
import type { EngineAdapter, Usage } from './engines/types.ts';

export type TurnStatus = 'ok' | 'unparsed' | 'failed';

export type TurnOutcome = {
  status: TurnStatus;
  message: Message | null;
  usage: Usage | null;
  retried: boolean;
  /** The reply's metadata block, which the router reads to walk cascades. */
  data: ReplyData | null;
};

/**
 * Run one agent process to completion. Injectable so the turn logic is
 * testable without spawning a CLI.
 */
export type SpawnFn = (
  cmd: string,
  argv: string[],
  stdin: string,
  timeoutMs: number,
) => Promise<{ stdout: string; code: number | null; timedOut: boolean }>;

const DEFAULT_TIMEOUT_MS = 300_000;

/** The real spawn: feeds the prompt on stdin and kills the process on timeout. */
export const nodeSpawn: SpawnFn = (cmd, argv, stdin, timeoutMs) =>
  new Promise(resolve => {
    const child = spawnProcess(cmd, argv, { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);

    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', () => { /* diagnostics only; usage comes from stdout */ });
    child.on('error', () => {
      clearTimeout(timer);
      resolve({ stdout, code: null, timedOut });
    });
    child.on('close', code => {
      clearTimeout(timer);
      resolve({ stdout, code, timedOut });
    });

    child.stdin.end(stdin);
  });

function recordTurn(
  db: DatabaseSync,
  input: {
    roomId: number; agentId: number; messageId: number | null;
    usage: Usage | null; ms: number; status: TurnStatus;
  },
): void {
  db.prepare(
    `INSERT INTO turns
       (room_id, agent_id, message_id, total_input, uncached_input, output, ms, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    input.roomId,
    input.agentId,
    input.messageId,
    input.usage?.totalInput ?? null,
    input.usage?.uncachedInput ?? null,
    input.usage?.output ?? null,
    input.ms,
    input.status,
    new Date().toISOString(),
  );
}

/**
 * Take one member's turn.
 *
 * Never throws: every failure path records a `turns` row and returns a
 * `failed` outcome with no message. A hung process, an unreadable payload or
 * an authentication error must not be posted into the room as though the
 * member had said it.
 */
export async function runTurn(
  db: DatabaseSync,
  input: {
    room: Room;
    member: Member;
    instruction: string;
    artifact: string | null;
    summary: string | null;
    engines: Record<string, EngineAdapter>;
    spawn?: SpawnFn;
    timeoutMs?: number;
  },
): Promise<TurnOutcome> {
  const { room, member } = input;
  const spawn = input.spawn ?? nodeSpawn;
  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const started = Date.now();

  const fail = (usage: Usage | null): TurnOutcome => {
    recordTurn(db, {
      roomId: room.id, agentId: member.agentId, messageId: null,
      usage, ms: Date.now() - started, status: 'failed',
    });
    return { status: 'failed', message: null, usage, retried: false, data: null };
  };

  const engine = input.engines[member.engine];
  if (!engine) return fail(null);

  const seen = lastMessageIdBy(db, room.id, member.name);
  const since = messagesAfter(db, room.id, seen);
  const basePrompt = buildPrompt({
    member,
    since,
    summary: input.summary,
    artifact: input.artifact,
    instruction: input.instruction,
  });

  let retried = false;
  let prompt = basePrompt;
  let usage: Usage | null = null;
  let prose = '';

  // One strict retry, and only one: a retry costs another full preamble, and
  // the preamble is most of what a turn costs.
  for (let attempt = 0; attempt < 2; attempt++) {
    let result;
    try {
      result = await spawn(engine.id, engine.argv({
        prompt, cwd: room.projectPath, model: member.model,
      }), prompt, timeoutMs);
    } catch {
      return fail(usage);
    }
    if (result.timedOut) return fail(usage);

    let parsedOutput;
    try {
      parsedOutput = engine.parse(result.stdout);
    } catch {
      return fail(usage);
    }
    usage = parsedOutput.usage;

    const reply = parseReply(parsedOutput.text);
    prose = reply.prose;

    if (reply.data !== null) {
      const message = appendMessage(db, {
        roomId: room.id, author: member.name, text: prose,
        replyTo: reply.data.replyTo ?? undefined,
      });
      recordTurn(db, {
        roomId: room.id, agentId: member.agentId, messageId: message.id,
        usage, ms: Date.now() - started, status: 'ok',
      });
      return { status: 'ok', message, usage, retried, data: reply.data };
    }

    if (attempt === 0) {
      retried = true;
      prompt = `${basePrompt}\n\n---\n\n${STRICTER_REPROMPT}`;
    }
  }

  // Twice unparseable. Post the words anyway: losing a member's reply is
  // worse than losing the metadata it should have carried.
  const message = prose === '' ? null : appendMessage(db, {
    roomId: room.id, author: member.name, text: prose,
  });
  recordTurn(db, {
    roomId: room.id, agentId: member.agentId, messageId: message?.id ?? null,
    usage, ms: Date.now() - started, status: 'unparsed',
  });
  return { status: 'unparsed', message, usage, retried, data: null };
}
