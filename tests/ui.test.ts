import { test } from 'node:test';
import assert from 'node:assert';
import { readFile } from 'node:fs/promises';

// Pre-flight Row 10: the plan's versions of these two tests used `await`
// inside a non-async arrow, which is a syntax error. Fixed here.
test('mentionsFor offers every member and matches names containing spaces', async () => {
  const { mentionsFor } = await import('../ui/app.js');
  assert.deepEqual(mentionsFor('@Ada L', ['Ada Lovelace', 'Nadia']), ['Ada Lovelace']);
  assert.deepEqual(mentionsFor('@', ['Ada Lovelace', 'Nadia']), ['Ada Lovelace', 'Nadia']);
});

test('selectAll toggles every member id and back', async () => {
  const { selectAll } = await import('../ui/app.js');
  assert.deepEqual(selectAll([1, 2, 3], []), [1, 2, 3]);
  assert.deepEqual(selectAll([1, 2, 3], [1, 2, 3]), []);
});

test('mentionsFor only completes the tag being typed', async () => {
  const { mentionsFor } = await import('../ui/app.js');
  assert.deepEqual(mentionsFor('no tag here', ['Nadia']), []);
  assert.deepEqual(mentionsFor('@Nadia already done ', ['Nadia']), []);
  assert.deepEqual(mentionsFor('ask @Nad', ['Nadia']), ['Nadia']);
});

test('a partially selected set selects all the rest', async () => {
  const { selectAll } = await import('../ui/app.js');
  assert.deepEqual(selectAll([1, 2, 3], [2]), [1, 2, 3]);
});

test('authorColour is stable per name and varies between names', async () => {
  const { authorColour } = await import('../ui/app.js');
  assert.equal(authorColour('Nadia'), authorColour('Nadia'));
  assert.notEqual(authorColour('Nadia'), authorColour('Ada'));
  assert.match(authorColour('Nadia'), /^hsl\(/);
});

test('every artifact state has a human label, so none renders blank', async () => {
  const { stateBadge } = await import('../ui/app.js');
  for (const state of ['draft', 'proposed', 'under_review', 'voted', 'approved',
    'merged', 'rejected', 'rework', 'escalated']) {
    assert.ok(stateBadge(state).length > 0, state);
  }
  assert.equal(stateBadge('under_review'), 'under review');
  assert.equal(stateBadge('escalated'), 'waiting on you');
  assert.equal(stateBadge('nonsense'), 'nonsense');
});

test('voteSummary shows the member tally and names an override separately', async () => {
  const { voteSummary } = await import('../ui/app.js');
  const tallied = {
    poll: { humanChoice: null, outcome: 'merged' },
    memberTally: { approve: 2, reject: 1 },
  };
  assert.match(voteSummary(tallied), /2 approve/);
  assert.match(voteSummary(tallied), /1 reject/);
  assert.ok(!/overrid/i.test(voteSummary(tallied)));

  const overridden = {
    poll: { humanChoice: 'approve', outcome: 'merged by override' },
    memberTally: { reject: 2 },
  };
  assert.match(voteSummary(overridden), /2 reject/);
  assert.match(voteSummary(overridden), /overridden by you/i);
  assert.match(voteSummary(overridden), /approve/);
});

test('voteSummary says plainly when nobody voted', async () => {
  const { voteSummary } = await import('../ui/app.js');
  assert.match(voteSummary({ poll: { humanChoice: null }, memberTally: {} }), /no votes/i);
});

// the plan 1 deferral: reply_to was stored but never rendered
test('threadLabel quotes the message being answered, and is empty when there is none', async () => {
  const { threadLabel } = await import('../ui/app.js');
  const byId = { 4: { author: 'dillan', text: 'should the diff be capped at 64KB or less?' } };
  assert.match(threadLabel({ replyTo: 4 }, byId), /dillan/);
  assert.ok(threadLabel({ replyTo: 4 }, byId).length <= 80, 'quoted, not reproduced');
  assert.equal(threadLabel({ replyTo: null }, byId), '');
  assert.equal(threadLabel({ replyTo: 999 }, byId), '');
  assert.equal(threadLabel({}, byId), '');
});

// I1: the strip offered Review for `draft`, which no artifact is ever in.
test('Review is offered exactly for the states a review can start from', async () => {
  const { isReviewable } = await import('../ui/app.js');
  assert.equal(isReviewable('proposed'), true);
  assert.equal(isReviewable('escalated'), true, 'the human fixed the cause; look again');
  assert.equal(isReviewable('draft'), false, 'no artifact is ever left in draft');
  for (const state of ['under_review', 'voted', 'approved', 'merged', 'rejected', 'rework']) {
    assert.equal(isReviewable(state), false, state);
  }
});

// I9: Escape on the reason prompt used to merge a branch into the repository.
test('cancelling the override reason cancels the override', async () => {
  const { overrideFrom } = await import('../ui/app.js');
  assert.deepEqual(overrideFrom(null), { proceed: false, reason: '' });
  assert.deepEqual(overrideFrom(''), { proceed: true, reason: '' });
  assert.deepEqual(overrideFrom('  ships today '), { proceed: true, reason: 'ships today' });
});

test('the notice strip is outside every view, so an error is never hidden', async () => {
  const html = await readFile(new URL('../ui/index.html', import.meta.url), 'utf8');
  const notices = html.indexOf('id="notices"');
  assert.ok(notices > 0, 'the notice strip exists');
  // A notice written into a hidden section is a failure the human never sees:
  // this is how "Create does nothing" happened.
  const sectionBefore = html.lastIndexOf('<section', notices);
  const sectionClosedBefore = html.lastIndexOf('</section>', notices);
  assert.ok(sectionClosedBefore > sectionBefore || sectionBefore === -1,
    'the notice strip must not sit inside a data-view section');
});

test('modelsFor suggests models that match the chosen engine', async () => {
  const { modelsFor } = await import('../ui/app.js');
  const engines = {
    claude: { models: ['opus', 'sonnet', 'haiku'], default: 'sonnet' },
    codex: { models: ['gpt-6.1-sol'], default: 'gpt-6.1-sol' },
  };
  assert.deepEqual(modelsFor(engines, 'claude'), ['opus', 'sonnet', 'haiku']);
  assert.deepEqual(modelsFor(engines, 'codex'), ['gpt-6.1-sol']);
  assert.deepEqual(modelsFor(engines, 'nonsense'), []);
  assert.deepEqual(modelsFor({}, 'claude'), []);
});

test('only a hand-typed model is announced as being checked', async () => {
  const { needsProbe } = await import('../ui/app.js');
  const engines = {
    claude: { models: ['opus', 'sonnet'], default: 'sonnet' },
    codex: { models: ['gpt-6.1-sol'], default: 'gpt-6.1-sol' },
  };
  assert.equal(needsProbe(engines, 'claude', 'sonnet'), false);
  assert.equal(needsProbe(engines, 'claude', ' Sonnet '), false);
  assert.equal(needsProbe(engines, 'claude', 'Sonnet 5.5'), true);
  assert.equal(needsProbe(engines, 'codex', 'sonnet'), true, 'the other engine list never counts');
  assert.equal(needsProbe(engines, 'claude', '  '), false, 'nothing typed is nothing to check');
  assert.equal(needsProbe({}, 'claude', 'sonnet'), true, 'with no suggestions, check everything');
});
