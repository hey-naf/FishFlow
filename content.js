// Inject CSS to hide Radix dropdown menus during background scans
(function() {
  const style = document.createElement('style');
  style.textContent = `
    html.fish-automator-scanning [data-radix-popper-content-wrapper],
    html.fish-automator-scanning [role="menu"],
    html.fish-automator-scanning [class*="dashboard-user-menu-panel"] {
      opacity: 0 !important;
      pointer-events: none !important;
      transform: scale(0) !important;
      transition: none !important;
    }
  `;
  document.head.appendChild(style);
})();

// Fish Audio selectors
const SELECTORS = {
  textInput: '.tiptap.ProseMirror',
  downloadBtn: 'button[aria-label="Download"]',
  closePopup: 'button[aria-label="Close upgrade dialog"]'
};

// Activity log bridge (v3.6.0). Everything below reports through the background
// worker so page-side events land in the same timeline as panel-side events.
function logEvent(level, source, message, detail) {
  try {
    chrome.runtime.sendMessage({ action: 'logEvent', level, source, message, detail }, () => {
      if (chrome.runtime.lastError) { /* worker asleep; drop quietly */ }
    });
  } catch (e) { /* logging must never break the run it is describing */ }
}
const pageLog = (msg, detail) => logEvent('info', 'page', msg, detail);

// Fire-and-forget messaging to the worker.
//
// A bare sendMessage() with no callback returns a Promise in MV3, and when
// nothing is listening the rejection is unhandled, which Chrome files as
// "Unchecked runtime.lastError: Could not establish connection. Receiving end
// does not exist." That is exactly what happens on a page reload, before the
// worker has woken up, so it is expected rather than a fault. Passing a no-op
// callback that reads lastError marks the error as handled and clears it.
function notifyWorker(message) {
  try {
    chrome.runtime.sendMessage(message, () => { void chrome.runtime.lastError; });
  } catch (e) { /* worker is gone; there is nothing to recover */ }
}

// Ask the worker something and wait for the answer. Unlike notifyWorker this one
// keeps its callback, because the answer decides whether credits get spent.
function requestWorker(message, timeoutMs = 15000) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (v) => { if (!settled) { settled = true; clearTimeout(timer); resolve(v); } };
    const timer = setTimeout(() => done({ ok: false, reason: 'timeout' }), timeoutMs);
    try {
      chrome.runtime.sendMessage(message, (res) => {
        if (chrome.runtime.lastError) { done({ ok: false, reason: 'worker unreachable' }); return; }
        done(res || { ok: false });
      });
    } catch (e) { done({ ok: false, reason: String(e) }); }
  });
}

// ---------------------------------------------------------------------------
// Kill switch: the extension being switched off (v4.6.0)
// ---------------------------------------------------------------------------
// Turning the extension off in chrome://extensions does NOT stop a run. Chrome
// stops the service worker and stops injecting content scripts into future page
// loads, but the script already injected into an open fish.audio tab carries on
// running. Observed in the wild: with the toggle off, the panel closed and nobody
// watching, it kept clicking Generate, kept downloading, and kept spending credits
// for the whole batch.
//
// So the page half of this extension has to notice it has been orphaned. Every
// message helper above deliberately swallows its error, because a sleeping worker
// is normal on page load — which is precisely why nothing stopped the loop. This
// probe reads the error instead of discarding it, and tells the two cases apart:
//
//   "Could not establish connection" -> the worker is asleep, the extension is
//                                       alive. Ignore it, this happens on reload.
//   "Extension context invalidated" -> the extension was switched off. STOP.
//
// A synchronous throw is the same story: the context is gone.
let extensionDisabled = false;
let workerSeenAt = 0;
let workerProbeTimer = null;

const CONTEXT_GONE = /context invalidated|extension manifest|receiver port closed/i;

function stopWorkerProbe() {
  if (workerProbeTimer) { clearInterval(workerProbeTimer); workerProbeTimer = null; }
}

function haltForDisabledExtension(why) {
  if (extensionDisabled) return;
  extensionDisabled = true;
  isStopped = true;
  isPaused = false;
  finishReason = 'extension-disabled';
  stopWorkerProbe();
  try {
    chrome.runtime.sendMessage({
      action: 'logEvent', level: 'error', source: 'page',
      message: `Automation halted on this page: ${why}. Nothing further will be generated.`
    }, () => { void chrome.runtime.lastError; });
  } catch (e) { /* the context we would report through is exactly what is gone */ }
}

function probeWorker() {
  if (extensionDisabled) return false;
  try {
    chrome.runtime.sendMessage({ action: 'contentAlive' }, () => {
      if (chrome.runtime.lastError) {
        const msg = (chrome.runtime.lastError && chrome.runtime.lastError.message) || '';
        if (CONTEXT_GONE.test(msg)) haltForDisabledExtension('the extension was switched off');
        return;
      }
      workerSeenAt = Date.now();
    });
  } catch (e) {
    haltForDisabledExtension('the extension was switched off');
    return false;
  }
  return true;
}

// Second net, for the case where the context dies without an error message. A live
// run talks to the worker several times a second, so a full minute of silence
// means it is never coming back. Generous on purpose: this must never fire while
// the extension is healthy, and a sleeping worker is not the same as a dead one.
function workerGoneForTooLong() {
  return !extensionDisabled && workerSeenAt > 0 && Date.now() - workerSeenAt > 60000;
}

function startWorkerProbe() {
  probeWorker();
  if (workerProbeTimer) return;
  workerProbeTimer = setInterval(() => {
    if (workerGoneForTooLong()) {
      haltForDisabledExtension('the extension stopped responding');
      return;
    }
    probeWorker();
  }, 2000);
}

// Called immediately before anything that spends credits or touches the page.
function ensureWorkerAlive() {
  if (extensionDisabled) return false;
  if (workerGoneForTooLong()) {
    haltForDisabledExtension('the extension stopped responding');
    return false;
  }
  probeWorker();
  return !extensionDisabled;
}

// A unique id for one generation's download(s). Naming used to be positional:
// the worker handed the next filename slot to whichever download event arrived.
// A duplicate event then stole the next chunk's number. The ticket travels with
// the registration and the trimmed blob, so one generation keeps one identity.
let downloadTicketSeq = 0;
function nextDownloadTicket(batchIndex) {
  downloadTicketSeq += 1;
  return 'ff' + Date.now().toString(36) + '-' + downloadTicketSeq.toString(36) +
    '-' + Number(batchIndex).toString(36) + '-' + Math.random().toString(36).slice(2, 7);
}

let chunks = [];
let chunkResults = []; // { status: 'pending'|'completed'|'failed', error?: string }
// One popup-driven retry per chunk. A dialog that interrupted generation has
// already been closed by the time we get here, so the second attempt usually
// succeeds; keeping the cap at one means a genuinely broken page still reports
// the failure instead of looping.
const chunkPopupRetries = new Map();
let currentChunkIndex = 0;
let isPaused = false;
let isStopped = false;
// True from the moment a chunk starts driving the page until it has finished or
// been parked. resumeAutomation refuses to start a second loop while this is set.
//
// Without it, every 10s panel heartbeat that found a suspended batch sent
// resumeAutomation, and that handler called processChunk() unconditionally. A
// chunk already mid-generation got a second, then a third generator racing it on
// the same page: chunk 13 of a 54-chunk batch started three times, the run logged
// 61 starts for 54 chunks, and because every download grabs whatever audio the
// page currently shows, nine files ended up byte-identical under nine names.
let chunkBusy = false;

// A chunk whose file already sits on disk is NOT generated until the user says so
// (v4.12.4). The worker holds the question so the panel can draw it; the answer
// arrives as a tab message, exactly like pause and resume.
let reviewPending = false;
let reviewAnswer = null;

// Queue plumbing (v4.0.0). The service worker owns the queue and tells us which
// batch to run; we only execute and report. chunkIndexAt maps our position in the
// filtered work list back to the batch's own chunk index, so a retried subset
// still renames as 003 / 005 rather than restarting the numbering.
let activeBatchId = null;
let activeRunId = null;
let activeBatchName = '';
let chunkIndexAt = [];
let finishReason = null;
let activeDownloadFilter = 'cleanOnly';
// Per-batch Auto Tag All flag, sent with runBatch. False for every batch queued
// before 4.7.0, and false whenever the toggle is off, which keeps the run
// identical to the pre-4.7.0 behaviour: no request, no wait, no tags.
let autoTagAll = false;

// STRICT voice rule, enforced here too because the page is the last place that can
// stop a wrong-voice render: the tab can navigate (or be on the bare
// /app/text-to-speech/ address) between the panel's check and the Generate click.
// The batch's modelId must be in THIS page's address. Empty means OTHER / legacy
// batch: nothing is enforced.
let activeVoiceModelId = '';

// Returns '' when the page may be used, else a short description of what is wrong.
function voiceProblem() {
  if (!activeVoiceModelId) return '';
  const N = self.FishFlowNarrators;
  if (!N || !N.checkVoiceUrl) return '';
  const v = N.checkVoiceUrl(activeVoiceModelId, location.href);
  if (v.ok) return '';
  return v.reason === 'no-model'
    ? 'the page address has no modelId'
    : `the page is on voice ${v.pageModelId}`;
}

// False (after stopping the batch) when the page is not on the batch's voice. The
// chunk goes back to pending, so nothing is marked done or failed because of it.
function voiceGateOk(batchIndex) {
  const why = voiceProblem();
  if (!why) return true;
  logEvent('error', 'run',
    `Stopped "${activeBatchName}" before generating: ${why}, but the batch needs modelId ${activeVoiceModelId}. Open https://fish.audio/app/text-to-speech/?modelId=${activeVoiceModelId} and run it again.`,
    { url: location.href, expected: activeVoiceModelId });
  isStopped = true;
  isPaused = false;
  finishReason = 'stopped';
  reportChunkStatus(batchIndex, 'pending');
  reportBatchFinished('stopped');
  return false;
}

function reportChunkStatus(index, status, error) {
  try {
    chrome.runtime.sendMessage({
      action: 'queueChunkUpdate', batchId: activeBatchId, runId: activeRunId, index, status, error
    }, () => { if (chrome.runtime.lastError) { /* worker asleep */ } });
  } catch (e) { /* never break the run over a status ping */ }
}

function reportBatchFinished(reason) {
  stopWorkerProbe();
  try {
    chrome.runtime.sendMessage({
      action: 'queueBatchFinished', batchId: activeBatchId, runId: activeRunId, reason: reason || null
    }, () => { if (chrome.runtime.lastError) { /* worker asleep */ } });
  } catch (e) { /* ignore */ }
}


// Helper function to find element by text
function findElementByText(selector, text) {
  const elements = document.querySelectorAll(selector);
  const lowerText = text.toLowerCase();
  for (let el of elements) {
    if (el.textContent.toLowerCase().includes(lowerText)) {
      return el;
    }
  }
  return null;
}

// Simulate click with a full suite of pointer, mouse, and click events for modern UI framework compatibility (React/Vue/Radix)
function simulateClick(element) {
  if (!element) return;
  
  const eventTypes = [
    { type: 'pointerdown', bubbles: true, cancelable: true, pointerId: 1, isPrimary: true },
    { type: 'mousedown', bubbles: true, cancelable: true, button: 0 },
    { type: 'pointerup', bubbles: true, cancelable: true, pointerId: 1, isPrimary: true },
    { type: 'mouseup', bubbles: true, cancelable: true, button: 0 }
  ];
  
  eventTypes.forEach(evtData => {
    try {
      let event;
      if (evtData.type.startsWith('pointer')) {
        event = new PointerEvent(evtData.type, evtData);
      } else {
        event = new MouseEvent(evtData.type, evtData);
      }
      element.dispatchEvent(event);
    } catch (err) {
      console.error(`[Fish Automator] Failed to dispatch ${evtData.type}:`, err);
      logEvent('error', 'page', `Failed to dispatch ${evtData.type}`, String(err && err.message ? err.message : err));
    }
  });

  // Call the native click method once to trigger downloads
  try {
    element.click();
  } catch (e) {
    console.error('[Fish Automator] Standard click failed:', e);
    logEvent('error', 'page', 'Native click() failed', String(e && e.message ? e.message : e));
  }
}

// Find download buttons dynamically and robustly across languages/formats.
//
// cardsOnly is what the chunk loop uses. The TTS player cards are the only place
// a chunk's audio exists; the broad passes below also match the site's own
// "Download" menu items and players from earlier generations, and one click on
// any of those saved an unrelated file under the chunk's name.
function findDownloadButtons(cardsOnly = false) {
  const list = [];
  const cardSelector = '[data-testid="tts-player-card"]';

  // Target exact Fish Audio TTS Player Card download buttons
  document.querySelectorAll(
    `${cardSelector} button[aria-label="Download"], ` +
    `${cardSelector} button[aria-label*="download" i], ` +
    `${cardSelector} button[title*="download" i], ` +
    `${cardSelector} a[aria-label*="download" i]`
  ).forEach(el => {
    if (!list.includes(el)) list.push(el);
  });

  if (cardsOnly) return list;

  const selectors = [
    'button[aria-label*="download" i]',
    'a[aria-label*="download" i]',
    'button[title*="download" i]',
    'a[title*="download" i]',
    'a[download]',
    'button.download',
    'a.download',
    'button[aria-label="Download"]'
  ];
  
  selectors.forEach(sel => {
    document.querySelectorAll(sel).forEach(el => {
      if (!list.includes(el)) list.push(el);
    });
  });

  // Fallback: search all buttons containing SVG with download keywords or text content
  document.querySelectorAll('button, a').forEach(el => {
    if (list.includes(el)) return;
    
    const label = (el.getAttribute('aria-label') || '').toLowerCase();
    const title = (el.getAttribute('title') || '').toLowerCase();
    const text = (el.textContent || '').toLowerCase();
    
    if (label.includes('download') || title.includes('download') || text.includes('download')) {
      list.push(el);
      return;
    }

    const svgs = el.querySelectorAll('svg');
    for (let svg of svgs) {
      const svgHtml = svg.innerHTML.toLowerCase();
      if (svgHtml.includes('download') || svgHtml.includes('arrow-down') || svgHtml.includes('arrowdown') || svgHtml.includes('lucide-download')) {
        list.push(el);
        break;
      }
    }
  });

  return list;
}

// Find editor element dynamically matching TipTap ProseMirror
function findEditor() {
  return document.querySelector('.tiptap.ProseMirror') || 
         document.querySelector('.ProseMirror') ||
         document.querySelector('[contenteditable="true"][role="textbox"]') ||
         document.querySelector('[contenteditable="true"]') ||
         document.querySelector('textarea');
}

// Completely clear the text editor of any existing pre-pasted text
function clearEditor() {
  const editor = findEditor();
  if (!editor) return;

  editor.focus();

  if (editor.tagName === 'TEXTAREA') {
    editor.value = '';
    editor.dispatchEvent(new Event('input', { bubbles: true }));
    editor.dispatchEvent(new Event('change', { bubbles: true }));
    return;
  }

  try {
    const sel = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(editor);
    sel.removeAllRanges();
    sel.addRange(range);
    document.execCommand('delete', false, null);
  } catch (e) {}

  editor.innerHTML = '';
  
  const events = [
    new Event('focus', { bubbles: true }),
    new InputEvent('beforeinput', { bubbles: true, cancelable: true, inputType: 'deleteContentBackward' }),
    new InputEvent('input', { bubbles: true, cancelable: true, inputType: 'deleteContentBackward' }),
    new Event('change', { bubbles: true })
  ];
  events.forEach(evt => editor.dispatchEvent(evt));
}

function escapeHtml(text) {
  if (!text) return '';
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

// Fill text into the editor using clean DOM wiping and InputEvent dispatches
function fillText(text) {
  clearEditor();

  const editor = findEditor();
  if (!editor) {
    throw new Error('Text input editor not found. Please make sure you are on the fish.audio text-to-speech generation page.');
  }
  
  editor.focus();

  if (editor.tagName === 'TEXTAREA') {
    editor.value = text;
    editor.dispatchEvent(new Event('input', { bubbles: true }));
    editor.dispatchEvent(new Event('change', { bubbles: true }));
    return;
  }

  editor.innerHTML = `<p>${escapeHtml(text)}</p>`;
  
  editor.querySelectorAll('.is-empty, .is-editor-empty').forEach(el => {
    el.classList.remove('is-empty', 'is-editor-empty');
  });

  // Dispatch full event sequence to force React/TipTap update
  const events = [
    new Event('focus', { bubbles: true }),
    new InputEvent('beforeinput', { bubbles: true, cancelable: true, inputType: 'insertText', data: text }),
    new InputEvent('input', { bubbles: true, cancelable: true, inputType: 'insertText', data: text }),
    new Event('change', { bubbles: true })
  ];

  events.forEach(evt => editor.dispatchEvent(evt));
}

// True between sending a Generate click and the download button appearing.
// fish.audio streams the audio straight back on the same POST /task, so a second
// click while this is set bills a second generation for the same chunk and
// doubles the load on their backend. See the 500s in the failure HAR.
let generationInFlight = false;

// Click generate button matching "Generate Speech" or "Generate"
function clickGenerate() {
  if (generationInFlight) {
    logEvent('warn', 'page', 'Generate already in flight, ignoring duplicate click');
    return false;
  }

  let btn = findElementByText('button', 'Generate Speech') || 
            findElementByText('button', 'Generate') || 
            findElementByText('button', 'Synthesize') ||
            findElementByText('button', 'Create') ||
            document.querySelector('button[type="submit"]') ||
            document.querySelector('.generate-button');
            
  if (!btn) {
    btn = findElementByText('[role="button"]', 'Generate Speech') ||
          findElementByText('[role="button"]', 'Generate') ||
          findElementByText('[role="button"]', 'Synthesize') ||
          findElementByText('[role="button"]', 'Create');
  }
  
  if (!btn) {
    throw new Error('Generate button not found');
  }
  simulateClick(btn);
  generationInFlight = true;
  return true;
}

// True only when the element is actually rendered and on screen. fish.audio keeps
// pricing and upgrade markup parked in the DOM, so a bare querySelector hit is not
// evidence that a dialog is in the way.
function isActuallyVisible(el) {
  if (!el || !el.isConnected) return false;
  if (el.getClientRects().length === 0) return false;
  const style = getComputedStyle(el);
  if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return false;
  if (parseFloat(style.opacity) === 0) return false;
  const rect = el.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

// ---------------------------------------------------------------------------
// Upgrade dialog auto-dismiss (v4.19.0)
// ---------------------------------------------------------------------------
// fish.audio throws this Radix dialog up at unpredictable points around a
// generation. The chunk loop only looks for a dialog while it waits on a
// download and immediately before clicking Generate, so a modal that lands
// outside those two windows just sits there and swallows the next click.
//
// Two shapes ship from fish.audio:
//   1. "Choose your plan" upgrade dialog — X has aria-label="Close upgrade dialog".
//   2. "Choose a plan that's right for you" pricing dialog — X has no aria-label,
//      only an <span class="sr-only">Close</span> inside it.
// Both are matched by their own close control AND an open dialog wrapper, so
// "Start Free Trial", plan radios and unrelated modals are never clicked.
// Closing the dialog does not touch credit accounting: a real 402
// OUT_OF_CREDITS still latches and stops the run.
const upgradeDismissCooldown = new WeakMap();
let upgradeDismissQueued = false;

function dialogIsOpen(dialog) {
  if (!dialog) return false;
  const state = dialog.getAttribute('data-state');
  return !state || state === 'open';
}

function closeControlIs(btn, label) {
  if (!btn || !isActuallyVisible(btn)) return false;
  const aria = (btn.getAttribute('aria-label') || '').trim().toLowerCase();
  if (aria) return aria === label;
  const sr = btn.querySelector('.sr-only');
  const srText = sr ? (sr.textContent || '').trim().toLowerCase() : '';
  return !!srText && srText === label;
}

function findOpenUpgradeDialog() {
  // Shape 1: the dedicated upgrade dialog's labelled X.
  for (const btn of document.querySelectorAll(SELECTORS.closePopup)) {
    if (!closeControlIs(btn, 'close upgrade dialog')) continue;
    const dialog = btn.closest('[role="dialog"]');
    if (!dialogIsOpen(dialog)) continue;
    return { btn, dialog };
  }

  // Shape 2: the full pricing dialog. Its heading is the accessible title
  // (aria-labelledby); the other h2s inside are just Plus/Pro/Enterprise cards.
  for (const dialog of document.querySelectorAll('[role="dialog"][data-state="open"]')) {
    const labelledBy = dialog.getAttribute('aria-labelledby');
    let titleEl = labelledBy ? document.getElementById(labelledBy) : null;
    if (!titleEl && dialog.querySelector) titleEl = dialog.querySelector('h2');
    const title = titleEl ? (titleEl.textContent || '').trim() : '';
    if (!/choose a plan/i.test(title)) continue;
    for (const btn of dialog.querySelectorAll('button')) {
      if (!closeControlIs(btn, 'close')) continue;
      return { btn, dialog };
    }
  }
  return null;
}

function dismissUpgradeDialog() {
  if (extensionDisabled) return false;
  const found = findOpenUpgradeDialog();
  if (!found) return false;
  // A React commit can fire several mutations while the same dialog is open.
  // One click per dialog instance is enough; retry after cooldown if it reopens.
  const now = Date.now();
  if (now - (upgradeDismissCooldown.get(found.dialog) || 0) < 400) return false;
  upgradeDismissCooldown.set(found.dialog, now);
  try {
    found.btn.click();
    logEvent('info', 'page', 'Dismissed fish.audio upgrade dialog');
    return true;
  } catch (e) {
    logEvent('error', 'page', 'Upgrade dialog dismiss failed', String(e && e.message ? e.message : e));
    return false;
  }
}

function scheduleUpgradeDismiss() {
  if (upgradeDismissQueued) return;
  upgradeDismissQueued = true;
  // Let the page finish mounting the dialog before looking for its button.
  setTimeout(() => {
    upgradeDismissQueued = false;
    dismissUpgradeDialog();
  }, 60);
}

// Check if popup is open (dialog/modal/upgrade screen)
// Deliberately narrow. The previous version matched any [role="dialog"] and any
// element whose class name merely contained "pricing", and it ignored the word
// "Upgrade" in hidden page text. On fish.audio all three match during an ordinary
// run, so this returned true mid-generation, closed a dropdown that was not even
// open, and re-clicked Generate -- generating every chunk twice.
function isPopupOpen() {
  const blockingSelectors = [
    SELECTORS.closePopup,
    'button[aria-label="Close upgrade dialog"]',
    '[role="dialog"][aria-modal="true"]',
    '[class*="upgrade-modal"]',
    '[class*="pricing-modal"]',
    '[class*="upgrade-dialog"]'
  ];
  for (const sel of blockingSelectors) {
    for (const el of document.querySelectorAll(sel)) {
      if (isActuallyVisible(el)) return true;
    }
  }
  return false;
}

// Replicate the user pressing Escape. Extensions cannot generate trusted OS
// key events, but the page's own dialog handlers listen for a normal keydown and
// fish.audio dismisses its modals on Escape, so a synthetic pair on the focused
// element (and the document/window as a backstop) is what closes a dialog whose
// close button has no recognisable label.
function pressEscape() {
  const init = {
    key: 'Escape', code: 'Escape', keyCode: 27, which: 27,
    bubbles: true, cancelable: true, composed: true
  };
  const dialog = document.querySelector('[role="dialog"][aria-modal="true"], [data-state="open"][role="dialog"]');
  const targets = [
    document.activeElement,
    dialog,
    document.body,
    document,
    window
  ];
  const seen = new Set();
  for (const target of targets) {
    if (!target || seen.has(target)) continue;
    seen.add(target);
    try {
      target.dispatchEvent(new KeyboardEvent('keydown', init));
      target.dispatchEvent(new KeyboardEvent('keyup', init));
    } catch (e) { /* constructor unsupported; the click fallbacks below remain */ }
  }
}

// Close popup with multiple fallback approaches. Either known upgrade/pricing
// dialog gets its own X clicked first (v4.19.0/v4.19.1): Escape alone was not
// reliable there. Escape remains the fallback for every other dialog.
function closePopup() {
  const target = findOpenUpgradeDialog();
  if (target) {
    target.btn.click();
    return true;
  }
  pressEscape();

  const closeSelectors = [
    SELECTORS.closePopup,
    'button[aria-label="Close"]',
    'button[aria-label="close"]',
    '[data-dismiss="modal"]',
    '.modal-close',
    '.close-button'
  ];
  for (const sel of closeSelectors) {
    const btn = document.querySelector(sel);
    if (btn && isActuallyVisible(btn)) {
      btn.click();
      return true;
    }
  }
  // Fallback: try to find any close-like button in a dialog/modal
  const allBtns = document.querySelectorAll('button, [role="button"]');
  for (const btn of allBtns) {
    if (!isActuallyVisible(btn)) continue;
    const text = (btn.textContent || '').trim();
    const ariaLabel = (btn.getAttribute('aria-label') || '').toLowerCase();
    if (text === 'Close' || text === '✕' || text === '×' || text === 'X' || ariaLabel === 'close' || ariaLabel === 'close dialog') {
      btn.click();
      return true;
    }
  }
  // Escape was already dispatched above, so something was attempted even when
  // no close button matched.
  return true;
}

// Broader than isPopupOpen on purpose. This runs only when a chunk has already
// failed, so a false positive costs one retry, while a false negative is exactly
// the popup that used to leave a chunk failed with "timed out after 30 seconds".
function hasVisibleDialog() {
  const candidates = document.querySelectorAll(
    '[role="dialog"], [aria-modal="true"], [data-radix-popper-content-wrapper], [class*="modal"], [class*="dialog"]'
  );
  for (const el of candidates) {
    if (!isActuallyVisible(el)) continue;
    const rect = el.getBoundingClientRect();
    if (rect.width < 120 || rect.height < 60) continue;
    const style = getComputedStyle(el);
    if (style.position === 'fixed' || style.position === 'absolute') return true;
  }
  return false;
}

// Extract credits balance directly from DOM elements or popovers
function extractCreditsFromDOM() {
  try {
    // A. Search by title attribute (e.g. title="8,000/8,000")
    const titledEls = document.querySelectorAll('[title*="/"]');
    for (let el of titledEls) {
      const title = el.getAttribute('title') || '';
      const m = title.match(/(\d+[\d,]*)\s*\/\s*\d+[\d,]*/);
      if (m) {
        const parent = el.parentElement;
        const pText = (parent ? parent.textContent : '').toLowerCase();
        const gpText = (parent && parent.parentElement ? parent.parentElement.textContent : '').toLowerCase();
        if (pText.includes('credit') || pText.includes('remaining') || gpText.includes('credit') || gpText.includes('remaining')) {
          return parseInt(m[1].replace(/,/g, ''), 10);
        }
      }
    }

    // B. Search elements containing "Credits Remaining"
    const allNodes = document.querySelectorAll('div, p, span, [data-radix-popper-content-wrapper]');
    for (let el of allNodes) {
      const text = (el.textContent || '').trim();
      if (text.toLowerCase().includes('credits remaining')) {
        const match = text.match(/(\d+[\d,]*)(?:\s*\/\s*\d+[\d,]*)?\s*Credits\s+Remaining/i) ||
                      text.match(/Credits\s+Remaining\s*:?\s*(\d+[\d,]*)/i);
        if (match) {
          return parseInt(match[1].replace(/,/g, ''), 10);
        }
      }
    }

    // C. Direct query for team switcher spans
    const dashboardSpans = document.querySelectorAll('[class*="team-switcher"] span, [class*="dashboard-user-menu"] span, span[class*="font-medium"]');
    for (let span of dashboardSpans) {
      const text = (span.textContent || '').trim();
      const title = span.getAttribute('title') || '';
      const match = text.match(/(\d+[\d,]*)\s*\/\s*\d+[\d,]*/) || title.match(/(\d+[\d,]*)\s*\/\s*\d+[\d,]*/);
      if (match) {
        const parent = span.parentElement;
        const pText = (parent ? parent.textContent : '').toLowerCase();
        if (pText.includes('credit') || pText.includes('remaining')) {
          return parseInt(match[1].replace(/,/g, ''), 10);
        }
      }
    }
  } catch (err) {
    console.error('[Fish Automator] Error in extractCreditsFromDOM:', err);
    logEvent('error', 'page', 'extractCreditsFromDOM threw', String(err && err.message ? err.message : err));
  }
  return null;
}

let lastDetectedCredits = null;

// ---------------------------------------------------------------------------
// Credits: API first, DOM as fallback (v3.4.0)
// The DOM path has to physically open the team dropdown and click around to read
// the balance, which is fragile and moves the user's pointer. The API returns
// the same number in one clean GET, so it is now tried first. Every DOM routine
// is kept intact as a fallback for when the API is unreachable or logged out.
// ---------------------------------------------------------------------------
const API_CREDITS_MIN_INTERVAL_MS = 6000;
let lastApiCreditsAttempt = 0;
let lastApiCreditsValue = null;
let apiCreditsUnavailable = false;

function readSessionCredentials() {
  try {
    return {
      token: localStorage.getItem('token'),
      teamId: localStorage.getItem('active_team_id') || localStorage.getItem('active_workspace_id')
    };
  } catch (e) {
    return { token: null, teamId: null };
  }
}

// ---------------------------------------------------------------------------
// Accounts ledger (v4.10.0)
// active_team_id is the stable id of the signed-in workspace and changes when
// the user switches Google accounts. Announcing it here is all this page has to
// do: the worker owns the ledger, decides whether a capture is due, and opens
// the hidden team dashboard tab. The token is deliberately NOT sent.
// ---------------------------------------------------------------------------
function reportObservedAccount() {
  try {
    const { teamId } = readSessionCredentials();
    if (!teamId) return;
    notifyWorker({ action: 'accountObserved', teamId });
  } catch (e) { /* localStorage blocked; the ledger simply waits */ }
}

reportObservedAccount();
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) reportObservedAccount();
});
window.addEventListener('storage', () => reportObservedAccount());
// A SPA login switch does not always reload the page or fire a storage event.
// One quiet check every 30s is the backstop; Chrome may throttle it to a minute
// in a hidden tab, which is still far faster than an account switch.
setInterval(reportObservedAccount, 30000);

// The model version the page is actually generating with. page-hook.js publishes
// it from the last /tts-draft or /task body it saw, because Auto Tag All has to
// ask /enhance/text for tags for THAT model, not for a hardcoded guess. Before
// the first draft save of a session there is nothing to read yet, so fall back
// to the version fish.audio defaults to.
const DEFAULT_TTS_VERSION = 's2.1-pro';
function readTtsVersion() {
  try {
    const v = document.documentElement.getAttribute('data-faa-tts-version');
    if (v) return v;
  } catch (e) { /* attribute is a nicety, never fatal */ }
  return DEFAULT_TTS_VERSION;
}

// Ask the worker to run fish.audio's own /enhance/text on one chunk. Resolves,
// never rejects: a chunk that cannot be tagged is still worth generating, so the
// caller gets the reason and carries on with the original text.
//
// The 20s ceiling exists because a hung request must not stall a batch that has
// dozens of chunks left. Observed latency for this call is 2-3s.
function tagChunkText(text) {
  const { token, teamId } = readSessionCredentials();
  if (!token || !teamId) {
    return Promise.resolve({ ok: false, reason: 'no session token on this page' });
  }

  return new Promise((resolve) => {
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => done({ ok: false, reason: 'timed out after 20s' }), 20000);

    try {
      chrome.runtime.sendMessage(
        { action: 'enhanceTextFromApi', token, teamId, text, version: readTtsVersion() },
        (res) => {
          if (chrome.runtime.lastError) {
            return done({ ok: false, reason: chrome.runtime.lastError.message || 'worker unavailable' });
          }
          if (!res || !res.ok) return done({ ok: false, reason: (res && res.reason) || 'no response' });
          done({ ok: true, text: res.text });
        }
      );
    } catch (e) {
      done({ ok: false, reason: String(e && e.message ? e.message : e) });
    }
  });
}

// Ask the service worker for the balance. Throttled so the 1.5s generation poll
// cannot turn into a request storm. Resolves to a number, or null if unavailable.
function fetchCreditsViaApi(force = false) {
  const now = Date.now();
  if (!force && !lastApiCreditsAttempt) lastApiCreditsAttempt = now - API_CREDITS_MIN_INTERVAL_MS;
  if (!force && (now - lastApiCreditsAttempt) < API_CREDITS_MIN_INTERVAL_MS) {
    return Promise.resolve(lastApiCreditsValue);
  }
  if (apiCreditsUnavailable && !force) return Promise.resolve(null);

  const { token, teamId } = readSessionCredentials();
  if (!token || !teamId) {
    apiCreditsUnavailable = true;
    return Promise.resolve(null);
  }

  lastApiCreditsAttempt = now;

  return new Promise((resolve) => {
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };

    // Never let a hung request stall the generation loop.
    const timer = setTimeout(() => done(lastApiCreditsValue), 4000);

    try {
      chrome.runtime.sendMessage({ action: 'getCreditsFromApi', token, teamId }, (res) => {
        clearTimeout(timer);
        if (chrome.runtime.lastError || !res || !res.ok) {
          if (chrome.runtime.lastError) {
            // The service worker was asleep or still starting, so the very first
            // message can bounce. That is transient, not a real failure, so try
            // once more before letting the caller fall back to the DOM.
            setTimeout(() => {
              try {
                chrome.runtime.sendMessage({ action: 'getCreditsFromApi', token, teamId }, (retryRes) => {
                  if (retryRes && retryRes.ok) {
                    lastApiCreditsValue = retryRes.credits;
                    done(retryRes.credits);
                  } else {
                    done(lastApiCreditsValue);
                  }
                });
              } catch (e) {
                done(lastApiCreditsValue);
              }
            }, 600);
            return;
          }
          return done(lastApiCreditsValue);
        }
        apiCreditsUnavailable = false;
        lastApiCreditsValue = res.credits;
        done(res.credits);
      });
    } catch (e) {
      clearTimeout(timer);
      done(lastApiCreditsValue);
    }
  });
}

function publishCredits(credits, source) {
  if (credits === null || credits === undefined) return false;
  const n = parseInt(credits, 10);
  if (Number.isNaN(n)) return false;
  if (n === lastDetectedCredits) return false;
  lastDetectedCredits = n;
  console.log(`[Fish Automator] Credits ${n} (via ${source})`);
  logEvent('info', 'credits', `Balance ${n} credits`, { via: source });
  // The worker attributes this balance to a specific account. Passing the team
  // id means a second TTS tab signed into another login cannot overwrite the
  // first account's row.
  notifyWorker({ action: 'creditsUpdate', credits: n, teamId: readSessionCredentials().teamId });
  return true;
}

// Credits are only watched while someone can use the answer: the side panel is
// open, or a batch is running. Otherwise a fish.audio tab left open (or just
// loaded) was polling the wallet API for nobody. The worker owns that decision.
// `force` bypasses it for requests that come from the panel itself.
let creditMonitorOn = false;

function checkCreditsIfWatched(isSecondAttempt = false) {
  try {
    chrome.runtime.sendMessage({ action: 'creditMonitorAllowed' }, (res) => {
      if (chrome.runtime.lastError) return;
      creditMonitorOn = !!(res && res.allowed);
      if (creditMonitorOn) checkCredits(isSecondAttempt);
    });
  } catch (e) { /* worker gone; nothing to watch for */ }
}

// Check and update credits balance
// Only the newest check may publish. Two checks can overlap (the chunk-end one
// and a forced one from the panel); an older reply landing last used to push the
// meter back to a balance from before the latest debit.
let creditCheckSeq = 0;

function checkCredits(isSecondAttempt = false) {
  const seq = ++creditCheckSeq;
  // 1. Preferred: the official API.
  fetchCreditsViaApi().then((credits) => {
    if (seq !== creditCheckSeq) return;
    if (credits !== null && credits !== undefined) {
      publishCredits(credits, 'api');
      return;
    }
    // 2. Fallback: whatever the DOM can tell us without clicking.
    const domCredits = extractCreditsFromDOM();
    if (domCredits !== null) {
      publishCredits(domCredits, 'dom');
      return;
    }
    // 3. Last resort: open the team dropdown and read it.
    if (!isSecondAttempt) autoScanCredits();
  });

  return true;
}


// Simulates user mouse/pointer sequence to satisfy React/Radix listeners for credits switcher
function simulateDropdownClick(el) {
  if (!el) return;
  try {
    const opts = { bubbles: true, cancelable: true, view: window, button: 0, buttons: 1 };
    el.dispatchEvent(new PointerEvent('pointerdown', opts));
    el.dispatchEvent(new MouseEvent('mousedown', opts));
    el.dispatchEvent(new PointerEvent('pointerup', opts));
    el.dispatchEvent(new MouseEvent('mouseup', opts));
    el.click();
  } catch (err) {
    console.error('[Fish Automator] Error simulating click events:', err);
    logEvent('error', 'page', 'simulateDropdownClick threw', String(err && err.message ? err.message : err));
  }
}

// Helper to locate the team/profile avatar dropdown trigger in topbar
function getProfileTrigger() {
  // 1. If menu content is present in DOM, get its exact linked trigger via aria-labelledby or aria-controls
  const openMenu = document.querySelector('[data-radix-menu-content], [data-radix-popper-content-wrapper] [role="menu"]');
  if (openMenu) {
    const triggerId = openMenu.getAttribute('aria-labelledby');
    if (triggerId) {
      const triggerEl = document.getElementById(triggerId);
      if (triggerEl) return triggerEl;
    }
    const menuId = openMenu.id;
    if (menuId) {
      const triggerEl = document.querySelector(`[aria-controls="${menuId}"]`);
      if (triggerEl) return triggerEl;
    }
  }

  // 2. Look for topbar element containing text "My Team", "Team", or "Free" near top of viewport (< 120px)
  const candidateElements = document.querySelectorAll('header *, nav *, [class*="header"] *, [class*="topbar"] *, button, div');
  for (let el of candidateElements) {
    if (el.closest('[data-radix-popper-content-wrapper], [role="menu"]')) continue;

    const text = (el.textContent || '').trim();
    if (text === 'My Team' || text === 'Free' || (text.includes('My Team') && text.length < 35)) {
      let current = el;
      while (current && current !== document.body) {
        if (current.closest('[data-radix-popper-content-wrapper], [role="menu"]')) break;
        const rect = current.getBoundingClientRect();
        if (rect.top >= 0 && rect.top < 120 && rect.height > 15 && rect.width > 15) {
          if (current.tagName === 'BUTTON' || current.getAttribute('role') === 'button' || current.className.includes('cursor') || current.className.includes('items-center') || current.hasAttribute('data-state')) {
            return current;
          }
        }
        current = current.parentElement;
      }
    }
  }

  // 3. Avatar img based lookup in topbar
  const avatarImgs = document.querySelectorAll('img[src*="avatars"], img[src*="avatar"], img[class*="avatar"], img[src*="user"], img[src*="lh3.googleusercontent"]');
  for (let img of avatarImgs) {
    if (img.closest('[data-radix-popper-content-wrapper], [role="menu"]')) continue;
    let parent = img.parentElement;
    while (parent && parent !== document.body) {
      const rect = parent.getBoundingClientRect();
      if (rect.top >= 0 && rect.top < 120) {
        return parent;
      }
      parent = parent.parentElement;
    }
  }

  // 4. Fallback: Radix triggers in top bar (Y < 120px) outside of popper menus
  const radixTriggers = document.querySelectorAll('[data-state], [aria-haspopup], [id^="radix-"]');
  for (let el of radixTriggers) {
    if (el.closest('[data-radix-popper-content-wrapper], [role="menu"]')) continue;
    const rect = el.getBoundingClientRect();
    if (rect.top >= 0 && rect.top < 120 && rect.right > (window.innerWidth / 3)) {
      return el;
    }
  }

  return null;
}

// Automatically click and scan credits from page dropdown
function autoScanCredits() {
  try {
    const directCredits = extractCreditsFromDOM();
    if (directCredits !== null) {
      publishCredits(directCredits, 'dom-scan');
      return;
    }

    const trigger = getProfileTrigger();
    if (!trigger) {
      console.log('[Fish Automator] Profile trigger button not found for autoScan');
      logEvent('warn', 'page', 'Team dropdown trigger not found for credit scan');
      return;
    }

    console.log('[Fish Automator] Triggering background scan of credits...');
    logEvent('info', 'page', 'Opening team dropdown to read credits (DOM fallback)');
    
    // Inject class to hide dropdown popup visually
    document.documentElement.classList.add('fish-automator-scanning');
    
    simulateDropdownClick(trigger); // Open menu via simulated mousedown sequences

    // Wait 350ms for menu to render, scan, and close
    setTimeout(() => {
      const credits = extractCreditsFromDOM();
      if (credits !== null) {
        publishCredits(credits, 'dropdown-scan');
      }
      
      // Close it by clicking the trigger again
      simulateDropdownClick(trigger);
      
      // Clean up scanning class after menu completes closing animation
      setTimeout(() => {
        document.documentElement.classList.remove('fish-automator-scanning');
      }, 100);
    }, 350);
  } catch (e) {
    console.error('[Fish Automator] Error in autoScanCredits:', e);
    logEvent('error', 'page', 'autoScanCredits threw', String(e && e.message ? e.message : e));
    document.documentElement.classList.remove('fish-automator-scanning');
  }
}

// Auto-scan credits on content script load after a brief hydration delay
setTimeout(() => {
  checkCreditsIfWatched(false);
}, 1500);

// Monitor DOM changes to automatically pick up credits shown without the API
const observer = new MutationObserver(() => {
  // Any DOM change can be the start of the upgrade dialog. The scheduled check
  // is cheap and coalesced, so a busy page does not queue one check per node.
  scheduleUpgradeDismiss();
  if (apiCreditsUnavailable && creditMonitorOn) {
    const credits = extractCreditsFromDOM();
    if (credits !== null) publishCredits(credits, 'observer');
  }
});
observer.observe(document.body, { childList: true, subtree: true, characterData: true });
// Also cover a dialog that was already open when this content script loaded.
scheduleUpgradeDismiss();

// Check for actual generation errors (not plan/upgrade popups)
// Out-of-credits is a LATCH, not a moment. fish.audio answers the generation
// POST with HTTP 402 and {"code":"OUT_OF_CREDITS"}, shows a toast and throws up
// an upgrade modal. Toasts auto-dismiss, so once we have seen it we remember it
// for the rest of the batch. A dismissed toast must never let the run limp on.
let outOfCreditsLatched = false;

function latchOutOfCredits(where) {
  if (!outOfCreditsLatched) {
    outOfCreditsLatched = true;
    logEvent('error', 'credits', 'Out of credits detected on the page (402 OUT_OF_CREDITS)', { where });
  }
  try {
    notifyWorker({ action: 'creditsUpdate', credits: 0 });
  } catch (e) { /* ignore */ }
  return new Error('Out of credits');
}

function checkPageErrorMessages() {
  if (outOfCreditsLatched) throw new Error('Out of credits');

  // 1. Active toasts and notification elements.
  const toastElements = document.querySelectorAll('[data-sonner-toast], [role="alert"], [class*="toast"], [class*="notification"]');
  for (const toast of toastElements) {
    const text = (toast.textContent || '').trim().toLowerCase();
    if (text.includes('out of credits') || text.includes('insufficient credits') || text.includes('no credits')) {
      throw latchOutOfCredits('toast');
    }
  }

  const bodyText = document.body.innerText || '';
  const lowercaseText = bodyText.toLowerCase();

  // 2. The upgrade modal fish.audio opens when the balance runs dry.
  if (lowercaseText.includes('out of credits') ||
      lowercaseText.includes('insufficient credits') ||
      lowercaseText.includes('your free credits are used up')) {
    throw latchOutOfCredits('page text');
  }

  const errorIndicators = [
    'generation failed',
    'failed to generate audio',
    'text block too long',
    'internal server error',
    'something went wrong while generating'
  ];
  for (const indicator of errorIndicators) {
    if (lowercaseText.includes(indicator)) {
      throw new Error(indicator.charAt(0).toUpperCase() + indicator.slice(1));
    }
  }
}

// fish.audio keeps every generated player card in the DOM. findDownloadButtons()
// walks the cards in document order, so the first enabled target after a new
// generation is usually the button belonging to the PREVIOUS chunk. Clean-only
// clicks that one, which is why two adjacent files were byte-identical: chunk N
// was saved again under chunk N+1's name. Order the targets newest-first, and
// when we know which cards existed before this Generate, put buttons from freshly
// created cards ahead of everything else.
function compareDocumentNewestFirst(a, b) {
  if (a === b) return 0;
  const rel = a.compareDocumentPosition(b);
  if (rel & 4 /* DOCUMENT_POSITION_FOLLOWING */) return 1;
  if (rel & 2 /* DOCUMENT_POSITION_PRECEDING */) return -1;
  return 0;
}
function orderDownloadTargets(buttons, existingCards) {
  const ordered = buttons.slice().sort(compareDocumentNewestFirst);
  if (!existingCards || !existingCards.length) return ordered;
  const cardSelector = '[data-testid="tts-player-card"]';
  const fresh = ordered.filter((btn) => {
    const card = btn.closest(cardSelector);
    return card && !existingCards.includes(card);
  });
  if (!fresh.length) return ordered;
  return fresh.concat(ordered.filter((btn) => !fresh.includes(btn)));
}

// ---------------------------------------------------------------------------
// BACKEND AUDIO CAPTURE (v4.20.0)
// ---------------------------------------------------------------------------
// Proven from the 4 Dec 2026 HAR (fish.audio manual voice generation and
// download): POST https://api.fish.audio/task answers 200 with the finished MP3
// in the response body and the task id in a `task-id` header. The bytes are the
// same file the Download button later fetches from platform.r2.fish.audio — same
// length, same ID3 tag, same ETag — so clicking Download was only ever a second,
// race-prone way to obtain audio the page had already received.
//
// page-hook.js (MAIN world) reads that response and posts the bytes here. The
// chunk loop arms a claim before clicking Generate, so the audio is tied to its
// own chunk by arrival within the claim, not by whichever download event happens
// to land first.
const BACKEND_AUDIO_TIMEOUT_MS = 30000;
// The page fires its second take of the same line about a second after the
// first. "Both takes" waits this long for it, then saves what it has.
const BOTH_TAKES_GRACE_MS = 4000;
// A chunk's own second take can outlive its claim (the page sends its two POSTs
// ~1.1 s apart, so the second one can resolve after the chunk moved on). The
// request body carries the exact line, so a take whose line belongs to a chunk
// that finished moments ago is that chunk's late take — never the next chunk's.
const RECENT_CHUNK_TEXT_TTL_MS = 15000;
const RECENT_CHUNK_TEXT_KEEP = 5;

let taskClaim = null;          // { chunkNum, text, ticket, batchId, runId, armedAt, satisfied, audio[] }
let lastTaskAudioNote = '';    // so a burst of stray captures is logged once
let recentChunkTexts = [];     // { text, at } for chunks that just finished

function normalizeTaskText(text) {
  return String(text || '').replace(/\s+/g, ' ').trim();
}

// Pure decision, so the claim rules can be tested without a page. 'stale' is an
// answer that was already in flight before this claim existed; 'orphan' is a
// late take that carries the line of the chunk that just finished.
function taskAudioDecision(claim, capture, recent = recentChunkTexts) {
  if (!claim) return 'ignore';
  if (!capture || typeof capture.bytesBase64 !== 'string' || !capture.bytesBase64) return 'ignore';
  if (typeof capture.at === 'number' && capture.at < claim.armedAt) return 'stale';
  const wanted = normalizeTaskText(claim.text);
  const cameAs = normalizeTaskText(capture.text);
  // Only a not-yet-satisfied claim can take a take as primary, so this is the
  // one place a stray answer could still be saved under the wrong name. If the
  // line is the one that just finished, it is that chunk's second take.
  if (!claim.satisfied && cameAs && wanted && cameAs !== wanted) {
    const at = typeof capture.at === 'number' ? capture.at : Date.now();
    for (const entry of recent) {
      if (!entry || !entry.text || entry.text !== cameAs) continue;
      if (at - entry.at > RECENT_CHUNK_TEXT_TTL_MS) continue;
      return 'orphan';
    }
  }
  if (!claim.satisfied) return 'primary';
  if (claim.audio.length >= 2) return 'ignore';
  if (!wanted || wanted !== cameAs) return 'ignore';
  return 'extra';
}

function armTaskClaim(claim) {
  taskClaim = Object.assign({}, claim, {
    armedAt: Date.now(),
    satisfied: false,
    audio: [],
    firstAt: 0
  });
  return taskClaim;
}

function releaseTaskClaim(claim) {
  if (!claim || taskClaim !== claim) return;
  // Remember what this chunk generated for a short while. Its own second take
  // can still be in flight; without this it would become the next chunk's
  // "primary" and be saved under that name.
  const text = normalizeTaskText(claim.text);
  if (text && claim.audio && claim.audio.length) {
    const now = Date.now();
    recentChunkTexts.push({ text, at: now });
    const cutoff = now - RECENT_CHUNK_TEXT_TTL_MS;
    recentChunkTexts = recentChunkTexts.filter((e) => e && e.at >= cutoff).slice(-RECENT_CHUNK_TEXT_KEEP);
  }
  taskClaim = null;
}

function handleTaskAudioCapture(data) {
  const claim = taskClaim;
  const decision = taskAudioDecision(claim, data);
  if (decision === 'ignore' || decision === 'stale' || decision === 'orphan') {
    const note = String(data.taskId || '') + ':' + String(data.byteLength || 0);
    if (note !== lastTaskAudioNote) {
      lastTaskAudioNote = note;
      logEvent('info', 'page',
        decision === 'orphan'
          ? 'Ignored a late second take from the chunk that just finished'
          : 'Ignored a captured generation that belongs to no pending chunk',
        { taskId: data.taskId || '', bytes: data.byteLength || 0 });
    }
    return;
  }

  claim.audio.push({
    bytesBase64: data.bytesBase64,
    taskId: data.taskId || '',
    text: data.text || '',
    byteLength: data.byteLength || 0,
    at: typeof data.at === 'number' ? data.at : Date.now()
  });

  if (decision === 'primary') {
    claim.satisfied = true;
    claim.firstAt = Date.now();
    logEvent('success', 'download',
      `Chunk ${claim.chunkNum}: audio captured from the backend response (${data.byteLength} bytes, task ${data.taskId || 'unknown'})`,
      { chunk: claim.chunkNum, taskId: data.taskId || '', bytes: data.byteLength || 0 });
  } else {
    logEvent('info', 'download', `Chunk ${claim.chunkNum}: captured a second take from the backend`, {
      chunk: claim.chunkNum, taskId: data.taskId || ''
    });
  }
}

// Resolves with 1 take (clean only) or 2 (both takes). The timeout is wall clock,
// not a count of ticks, so a backgrounded tab cannot stretch it.
function waitForCapturedAudio(claim, timeoutMs = BACKEND_AUDIO_TIMEOUT_MS, bothTakes = false) {
  const wanted = bothTakes ? 2 : 1;
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const timer = setInterval(() => {
      if (isStopped) {
        clearInterval(timer);
        reject(new Error('Automation stopped by user'));
        return;
      }
      if (claim.audio.length >= wanted) {
        clearInterval(timer);
        resolve(claim.audio.slice(0, wanted));
        return;
      }
      if (claim.audio.length > 0) {
        // Both-takes mode: give the page's second take its short window, then
        // save what actually arrived rather than stalling the chunk.
        const waitedForSecond = Date.now() - claim.firstAt;
        if (wanted === 1 || waitedForSecond >= BOTH_TAKES_GRACE_MS) {
          clearInterval(timer);
          resolve(claim.audio.slice(0, wanted));
        }
        return;
      }
      if (Date.now() - startedAt >= timeoutMs) {
        clearInterval(timer);
        reject(new Error(`No audio came back from the backend within ${Math.round(timeoutMs / 1000)}s`));
      }
    }, 200);
  });
}

// Hand the bytes to the side panel, which owns trimming, the Audio Library, the
// filename and the actual file write. The worker refuses to run with the panel
// closed, so the panel is always there during a batch.
function sendCapturedAudioToPanel(claim, takes) {
  return new Promise((resolve, reject) => {
    const message = {
      action: 'backendAudio',
      chunkNum: claim.chunkNum,
      chunkText: claim.displayText || claim.text,
      batchId: claim.batchId,
      runId: claim.runId,
      ticket: claim.ticket,
      takes: takes.map((take, i) => ({
        variant: String.fromCharCode(97 + i), // 'a', 'b'
        taskId: take.taskId || '',
        byteLength: take.byteLength || 0,
        bytesBase64: take.bytesBase64
      }))
    };
    try {
      chrome.runtime.sendMessage(message, (res) => {
        const err = chrome.runtime.lastError;
        if (err) {
          reject(new Error('The side panel did not take the audio: ' + err.message));
          return;
        }
        if (!res || res.ok !== true) {
          reject(new Error((res && res.reason) || 'The side panel could not save the audio'));
          return;
        }
        resolve(res);
      });
    } catch (e) {
      reject(e);
    }
  });
}

// page-hook.js cannot call into the extension, so it announces each captured
// response with a window message. The payload carries its own marker, because a
// WindowProxy compared across the two worlds is not a reliable identity check.
window.addEventListener('message', (ev) => {
  if (!ev || !ev.data) return;
  if (ev.origin && ev.origin !== location.origin) return;
  const d = ev.data;
  if (!d || d.source !== 'fishflow-page-hook') return;
  if (d.kind === 'task-audio') {
    try {
      handleTaskAudioCapture(d);
    } catch (e) {
      logEvent('error', 'page', 'Failed to take a captured generation', String(e && e.message ? e.message : e));
    }
  } else if (d.kind === 'task-audio-failed') {
    logEvent('warn', 'page', 'Backend audio capture failed', {
      reason: d.reason || 'unknown', taskId: d.taskId || '', textChars: (d.text || '').length
    });
  }
});


// ---------------------------------------------------------------------------
// LEGACY FALLBACK: poll for the page's Download button
// ---------------------------------------------------------------------------
// Only reached when the backend capture above times out (a site change, or a tab
// where the hook could not install). Kept unchanged so a broken hook degrades to
// the old behaviour instead of failing every chunk.
//
// Poll for generation completion dynamically
// 30s. Measured, not guessed: across the failure HAR, p50 was 4.0s and p90 was
// 5.6s, and in the live activity log a healthy chunk goes from generate-click to
// downloaded in 7-13s. Nothing useful has ever taken longer, so past 30s the
// generation is dead and we should say so instead of stalling the batch.
async function waitForNewDownloadButton(existingButtons, disabledExistingButtons, timeoutMs = 30000, existingCards = []) {
  const intervalTime = 1500; // Increased interval to reduce CPU load and site flagging
  let elapsed = 0;
  let clickedRegenerateOnPopup = false;
  let popupInterfered = false;
  let popupLogged = false;

  return new Promise((resolve, reject) => {
    const timer = setInterval(async () => {
      if (isStopped) {
        clearInterval(timer);
        generationInFlight = false;
        reject(new Error('Automation stopped by user'));
        return;
      }

      // Check for popup dialogs (e.g. upgrade notices, plan modals). The narrow
      // check drives the Generate re-click; the broad one only presses Escape,
      // because a false positive there must never bill a second generation.
      const narrowPopup = isPopupOpen();
      const anyDialog = narrowPopup || hasVisibleDialog();
      if (anyDialog) {
        popupInterfered = true;
        console.log('Popup detected, pressing Escape to close it...');
        // One entry per chunk, not one per 1.5s poll. A dialog left open for the
        // full 30s wait used to write twenty identical lines.
        if (!popupLogged) {
          popupLogged = true;
          logEvent('warn', 'page', 'Page popup detected, pressing Escape to close it');
        }
        closePopup();
        
        // Retry click generate once if blocked by a recognizable popup. The
        // in-flight guard exists to stop a *second* generation when one is truly
        // running; a popup-blocked click never generated anything, so leaving the
        // guard set made this retry a no-op and the chunk sat until it timed out.
        if (narrowPopup && !clickedRegenerateOnPopup) {
          clickedRegenerateOnPopup = true;
          setTimeout(() => {
            try {
              generationInFlight = false;
              clickGenerate();
              console.log('Retried click generate after closing popup');
            logEvent('info', 'page', 'Retried Generate after closing popup');
            } catch (e) {
              console.error('Failed to click generate after popup:', e);
              logEvent('error', 'page', 'Retry Generate after popup failed', String(e && e.message ? e.message : e));
            }
          }, 1500);
        }
      }

      // Check for low credits or account plan exhaust errors
      try {
        checkPageErrorMessages();
      } catch (err) {
        clearInterval(timer);
        generationInFlight = false;
        reject(err);
        return;
      }

      // v3.5.0: no credit polling inside the 1.5s generation loop. The balance is
      // now read on page load, on panel open, and after each generation finishes.

      // Find all current download buttons using our robust finder. Card-only:
      // a non-player "Download" control must never enter the target list.
      const currentButtons = findDownloadButtons(true);
      
      // Look for target buttons that are enabled and are either new or were previously disabled
      const targetButtons = currentButtons.filter(btn => {
        const isEnabled = !btn.disabled && !btn.hasAttribute('disabled') && btn.getAttribute('aria-disabled') !== 'true';
        if (!isEnabled) return false;
        
        const isNew = !existingButtons.includes(btn);
        const wasDisabled = disabledExistingButtons.includes(btn);
        
        return isNew || wasDisabled;
      });
      
      if (targetButtons.length > 0) {
        clearInterval(timer);
        generationInFlight = false;
        resolve(orderDownloadTargets(targetButtons, existingCards));
        return;
      }

      elapsed += intervalTime;
      if (elapsed >= timeoutMs) {
        clearInterval(timer);
        generationInFlight = false;
        const err = new Error(`Generation timed out after ${timeoutMs / 1000} seconds`);
        // Mark the failure as popup-related so the chunk loop retries it instead
        // of leaving a red chunk for a dialog that has already been dismissed.
        err.popup = popupInterfered || isPopupOpen() || hasVisibleDialog();
        reject(err);
      }
    }, intervalTime);
  });
}

// ---------------------------------------------------------------------------
// Pause between generations: a fixed 2s, plus 1-3s of jitter. Total 3-5s.
// ---------------------------------------------------------------------------
// The jitter is the part that actually matters. A fixed gap means every run hits
// fish.audio on exactly the same rhythm, chunk after chunk, which is the shape of
// traffic that invites throttling -- and it is also what the duplicate-generation
// bug looked like from the network side. Spreading the gaps makes a run read like
// a person working through a script rather than a script hammering an endpoint.
// The fixed 2s underneath is the guaranteed breather; the jitter rides on top.
const GAP_BASE_MS = 2000;
const GAP_JITTER_MIN_MS = 1000;
const GAP_JITTER_MAX_MS = 3000;

function nextChunkDelayMs() {
  return GAP_BASE_MS + GAP_JITTER_MIN_MS + Math.random() * (GAP_JITTER_MAX_MS - GAP_JITTER_MIN_MS);
}

// Sleep for the computed gap, but wake early if the run is stopped or paused.
// Without this, pressing Stop during a 5s wait would still leave the loop
// sitting there for the remainder, which reads as the button having missed.
function waitBetweenChunks(afterLabel) {
  const totalMs = nextChunkDelayMs();
  const startedAt = Date.now();
  const jitterMs = totalMs - GAP_BASE_MS;
  logEvent('info', 'run', `Pausing ${(totalMs / 1000).toFixed(1)}s before the next generation (${afterLabel})`, {
    baseMs: GAP_BASE_MS, jitterMs: Math.round(jitterMs)
  });

  return new Promise((resolve) => {
    const POLL_MS = 100;
    const timer = setInterval(() => {
      const waited = Date.now() - startedAt;
      if (isStopped || isPaused || waited >= totalMs) {
        clearInterval(timer);
        resolve();
      }
    }, POLL_MS);
  });
}

// ---------------------------------------------------------------------------
// Already on disk? (v4.12.4)
// ---------------------------------------------------------------------------
// Re-running a batch used to regenerate anything the queue had lost track of, and
// the credits went with it. Before a chunk is tagged or typed, the worker is asked
// whether that exact file already exists. Only the worker can answer: it holds the
// naming settings and it has chrome.downloads. A yes never skips on its own — the
// run parks until the user says whether the file on disk is the same thing.
async function askExistingFile(chunkNum, chunkText) {
  const res = await requestWorker({
    action: 'checkExistingFile',
    batchId: activeBatchId,
    runId: activeRunId,
    chunkNum: chunkNum,
    chunkText: chunkText
  });
  return res && res.file ? res.file : null;
}

async function waitForReviewDecision(chunkNum, file) {
  // The worker already logged the question with the file, its size and its date;
  // a second line from the page only made the same event read as two.
  reviewPending = true;
  reviewAnswer = null;

  while (reviewPending && !isStopped) {
    await new Promise((r) => setTimeout(r, 250));
  }

  const answer = reviewAnswer;
  reviewPending = false;
  reviewAnswer = null;
  return answer;
}

// Process next chunk
async function processChunk() {
  // One loop at a time. This is the gate that stops a resume (or any other
  // re-entry) from putting a second generator on a page that is already busy.
  if (chunkBusy) {
    logEvent('warn', 'run', 'Ignored a second chunk start — one is already in flight', {
      chunk: currentChunkIndex + 1
    });
    return;
  }

  if (isStopped) {
    reportBatchFinished(finishReason || 'stopped');
    return;
  }

  if (isPaused) {
    notifyWorker({
      action: 'paused',
      current: currentChunkIndex + 1,
      total: chunks.length
    });
    return;
  }

  if (currentChunkIndex >= chunks.length) {
    reportBatchFinished(finishReason || 'complete');
    checkCreditsIfWatched(false);
    return;
  }

  const chunk = chunks[currentChunkIndex];
  const batchIndex = chunkIndexAt[currentChunkIndex];
  // Numbering follows the batch, not the work list, so a retried subset keeps
  // its original 001 / 002 / 003 positions.
  const chunkNum = batchIndex + 1;

  // Send chunk index to background worker to guarantee exact Part 001, 002, 003... numbering
  notifyWorker({ action: 'setChunkNum', chunkNum: chunkNum, chunkText: chunk });

  // Skip already completed chunks
  if (chunkResults[currentChunkIndex]?.status === 'completed') {
    currentChunkIndex++;
    processChunk();
    return;
  }

  // From here the page is being driven for this chunk, so the loop counts as in
  // flight until the finally at the bottom releases it.
  chunkBusy = true;
  let nextAction = null;
  let claim = null; // the backend capture claim for this chunk, released in finally

  try {
    // Gate 1: before this chunk touches the editor.
    if (!voiceGateOk(batchIndex)) return;

    // Before a single credit is spent: is this chunk already on disk? A yes parks
    // the run until the user decides. Nothing is ever skipped on a guess.
    const existingFile = await askExistingFile(chunkNum, chunk);
    if (existingFile) {
      const choice = await waitForReviewDecision(chunkNum, existingFile);
      if (isStopped) {
        reportBatchFinished(finishReason || 'stopped');
        return;
      }
      if (choice === 'skip') {
        chunkResults[currentChunkIndex] = { status: 'completed' };
        reportChunkStatus(batchIndex, 'done');
        logEvent('success', 'download',
          `Chunk ${chunkNum}: kept ${existingFile.basename || 'the file'} already on disk — nothing generated`,
          { chunk: chunkNum });
        currentChunkIndex++;
        nextAction = 'go';
        return;
      }
      logEvent('info', 'run', `Chunk ${chunkNum}: generating again as you asked`, { chunk: chunkNum });
    }

    reportChunkStatus(batchIndex, 'generating');

    logEvent('info', 'run', `Chunk ${chunkNum}/${chunkIndexAt.length} starting`, {
      chars: chunk.length, batch: activeBatchName
    });

    // Auto Tag All: the chunk is tagged before it is pasted, so the editor only
    // ever holds the text that will actually be generated. Tagging is additive
    // and never fatal: if the call fails the chunk goes out exactly as written,
    // with the reason in the log, rather than the batch dying over a tag.
    let textForChunk = chunk;
    if (autoTagAll) {
      const tagged = await tagChunkText(chunk);
      if (isStopped || isPaused) return;

      if (tagged.ok && tagged.text) {
        // v4.17.0: the worker keeps this and writes it to
        // fishflow/<prefix> - tagged.txt when the batch settles. Sent even when
        // the tagger returned the chunk unchanged, so the file covers every
        // chunk the run tagged.
        notifyWorker({
          action: 'chunkTagged',
          batchId: activeBatchId,
          runId: activeRunId,
          chunkNum,
          text: tagged.text
        });
        if (tagged.text !== chunk) {
          textForChunk = tagged.text;
          logEvent('info', 'page', `Auto Tag All: chunk ${chunkNum} ${chunk.length} -> ${tagged.text.length} chars`, {
            chunk: chunkNum
          });
          // The 500-character limit applies to what the editor holds, and tags
          // are extra text. Worth naming explicitly, because the site's own
          // rejection of an over-length chunk does not say tagging caused it.
          if (tagged.text.length > 500) {
            logEvent('warn', 'page', `Chunk ${chunkNum} tagged to ${tagged.text.length} chars, past the 500 fish.audio accepts`, {
              chunk: chunkNum, chars: tagged.text.length
            });
          }
        } else {
          logEvent('info', 'page', `Auto Tag All: chunk ${chunkNum} came back unchanged`, { chunk: chunkNum });
        }
      } else {
        logEvent('warn', 'page', `Auto Tag All failed for chunk ${chunkNum}, generating it untagged: ${tagged.reason || 'no tagged text returned'}`, {
          chunk: chunkNum
        });
      }
    }

    clearEditor();
    await new Promise(resolve => setTimeout(resolve, 200));
    fillText(textForChunk);
    await new Promise(resolve => setTimeout(resolve, 1500));
    if (isStopped || isPaused) return;

    // A dialog left over from the previous chunk would swallow the Generate
    // click. Dismiss it with Escape before spending a click, rather than waiting
    // the full 30 seconds to find out.
    if (isPopupOpen() || hasVisibleDialog()) {
      logEvent('warn', 'page', 'Popup open before Generate — pressing Escape');
      closePopup();
      await new Promise(resolve => setTimeout(resolve, 700));
      if (isStopped || isPaused) return;
    }

    const existingButtons = findDownloadButtons(true);
    const disabledExistingButtons = existingButtons.filter(btn => btn.disabled || btn.hasAttribute('disabled') || btn.getAttribute('aria-disabled') === 'true');

    // Which player cards already existed before Generate. New cards hold this
    // chunk's audio; old cards still hold the previous chunk's, and clicking
    // those is what wrote the same bytes into two adjacent filenames.
    const existingCards = Array.from(document.querySelectorAll('[data-testid="tts-player-card"]'));

    // Last gate before the click that spends credits. If the extension has been
    // switched off by now, nothing is generated and nothing is charged.
    if (!ensureWorkerAlive()) {
      reportChunkStatus(batchIndex, 'stopped');
      return;
    }

    // Gate 2: the click that spends credits. The address is read again here, after
    // the tagging call and the editor fill, which is the longest window in which
    // the page could have moved.
    if (!voiceGateOk(batchIndex)) return;

    // The claim is armed BEFORE the click. POST /task returns the audio in its own
    // response, and a short take can resolve in about a second, so a claim taken
    // afterwards would miss the very response it was meant to catch.
    const ticket = nextDownloadTicket(batchIndex);
    claim = armTaskClaim({
      chunkNum,
      // `text` is what the page will send (tagged, if Auto Tag All ran), so a
      // response can be matched to it. `displayText` stays the chunk as written:
      // naming and the library must not pick up a tag as a filename.
      text: textForChunk,
      displayText: chunk,
      ticket,
      batchId: activeBatchId,
      runId: activeRunId
    });

    clickGenerate();
    logEvent('info', 'page', 'Clicked Generate Speech');

    let captured = null;
    let captureError = null;
    try {
      captured = await waitForCapturedAudio(claim, BACKEND_AUDIO_TIMEOUT_MS, activeDownloadFilter === 'both');
    } catch (e) {
      if (e && e.message === 'Automation stopped by user') throw e;
      captureError = e;
    }

    // Generate has answered (or is not going to). The flag exists only to stop a
    // second Generate click while one is in flight, so it must be released here —
    // the legacy poll below used to be the only thing that cleared it.
    generationInFlight = false;

    // Since the click, credits are spent and an audio file is on its way. A pause
    // here must NOT abandon the chunk. Pause therefore takes effect between
    // chunks, never mid-generation.
    if (isStopped) return;

    // The wait above can sit for up to 30 seconds, which is plenty of time for the
    // extension to be switched off while the generation is still in flight.
    if (!ensureWorkerAlive()) {
      reportChunkStatus(batchIndex, 'stopped');
      return;
    }

    if (captured && captured.length) {
      reportChunkStatus(batchIndex, 'downloading');
      const saved = await sendCapturedAudioToPanel(claim, captured);
      logEvent('success', 'download',
        `Chunk ${chunkNum}: saved from the backend response${captured.length > 1 ? ` (${captured.length} takes)` : ''}`,
        {
          chunk: chunkNum,
          takes: captured.length,
          taskIds: captured.map((t) => t.taskId || '').join(','),
          files: saved && saved.files ? saved.files.join(', ') : ''
        });
      chunkResults[currentChunkIndex] = { status: 'completed' };
      await waitBetweenChunks(`after chunk ${chunkNum}`);
      checkCreditsIfWatched(false);
      currentChunkIndex++;
      nextAction = 'go';
      return;
    }

    // ---- legacy fallback ------------------------------------------------------
    // No capture arrived. Rather than fail a chunk that may simply have outlived
    // the wait, fall back to clicking the page's own Download button exactly as
    // v4.19.3 did, and let the downloads pipeline name and trim it.
    //
    // The claim is released first: this chunk is now served by the download path,
    // so an answer that arrives after the timeout belongs to nothing and is
    // logged as ignored instead of being announced as captured.
    releaseTaskClaim(claim);
    if (captureError) {
      logEvent('warn', 'download',
        `Chunk ${chunkNum}: ${captureError.message} — falling back to the page's Download button`, {
          chunk: chunkNum
        });
    }

    const newDownloadBtns = await waitForNewDownloadButton(existingButtons, disabledExistingButtons, 30000, existingCards);
    if (isStopped) return;

    if (!ensureWorkerAlive()) {
      reportChunkStatus(batchIndex, 'stopped');
      return;
    }

    await new Promise(resolve => setTimeout(resolve, 1500));

    // The batch carries its own download filter, sent with runBatch.
    const filterMode = activeDownloadFilter;

    const btnsToClick = Array.isArray(newDownloadBtns) ? newDownloadBtns : [newDownloadBtns];
    const variantsCount = (filterMode === 'cleanOnly' || btnsToClick.length === 1) ? 1 : btnsToClick.length;

    // Register expected download in deterministic FIFO queue for background naming.
    // The ticket ties every file from this generation to this one slot: a repeat
    // download event can no longer be named after the following chunk.
    notifyWorker({
      action: 'registerDownload',
      chunkNum: chunkNum,
      chunkText: chunk,
      variantsCount: variantsCount,
      ticket: ticket,
      // Which batch owns this file. Carried here so a download that lands after the
      // batch was stopped can still be credited to the right chunk.
      batchId: activeBatchId,
      runId: activeRunId
    });
    notifyWorker({ action: 'setChunkNum', chunkNum: chunkNum, chunkText: chunk });

    reportChunkStatus(batchIndex, 'downloading');

    if (filterMode === 'cleanOnly' || btnsToClick.length === 1) {
      simulateClick(btnsToClick[0]);
      logEvent('success', 'download', `Chunk ${chunkNum}: downloaded clean variant`);
      await new Promise(r => setTimeout(r, 1200));
    } else {
      for (let bIdx = 0; bIdx < btnsToClick.length; bIdx++) {
        simulateClick(btnsToClick[bIdx]);
        logEvent('success', 'download', `Chunk ${chunkNum}: downloaded variant ${bIdx === 0 ? 'a' : 'b'}`);
        await new Promise(r => setTimeout(r, 1200));
      }
    }

    // The worker owns "done": it flips the chunk only when Chrome reports the
    // named file complete. Sending done from the click used to mark a chunk as
    // downloaded even when the file was cancelled, lost or never left the page.
    // Keep the local result so this session does not regenerate the same line.
    chunkResults[currentChunkIndex] = { status: 'completed' };

    await waitBetweenChunks(`after chunk ${chunkNum}`);
    checkCreditsIfWatched(false);

    currentChunkIndex++;
    // Hand the next chunk to the dispatcher below, not to a recursive call: the
    // finally has to release chunkBusy first, or the next chunk is refused by its
    // own guard.
    nextAction = 'go';

  } catch (error) {
    if (error.message === 'Automation stopped by user') {
      logEvent('info', 'run', 'Chunk loop stopped by user');
      reportBatchFinished(finishReason || 'stopped');
      return;
    }
    const errMsg = String(error && error.message ? error.message : error);

    // Popup-driven failures get one immediate retry. Anything else is left for
    // the batch-level pass, which re-queues failures once after the run ends.
    // Credit failures are excluded on purpose: out-of-credits shows an upgrade
    // modal, and retrying that as if it were a stray popup would just fail again
    // after another delay.
    const creditFailure = /credit|402/i.test(errMsg);
    const popupFailure = !creditFailure && (!!error.popup || isPopupOpen() || hasVisibleDialog() ||
      /popup|dialog|modal|overlay/i.test(errMsg));
    const popupTries = chunkPopupRetries.get(currentChunkIndex) || 0;
    if (popupFailure && popupTries < 1 && !extensionDisabled) {
      chunkPopupRetries.set(currentChunkIndex, popupTries + 1);
      logEvent('warn', 'run',
        `Chunk ${chunkNum} hit a page popup (${errMsg}) — closing it and retrying this chunk once`, {
          chunk: chunkNum, attempt: popupTries + 1
        });
      closePopup();
      reportChunkStatus(batchIndex, 'pending');
      await new Promise((r) => setTimeout(r, 2000));
      if (isStopped) {
        reportBatchFinished(finishReason || 'stopped');
        return;
      }
      nextAction = 'go';
      // Must not fall through into the failure handling below: this chunk is being
      // retried, not failed, and the finally releases the loop so the retry can run.
      return;
    }

    logEvent('error', 'run', `Chunk ${chunkNum} failed`, errMsg);
    chunkResults[currentChunkIndex] = { status: 'failed', error: error.message };
    reportChunkStatus(batchIndex, 'failed', error.message);

    if (creditFailure) {
      logEvent('error', 'credits', 'Out of credits, stopping the whole queue');
      isStopped = true;
      finishReason = 'out_of_credits';
      reportBatchFinished('out_of_credits');
      return;
    }

    currentChunkIndex++;
    await waitBetweenChunks(`after chunk ${chunkNum} failed`);
    nextAction = 'go';
  } finally {
    // Released on every exit, including the early returns above and any throw.
    chunkBusy = false;
    // The claim is only cleared when it is still this chunk's. A stray response
    // that arrives after a failure must not be credited to the next chunk.
    releaseTaskClaim(claim);
    // Dispatched from here, not after the block, so a `return` inside the catch
    // still hands the next chunk over. Calling it after the release means the next
    // chunk is not refused by its own guard.
    if (nextAction === 'go') processChunk();
  }
}

// page-hook.js (MAIN world) cannot call into the extension directly, so it
// announces every request it corrected with a DOM event. Logging it here is what
// makes the enforcement verifiable from the panel's Logs tab instead of having to
// take a HAR capture to prove it.
document.addEventListener('faa-audio-settings-applied', (ev) => {
  const d = (ev && ev.detail) || {};
  const what = Array.isArray(d.changed) ? d.changed.join(', ') : 'settings';
  logEvent('info', 'input', `Forced audio settings on ${d.endpoint}: ${what}`);
});

// Listen for messages from the service worker (the queue owner).
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.action === 'runBatch') {
    // Refuse to be clobbered. This script drives ONE fish.audio page with a single
    // chunk loop and a single set of page-level results, so a second runBatch while
    // the first is still going would overwrite chunks, currentChunkIndex and
    // chunkResults out from under the run in flight. The symptom was two batches
    // interleaving on one tab, chunk numbers jumping backwards, and
    // "Generate button not found" as the two loops fought over the same editor.
    // The worker is the queue owner and already refuses to launch in parallel; this
    // is the last line, here where the damage would actually happen.
    //
    // The check used to compare batch ids only, so relaunching the SAME batch (the
    // automatic retry pass, or Stop then Start before the page had seen the stop)
    // slipped through and reset those arrays under the chunk that was still
    // generating. That chunk then registered its download against the reset state
    // and the next number. Any launch while a chunk loop is live is now refused; a
    // real restart arrives after stopRun has set isStopped, which clears `live`.
    const live = !isStopped && currentChunkIndex < chunks.length;
    if (live) {
      logEvent('error', 'run', `Refused a second run: "${activeBatchName}" is still running on this page`, {
        running: activeBatchId, runningRun: activeRunId,
        refused: message.batchId, refusedRun: message.runId
      });
      sendResponse({ ok: false, reason: 'already running', batchId: activeBatchId, runId: activeRunId });
      return false;
    }

    // Refuse the launch itself when this page is not on the batch's voice. The
    // worker treats the refusal like any other and keeps the batch queued.
    activeVoiceModelId = String(message.narratorModelId || '');
    {
      const why = voiceProblem();
      if (why) {
        logEvent('error', 'run', `Refused to start "${message.batchName || ''}": ${why}, but the batch needs modelId ${activeVoiceModelId}`, {
          url: location.href, expected: activeVoiceModelId
        });
        activeVoiceModelId = '';
        sendResponse({ ok: false, reason: 'wrong voice page' });
        return false;
      }
    }

    activeBatchId = message.batchId;
    activeRunId = message.runId;
    activeBatchName = message.batchName || '';
    activeDownloadFilter = message.downloadFilter || 'cleanOnly';
    autoTagAll = message.autoTagAll === true;
    finishReason = null;
    outOfCreditsLatched = false;

    // The worker only sends chunks that still need work, each carrying the batch's
    // own index so numbering and per-chunk status stay correct.
    chunks = (message.chunks || []).map((c) => (typeof c === 'string' ? c : c.text));
    chunkIndexAt = (message.chunks || []).map((c, i) => (typeof c === 'object' && typeof c.index === 'number' ? c.index : i));

    chunkResults = chunks.map(() => ({ status: 'pending' }));
    chunkPopupRetries.clear();
    currentChunkIndex = 0;
    isPaused = false;
    isStopped = false;
    chunkBusy = false;
    extensionDisabled = false;
    workerSeenAt = Date.now();
    startWorkerProbe();

    logEvent('info', 'run', `Running batch "${activeBatchName}"`, {
      chunks: chunks.length, filter: activeDownloadFilter, autoTagAll
    });
    checkCredits(true);
    processChunk();
    sendResponse({ ok: true, chunks: chunks.length });
    return false;
  }

  if (message.action === 'stopRun') {
    if (message.batchId !== activeBatchId || !message.runId || message.runId !== activeRunId) {
      sendResponse({ ok: false, reason: 'stale run' });
      return false;
    }
    isStopped = true;
    finishReason = 'stopped';
    logEvent('info', 'run', 'Page told to stop the current batch');
    sendResponse({ ok: true });
    return false;
  }

  if (message.action === 'checkCredits') {
    // Forced read from the worker, asked for at the end of every batch so the next
    // one is planned on a real balance instead of the last number the page happened
    // to show. isSecondAttempt = true keeps it to the API/DOM read: a run must never
    // pop the team dropdown open on its own.
    checkCredits(true);
    sendResponse({ ok: true });
    return false;
  }

  if (message.action === 'reviewDecision') {
    if (message.batchId !== activeBatchId || !message.runId || message.runId !== activeRunId) {
      sendResponse({ ok: false, reason: 'stale run' });
      return false;
    }
    if (!reviewPending) {
      sendResponse({ ok: false, reason: 'nothing pending' });
      return false;
    }
    reviewAnswer = message.choice === 'skip' ? 'skip' : 'generate';
    reviewPending = false;
    sendResponse({ ok: true });
    return false;
  }

  if (message.action === 'pauseAutomation') {
    if (message.batchId !== activeBatchId || !message.runId || message.runId !== activeRunId) {
      sendResponse({ ok: false, reason: 'stale run' });
      return false;
    }
    isPaused = true;
    logEvent('info', 'run', 'Pause requested');
    sendResponse({ ok: true });
    return false;
  }

  if (message.action === 'resumeAutomation') {
    if (message.batchId !== activeBatchId || !message.runId || message.runId !== activeRunId) {
      sendResponse({ ok: false, reason: 'stale run' });
      return false;
    }
    isPaused = false;
    // The panel heartbeat can fire this every 10 seconds. If a chunk is already
    // running, clearing the pause flag is all a resume needs to do — starting a
    // second processChunk() here is what put two and three generators on the same
    // page and corrupted the batch's downloads.
    if (chunkBusy) {
      logEvent('info', 'run', 'Resume noted — the in-flight chunk is still running');
      sendResponse({ ok: true, alreadyRunning: true });
      return false;
    }
    logEvent('info', 'run', 'Resume requested');
    processChunk();
    sendResponse({ ok: true });
    return false;
  }

  if (message.action === 'getSessionCredentials') {
    // The panel is a chrome-extension:// page and CANNOT read the fish.audio
    // origin's localStorage. Only this content script can. The panel asks us.
    let token = null, teamId = null;
    try {
      token = localStorage.getItem('token');
      teamId = localStorage.getItem('active_team_id') || localStorage.getItem('active_workspace_id');
    } catch (e) { /* ignore */ }
    sendResponse({ ok: true, token, teamId });
    return false;
  }

  if (message.action === 'getEnforcedAudioSettings') {
    // page-hook.js runs in the page's MAIN world and publishes what it forces
    // onto <html>. This isolated script can read the attribute, so the panel can
    // show the values that are actually being applied rather than a second copy
    // that could drift out of date.
    let settings = null;
    try {
      const raw = document.documentElement.getAttribute('data-faa-audio-settings');
      if (raw) settings = JSON.parse(raw);
    } catch (e) { settings = null; }
    sendResponse({ ok: true, settings, installed: !!settings });
    return false;
  }

  if (message.action === 'getStatus') {
    const active = chunks.length > 0 && currentChunkIndex < chunks.length && !isStopped;
    sendResponse({
      isRunning: active,
      current: currentChunkIndex + 1,
      total: chunks.length,
      isPaused: isPaused,
      isStopped: isStopped,
      batchId: activeBatchId,
      runId: activeRunId
    });
    return false;
  }

  if (message.action === 'requestCreditsUpdate') {
    checkCredits(true);
    sendResponse({ success: true });
    return false;
  }
});
