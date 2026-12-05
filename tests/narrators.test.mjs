// Strict voice-URL rule. Picking a narrator means the fish.audio address must carry
// that narrator's modelId. A bare /app/text-to-speech/ page is a mismatch, which is
// exactly how a batch once rendered in the wrong voice.
//
// Run: node --test "tests/**/*.test.mjs"
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
globalThis.self = globalThis;
require('../narrators.js');
const N = globalThis.FishFlowNarrators;

const BASE = 'https://fish.audio/app/text-to-speech/';
const SLEEPY = '0d472141c45549ff993bb70198a3a89e';
const ADRIAN = 'bf322df2096a46f18c579d0baa36f41d';
const LUM3 = '88b5a20d3d564c51ad6171d54acbde77';
const ALHAITHAM = '92a2600282e547f098b4a8de1bc9a44a';
const KURZGESAGT = '289f9e644b2644f69e38b677d2b03ebe';
const AVOID = '1895c0459f104f1d91303439cd03819e';

test('catalog ids match the voices the user named', () => {
  assert.equal(N.byId('avoid').modelId, AVOID);
  assert.equal(N.byId('kurzgesagt').modelId, KURZGESAGT);
  assert.equal(N.byId('alhaitham').modelId, ALHAITHAM);
  assert.equal(N.byId('sleepycat').modelId, SLEEPY);
  assert.equal(N.byId('adrian').modelId, ADRIAN);
  assert.equal(N.byId('lum3').modelId, LUM3);
});

test('Avoid is the default storyteller, Kurzgesagt second', () => {
  assert.equal(N.DEFAULT_ID, 'avoid');
  assert.equal(N.list[0].id, 'avoid');
  assert.equal(N.list[1].id, 'kurzgesagt');
  assert.equal(N.byId(N.DEFAULT_ID).modelId, AVOID);
});

test('the bare page is refused for every catalog voice', () => {
  for (const id of ['avoid', 'kurzgesagt', 'alhaitham', 'sleepycat', 'adrian', 'lum3']) {
    const v = N.checkVoiceUrl(N.byId(id).modelId, BASE);
    assert.equal(v.ok, false, id);
    assert.equal(v.reason, 'no-model', id);
  }
});

test('the exact modelId passes, whatever else is in the query', () => {
  assert.equal(N.checkVoiceUrl(SLEEPY, `${BASE}?modelId=${SLEEPY}`).ok, true);
  assert.equal(
    N.checkVoiceUrl(SLEEPY, `${BASE}?modelId=${SLEEPY}&taskId=ac761eab95a24f83b409ced782a5d2ee&version=s2.1-pro`).ok,
    true);
  assert.equal(N.checkVoiceUrl(SLEEPY, `${BASE}?version=s2.1-pro&modelId=${SLEEPY}&x=1`).ok, true);
});

test('another voice is refused', () => {
  const v = N.checkVoiceUrl(SLEEPY, `${BASE}?modelId=${ADRIAN}`);
  assert.equal(v.ok, false);
  assert.equal(v.reason, 'mismatch');
  assert.equal(v.pageModelId, ADRIAN);
});

test('a modelId that merely starts or ends like the right one is refused', () => {
  assert.equal(N.checkVoiceUrl(SLEEPY, `${BASE}?modelId=${SLEEPY}0`).ok, false);
  assert.equal(N.checkVoiceUrl(SLEEPY, `${BASE}?modelId=${SLEEPY.slice(1)}`).ok, false);
  assert.equal(N.checkVoiceUrl(SLEEPY, `${BASE}?other=modelId=${SLEEPY}`).ok, false);
});

test('OTHER is the last option and enforces nothing', () => {
  const last = N.list[N.list.length - 1];
  assert.equal(last.id, N.OTHER_ID);
  assert.equal(last.name, 'OTHER');
  assert.equal(last.modelId, '');
  assert.notEqual(N.DEFAULT_ID, N.OTHER_ID);
  assert.equal(N.byId(N.OTHER_ID), last);
  assert.equal(N.checkVoiceUrl(last.modelId, BASE).ok, true);
  assert.equal(N.checkVoiceUrl(last.modelId, `${BASE}?modelId=${ADRIAN}`).ok, true);
});

test('OTHER never shadows a real modelId lookup', () => {
  assert.equal(N.byModelId(''), null);
  assert.equal(N.byModelId(SLEEPY).id, 'sleepycat');
});
