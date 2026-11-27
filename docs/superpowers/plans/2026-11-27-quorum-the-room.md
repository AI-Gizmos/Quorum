# Quorum — The Room — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A self-hosted room where a human and several coding-agent members share one conversation, members speak only when `@`-tagged, and every turn is a fresh CLI process whose cost is bounded by an explicit turn budget.

**Architecture:** A Node server owns all state in SQLite and drives agent CLIs as short-lived child processes — one process per turn, no persistent agent sessions. Each turn's prompt is assembled from the room's messages since that member last spoke, so the "shared conversation" is synthesised by the server rather than held by any agent. A browser UI talks to the server over REST plus an SSE stream.

**Tech Stack:** Node ≥ 26, TypeScript run through Node's built-in type stripping (no build step), `node:sqlite`, `node:http`, `node:test`. Vanilla ES modules and CSS in the UI. Zero runtime dependencies; `typescript` is the only devDependency and exists solely for `npm run typecheck`.

**Spec:** `docs/superpowers/specs/2026-11-27-quorum-design.md`

**Scope:** This is plan 1 of 2. It builds the room. Worktrees, artifacts, review rounds, polls, the binding state machine and the decision record are plan 2; this plan must not implement them, but must not make them awkward either — hence the `role` column in Task 3 and the `vote` field in Task 8.

## Global Constraints

- Node floor `>=26.0.0` in `package.json` `engines`. Verified working on v26.13.1.
- Zero runtime dependencies. `typescript` pinned to an exact version (no `^`) as the only devDependency.
- `LICENSE` is MIT, copyright holder exactly `AI-Gizmos`.
- No secrets and no absolute paths under `/Users/<name>` in any committed file. Runtime state lives at `path.join(os.homedir(), '.quorum')`.
- Build products are never committed. `.gitignore` covers `node_modules/`, `dist/`, `.DS_Store`, and `*.local.json`.
- Single documented entry point: `npm start`.
- Every Claude Code member is launched stripped, always: `--strict-mcp-config`, `--settings <empty-json-file>`, an explicit `--model`, and `--output-format json`. A member that inherits the owner's environment pays ~92k input tokens per turn instead of ~45k.
- Members are instructed to reply in at most 120 words, no headings, no preamble. This is a budget mechanism, not a style preference.
- Replay, never resume: a turn is always a fresh process. Never `codex exec resume` or `claude --resume`.
- Defaults: cascade depth 2, 12 turns per round, fan-out width 3.
- Friendly names are unique within the registry and must stay resolvable after a rename, because plan 2's poll records reference them.

## Review Focus

Five conditions the spec implies that no task's happy path exercises. Each has its test added to the task that owns the code.

1. A member's CLI process hangs or dies mid-turn — the room must show a failed turn and stay usable, never hang. (Task 11)
2. A friendly name containing a space, punctuation or non-ASCII character, which `@`-parsing would split or drop. (Task 5)
3. An `@mention` of a name that is registered but not a member of this room, or simply misspelled — must surface to the human, never silently vanish. (Task 5)
4. A reply with a malformed or absent trailing JSON block — one stricter retry, then record and surface it. Routine with small models, not an edge case. (Task 8)
5. Room creation pointed at a path that does not exist, or exists but is not a directory. (Task 3)

---

### Task 1: Project skeleton and database

**Files:**
- Create: `package.json`, `tsconfig.json`, `.gitignore`, `LICENSE`
- Create: `src/db.ts`
- Test: `tests/db.test.ts`

**Interfaces:**
- Consumes: nothing.
- Produces: `openDb(file: string): DatabaseSync` and `migrate(db: DatabaseSync): void`. Every later task takes a `DatabaseSync` as its first argument. Tables created by `migrate`: `agents`, `rooms`, `room_members`, `messages`, `turns`.

- [ ] **Step 1: Write the failing test**

```ts
import { test } from 'node:test';
import assert from 'node:assert';
import { openDb, migrate } from '../src/db.ts';

test('migrate creates every table and is idempotent', () => {
  const db = openDb(':memory:');
  migrate(db);
  migrate(db);
  const names = db.prepare(
    "select name from sqlite_master where type='table' order by name"
  ).all().map((r: any) => r.name);
  for (const t of ['agents', 'messages', 'room_members', 'rooms', 'turns']) {
    assert.ok(names.includes(t), `missing table ${t}`);
  }
});
```

- [ ] **Step 2: Run the test and confirm it fails for the right reason**

Run: `node --test tests/db.test.ts`
Expected: FAIL — module `../src/db.ts` not found. If instead it fails complaining about TypeScript syntax, Node's type stripping is not active: stop and add `--experimental-strip-types` to the `test` script before continuing.

- [ ] **Step 3: Write `package.json`, `tsconfig.json`, `.gitignore`, `LICENSE`, and implement `src/db.ts`**

`package.json`: `"type": "module"`, `"engines": {"node": ">=26.0.0"}`, scripts `start` (`node src/server.ts`), `test` (`node --test tests/`), `typecheck` (`tsc --noEmit`). No `dependencies` key at all.
`tsconfig.json`: `"allowImportingTsExtensions": true`, `"noEmit": true`, `"module": "nodenext"`, `"strict": true`.
`src/db.ts`: wrap `DatabaseSync` from `node:sqlite`. `migrate` runs `CREATE TABLE IF NOT EXISTS` statements inside one transaction and sets `PRAGMA foreign_keys = ON`.

Schema, exactly: `agents(id INTEGER PRIMARY KEY, name TEXT UNIQUE NOT NULL, engine TEXT NOT NULL, model TEXT NOT NULL, persona TEXT, created_at TEXT NOT NULL)`; `rooms(id INTEGER PRIMARY KEY, name TEXT NOT NULL, project_path TEXT NOT NULL, created_at TEXT NOT NULL)`; `room_members(room_id INTEGER NOT NULL REFERENCES rooms(id), agent_id INTEGER NOT NULL REFERENCES agents(id), role TEXT NOT NULL DEFAULT 'member', PRIMARY KEY (room_id, agent_id))`; `messages(id INTEGER PRIMARY KEY, room_id INTEGER NOT NULL REFERENCES rooms(id), author TEXT NOT NULL, text TEXT NOT NULL, reply_to INTEGER, created_at TEXT NOT NULL)`; `turns(id INTEGER PRIMARY KEY, room_id INTEGER NOT NULL, agent_id INTEGER, message_id INTEGER, total_input INTEGER, uncached_input INTEGER, output INTEGER, ms INTEGER, status TEXT NOT NULL, created_at TEXT NOT NULL)`.

- [ ] **Step 4: Run the test and confirm it passes**

Run: `node --test tests/db.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add package.json tsconfig.json .gitignore LICENSE src/db.ts tests/db.test.ts
git commit -m "feat: project skeleton and sqlite schema"
```

---

### Task 2: Agent registry

**Files:**
- Create: `src/registry.ts`
- Test: `tests/registry.test.ts`

**Interfaces:**
- Consumes: `openDb`, `migrate` from Task 1.
- Produces: `type Engine = 'claude' | 'codex'`; `type Agent = { id: number; name: string; engine: Engine; model: string; persona: string | null }`; `importAgent(db, input: { engine: Engine; model: string; name?: string; persona?: string }): Agent`; `listAgents(db): Agent[]`; `renameAgent(db, id: number, name: string): Agent`; `getAgent(db, id: number): Agent | null`.

- [ ] **Step 1: Write the failing test**

```ts
test('an unnamed agent defaults to its model name, and collisions are rejected', () => {
  const db = fresh();
  const a = importAgent(db, { engine: 'codex', model: 'gpt-5-codex' });
  assert.equal(a.name, 'gpt-5-codex');
  const b = importAgent(db, { engine: 'claude', model: 'sonnet-5-5', name: 'Nadia' });
  assert.equal(b.name, 'Nadia');
  assert.throws(() => importAgent(db, { engine: 'claude', model: 'haiku-5-5', name: 'Nadia' }),
    /name already in use/);
});

test('renaming keeps the id stable', () => {
  const db = fresh();
  const a = importAgent(db, { engine: 'claude', model: 'sonnet-5-5', name: 'Nadia' });
  assert.equal(renameAgent(db, a.id, 'Ada').id, a.id);
});
```

- [ ] **Step 2: Run the test and confirm it fails**

Run: `node --test tests/registry.test.ts`
Expected: FAIL — `importAgent` is not a function.

- [ ] **Step 3: Implement `src/registry.ts`**

`importAgent` defaults `name` to `input.model` when absent or blank. A `UNIQUE` violation on `agents.name` is caught and rethrown as `Error('name already in use: ' + name)`, so callers never see a raw SQLite error. `fresh()` is a local test helper that opens `:memory:` and migrates.

- [ ] **Step 4: Run the test and confirm it passes**

Run: `node --test tests/registry.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/registry.ts tests/registry.test.ts
git commit -m "feat: agent registry with friendly names"
```

---

### Task 3: Rooms and membership

**Files:**
- Create: `src/rooms.ts`
- Test: `tests/rooms.test.ts`

**Interfaces:**
- Consumes: `Agent`, `listAgents` from Task 2.
- Produces: `type Room = { id: number; name: string; projectPath: string }`; `type Member = { agentId: number; name: string; engine: Engine; model: string; persona: string | null; role: string }`; `createRoom(db, input: { name: string; projectPath: string; memberIds: number[] }): Room`; `listRooms(db): Room[]`; `roomMembers(db, roomId: number): Member[]`.

- [ ] **Step 1: Write the failing test**

```ts
test('createRoom resolves the project path and attaches members', () => {
  const db = fresh();
  const a = importAgent(db, { engine: 'codex', model: 'gpt-5-codex' });
  const room = createRoom(db, { name: 'keysmith', projectPath: process.cwd(), memberIds: [a.id] });
  assert.ok(path.isAbsolute(room.projectPath));
  assert.deepEqual(roomMembers(db, room.id).map(m => m.name), ['gpt-5-codex']);
});

// Review Focus 5
test('createRoom rejects a missing path and a path that is not a directory', () => {
  const db = fresh();
  assert.throws(() => createRoom(db, { name: 'x', projectPath: '/nope/nowhere', memberIds: [] }),
    /project path does not exist/);
  const file = path.join(process.cwd(), 'package.json');
  assert.throws(() => createRoom(db, { name: 'x', projectPath: file, memberIds: [] }),
    /not a directory/);
});
```

- [ ] **Step 2: Run the test and confirm it fails**

Run: `node --test tests/rooms.test.ts`
Expected: FAIL — `createRoom` is not a function.

- [ ] **Step 3: Implement `src/rooms.ts`**

`createRoom` resolves `projectPath` with `path.resolve`, then `fs.statSync` it: throw `Error('project path does not exist: ' + p)` on `ENOENT` and `Error('project path is not a directory: ' + p)` when `isDirectory()` is false. Insert room and `room_members` rows in one transaction. `role` is `'member'` for every row in this plan; plan 2 uses it to mark a proposer. "Select All" is the caller passing every id from `listAgents`; there is no separate server concept for it.

- [ ] **Step 4: Run the test and confirm it passes**

Run: `node --test tests/rooms.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/rooms.ts tests/rooms.test.ts
git commit -m "feat: rooms with a project path and selected members"
```

---

### Task 4: Transcript

**Files:**
- Create: `src/transcript.ts`
- Test: `tests/transcript.test.ts`

**Interfaces:**
- Consumes: Task 1 schema.
- Produces: `type Message = { id: number; roomId: number; author: string; text: string; replyTo: number | null; createdAt: string }`; `appendMessage(db, input: { roomId: number; author: string; text: string; replyTo?: number }): Message`; `messagesAfter(db, roomId: number, afterId: number): Message[]`; `lastMessageIdBy(db, roomId: number, author: string): number`.

- [ ] **Step 1: Write the failing test**

```ts
test('messagesAfter returns only what a member has not seen, in order', () => {
  const db = fresh();
  const r = room(db);
  appendMessage(db, { roomId: r.id, author: 'dillan', text: 'one' });
  const mine = appendMessage(db, { roomId: r.id, author: 'Nadia', text: 'two' });
  appendMessage(db, { roomId: r.id, author: 'dillan', text: 'three' });
  assert.equal(lastMessageIdBy(db, r.id, 'Nadia'), mine.id);
  assert.deepEqual(messagesAfter(db, r.id, mine.id).map(m => m.text), ['three']);
});

test('lastMessageIdBy is 0 for an author who has not spoken', () => {
  const db = fresh();
  assert.equal(lastMessageIdBy(db, room(db).id, 'Ada'), 0);
});
```

- [ ] **Step 2: Run the test and confirm it fails**

Run: `node --test tests/transcript.test.ts`
Expected: FAIL — `appendMessage` is not a function.

- [ ] **Step 3: Implement `src/transcript.ts`**

`createdAt` is `new Date().toISOString()`. `messagesAfter` orders by `id` ascending and filters `id > afterId`. `lastMessageIdBy` returns `max(id)` for that author in that room, coalesced to `0`.

- [ ] **Step 4: Run the test and confirm it passes**

Run: `node --test tests/transcript.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/transcript.ts tests/transcript.test.ts
git commit -m "feat: room transcript with since-last-spoke queries"
```

---

### Task 5: Mention parsing and resolution

**Files:**
- Create: `src/mentions.ts`
- Test: `tests/mentions.test.ts`

**Interfaces:**
- Consumes: `Member` from Task 3.
- Produces: `parseMentions(text: string, known: string[]): string[]` and `resolveMentions(names: string[], members: Member[]): { resolved: Member[]; unknown: string[] }`.

Note the signature: parsing takes the list of known names, because a friendly name may contain spaces and cannot be recovered by a token regex alone.

- [ ] **Step 1: Write the failing test**

```ts
test('plain mentions parse and resolve', () => {
  const known = ['Nadia', 'gpt-5-codex'];
  assert.deepEqual(parseMentions('@Nadia and @gpt-5-codex, thoughts?', known),
    ['Nadia', 'gpt-5-codex']);
});

// Review Focus 2
test('names with a space, punctuation or non-ASCII characters still match', () => {
  const known = ['Dr. Grim', 'Ada Lovelace', 'Ωmega'];
  assert.deepEqual(parseMentions('@Ada Lovelace what about @Dr. Grim and @Ωmega?', known).sort(),
    ['Ada Lovelace', 'Dr. Grim', 'Ωmega']);
});

test('an email address is not a mention', () => {
  assert.deepEqual(parseMentions('mail me at dillan@example.com', ['example']), []);
});

// Review Focus 3
test('a mention outside the room is reported as unknown, not dropped', () => {
  const members = [member('Nadia')];
  const out = resolveMentions(['Nadia', 'Ada'], members);
  assert.deepEqual(out.resolved.map(m => m.name), ['Nadia']);
  assert.deepEqual(out.unknown, ['Ada']);
});
```

- [ ] **Step 2: Run the test and confirm it fails**

Run: `node --test tests/mentions.test.ts`
Expected: FAIL — `parseMentions` is not a function.

- [ ] **Step 3: Implement `src/mentions.ts`**

Match longest known name first so `Ada` cannot shadow `Ada Lovelace`: sort `known` by length descending, and at each `@` test the candidates against the following text. A mention counts only when the `@` is at the start of the string or preceded by whitespace or an opening bracket — that is what excludes email addresses. Comparison is case-insensitive; the returned string is the registry's spelling, not the typed one. Each name appears at most once in the result.

- [ ] **Step 4: Run the test and confirm it passes**

Run: `node --test tests/mentions.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/mentions.ts tests/mentions.test.ts
git commit -m "feat: mention parsing that tolerates real names"
```

---

### Task 6: Turn budget and cascade bounds

**Files:**
- Create: `src/budget.ts`
- Test: `tests/budget.test.ts`

**Interfaces:**
- Consumes: nothing.
- Produces: `type Limits = { maxRoundTurns: number; maxDepth: number; maxDailyTurns: number }`; `DEFAULT_LIMITS: Limits` (`12`, `2`, `200`); `type Round = { turns: number; depth: number }`; `newRound(): Round`; `admitTurn(round: Round, dailyTurns: number, limits?: Limits): { allow: boolean; warn: boolean; reason?: string }`; `spend(round: Round, depth: number): Round`.

- [ ] **Step 1: Write the failing test**

```ts
test('a round stops at its turn ceiling and at its depth ceiling', () => {
  let r = newRound();
  for (let i = 0; i < 12; i++) r = spend(r, 1);
  assert.equal(admitTurn(r, 0).allow, false);
  assert.match(admitTurn(r, 0).reason!, /round turn budget/);
  const deep = spend(spend(newRound(), 1), 2);
  assert.equal(admitTurn(deep, 0).allow, false);
  assert.match(admitTurn(deep, 0).reason!, /cascade depth/);
});

test('it warns before it stops, and the daily ceiling stops too', () => {
  let r = newRound();
  for (let i = 0; i < 10; i++) r = spend(r, 1);
  assert.deepEqual(admitTurn(r, 0), { allow: true, warn: true });
  assert.equal(admitTurn(newRound(), 200).allow, false);
});
```

- [ ] **Step 2: Run the test and confirm it fails**

Run: `node --test tests/budget.test.ts`
Expected: FAIL — `newRound` is not a function.

- [ ] **Step 3: Implement `src/budget.ts`**

Pure functions, no database. `spend` returns a new `Round` with `turns` incremented and `depth` set to the max of the current and given depth. `warn` is true from 80% of `maxRoundTurns`. A human message starts a new round, which is the caller's job, not this module's. Never downgrade a model to stay inside budget: `admitTurn` only ever allows or refuses.

- [ ] **Step 4: Run the test and confirm it passes**

Run: `node --test tests/budget.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/budget.ts tests/budget.test.ts
git commit -m "feat: per-round and daily turn budgets with a cascade cap"
```

---

### Task 7: Prompt assembly

**Files:**
- Create: `src/prompt.ts`
- Test: `tests/prompt.test.ts`

**Interfaces:**
- Consumes: `Member` (Task 3), `Message` (Task 4).
- Produces: `buildPrompt(input: { member: Member; since: Message[]; summary: string | null; artifact: string | null; instruction: string }): string` and `REPLY_CONTRACT: string`.

- [ ] **Step 1: Write the failing test**

```ts
test('a prompt carries the contract, the persona, the unseen messages and the instruction', () => {
  const p = buildPrompt({
    member: member('Nadia', 'You care about entropy maths.'),
    since: [msg('dillan', 'look at this'), msg('Ada', 'seems fine')],
    summary: 'Earlier: the room agreed on scope.',
    artifact: 'diff --git a/x b/x',
    instruction: 'Review this diff.',
  });
  assert.ok(p.includes(REPLY_CONTRACT));
  assert.ok(p.includes('You care about entropy maths.'));
  assert.ok(p.includes('@dillan: look at this'));
  assert.ok(p.includes('@Ada: seems fine'));
  assert.ok(p.includes('Earlier: the room agreed on scope.'));
  assert.ok(p.includes('diff --git a/x b/x'));
  assert.ok(p.trimEnd().endsWith('Review this diff.'));
});

test('the whole history never travels: omitted sections leave no empty headings', () => {
  const p = buildPrompt({ member: member('Nadia'), since: [], summary: null,
    artifact: null, instruction: 'Say hello.' });
  assert.ok(!/SUMMARY|ARTIFACT|NEW MESSAGES/.test(p));
});
```

- [ ] **Step 2: Run the test and confirm it fails**

Run: `node --test tests/prompt.test.ts`
Expected: FAIL — `buildPrompt` is not a function.

- [ ] **Step 3: Implement `src/prompt.ts`**

Sections joined by `\n\n---\n\n`, in this order, each omitted entirely when empty: `REPLY_CONTRACT`, persona, summary, artifact, unseen messages rendered as `@author: text`, instruction last.

`REPLY_CONTRACT` is fixed copy and states: you are one member of a project chat room; reply in at most 120 words with no headings and no preamble; you may `@`-tag another member; prefer the material you were given over reading files; and end your reply with a fenced `json` block containing `{"mentions": [], "replyTo": null, "vote": null}`. The 120-word cap and the trailing block are the two things Task 8 and Task 12 depend on, so they must be unambiguous in the copy.

- [ ] **Step 4: Run the test and confirm it passes**

Run: `node --test tests/prompt.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/prompt.ts tests/prompt.test.ts
git commit -m "feat: prompt assembly from unseen messages and a rolling summary"
```

---

### Task 8: Reply parsing and the non-compliance policy

**Files:**
- Create: `src/reply.ts`
- Test: `tests/reply.test.ts`

**Interfaces:**
- Consumes: nothing.
- Produces: `type ReplyData = { mentions: string[]; replyTo: number | null; vote: string | null }`; `type ParsedReply = { prose: string; data: ReplyData | null }`; `parseReply(raw: string): ParsedReply`; `STRICTER_REPROMPT: string`.

`vote` is parsed and carried here but unused until plan 2.

- [ ] **Step 1: Write the failing test**

```ts
test('the trailing json block is parsed and stripped from the prose', () => {
  const r = parseReply('Looks good to me.\n\n```json\n{"mentions":["Ada"],"replyTo":4,"vote":null}\n```');
  assert.equal(r.prose, 'Looks good to me.');
  assert.deepEqual(r.data, { mentions: ['Ada'], replyTo: 4, vote: null });
});

// Review Focus 4
test('a missing or malformed block yields null data and keeps the prose intact', () => {
  assert.equal(parseReply('Just prose.').data, null);
  assert.equal(parseReply('Just prose.').prose, 'Just prose.');
  const bad = parseReply('Prose.\n\n```json\n{"mentions": [oops}\n```');
  assert.equal(bad.data, null);
  assert.equal(bad.prose, 'Prose.');
});

test('missing keys default rather than throw, and a non-array mentions is rejected', () => {
  assert.deepEqual(parseReply('x\n\n```json\n{}\n```').data,
    { mentions: [], replyTo: null, vote: null });
  assert.equal(parseReply('x\n\n```json\n{"mentions":"Ada"}\n```').data, null);
});
```

- [ ] **Step 2: Run the test and confirm it fails**

Run: `node --test tests/reply.test.ts`
Expected: FAIL — `parseReply` is not a function.

- [ ] **Step 3: Implement `src/reply.ts`**

Take the *last* fenced `json` block in the string, so a block quoted mid-reply cannot win. Parse inside a try/catch; any failure returns `data: null` with the prose unchanged — this module never throws. Validate shape after parsing: `mentions` must be an array of strings or the whole block is rejected as malformed; absent keys take their defaults.

`STRICTER_REPROMPT` is the fixed copy appended on the single retry, restating only the block requirement with a literal example. Task 11 owns the retry; this module owns the words.

- [ ] **Step 4: Run the test and confirm it passes**

Run: `node --test tests/reply.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/reply.ts tests/reply.test.ts
git commit -m "feat: tolerant reply parsing with a strict retry prompt"
```

---

### Task 9: Engine interface and the Codex adapter

**Files:**
- Create: `src/engines/types.ts`, `src/engines/codex.ts`
- Test: `tests/engines/codex.test.ts`

**Interfaces:**
- Consumes: nothing.
- Produces: `type Usage = { totalInput: number; uncachedInput: number; output: number }`; `type RunArgs = { prompt: string; cwd: string; model: string }`; `type RunResult = { text: string; usage: Usage; ms: number }`; `interface Engine { readonly id: 'claude' | 'codex'; argv(args: RunArgs): string[]; parse(stdout: string): { text: string; usage: Usage }; }`; `codexEngine: Engine`.

Adapters are split into `argv` and `parse` precisely so they are testable without spawning anything. Task 11 owns spawning.

- [ ] **Step 1: Write the failing test**

```ts
test('codex argv never resumes and always sandboxes read-only', () => {
  const a = codexEngine.argv({ prompt: 'hi', cwd: '/tmp/x', model: 'gpt-5-codex' });
  assert.deepEqual(a, ['exec', '--json', '--sandbox', 'read-only', '-C', '/tmp/x',
    '-m', 'gpt-5-codex']);
  assert.ok(!a.includes('resume'));
});

test('codex parse reads the turn.completed usage and the agent message', () => {
  const stdout = [
    '{"type":"thread.started","thread_id":"t1"}',
    '{"type":"item.completed","item":{"type":"agent_message","text":"Looks fine."}}',
    '{"type":"turn.completed","usage":{"input_tokens":20460,"cached_input_tokens":13184,"output_tokens":170,"reasoning_output_tokens":30}}',
  ].join('\n');
  const { text, usage } = codexEngine.parse(stdout);
  assert.equal(text, 'Looks fine.');
  assert.deepEqual(usage, { totalInput: 20460, uncachedInput: 7276, output: 200 });
});

test('codex parse survives interleaved non-json lines', () => {
  assert.equal(codexEngine.parse('Reading additional input from stdin...\n' +
    '{"type":"item.completed","item":{"type":"agent_message","text":"ok"}}').text, 'ok');
});
```

- [ ] **Step 2: Run the test and confirm it fails**

Run: `node --test tests/engines/codex.test.ts`
Expected: FAIL — module `../../src/engines/codex.ts` not found.

- [ ] **Step 3: Implement `src/engines/types.ts` and `src/engines/codex.ts`**

Codex reports `input_tokens` *inclusive* of cached, so `uncachedInput = input_tokens - cached_input_tokens`. `output` sums `output_tokens` and `reasoning_output_tokens`. Parse line by line, skipping anything that is not JSON; take the last `turn.completed` for usage and the last `agent_message` for text. The prompt goes in on stdin, never as an argv element — that is why `argv` returns no prompt.

- [ ] **Step 4: Run the test and confirm it passes**

Run: `node --test tests/engines/codex.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/engines/types.ts src/engines/codex.ts tests/engines/codex.test.ts
git commit -m "feat: engine interface and codex adapter"
```

---

### Task 10: The Claude Code adapter

**Files:**
- Create: `src/engines/claude.ts`
- Modify: `src/engines/types.ts` — add `settingsFile(): string` to the `Engine` interface as optional
- Test: `tests/engines/claude.test.ts`

**Interfaces:**
- Consumes: `Engine`, `Usage`, `RunArgs` from Task 9.
- Produces: `claudeEngine: Engine`.

- [ ] **Step 1: Write the failing test**

```ts
test('claude argv is always stripped and model-pinned', () => {
  const a = claudeEngine.argv({ prompt: 'hi', cwd: '/tmp/x', model: 'sonnet-5-5' });
  assert.ok(a.includes('-p'));
  assert.ok(a.includes('--strict-mcp-config'));
  assert.ok(a.includes('--settings'));
  assert.deepEqual(a.slice(a.indexOf('--model'), a.indexOf('--model') + 2),
    ['--model', 'sonnet-5-5']);
  assert.deepEqual(a.slice(a.indexOf('--output-format'), a.indexOf('--output-format') + 2),
    ['--output-format', 'json']);
  assert.ok(!a.includes('--resume'));
});

test('claude parse sums the three input fields, because input_tokens excludes cache', () => {
  const stdout = JSON.stringify({
    result: 'Looks fine.',
    usage: { input_tokens: 2, cache_read_input_tokens: 23689,
             cache_creation_input_tokens: 21981, output_tokens: 40 },
  });
  const { text, usage } = claudeEngine.parse(stdout);
  assert.equal(text, 'Looks fine.');
  assert.deepEqual(usage, { totalInput: 45672, uncachedInput: 2, output: 40 });
});

test('claude parse surfaces an error result as a throw', () => {
  assert.throws(() => claudeEngine.parse(JSON.stringify({ is_error: true,
    result: 'Failed to authenticate' })), /Failed to authenticate/);
});
```

- [ ] **Step 2: Run the test and confirm it fails**

Run: `node --test tests/engines/claude.test.ts`
Expected: FAIL — module `../../src/engines/claude.ts` not found.

- [ ] **Step 3: Implement `src/engines/claude.ts`**

`settingsFile()` writes `{}` once to `path.join(os.homedir(), '.quorum', 'empty-settings.json')` and returns that path; `argv` passes it to `--settings`. Note the asymmetry with Codex that the tests pin: Claude's `input_tokens` *excludes* cached tokens, so `totalInput` is the sum of all three input fields while `uncachedInput` is `input_tokens` alone. Getting this backwards silently misreports every budget figure, which is why it has its own test.

An `is_error: true` payload throws with the `result` text as the message, so Task 11 records a failed turn rather than posting an authentication error into the room as if a member had said it.

- [ ] **Step 4: Run the test and confirm it passes**

Run: `node --test tests/engines/claude.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/engines/claude.ts src/engines/types.ts tests/engines/claude.test.ts
git commit -m "feat: claude code adapter launched stripped and model-pinned"
```

---

### Task 11: Turn execution

**Files:**
- Create: `src/turn.ts`
- Test: `tests/turn.test.ts`

**Interfaces:**
- Consumes: `Engine` (Task 9), `buildPrompt` (Task 7), `parseReply` and `STRICTER_REPROMPT` (Task 8), `appendMessage` (Task 4).
- Produces: `type TurnOutcome = { status: 'ok' | 'unparsed' | 'failed'; message: Message | null; usage: Usage | null; retried: boolean }`; `runTurn(db, input: { room: Room; member: Member; instruction: string; artifact: string | null; summary: string | null; engines: Record<string, Engine>; spawn?: SpawnFn; timeoutMs?: number }): Promise<TurnOutcome>`; `type SpawnFn = (cmd: string, argv: string[], stdin: string, timeoutMs: number) => Promise<{ stdout: string; code: number | null; timedOut: boolean }>`.

The injectable `spawn` is what keeps this task's tests free of real CLI calls; the default implementation wraps `node:child_process`.

- [ ] **Step 1: Write the failing test**

```ts
test('a compliant turn posts one message and records usage', async () => {
  const out = await runTurn(db, { ...base, spawn: fakeSpawn(okStdout) });
  assert.equal(out.status, 'ok');
  assert.equal(out.message!.author, 'Nadia');
  assert.equal(out.retried, false);
  assert.equal(countTurns(db, 'ok'), 1);
});

// Review Focus 4
test('an unparseable reply is retried exactly once, then recorded as unparsed', async () => {
  const spawn = fakeSpawnSequence([proseOnly, proseOnly]);
  const out = await runTurn(db, { ...base, spawn });
  assert.equal(spawn.calls.length, 2);
  assert.ok(spawn.calls[1].stdin.includes(STRICTER_REPROMPT));
  assert.equal(out.status, 'unparsed');
  assert.ok(out.message, 'the prose is still posted to the room');
});

// Review Focus 1
test('a hung process is killed at the timeout and recorded as failed, not thrown', async () => {
  const out = await runTurn(db, { ...base, spawn: hangingSpawn, timeoutMs: 50 });
  assert.equal(out.status, 'failed');
  assert.equal(out.message, null);
  assert.equal(countTurns(db, 'failed'), 1);
});

// Review Focus 1
test('an engine that throws is recorded as failed and never posts as the member', async () => {
  const out = await runTurn(db, { ...base, spawn: fakeSpawn(authErrorStdout) });
  assert.equal(out.status, 'failed');
  assert.equal(out.message, null);
});
```

- [ ] **Step 2: Run the test and confirm it fails**

Run: `node --test tests/turn.test.ts`
Expected: FAIL — `runTurn` is not a function.

- [ ] **Step 3: Implement `src/turn.ts`**

Sequence: look up the engine by `member.engine`; gather unseen messages with `messagesAfter(db, room.id, lastMessageIdBy(db, room.id, member.name))`; `buildPrompt`; spawn with `cwd = room.projectPath`; `engine.parse`; `parseReply`.

On `data === null`, re-spawn once with `STRICTER_REPROMPT` appended to the prompt and `retried: true`. If the second attempt is also unparsed, post the prose anyway and return `status: 'unparsed'` — losing a member's words is worse than losing its metadata.

Every exit path writes one `turns` row with status, usage and elapsed ms, including failures. A timeout or a throw from `engine.parse` posts nothing: the room must never attribute an authentication error to a member as though it had spoken. `runTurn` itself does not throw.

- [ ] **Step 4: Run the test and confirm it passes**

Run: `node --test tests/turn.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/turn.ts tests/turn.test.ts
git commit -m "feat: turn execution with one strict retry and hard timeouts"
```

---

### Task 12: The router

**Files:**
- Create: `src/router.ts`
- Test: `tests/router.test.ts`

**Interfaces:**
- Consumes: `parseMentions`/`resolveMentions` (Task 5), budget functions (Task 6), `runTurn` (Task 11), `appendMessage` (Task 4).
- Produces: `postHumanMessage(db, input: { roomId: number; author: string; text: string; deps: Deps }): Promise<RouteResult>`; `type RouteResult = { message: Message; turns: TurnOutcome[]; notices: string[] }`; `type Deps = { engines: Record<string, Engine>; spawn?: SpawnFn; limits?: Limits; fanOut?: number }`.

- [ ] **Step 1: Write the failing test**

```ts
test('only tagged members take a turn', async () => {
  const res = await postHumanMessage(db, { roomId, author: 'dillan',
    text: '@Nadia thoughts?', deps });
  assert.deepEqual(res.turns.map(t => t.message!.author), ['Nadia']);
});

test('an untagged message produces no turns at all', async () => {
  const res = await postHumanMessage(db, { roomId, author: 'dillan',
    text: 'thinking out loud', deps });
  assert.equal(res.turns.length, 0);
});

// Review Focus 3
test('an unknown mention becomes a notice rather than silence', async () => {
  const res = await postHumanMessage(db, { roomId, author: 'dillan',
    text: '@Nobody hello', deps });
  assert.equal(res.turns.length, 0);
  assert.ok(res.notices.some(n => /Nobody/.test(n)));
});

test('a member tagging back is followed once, then the depth cap stops it', async () => {
  // Nadia's reply tags Ada; Ada's reply tags Nadia again.
  const res = await postHumanMessage(db, { roomId, author: 'dillan',
    text: '@Nadia start', deps: tagBackDeps });
  assert.deepEqual(res.turns.map(t => t.message!.author), ['Nadia', 'Ada']);
  assert.ok(res.notices.some(n => /cascade depth/.test(n)));
});

test('fan-out runs a round concurrently but never wider than the limit', async () => {
  const res = await postHumanMessage(db, { roomId, author: 'dillan',
    text: '@Nadia @Ada @Rex go', deps: { ...deps, fanOut: 2 } });
  assert.equal(res.turns.length, 3);
  assert.ok(maxConcurrent(deps.spawn) <= 2);
});
```

- [ ] **Step 2: Run the test and confirm it fails**

Run: `node --test tests/router.test.ts`
Expected: FAIL — `postHumanMessage` is not a function.

- [ ] **Step 3: Implement `src/router.ts`**

A human message calls `newRound()`; nothing else does. Resolve mentions against `roomMembers`; append unknown names to `notices` as `'no member named X in this room'`. Run each round's tagged members through `runTurn` in parallel batches of at most `fanOut` (default 3).

Then walk cascades: a reply's `data.mentions` produce the next round's members at `depth + 1`, each gated by `admitTurn`. A refusal appends its `reason` to `notices` and ends the cascade — the human always learns why the room went quiet. A `warn` appends a notice and continues. Daily turn count comes from counting today's `turns` rows.

- [ ] **Step 4: Run the test and confirm it passes**

Run: `node --test tests/router.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/router.ts tests/router.test.ts
git commit -m "feat: mention-gated routing with bounded cascades and fan-out"
```

---

### Task 13: HTTP server and the event stream

**Files:**
- Create: `src/server.ts`
- Test: `tests/server.test.ts`

**Interfaces:**
- Consumes: everything above.
- Produces: `createServer(db, deps: Deps): http.Server`. Routes: `GET /api/agents`, `POST /api/agents`, `PATCH /api/agents/:id`, `GET /api/rooms`, `POST /api/rooms`, `GET /api/rooms/:id/messages`, `POST /api/rooms/:id/messages`, `GET /api/rooms/:id/stream` (SSE), and static files from `ui/`.

- [ ] **Step 1: Write the failing test**

```ts
test('a posted message returns the message, its turns and any notices', async () => {
  const res = await fetch(`${base}/api/rooms/${roomId}/messages`, { method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ author: 'dillan', text: '@Nadia hi' }) });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.message.text, '@Nadia hi');
  assert.equal(body.turns.length, 1);
  assert.ok(Array.isArray(body.notices));
});

test('creating a room with a bad path is a 400 carrying the reason', async () => {
  const res = await post('/api/rooms', { name: 'x', projectPath: '/nope', memberIds: [] });
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /does not exist/);
});

test('the stream emits a message event when the room gains a message', async () => {
  const seen = firstSseEvent(`${base}/api/rooms/${roomId}/stream`);
  await post(`/api/rooms/${roomId}/messages`, { author: 'dillan', text: 'hello' });
  assert.equal((await seen).type, 'message');
});
```

- [ ] **Step 2: Run the test and confirm it fails**

Run: `node --test tests/server.test.ts`
Expected: FAIL — `createServer` is not a function.

- [ ] **Step 3: Implement `src/server.ts`**

`node:http` only, no framework. Bind `127.0.0.1` by default with the port from `QUORUM_PORT` or 7777. JSON bodies are read with a size cap; a thrown `Error` from a domain module becomes `400` with `{ error: message }`, an unknown route `404`. SSE holds the response open, writes a comment line every 30s as a keep-alive, and pushes `message`, `turn` and `notice` events from an in-process emitter the router already feeds. Static files are served from `ui/` with an extension-to-MIME map; nothing outside `ui/` is reachable.

- [ ] **Step 4: Run the test and confirm it passes**

Run: `node --test tests/server.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/server.ts tests/server.test.ts
git commit -m "feat: http api and sse stream"
```

---

### Task 14: The browser UI

**Files:**
- Create: `ui/index.html`, `ui/app.js`, `ui/app.css`
- Test: `tests/ui.test.ts`

**Interfaces:**
- Consumes: the Task 13 routes.
- Produces: no module exports. Three screens: **Agents** (import with engine, model, friendly name and persona; rename), **New room** (name, folder path, a member checklist with a *Select All* control), **Room** (transcript, composer with `@` autocomplete, a notice strip, and a turn counter against the round budget).

- [ ] **Step 1: Write the failing test**

```ts
test('mentionsFor offers every member and matches names containing spaces', () => {
  const { mentionsFor } = await import('../ui/app.js');
  assert.deepEqual(mentionsFor('@Ada L', ['Ada Lovelace', 'Nadia']), ['Ada Lovelace']);
  assert.deepEqual(mentionsFor('@', ['Ada Lovelace', 'Nadia']), ['Ada Lovelace', 'Nadia']);
});

test('selectAll toggles every member id and back', () => {
  const { selectAll } = await import('../ui/app.js');
  assert.deepEqual(selectAll([1, 2, 3], []), [1, 2, 3]);
  assert.deepEqual(selectAll([1, 2, 3], [1, 2, 3]), []);
});
```

- [ ] **Step 2: Run the test and confirm it fails**

Run: `node --test tests/ui.test.ts`
Expected: FAIL — `../ui/app.js` not found.

- [ ] **Step 3: Implement the three UI files**

`app.js` exports `mentionsFor(text, names)` and `selectAll(allIds, selectedIds)` as pure functions so they are testable in Node without a DOM; everything else is DOM wiring behind a `if (typeof document !== 'undefined')` guard. Render messages with the author's friendly name and a colour derived from it, so a four-voice room stays readable. Subscribe to the SSE stream and append on `message`; show `notice` events in the strip rather than as chat messages, because a budget refusal is not something a member said. No framework, no bundler, no CDN.

- [ ] **Step 4: Run the test and confirm it passes**

Run: `node --test tests/ui.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add ui/ tests/ui.test.ts
git commit -m "feat: browser ui for agents, rooms and the chat"
```

---

### Task 15: README and a clean-clone run

**Files:**
- Create: `README.md`
- Test: manual, scripted below.

**Interfaces:**
- Consumes: everything.
- Produces: nothing in code. This task's deliverable is that a stranger can get it running from the README alone, which the workspace requires of every tool.

- [ ] **Step 1: Write `README.md`**

Sections: what Quorum is in two sentences; requirements (Node ≥ 26, and at least one of `claude` or `codex` on `PATH`, authenticated); install (`npm install`, which installs only the typecheck devDependency); run (`npm start`, then the printed URL); first use, as a walkthrough — import an agent, give it a friendly name, create a room pointed at a project folder, select members, tag one; configuration (`QUORUM_PORT`, where state lives, the budget defaults and how to change them); what it does not do yet, naming polls and worktrees as plan 2; the independent-project disclaimer the other tools in this workspace carry.

State plainly that every turn spends the member's subscription allowance, that cost tracks the number of turns rather than the length of the conversation, and that members are deliberately launched with a stripped configuration for that reason — a reader who "fixes" that by passing their own settings doubles every turn's token count.

- [ ] **Step 2: Verify from a clean clone**

```bash
cd "$(mktemp -d)" && git clone /Users/dillan/claude/ai-gizmos/Quorum q && cd q
npm install && npm test && npm run typecheck
```
Expected: dependencies install, every test passes, typecheck is clean.

- [ ] **Step 3: Verify one real turn end to end**

Start the server, import the engine that is authenticated on this machine, create a room pointed at the Quorum checkout itself, and tag the member with a question about a file. Expected: a reply appears in the room within ~10s, and the turn counter increments by exactly one.

- [ ] **Step 4: Commit**

```bash
git add README.md
git commit -m "docs: readme with install, first use and cost notes"
```

---

## Self-Review

**Spec coverage.** Every section of the design that belongs to plan 1 maps to a task: stateless turns (11), context policy (7), the 120-word cap (7), mention gating and cascade bounds (5, 6, 12), stripped and model-pinned launches (10), structured replies and non-compliance (8, 11), the agent registry and room-creation workflow (2, 3, 14), budgets and concurrency (6, 12). Deliberately absent, as plan 2: worktrees, artifacts, rounds, polls, the binding state machine, the decision record. The rolling summary has a parameter and a prompt slot (7) but no producer in this plan — rooms pass `null` until plan 2 adds one, which the spec leaves to the builder.

**Type consistency.** `Usage` is `{totalInput, uncachedInput, output}` everywhere, and the two adapters compute it differently on purpose — Codex's `input_tokens` includes cached tokens, Claude's excludes them. Both have a test pinning their arithmetic. `Member.name` is the friendly name and is the only identifier used in message authorship and mention resolution.

**Proportion.** ~930 lines against a 350-line spec — 2.7x, which is on the high side. Checked rather than excused: no step contains a function body, and every code block is either a test's assertions (which the plan must fix, since the test *is* the specification of each task) or a commit command. The only fixed copy specified in full is `REPLY_CONTRACT` and `STRICTER_REPROMPT`, because two later tasks parse what they produce. The length is 15 tasks x the task template, not prose padding; if it still reads long during execution, the tests are the part to keep.
