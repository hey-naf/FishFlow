// Suspend / resume: the toast loop.
//
// A finished batch that still carries the suspend flag is the exact state the
// 29 Oct run got stuck in — 54/54 done, card reading PAUSED, one "Batch done"
// toast every 10 seconds for five minutes.
//
// Run: node --test tests/
import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorker, makeBatch, within } from './harness.mjs';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('a finished batch is never resumed and its stale flag is cleared', async () => {
  const w = createWorker({
    batches: [makeBatch({
      id: 'b-done', name: 'Batch 1', status: 'done', suspended: true,
      suspendedAt: Date.now(), suspendedReason: 'the side panel was closed',
      chunks: [{ index: 0, status: 'done' }, { index: 1, status: 'done' }]
    })]
  });

  await within(w.ping());
  await wait(20);

  assert.deepEqual(w.state.tabMessages, [], 'resumeAutomation must not be sent');
  assert.ok(!w.store.faaBatches[0].suspended, 'the stale flag is cleared');
});

test('a cleared flag stays cleared on the next heartbeat', async () => {
  const w = createWorker({
    batches: [makeBatch({
      id: 'b-done', status: 'done', suspended: true,
      chunks: [{ index: 0, status: 'done' }]
    })]
  });

  await within(w.ping());
  await wait(20);
  await within(w.ping());
  await wait(20);

  assert.deepEqual(w.state.tabMessages, [], 'no resume on either ping');
  assert.ok(!w.store.faaBatches[0].suspended);
});

test('a running suspended batch resumes exactly once', async () => {
  const w = createWorker({
    batches: [makeBatch({
      id: 'b-run', name: 'Batch 2', status: 'running', suspended: true,
      suspendedAt: Date.now(), suspendedReason: 'the side panel was closed'
    })]
  });

  await within(w.ping());
  await wait(20);

  assert.deepEqual(w.state.tabMessages, ['resumeAutomation']);
  assert.equal(w.store.faaBatches[0].suspended, false);
});

test('a second heartbeat does not resume the same batch again', async () => {
  const w = createWorker({
    batches: [makeBatch({ id: 'b-run', status: 'running', suspended: true })]
  });

  await within(w.ping());
  await wait(20);
  await within(w.ping());
  await wait(20);

  assert.equal(w.state.tabMessages.length, 1, 'only one resume for one suspension');
});

test('a suspended batch stays suspended when there is no page to resume on', async () => {
  const w = createWorker({
    tabs: [],
    batches: [makeBatch({ id: 'b-run', status: 'running', suspended: true })]
  });

  await within(w.ping());
  await wait(20);

  assert.deepEqual(w.state.tabMessages, []);
  assert.equal(w.store.faaBatches[0].suspended, true, 'it must not claim to be resumed');
});

test('a page that refuses the resume leaves the batch suspended', async () => {
  const w = createWorker({
    tabReply: { ok: false, reason: 'already running' },
    batches: [makeBatch({ id: 'b-run', status: 'running', suspended: true })]
  });

  await within(w.ping());
  await wait(20);

  assert.equal(w.store.faaBatches[0].suspended, true);
});

test('closing the panel gives a running batch a reopen window instead of suspending it', async () => {
  const w = createWorker({
    batches: [makeBatch({
      id: 'b-live', name: 'Batch 1', status: 'running',
      chunks: [{ index: 0, status: 'done' }, { index: 1, status: 'generating' }]
    })]
  });

  // If the locked wrapper ever re-entered withQueueLock, this never resolves.
  await within(w.panelClosed(), 1000);
  await wait(20);

  let batch = w.store.faaBatches[0];
  assert.ok(!batch.suspended, 'an accidental close does not stop the run straight away');
  assert.ok(!w.state.tabMessages.includes('pauseAutomation'), 'the page keeps generating');
  assert.ok(w.store.faaPanelClosedAt > 0, 'the close is recorded for the grace window');

  // Reopening inside the window cancels it: the flag clears and nothing is paused.
  await within(w.ping(), 1000);
  await wait(20);
  batch = w.store.faaBatches[0];
  assert.ok(!batch.suspended);
  assert.equal(w.store.faaPanelClosedAt, 0);
});

test('credits are only watched while the panel is open or a batch is running', async () => {
  const closedIdle = createWorker({ storage: { faaPanelSeenAt: Date.now(), faaPanelClosedAt: Date.now() - 1000 } });
  assert.equal((await within(closedIdle.send({ action: 'creditMonitorAllowed' }), 1000)).allowed, false);

  const neverOpened = createWorker({});
  assert.equal((await within(neverOpened.send({ action: 'creditMonitorAllowed' }), 1000)).allowed, false);

  const open = createWorker({ storage: { faaPanelSeenAt: Date.now() } });
  assert.equal((await within(open.send({ action: 'creditMonitorAllowed' }), 1000)).allowed, true);

  const running = createWorker({
    storage: { faaPanelClosedAt: Date.now() - 1000 },
    batches: [makeBatch({ id: 'b-run', status: 'running' })]
  });
  assert.equal((await within(running.send({ action: 'creditMonitorAllowed' }), 1000)).allowed, true);
});

test('suspending a batch that is already suspended is a no-op', async () => {
  const w = createWorker({
    batches: [makeBatch({ id: 'b-live', status: 'running', suspended: true })]
  });

  await within(w.panelClosed(), 1000);
  await wait(20);

  assert.equal(w.store.faaBatches[0].suspended, true);
  assert.deepEqual(w.state.tabMessages, [], 'no second pause is sent');
});

test('a pending batch is not suspended', async () => {
  const w = createWorker({
    batches: [makeBatch({ id: 'b-pending', status: 'pending', chunks: [{ index: 0, status: 'pending' }] })]
  });

  await within(w.panelClosed(), 1000);
  await wait(20);

  assert.ok(!w.store.faaBatches[0].suspended);
});
