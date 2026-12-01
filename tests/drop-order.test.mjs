// The order a multi-file drop reaches the review sheet.
//
// The real helpers are lifted out of popup.js (the same trick as
// profile.test.mjs), so a change in the panel's sorting cannot pass by keeping
// a copy of the expected order here.
//
// Run: node --test "tests/**/*.test.mjs"
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = fs.readFileSync(path.resolve(HERE, '..', 'popup.js'), 'utf8');

const START = SRC.indexOf('function compareDroppedFileNames(');
const END_MARK = 'return staged;';
const END = SRC.indexOf(END_MARK, START);
if (START < 0 || END < 0) throw new Error('drop staging helpers not found in popup.js');
// Cut through stageDroppedFiles' closing brace whatever the line endings (CRLF).
const BLOCK = SRC.slice(START, SRC.indexOf('}', END + END_MARK.length) + 1);

function loadStage() {
  const parseTextIntoChunks = (text) => String(text).split('\n').map(s => s.trim()).filter(Boolean);
  const prefixForDroppedFile = (name) => name.replace(/\.md$/i, '');
  const factory = new Function('parseTextIntoChunks', 'prefixForDroppedFile', `${BLOCK}
    return { compareDroppedFileNames, stageDroppedFiles };`);
  return factory(parseTextIntoChunks, prefixForDroppedFile);
}

function files(...names) {
  return names.map((name) => ({ name, text: name }));
}

test('numbered parts are staged in numeric order, not OS order', () => {
  const { stageDroppedFiles } = loadStage();
  const staged = stageDroppedFiles(files(
    '10. Part 7.md', '10. Part 6.md', '10. Part 5.md', '10. Part 4.md',
    '10. Part 3.md', '10. Part 2.md', '10. Part 1.md'
  ));
  assert.deepEqual(staged.map(s => s.name), [
    '10. Part 1.md', '10. Part 2.md', '10. Part 3.md', '10. Part 4.md',
    '10. Part 5.md', '10. Part 6.md', '10. Part 7.md'
  ]);
  assert.deepEqual(staged.map(s => s.prefix), staged.map(s => s.name.replace(/\.md$/, '')));
});

test('double-digit parts follow single digits, not "10" before "2"', () => {
  const { stageDroppedFiles } = loadStage();
  const staged = stageDroppedFiles(files('X. Part 10.md', 'X. Part 2.md', 'X. Part 1.md'));
  assert.deepEqual(staged.map(s => s.name), ['X. Part 1.md', 'X. Part 2.md', 'X. Part 10.md']);
});

test('chapter numbers compare numerically and plain names still sort', () => {
  const { stageDroppedFiles } = loadStage();
  assert.deepEqual(
    stageDroppedFiles(files('9. Part 1.md', '10. Part 1.md', '2. Part 1.md')).map(s => s.name),
    ['2. Part 1.md', '9. Part 1.md', '10. Part 1.md']
  );
  assert.deepEqual(
    stageDroppedFiles(files('zeta.md', 'Alpha.md', 'beta.md')).map(s => s.name),
    ['Alpha.md', 'beta.md', 'zeta.md']
  );
});

test('numeric ties break by exact name and the input array is left alone', () => {
  const { compareDroppedFileNames, stageDroppedFiles } = loadStage();
  assert.ok(compareDroppedFileNames({ name: '01.md' }, { name: '1.md' }) < 0);
  const given = files('10. Part 2.md', '10. Part 1.md');
  const before = given.slice();
  stageDroppedFiles(given);
  assert.deepEqual(given, before, 'staging sorts a copy; the caller keeps the OS order');
});

test('files with no chunks are still skipped after sorting', () => {
  const { stageDroppedFiles } = loadStage();
  const staged = stageDroppedFiles([
    { name: '10. Part 2.md', text: 'line' },
    { name: '10. Part 1.md', text: '' }
  ]);
  assert.deepEqual(staged.map(s => s.name), ['10. Part 2.md']);
});
