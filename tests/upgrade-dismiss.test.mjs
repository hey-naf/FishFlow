// Regression tests for the fish.audio upgrade dialog auto-dismiss (v4.19.0).
// The real content.js is evaluated with only the live page stubbed out, so the
// selector, the open/closed check and the click path are the shipped ones.
//
//   node --test tests/upgrade-dismiss.test.mjs

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(HERE, '..', 'content.js');
const UPGRADE_CLOSE = 'button[aria-label="Close upgrade dialog"]';

function makeHarness({ open = true, upgrade = true, pricing = false, heading = 'Choose a plan that’s right for you' } = {}) {
  const clicks = [];
  const logs = [];
  const timers = [];
  let observerCb = null;
  let escapes = 0;

  const dialog = {
    attrs: { 'data-state': open ? 'open' : 'closed' },
    getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; },
    setAttribute(k, v) { this.attrs[k] = v; },
    closest(sel) { return sel.includes('role="dialog"') ? this : null; }
  };

  const closeBtn = {
    isConnected: true,
    getClientRects: () => [{}],
    getBoundingClientRect: () => ({ width: 36, height: 36 }),
    getAttribute: (k) => (k === 'aria-label' ? 'Close upgrade dialog' : null),
    querySelector: () => null,
    closest: (sel) => (sel.includes('role="dialog"') ? dialog : null),
    click() {
      clicks.push('upgrade-close');
      dialog.setAttribute('data-state', 'closed');
    }
  };

  // The second popup: no aria-label on the X, only an sr-only "Close" span.
  const titleEl = { textContent: heading };
  const pricingDialog = {
    attrs: { 'data-state': open ? 'open' : 'closed', 'aria-labelledby': 'radix-title' },
    getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; },
    setAttribute(k, v) { this.attrs[k] = v; },
    querySelector: (sel) => (sel === 'h2' ? titleEl : null),
    querySelectorAll: (sel) => (sel === 'button' ? [pricingClose] : [])
  };
  const pricingClose = {
    isConnected: true,
    getClientRects: () => [{}],
    getBoundingClientRect: () => ({ width: 48, height: 48 }),
    getAttribute: () => null,
    querySelector: (sel) => (sel === '.sr-only' ? { textContent: 'Close' } : null),
    closest: (sel) => (sel.includes('role="dialog"') ? pricingDialog : null),
    click() {
      clicks.push('pricing-close');
      pricingDialog.setAttribute('data-state', 'closed');
    }
  };

  const store = { token: 'tok_test', active_team_id: 'team_test' };
  const document = {
    documentElement: {
      setAttribute() {}, getAttribute: () => null,
      classList: { add() {}, remove() {}, contains: () => false }
    },
    head: { appendChild() {} },
    body: { appendChild() {}, addEventListener() {} },
    createElement: () => ({
      style: {}, textContent: '', setAttribute() {}, remove() {}, click() {},
      classList: { add() {}, remove() {} }
    }),
    querySelector: (sel) => {
      if (sel === UPGRADE_CLOSE) return upgrade ? closeBtn : null;
      if (sel.includes('[role="dialog"]')) return pricing ? pricingDialog : null;
      return null;
    },
    querySelectorAll: (sel) => {
      if (sel === UPGRADE_CLOSE) return upgrade ? [closeBtn] : [];
      if (sel.includes('[role="dialog"]')) return pricing ? [pricingDialog] : [];
      return [];
    },
    getElementById: (id) => (pricing && id === 'radix-title' ? titleEl : null),
    addEventListener() {}, dispatchEvent() {},
    createRange: () => ({ selectNodeContents() {}, setStart() {} }),
    getSelection: () => ({ removeAllRanges() {}, addRange() {} }),
    execCommand: () => true
  };

  const chrome = {
    runtime: {
      id: 'test-extension', lastError: null,
      onMessage: { addListener() {} },
      sendMessage(msg, cb) { if (typeof cb === 'function') cb({ ok: false }); }
    }
  };

  const ctx = {
    document, chrome,
    localStorage: { getItem: (k) => (k in store ? store[k] : null), setItem() {} },
    MutationObserver: class {
      constructor(cb) { observerCb = cb; }
      observe() {}
      disconnect() {}
    },
    Event: class {}, InputEvent: class {}, MouseEvent: class {}, PointerEvent: class {},
    CustomEvent: class {}, KeyboardEvent: class {},
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    console: { log() {}, warn() {}, error() {} },
    setTimeout: (fn, ms) => { timers.push(fn); return timers.length; },
    clearTimeout() {},
    setInterval: () => 0,
    clearInterval() {},
    URL, JSON, Date, Math, Promise, Object, Array, String, Number, Boolean,
    Error, RegExp, parseInt, WeakMap, Set
  };
  ctx.window = ctx;
  ctx.addEventListener = () => {};
  ctx.getSelection = () => ({ removeAllRanges() {}, addRange() {} });
  ctx.focus = () => {};

  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(SRC, 'utf8'), ctx, { filename: 'content.js' });
  // Replace the reporting function only; detection and clicking stay real.
  ctx.logEvent = (level, source, message, detail) => logs.push({ level, source, message, detail });
  ctx.pressEscape = () => { escapes++; };

  const flush = () => {
    const pending = timers.splice(0);
    for (const fn of pending) fn();
  };

  return { ctx, clicks, logs, dialog, closeBtn, pricingDialog, pricingClose,
    titleEl, flush, escapes: () => escapes, observer: () => observerCb };
}

test('an open upgrade dialog is dismissed by clicking its labelled X', () => {
  const h = makeHarness();
  assert.equal(h.dialog.getAttribute('data-state'), 'open');
  assert.equal(h.ctx.dismissUpgradeDialog(), true);
  assert.deepEqual(h.clicks, ['upgrade-close']);
  assert.ok(h.logs.some((l) => /Dismissed fish.audio upgrade dialog/.test(l.message)));
  // A second mutation on the now-closed dialog must not click again.
  h.ctx.dismissUpgradeDialog();
  assert.equal(h.clicks.length, 1);
});

test('a closed or unrelated dialog is left alone', () => {
  const closed = makeHarness({ open: false });
  assert.equal(closed.ctx.dismissUpgradeDialog(), false);
  assert.equal(closed.clicks.length, 0);

  const noButton = makeHarness();
  noButton.ctx.document.querySelectorAll = () => [];
  assert.equal(noButton.ctx.dismissUpgradeDialog(), false);
  assert.equal(noButton.clicks.length, 0);
});

test('a DOM mutation dismisses the dialog after the mount tick', () => {
  const h = makeHarness();
  const cb = h.observer();
  assert.ok(typeof cb === 'function', 'the content script installed its observer');
  cb(); cb(); // React can commit several nodes; these must coalesce.
  assert.equal(h.clicks.length, 0, 'nothing is clicked before the deferred check');
  h.flush();
  assert.equal(h.clicks.length, 1);
});

test('closePopup clicks the labelled X instead of relying on Escape', () => {
  const h = makeHarness();
  assert.equal(h.ctx.closePopup(), true);
  assert.deepEqual(h.clicks, ['upgrade-close']);
  assert.equal(h.escapes(), 0);
});

test('the kill switch stops auto-dismiss too', () => {
  const h = makeHarness();
  h.ctx.haltForDisabledExtension('test');
  assert.equal(h.ctx.dismissUpgradeDialog(), false);
  assert.equal(h.clicks.length, 0);
});

test('the pricing dialog is dismissed through its sr-only Close button', () => {
  const h = makeHarness({ upgrade: false, pricing: true });
  assert.equal(h.ctx.dismissUpgradeDialog(), true);
  assert.deepEqual(h.clicks, ['pricing-close']);
  assert.equal(h.pricingDialog.getAttribute('data-state'), 'closed');
  // Once closed, the same dialog is not clicked again.
  h.ctx.dismissUpgradeDialog();
  assert.equal(h.clicks.length, 1);
});

test('a dialog with an unrelated heading is never clicked', () => {
  const h = makeHarness({ upgrade: false, pricing: true, heading: 'Delete this voice?' });
  assert.equal(h.ctx.dismissUpgradeDialog(), false);
  assert.equal(h.clicks.length, 0);
});

test('closePopup clicks the pricing dialog X as well', () => {
  const h = makeHarness({ upgrade: false, pricing: true });
  assert.equal(h.ctx.closePopup(), true);
  assert.deepEqual(h.clicks, ['pricing-close']);
  assert.equal(h.escapes(), 0);
});

test('a pricing dialog mounted by a mutation is dismissed on the deferred tick', () => {
  const h = makeHarness({ upgrade: false, pricing: true });
  h.observer()();
  assert.equal(h.clicks.length, 0);
  h.flush();
  assert.deepEqual(h.clicks, ['pricing-close']);
});
