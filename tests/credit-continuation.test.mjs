// The credit rule: a batch keeps generating until fish.audio itself reports no
// credits (HTTP 402). There is no "Waiting credits" chunk state, no estimate
// cut at launch, and no auto-wake when a balance is merely reported.
//
// Run: node --test "tests/**/*.test.mjs"
import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorker, makeBatch, within } from './harness.mjs';

function setup(t, batches, storage = {}) {
  const w = createWorker({
    batches,
    storage: { faaPanelSeenAt: Date.now(), ...storage },
    tabs: [{ id: 7 }]
  });
  t.after(() => w.dispose());
  return w;
}

const find = (w, id) => w.store.faaBatches.find((b) => b.id === id);

function runningWithLeftover() {
  return makeBatch({
    id: '3', name: 'Batch 3', status: 'running', tabId: 7, runId: 'r1',
    chunks: [
      { index: 0, status: 'done', text: 'one', chars: 3, taggedChars: 4 },
      { index: 1, status: 'done', text: 'two', chars: 3, taggedChars: 4 },
      // How an older build left a chunk the page never generated.
      { index: 2, status: 'deferred', text: 'three', chars: 5, error: 'Waiting on credits' }
    ]
  });
}

const finish = (w, reason = 'complete') => within(
  w.send({ action: 'queueBatchFinished', batchId: '3', reason, runId: 'r1' }),
  5000
);

test('a leftover deferred chunk is ordinary owed work after a normal finish', async t => {
  const w = setup(t, [runningWithLeftover()]);
  await finish(w);
  const b = find(w, '3');
  assert.equal(b.status, 'pending', 'the queue picks the unfinished chunk up itself');
  assert.equal(b.stats.pending, 1, 'it is counted as owed work, not a waiting state');
  assert.equal(b.creditPolicy, undefined, 'no partial-run policy is remembered');
  assert.ok(!b.creditParked, 'nothing is parked for a balance guess');
});

test('the old strict setting no longer changes the outcome', async t => {
  const w = setup(t, [runningWithLeftover()], { creditShortPolicy: 'strict' });
  await finish(w);
  assert.equal(find(w, '3').status, 'pending');
  assert.equal(find(w, '3').stats.pending, 1);
});

test('a real 402 stops the owed chunks and the whole queue', async t => {
  const w = setup(t, [
    makeBatch({
      id: '3', name: 'Batch 3', status: 'running', tabId: 7, runId: 'r1',
      chunks: [
        { index: 0, status: 'done', text: 'one', chars: 3 },
        { index: 1, status: 'pending', text: 'two', chars: 3 },
        { index: 2, status: 'failed', text: 'three', chars: 3, error: '402 OUT_OF_CREDITS' },
        { index: 3, status: 'deferred', text: 'four', chars: 3, error: 'Waiting on credits' }
      ]
    }),
    makeBatch({
      id: '4', name: 'Batch 4', status: 'pending', tabId: 7,
      chunks: [{ index: 0, status: 'pending', text: 'next', chars: 4 }]
    })
  ]);

  await finish(w, 'out_of_credits');
  const b = find(w, '3');
  assert.deepEqual(b.chunks.map((c) => c.status), ['done', 'stopped', 'stopped', 'stopped']);
  assert.ok(b.chunks.slice(1).every((c) => !c.error), 'no "Waiting on credits" error is written');
  assert.equal(b.status, 'partial');
  assert.ok(!b.creditParked && !b.creditParkedAvailable, 'no park flag survives');
  assert.equal(find(w, '4').status, 'stopped', 'the rest of the queue stops with it');
});

test('a topped-up balance never restarts a stopped batch by itself', async t => {
  const w = setup(t, [makeBatch({
    id: '3', name: 'Batch 3', status: 'stopped', tabId: 7,
    chunks: [{ index: 0, status: 'stopped', text: 'one', chars: 3 }]
  })]);

  await w.send({ action: 'creditsUpdate', credits: 8000, teamId: 't2' });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(find(w, '3').status, 'stopped', 'only an explicit Retry resumes it');
  assert.equal(w.store.cachedCredits, 8000, 'the balance is still shown in the panel');
});

test('Retry puts the stopped chunks back in line', async t => {
  const w = setup(t, [makeBatch({
    id: '3', name: 'Batch 3', status: 'partial', tabId: 7,
    chunks: [
      { index: 0, status: 'done', text: 'one', chars: 3 },
      { index: 1, status: 'stopped', text: 'two', chars: 3 },
      { index: 2, status: 'stopped', text: 'three', chars: 3 }
    ]
  })]);

  const res = await within(w.send({ action: 'queueRetryChunks', batchId: '3' }));
  assert.equal(res.ok, true);
  const b = find(w, '3');
  assert.deepEqual(b.chunks.map((c) => c.status), ['done', 'pending', 'pending']);
  assert.equal(b.status, 'pending');
});

test('a creditsUpdate with no balance never blanks the cached one', async t => {
  const w = setup(t, [makeBatch({
    id: '3', name: 'Batch 3', status: 'stopped', tabId: 7,
    chunks: [{ index: 0, status: 'stopped', text: 'one', chars: 3 }]
  })], { cachedCredits: 7747 });

  await w.send({ action: 'creditsUpdate', credits: undefined, teamId: 't1' });
  await w.send({ action: 'creditsUpdate', credits: null, teamId: 't1' });
  await w.send({ action: 'creditsUpdate', credits: 'nope', teamId: 't1' });
  await new Promise((r) => setTimeout(r, 30));

  assert.equal(w.store.cachedCredits, 7747, 'the last real balance survives');
  assert.equal(find(w, '3').status, 'stopped', 'and nothing is woken by a bad number');
});
