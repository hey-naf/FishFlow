// Sharing the browser with other download-naming extensions (v4.11.1).
//
// TurboFlow saves its Google Flow videos through chrome.downloads from its own
// extension blobs. FishFlow used to treat ANY "blob:chrome-extension://" download
// as a trimmed chunk, so each TurboFlow video saved during a FishFlow run took a
// naming slot (every later FishFlow file then carried the wrong number) and, when
// FishFlow was the more recently reloaded extension, replaced TurboFlow's name.
//
// Run: node --test tests/
import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorker } from './harness.mjs';

const PREFIX = 'Chapter 3 - 54 cuts';
const TURBOFLOW = 'hphnmcphiedhkcpgffemcnhghainbpai';

function running() {
  const w = createWorker();
  w.setState({ automationActive: true, downloadPrefix: PREFIX, trimSilenceActive: true });
  return w;
}

test('another extension\'s blob download is released untouched during a trimmed run', async () => {
  const w = running();
  await w.setChunk(4);
  await w.register(4, 1);

  const foreign = await w.download({
    id: 2001,
    filename: 'TurboFlow/007 - a cat on a skateboard.mp4',
    url: `blob:chrome-extension://${TURBOFLOW}/5b1f0c1e-aaaa-bbbb-cccc-111122223333`,
    byExtensionId: TURBOFLOW,
    mime: 'video/mp4'
  });
  assert.equal(foreign, null, 'FishFlow must not suggest a name for TurboFlow\'s download');
});

test('a foreign download does not use up the naming slot of the next FishFlow chunk', async () => {
  const w = running();
  await w.setChunk(4);
  await w.register(4, 1);

  await w.download({
    id: 2002,
    filename: 'video.mp4',
    url: `blob:chrome-extension://${TURBOFLOW}/x`,
    byExtensionId: TURBOFLOW,
    mime: 'video/mp4'
  });
  const ours = await w.download({ id: 2003, filename: 'uuid.wav' });
  assert.equal(ours, 'fishflow/Chapter 3 - 54 cuts-004.wav');

  await w.setChunk(5);
  await w.register(5, 1);
  const next = await w.download({ id: 2004, filename: 'uuid2.wav' });
  assert.equal(next, 'fishflow/Chapter 3 - 54 cuts-005.wav');
});

test('a foreign extension blob is released even without byExtensionId', async () => {
  const w = running();
  await w.setChunk(2);
  await w.register(2, 1);
  const foreign = await w.download({
    id: 2005,
    filename: 'clip.mp4',
    url: `blob:chrome-extension://${TURBOFLOW}/y`,
    byExtensionId: null
  });
  assert.equal(foreign, null);
  const ours = await w.download({ id: 2006, filename: 'uuid.wav' });
  assert.equal(ours, 'fishflow/Chapter 3 - 54 cuts-002.wav');
});

test('a website .txt download gets no suggestion from FishFlow', async () => {
  const w = running();
  const name = await w.download({
    id: 2007,
    filename: 'notes.txt',
    url: 'https://example.com/notes.txt',
    byExtensionId: null,
    mime: 'text/plain'
  });
  assert.equal(name, null);
});

test('FishFlow\'s own trimmed blob is still named', async () => {
  const w = running();
  await w.setChunk(9);
  await w.register(9, 1);
  const ours = await w.download({ id: 2008, filename: 'uuid.wav' });
  assert.equal(ours, 'fishflow/Chapter 3 - 54 cuts-009.wav');
});

test('TurboFlow https download is released with Trim Silence off', async () => {
  const w = createWorker();
  w.setState({ automationActive: true, downloadPrefix: PREFIX, trimSilenceActive: false });
  await w.setChunk(3);
  await w.register(3, 1);
  const foreign = await w.download({
    id: 2009,
    filename: 'TurboFlow/012 - dog.mp4',
    url: 'https://storage.googleapis.com/flow-video/abc.mp4',
    byExtensionId: TURBOFLOW,
    mime: 'video/mp4'
  });
  assert.equal(foreign, null);
  const ours = await w.pageDownload({ id: 2010, filename: 'uuid.wav', url: 'https://fish.audio/a.wav' });
  assert.equal(ours, 'fishflow/Chapter 3 - 54 cuts-003.wav');
});

test('no FishFlow run: TurboFlow downloads get no suggestion at all', async () => {
  const w = createWorker();
  w.setState({ automationActive: false, trimSilenceActive: true });
  for (const [id, url] of [[2011, `blob:chrome-extension://${TURBOFLOW}/z`], [2012, 'https://storage.googleapis.com/v.mp4']]) {
    const name = await w.download({ id, filename: 'v.mp4', url, byExtensionId: TURBOFLOW, mime: 'video/mp4' });
    assert.equal(name, null);
  }
});
