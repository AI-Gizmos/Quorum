import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { claudeEngine } from '../../src/engines/claude.ts';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'quorum-test-'));
process.env.QUORUM_HOME = home;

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

test('unreadable output throws rather than returning an empty reply', () => {
  assert.throws(() => claudeEngine.parse('not json at all'));
});

test('settingsFile writes an empty settings object and is idempotent', () => {
  const first = claudeEngine.settingsFile!();
  const second = claudeEngine.settingsFile!();
  assert.equal(first, second);
  assert.equal(fs.readFileSync(first, 'utf8').trim(), '{}');
  assert.ok(first.startsWith(home), 'honours QUORUM_HOME');
});

test('the adapter id matches the registry engine value', () => {
  assert.equal(claudeEngine.id, 'claude');
});

test('a read-only claude turn gets no editing tools', () => {
  const a = claudeEngine.argv({ prompt: 'hi', cwd: '/tmp/x', model: 'sonnet-5-5' });
  const tools = a[a.indexOf('--allowed-tools') + 1]!;
  assert.equal(tools, 'Read,Grep,Glob');
  assert.ok(!/Edit|Write|Bash/.test(tools));
  assert.ok(!a.includes('--permission-mode'));
});

test('a write turn gets editing tools and is still stripped and model-pinned', () => {
  const a = claudeEngine.argv({ prompt: 'hi', cwd: '/tmp/wt', model: 'sonnet-5-5', write: true });
  const tools = a[a.indexOf('--allowed-tools') + 1]!;
  for (const tool of ['Read', 'Grep', 'Glob', 'Edit', 'Write']) {
    assert.ok(tools.split(',').includes(tool), `missing ${tool}`);
  }
  assert.ok(a.includes('--strict-mcp-config'));
  assert.ok(a.includes('--settings'));
  assert.deepEqual(a.slice(a.indexOf('--model'), a.indexOf('--model') + 2),
    ['--model', 'sonnet-5-5']);
  assert.deepEqual(a.slice(a.indexOf('--add-dir'), a.indexOf('--add-dir') + 2),
    ['--add-dir', '/tmp/wt']);
  assert.deepEqual(a.slice(a.indexOf('--permission-mode'), a.indexOf('--permission-mode') + 2),
    ['--permission-mode', 'acceptEdits']);
  assert.ok(!a.includes('--dangerously-skip-permissions'));
  assert.ok(!a.includes('--resume'));
});

// C1: --allowed-tools is a pre-approval list, and Claude Code headless has no
// OS sandbox. --add-dir scopes the file tools; it does not scope Bash, so an
// unrestricted Bash lets a member run `git -C <project> merge` and land its
// own change with no vote — the binding mechanism defeated from inside the
// thing it binds. A member needs no shell: Quorum commits its worktree for
// it, which is also the only way a Codex member can commit at all.
test('a write turn gets no shell, so it cannot reach the integration tree', () => {
  const a = claudeEngine.argv({ prompt: 'hi', cwd: '/tmp/wt', model: 'sonnet-5-5', write: true });
  const tools = a[a.indexOf('--allowed-tools') + 1]!.split(',');
  assert.ok(!tools.some(tool => tool === 'Bash' || tool.startsWith('Bash(')),
    `no shell on a write turn: ${tools.join(',')}`);
  assert.deepEqual(tools, ['Read', 'Grep', 'Glob', 'Edit', 'Write']);
});
