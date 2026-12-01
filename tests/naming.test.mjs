// Naming queue: one download must consume exactly one slot, and a chunk must
// never be named from another chunk's audio.
//
// Run: node --test tests/
import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorker, within } from './harness.mjs';

const PREFIX = 'Chapter 3 - 54 cuts';

function running() {
  const w = createWorker();
  w.setState({ automationActive: true, downloadPrefix: PREFIX, trimSilenceActive: true });
  return w;
}

test('a redirect re-fire reuses the name and does not take a second queue slot', async () => {
  const w = running();
  await w.setChunk(7);
  await w.register(7, 1);

  const first = await w.download({ id: 1001, filename: 'aaaa-1111-2222-3333-4444.wav' });
  const second = await w.download({ id: 1001, filename: 'SleepyCatHey-WHAT-2026-10-29-Day-twenty-eight.mp3' });

  assert.equal(first, 'fishflow/Chapter 3 - 54 cuts-007.wav');
  assert.equal(second, first, 'the same download must keep the same name');

  // If the redirect had eaten a second slot, chunk 8 would be named 007.
  await w.setChunk(8);
  await w.register(8, 1);
  const next = await w.download({ id: 1002, filename: 'bbbb-1111-2222-3333-4444.wav' });
  assert.equal(next, 'fishflow/Chapter 3 - 54 cuts-008.wav');
});

test('the first take has no suffix and the re-take appends b', async () => {
  const w = running();
  await w.setChunk(8);
  await w.register(8, 2);

  const a = await w.download({ id: 1003, filename: 'one.wav' });
  const b = await w.download({ id: 1004, filename: 'two.wav' });

  assert.equal(a, 'fishflow/Chapter 3 - 54 cuts-008.wav', 'the first take carries no letter');
  assert.equal(b, 'fishflow/Chapter 3 - 54 cuts-008b.wav', 'the second take appends b');
});

test('a third take appends c', async () => {
  const w = running();
  await w.setChunk(8);
  await w.register(8, 3);

  const a = await w.download({ id: 1010, filename: 'one.wav' });
  const b = await w.download({ id: 1011, filename: 'two.wav' });
  const c = await w.download({ id: 1012, filename: 'three.wav' });

  assert.equal(a, 'fishflow/Chapter 3 - 54 cuts-008.wav');
  assert.equal(b, 'fishflow/Chapter 3 - 54 cuts-008b.wav');
  assert.equal(c, 'fishflow/Chapter 3 - 54 cuts-008c.wav');
});

test('the page\'s own blob download is released and takes no slot', async () => {
  const w = running();
  await w.setChunk(9);
  await w.register(9, 1);

  const pageBlob = await w.pageDownload({ id: 2001, filename: 'uuid.wav' });
  assert.equal(pageBlob, null, 'a page blob must be left to the page');

  const real = await w.download({ id: 2002, filename: 'zzzz-1111.wav' });
  assert.equal(real, 'fishflow/Chapter 3 - 54 cuts-009.wav', 'the chunk still names correctly afterwards');
});

test('an unregistered download stays plain instead of inventing a letter', async () => {
  const w = running();
  await w.setChunk(12);
  await w.register(12, 1);
  await w.download({ id: 3001, filename: 'one.wav' });

  const stray = await w.download({ id: 3002, filename: 'two.wav' });
  const stray2 = await w.download({ id: 3003, filename: 'three.wav' });

  assert.equal(stray, 'fishflow/Chapter 3 - 54 cuts-012.wav');
  assert.equal(stray2, 'fishflow/Chapter 3 - 54 cuts-012.wav', 'no invented variant letter');
});

test('the exported log download uses the name registered for its blob URL', async () => {
  const w = running();
  await w.setChunk(5);
  await w.register(5, 1);

  const logName = 'FishFlow - Profile QVYA - v4.9.21 - 9.16.42 pm - 29.10.2026.txt';
  const blobUrl = 'blob:chrome-extension://test-ext-id/log-export-blob';
  await w.send({ action: 'registerNamedDownload', url: blobUrl, filename: logName });

  // No filename on the item: that is the real shape of an extension blob, and the
  // reason the previous fix did nothing.
  const log = await w.download({ id: 4001, filename: undefined, url: blobUrl, mime: 'text/plain' });
  assert.equal(log, logName, 'the export must not fall back to the blob UUID');

  const audio = await w.download({ id: 4002, filename: 'aaaa.wav' });
  assert.equal(audio, 'fishflow/Chapter 3 - 54 cuts-005.wav', 'and it does not consume the chunk slot');
});

test('an unregistered text download still falls back to the item filename', async () => {
  const w = running();
  const logName = 'FishFlow - Profile QVYA - v4.9.21 - 9.16.42 pm - 29.10.2026.txt';
  const log = await w.download({ id: 4004, filename: logName, mime: 'text/plain' });
  assert.equal(log, logName);
});

test('a text download with no name at all is released cleanly', async () => {
  const w = running();
  const log = await w.download({ id: 4003, filename: undefined, mime: 'text/plain' });
  assert.equal(log, null);
});

test('nothing is renamed when no batch is running', async () => {
  const w = createWorker();
  w.setState({ automationActive: false, downloadPrefix: PREFIX });

  const name = await w.download({ id: 5001, filename: 'aaaa.wav' });
  assert.equal(name, null);
});

test('the start number offsets what is saved', async () => {
  const w = running();
  w.setState({ downloadStartNumber: 13 });
  await w.setChunk(1);
  await w.register(1, 1);

  const name = await w.download({ id: 6001, filename: 'aaaa.wav' });
  assert.equal(name, 'fishflow/Chapter 3 - 54 cuts-013.wav');
});

test('naming does not hang when the queue is empty and nothing is registered', async () => {
  const w = running();
  await within(w.download({ id: 7001, filename: 'aaaa.wav' }), 1000);
});

// The prefix is the user's own text. Spaces stay spaces and a chapter number
// keeps its full stop: "3. Part 1" must not become "3_Part_1", and "3.Part 1"
// (a filename with the space knocked out) must not lose the dot either.
test('a prefix keeps its spaces and its full stop', async () => {
  const w = createWorker();
  w.setState({ automationActive: true, downloadPrefix: '3. Part 1', trimSilenceActive: true });
  await w.setChunk(1);
  await w.register(1, 1);

  const name = await w.download({ id: 8001, filename: 'aaaa.wav' });
  assert.equal(name, 'fishflow/3. Part 1-001.wav');
});

test('a chapter dot typed without a space is spaced out, not dropped', async () => {
  const w = createWorker();
  w.setState({ automationActive: true, downloadPrefix: '3.Part 1', trimSilenceActive: true });
  await w.setChunk(1);
  await w.register(1, 1);

  const name = await w.download({ id: 8002, filename: 'aaaa.wav' });
  assert.equal(name, 'fishflow/3. Part 1-001.wav');
});

test('a decimal in a prefix is not mistaken for a chapter dot', async () => {
  const w = createWorker();
  w.setState({ automationActive: true, downloadPrefix: '3.5 speed take', trimSilenceActive: true });
  await w.setChunk(1);
  await w.register(1, 1);

  const name = await w.download({ id: 8003, filename: 'aaaa.wav' });
  assert.equal(name, 'fishflow/3.5 speed take-001.wav');
});

test('a prefix keeps a name character the old filter would have eaten', async () => {
  const w = createWorker();
  // The colon is illegal in a Windows name, so it still goes; the apostrophe is
  // not legal either. The dot and the spaces are the point of this one.
  w.setState({ automationActive: true, downloadPrefix: 'Ch 3: "the fall".', trimSilenceActive: true });
  await w.setChunk(1);
  await w.register(1, 1);

  const name = await w.download({ id: 8004, filename: 'aaaa.wav' });
  assert.equal(name, 'fishflow/Ch 3 the fall-001.wav');
});

// The batch card says "3. Part 1" for as long as the batch runs, so every file
// it produces has to carry that prefix. A stray storage removal mid-run (a panel
// reset, a Clear pressed on a panel that lost track of the run) used to blank it
// and leave the rest of the batch as 002.wav, 003.wav.
test('a prefix cleared mid-batch is not lost', async () => {
  const w = createWorker();
  w.setState({ automationActive: true, downloadPrefix: '3. Part 1', trimSilenceActive: true });
  await w.setChunk(1);
  await w.register(1, 1);
  const first = await w.download({ id: 8005, filename: 'aaaa.wav' });
  assert.equal(first, 'fishflow/3. Part 1-001.wav');

  // storage.local.remove() arrives as newValue undefined.
  w.setState({ downloadPrefix: undefined });

  await w.setChunk(2);
  await w.register(2, 1);
  const second = await w.download({ id: 8006, filename: 'bbbb.wav' });
  assert.equal(second, 'fishflow/3. Part 1-002.wav', 'the running batch keeps its prefix');
});
