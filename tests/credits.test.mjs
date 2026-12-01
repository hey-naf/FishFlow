// Credit estimate. 1 credit per character is measured, not guessed: the
// observed 35-chunk run of 4 Nov 2026 debited exactly each chunk's final tagged
// length, and 2137 tagged characters spent 2137 credits (3900 -> 1763).
//
// Run: node --test "tests/**/*.test.mjs"
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const C = require('../credits.js');

// The 23 chunk lengths of "Chapter 3 - 54 cuts - missing.md", the file that
// produced a false "not enough credits" warning on a 3,882 balance.
const CUT_LENGTHS = [28, 22, 68, 65, 46, 44, 62, 59, 61, 35, 50, 71, 69, 45, 63, 30, 20, 70, 16, 64, 75, 18, 39];

// The 35 chunk lengths of the "Chapter 0" cut list that ran on 4 Nov 2026,
// 3900 -> 1763 credits. These are the raw lengths as typed; the tagged ones the
// tagger returned were 2137 characters in total and cost 2137 credits.
const CHAPTER_0_LENGTHS = [46, 61, 35, 45, 48, 60, 45, 38, 42, 39, 23, 21, 20, 49, 27, 30, 53, 31, 41, 41, 31, 24, 70, 37, 98, 60, 45, 23, 20, 28, 37, 43, 56, 39, 41];

// The first 47 chunk lengths of the "Chapter 1" cut list, same day, another
// profile. 70 chunks, 3071 cleaned characters, a 2022 balance: the run spent
// 1986 credits on chunks 1-33 and hit 402 OUT_OF_CREDITS on chunk 34. After a
// top-up chunks 34-46 spent another 903. Tagged total for these 47 chunks was
// 2957 characters, billed as 2957 credits.
const CHAPTER_1_LENGTHS = [28, 75, 41, 43, 34, 22, 20, 36, 32, 32, 38, 36, 16, 34, 34, 27, 18, 46, 27, 78, 43, 38, 31, 34, 34, 56, 22, 80, 59, 31, 33, 21, 20, 43, 48, 32, 45, 60, 47, 59, 60, 73, 22, 93, 18, 16, 43];

test('a short line is not floored up to 70 characters any more', () => {
  assert.equal(C.estimateTaggedChars(16), 26, '16 chars x 1.6');
  assert.equal(C.estimateTaggedChars(18), 29);
  assert.equal(C.estimateTaggedChars(28), 45);
});

test('tagged length grows by 1.6 and never rounds down', () => {
  assert.equal(C.estimateTaggedChars(100), 160);
  assert.equal(C.estimateTaggedChars(101), 162, 'ceil(161.6)');
  assert.equal(C.estimateTaggedChars(0), 0);
  assert.equal(C.estimateTaggedChars(null), 0);
});

test('a chunk costs 1 credit per billable character', () => {
  assert.equal(C.chunkCredits(16, true), 26, 'tagged: ceil(16 x 1.6)');
  assert.equal(C.chunkCredits(16, false), 16, 'untagged: 16');
  assert.equal(C.chunkCredits(16, true, 40), 40, 'an already-tagged length wins');
  assert.equal(C.chunkCredits(16, false, 40), 40, 'even when tagging is off');
});

test('the 23-cut file fits inside a 3,882 balance', () => {
  const cost = C.lengthsCredits(CUT_LENGTHS, true);
  assert.equal(cost, 1799);

  const f = C.forecastQueue(3882, [], cost, 'start');
  assert.equal(f.candidateFunded, true);
  assert.equal(f.candidateShortBy, 0);
});

test('the old 70-char floor plus the old 2-credit rate is what warned falsely', () => {
  // Both of those are gone. Kept as a record of the false dialog: at 2 credits a
  // character, flooring every chunk to 70 tagged characters read 4,048 against a
  // 3,882 balance. At the measured 1 credit a character the same floor is 2,024
  // and no longer overflows -- but the floor still inflated the cheap chunks, so
  // it stays removed.
  const flooredAtTwo = CUT_LENGTHS.reduce((sum, n) => sum + Math.max(70, Math.ceil(n * 1.6)) * 2, 0);
  const flooredAtOne = CUT_LENGTHS.reduce((sum, n) => sum + Math.max(70, Math.ceil(n * 1.6)), 0);

  assert.equal(flooredAtTwo, 4048, 'the number the false warning showed');
  assert.equal(flooredAtTwo > 3882, true);
  assert.equal(flooredAtOne, 2024);
  assert.equal(flooredAtOne > C.lengthsCredits(CUT_LENGTHS, true), true, 'the floor still costs more');
});

test('the Chapter 0 batch that really ran is not warned about', () => {
  // 3900 credits, 35 chunks, Auto Tag All on. The run spent 2137 and finished.
  const cost = C.lengthsCredits(CHAPTER_0_LENGTHS, true);
  assert.equal(cost, 2326, '9% over the 2137 actually billed, which is the safe side');

  const f = C.forecastQueue(3900, [], cost, 'start');
  assert.equal(f.candidateFunded, true, 'no false "not enough credits" dialog');
});

test('the Chapter 1 run is estimated within 3% of what it really cost', () => {
  // 2957 tagged characters cost 2957 credits across two runs. The estimate for
  // the same chunks is 3023 -- 2.2% over, which is the direction we want.
  const cost = C.lengthsCredits(CHAPTER_1_LENGTHS, true);
  assert.equal(cost, 3023);

  // And this batch genuinely could not finish on 2022 credits: it died on
  // chunk 34 with 402 OUT_OF_CREDITS, exactly as the forecast said it would.
  const f = C.forecastQueue(2022, [], cost, 'start');
  assert.equal(f.candidateFunded, false);
  assert.equal(f.candidateShortBy, 1001);
});

test('a batch that genuinely does not fit is reported short by the difference', () => {
  const f = C.forecastQueue(1000, [], 1799, 'start');
  assert.equal(f.candidateFunded, false);
  assert.equal(f.candidateShortBy, 799);
});

test('a running batch ahead of the candidate is charged first', () => {
  const running = { id: 'b-run', name: 'Batch 1', status: 'running', cost: 500 };
  const f = C.forecastQueue(1000, [running], 600, 'start');

  assert.equal(f.candidate.startsAfter, 500, 'the running batch is paid for first');
  assert.equal(f.candidateFunded, false);
  assert.equal(f.candidateShortBy, 100);
});

test('add-to-queue puts the candidate last, behind everything waiting', () => {
  const waiting = { id: 'b-wait', name: 'Batch 2', status: 'pending', cost: 400 };
  const f = C.forecastQueue(1000, [waiting], 700, 'add');

  assert.equal(f.candidate.startsAfter, 400);
  assert.equal(f.candidateFunded, false, '400 + 700 is past 1000');
});

test('an empty queue and a zero balance funds nothing', () => {
  const f = C.forecastQueue(0, [], 100, 'start');
  assert.equal(f.candidateFunded, false);
  assert.equal(f.candidateShortBy, 100);
});

test('the forecast never returns negative numbers', () => {
  const f = C.forecastQueue(-50, [{ id: 'x', status: 'pending', cost: -10 }], -5, 'add');
  assert.equal(f.balance, 0);
  assert.equal(f.total, 0);
});
