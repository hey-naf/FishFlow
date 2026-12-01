// Accounts ledger (v4.10.0).
//
// Two halves, both running real source:
//   1. team-snapshot.js is evaluated against miniature DOMs built from the
//      actual markup. The legacy /app/team/ page (captured 8 Nov 2026) guards
//      the split balance ("246" + "/8,000"), the responsive refresh spans and
//      the "Email" column of the Members table. The /app/team-dashboard/ page
//      (captured 27 Nov 2026) guards the bare balance, the member cards and the
//      "1 / 1 seats" badge that must never be read as credits.
//   2. background.js runs in the shared harness to prove that snapshots become
//      rows keyed by active_team_id and that switching accounts adds a row.
//
// Run: node --test "tests/**/*.test.mjs"
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createWorker } from './harness.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SNAPSHOT_SRC = fs.readFileSync(path.resolve(HERE, '..', 'team-snapshot.js'), 'utf8');
const PROBE_SRC = fs.readFileSync(path.resolve(HERE, '..', 'account-probe.js'), 'utf8');

// ---------------------------------------------------------------------------
// A DOM just big enough for the selectors team-snapshot.js actually uses.
// ---------------------------------------------------------------------------
function node(tag, options = {}) {
  const n = {
    tag,
    _text: options.text || '',
    title: options.title || null,
    attrs: options.attrs || null,
    children: options.children || [],
    parentElement: null
  };
  for (const child of n.children) child.parentElement = n;
  Object.defineProperty(n, 'innerText', {
    get() { return n._text || n.children.map((c) => c.innerText).join(' '); }
  });
  Object.defineProperty(n, 'textContent', {
    get() { return n._text || n.children.map((c) => c.textContent).join(''); }
  });
  n.getAttribute = (name) => {
    if (name === 'title') return n.title;
    if (n.attrs && Object.prototype.hasOwnProperty.call(n.attrs, name)) return n.attrs[name];
    return null;
  };
  n.querySelectorAll = (selector) => queryAll(n, selector);
  n.querySelector = (selector) => queryAll(n, selector)[0] || null;
  return n;
}

function descendants(root) {
  const out = [];
  const walk = (n) => {
    for (const child of n.children) { out.push(child); walk(child); }
  };
  walk(root);
  return out;
}

function hasAncestor(n, tag) {
  let p = n.parentElement;
  while (p) {
    if (p.tag === tag) return true;
    p = p.parentElement;
  }
  return false;
}

function queryAll(root, selector) {
  const all = descendants(root);
  if (selector === '[title]') return all.filter((n) => n.title !== null);
  if (selector === '[title*="/"]') return all.filter((n) => n.title && n.title.includes('/'));
  if (selector === 'thead th') return all.filter((n) => n.tag === 'th' && hasAncestor(n, 'thead'));
  if (selector === 'tbody tr') return all.filter((n) => n.tag === 'tr' && hasAncestor(n, 'tbody'));
  // [data-team-dashboard-card="credits"], [data-team-dashboard-member], ...
  const attr = /^\[([a-z0-9-]+)(?:="([^"]*)")?\]$/i.exec(selector);
  if (attr) {
    return all.filter((n) => {
      const value = n.getAttribute(attr[1]);
      if (value === null) return false;
      return attr[2] === undefined || value === attr[2];
    });
  }
  const tags = selector.split(',').map((s) => s.trim()).filter((s) => /^[a-z]+$/.test(s));
  return all.filter((n) => tags.includes(n.tag));
}

function buildTeamDom() {
  // Credits card — the balance is two sibling spans, and the refresh date is
  // duplicated across a desktop and a narrow-screen span.
  const balance = node('p', {
    children: [node('span', { text: '246' }), node('span', { text: '/8,000' })]
  });
  const refreshLine = node('p', {
    children: [
      node('span', { text: 'Next Credit Refresh: Dec 8, 2026 19:00' }),
      node('span', { text: 'Next Refresh: Dec 8, 2026 19:00' }),
      node('button', { text: 'Buy more credits' })
    ]
  });
  const creditsCard = node('div', {
    children: [
      node('p', { text: 'Credits Remaining' }),
      node('div', { children: [balance, node('div', { children: [node('div', {})] }), refreshLine] })
    ]
  });

  // The plan card carries a DIFFERENT refresh value. Extraction must not pick
  // this one, which is why the real script scopes itself to the credits card.
  const planCard = node('div', {
    children: [
      node('p', { text: 'Free Plan' }),
      node('p', { text: 'Next Credle Refresh: Dec 8, 2026 18:00' })
    ]
  });

  const table = node('table', {
    children: [
      node('thead', {
        children: [node('tr', {
          children: ['User ID', 'Email', 'Role', 'Status', 'Actions'].map((t) => node('th', { text: t }))
        })]
      }),
      node('tbody', {
        children: [node('tr', {
          children: [
            node('td', { children: [node('span', { text: 'Rayan', title: 'Rayan' })] }),
            node('td', { children: [node('span', { text: 'r34813814@gmail.com', title: 'r34813814@gmail.com' })] }),
            node('td', { children: [node('span', { text: 'owner' })] }),
            node('td', { children: [node('span', { text: 'active' })] }),
            node('td', { children: [node('span', { text: 'Current owner' })] })
          ]
        })]
      })
    ]
  });

  const body = node('body', { children: [node('div', { children: [planCard, creditsCard, table] })] });
  const documentElement = node('html', { children: [body] });
  const document = node('root', { children: [documentElement] });
  document.body = body;
  document.documentElement = documentElement;
  return document;
}

// /app/team-dashboard/, captured 27 Nov 2026. Three things changed: the balance
// is a bare number with the label beside it, the members are cards instead of a
// table, and the seat badge is the only n/m pair on the page.
function buildDashboardDom(options = {}) {
  const creditsCard = node('div', {
    attrs: { 'data-team-dashboard-card': 'credits' },
    children: [
      node('div', {
        children: [
          node('h2', { text: 'Free' }),
          node('button', { text: 'Add Credits' }),
          node('button', { text: 'Upgrade' })
        ]
      }),
      node('div', {
        children: [
          node('p', {
            children: [node('span', { text: '396' }), node('span', { text: 'Credits Remaining' })]
          }),
          node('div', {
            attrs: { role: 'progressbar', 'aria-valuenow': '4.95' },
            children: [node('div', {})]
          }),
          node('p', { text: 'Next Refresh: Dec 6, 2026 00:08' })
        ]
      })
    ]
  });

  const walletCard = node('div', {
    attrs: { 'data-team-dashboard-card': 'wallet' },
    children: [
      node('h2', { text: 'Wallet' }),
      node('button', { text: 'Connect Stripe' }),
      node('p', { text: '$0' }),
      node('p', { text: 'No Stripe account linked yet' })
    ]
  });

  const membersCard = node('div', {
    attrs: { 'data-team-dashboard-card': 'members' },
    children: [
      node('h2', { text: 'Members' }),
      // The only n/m pair on the page. Read as a balance it would say 1 credit.
      node('button', { text: '1 / 1 seats' }),
      node('button', { text: 'Invite' }),
      node('div', {
        children: [node('div', {
          attrs: { 'data-team-dashboard-member': 'true' },
          children: [
            node('span', { text: 'NE' }),
            node('div', {
              children: [
                node('div', {
                  children: [
                    // The username's title is not an address.
                    node('span', { text: 'nedaye9495', title: 'nedaye9495' }),
                    node('span', { text: 'Owner' })
                  ]
                }),
                node('p', { text: 'nedaye9495@macsnipe.com', title: 'nedaye9495@macsnipe.com' })
              ]
            }),
            node('span', { text: 'Active' })
          ]
        })]
      })
    ]
  });

  // The usage table under the cards. Its plain numbers must never be mistaken
  // for the balance now that the balance has no "/total" beside it.
  const usage = node('table', {
    children: [
      node('thead', {
        children: [node('tr', {
          children: ['Time', 'User', 'Source', 'Model', 'Memo', 'Credits Used'].map((t) => node('th', { text: t }))
        })]
      }),
      node('tbody', {
        children: [node('tr', {
          children: [
            node('td', { text: '2026-11-14 11:49:51' }),
            node('td', { text: 'nedaye9495' }),
            node('td', { text: 'TTS Task (PVC)' }),
            node('td', { text: 'S2.1 Pro' }),
            node('td', { text: 'TTS generation' }),
            node('td', { text: '278' })
          ]
        })]
      })
    ]
  });

  const cards = [walletCard, membersCard];
  if (options.credits !== false) cards.unshift(creditsCard);
  const body = node('body', { children: [node('div', { children: [...cards, usage] })] });
  const documentElement = node('html', { children: [body] });
  const document = node('root', { children: [documentElement] });
  document.body = body;
  document.documentElement = documentElement;
  return document;
}

function captureSnapshot(layout = 'legacy', options = {}) {
  const sent = [];
  const dashboard = layout === 'dashboard';
  const sandbox = {
    window: {},
    document: dashboard ? buildDashboardDom(options) : buildTeamDom(),
    localStorage: { getItem: (key) => (key === 'active_team_id' ? 'team_a' : null) },
    location: {
      href: dashboard
        ? 'https://fish.audio/app/team-dashboard/#ff-capture'
        : 'https://fish.audio/app/team/#ff-capture'
    },
    chrome: {
      runtime: {
        lastError: undefined,
        sendMessage: (message, cb) => { sent.push(message); if (cb) cb(); }
      }
    },
    MutationObserver: class { observe() {} disconnect() {} },
    setInterval: () => 1,
    clearInterval: () => {},
    setTimeout: () => 1,
    console
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(SNAPSHOT_SRC, sandbox, { filename: 'team-snapshot.js' });
  return sent;
}

test('the legacy Team Settings markup yields email, split balance and the credits-card reset date', () => {
  const sent = captureSnapshot();
  assert.equal(sent.length, 1, 'exactly one snapshot is sent');
  const snap = sent[0];
  assert.equal(snap.action, 'teamSnapshot');
  assert.equal(snap.complete, true);
  assert.equal(snap.teamId, 'team_a');
  assert.equal(snap.email, 'r34813814@gmail.com');
  assert.equal(snap.credits, 246);
  assert.equal(snap.creditsTotal, 8000);
  assert.equal(snap.resetLabel, 'Dec 8, 2026 19:00');
  assert.ok(Number.isFinite(snap.resetAt), 'the reset label parses to a timestamp');
  assert.ok(!/18:00/.test(JSON.stringify(snap)), 'the plan card date must not leak in');
});

test('the new team dashboard yields the member email, the bare balance and its reset date', () => {
  const sent = captureSnapshot('dashboard');
  assert.equal(sent.length, 1, 'exactly one snapshot is sent');
  const snap = sent[0];
  assert.equal(snap.complete, true);
  assert.equal(snap.email, 'nedaye9495@macsnipe.com', 'the member card address, not the username');
  assert.equal(snap.credits, 396, 'the seat badge is not the balance');
  assert.equal(snap.creditsTotal, null, 'no total is invented');
  assert.equal(snap.resetLabel, 'Dec 6, 2026 00:08');
  assert.ok(Number.isFinite(snap.resetAt), 'the reset label parses to a timestamp');
  assert.ok(!/278/.test(JSON.stringify(snap)), 'the usage table number must not leak in');
});

test('a dashboard without a credits card records nothing instead of the seat count', () => {
  // The old document-wide pair scan would have found "1 / 1 seats" and written
  // a 1-credit balance. Nothing is better than something wrong: the worker
  // retries after its cooldown and the panel keeps the last real number.
  const sent = captureSnapshot('dashboard', { credits: false });
  assert.equal(sent.length, 0, 'no snapshot is sent when the balance is unreadable');
});

// ---------------------------------------------------------------------------
// Worker-side ledger
// ---------------------------------------------------------------------------
const SNAP_A = {
  action: 'teamSnapshot', teamId: 'team_a', email: 'a@gmail.com',
  credits: 246, creditsTotal: 8000,
  resetLabel: 'Dec 8, 2026 19:00', resetAt: Date.parse('Dec 8, 2026 19:00'),
  complete: true
};

test('switching accounts adds a row and moves the current marker', async () => {
  const w = createWorker();

  await w.send({ action: 'accountObserved', teamId: 'team_a' });
  await w.send(SNAP_A);

  const first = await w.send({ action: 'accountsGet' });
  assert.equal(first.ledger.currentTeamId, 'team_a');
  assert.equal(Object.keys(first.ledger.accounts).length, 1);
  assert.equal(first.ledger.accounts.team_a.email, 'a@gmail.com');
  assert.equal(first.ledger.accounts.team_a.credits, 246);
  assert.equal(first.ledger.accounts.team_a.resetLabel, 'Dec 8, 2026 19:00');

  await w.send({ action: 'accountObserved', teamId: 'team_b' });
  await w.send({
    action: 'teamSnapshot', teamId: 'team_b', email: 'b@gmail.com',
    credits: 500, creditsTotal: 8000,
    resetLabel: 'Dec 9, 2026 19:00', resetAt: Date.parse('Dec 9, 2026 19:00'),
    complete: true
  });

  const second = await w.send({ action: 'accountsGet' });
  assert.equal(second.ledger.currentTeamId, 'team_b');
  assert.equal(Object.keys(second.ledger.accounts).length, 2);
  assert.equal(second.ledger.accounts.team_a.email, 'a@gmail.com', 'the old row survives');
  assert.equal(second.ledger.accounts.team_b.credits, 500);
  assert.deepEqual(Array.from(second.ledger.accountOrder), ['team_a', 'team_b'], 'the default order follows normalized last-seen timestamps');
});

test('a live balance update lands on the account that reported it', async () => {
  const w = createWorker();
  await w.send({ action: 'accountObserved', teamId: 'team_a' });
  await w.send(SNAP_A);

  w.send({ action: 'creditsUpdate', credits: 199, teamId: 'team_a' });
  await new Promise((resolve) => setTimeout(resolve, 20));

  const res = await w.send({ action: 'accountsGet' });
  assert.equal(res.ledger.accounts.team_a.credits, 199);
});

// v4.16.2: the panel's Credits pill reads cachedCredits, which used to be written
// only when a text-to-speech tab published an API read. A capture from the team
// dashboard therefore left the pill empty until a TTS page was opened.
test('a captured balance fills the panel cache without a text-to-speech tab', async () => {
  const w = createWorker();
  await w.send({ action: 'accountObserved', teamId: 'team_a' });
  await w.send(SNAP_A);
  assert.equal(w.store.cachedCredits, 246, 'the capture is a real balance, so the pill can show it');

  // A snapshot with no balance (the card had not rendered) must not blank it.
  await w.send({ action: 'teamSnapshot', teamId: 'team_a', email: 'a@gmail.com', complete: false });
  assert.equal(w.store.cachedCredits, 246, 'a partial snapshot leaves the cached balance alone');
});

// chrome://extensions showed "Error handling response: TypeError: Cannot read
// properties of undefined (reading 'downloadPrefix') at background.js:147".
// During a reload Chrome calls the storage callback with no result at all.
test('worker startup survives an undefined storage result during a reload', async () => {
  const w = createWorker({ storageGetUndefined: true });
  assert.ok(w.store, 'the worker loaded without throwing');
  const res = await w.send({ action: 'accountsGet' });
  // A failed read must report unavailability, never an empty-but-writable ledger.
  assert.equal(res.ok, false);
});

// ---------------------------------------------------------------------------
// /app/ dashboard probe (v4.10.2)
// ---------------------------------------------------------------------------
function runProbe(pathname, accountImage = null) {
  const sent = [];
  const intervals = [];
  const sandbox = {
    window: { addEventListener: () => {} },
    // The header avatar is the only DOM the probe reads (v4.16.3).
    document: { addEventListener: () => {}, hidden: false, querySelector: () => accountImage },
    location: { pathname },
    localStorage: { getItem: (key) => (key === 'active_team_id' ? 'team_a' : null) },
    chrome: {
      runtime: {
        lastError: undefined,
        sendMessage: (message, cb) => { sent.push(message); if (cb) cb(); }
      }
    },
    setInterval: (fn, ms) => { intervals.push({ fn, ms }); return intervals.length; },
    console
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(PROBE_SRC, sandbox, { filename: 'account-probe.js' });
  sent.intervals = intervals;
  return sent;
}

test('the /app/ dashboard reports its account; TTS reports once; the team pages stay silent', () => {
  const fromRoot = runProbe('/app/');
  assert.equal(fromRoot.length, 1);
  assert.equal(fromRoot[0].action, 'accountObserved');
  assert.equal(fromRoot[0].teamId, 'team_a');
  assert.equal(fromRoot[0].fresh, true, 'the first report of a load asks for a capture');
  // v4.16.2: one early announce on a TTS page, so the capture tab opens before
  // the editor has loaded. content.js owns the repeat pings on that page.
  const fromTts = runProbe('/app/text-to-speech/s2-pro');
  assert.equal(fromTts.length, 1, 'one early announce, not the full 30s loop');
  assert.equal(fromTts[0].teamId, 'team_a');
  assert.equal(runProbe('/app/team/').length, 0, 'team-snapshot.js owns the legacy team page');
  assert.equal(runProbe('/app/team-dashboard/').length, 0, 'team-snapshot.js owns the dashboard');
});

// v4.16.3: a workspace switch in place leaves no storage event in the tab that
// made it, so the header avatar is the only thing that changes at once.
test('an in-place workspace switch is noticed from the account menu avatar', () => {
  let src = 'https://public-platform.r2.fish.audio/avatars/cf5dda4ebb004fecb3501181330f31d1.jpg';
  const img = {
    getAttribute: (name) => (name === 'src' ? src : name === 'alt' ? 'Xyz' : null)
  };
  const sent = runProbe('/app/', img);
  assert.equal(sent.length, 1, 'the page reports on load');

  const watcher = sent.intervals.find((i) => i.ms === 2000);
  assert.ok(watcher, 'the header watcher is installed');

  watcher.fn();
  assert.equal(sent.length, 1, 'the same avatar does not re-report');

  src = 'https://public-platform.r2.fish.audio/avatars/c666bf1e81c3455aacfd63c7cea996b9.jpg';
  watcher.fn();
  assert.equal(sent.length, 2, 'the switch is reported without waiting for the 30s tick');
  assert.equal(sent[1].action, 'accountObserved');
  assert.equal(sent[1].teamId, 'team_a');
  assert.equal(sent[1].fresh, false, 'a switch re-read is a poll, not a page load');
});

// ---------------------------------------------------------------------------
// Data-loss regressions (v4.10.4)
// ---------------------------------------------------------------------------
// Reloading the extension used to wipe every recorded account. Chrome can call
// the storage callback with NO result during a reload; the ledger reader
// normalised that into {} and the next account ping wrote it straight back.
test('a failed storage read during a reload never wipes the ledger', async () => {
  const now = Date.now();
  const w = createWorker({
    storage: {
      ffAccountLedger: {
        version: 1,
        currentTeamId: 'team_a',
        accounts: {
          team_a: { teamId: 'team_a', email: 'a@gmail.com', credits: 246, lastSeen: now },
          team_b: { teamId: 'team_b', email: 'b@gmail.com', credits: 500, lastSeen: now }
        }
      }
    }
  });

  w.state.storageGetUndefined = true;
  const during = await w.send({ action: 'accountsGet' });
  assert.equal(during.ok, false, 'a failed read is not an empty ledger');

  await w.send({ action: 'accountObserved', teamId: 'team_c' });
  w.state.storageGetUndefined = false;

  const after = await w.send({ action: 'accountsGet' });
  assert.equal(after.ok, true);
  assert.equal(Object.keys(after.ledger.accounts).length, 2, 'both original rows survive');
  assert.equal(after.ledger.accounts.team_a.email, 'a@gmail.com');
  assert.equal(after.ledger.accounts.team_b.email, 'b@gmail.com');
});

test('two account pings arriving together keep both rows', async () => {
  const w = createWorker();
  await Promise.all([
    w.send({ action: 'accountObserved', teamId: 'team_a' }),
    w.send({ action: 'accountObserved', teamId: 'team_b' })
  ]);
  const res = await w.send({ action: 'accountsGet' });
  assert.equal(Object.keys(res.ledger.accounts).length, 2);
  assert.ok(res.ledger.accounts.team_a);
  assert.ok(res.ledger.accounts.team_b);
  assert.deepEqual(Array.from(res.ledger.accountOrder), ['team_a', 'team_b']);
});

test('wiped rows are rebuilt from the activity log without duplicating live rows', async () => {
  const now = Date.now();
  const w = createWorker({
    storage: {
      ffAccountLedger: {
        version: 1,
        currentTeamId: 'team_live',
        accounts: {
          team_live: { teamId: 'team_live', email: 'live@gmail.com', credits: 120, lastSeen: now }
        }
      },
      faaLogs: [
        { id: '1', t: now - 1000, lvl: 'info', src: 'accounts', msg: 'Logged live@gmail.com — 120 credits, reset Nov 28, 2026 16:54' },
        { id: '2', t: now - 2000, lvl: 'info', src: 'accounts', msg: 'Logged lost.one@gmail.com — 246 credits, reset Dec 8, 2026 19:00' },
        { id: '3', t: now - 3000, lvl: 'info', src: 'accounts', msg: 'Logged lost.two@gmail.com — 500 credits, reset Dec 9, 2026 19:00' },
        { id: '4', t: now - 4000, lvl: 'info', src: 'run', msg: 'Some unrelated line' }
      ]
    }
  });

  const res = await w.send({ action: 'accountsGet' });
  assert.equal(res.ok, true);
  assert.equal(Object.keys(res.ledger.accounts).length, 3, 'two restored + one live row');
  const restored = Object.values(res.ledger.accounts).find((r) => r.email === 'lost.one@gmail.com');
  assert.equal(restored.credits, 246);
  assert.equal(restored.resetLabel, 'Dec 8, 2026 19:00');
  assert.equal(res.ledger.accounts.team_live.credits, 120, 'the live row is untouched');

  const again = await w.send({ action: 'accountsGet' });
  assert.equal(Object.keys(again.ledger.accounts).length, 3, 'a second read does not duplicate');
});

test('the per-row cross removes an account but never the signed-in one', async () => {
  const w = createWorker();
  await w.send({ action: 'accountObserved', teamId: 'team_a' });
  await w.send(SNAP_A);
  await w.send({ action: 'accountObserved', teamId: 'team_b' });
  await w.send({
    action: 'teamSnapshot', teamId: 'team_b', email: 'b@gmail.com',
    credits: 500, complete: true, resetLabel: 'Dec 9, 2026 19:00',
    resetAt: Date.parse('Dec 9, 2026 19:00')
  });

  // Opening the panel runs the one-shot log repair, which locks it so a
  // deliberate removal is not undone from an old log line.
  await w.send({ action: 'accountsGet' });

  const blocked = await w.send({ action: 'accountsForget', teamId: 'team_b' });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.reason, 'current account');

  const removed = await w.send({ action: 'accountsForget', teamId: 'team_a' });
  assert.equal(removed.ok, true);
  assert.equal(removed.email, 'a@gmail.com');

  const res = await w.send({ action: 'accountsGet' });
  assert.equal(Object.keys(res.ledger.accounts).length, 1);
  assert.ok(!res.ledger.accounts.team_a, 'the removed row stays gone');
  assert.ok(res.ledger.accounts.team_b);
  assert.deepEqual(Array.from(res.ledger.accountOrder), ['team_b'], 'the forgotten account is removed from the saved order');
});

test('a failed storage read does not wipe the activity log', async () => {
  const now = Date.now();
  const w = createWorker({
    storage: { faaLogs: [{ id: 'seed', t: now, lvl: 'info', src: 'run', msg: 'keep me' }] }
  });
  w.state.storageGetUndefined = true;
  await w.send({ action: 'startAutomation', chunks: [] });
  await new Promise((resolve) => setTimeout(resolve, 30));
  w.state.storageGetUndefined = false;

  const res = await w.send({ action: 'getLogs' });
  assert.ok(res.entries.some((e) => e.id === 'seed'), 'existing log entries survive');
});

test('an interrupted capture retries immediately after an extension reload', async () => {
  const now = Date.now();
  const w = createWorker({
    storage: {
      ffAccountLedger: {
        version: 1,
        currentTeamId: 'team_x',
        accounts: {
          team_x: {
            teamId: 'team_x', email: null, credits: 116, lastSeen: now,
            lastAttempt: now - 5000, lastCaptured: null
          }
        }
      }
    }
  });

  // The reload killed the capture tab; onInstalled must clear the attempt so the
  // next account ping does not wait out the retry window.
  w.install();
  await new Promise((resolve) => setTimeout(resolve, 20));

  const res = await w.send({ action: 'accountsGet' });
  assert.equal(res.ledger.accounts.team_x.lastAttempt, null);
});

test('the Check button forces a capture even when a recent one exists', async () => {
  const now = Date.now();
  const w = createWorker({
    storage: {
      ffAccountLedger: {
        version: 1,
        currentTeamId: 'team_a',
        accounts: {
          team_a: {
            teamId: 'team_a', email: 'a@gmail.com', credits: 10,
            lastSeen: now, lastCaptured: now, lastAttempt: now
          }
        }
      }
    }
  });

  // captureDue() is false here (captured a moment ago); the manual path ignores it.
  const res = await w.send({ action: 'accountsCheck' });
  assert.equal(res.ok, true);
  assert.equal(res.teamId, 'team_a');
  assert.equal(w.state.tabsCreated, 1, 'one hidden tab opened');

  const again = await w.send({ action: 'accountsCheck' });
  assert.equal(again.ok, false);
  assert.equal(again.reason, 'already checking');
  assert.equal(w.state.tabsCreated, 1, 'no second tab while one is in flight');
});

test('legacy and malformed saved account orders normalize safely', async () => {
  const now = Date.now();
  const w = createWorker({
    storage: {
      ffAccountLedger: {
        version: 1,
        accounts: {
          team_a: { teamId: 'team_a', lastSeen: now - 100 },
          team_b: { teamId: 'team_b', lastSeen: now },
          team_c: { teamId: 'team_c', lastSeen: now - 200 }
        }
      }
    }
  });
  const legacy = await w.send({ action: 'accountsGet' });
  assert.deepEqual(Array.from(legacy.ledger.accountOrder), ['team_b', 'team_a', 'team_c'], 'legacy ledgers retain recent-first ordering');

  w.store.ffAccountLedger.accountOrder = ['team_c', 'missing', 'team_c'];
  const normalized = await w.send({ action: 'accountsGet' });
  assert.deepEqual(Array.from(normalized.ledger.accountOrder), ['team_c', 'team_b', 'team_a'], 'duplicates and removed IDs are filtered, remaining accounts appended by recency');
});

test('account order persists, appends new accounts, rejects stale orders, and removes forgotten IDs', async () => {
  const now = Date.now();
  const w = createWorker({
    storage: {
      ffAccountLedger: {
        currentTeamId: 'team_c',
        accounts: {
          team_a: { teamId: 'team_a', email: 'same@example.com', lastSeen: now - 200 },
          team_b: { teamId: 'team_b', email: 'same@example.com', lastSeen: now - 100 },
          team_c: { teamId: 'team_c', email: 'current@example.com', lastSeen: now }
        }
      }
    }
  });

  const reordered = await w.send({ action: 'accountsReorder', accountOrder: ['team_a', 'team_c', 'team_b'] });
  assert.equal(reordered.ok, true);
  assert.deepEqual(Array.from(reordered.accountOrder), ['team_a', 'team_c', 'team_b']);
  assert.deepEqual(Array.from(w.store.ffAccountLedger.accountOrder), ['team_a', 'team_c', 'team_b'], 'the order is written to storage');

  const invalid = await w.send({ action: 'accountsReorder', accountOrder: ['team_a', 'team_a', 'team_b'] });
  assert.equal(invalid.ok, false, 'duplicate and omitted team IDs are rejected');
  assert.deepEqual(Array.from(w.store.ffAccountLedger.accountOrder), ['team_a', 'team_c', 'team_b'], 'rejection leaves the saved order untouched');

  await w.send({ action: 'accountObserved', teamId: 'team_d' });
  const withNewAccount = await w.send({ action: 'accountsGet' });
  assert.deepEqual(Array.from(withNewAccount.ledger.accountOrder), ['team_a', 'team_c', 'team_b', 'team_d'], 'newly observed accounts append without disturbing saved positions');

  const removed = await w.send({ action: 'accountsForget', teamId: 'team_b' });
  assert.equal(removed.ok, true);
  const afterRemoval = await w.send({ action: 'accountsGet' });
  assert.deepEqual(Array.from(afterRemoval.ledger.accountOrder), ['team_a', 'team_c', 'team_d'], 'forgotten IDs are removed from the order');
});

// v4.15.1: the list holds 50 accounts, and only the 51st starts trimming.
test('a full 50-account ledger is kept whole', async () => {
  const now = Date.now();
  const accounts = {};
  const accountOrder = [];
  for (let i = 0; i < 50; i++) {
    const id = 'team_' + i;
    accounts[id] = { teamId: id, email: `user${i}@gmail.com`, credits: i, lastSeen: now - i * 1000 };
    accountOrder.push(id);
  }
  const w = createWorker({
    storage: { ffAccountLedger: { currentTeamId: 'team_0', accounts, accountOrder } }
  });
  const res = await w.send({ action: 'accountsGet' });
  assert.equal(res.ok, true);
  assert.equal(Object.keys(res.ledger.accounts).length, 50);
  assert.equal(res.ledger.accounts.team_49.email, 'user49@gmail.com');
  assert.equal(res.ledger.accountOrder.length, 50);
});

test('the 51st account drops the least recently seen row', async () => {
  const accounts = {};
  for (let i = 0; i < 55; i++) {
    const id = 'team_' + i;
    accounts[id] = { teamId: id, email: `user${i}@gmail.com`, lastSeen: i * 1000 };
  }
  const w = createWorker({ storage: { ffAccountLedger: { accounts } } });
  const res = await w.send({ action: 'accountsGet' });
  assert.equal(Object.keys(res.ledger.accounts).length, 50);
  assert.equal(res.ledger.accounts.team_54.email, 'user54@gmail.com', 'the newest row survives');
  assert.equal(res.ledger.accounts.team_0, undefined, 'the five oldest are dropped');
});

test('a captured account becomes the current one, not the first one recorded', async () => {
  const now = Date.now();
  const w = createWorker({
    storage: {
      ffAccountLedger: {
        currentTeamId: 'team_a',
        accounts: {
          team_a: { teamId: 'team_a', email: 'a@gmail.com', credits: 144, lastSeen: now },
          team_b: { teamId: 'team_b', email: 'b@gmail.com', credits: 0, lastSeen: now - 5000 }
        }
      }
    }
  });

  // No accountObserved first: this is the manual Check path, where the Team
  // Settings tab reports the account the user is actually signed into.
  await w.send({
    action: 'teamSnapshot', teamId: 'team_b', email: 'b@gmail.com',
    credits: 8000, creditsTotal: 8000, complete: true,
    resetLabel: 'Dec 22, 2026 18:19', resetAt: Date.parse('Dec 22, 2026 18:19')
  });

  const res = await w.send({ action: 'accountsGet' });
  assert.equal(res.ledger.currentTeamId, 'team_b', 'the green marker follows the captured account');
  assert.equal(res.ledger.accounts.team_b.credits, 8000);
  assert.equal(res.ledger.accounts.team_a.credits, 144, 'the other row is untouched');
});

test('one capture per account per session, even after the 6h window expires', async () => {
  const w = createWorker();
  await w.send({ action: 'accountObserved', teamId: 'team_a' });
  assert.equal(w.state.tabsCreated, 1, 'one capture tab opened');
  await w.send(SNAP_A);
  assert.ok(w.sessionStore['ffAccountCaptured_team_a'] > 0, 'session flag is set');

  // Force the time gate open so only the session flag can stop a second tab.
  w.store.ffAccountLedger.accounts.team_a.lastCaptured = Date.now() - 7 * 60 * 60 * 1000;
  w.store.ffAccountLedger.accounts.team_a.lastAttempt = null;
  await w.send({ action: 'accountObserved', teamId: 'team_a' });
  assert.equal(w.state.tabsCreated, 1, 'no second tab for the same account this session');

  // Switching accounts is a different key, so it still gets its own capture.
  await w.send({ action: 'accountObserved', teamId: 'team_b' });
  assert.equal(w.state.tabsCreated, 2, 'a new account is still captured');
});

// v4.16.4: the once-per-session flag is a poll guard. A page load is the user
// asking, and a refresh that reopened no tab looked broken.
test('a page load captures again even after one this session', async () => {
  const w = createWorker();
  await w.send({ action: 'accountObserved', teamId: 'team_a', fresh: true });
  assert.equal(w.state.tabsCreated, 1, 'the first load opens a capture tab');
  await w.send(SNAP_A);
  assert.ok(w.sessionStore['ffAccountCaptured_team_a'] > 0, 'the session flag is set');

  // A refresh a minute later. The session flag alone would have blocked this.
  const minuteAgo = Date.now() - 60 * 1000;
  w.store.ffAccountLedger.accounts.team_a.lastCaptured = minuteAgo;
  w.store.ffAccountLedger.accounts.team_a.lastAttempt = minuteAgo;
  await w.send({ action: 'accountObserved', teamId: 'team_a', fresh: true });
  assert.equal(w.state.tabsCreated, 2, 'the refresh opens its own capture tab');
  await w.send(SNAP_A);

  // A poll report and a double refresh right after: neither stacks a tab.
  await w.send({ action: 'accountObserved', teamId: 'team_a' });
  assert.equal(w.state.tabsCreated, 2, 'a poll report keeps the gates');
  await w.send({ action: 'accountObserved', teamId: 'team_a', fresh: true });
  assert.equal(w.state.tabsCreated, 2, 'the 5s floor absorbs a double refresh');
});
