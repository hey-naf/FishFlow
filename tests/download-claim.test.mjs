// The "chunk 2's file is chunk 1's audio" failure (v4.19.3).
//
// The panel used to resolve a raw download's chunk AFTER fetching, decoding and
// trimming the audio. That work outlasts the chunk loop's gap to the next chunk,
// so chunk N's bytes were named as chunk N+1 and chunk N+1's own download was
// dropped as a repeat. These tests pin the fix: the claim happens at onCreated,
// before the first await.
//
// Run: node --test tests/*.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const POPUP_SRC = fs.readFileSync(path.resolve(HERE, '..', 'popup.js'), 'utf8');
const CONTENT_SRC = fs.readFileSync(path.resolve(HERE, '..', 'content.js'), 'utf8');

// Pulls one top-level `function name(...) { ... }` out by matching braces.
function extractFunction(src, name) {
  const start = src.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`no ${name}() found`);
  let depth = 0;
  for (let i = src.indexOf('{', start); i < src.length; i += 1) {
    if (src[i] === '{') depth += 1;
    else if (src[i] === '}') {
      depth -= 1;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error(`unbalanced braces in ${name}()`);
}

function sandbox() {
  const helpers = ['claimPopupDownload', 'takePopupRegistration']
    .map((name) => extractFunction(POPUP_SRC, name))
    .join('\n');
  const context = { console };
  vm.createContext(context);
  vm.runInContext(`
    var latestDownloadTicket = null;
    var popupExpectedDownloads = [];
    var consumedDownloadTickets = new Set();
    ${helpers}
  `, context);
  return context;
}

function register(ctx, chunkNum, ticket) {
  ctx.popupExpectedDownloads.push({
    ticket,
    chunkNum,
    chunkText: 'text ' + chunkNum,
    variantChar: 'a',
    variantsRemaining: 1,
    batchId: 'batch-1',
    runId: 'run-1'
  });
  ctx.latestDownloadTicket = ticket;
}

test('a download is claimed for the chunk that registered it, at event time', () => {
  const ctx = sandbox();
  register(ctx, 1, 't1');
  const first = ctx.claimPopupDownload();
  assert.equal(first.chunkNum, 1);
  assert.equal(first.ticket, 't1');
  assert.equal(ctx.consumedDownloadTickets.has('t1'), true, 'the slot is used the moment it is claimed');

  // The loop moves on while the first file is still being trimmed.
  register(ctx, 2, 't2');
  const second = ctx.claimPopupDownload();
  assert.equal(second.chunkNum, 2, 'the next event belongs to chunk 2');
  assert.equal(ctx.consumedDownloadTickets.has('t2'), true);
});

test('a repeat event cannot borrow the next chunk name', () => {
  const ctx = sandbox();
  register(ctx, 1, 't1');
  assert.equal(ctx.claimPopupDownload().chunkNum, 1);

  // A redirect fires a second download event for the same generation.
  const repeat = ctx.claimPopupDownload();
  assert.equal(repeat.duplicate, true);
  assert.equal(ctx.popupExpectedDownloads.length, 0, 'nothing was left for the repeat to eat');

  register(ctx, 2, 't2');
  assert.equal(ctx.claimPopupDownload().chunkNum, 2);
});

test('without a ticket the queue head is used, variant by variant', () => {
  const ctx = sandbox();
  ctx.popupExpectedDownloads.push({
    ticket: null,
    chunkNum: 3,
    chunkText: 'text 3',
    variantChar: 'a',
    variantsRemaining: 2,
    batchId: null,
    runId: null
  });
  assert.equal(ctx.claimPopupDownload().chunkNum, 3);
  assert.equal(ctx.claimPopupDownload().variant, 'b', 'the second variant keeps its chunk');
  assert.equal(ctx.claimPopupDownload(), null, 'the registration is gone after both variants');
});

test('the claim happens before the trim awaits', () => {
  const listener = POPUP_SRC.slice(POPUP_SRC.indexOf('chrome.downloads.onCreated.addListener'));
  const claimAt = listener.indexOf('claimPopupDownload()');
  const fetchAt = listener.indexOf('await fetch(item.url)');
  assert.ok(claimAt >= 0, 'the listener claims a download');
  assert.ok(fetchAt > claimAt, 'the claim must come before the first await');
});

test('the chunk loop only clicks player-card download buttons', () => {
  const cardBtn = {
    label: 'Download',
    getAttribute(name) { return name === 'aria-label' ? 'Download' : null; },
    textContent: '',
    querySelectorAll() { return []; }
  };
  const navBtn = {
    label: 'Download project',
    getAttribute(name) { return name === 'aria-label' ? 'Download project' : null; },
    textContent: '',
    querySelectorAll() { return []; }
  };
  const document = {
    querySelectorAll(selector) {
      if (selector.includes('tts-player-card')) return [cardBtn];
      if (selector.includes('aria-label*="download"')) return [cardBtn, navBtn];
      return [];
    }
  };

  const context = { document, console };
  vm.createContext(context);
  vm.runInContext(`${extractFunction(CONTENT_SRC, 'findDownloadButtons')}\nthis.find = findDownloadButtons;`, context);

  assert.equal(context.find(true).map((el) => el.label).join(','), 'Download',
    'card-only mode never sees the site menu');
  assert.equal(context.find().map((el) => el.label).join(','), 'Download,Download project',
    'the broad scan still exists for pages without player cards');
});

test('the page refuses any launch while a chunk loop is live', () => {
  const start = CONTENT_SRC.indexOf("if (message.action === 'runBatch')");
  const end = CONTENT_SRC.indexOf("if (message.action === 'stopRun')", start);
  assert.ok(start >= 0 && end > start, 'runBatch handler found');
  const block = CONTENT_SRC.slice(start, end);

  assert.match(block, /const live = !isStopped && currentChunkIndex < chunks\.length;/);
  assert.match(block, /if \(live\) \{/, 'a live loop refuses every launch, same batch included');
  assert.doesNotMatch(block, /live && activeBatchId && message\.batchId !== activeBatchId/,
    'the old batch-id-only comparison must not come back');
});
