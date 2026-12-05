// Regressions for the three download-integrity failures: the same audio in two
// adjacent slots, one generation saved under two different numbers, and a part
// reported finished while a clip was missing.
//
// Run: node --test tests/*.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createWorker, makeBatch, within } from './harness.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CONTENT = fs.readFileSync(path.resolve(HERE, '..', 'content.js'), 'utf8');
const START = CONTENT.indexOf('function compareDocumentNewestFirst(');
// The slice used to run to waitForNewDownloadButton. v4.20.0 put the backend
// audio capture between the two, and that block touches window/document at load,
// so the boundary is the capture banner: everything before it is pure ordering.
const END_MARK = '// BACKEND AUDIO CAPTURE (v4.20.0)';
if (START < 0 || CONTENT.indexOf(END_MARK, START) < 0) throw new Error('download button ordering helpers not found');
const HELPERS = CONTENT.slice(START, CONTENT.indexOf(END_MARK, START));
const { orderDownloadTargets } = new Function(`${HELPERS}\nreturn { orderDownloadTargets };`)();

const PREFIX = '10. Part 4';
const until = async (fn, ms = 1500) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, 10));
  }
  return false;
};

function running() {
  const w = createWorker();
  w.setState({ automationActive: true, downloadPrefix: PREFIX, trimSilenceActive: true });
  return w;
}

test('clean-only takes the newest player card, not the left-over previous one', () => {
  const oldCard = { name: 'old' };
  const newCard = { name: 'new' };
  const oldBtn = {
    order: 1,
    closest: () => oldCard,
    compareDocumentPosition(other) { return this.order < other.order ? 4 : this.order > other.order ? 2 : 0; }
  };
  const newBtn = {
    order: 2,
    closest: () => newCard,
    compareDocumentPosition(other) { return this.order < other.order ? 4 : this.order > other.order ? 2 : 0; }
  };

  const ordered = orderDownloadTargets([oldBtn, newBtn], [oldCard]);
  assert.equal(ordered[0], newBtn, 'the freshly generated card is clicked first');
  assert.equal(ordered.length, 2, 'all-variant mode still sees every target');
});

test('a repeat event with a new download id reuses the first number', async () => {
  const w = running();
  await w.setChunk(4);
  await w.register(4, 1, null, null, 'ticket-4');
  const first = await w.download({ id: 9001, filename: 'uuid.wav', url: 'https://fish.audio/take-a.wav' });
  assert.equal(first, 'fishflow/10. Part 4-004.wav');

  // The loop has moved on, but the redirect belongs to chunk 4, not chunk 5.
  await w.setChunk(5);
  const repeat = await w.download({ id: 9002, filename: 'renamed.wav', url: 'https://fish.audio/take-a.wav' });
  assert.equal(repeat, first, 'same audio, same filename');

  await w.register(5, 1);
  const next = await w.download({ id: 9003, filename: 'uuid2.wav', url: 'https://fish.audio/take-b.wav' });
  assert.equal(next, 'fishflow/10. Part 4-005.wav', 'chunk 5 still owns its own slot');
});

test('a panel-named trimmed WAV keeps its name and does not consume a FIFO slot', async t => {
  const batch = makeBatch({
    id: 'b4', status: 'running', runId: 'r4', prefix: PREFIX,
    settings: { namingMode: 'custom', separator: 'dash', startNumber: 1 },
    chunks: [{ index: 3, status: 'downloading' }, { index: 4, status: 'pending' }]
  });
  const w = createWorker({ batches: [batch] });
  t.after(() => w.dispose());
  w.setState({ automationActive: true, downloadPrefix: PREFIX, trimSilenceActive: true });

  const blobUrl = 'blob:chrome-extension://test-ext-id/trimmed-4';
  await w.send({
    action: 'registerNamedDownload', url: blobUrl,
    filename: 'fishflow/10. Part 4-004.wav',
    ticket: 'ticket-4', batchId: 'b4', runId: 'r4', chunkNum: 4, variant: 'a'
  });
  const named = await w.download({ id: 9101, filename: undefined, url: blobUrl });
  assert.equal(named, 'fishflow/10. Part 4-004.wav');

  await w.setChunk(5);
  await w.register(5, 1);
  const next = await w.download({ id: 9102, filename: 'uuid.wav', url: 'https://fish.audio/next.wav' });
  assert.equal(next, 'fishflow/10. Part 4-005.wav');

  w.completeDownload(9101, named);
  assert.ok(await until(() => w.store.faaBatches[0].chunks[0].status === 'done'));
});

test('an interrupted download is not marked done', async t => {
  const batch = makeBatch({
    id: 'b5', status: 'running', runId: 'r5', prefix: PREFIX,
    settings: { namingMode: 'custom', separator: 'dash', startNumber: 1 },
    chunks: [{ index: 0, status: 'downloading', text: 'line one' }]
  });
  const w = createWorker({ batches: [batch] });
  t.after(() => w.dispose());
  w.setState({ automationActive: true, downloadPrefix: PREFIX, trimSilenceActive: true });
  await w.register(1, 1, 'b5', 'r5', 'ticket-1');
  const name = await w.download({ id: 9201, filename: 'uuid.wav', url: 'https://fish.audio/a.wav' });
  assert.equal(name, 'fishflow/10. Part 4-001.wav');
  w.interruptDownload(9201);

  assert.ok(await until(() => w.store.faaBatches[0].chunks[0].status === 'failed'),
    'a cancelled file must be re-runnable, not reported as downloaded');
  assert.match(String(w.store.faaBatches[0].chunks[0].error), /interrupted/i);
});

test('a file that lands after the finish audit restores the batch to Complete', async t => {
  const batch = makeBatch({
    id: 'b7', status: 'running', runId: 'r7', prefix: PREFIX,
    settings: { namingMode: 'custom', separator: 'dash', startNumber: 1 },
    chunks: [{ index: 0, status: 'done', text: 'line one' }]
  });
  const w = createWorker({ batches: [batch] });
  t.after(() => w.dispose());
  await w.register(1, 1, 'b7', 'r7', 'ticket-7');
  await within(w.send({ action: 'queueBatchFinished', batchId: 'b7', runId: 'r7', reason: 'complete' }));
  assert.equal(w.store.faaBatches[0].chunks[0].status, 'failed', 'audit caught the hole');

  // The download was slow rather than lost: its completion must repair both the
  // chunk and the batch badge, not just the row.
  w.setState({ automationActive: true, downloadPrefix: PREFIX, trimSilenceActive: true });
  await w.register(1, 1, 'b7', 'r7', 'ticket-7');
  const name = await w.download({ id: 9301, filename: 'uuid.wav', url: 'https://fish.audio/late.wav' });
  w.completeDownload(9301, name);
  assert.ok(await until(() => w.store.faaBatches[0].chunks[0].status === 'done'));
  assert.equal(w.store.faaBatches[0].status, 'done');
});

test('the last file completing does not end the batch before the page reports finish', async t => {
  const batch = makeBatch({
    id: 'b8', status: 'running', runId: 'r8', prefix: PREFIX,
    settings: { namingMode: 'custom', separator: 'dash', startNumber: 1 },
    chunks: [{ index: 0, status: 'downloading', text: 'line one' }]
  });
  const w = createWorker({
    batches: [batch],
    storage: { faaActiveBatchId: 'b8', automationActive: true }
  });
  t.after(() => w.dispose());
  w.setState({ automationActive: true, downloadPrefix: PREFIX, trimSilenceActive: true });
  await w.register(1, 1, 'b8', 'r8', 'ticket-8');
  const name = await w.download({ id: 9401, filename: 'uuid.wav', url: 'https://fish.audio/last.wav' });
  w.completeDownload(9401, name);
  assert.ok(await until(() => w.store.faaBatches[0].chunks[0].status === 'done'));
  assert.equal(w.store.faaBatches[0].status, 'running', 'the worker must not settle a run the page still owns');

  const res = await within(w.send({ action: 'queueBatchFinished', batchId: 'b8', runId: 'r8', reason: 'complete' }));
  assert.equal(res.ok, true, 'the finish message is accepted');
  assert.equal(w.store.faaActiveBatchId, null, 'the run lock is released');
  assert.equal(w.store.automationActive, false);
});

test('the finish audit accepts a chunk whose only file is variant b', async t => {
  const batch = makeBatch({
    id: 'b9', status: 'running', runId: 'r9', prefix: PREFIX,
    settings: { namingMode: 'custom', separator: 'dash', startNumber: 1 },
    chunks: [{ index: 0, status: 'done', text: 'line one' }]
  });
  const w = createWorker({ batches: [batch] });
  t.after(() => w.dispose());
  w.setDiskFiles([{ id: 1, filename: 'C:\\Downloads\\fishflow\\10. Part 4-001b.wav', exists: true, state: 'complete' }]);
  await w.register(1, 1, 'b9', 'r9', 'ticket-9');
  await within(w.send({ action: 'queueBatchFinished', batchId: 'b9', runId: 'r9', reason: 'complete' }));
  assert.equal(w.store.faaBatches[0].chunks[0].status, 'done', 'a variant is still a file on disk');
  assert.equal(w.store.faaBatches[0].status, 'done');
});

test('a batch cannot finish Complete with a done chunk whose file is missing', async t => {
  const batch = makeBatch({
    id: 'b6', status: 'running', runId: 'r6', prefix: PREFIX,
    settings: { namingMode: 'custom', separator: 'dash', startNumber: 1 },
    chunks: [{ index: 0, status: 'done', text: 'line one' }]
  });
  const w = createWorker({ batches: [batch] });
  t.after(() => w.dispose());
  await w.register(1, 1, 'b6', 'r6', 'ticket-1');

  await within(w.send({ action: 'queueBatchFinished', batchId: 'b6', runId: 'r6', reason: 'complete' }));
  const saved = w.store.faaBatches.find((b) => b.id === 'b6');
  assert.equal(saved.chunks[0].status, 'failed');
  assert.match(String(saved.chunks[0].error), /missing on disk/i);
  assert.notEqual(saved.status, 'done');
});
