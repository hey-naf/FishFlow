// collectSubmitWarnings() must always hand back an array. The 4.14.5 cleanup
// removed its final `return`, so submitCurrentBatch() threw on warnings.length
// and the queue never started.
//
// Run: node --test tests/*.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = fs.readFileSync(path.resolve(HERE, '..', 'popup.js'), 'utf8');
const START = SRC.indexOf('async function collectSubmitWarnings()');
const END = SRC.indexOf('function showSubmitWarningDialog', START);
if (START < 0 || END < 0) throw new Error('collectSubmitWarnings not found in popup.js');
const BLOCK = SRC.slice(START, END);

function load(chunks, { mode = 'custom', rename = false, prefix = '10. Part 1' } = {}) {
  const factory = new Function(
    'scriptChunks', 'fileNamingModeSelect', 'renameToggle', 'currentPrefixLabel',
    `${BLOCK}\nreturn collectSubmitWarnings;`
  );
  return factory(chunks, { value: mode }, { checked: rename }, () => prefix);
}

test('a clean submission returns an empty array, not undefined', async () => {
  const warnings = await load(['short line'])( );
  assert.deepEqual(warnings, []);
});

test('over-length chunks are reported', async () => {
  const warnings = await load(['x'.repeat(501)])();
  assert.equal(warnings.length, 1);
  assert.match(warnings[0][0], /over 500 characters/);
});

test('a blank prefix is reported only when renaming uses a custom prefix', async () => {
  const withBlank = await load(['line'], { rename: true, prefix: '' })();
  assert.equal(withBlank.length, 1);
  assert.match(withBlank[0][0], /Prefix is blank/);

  const noRename = await load(['line'], { rename: false, prefix: '' })();
  assert.deepEqual(noRename, []);
});

test('the submit payload has no leftover reference to the removed credit review', () => {
  const start = SRC.indexOf('async function submitCurrentBatch(');
  assert.ok(start >= 0);
  const end = SRC.indexOf('async function', start + 10);
  const body = SRC.slice(start, end > start ? end : start + 8000);
  assert.ok(!/\breview\./.test(body), 'review was removed with the credit forecast');
  assert.ok(!/creditAcknowledged\s*:\s*!!\(/.test(body));
});
