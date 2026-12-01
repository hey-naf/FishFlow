// Account probe for the fish.audio dashboard (v4.10.2).
//
// content.js is injected only on /app/text-to-speech/*, so a session that starts
// on https://fish.audio/app/ never announced its active_team_id and the accounts
// capture never fired. This tiny script covers every /app/* page (the root
// included) and does nothing else: no automation, no DOM scanning beyond one
// header element, no clicks, no network and no token ever leaves the page.
//
// v4.16.2: this runs at document_start, not document_idle. It only reads
// localStorage, so it can announce the account before the SPA has painted; the
// capture tab then opens at the start of the visit instead of after the page
// has finished loading. The 30s tick below still catches a first-ever login,
// where active_team_id is written after hydration.
//
// v4.16.3: the account is also watched in the header. fish.audio keeps one
// element mounted for the signed-in workspace on every /app page:
//   <button data-account-menu-trigger aria-label="Account">
//     ...<img alt="Naf" src=".../avatars/c666bf1e81c3455aacfd63c7cea996b9.jpg">
//   </button>
// Switching workspace in place does not fire a `storage` event in the tab that
// made the change, so the 30s tick was the only thing that would notice it.
// The avatar is checked every couple of seconds and a change re-reads the team
// id at once. Its file name happens to be the team id on the accounts seen so
// far, but it is used only as a change signal — the ledger key stays
// active_team_id, which is what the site and the capture tab agree on.
(() => {
  'use strict';

  if (window.__ffAccountProbeInstalled) return;
  window.__ffAccountProbeInstalled = true;

  const path = location.pathname;
  // Two seconds: the header is re-rendered on a workspace switch, and this is
  // one querySelector, so it is cheap enough to keep running while the tab is
  // visible. Chrome throttles it in a background tab, which is fine.
  const ACCOUNT_SWITCH_POLL_MS = 2000;

  function readTeamId() {
    try {
      return localStorage.getItem('active_team_id') || localStorage.getItem('active_workspace_id') || null;
    } catch (e) {
      return null;
    }
  }

  // `fresh` marks the first report of a page load. The worker treats it as an
  // explicit ask for a new capture (v4.16.4), so a refresh always reopens the
  // dashboard tab even when one was captured earlier this session. Every later
  // report is a poll and keeps the 6h / once-per-session gates.
  function report(fresh) {
    const teamId = readTeamId();
    if (!teamId) return;
    try {
      chrome.runtime.sendMessage({ action: 'accountObserved', teamId, fresh: !!fresh }, () => {
        void chrome.runtime.lastError;
      });
    } catch (e) { /* worker gone during a reload; the next tick retries */ }
  }

  // Identity of the account shown in the top bar. The image source changes when
  // the workspace does; the alt text is the owner's name. An empty string means
  // the header has not rendered (or has no avatar), and then nothing is watched.
  function accountSignature() {
    try {
      const img = document.querySelector('[data-account-menu-trigger] img');
      if (!img) return '';
      return (img.getAttribute('src') || '') + '|' + (img.getAttribute('alt') || '');
    } catch (e) {
      return '';
    }
  }

  // The dashboard reports itself through team-snapshot.js, which owns that page
  // and sends the whole snapshot. Announcing from here as well would be the
  // same account twice from two scripts.
  if (/^\/app\/team(?:-dashboard)?\//.test(path)) return;

  // First report of this page load: this is the one the worker may turn into a
  // capture even if the account was already read earlier this session.
  report(true);

  // A workspace switch in place: the avatar changes, so re-read the team id.
  // This is the only signal a same-tab switch leaves before the next 30s tick.
  let lastSignature = accountSignature();
  setInterval(() => {
    const signature = accountSignature();
    if (!signature || signature === lastSignature) return;
    lastSignature = signature;
    report(false);
  }, ACCOUNT_SWITCH_POLL_MS);

  // TTS pages: the announce above is the early one, and content.js owns the
  // repeat pings on that page (it is the script that also drives it). The
  // avatar watcher still runs there, because content.js only re-reads every 30s.
  if (/^\/app\/text-to-speech\//.test(path)) return;

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) report(false);
  });
  window.addEventListener('storage', () => report(false));
  // A SPA login switch does not always reload the page. Chrome throttles timers
  // in a hidden tab, which is fine: the visible page reports on load and focus.
  setInterval(() => report(false), 30000);
})();
