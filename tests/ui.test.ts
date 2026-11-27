import { test } from 'node:test';
import assert from 'node:assert';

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
