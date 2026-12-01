// Accounts sorting (v4.15.1).
//
// popup.js is not a module, so the three ordering helpers are lifted out of the
// real source and evaluated exactly as written. The comparator is the only
// thing that can be wrong here; the DOM wiring is covered by loading the panel.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const POPUP_SRC = fs.readFileSync(path.resolve(HERE, '..', 'popup.js'), 'utf8');

// Pulls one top-level `function name(...) { ... }` out by matching braces.
function extractFunction(src, name) {
  const start = src.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`popup.js no longer defines ${name}()`);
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
  const helpers = ['accountsSortLabel', 'accountSortValue', 'sortAccounts']
    .map((name) => extractFunction(POPUP_SRC, name))
    .join('\n');
  const context = { console };
  vm.createContext(context);
  // `var`, not `let`, so the test can change the active sort between cases.
  vm.runInContext(`var accountsSort = { key: 'manual', dir: 'asc' };\n${helpers}`, context);
  return context;
}

const row = (email, credits, resetLabel) => ({
  teamId: 'team_' + email,
  email,
  credits,
  resetAt: resetLabel ? Date.parse(resetLabel) : null
});

test('custom order leaves the saved order alone', () => {
  const ctx = sandbox();
  const rows = [row('c@x.com', 5, 'Dec 9, 2026 19:00'), row('a@x.com', 900, 'Dec 1, 2026 19:00')];
  ctx.accountsSort = { key: 'manual', dir: 'asc' };
  assert.deepEqual(Array.from(ctx.sortAccounts(rows)).map((r) => r.email), ['c@x.com', 'a@x.com']);
});

test('recovery date sorts soonest first and puts unknown dates last', () => {
  const ctx = sandbox();
  ctx.accountsSort = { key: 'reset', dir: 'asc' };
  const rows = [
    row('late@x.com', 10, 'Dec 22, 2026 18:19'),
    row('unknown@x.com', 10, null),
    row('soon@x.com', 10, 'Nov 26, 2026 16:54')
  ];
  assert.deepEqual(Array.from(ctx.sortAccounts(rows)).map((r) => r.email),
    ['soon@x.com', 'late@x.com', 'unknown@x.com']);
});

test('recovery date reversed puts the furthest reset first, unknown still last', () => {
  const ctx = sandbox();
  ctx.accountsSort = { key: 'reset', dir: 'desc' };
  const rows = [
    row('soon@x.com', 10, 'Nov 26, 2026 16:54'),
    row('late@x.com', 10, 'Dec 22, 2026 18:19'),
    row('unknown@x.com', 10, null)
  ];
  assert.deepEqual(Array.from(ctx.sortAccounts(rows)).map((r) => r.email),
    ['late@x.com', 'soon@x.com', 'unknown@x.com']);
});

test('credits sort most first, unknown balances last', () => {
  const ctx = sandbox();
  ctx.accountsSort = { key: 'credits', dir: 'desc' };
  const rows = [
    row('zero@x.com', 0, 'Dec 1, 2026 19:00'),
    row('rich@x.com', 8000, 'Dec 2, 2026 19:00'),
    row('unknown@x.com', null, 'Dec 3, 2026 19:00')
  ];
  assert.deepEqual(Array.from(ctx.sortAccounts(rows)).map((r) => r.email),
    ['rich@x.com', 'zero@x.com', 'unknown@x.com']);
});

test('name sorts case-insensitively A-Z and reversed Z-A', () => {
  const ctx = sandbox();
  const rows = [row('bob@x.com', 1, null), row('Alice@x.com', 1, null), row('carl@x.com', 1, null)];
  ctx.accountsSort = { key: 'name', dir: 'asc' };
  assert.deepEqual(Array.from(ctx.sortAccounts(rows)).map((r) => r.email),
    ['Alice@x.com', 'bob@x.com', 'carl@x.com']);
  ctx.accountsSort = { key: 'name', dir: 'desc' };
  assert.deepEqual(Array.from(ctx.sortAccounts(rows)).map((r) => r.email),
    ['carl@x.com', 'bob@x.com', 'Alice@x.com']);
});
