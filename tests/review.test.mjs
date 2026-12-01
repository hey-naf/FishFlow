// v4.12.4 — "already on disk" review and "done on rename".
//
// Both exist for the same money problem: a chunk whose WAV is on disk must never be
// generated (and paid for) a second time. The first test covers the question the
// panel asks; the last two cover the bookkeeping that makes the question unnecessary
// in the common case.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorker, makeBatch, within } from './harness.mjs';

const send = (w, action, extra = {}) => within(w.send({ action, ...extra }));

function batchWith(prefix, chunkStatuses, over = {}) {
  return makeBatch({
    id: 'b1',
    name: 'Batch 1',
    status: 'running',
    prefix,
    chunks: chunkStatuses.map((status, index) => ({ index, status, text: 'line ' + index, chars: 8 })),
    ...over
  });
}

function setup(t, batches) {
  const w = createWorker({ batches, storage: { faaPanelSeenAt: Date.now() }, tabs: [{ id: 7 }] });
  // The naming globals come from storage, exactly as they do in the real worker.
  // automationActive is what lets the download listener treat a file as its own.
  w.setState({
    automationActive: true, downloadPrefix: '5. Part 4', fileNamingMode: 'custom',
    namingSeparator: 'dash', downloadStartNumber: 1, trimSilenceActive: true
  });
  t.after(() => w.dispose());
  return w;
}

async function until(fn, ms = 1500) {
  const started = Date.now();
  while (Date.now() - started < ms) {
    if (fn()) return true;
    await new Promise((r) => setTimeout(r, 10));
  }
  return false;
}

const fileOnDisk = (name) => [{
  id: 900,
  filename: `C:\\Users\\Naf\\Downloads\\fishflow\\${name}`,
  exists: true,
  state: 'complete',
  fileSize: 377856,
  endTime: '2026-11-17T01:20:41.000Z'
}];

test('a chunk whose file is already on disk parks the run with a question', async t => {
  const w = setup(t, [batchWith('5. Part 4', ['done', 'done', 'done', 'done', 'pending'])]);
  w.setDiskFiles(fileOnDisk('5. Part 4-005.wav'));

  const res = await send(w, 'checkExistingFile', { batchId: 'b1', runId: null, chunkNum: 5, chunkText: 'line 4' });

  assert.ok(res.file, 'the file on disk is reported');
  assert.equal(res.file.basename, '5. Part 4-005.wav');
  assert.equal(res.file.size, 377856);

  const batch = w.store.faaBatches[0];
  assert.ok(batch.review, 'the question is parked on the batch');
  assert.equal(batch.review.chunkNum, 5);
  assert.equal(batch.review.index, 4);
  assert.equal(batch.status, 'running', 'the batch itself is untouched');
});

test('nothing on disk means no question and no delay', async t => {
  const w = setup(t, [batchWith('5. Part 4', ['pending', 'pending'])]);
  w.setDiskFiles([]);

  const res = await send(w, 'checkExistingFile', { batchId: 'b1', runId: null, chunkNum: 1, chunkText: 'line 0' });
  assert.equal(res.file, null);
  assert.equal(w.store.faaBatches[0].review, undefined);
});

test('the lookup uses the same name the downloader writes', async t => {
  // Start Number 13 means chunk 1 lands as 013 — the check must look for that, not
  // for 001, or it would ask about the wrong file and skip nothing.
  const w = setup(t, [makeBatch({
    id: 'b1', name: 'Batch 1', status: 'running', prefix: '5. Part 4',
    settings: { namingMode: 'custom', separator: 'dash', startNumber: 13 },
    chunks: [{ index: 0, status: 'pending', text: 'line 0', chars: 8 }]
  })]);
  w.setDiskFiles(fileOnDisk('5. Part 4-013.wav'));

  const res = await send(w, 'checkExistingFile', { batchId: 'b1', runId: null, chunkNum: 1, chunkText: 'line 0' });
  assert.ok(res.file);
  assert.equal(res.file.basename, '5. Part 4-013.wav');
});

test('a file that was moved or deleted is not offered', async t => {
  const w = setup(t, [batchWith('5. Part 4', ['pending'])]);
  const gone = fileOnDisk('5. Part 4-001.wav');
  gone[0].exists = false;
  w.setDiskFiles(gone);

  const res = await send(w, 'checkExistingFile', { batchId: 'b1', runId: null, chunkNum: 1, chunkText: 'line 0' });
  assert.equal(res.file, null, 'exists:false means the file is not there any more');
});

test('keeping the file clears the question and tells the page to skip', async t => {
  const w = setup(t, [batchWith('5. Part 4', ['done', 'pending'])]);
  w.setDiskFiles(fileOnDisk('5. Part 4-002.wav'));
  await send(w, 'checkExistingFile', { batchId: 'b1', runId: null, chunkNum: 2, chunkText: 'line 1' });
  assert.ok(w.store.faaBatches[0].review);

  await send(w, 'resolveReview', { batchId: 'b1', choice: 'skip' });

  assert.equal(w.store.faaBatches[0].review, undefined, 'the question is cleared');
  const told = w.state.tabCalls.filter((c) => c.message.action === 'reviewDecision');
  assert.equal(told.length, 1);
  assert.equal(told[0].message.choice, 'skip');
});

test('generate again clears the question and tells the page to carry on', async t => {
  const w = setup(t, [batchWith('5. Part 4', ['pending'])]);
  w.setDiskFiles(fileOnDisk('5. Part 4-001.wav'));
  await send(w, 'checkExistingFile', { batchId: 'b1', runId: null, chunkNum: 1, chunkText: 'line 0' });

  await send(w, 'resolveReview', { batchId: 'b1', choice: 'generate' });
  const told = w.state.tabCalls.filter((c) => c.message.action === 'reviewDecision');
  assert.equal(told.length, 1);
  assert.equal(told[0].message.choice, 'generate');
});

test('a batch with no prefix is not checked against the previous batch’s files', async t => {
  // The worker's naming globals still hold the previous batch's prefix after a run.
  // On 17 Nov that made a prefix-less batch ask about "5. Part 5-001.wav", a file
  // from a batch two runs earlier. The check must use the BATCH's own settings.
  const w = setup(t, [makeBatch({
    id: 'b1', name: 'Batch 3', status: 'running', prefix: '',
    settings: { namingMode: 'custom', separator: 'dash', startNumber: 1 },
    chunks: [{ index: 0, status: 'pending', text: 'this is the settings test', chars: 26 }]
  })]);
  w.setDiskFiles([...fileOnDisk('5. Part 4-001.wav'), ...fileOnDisk('001.wav')]);

  const res = await send(w, 'checkExistingFile', { batchId: 'b1', runId: null, chunkNum: 1, chunkText: 'this is the settings test' });
  assert.ok(res.file);
  assert.equal(res.file.basename, '001.wav', 'its own file, not the old batch’s');
});

test('a download marks its chunk done only once Chrome says the file is complete', async t => {
  const w = setup(t, [batchWith('5. Part 4', ['done', 'downloading'])]);
  await w.register(2, 1, 'b1');

  const suggested = await w.download({ id: 501, filename: 'a4f1e0c2-0000-4000-8000-000000000000.wav' });
  assert.equal(suggested, 'fishflow/5. Part 4-002.wav');
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(w.store.faaBatches[0].chunks[1].status, 'downloading', 'a name is not proof of a file');

  w.completeDownload(501, suggested);
  assert.ok(await until(() => w.store.faaBatches[0].chunks[1].status === 'done'),
    'the completed file is proof, without the page saying so');
});

test('a download that lands after Stop is still recorded, not lost', async t => {
  // This is the exact shape of the chunk-4 incident: the file arrives, the batch is
  // already stopped, and the old code had no record of it.
  const w = setup(t, [batchWith('5. Part 4', ['done', 'stopped', 'stopped'], { status: 'stopped' })]);
  await w.register(2, 1, 'b1');

  const suggested = await w.download({ id: 502, filename: 'b7c2d1e3-0000-4000-8000-000000000000.wav' });
  w.completeDownload(502, suggested);

  assert.ok(await until(() => w.store.faaBatches[0].chunks[1].status === 'done'),
    'the late file is kept as generated');
  assert.equal(w.store.faaBatches[0].status, 'stopped', 'the batch itself stays stopped');
});

test('a download for a chunk that is already done changes nothing', async t => {
  const w = setup(t, [batchWith('5. Part 4', ['done'])]);
  await w.register(1, 1, 'b1');
  await w.download({ id: 503, filename: 'c9d3e2f4-0000-4000-8000-000000000000.wav' });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(w.store.faaBatches[0].chunks[0].status, 'done');
});
