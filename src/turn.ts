import { spawn as spawnProcess } from 'node:child_process';
import type { DatabaseSync } from 'node:sqlite';
import type { Member, Room } from './rooms.ts';
import type { Message } from './transcript.ts';
import { appendMessage, lastMessageIdByAgent, messagesAfter } from './transcript.ts';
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
  data: ReplyData | null;
  /** Why a turn failed, in words the human can act on. Null when it did not. */
  reason: string | null;
};

export type SpawnOptions = {
  cwd: string;
  timeoutMs: number;
};

export type SpawnResult = {
  stdout: string;
  stderr: string;
  code: number | null;
  timedOut: boolean;
  /** Set when the process could not be started at all, e.g. ENOENT. */
  startError: string | null;
};

export type SpawnFn = (
  cmd: string,
  argv: string[],
  stdin: string,
  options: SpawnOptions,
) => Promise<SpawnResult>;

const DEFAULT_TIMEOUT_MS = 300_000;

/**
 * The most messages that will ever be replayed into one turn.
 *
 * A member that stays quiet while others talk would otherwise carry the whole
 * room in its next prompt, at full token cost. The rolling summary that should
 * stand in for the rest is not built yet; until it is, this is the ceiling.
 */
const MAX_REPLAYED_MESSAGES = 60;

/**
 * The last non-empty line of a stream.
 *
 * Last rather than first: CLIs put progress on stderr before the thing that
 * went wrong, so the first line is usually noise like "Reading prompt from
 * stdin...".
 */
function lastLine(text: string): string {
  const lines = text.trim().split('\n').filter(line => line.trim() !== '');
  return lines[lines.length - 1]?.trim() ?? '';
}

/**
 * Run one agent process to completion.
 *
 * Every stream gets an error listener. Without one on stdin, a prompt larger
 * than the pipe buffer sent to a child that exits early — or is killed at the
 * timeout — raises EPIPE as an unhandled stream error, which is an uncaught
 * exception that takes down the whole server, the database handle and every
 * open event stream with it.
 */
export const nodeSpawn: SpawnFn = (cmd, argv, stdin, options) =>
  new Promise(resolve => {
    const child = spawnProcess(cmd, argv, {
      cwd: options.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let startError: string | null = null;
    let settled = false;

    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ stdout, stderr, code: child.exitCode, timedOut, startError });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, options.timeoutMs);

    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stdout.on('error', () => { /* the child closed its end */ });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.stderr.on('error', () => { /* likewise */ });
    child.stdin.on('error', () => { /* EPIPE: the child is not reading */ });

    child.on('error', error => {
      startError = error instanceof Error ? error.message : String(error);
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ stdout, stderr, code: null, timedOut, startError });
      }
    });
    child.on('close', code => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ stdout, stderr, code, timedOut, startError });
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
 * Never throws, and never goes quiet: every failure path records a `turns`
 * row and returns a `failed` outcome carrying a reason, because a turn that
 * fails silently is indistinguishable from a member deciding it had nothing
 * to add — which the spec names as an anti-goal.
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

  let usage: Usage | null = null;
  let retried = false;

  const fail = (reason: string): TurnOutcome => {
    recordTurn(db, {
      roomId: room.id, agentId: member.agentId, messageId: null,
      usage, ms: Date.now() - started, status: 'failed',
    });
    return { status: 'failed', message: null, usage, retried, data: null, reason };
  };

  const engine = input.engines[member.engine];
  if (!engine) return fail(`no adapter for engine "${member.engine}"`);

  const seen = lastMessageIdByAgent(db, room.id, member.agentId);
  const all = messagesAfter(db, room.id, seen);
  const since = all.slice(-MAX_REPLAYED_MESSAGES);
  const dropped = all.length - since.length;
  const summary = dropped > 0
    ? [input.summary, `(${dropped} earlier messages in this room are not shown.)`]
      .filter(Boolean).join('\n\n')
    : input.summary;

  const basePrompt = buildPrompt({
    member, since, summary, artifact: input.artifact, instruction: input.instruction,
  });

  let prompt = basePrompt;
  let prose = '';

  // One strict retry, and only when the process actually ran and merely got
  // the format wrong. Retrying a process that never started burns a second
  // invocation to learn the same thing.
  for (let attempt = 0; attempt < 2; attempt++) {
    let result: SpawnResult;
    try {
      result = await spawn(
        engine.command ?? engine.id,
        engine.argv({ prompt, cwd: room.projectPath, model: member.model }),
        prompt,
        { cwd: room.projectPath, timeoutMs },
      );
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }

    const binary = engine.command ?? engine.id;
    if (result.startError) return fail(`could not start "${binary}": ${result.startError}`);
    if (result.timedOut) return fail(`timed out after ${timeoutMs}ms`);

    // Parse before judging the exit code. A CLI reports the provider's real
    // error in its own output stream while stderr carries progress chatter,
    // so checking the exit code first showed the human the wrong line.
    let parsedOutput;
    try {
      parsedOutput = engine.parse(result.stdout);
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }
    usage = parsedOutput.usage;

    if (result.code !== 0) {
      return fail(lastLine(result.stderr) || `"${binary}" exited with code ${result.code}`);
    }
    if (parsedOutput.text.trim() === '') {
      return fail(lastLine(result.stderr) || `"${binary}" produced no reply`);
    }

    const reply = parseReply(parsedOutput.text);
    prose = reply.prose;

    if (reply.data !== null) {
      const message = appendMessage(db, {
        roomId: room.id, author: member.name, agentId: member.agentId,
        text: prose, replyTo: reply.data.replyTo ?? undefined,
      });
      recordTurn(db, {
        roomId: room.id, agentId: member.agentId, messageId: message.id,
        usage, ms: Date.now() - started, status: 'ok',
      });
      return { status: 'ok', message, usage, retried, data: reply.data, reason: null };
    }

    if (attempt === 0) {
      retried = true;
      prompt = `${basePrompt}\n\n---\n\n${STRICTER_REPROMPT}`;
    }
  }

  // Twice unparseable. Post the words anyway: losing a member's reply is
  // worse than losing the metadata it should have carried.
  const message = appendMessage(db, {
    roomId: room.id, author: member.name, agentId: member.agentId, text: prose,
  });
  recordTurn(db, {
    roomId: room.id, agentId: member.agentId, messageId: message.id,
    usage, ms: Date.now() - started, status: 'unparsed',
  });
  return {
    status: 'unparsed', message, usage, retried, data: null,
    reason: 'the reply arrived without its metadata block, twice',
  };
}
