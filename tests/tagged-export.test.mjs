// Tagged-text export (v4.17.0).
//
// Auto Tag All gets the tagged script back from /enhance/text. content.js hands
// it to the worker chunk by chunk; when the batch settles the worker joins the
// chunks into one .txt beside the audio and clears what it kept. These tests
// drive the worker directly, the way content.js does.
//
// Run: node --test "tests/**/*.test.mjs"
import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorker, makeBatch, within } from './harness.mjs';

function taggedBody(download) {
  const raw = String(download.url || '');
  const marker = 'data:text/plain;charset=utf-8,';
  assert.ok(raw.startsWith(marker), 'the export is a text data URL');
  return decodeURIComponent(raw.slice(marker.length));
}

test('a finished batch writes its tagged text to one file beside the audio', async (t) => {
  const batch = makeBatch({
    id: 'b1', status: 'running', runId: 'r1', prefix: '3. Part 1',
    chunks: [{ index: 0, status: 'done' }, { index: 1, status: 'done' }]
  });
  const w = createWorker({ batches: [batch], storage: { saveTaggedText: true } });
  t.after(() => w.dispose());

  await w.send({
    action: 'chunkTagged', batchId: 'b1', runId: 'r1', chunkNum: 1,
    text: "[soft] So it's [emphasis] you and June."
  });
  await w.send({
    action: 'chunkTagged', batchId: 'b1', runId: 'r1', chunkNum: 2,
    text: '[pause] Just close.'
  });
  assert.ok(w.sessionStore.ffTagged_b1_1, 'the tagged text is kept while the batch runs');

  await within(w.send({ action: 'queueBatchFinished', batchId: 'b1', runId: 'r1', reason: 'complete' }));

  const files = w.state.downloads.filter((d) => /tagged\.txt$/.test(String(d.filename || '')));
  assert.equal(files.length, 1, 'exactly one text file');
  assert.equal(files[0].filename, 'fishflow/3. Part 1 - tagged.txt');

  const body = taggedBody(files[0]);
  assert.match(body, /Batch 1 — tagged text/);
  assert.match(body, /Prefix: 3\. Part 1/);
  assert.match(body, /--- Chunk 001 ---\n\[soft\] So it's \[emphasis\] you and June\./);
  assert.match(body, /--- Chunk 002 ---\n\[pause\] Just close\./);
  assert.ok(!w.sessionStore.ffTagged_b1_1, 'the kept text is cleared after the export');
});

test('a batch that never tagged anything writes no file', async (t) => {
  const batch = makeBatch({
    id: 'b2', status: 'running', runId: 'r2',
    chunks: [{ index: 0, status: 'done' }]
  });
  const w = createWorker({ batches: [batch], storage: { saveTaggedText: true } });
  t.after(() => w.dispose());

  await within(w.send({ action: 'queueBatchFinished', batchId: 'b2', runId: 'r2', reason: 'complete' }));
  assert.equal(w.state.downloads.length, 0);
});

test('a stopped batch still saves the chunks it tagged', async (t) => {
  const batch = makeBatch({
    id: 'b3', status: 'running', runId: 'r3', prefix: '4. Part 2',
    chunks: [{ index: 0, status: 'done' }, { index: 1, status: 'generating' }]
  });
  const w = createWorker({ batches: [batch], storage: { saveTaggedText: true } });
  t.after(() => w.dispose());

  await w.send({ action: 'chunkTagged', batchId: 'b3', runId: 'r3', chunkNum: 1, text: '[soft] one' });
  await within(w.send({ action: 'queueStopBatch', batchId: 'b3', reason: 'user' }));

  const files = w.state.downloads.filter((d) => /tagged\.txt$/.test(String(d.filename || '')));
  assert.equal(files.length, 1);
  assert.match(taggedBody(files[0]), /\[soft\] one/);
});

// v4.18.0: the export is opt-in. Nothing is collected and no file is written
// until the setting is switched on, and switching it on applies immediately.
test('the tagged-text file is off by default', async (t) => {
  const batch = makeBatch({
    id: 'b4', status: 'running', runId: 'r4',
    chunks: [{ index: 0, status: 'done' }]
  });
  const w = createWorker({ batches: [batch] });
  t.after(() => w.dispose());

  await w.send({ action: 'chunkTagged', batchId: 'b4', runId: 'r4', chunkNum: 1, text: '[soft] one' });
  assert.equal(w.sessionStore.ffTagged_b4_1, undefined, 'nothing is collected while the setting is off');

  await within(w.send({ action: 'queueBatchFinished', batchId: 'b4', runId: 'r4', reason: 'complete' }));
  assert.equal(w.state.downloads.length, 0, 'no file is written');

  // The panel writes the key; the worker picks it up without a reload.
  w.setState({ saveTaggedText: true });
  await w.send({ action: 'chunkTagged', batchId: 'b4', runId: 'r4', chunkNum: 1, text: '[soft] one' });
  assert.ok(w.sessionStore.ffTagged_b4_1, 'the setting applies without a reload');
});
