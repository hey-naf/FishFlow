// Queue display sorting (v4.16.0).
//
// popup.js is not a module, so the ordering helpers are lifted out of the real
// source and evaluated exactly as written. The comparator is the only thing that
// can be wrong here; the button wiring is checked against the source text.
//
// Run: node --test tests/*.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const POPUP_SRC = fs.readFileSync(path.resolve(HERE, '..', 'popup.js'), 'utf8');

// Pulls one top-level `function name(...) { ... }` out by matching braces.
function extractFunction(src, name) {
  const start = src.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`popup.js no longer defines ${name}()`);
  let depth = 0;
  for (let i = src.indexOf('{', start); i < src.length; i += 1) {
    if (src[i] === '{') depth += 1;
    else if (src[i] === '}') {
      depth -= 1;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error(`unbalanced braces in ${name}()`);
}

function sandbox() {
  const helpers = ['queueSortLabel', 'compareQueueBatchNames', 'sortQueueBatches']
    .map((name) => extractFunction(POPUP_SRC, name))
    .join('\n');
  const context = { console };
  vm.createContext(context);
  vm.runInContext(helpers, context);
  return context;
}

let clock = 0;
const batch = (prefix, name, createdAt) => ({
  id: (prefix || name) + ':' + (createdAt || 0),
  prefix,
  name,
  createdAt: createdAt === undefined ? (clock += 1000) : createdAt
});

const labels = (rows) => Array.from(rows).map((b) => b.prefix || b.name);

test('newest first stays the default and oldest reverses it', () => {
  const ctx = sandbox();
  const rows = [batch('3. Part 1', 'Batch 1', 100), batch('3. Part 2', 'Batch 2', 300), batch('3. Part 3', 'Batch 3', 200)];
  assert.deepEqual(labels(ctx.sortQueueBatches(rows, 'newest')), ['3. Part 2', '3. Part 3', '3. Part 1']);
  assert.deepEqual(labels(ctx.sortQueueBatches(rows, 'oldest')), ['3. Part 1', '3. Part 3', '3. Part 2']);
});

test('name sorts by the prefix the card shows, digits by value', () => {
  const ctx = sandbox();
  const rows = [
    batch('10. Part 1', 'Batch 1'),
    batch('5. Part 10', 'Batch 2'),
    batch('5. Part 2', 'Batch 3'),
    batch('5. Part 1', 'Batch 4')
  ];
  // 5. Part 1 → 5. Part 2 → 5. Part 10 → 10. Part 1. A plain string compare
  // would put "10. Part 1" first and "5. Part 10" before "5. Part 2".
  assert.deepEqual(labels(ctx.sortQueueBatches(rows, 'name')),
    ['5. Part 1', '5. Part 2', '5. Part 10', '10. Part 1']);
});

test('name falls back to the batch name when there is no prefix, case-insensitively', () => {
  const ctx = sandbox();
  const rows = [batch('', 'Batch 10'), batch('', 'Batch 2'), batch('', 'alpha'), batch('', 'Batch 1')];
  assert.deepEqual(labels(ctx.sortQueueBatches(rows, 'name')),
    ['alpha', 'Batch 1', 'Batch 2', 'Batch 10']);
});

test('a prefixed batch sorts by its prefix, not its Batch N name', () => {
  const ctx = sandbox();
  const rows = [batch('4. Part 1', 'Batch 9'), batch('', 'Batch 1'), batch('2. Part 3', 'Batch 5')];
  assert.deepEqual(labels(ctx.sortQueueBatches(rows, 'name')), ['2. Part 3', '4. Part 1', 'Batch 1']);
});

test('equal names keep the older batch on top and the input order untouched', () => {
  const ctx = sandbox();
  const rows = [batch('5. Part 1', 'Batch 1', 900), batch('5. Part 1', 'Batch 2', 400)];
  const before = labels(rows);
  assert.deepEqual(labels(ctx.sortQueueBatches(rows, 'name')), ['5. Part 1', '5. Part 1']);
  assert.equal(ctx.sortQueueBatches(rows, 'name')[0].name, 'Batch 2', 'the older duplicate leads');
  assert.deepEqual(labels(rows), before, 'the execution-order array is not reordered');
});

test('a batch with no createdAt is treated as oldest, not as a crash', () => {
  const ctx = sandbox();
  const rows = [{ prefix: '5. Part 1', name: 'Batch 1' }, batch('5. Part 1', 'Batch 2', 100)];
  const sorted = ctx.sortQueueBatches(rows, 'name');
  assert.equal(sorted.length, 2);
  assert.equal(sorted[0].name, 'Batch 1');
});

test('the panel offers all three modes and restores any of them', () => {
  assert.match(POPUP_SRC, /const QUEUE_SORT_ORDERS = \['newest', 'oldest', 'name'\]/);
  assert.match(POPUP_SRC, /QUEUE_SORT_ORDERS\.includes\(res\.queueSortOrder\)/,
    'a stored name sort must survive a reload');
  assert.match(POPUP_SRC, /const ordered = sortQueueBatches\(batches, queueSortOrder\)/,
    'renderQueueTab must use the shared comparator');
});
