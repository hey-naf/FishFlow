// Regression test for the Retry failed button on a running batch (v4.19.2).
// The real renderBatchCard() is lifted out of popup.js and run with the handful
// of globals it touches stubbed, so the shipped markup is what gets asserted.
//
//   node --test tests/retry-running.test.mjs

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = fs.readFileSync(path.resolve(HERE, '..', 'popup.js'), 'utf8');
const START = SRC.indexOf('function renderBatchCard(card, b) {');
const END = SRC.indexOf('function renderBatchChunkRow(b, c) {');
if (START < 0 || END < 0 || END < START) throw new Error('renderBatchCard not found in popup.js');
const RENDER_SRC = SRC.slice(START, END);

function render(status) {
  const card = { className: '', innerHTML: '', querySelectorAll: () => [], querySelector: () => null };
  const ctx = {
    batchStatusClass: (s) => `st-${s}`,
    pausedBatchIds: new Set(),
    batchActionBtn: () => '',
    ICON_START: '', ICON_PAUSE: '', ICON_RESTORE: '', ICON_STOP: '', ICON_TRASH: '',
    ICON_RETRY: '', ICON_SWEEP: '', ICON_SELECT: '', ICON_COPY: '', ICON_DUPLICATE: '',
    ICON_REMOVE: '',
    escapeHtml: (v) => String(v),
    formatBatchTime: () => '',
    Narrators: null,
    shortModelLabel: () => '',
    batchEtaLabel: () => '',
    selectModeBatches: new Set(),
    selectedIndicesFor: () => [],
    prefixFilenameForm: (v) => v,
    editingChunks: new Set(),
    renderBatchChunkRow: () => '',
    document: { createElement: () => ({ dataset: {} }) }
  };
  vm.createContext(ctx);
  vm.runInContext(RENDER_SRC, ctx);
  ctx.renderBatchCard(card, {
    id: 'b1', name: 'Batch 7', prefix: '', collapsed: false, status,
    chunks: [{ index: 0, text: 'one', chars: 3, status: 'failed', error: 'boom' }],
    stats: { total: 1, done: 0, pending: 0, generating: 0, failed: 1, stopped: 0 },
    settings: { narratorName: 'Test' }
  });
  const button = card.innerHTML.match(/<button[^>]*data-act="retry"[^>]*>/);
  assert.ok(button, 'the footer must still draw a Retry failed button');
  return button[0];
}

test('retry button is disabled with an explanation while the batch is running', () => {
  const button = render('running');
  assert.match(button, / disabled/);
  assert.match(button, /Retry is unavailable while this batch is running/);
  assert.match(button, /retried automatically once it finishes/);
});

test('retry button stays live with the normal tooltip after the batch settles', () => {
  const button = render('partial');
  assert.doesNotMatch(button, / disabled/);
  assert.match(button, /Retry the 1 unfinished chunk/);
  assert.match(button, /They keep their original numbers/);
});
