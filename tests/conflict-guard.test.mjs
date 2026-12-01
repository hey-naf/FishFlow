// The conflict guard must only switch off TurboFlow for a run that actually
// launches, and must switch it back on when the queue goes idle.
//
// Run: node --test tests/*.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorker, makeBatch, within } from './harness.mjs';

const OFFLINE = 'hphnmcphiedhkcpgffemcnhghainbpai';
const OFFICIAL = 'bnfjjfgjpdagdiiiifdkjbjnadgdjaoe';

function extensions() {
  return [
    { id: OFFLINE, type: 'extension', enabled: true },
    { id: OFFICIAL, type: 'extension', enabled: true }
  ];
}

function setup(t, { enabled = true, tabs = [{ id: 7 }], management } = {}) {
  const batch = makeBatch({
    id: 'b1', name: 'Batch 1', status: 'pending',
    chunks: [{ index: 0, status: 'pending', text: 'line one' }]
  });
  let page = { isRunning: false, batchId: null };
  const w = createWorker({
    batches: [batch],
    storage: { faaPanelSeenAt: Date.now(), disableConflictingExtensions: enabled },
    tabs,
    management: management || extensions(),
    tabReply: (msg) => {
      if (msg.action === 'getStatus') return page;
      if (msg.action === 'runBatch') page = { isRunning: true, batchId: msg.batchId, runId: msg.runId };
      if (msg.action === 'stopRun') page = { isRunning: false, batchId: msg.batchId };
      return { ok: true };
    }
  });
  w.page = (v) => { page = v; };
  t.after(() => w.dispose());
  return w;
}

const until = async (fn, ms = 1500) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, 10));
  }
  return false;
};

test('a real launch disables both TurboFlow builds, and settling re-enables them', async t => {
  const w = setup(t);
  await within(w.send({ action: 'queueRunNow', batchId: 'b1' }));

  assert.ok(await until(() => w.state.managementCalls.filter((c) => c.enabled === false).length === 2),
    'both conflicting extensions are switched off');
  assert.deepEqual(w.state.managementCalls.filter((c) => !c.enabled).map((c) => c.id).sort(), [OFFICIAL, OFFLINE].sort());

  const launched = w.state.tabCalls.find((c) => c.message.action === 'runBatch').message;
  w.page({ isRunning: false, batchId: 'b1', runId: launched.runId });
  await within(w.send({ action: 'queueBatchFinished', batchId: 'b1', runId: launched.runId, reason: 'complete' }));

  assert.ok(await until(() => w.state.managementCalls.filter((c) => c.enabled === true).length === 2),
    'both are switched back on');
  assert.equal(w.store.ffConflictingDisabledIds.length, 0);
});

test('a launch refused before it starts leaves TurboFlow alone', async t => {
  const w = setup(t, { tabs: [] });
  await within(w.send({ action: 'queueRunNow', batchId: 'b1' }));
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(w.state.managementCalls.length, 0, 'nothing is disabled for a launch that never reached the page');
});

test('turning the setting off disables nothing', async t => {
  const w = setup(t, { enabled: false });
  await within(w.send({ action: 'queueRunNow', batchId: 'b1' }));
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(w.state.managementCalls.length, 0);
});

test('stopping the last running batch restores the extensions', async t => {
  const w = setup(t);
  await within(w.send({ action: 'queueRunNow', batchId: 'b1' }));
  assert.ok(await until(() => w.state.managementCalls.filter((c) => !c.enabled).length === 2));

  await within(w.send({ action: 'queueStopBatch', batchId: 'b1' }));
  assert.ok(await until(() => w.state.managementCalls.filter((c) => c.enabled === true).length === 2));
  assert.equal(w.store.ffConflictingDisabledIds.length, 0);
});
