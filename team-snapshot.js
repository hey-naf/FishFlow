// Accounts ledger (v4.10.0) — read-only capture of the team dashboard.
//
// The wallet API the worker already calls returns the balance, but not the
// signed-in email or the "Next Refresh" date. Both are rendered by fish.audio's
// React app, so the only honest place to read them is the DOM of that page.
//
// v4.16.1: fish.audio moved the page from /app/team/ to /app/team-dashboard/.
// The new credits card shows a bare balance ("396") with the label beside it
// and no "396 / 8,000" pair, and the members are cards rather than a table.
// Both layouts are read: the data-team-dashboard-* attributes when they are
// there, the 8 Nov 2026 /app/team/ markup as the fallback.
//
// This script never clicks, never writes to the page and never touches the
// network. It waits for the values to appear, sends one snapshot to the worker
// and lets the worker decide whether to close the tab. It runs in the isolated
// world, which is enough: the values are plain text in the rendered DOM.
//
// The tab is normally opened by the worker with active:false, so it is hidden
// while this runs. That is fine for text reads and MutationObserver; it would
// NOT be fine for simulated clicks or popovers, which is why none are used.
(() => {
  'use strict';

  if (window.__ffTeamSnapshotInstalled) return;
  window.__ffTeamSnapshotInstalled = true;

  const MAX_WAIT_MS = 15000;
  const THROTTLE_MS = 400;
  const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;
  const PAIR_RE = /(\d[\d,]*)\s*\/\s*(\d[\d,]*)/;
  // The dashboard balance is a bare number with the label beside it:
  //   <p><span>396</span><span>Credits Remaining</span></p>
  // innerText may or may not put a space between the two spans, so the gap is
  // optional. Anchored on purpose: the card header ("Free", "Add Credits") must
  // not be able to match.
  const BALANCE_LABEL_RE = /^([\d,]+)\s*credits remaining$/i;
  // The legacy page has two spellings for the same line: the desktop span says
  // "Next Credit Refresh" and the narrow-screen span says "Next Refresh". The
  // dashboard keeps the second. The legacy "Current Plan" card says "Next Credle
  // Refresh" — matched too, but never used, because extraction is scoped to the
  // credits card below.
  const REFRESH_RE = /next\s+(?:cred\w*\s+)?refresh|credit\s+reset|credits?\s+refill|next\s+refill/i;
  const DATE_RE = /([A-Z][a-z]{2,8}\.?\s+\d{1,2},?\s+\d{4}(?:\s*,?\s*\d{1,2}:\d{2}(?::\d{2})?\s*(?:AM|PM)?)?)|(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2})?Z?)/;

  function text(el) {
    if (!el) return '';
    const value = el.innerText || el.textContent || '';
    return String(value).replace(/\s+/g, ' ').trim();
  }

  function pairFrom(raw) {
    const m = String(raw || '').match(PAIR_RE);
    if (!m) return { credits: null, creditsTotal: null };
    const credits = parseInt(m[1].replace(/,/g, ''), 10);
    const creditsTotal = parseInt(m[2].replace(/,/g, ''), 10);
    return {
      credits: Number.isFinite(credits) ? credits : null,
      creditsTotal: Number.isFinite(creditsTotal) ? creditsTotal : null
    };
  }

  function readTeamId() {
    try {
      return localStorage.getItem('active_team_id') || localStorage.getItem('active_workspace_id') || null;
    } catch (e) {
      return null;
    }
  }

  function plausible(email) {
    return !!email &&
      !/(support|no-reply|noreply|help|billing)@/i.test(email) &&
      !/@(fish\.audio|example\.com)$/i.test(email);
  }

  // Exact shape, captured from /app/team/ on 8 Nov 2026:
  //   <div class="col-span-2 ...">
  //     <p>Credits Remaining</p>
  //     <div>
  //       <p><span>246</span><span>/8,000</span></p>          <- split balance
  //       <div class="w-full ...">progress bar</div>
  //       <p><span>Next Credit Refresh: Dec 8, 2026 19:00</span>
  //          <span>Next Refresh: Dec 8, 2026 19:00</span></p>  <- responsive pair
  //     </div>
  //   </div>
  // Find the smallest ancestor of the label that carries BOTH the balance and
  // a refresh line. Scoping matters: the "Current Plan" card has its own
  // "Next Credle Refresh: Dec 8, 2026 18:00", a different value that would
  // otherwise be picked at random.
  //
  // v4.16.1: the dashboard card is tagged instead of labelled, so it is taken
  // whole. That scoping is also what keeps the members card's "1 / 1 seats"
  // badge out of the balance search.
  function creditsCard() {
    const tagged = document.querySelector('[data-team-dashboard-card="credits"]');
    if (tagged) return tagged;
    const labels = Array.from(document.querySelectorAll('p, span, div, h2, h3'))
      .filter((el) => /^credits remaining$/i.test(text(el)));
    for (const label of labels) {
      let node = label.parentElement;
      for (let depth = 0; node && depth < 5; depth += 1, node = node.parentElement) {
        const t = text(node);
        if ((PAIR_RE.test(t) || BALANCE_LABEL_RE.test(t)) && REFRESH_RE.test(t)) return node;
      }
    }
    return null;
  }

  // The legacy card keeps the balance in two sibling spans ("246" and
  // "/8,000"); the dashboard shows one number with the label beside it. The
  // pair is tried first because it also yields the total.
  // Fallback for older markup that used title="246/8,000".
  function findCredits(card) {
    const root = card || document;
    for (const el of root.querySelectorAll('[title*="/"]')) {
      const found = pairFrom(el.getAttribute('title'));
      if (found.credits !== null) return found;
    }
    let pair = null;
    for (const el of root.querySelectorAll('p, span, div, td')) {
      const t = text(el);
      if (!PAIR_RE.test(t)) continue;
      // "1 / 1 seats" is a seat count, not a balance, and it is the only other
      // n/m pair on the dashboard. Reading it as credits would record 1.
      if (/seats?/i.test(t)) continue;
      if (!pair || t.length < pair.length) pair = t;
    }
    if (pair) return pairFrom(pair);

    let bare = null;
    for (const el of root.querySelectorAll('p, span, div')) {
      const t = text(el);
      if (!BALANCE_LABEL_RE.test(t)) continue;
      if (!bare || t.length < bare.length) bare = t;
    }
    if (bare) {
      const m = bare.match(BALANCE_LABEL_RE);
      const credits = parseInt(m[1].replace(/,/g, ''), 10);
      // The dashboard does not state the plan total anywhere, so none is
      // invented: the row shows the balance alone.
      return { credits: Number.isFinite(credits) ? credits : null, creditsTotal: null };
    }
    return { credits: null, creditsTotal: null };
  }

  // Keep the raw label as well as the parsed epoch: fish.audio does not state a
  // timezone, so the raw text is the only unambiguous thing we can show back.
  function findReset(card) {
    const root = card || document;
    let best = null;
    for (const el of root.querySelectorAll('p, span, div, td')) {
      const t = text(el);
      if (!REFRESH_RE.test(t) || !DATE_RE.test(t)) continue;
      if (!best || t.length < best.length) best = t;
    }
    if (best) {
      const m = best.match(DATE_RE);
      if (m) return m[0];
    }
    for (const el of root.querySelectorAll('[title]')) {
      const title = el.getAttribute('title') || '';
      if (!/refresh|reset|refill/i.test(title)) continue;
      const m = title.match(DATE_RE);
      if (m) return m[0];
    }
    return null;
  }

  function parseReset(label) {
    if (!label) return null;
    const ms = Date.parse(label);
    return Number.isFinite(ms) ? ms : null;
  }

  // v4.16.1: the dashboard lists members as cards rather than a table:
  //   <div data-team-dashboard-member>
  //     <span title="nedaye9495">nedaye9495</span>          <- username
  //     <p title="nedaye9495@macsnipe.com">nedaye9495@macsnipe.com</p>
  //   </div>
  // The username's title is not an address, so a title only counts when it
  // actually parses as one. The first member is the account this page belongs
  // to, which is the same row the legacy Email column reported.
  function findMemberEmail() {
    const rows = document.querySelectorAll('[data-team-dashboard-member]');
    for (const row of rows) {
      for (const el of row.querySelectorAll('[title]')) {
        const m = (el.getAttribute('title') || '').match(EMAIL_RE);
        if (m && plausible(m[0])) return m[0];
      }
      const m = text(row).match(EMAIL_RE);
      if (m && plausible(m[0])) return m[0];
    }
    return null;
  }

  // Exact shape of the legacy Members table: thead has an "Email" column and
  // each tbody cell carries the address in both its text and a span[title].
  // Prefer that column; fall back to any row with a role/status word, then to
  // the first plausible address on the page.
  function findEmail() {
    const member = findMemberEmail();
    if (member) return member;
    for (const table of document.querySelectorAll('table')) {
      const headers = Array.from(table.querySelectorAll('thead th')).map((h) => text(h).toLowerCase());
      const idx = headers.indexOf('email');
      if (idx < 0) continue;
      for (const row of table.querySelectorAll('tbody tr')) {
        const cells = row.querySelectorAll('td');
        const cell = cells[idx];
        if (!cell) continue;
        const titled = cell.querySelector('[title]');
        if (titled) {
          const m = (titled.getAttribute('title') || '').match(EMAIL_RE);
          if (m && plausible(m[0])) return m[0];
        }
        const m = text(cell).match(EMAIL_RE);
        if (m && plausible(m[0])) return m[0];
      }
    }
    for (const row of document.querySelectorAll('tr, [role="row"], li')) {
      const t = text(row);
      if (!/\b(owner|active|admin|member|pending)\b/i.test(t)) continue;
      const m = t.match(EMAIL_RE);
      if (m && plausible(m[0])) return m[0];
    }
    const m = text(document.body).match(EMAIL_RE);
    return m && plausible(m[0]) ? m[0] : null;
  }

  function collect() {
    const card = creditsCard();
    const credits = findCredits(card);
    const resetLabel = findReset(card);
    return {
      teamId: readTeamId(),
      email: findEmail(),
      credits: credits.credits,
      creditsTotal: credits.creditsTotal,
      resetLabel: resetLabel,
      resetAt: parseReset(resetLabel),
      url: location.href
    };
  }

  let sent = false;
  let observer = null;
  let timer = 0;
  let lastAttempt = 0;

  function stop() {
    if (observer) { observer.disconnect(); observer = null; }
    if (timer) { clearInterval(timer); timer = 0; }
  }

  function send(data, complete) {
    if (sent) return;
    sent = true;
    stop();
    const message = Object.assign({ action: 'teamSnapshot', complete: complete }, data);
    // A partial capture is the case where the real HTML matters. A short excerpt
    // goes into the extension log so the selectors can be corrected without
    // asking for a screenshot or a saved page.
    if (!complete) message.debugText = text(document.body).slice(0, 400);
    try {
      chrome.runtime.sendMessage(message, () => { void chrome.runtime.lastError; });
    } catch (e) { /* worker gone; the next account visit will retry */ }
  }

  function attempt(force) {
    if (sent) return;
    const now = Date.now();
    if (!force && now - lastAttempt < THROTTLE_MS) return;
    lastAttempt = now;

    const data = collect();
    const complete = !!(data.teamId && data.email && data.credits !== null && data.resetLabel);
    if (complete || force) send(data, complete);
  }

  attempt(false);
  observer = new MutationObserver(() => attempt(false));
  observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
  // Timers in a hidden tab are throttled by Chrome, so the observer does the
  // real work and this is only a coarse backstop for a page that stops mutating
  // before the values arrive.
  timer = setInterval(() => attempt(false), 1200);
  setTimeout(() => attempt(true), MAX_WAIT_MS);
})();
