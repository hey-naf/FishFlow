// FishFlow credit cost model.
//
// fish.audio bills 1 credit per character of the text that is actually
// submitted, per generation. Three runs on 4 Nov 2026, 81 chunks in total, every
// single one an exact 1:1 match between the tagged length and the balance drop:
//
//   Chapter 0  35 chunks  2137 tagged  3900 -> 1763  = 2137 credits
//   Chapter 1  33 chunks  1986 tagged  2022 ->   36  = 1986 credits (then 402)
//   Chapter 1  13 chunks   903 tagged  8000 -> 7097  =  903 credits
//
// Spot checks from Chapter 0: 46 -> 65 chars debited 65, 98 -> 117 debited 117,
// 41 -> 60 debited 60. No exceptions, no rounding, no per-chunk fee.
//
// The model used to charge 2 per character. That reading came from runs where
// the page generated TWO takes per click (its own "Take 1 / Take 2" comparison
// players), which doubles the debit without changing the rate. The extension
// submits one take per chunk, so 1 is the right constant for its own runs. A
// manual generation on the site with both takes enabled still costs 2x what
// this model predicts -- the 68-char line that debited 136 on 3 Nov was two
// takes of 68, not 68 at two credits each.
//
// Auto Tag All runs /enhance/text before the chunk is submitted and the tags are
// billed, so the estimate has to include them. Measured growth: 1.477x on
// Chapter 0 (35 chunks), 1.574x on Chapter 1 (47 chunks). Per chunk it ranges
// from 1.18x (98 -> 117) to 2.56x (16 -> 41), which is why the multiplier is
// applied per chunk and not to the batch total. 1.6x sits just above both batch
// figures: Chapter 0 estimated 2326 against 2137 actual (+9%), Chapter 1
// estimated about 4900 against an extrapolated 4400 (+12%). Over-estimating is
// the safe direction.
//
// There used to be a 70-character floor per chunk on top of that, for very short
// lines. Removed 29 Oct: a cut list is mostly short lines, so the floor fired on
// 8 of 23 chunks and added 225 credits (450 at the old 2-credit rate) to a
// 1,799-credit batch. That turned "fits inside a 3,882 balance" into "would run
// out before finishing" and warned about a batch that was never short. 1.6x is
// already the ceiling of the observed growth; the floor stacked a second safety
// margin on the same uncertainty and only ever inflated the small chunks, which
// are the cheap ones.
//
// Every number here is an estimate, and the dialogs say "about": the real
// tagged length is only known after the tagger returns. Over-estimating is the
// safe direction; under-estimating is what let the batch start.
(function (root) {
  const CREDITS_PER_CHAR = 1;
  const TAG_GROWTH = 1.6;

  function estimateTaggedChars(rawChars) {
    const raw = Number(rawChars) || 0;
    if (raw <= 0) return 0;
    return Math.ceil(raw * TAG_GROWTH);
  }

  // Credits for one chunk. `taggedChars` is an exact, already-observed length
  // when a retry is budgeting a chunk that was tagged before.
  function chunkCredits(rawChars, autoTagAll, taggedChars) {
    const billable = taggedChars > 0
      ? Number(taggedChars)
      : (autoTagAll ? estimateTaggedChars(rawChars) : (Number(rawChars) || 0));
    return Math.ceil(billable * CREDITS_PER_CHAR);
  }

  function lengthsCredits(lengths, autoTagAll) {
    if (!Array.isArray(lengths)) return 0;
    return lengths.reduce((sum, n) => sum + chunkCredits(n, autoTagAll), 0);
  }

  // Walk the queue in execution order against one live balance. `queued` is the
  // worker's array order, trimmed to running/pending batches; a running batch
  // always goes first because the queue never starts two at once.
  //
  // "Add to Queue" appends the new batch. "Start" jumps it to the front, but
  // only when nothing is already running: queueRunNow refuses to preempt an
  // active batch, and addBatch has already pushed the new one to the end, so
  // while a batch runs the new one really does wait for everything behind it.
  function forecastQueue(balance, queued, candidateCost, mode) {
    const budget = Math.max(0, Number(balance) || 0);
    const list = Array.isArray(queued) ? queued : [];
    const running = list.filter((b) => b.status === 'running');
    const waiting = list.filter((b) => b.status !== 'running');
    const candidate = {
      id: null,
      name: 'This batch',
      status: 'candidate',
      cost: Math.max(0, Number(candidateCost) || 0)
    };

    const candidateFirst = mode === 'start' && running.length === 0;
    const order = candidateFirst ? [candidate] : running.slice();
    order.push(...waiting);
    if (!candidateFirst) order.push(candidate);

    let committed = 0;
    const items = order.map((item) => {
      const cost = Math.max(0, Number(item.cost) || 0);
      const startsAfter = committed;
      const shortBy = Math.max(0, startsAfter + cost - budget);
      committed += cost;
      return Object.assign({}, item, { cost, startsAfter, shortBy, funded: shortBy === 0 });
    });

    const cand = items.find((i) => i.status === 'candidate') || null;
    return {
      balance: budget,
      items,
      total: committed,
      candidate: cand,
      candidateFunded: !cand || cand.funded,
      candidateShortBy: cand ? cand.shortBy : 0
    };
  }

  const api = {
    CREDITS_PER_CHAR,
    estimateTaggedChars,
    chunkCredits,
    lengthsCredits,
    forecastQueue
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.FishFlowCredits = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
