import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorker, makeBatch, within } from './harness.mjs';

const batch = (id, status = 'stopped') => makeBatch({
  id, name: `Batch ${id}`, status, tabId: 7,
  chunks: [{ index: 0, status: 'done', text: 'Saved', chars: 5 },
    { index: 1, status: status === 'running' ? 'generating' : status === 'pending' ? 'pending' : 'stopped', text: 'Next', chars: 4 }]
});
function setup(t, batches, storage = {}) {
  let page = { isRunning: false, batchId: null };
  const w = createWorker({ batches, storage: { faaPanelSeenAt: Date.now(), ...storage }, tabs: [{ id: 7 }],
    tabReply: (msg) => {
      if (msg.action === 'getStatus') return page;
      if (msg.action === 'runBatch') page = { isRunning: true, batchId: msg.batchId, runId: msg.runId };
      if (msg.action === 'stopRun') page = { isRunning: false, batchId: msg.batchId };
      return { ok: true };
    }
  });
  w.page = (value) => { page = value; };
  t.after(() => w.dispose());
  return w;
}
const send = (w, action, batchId, extra = {}) => within(w.send({ action, batchId, ...extra }));
async function waitForLaunch(w, batchId) {
  for (let i = 0; i < 30; i++) {
    const launched = launches(w).find((m) => m.batchId === batchId);
    if (launched) return launched;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  assert.fail(`batch ${batchId} was not launched`);
}
async function finish(w, id) {
  const launched = await waitForLaunch(w, id);
  const runId = launched.runId;
  await send(w, 'queueChunkUpdate', id, { index: 1, status: 'done', runId });
  w.page({ isRunning: false, batchId: id, runId });
  await send(w, 'queueBatchFinished', id, { reason: 'complete', runId });
  return runId;
}
const launches = w => w.state.tabCalls.filter(x => x.message.action === 'runBatch').map(x => x.message);

test('Batch 3 runs while 4 and 5 are scheduled, then all advance exactly once', async t => {
  const w = setup(t, [batch('3'), batch('4'), batch('5')]);
  assert.equal((await send(w, 'queueRunNow', '3')).started, true);
  assert.equal((await send(w, 'queueRunNow', '4')).ok, true);
  assert.equal((await send(w, 'queueRequeueBatch', '5')).ok, true);
  assert.equal(w.store.faaBatches.find(b => b.id === '3').status, 'running');
  assert.equal(w.store.faaBatches.find(b => b.id === '4').stats.stopped, 0);
  await finish(w, '3');
  assert.equal(w.state.tabCalls.filter(x => x.message.action === 'checkCredits').length, 0, 'no finish asks the page for a balance any more');
  assert.equal(launches(w).length, 1, 'cooldown is respected');
  assert.ok(w.state.alarms.has('fishflow-queue'), 'wake-up survives worker eviction');
  w.store.faaCooldownUntil = 0;
  await w.alarm();
  await waitForLaunch(w, '4');
  await finish(w, '4');
  w.store.faaCooldownUntil = 0;
  await w.alarm();
  await waitForLaunch(w, '5');
  await finish(w, '5');
  assert.deepEqual(launches(w).map(m => m.batchId), ['3', '4', '5']);
  assert.ok(launches(w).every(m => m.chunks.length === 1 && m.chunks[0].index === 1), 'saved chunks are not regenerated');
  assert.ok(w.store.faaBatches.every(b => b.status === 'done'));
});

test('a manually stopped batch skips the post-finish balance refresh', async t => {
  const w = setup(t, [batch('3', 'pending')]);
  await send(w, 'queueRunNow', '3');
  const runId = launches(w)[0].runId;
  await send(w, 'queueStopBatch', '3');
  await send(w, 'queueBatchFinished', '3', { reason: 'stopped', runId });
  assert.equal(w.state.tabCalls.filter(x => x.message.action === 'checkCredits').length, 0);
});

test('stopping and excluding upcoming batches do not touch the active page', async t => {
  const w = setup(t, [batch('3', 'running'), batch('4', 'pending'), batch('5', 'pending')]);
  const excluded = w.store.faaBatches.find(b => b.id === '5');
  excluded.chunks[1].status = 'failed';
  excluded.chunks[1].error = 'retry later';
  const excludedChunkStatuses = excluded.chunks.map(c => c.status);
  await send(w, 'queueStopBatch', '4');
  await send(w, 'queueHoldBatch', '5');
  assert.equal(w.store.faaBatches[0].status, 'running');
  assert.equal(w.store.faaBatches[1].status, 'stopped');
  assert.equal(w.store.faaBatches[2].status, 'held');
  assert.deepEqual(w.store.faaBatches[2].chunks.map(c => c.status), excludedChunkStatuses, 'Exclude preserves every chunk status');
  assert.ok(!w.state.tabMessages.includes('stopRun'));
  await send(w, 'queueRequeueBatch', '4');
  await send(w, 'queueRequeueBatch', '5');
  assert.deepEqual(w.store.faaBatches.filter(b => b.status === 'pending').map(b => b.id), ['4', '5']);
  assert.deepEqual(w.store.faaBatches.find(b => b.id === '5').chunks.map(c => c.status), ['done', 'pending'], 'Queue retains completed chunks and makes unfinished chunks eligible again');
});

test('pause queue survives reopening and holds even a Run next request', async t => {
  const w = setup(t, [batch('3'), batch('4')]);
  await send(w, 'queueRunNow', '3');
  await send(w, 'queueSetPaused', null, { paused: true });
  await send(w, 'queueRunNow', '4');
  await finish(w, '3');
  w.store.faaCooldownUntil = 0;
  await w.ping();
  await w.alarm();
  assert.equal(launches(w).length, 1);
  const state = await send(w, 'queueGetAll');
  assert.equal(state.paused, true);
  assert.equal(state.nextBatchId, '4');
  await send(w, 'queueSetPaused', null, { paused: false });
  assert.equal(launches(w).length, 2);
});

test('manual batch pause is persisted and never undone by a panel heartbeat', async t => {
  const w = setup(t, [batch('3')]);
  await send(w, 'queueRunNow', '3');
  await send(w, 'queuePauseBatch', '3');
  await w.ping();
  assert.equal(w.store.faaBatches[0].suspended, true);
  assert.ok(!w.state.tabMessages.includes('resumeAutomation'));
  await send(w, 'queueResumeBatch', '3');
  assert.equal(w.store.faaBatches[0].suspended, false);
});

test('watchdog recovers only after repeated active-page run mismatches', async t => {
  const w = setup(t, [batch('3'), batch('4', 'pending')]);
  await send(w, 'queueRunNow', '3');
  const launched = await waitForLaunch(w, '3');
  Object.assign(w.store.faaBatches.find(b => b.id === '3'), { runStartedAt: Date.now() - 30000, startedAt: Date.now() - 30000 }); // deterministic grace expiry

  // A healthy matching run survives repeated checks, including a paused page.
  w.page({ isRunning: true, isPaused: true, batchId: '3', runId: launched.runId });
  await w.ping();
  await w.ping();
  assert.equal(w.store.faaBatches.find(b => b.id === '3').status, 'running');
  assert.equal(w.store.faaBatches.find(b => b.id === '3').runId, launched.runId);

  // A responsive but mismatched page is explicit evidence that this run is gone.
  w.page({ isRunning: false, batchId: 'stale', runId: 'stale-run' });
  await w.ping();
  assert.equal(w.store.faaBatches.find(b => b.id === '3').status, 'running', 'one mismatch is not enough');
  await w.ping();
  assert.equal(w.store.faaBatches.find(b => b.id === '3').status, 'running', 'two consecutive mismatches are not enough');
  await w.ping();

  const recovered = w.store.faaBatches.find(b => b.id === '3');
  assert.equal(recovered.status, 'pending');
  assert.equal(recovered.interruptions, 1);
  assert.equal(recovered.chunks[0].status, 'done');
  assert.equal(recovered.chunks[1].status, 'pending');
  assert.equal(w.store.faaActiveBatchId, null);
  assert.equal(w.store.automationActive, false);
  assert.equal(w.store.faaBatches.find(b => b.id === '4').status, 'pending');
  assert.equal(launches(w).length, 1, 'recovery does not launch during cooldown');
});

test('watchdog recovers a run whose recorded tab disappeared', async t => {
  const w = setup(t, [batch('3')]);
  await send(w, 'queueRunNow', '3');
  const launched = await waitForLaunch(w, '3');
  Object.assign(w.store.faaBatches[0], { runStartedAt: Date.now() - 30000, startedAt: Date.now() - 30000 });
  w.state.tabs = [];
  await w.ping(); await w.ping();
  assert.equal(w.store.faaBatches[0].status, 'running', 'first lost-tab response only increments misses');
  await w.ping();
  assert.equal(w.store.faaBatches[0].status, 'pending');
  assert.equal(w.store.faaBatches[0].runId, undefined);
  assert.equal(w.store.faaBatches[0].chunks[1].status, 'pending');
  assert.equal(w.store.faaBatches[0].runId === launched.runId, false);
});

test('watchdog stops only the interrupted batch after the retry cap', async t => {
  const activeBatch = batch('3', 'pending');
  activeBatch.interruptions = 3;
  activeBatch.chunks = [
    { index: 0, status: 'done', text: 'Saved', chars: 5 },
    { index: 1, status: 'generating', text: 'Lost', chars: 4 },
    { index: 2, status: 'pending', text: 'Next', chars: 4 },
    { index: 3, status: 'failed', text: 'Retry later', chars: 4, error: 'earlier failure' },
    { index: 4, status: 'deferred', text: 'Credits', chars: 4, error: 'Waiting on credits' }
  ];
  const stopped = batch('4', 'stopped');
  const held = batch('5', 'held');
  const w = setup(t, [activeBatch, stopped, held]);
  await send(w, 'queueRunNow', '3');
  const launched = await waitForLaunch(w, '3');
  Object.assign(w.store.faaBatches.find(b => b.id === '3'), { runStartedAt: Date.now() - 30000, startedAt: Date.now() - 30000 });
  w.page({ isRunning: false, batchId: 'other', runId: 'other-run' });
  await w.ping(); await w.ping(); await w.ping();

  const recovered = w.store.faaBatches.find(b => b.id === '3');
  assert.equal(recovered.status, 'stopped');
  assert.equal(recovered.interruptions, 4);
  assert.deepEqual(recovered.chunks.map(c => c.status), ['done', 'stopped', 'stopped', 'failed', 'deferred']);
  assert.equal(recovered.chunks[3].error, 'earlier failure');
  assert.equal(recovered.chunks[4].error, 'Waiting on credits');
  assert.equal(w.store.faaBatches.find(b => b.id === '4').status, 'stopped');
  assert.equal(w.store.faaBatches.find(b => b.id === '5').status, 'held');
  assert.notEqual(recovered.runId, launched.runId);
});

test('manual suspension is not classified as an interrupted page run', async t => {
  const w = setup(t, [batch('3')]);
  await send(w, 'queueRunNow', '3');
  await waitForLaunch(w, '3');
  await send(w, 'queuePauseBatch', '3');
  Object.assign(w.store.faaBatches[0], { runStartedAt: 0, startedAt: 0 });
  w.page({ isRunning: false, batchId: 'gone', runId: 'gone-run' });
  await w.ping(); await w.ping(); await w.ping();
  assert.equal(w.store.faaBatches[0].status, 'running');
  assert.equal(w.store.faaBatches[0].suspended, true);
  assert.equal(w.store.faaBatches[0].interruptions || 0, 0);
});

test('late finished and progress messages cannot clear a newer active run', async t => {
  const w = setup(t, [batch('3'), batch('4')]);
  await send(w, 'queueRunNow', '3');
  const old = launches(w)[0].runId;
  await send(w, 'queueStopBatch', '3');
  await send(w, 'queueRunNow', '4');
  await send(w, 'queueBatchFinished', '3', { reason: 'stopped', runId: old });
  await send(w, 'queueChunkUpdate', '3', { index: 1, status: 'generating', runId: old });
  assert.equal(w.store.faaActiveBatchId, '4');
  assert.equal(w.store.automationActive, true);
  assert.equal(w.store.faaBatches.find(b => b.id === '3').status, 'stopped');
  assert.equal(w.store.faaBatches.find(b => b.id === '3').chunks[1].status, 'stopped');
});

test('a chunk that finished downloading just before Stop stays done', async t => {
  // The page reports "done" a moment after Stop, because it only learns about the
  // stop when the background messages it. That report used to be thrown away as a
  // stale run, so the queue kept saying "stopped" for a chunk whose WAV was already
  // on disk — and the next run generated it again and charged for it. v4.12.3.
  const w = setup(t, [batch('3', 'pending')]);
  await send(w, 'queueRunNow', '3');
  const runId = launches(w)[0].runId;
  await send(w, 'queueChunkUpdate', '3', { index: 1, status: 'downloading', runId });
  await send(w, 'queueStopBatch', '3');
  assert.equal(w.store.faaBatches[0].chunks[1].status, 'stopped');

  await send(w, 'queueChunkUpdate', '3', { index: 1, status: 'done', runId });
  const b = w.store.faaBatches[0];
  assert.equal(b.chunks[1].status, 'done');
  assert.equal(b.status, 'stopped', 'the batch itself stays stopped');
  assert.equal(b.stats.done, 2);
});

test('a late status from a stopped batch that is not "done" is still refused', async t => {
  const w = setup(t, [batch('3', 'pending')]);
  await send(w, 'queueRunNow', '3');
  const runId = launches(w)[0].runId;
  await send(w, 'queueStopBatch', '3');
  await send(w, 'queueChunkUpdate', '3', { index: 1, status: 'generating', runId });
  assert.equal(w.store.faaBatches[0].chunks[1].status, 'stopped');
});

test('waiting for a missing page is visible and recovers on the next heartbeat', async t => {
  const w = setup(t, [batch('3', 'pending')]);
  w.state.tabs = [];
  await w.ping();
  assert.equal((await send(w, 'queueGetAll')).wait.reason, 'no-tab');
  w.state.tabs = [{ id: 7 }];
  await w.ping();
  assert.equal(launches(w).length, 1);
  assert.equal((await send(w, 'queueGetAll')).wait, null);
});

test('editing or removing chunks does not silently re-enable an excluded batch', async t => {
  const w = setup(t, [batch('3')], { faaQueuePaused: true });
  await send(w, 'queueEditChunk', '3', { index: 1, text: 'Edited' });
  assert.equal(w.store.faaBatches[0].status, 'stopped');
  await send(w, 'queueHoldBatch', '3');
  await send(w, 'queueRemoveChunk', '3', { index: 0 });
  assert.equal(w.store.faaBatches[0].status, 'held');
});

// A multi-part script dropped as 7 files (v4.13.0) must arrive as 7 batches, in
// the order the panel sent them, each carrying its own prefix and a copy of the
// shared Batch Settings. One merged batch would lose the part names; seven
// batches running in a different order would be worse.
test('a multi-file drop becomes one ordered batch per part, run one at a time', async t => {
  const parts = [1, 2, 3, 4, 5, 6, 7];
  const w = setup(t, []);

  for (const n of parts) {
    const res = await within(w.send({
      action: 'queueAddBatch',
      enqueueOnly: true,
      batch: {
        prefix: `8. Part ${n}`,
        chunks: [`part ${n} line one`, `part ${n} line two`],
        // What the panel copies out of the Batch Settings card for every part.
        settings: { splitMode: 'cutlist', namingMode: 'custom', separator: 'dash', startNumber: 1 }
      }
    }));
    assert.equal(res.ok, true);
  }

  const queued = w.store.faaBatches;
  assert.equal(queued.length, 7, 'one batch per file, never one merged batch');
  assert.deepEqual(queued.map((b) => b.name), parts.map((n) => `Batch ${n}`), 'named in queue order');
  assert.deepEqual(queued.map((b) => b.prefix), parts.map((n) => `8. Part ${n}`), 'each part keeps its own prefix');
  assert.ok(queued.every((b) => b.settings.namingMode === 'custom' && b.settings.startNumber === 1),
    'every batch carries the shared Batch Settings');
  assert.ok(queued.every((b) => b.status === 'pending'), 'nothing starts before its turn');
  assert.ok(queued.every((b) => b.chunks.length === 2), 'each part keeps its own chunks');

  // Only part 1 runs. A heartbeat while it works must not start part 2 early.
  await send(w, 'queueRunNow', queued[0].id);
  await waitForLaunch(w, queued[0].id);
  await w.alarm();
  assert.deepEqual(launches(w).map((m) => m.batchId), [queued[0].id]);

  // Finishing part 1 hands over to part 2 — the next in the drop order.
  const runId = launches(w)[0].runId;
  await send(w, 'queueChunkUpdate', queued[0].id, { index: 0, status: 'done', runId });
  await send(w, 'queueChunkUpdate', queued[0].id, { index: 1, status: 'done', runId });
  w.page({ isRunning: false, batchId: queued[0].id, runId });
  await send(w, 'queueBatchFinished', queued[0].id, { reason: 'complete', runId });
  assert.equal(w.store.faaBatches[0].status, 'done');

  w.store.faaCooldownUntil = 0;
  await w.alarm();
  await waitForLaunch(w, queued[1].id);
  assert.deepEqual(launches(w).map((m) => m.batchId), [queued[0].id, queued[1].id]);
  assert.deepEqual(w.store.faaBatches.slice(2).map((b) => b.status),
    ['pending', 'pending', 'pending', 'pending', 'pending'], 'parts 3-7 are still queued behind it');
});
