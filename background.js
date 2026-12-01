// Background service worker for FishFlow

// The credit cost model is shared with the side panel, so a submit warning and
// the launch pre-flight can never disagree about what a batch will cost.
importScripts('credits.js');

// The narrator catalog and the strict voice-URL rule are shared with the panel
// and the page script, so every layer agrees on which page belongs to which voice.
importScripts('narrators.js');

// Enable Side Panel to open on toolbar icon click
// Callback form on purpose. While the extension is being reloaded Chrome
// answers this call with "No SW" (the old worker is gone, the new one has not
// registered yet). The Promise form left that runtime.lastError unread, so
// Chrome filed "Unchecked runtime.lastError: No SW" on the errors page as well
// as logging the rejection. Reading it here consumes both. The panel behaviour
// setting persists, so a transient failure needs no retry.
try {
  const pending = chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }, () => {
    const err = chrome.runtime.lastError;
    if (err && !/no sw/i.test(String(err.message || err))) {
      console.error('[Background] Error setting side panel behavior:', err.message || err);
    }
  });
  // Some builds return a Promise even with a callback; keep that quiet too.
  if (pending && typeof pending.catch === 'function') pending.catch(() => {});
} catch (e) {
  // A build exposing only the Promise form still gets a silent transient.
  const pending = chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
  if (pending && typeof pending.catch === 'function') pending.catch(() => {});
}

// Local in-memory state variables for instant synchronous lookups
let currentPrefix = '';
let currentFileNamingMode = 'custom';
let currentNamingSeparator = 'dash';
let currentCounter = 1;
// First number used for this batch's downloads. Chunk positions stay 1..N inside
// the batch; only the saved filename is offset, so "Start Number 13" writes
// 013, 014, 015 ... while the page continues to show chunk 1 of N.
let currentStartNumber = 1;
// Desktop notifications are on unless the user turns them off in Settings.
let currentNotificationsEnabled = true;
// v4.18.0: the tagged-text file is opt-in and off by default.
let currentSaveTaggedText = false;
let currentActive = false;
let currentTrimSilenceActive = true;

// Only the text-to-speech page is a valid automation target. The site root and
// /app/ do not contain the editor this extension drives.
const FISH_TTS_QUERY = 'https://fish.audio/app/text-to-speech/*';

// Accounts ledger (v4.10.0). A capture tab is opened with active:false and a
// marker in the fragment so the worker can tell its own tabs from a dashboard
// page the user opened by hand: only marked tabs are closed again.
// v4.16.1: fish.audio moved the page to /app/team-dashboard/. Both routes are
// listed so a leftover tab from the old route is still recognised and closed.
const FISH_TEAM_QUERY = ['https://fish.audio/app/team/*', 'https://fish.audio/app/team-dashboard/*'];
const FISH_TEAM_CAPTURE_URL = 'https://fish.audio/app/team-dashboard/#ff-capture';
const ACCOUNTS_KEY = 'ffAccountLedger';
// Hard ceiling for the accounts list: 50 recorded logins. Beyond that the oldest
// row (by last seen) is dropped, so the store can never grow without limit.
const MAX_LEDGER_ACCOUNTS = 50;
const ACCOUNT_SESSION_PREFIX = 'ffAccountCaptured_';
// Marks the one-shot log repair as done, so a row the user removes by hand is
// never resurrected from the old "Logged ..." line on the next refresh.
const ACCOUNTS_RESTORE_KEY = 'ffAccountsRestoredAt';
const ACCOUNT_REFRESH_MS = 6 * 60 * 60 * 1000;
// Retry window after an interrupted or failed capture. It used to be ten
// minutes, which turned one killed capture tab into ten minutes of
// "Account unknown" with nothing in the log to explain it. Two minutes still
// stops a failing page from opening a tab on every 30s account ping.
const ACCOUNT_RETRY_MS = 2 * 60 * 1000;
const accountCaptureInFlight = new Map();

let activeChunkNum = 1;
let currentVariantChar = 'a';
let currentChunkText = '';

let disabledTurboFlowByAutomator = false;
const TURBOFLOW_EXTENSION_ID = 'hphnmcphiedhkcpgffemcnhghainbpai';

// ---------------------------------------------------------------------------
// ACTIVITY LOG (v3.6.0)
// Declared at the top of the file on purpose: syncFromStorage() below logs on
// startup, and a `const` used before its declaration is a hard ReferenceError.
// The background worker is also the ONLY writer. The popup, the content script
// and the worker itself all send log events here, so three contexts appending at
// once can never overwrite each other's entries.
// Entries live in chrome.storage.local under "faaLogs", newest first, and are
// dropped once they pass LOG_TTL_MS. Expiry is applied on every read and every
// write, so stale entries disappear without needing a timer permission.
// ---------------------------------------------------------------------------
const LOG_KEY = 'faaLogs';
const LOG_TTL_MS = 24 * 60 * 60 * 1000;   // 24 hours
const LOG_MAX_ENTRIES = 1500;

function pruneLogs(entries) {
  const cutoff = Date.now() - LOG_TTL_MS;
  return entries.filter((e) => e && typeof e.t === 'number' && e.t >= cutoff);
}

function safeStringify(value) {
  try {
    if (typeof value === 'string') return value;
    return JSON.stringify(value);
  } catch (e) {
    return String(value);
  }
}

function appendLogEntries(newEntries) {
  return new Promise((resolve) => {
    try {
      chrome.storage.local.get([LOG_KEY], (res) => {
        try {
          // The same reload failure that used to erase the ledger applies here:
          // a missing result is NOT an empty log. Treating it as one wrote
          // [] + the new entry and wiped the whole 24h activity history — which
          // is also the accounts recovery source. Dropping one line is the safe
          // trade; the caller never depends on the return value.
          const err = chrome.runtime.lastError;
          if (err || !res || typeof res !== 'object') return resolve([]);
          const existing = pruneLogs(Array.isArray(res[LOG_KEY]) ? res[LOG_KEY] : []);
          // Newest first: the new entries lead, then whatever survived pruning.
          const merged = newEntries.concat(existing).slice(0, LOG_MAX_ENTRIES);
          chrome.storage.local.set({ [LOG_KEY]: merged }, () => {
            // Push to any open panel so the Logs tab updates live.
            try {
              chrome.runtime.sendMessage({ action: 'logsAppended', entries: newEntries }, () => {
                if (chrome.runtime.lastError) { /* no panel open */ }
              });
            } catch (e) { /* broadcast is best effort */ }
            resolve(merged);
          });
        } catch (e) {
          resolve([]);
        }
      });
    } catch (e) {
      resolve([]);
    }
  });
}

// Fire-and-forget broadcast to any open panel.
//
// A sendMessage() with no callback returns a Promise in MV3, and when no panel
// is listening - which is the normal case, since the panel is usually closed -
// the rejection is unhandled and Chrome files it as "Unchecked runtime.
// lastError: Could not establish connection. Receiving end does not exist."
// Passing a no-op callback that reads lastError marks it handled and clears it.
function broadcast(message) {
  try {
    chrome.runtime.sendMessage(message, () => { void chrome.runtime.lastError; });
  } catch (e) { /* nothing is listening; there is nothing to recover */ }
}

function logEvent(level, source, message, detail) {
  const entry = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    t: Date.now(),
    lvl: level || 'info',
    src: source || 'ext',
    msg: String(message === undefined ? '' : message)
  };
  if (detail !== undefined && detail !== null && detail !== '') {
    entry.detail = safeStringify(detail);
    if (entry.detail.length > 800) entry.detail = entry.detail.slice(0, 800) + '…';
  }
  try {
    appendLogEntries([entry]).catch(() => {});
  } catch (e) { /* logging must never break the worker */ }
  return entry;
}

function pauseTurboFlowOffline() {
  // Disabled to prevent Chrome extension crashes and conflicts
  return;
}

function resumeTurboFlowOffline() {
  // Disabled to prevent Chrome extension crashes and conflicts
  return;
}

// Sync from local storage
function syncFromStorage() {
  chrome.storage.local.get(['downloadPrefix', 'downloadCounter', 'activeChunkNum', 'fileNamingMode', 'namingSeparator', 'automationActive', 'trimSilenceActive', 'downloadStartNumber', 'notificationsEnabled', 'saveTaggedText'], (result) => {
    // While the extension is being reloaded Chrome can invoke this callback with
    // no result at all (runtime.lastError set). Reading result.downloadPrefix
    // then threw "Cannot read properties of undefined" and was filed on the
    // chrome://extensions errors page as an unhandled response. The defaults
    // below are exactly what an empty store means, so there is nothing to retry.
    void chrome.runtime.lastError;
    const values = result || {};
    currentPrefix = values.downloadPrefix || '';
    currentFileNamingMode = values.fileNamingMode || 'custom';
    currentNamingSeparator = values.namingSeparator || 'dash';
    currentCounter = values.downloadCounter || 1;
    // MV3 can evict the worker between two chunks. setChunkNum persists the
    // chunk it was driving, but without reading it back the next download was
    // named from a fresh counter — the source of files stamped 001/002 after a
    // long run had already reached 030.
    activeChunkNum = Math.max(1, parseInt(values.activeChunkNum, 10) || 1);
    currentStartNumber = parseInt(values.downloadStartNumber, 10) || 1;
    currentNotificationsEnabled = values.notificationsEnabled !== false;
    currentSaveTaggedText = values.saveTaggedText === true;
    currentActive = values.automationActive || false;
    currentTrimSilenceActive = values.trimSilenceActive !== undefined ? values.trimSilenceActive : true;

    if (currentActive) {
      pauseTurboFlowOffline();
    } else {
      resumeTurboFlowOffline();
    }
    // Chrome wakes the MV3 worker roughly every 30s while the panel or a batch
    // is alive, and every wake used to re-run this line — the log filled with
    // identical entries. storage.session is cleared when the browser closes,
    // so this logs once per browser session and still marks a real start.
    const initDetail = {
      prefix: currentPrefix, namingMode: currentFileNamingMode, separator: currentNamingSeparator,
      counter: currentCounter, active: currentActive, trim: currentTrimSilenceActive
    };
    try {
      chrome.storage.session.get(['swInitLogged'], (res) => {
        if (chrome.runtime.lastError || !res || res.swInitLogged) return;
        chrome.storage.session.set({ swInitLogged: Date.now() }, () => {
          logEvent('info', 'ext', 'Service worker initialised', initDetail);
        });
      });
    } catch (e) {
      logEvent('info', 'ext', 'Service worker initialised', initDetail);
    }
  });
}

// Initial sync
syncFromStorage();

// Monitor local storage changes dynamically to keep variables updated in memory
chrome.storage.onChanged.addListener((changes) => {
  if (changes.downloadPrefix !== undefined) {
    const next = changes.downloadPrefix.newValue;
    // A running batch owns its prefix. A stray removal — a panel reset, a Clear
    // pressed on a panel that had lost track of the run — used to land here as
    // newValue undefined and turn every remaining chunk into 002.wav, 003.wav
    // while the batch card still read "3. Part 1".
    if (typeof next === 'string' && next.trim() !== '') {
      currentPrefix = next;
    } else if (!currentActive) {
      currentPrefix = '';
    }
  }
  if (changes.fileNamingMode !== undefined) currentFileNamingMode = changes.fileNamingMode.newValue || 'custom';
  if (changes.namingSeparator !== undefined) currentNamingSeparator = changes.namingSeparator.newValue || 'dash';
  if (changes.downloadStartNumber !== undefined) currentStartNumber = parseInt(changes.downloadStartNumber.newValue, 10) || 1;
  if (changes.notificationsEnabled !== undefined) currentNotificationsEnabled = changes.notificationsEnabled.newValue !== false;
  if (changes.saveTaggedText !== undefined) currentSaveTaggedText = changes.saveTaggedText.newValue === true;
  if (changes.trimSilenceActive !== undefined) currentTrimSilenceActive = changes.trimSilenceActive.newValue !== undefined ? changes.trimSilenceActive.newValue : true;
  if (changes.downloadCounter) {
    currentCounter = changes.downloadCounter.newValue || 1;
    activeChunkNum = currentCounter;
    currentVariantChar = 'a';
  }
  if (changes.activeChunkNum !== undefined) {
    const restored = parseInt(changes.activeChunkNum.newValue, 10);
    if (Number.isFinite(restored) && restored >= 1) activeChunkNum = restored;
  }
  if (changes.automationActive !== undefined) {
    currentActive = changes.automationActive.newValue || false;
    if (currentActive) {
      pauseTurboFlowOffline();
    } else {
      resumeTurboFlowOffline();
    }
  }
});

// FIFO Queue of expected downloads from the automation loop
let expectedDownloadsQueue = [];

// downloadId -> the filename already chosen for it. Chrome can fire
// onDeterminingFilename more than once for one download (redirects), and each
// extra event used to take another slot from the queue above.
const resolvedDownloadNames = new Map();

// One generation's ticket -> the name it was given. A repeat event with a NEW
// download id must reuse that name rather than consuming the next chunk's slot.
const resolvedDownloadTickets = new Map();

// A redirect can surface as a fresh download id with the same URL. Remember the
// name by URL for a short window; a later genuine re-download of the same URL
// must still get its own slot.
const resolvedDownloadUrls = new Map();
const URL_DEDUPE_MS = 10000;

// downloadId -> the chunk whose file this is. A suggested filename is not proof
// that the file landed: Chrome can still interrupt the download. The queue is
// only marked done when the download reaches state "complete".
const pendingDownloadProofs = new Map();
const downloadProofTimers = new Map();

// batchId -> chunk numbers with a generation registered during this run. Used
// at batch finish to catch a "done" chunk whose file never made it to disk.
const batchDownloadEvidence = new Map();

// Every FishFlow download lands in this folder under the browser's download
// directory (G:\Downloads\fishflow for Naf). chrome.downloads creates it on first
// use. It has to be applied here as well as in the panel, because this listener
// rewrites the filename and would otherwise drop the folder.
const DOWNLOAD_SUBDIR = 'fishflow/';

// blob URL -> the filename the panel wants for it. A blob URL is unique per
// download, so this is an exact match rather than a guess. Used by the log export
// and by the merged track, both of which name themselves in the panel.
const namedDownloadTargets = new Map();

function registerExpectedDownload(chunkNum, chunkText, variantsCount = 1, batchId = null, runId = null, ticket = null) {
  expectedDownloadsQueue.push({
    chunkNum: chunkNum,
    chunkText: chunkText || '',
    variantChar: 'a',
    variantsRemaining: variantsCount,
    batchId: batchId || null,
    runId: runId || null,
    ticket: ticket || null
  });
  if (batchId) {
    if (!batchDownloadEvidence.has(batchId)) batchDownloadEvidence.set(batchId, new Set());
    batchDownloadEvidence.get(batchId).add(String(chunkNum));
    if (batchDownloadEvidence.size > 50) {
      batchDownloadEvidence.delete(batchDownloadEvidence.keys().next().value);
    }
  }
  logEvent('info', 'registry', `Registered expected download: chunk ${chunkNum}, ${variantsCount} variant(s)`,
    { queueLength: expectedDownloadsQueue.length });
}

function clearExpectedDownloads(why) {
  const had = expectedDownloadsQueue.length;
  expectedDownloadsQueue = [];
  if (had > 0) logEvent('info', 'registry', `Cleared download registry (${had} pending)`, { reason: why || 'unspecified' });
}

// The naming settings a batch was submitted with. The renamer uses the live globals
// (they are copied from exactly these at launch), but the "already on disk?" check
// must use the BATCH's own copy. The globals can be stale or changed mid-run, and a
// check that looks for another batch's filename is worse than no check at all: on
// 17 Nov a batch with no prefix was asked about "5. Part 5-001.wav", a file from a
// batch two runs earlier.
function namingContextFor(batch) {
  const s = (batch && batch.settings) || {};
  return {
    prefix: (batch && batch.prefix && String(batch.prefix).trim()) ? batch.prefix : (s.prefix || ''),
    mode: s.namingMode || 'custom',
    separator: s.separator || 'dash',
    startNumber: Math.max(1, parseInt(s.startNumber, 10) || 1)
  };
}

function currentNamingContext() {
  return {
    prefix: currentPrefix,
    mode: currentFileNamingMode,
    separator: currentNamingSeparator,
    startNumber: currentStartNumber
  };
}

// The one place that decides what a chunk's file is called. The renamer below and
// the "is this chunk already on disk?" check both call it, so the name the check
// looks for can never drift from the name the download actually gets — a drift
// would either skip the wrong chunk or miss the right one.
function buildChunkFileName(chunkNum, chunkText, variantChar, ext, ctx) {
  const c = ctx || currentNamingContext();
  let sep = '-';
  if (c.separator === 'underscore') sep = '_';
  else if (c.separator === 'dot') sep = '.';
  else if (c.separator === 'none') sep = '';

  let cleanPrefix = '';
  if (c.mode === 'custom' && c.prefix) {
    cleanPrefix = sanitizePrefixForFilename(c.prefix);
  } else if (c.mode === 'prompt' && chunkText) {
    cleanPrefix = String(chunkText).trim().split(/\s+/).slice(0, 3).join('_')
      .replace(/[^a-zA-Z0-9_\-\u4e00-\u9fa5]/g, '');
  }

  // Chunk 1 of a batch started at 13 is saved as 013.
  const startNo = Math.max(1, parseInt(c.startNumber, 10) || 1);
  const saveNum = startNo + Math.max(0, (parseInt(chunkNum, 10) || 1) - 1);
  const indexStr = String(saveNum).padStart(3, '0');
  // The first take carries no suffix at all; a re-take appends its letter:
  //   018.wav  018b.wav  018c.wav
  const variantSuffix = variantChar === 'a' ? '' : (variantChar || '');
  const stem = cleanPrefix
    ? `${cleanPrefix}${sep}${indexStr}${variantSuffix}`
    : `${indexStr}${variantSuffix}`;
  return { stem, name: `${DOWNLOAD_SUBDIR}${stem}.${ext}` };
}

// A renamed file is the only proof that a chunk exists which does not depend on the
// page still being alive. The queue used to learn about a finished chunk only from
// the page's own "done" message, so a Stop, a closed tab or a dead worker could
// leave a downloaded chunk looking unfinished — and the next run paid for it twice.
// That is exactly how chunk 4 of "5. Part 4" cost 152 credits instead of 76.
//
// Quiet while the batch runs (the page's own success line already says so); loud
// when the file lands after the batch stopped, because that is the case that saves
// the money.
function markChunkDoneFromDownload(batchId, runId, chunkNum) {
  if (!batchId) return;
  withQueueLock(async () => {
    const batches = await queueGet();
    const batch = batches.find((b) => b.id === batchId);
    if (!batch) return;
    if (runId && batch.runId && batch.runId !== runId) return;
    const chunk = batch.chunks.find((c) => c.index === (Number(chunkNum) - 1));
    if (!chunk || chunk.status === 'done') return;

    const late = batch.status !== 'running';
    chunk.status = 'done';
    chunk.error = null;
    chunk.doneAt = Date.now();
    // A finish audit may have marked this chunk failed while its file was still
    // landing. Re-derive only a settled batch: doing this while it is "running"
    // would flip a finished batch to done before queueBatchFinished arrives, and
    // that message is refused for any batch that is no longer running.
    if (batch.status !== 'running' && batch.status !== 'stopped' && batch.status !== 'held') {
      batch.status = deriveStatus(batch, false);
      if (batch.status === 'done' && !batch.completedAt) batch.completedAt = Date.now();
    }
    batch.stats = computeStats(batch);
    await queueSave(batches);

    if (late) {
      logEvent('warn', 'download',
        `Chunk ${chunkNum}: the file landed after "${batch.name}" stopped — kept as generated, not regenerated`, {
          batch: batch.id, chunk: chunkNum
        });
    }
  });
}

function markChunkFailedFromDownload(batchId, runId, chunkNum, why) {
  if (!batchId) return;
  withQueueLock(async () => {
    const batches = await queueGet();
    const batch = batches.find((b) => b.id === batchId);
    if (!batch) return;
    if (runId && batch.runId && batch.runId !== runId) return;
    const chunk = batch.chunks.find((c) => c.index === (Number(chunkNum) - 1));
    if (!chunk || chunk.status === 'done') return;
    chunk.status = 'failed';
    chunk.error = why || 'The download did not finish';
    if (batch.status !== 'running' && batch.status !== 'stopped' && batch.status !== 'held') {
      batch.status = deriveStatus(batch, false);
    }
    batch.stats = computeStats(batch);
    await queueSave(batches);
    logEvent('warn', 'download', `Chunk ${chunkNum} of "${batch.name}" did not land on disk`, {
      batch: batch.id, chunk: chunkNum, reason: chunk.error
    });
  });
}

// A filename has been decided, but the bytes are not on disk yet. Hold the proof
// until Chrome reports the download complete; a fallback search covers a missed
// onChanged while the worker was asleep.
function recordPendingDownload(downloadId, info) {
  if (!downloadId || !info || !info.batchId) return;
  pendingDownloadProofs.set(downloadId, info);
  if (pendingDownloadProofs.size > 200) {
    const oldest = pendingDownloadProofs.keys().next().value;
    clearTimeout(downloadProofTimers.get(oldest));
    downloadProofTimers.delete(oldest);
    pendingDownloadProofs.delete(oldest);
  }
  scheduleDownloadProofCheck(downloadId, 0, 3);
}

function scheduleDownloadProofCheck(downloadId, attempt, maxAttempts) {
  if (!pendingDownloadProofs.has(downloadId) || attempt >= maxAttempts) return;
  const timer = setTimeout(() => {
    downloadProofTimers.delete(downloadId);
    verifyDownloadProof(downloadId, attempt + 1, maxAttempts);
  }, attempt === 0 ? 2500 : 5000);
  downloadProofTimers.set(downloadId, timer);
}

function verifyDownloadProof(downloadId, attempt, maxAttempts) {
  const proof = pendingDownloadProofs.get(downloadId);
  if (!proof) return;
  if (!chrome.downloads || typeof chrome.downloads.search !== 'function') {
    settleDownloadProof(downloadId, true);
    return;
  }
  chrome.downloads.search({ id: downloadId }, (items) => {
    void chrome.runtime.lastError;
    const item = (items || [])[0];
    if (item && item.state === 'complete') settleDownloadProof(downloadId, true);
    else if (item && item.state === 'interrupted') settleDownloadProof(downloadId, false, item.error || 'The download was interrupted');
    else scheduleDownloadProofCheck(downloadId, attempt, maxAttempts);
  });
}

function settleDownloadProof(downloadId, landed, reason) {
  const proof = pendingDownloadProofs.get(downloadId);
  if (!proof) return;
  clearTimeout(downloadProofTimers.get(downloadId));
  downloadProofTimers.delete(downloadId);
  pendingDownloadProofs.delete(downloadId);
  if (landed) markChunkDoneFromDownload(proof.batchId, proof.runId, proof.chunkNum);
  else markChunkFailedFromDownload(proof.batchId, proof.runId, proof.chunkNum, reason);
}

// ---------------------------------------------------------------------------
// The message listener is registered FIRST, on purpose. Every function it
// calls is a hoisted declaration, and a message can only be delivered after
// this file finishes evaluating, so this placement is safe. It also means a
// typo anywhere else in this file can never stop the extension from working.
// ---------------------------------------------------------------------------
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.action === 'panelPing') {
    onPanelPing().then((resumed) => sendResponse({ ok: true, resumed }));
    return true;
  }

  if (message.action === 'restoreConflicting') {
    restoreConflictingExtensions().then((res) => sendResponse({ ok: true, ...res }));
    return true;
  }

  if (message.action === 'panelClosing') {
    // Fast path for the common case. If Chrome drops this message while the panel
    // is being torn down, the heartbeat catches it within a minute instead.
    onPanelClosing().then(() => sendResponse({ ok: true }));
    return true;
  }

  if (message.action === 'creditMonitorAllowed') {
    creditMonitorAllowed().then((allowed) => sendResponse({ allowed }));
    return true;
  }

  if (message.action === 'contentAlive') {
    // Answer liveness immediately, but let a page also wake a dead service worker.
    // Answering alone is not enough: MV3 could go quiet forever after completion.
    sendResponse({ ok: true, at: Date.now() });
    queueTick('page-alive').catch(() => {});
    return false;
  }

  if (message.action === 'logEvent') {
    logEvent(message.level, message.source, message.message, message.detail);
    sendResponse({ ok: true });
    return false;
  }

  // ---- queue: panel -> worker -------------------------------------------
  if (message.action === 'queueGetAll') {
    Promise.all([queueGet(), queuePausedNow(), getQueueWait()]).then(([batches, paused, wait]) => {
      const next = findNextPendingBatch(batches, paused);
      const busy = batches.some((b) => b.status === 'running' || b.status === 'pending');
      sendResponse({ ok: true, batches, busy, locked: isRunLocked(), paused, wait, nextBatchId: next ? next.id : null });
    }).catch(() => sendResponse({ ok: false, reason: 'queue storage unavailable' }));
    return true;
  }

  if (message.action === 'queueSetPaused') {
    queueSetPaused(message.paused).then((res) => sendResponse(res));
    return true;
  }

  if (message.action === 'queueRequeueBatch') {
    queueRequeueBatch(message.batchId, message.position).then((res) => sendResponse(res));
    return true;
  }

  if (message.action === 'queueHoldBatch') {
    queueHoldBatch(message.batchId).then((res) => sendResponse(res));
    return true;
  }

  if (message.action === 'queuePauseBatch') {
    queuePauseBatch(message.batchId).then((res) => sendResponse(res));
    return true;
  }

  if (message.action === 'queueAddBatch') {
    addBatch(message.batch).then(async (batch) => {
      const batches = await queueGet();
      const busy = batches.some((b) => b.status === 'running' || b.status === 'pending');
      sendResponse({ ok: true, batch, busy });
      // Start submits with enqueueOnly and then calls queueRunNow itself, so the
      // new batch can jump the waiting list. Add to Queue leaves it to the drainer.
      if (!message.enqueueOnly && !isRunLocked()) queueTick('enqueued');
    });
    return true;
  }

  if (message.action === 'queueRunNow') {
    queueRunNow(message.batchId).then((res) => sendResponse(res));
    return true;
  }

  if (message.action === 'queueRunAffordable') {
    // Stale panels still carry the old "Generate what I can afford" button.
    // There is no affordable cut any more: every owed chunk runs until the page
    // itself reports no credits, so this is simply Start.
    queueRunNow(message.batchId).then((res) => sendResponse(res));
    return true;
  }

  if (message.action === 'queueResumeBatch') {
    queueResumeBatch(message.batchId).then((res) => sendResponse(res));
    return true;
  }

  if (message.action === 'queueStopBatch') {
    queueStopBatch(message.batchId, message.reason).then(() => sendResponse({ ok: true }));
    return true;
  }

  if (message.action === 'queueRemoveBatch') {
    // Old name, now recoverable. See queueTrashBatch.
    queueTrashBatch(message.batchId).then((res) => sendResponse(res));
    return true;
  }

  if (message.action === 'queueTrashBatch') {
    queueTrashBatch(message.batchId).then((res) => sendResponse(res));
    return true;
  }

  if (message.action === 'queueTrashFinished') {
    queueTrashFinished().then((res) => sendResponse(res));
    return true;
  }

  if (message.action === 'queueGetTrash') {
    queueGetTrash().then((res) => sendResponse(res));
    return true;
  }

  if (message.action === 'queueRestoreBatch') {
    queueRestoreBatch(message.trashId).then((res) => sendResponse(res));
    return true;
  }

  if (message.action === 'queueDeleteForever') {
    queueDeleteForever(message.trashId).then((res) => sendResponse(res));
    return true;
  }

  if (message.action === 'queueEmptyTrash') {
    queueEmptyTrash().then((res) => sendResponse(res));
    return true;
  }

  if (message.action === 'queueSetCollapsed') {
    queueEditBatch(message.batchId, (b) => { b.collapsed = !!message.collapsed; })
      .then(() => sendResponse({ ok: true }));
    return true;
  }

  if (message.action === 'queueEditChunk') {
    queueEditChunk(message.batchId, message.index, message.text)
      .then((res) => sendResponse(res));
    return true;
  }

  if (message.action === 'queueRetryChunks') {
    queueRetryChunks(message.batchId, message.indices).then((res) => sendResponse(res));
    return true;
  }

  if (message.action === 'queueDuplicateBatch') {
    queueDuplicateBatch(message.batchId).then((res) => sendResponse(res));
    return true;
  }

  if (message.action === 'queueRemoveChunk') {
    queueRemoveChunk(message.batchId, message.index).then((res) => sendResponse(res));
    return true;
  }

  // v4.11.0 (TurboFlow parity): remove several chunks at once, sweep stuck work,
  // import a queue export.
  if (message.action === 'queueRemoveChunks') {
    queueRemoveChunks(message.batchId, message.indices).then((res) => sendResponse(res))
      .catch((e) => sendResponse({ ok: false, reason: String(e && e.message || e) }));
    return true;
  }

  if (message.action === 'queueSweepStuck') {
    queueSweepStuck(message.batchId || null).then((res) => sendResponse(res))
      .catch((e) => sendResponse({ ok: false, reason: String(e && e.message || e) }));
    return true;
  }

  if (message.action === 'queueImportBatches') {
    queueImportBatches(message.batches).then((res) => sendResponse(res))
      .catch((e) => sendResponse({ ok: false, reason: String(e && e.message || e) }));
    return true;
  }

  if (message.action === 'queueClearFinished') {
    queueClearFinished().then((res) => sendResponse(res));
    return true;
  }

  if (message.action === 'queueCreditForecast') {
    queueCreditForecast(message.token, message.teamId, message.lengths, message.autoTagAll, message.mode)
      .then((res) => sendResponse(res));
    return true;
  }

  // ---- queue: content script -> worker ----------------------------------
  if (message.action === 'queueChunkUpdate') {
    queueChunkUpdate(message.batchId, message.index, message.status, message.error, message.runId)
      .then((res) => sendResponse(res || { ok: true }));
    return true;
  }

  if (message.action === 'queueBatchFinished') {
    queueBatchFinished(message.batchId, message.reason, message.runId).then((res) => sendResponse(res || { ok: true }));
    return true;
  }

  if (message.action === 'checkExistingFile') {
    beginChunkReview(message.batchId, message.chunkNum, message.chunkText)
      .then((res) => sendResponse(res || { ok: true, file: null }));
    return true;
  }

  if (message.action === 'resolveReview') {
    resolveChunkReview(message.batchId, message.choice).then((res) => sendResponse(res || { ok: true }));
    return true;
  }

  if (message.action === 'getLogs') {
    chrome.storage.local.get([LOG_KEY], (res) => {
      const pruned = pruneLogs(Array.isArray(res && res[LOG_KEY]) ? res[LOG_KEY] : []);
      // Persist the prune so storage does not keep growing with dead entries.
      if (pruned.length !== ((res && res[LOG_KEY]) || []).length) {
        chrome.storage.local.set({ [LOG_KEY]: pruned });
      }
      sendResponse({ ok: true, entries: pruned });
    });
    return true;
  }

  if (message.action === 'clearLogs') {
    chrome.storage.local.set({ [LOG_KEY]: [] }, () => {
      chrome.runtime.sendMessage({ action: 'logsCleared' }, () => {
        if (chrome.runtime.lastError) { /* no panel open */ }
      });
      sendResponse({ ok: true });
    });
    return true;
  }

  if (message.action === 'restoreLogs') {
    const incoming = Array.isArray(message.entries) ? message.entries : [];
    const kept = Array.isArray(message.keep) ? message.keep : [];
    const merged = pruneLogs(incoming.concat(kept)).slice(0, LOG_MAX_ENTRIES);
    chrome.storage.local.set({ [LOG_KEY]: merged }, () => {
      chrome.runtime.sendMessage({ action: 'logsCleared' }, () => {
        if (chrome.runtime.lastError) { /* no panel open */ }
      });
      sendResponse({ ok: true, entries: merged });
    });
    return true;
  }

  // ---- tagged text export (v4.17.0) -------------------------------------
  if (message.action === 'chunkTagged') {
    // The tagged text of one chunk, kept until the batch settles and then
    // written to fishflow/<prefix> - tagged.txt.
    noteTaggedChunk(message.batchId, message.chunkNum, message.text)
      .then(() => sendResponse({ ok: true }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }

  // ---- accounts ledger (v4.10.0) ---------------------------------------
  if (message.action === 'accountObserved') {
    observeAccount(message.teamId, !!message.fresh).then(() => sendResponse({ ok: true })).catch(() => sendResponse({ ok: false }));
    return true;
  }

  if (message.action === 'teamSnapshot') {
    mergeTeamSnapshot(message, sender).then(() => sendResponse({ ok: true })).catch(() => sendResponse({ ok: false }));
    return true;
  }

  if (message.action === 'accountsCheck') {
    checkCurrentAccount(message.teamId || null).then(sendResponse).catch((e) => {
      logEvent('error', 'accounts', 'Manual check crashed', String(e && e.stack || e));
      sendResponse({ ok: false, reason: 'internal error: ' + String(e && e.message || e) });
    });
    return true;
  }

  if (message.action === 'accountsForget') {
    forgetAccount(message.teamId).then(sendResponse).catch(() => sendResponse({ ok: false }));
    return true;
  }

  if (message.action === 'accountsReorder') {
    reorderAccounts(message.accountOrder).then(sendResponse).catch(() => sendResponse({ ok: false }));
    return true;
  }

  if (message.action === 'accountsGet') {
    // Repair pass first: any row wiped by the old reload bug is rebuilt from
    // the activity log before the panel renders. It never overwrites live rows
    // and must never be able to break the read itself.
    restoreAccountsFromLogs()
      .catch(() => 0)
      .then(() => readAccountsLedger())
      .then((ledger) => {
        // A transient failed read is NOT an empty ledger. Tell the panel to
        // keep its last good render instead of briefly showing "0 recorded".
        if (!ledger) return sendResponse({ ok: false, reason: 'storage unavailable' });
        sendResponse({ ok: true, ledger });
      });
    return true;
  }

  if (message.action === 'getCreditsFromApi') {
    fetchCreditsFromApi(message.token, message.teamId).then(sendResponse);
    return true; // keep the message channel open for the async reply
  }

  if (message.action === 'enhanceTextFromApi') {
    enhanceTextFromApi(message.token, message.teamId, message.text, message.version).then(sendResponse);
    return true;
  }

  if (message.action === 'startAutomation') {
    logEvent('info', 'run', 'Automation started', { chunks: message.chunks ? message.chunks.length : undefined, tabId: sender && sender.tab ? sender.tab.id : undefined });
    currentActive = true;
    clearExpectedDownloads('automation started');
    activeChunkNum = 1;
    currentVariantChar = 'a';
    chrome.storage.local.set({ automationActive: true });
    pauseTurboFlowOffline();
  } else if (message.action === 'stopAutomation' || message.action === 'batchDone') {
    logEvent('info', 'run', message.action === 'batchDone' ? 'Batch finished' : 'Automation stopped');
    currentActive = false;
    clearExpectedDownloads(message.action);
    chrome.storage.local.set({ automationActive: false });
    resumeTurboFlowOffline();
  } else if (message.action === 'registerDownload') {
    registerExpectedDownload(message.chunkNum, message.chunkText, message.variantsCount || 1,
      message.batchId || null, message.runId || null, message.ticket || null);
  } else if (message.action === 'registerNamedDownload') {
    // The panel names its own blob downloads here (log export, trimmed WAV),
    // because a download listener can only suggest a name and a blob has none of
    // its own. See onDeterminingFilename.
    if (message.url && message.filename) {
      const record = message.ticket || message.batchId || message.chunkNum
        ? {
            filename: message.filename,
            ticket: message.ticket || null,
            batchId: message.batchId || null,
            runId: message.runId || null,
            chunkNum: message.chunkNum || null,
            variant: message.variant || 'a'
          }
        : message.filename;
      namedDownloadTargets.set(message.url, record);
      if (namedDownloadTargets.size > 20) {
        namedDownloadTargets.delete(namedDownloadTargets.keys().next().value);
      }
    }
  } else if (message.action === 'setChunkNum') {
    activeChunkNum = message.chunkNum;
    currentChunkText = message.chunkText || '';
    currentVariantChar = 'a';
    chrome.storage.local.set({ activeChunkNum: activeChunkNum });
    logEvent('info', 'registry', `Active chunk set to ${activeChunkNum}`, {
      prefix: currentPrefix, namingMode: currentFileNamingMode, separator: currentNamingSeparator
    });
  } else if (message.action === 'clearPrefix') {
    clearExpectedDownloads('clearPrefix');
    chrome.storage.local.remove(['downloadPrefix', 'downloadCounter', 'automationActive'], () => {
      currentPrefix = '';
      currentCounter = 1;
      activeChunkNum = 1;
      currentChunkText = '';
      currentVariantChar = 'a';
      currentActive = false;
      resumeTurboFlowOffline();
    });
  } else if (message.action === 'creditsUpdate') {
    // Only a real number is stored. Writing undefined here removes the key, and
    // the panel's storage listener then reads newValue undefined and used to
    // throw on .toLocaleString() while drawing the Credits pill. Number(null) is
    // 0, so a null payload has to be rejected by hand or it blanks the balance.
    const raw = message.credits;
    const balance = Number(raw);
    const usable = raw !== null && raw !== undefined && raw !== '' && Number.isFinite(balance);
    if (usable) chrome.storage.local.set({ cachedCredits: balance });
    noteAccountCredits(message.teamId, usable ? balance : NaN);
    // A reported balance never starts work by itself. Only an explicit Run /
    // Retry launches a batch; the page's own 402 is the one stop signal.
  }
});

// ---------------------------------------------------------------------------
// BATCH QUEUE (v4.0.0)
// The service worker OWNS the queue. The side panel is only a renderer, so
// closing the panel mid-run never stops the chain.
//
// Design notes that matter:
//  * Every batch carries a SNAPSHOT of the naming settings taken at submit time.
//    That is what lets each queued batch keep its own prefix even though the user
//    keeps typing new ones in the panel between submissions.
//  * The run lock has a stale timeout. A leaked lock would otherwise wedge the
//    queue permanently with no visible symptom.
//  * The inter-batch cooldown is stored as a DEADLINE, not just a timer. The timer
//    is only an optimisation; if the worker is killed during the wait, any later
//    message re-evaluates queueTick() and starts the batch if the deadline passed.
// ---------------------------------------------------------------------------
const Q_KEY = 'faaBatches';
const Q_ACTIVE = 'faaActiveBatchId';
const Q_COOLDOWN = 'faaCooldownUntil';
const Q_TRASH = 'faaTrash';
const Q_PANEL_SEEN = 'faaPanelSeenAt';
// Set when the panel reports it is closing, cleared by the next heartbeat. A run
// gets PANEL_REOPEN_GRACE_MS to have the panel reopened before it is suspended, so
// closing the panel by accident mid-generation costs nothing.
const Q_PANEL_CLOSED = 'faaPanelClosedAt';
const PANEL_REOPEN_GRACE_MS = 10000;
// The extension only works while the side panel is open. The panel writes a
// heartbeat into storage; if it stops, the panel is closed.
const PANEL_PING_MS = 10000;
const PANEL_STALE_MS = 60000;
const INTER_BATCH_COOLDOWN_MS = 10000;
const RUN_LOCK_STALE_MS = 120000;
// Removed batches are recoverable for two days, then swept. Long enough to notice
// a mis-click, short enough that the queue view does not grow without bound.
const TRASH_TTL_MS = 48 * 60 * 60 * 1000;

// v4.12.0 queue control.
// Q_PAUSED: auto-advance is off. The running batch is never touched by it. Run
// next only reorders the queue; Resume queue is the explicit action that starts it.
// Q_WAIT: why the queue is not starting the batch it wants to start, so the panel
// can say "waiting on X" instead of looking frozen. { reason, detail, batchId, at }.
const Q_PAUSED = 'faaQueuePaused';
const Q_WAIT = 'faaQueueWait';
// A batch interrupted by a page halt (worker probe false alarm, tab reloaded or
// closed) is relaunched where it left off this many times before it is stopped.
const MAX_INTERRUPTIONS = 3;
// Watchdog: consecutive heartbeats on which the running batch's page did not
// confirm it is still driving that batch, before the run is declared dead.
const WATCHDOG_MISSES = 3;
const WATCHDOG_GRACE_MS = 20000;
const WATCHDOG_INTERVAL_MS = 5000;

let watchdogCheck = null;
let runLock = null;            // { batchId, since }
let queueTimer = null;
let panelClosedWarned = false;  // so the "panel is closed" line is logged once, not every retry
let lastWaitLogKey = '';        // so "X waits for Y" is logged once per pair, not every 10s
let watchdogMisses = { batchId: null, count: 0 };

// ---------------------------------------------------------------------------
// CROSS-EXTENSION CONFLICT GUARD (v4.15.0)
// ---------------------------------------------------------------------------
// Both TurboFlow builds register a download-naming hook. The Official build
// suggests a name even for downloads it did not start, which can overwrite a
// FishFlow clip's name. While a run owns the browser, the two builds are
// switched off, and only the ones we switched off are switched back on.
//
// The list is persisted, so an MV3 worker eviction cannot leave another
// extension disabled forever. Disabling happens immediately before the page is
// handed the batch: a launch that is refused earlier must not touch them.
const CONFLICT_EXTENSION_IDS = Object.freeze([
  'hphnmcphiedhkcpgffemcnhghainbpai', // TurboFlow Offline
  'bnfjjfgjpdagdiiiifdkjbjnadgdjaoe'  // TurboFlow Official
]);
const CONFLICT_RESTORE_KEY = 'ffConflictingDisabledIds';

async function getConflictRestoreIds() {
  let res;
  try { res = await chrome.storage.local.get([CONFLICT_RESTORE_KEY]); }
  catch (e) { return []; }
  const list = res && res[CONFLICT_RESTORE_KEY];
  return Array.isArray(list)
    ? list.filter((id) => CONFLICT_EXTENSION_IDS.includes(id))
    : [];
}

async function setConflictRestoreIds(ids) {
  try { await chrome.storage.local.set({ [CONFLICT_RESTORE_KEY]: ids }); }
  catch (e) { logEvent('warn', 'extensions', 'Could not save the conflict-guard restore list'); }
}

async function setConflictExtensionEnabled(id, enabled) {
  if (!chrome.management || !chrome.management.setEnabled) return false;
  try {
    await chrome.management.setEnabled(id, enabled);
    return true;
  } catch (e) {
    const why = (e && e.message) || 'Chrome refused the call';
    logEvent('warn', 'extensions', `Could not ${enabled ? 'enable' : 'disable'} extension ${id}: ${why}`);
    return false;
  }
}

async function disableConflictingExtensions() {
  let setting;
  try { setting = await chrome.storage.local.get(['disableConflictingExtensions']); }
  catch (e) { return []; }
  if (setting && setting.disableConflictingExtensions === false) return [];
  if (!chrome.management || !chrome.management.getAll) return [];

  let all;
  try { all = await chrome.management.getAll(); }
  catch (e) {
    logEvent('warn', 'extensions', 'Could not read installed extensions for the conflict guard');
    return [];
  }
  if (!Array.isArray(all)) return [];

  const already = await getConflictRestoreIds();
  const targets = CONFLICT_EXTENSION_IDS.filter((id) => {
    const info = all.find((x) => x && x.id === id && x.type === 'extension');
    return info && info.enabled !== false && !already.includes(id);
  });
  const disabled = [];
  for (const id of targets) {
    if (await setConflictExtensionEnabled(id, false)) disabled.push(id);
  }
  if (disabled.length) {
    await setConflictRestoreIds(already.concat(disabled));
    logEvent('info', 'extensions', `Disabled conflicting extensions for this run: ${disabled.join(', ')}`);
  }
  return disabled;
}

// Failures stay in the list so the panel's user-gesture retry can pick them up.
async function restoreConflictingExtensions() {
  const ids = await getConflictRestoreIds();
  if (!ids.length) return { restored: [], pending: [] };
  const restored = [];
  const pending = [];
  for (const id of ids) {
    if (await setConflictExtensionEnabled(id, true)) restored.push(id);
    else pending.push(id);
  }
  await setConflictRestoreIds(pending);
  if (restored.length) {
    logEvent('info', 'extensions', `Re-enabled extensions after the run: ${restored.join(', ')}`);
  }
  if (pending.length) {
    logEvent('warn', 'extensions', `Chrome refused to re-enable ${pending.length} extension(s); the panel will retry`, { pending });
  }
  return { restored, pending };
}

// Every queue mutation is a read-modify-write of the WHOLE batches array. If two
// of them overlap, the second saves a copy taken before the first landed and the
// update is silently lost. That is not theoretical: it made a finished batch look
// unfinished and got it relaunched from chunk 1, re-downloading every file.
//
// So every mutation goes through this chain and runs strictly one at a time.
//
// Every queue mutation goes through this one chain, so no two operations can
// ever read-modify-write the batch list at the same time.
//
// It is deliberately NOT re-entrant. An earlier version tracked depth in a
// global counter and ran nested calls inline; that let an UNRELATED message
// arriving mid-write run inline too, which is exactly how a finished batch got
// rewritten back to "generating" and relaunched. Nested work therefore calls
// the *_unlocked variants below instead of re-entering the lock.
let queueWriteChain = Promise.resolve();

function withQueueLock(fn) {
  const guarded = () => Promise.resolve().then(fn);
  const run = queueWriteChain.then(guarded, guarded);
  queueWriteChain = run.then(() => {}, () => {});
  return run;
}

function qId() {
  return 'b-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7);
}

function computeStats(batch) {
  const s = { total: batch.chunks.length, pending: 0, generating: 0, done: 0, failed: 0, stopped: 0 };
  for (const c of batch.chunks) {
    if (c.status === 'done') s.done++;
    else if (c.status === 'failed') s.failed++;
    else if (c.status === 'stopped') s.stopped++;
    else if (c.status === 'generating' || c.status === 'downloading') s.generating++;
    // Anything else is work still to do. A chunk stored as "deferred" by an
    // older build lands here too, so it runs instead of waiting forever.
    else s.pending++;
  }
  return s;
}

// Status is always derived from chunk state so the display can never drift.
function deriveStatus(batch, wasRunning) {
  const s = computeStats(batch);
  const finished = s.pending === 0 && s.generating === 0;
  if (!finished) return wasRunning ? 'running' : 'pending';
  if (s.failed === 0 && s.stopped === 0) return 'done';
  // Nothing was generated and nothing broke: the balance simply ran out, so
  // report "stopped" and leave Start and Retry available rather than "failed".
  if (s.done === 0 && s.failed === 0) return 'stopped';
  if (s.done === 0) return 'failed';
  return 'partial';
}

// Credits this batch still has to spend, at the billed rate (see credits.js).
// Already-generated chunks are excluded because the live balance has already
// been debited for them. Everything still owed counts, including a chunk left
// over from an older build's "Waiting on credits" state: the forecast should
// not pretend that work is free now that the guessing is gone.
function remainingCredits(batch) {
  const autoTag = !!(batch.settings && batch.settings.autoTagAll);
  let total = 0;
  for (const c of batch.chunks) {
    if (c.status === 'done') continue;
    total += FishFlowCredits.chunkCredits(c.chars || (c.text ? c.text.length : 0), autoTag, c.taggedChars);
  }
  return total;
}

function queueGet() {
  return new Promise((resolve) => {
    chrome.storage.local.get([Q_KEY], (res) => {
      const list = Array.isArray(res && res[Q_KEY]) ? res[Q_KEY] : [];
      // Defensive: a malformed entry must not blank the whole queue.
      resolve(list.filter((b) => b && b.id && Array.isArray(b.chunks) && b.settings));
    });
  });
}

function queueSave(batches) {
  return new Promise((resolve) => {
    chrome.storage.local.set({ [Q_KEY]: batches }, () => {
      broadcastQueue();
      resolve();
    });
  });
}

function broadcastQueue() {
  try {
    chrome.runtime.sendMessage({ action: 'queueChanged' }, () => {
      if (chrome.runtime.lastError) { /* no panel open */ }
    });
  } catch (e) { /* best effort */ }
}

function makeBatch({ name, prefix, chunks, settings, tabId, creditAcknowledged }) {
  const now = Date.now();
  return {
    id: qId(),
    // Name is assigned by the worker, which knows the real queue length. The panel
    // may hold a stale copy, so it must not decide this.
    name: name || ('Batch ' + (now % 1000)),
    prefix: prefix || '',
    // The tab the batch was started from (v4.7.1). Null for batches queued by an
    // older panel; those fall back to any tab that answers.
    tabId: typeof tabId === 'number' ? tabId : null,
    createdAt: now,
    status: 'pending',
    collapsed: false,
    settings: settings || {},
    // Set only when the user pressed Continue anyway on a submit warning that
    // said this batch could not be paid for. The launch pre-flight still
    // reports the shortfall, but does not park the queue behind a second
    // identical dialog the user already answered.
    creditAcknowledged: creditAcknowledged === true,
    chunks: chunks.map((c, i) => ({
      index: i,
      text: c,
      chars: c.length,
      status: 'pending',
      error: null,
      attempts: 0
    })),
    stats: null,
    startedAt: null,
    completedAt: null
  };
}

function addBatch(input) {
  return withQueueLock(async () => {
const batches = await queueGet();
const batch = makeBatch(input);
batch.name = nextBatchName(batches);
batch.stats = computeStats(batch);
batches.push(batch);
await queueSave(batches);
logEvent('success', 'run', `Queued ${batch.name}`, {
  chunks: batch.chunks.length,
  characters: batch.chunks.reduce((a, c) => a + c.chars, 0),
  prefix: batch.prefix || '(none)'
});
return batch;

  });
}

// Names must be unique and must not go backwards. Counting only the live batches
// (the old rule) made a fifth batch "Batch 2" whenever three had finished, so two
// cards with the same name sat side by side. The next number is one past the
// highest "Batch N" anywhere in the queue.
function nextBatchName(batches) {
  let max = 0;
  for (const b of batches) {
    const m = /^Batch (\d+)$/.exec(String(b.name || '').trim());
    if (m) max = Math.max(max, parseInt(m[1], 10));
  }
  return 'Batch ' + (max + 1);
}

function queuePausedNow() {
  return new Promise((resolve) => {
    chrome.storage.local.get([Q_PAUSED], (res) => { void chrome.runtime.lastError; resolve(!!(res && res[Q_PAUSED])); });
  });
}

// The queue's one picker. Only "pending" batches are in the queue: a stopped,
// failed or partial batch stays out until the user adds it back. The old fallback
// that grabbed any non-running batch with a pending chunk is gone, because it made
// a batch the user had taken out of the queue start again by itself.
//
// A batch the user asked for explicitly (startRequested) goes first, and it is the
// only thing that may start while auto-advance is paused.
function findNextPendingBatch(batches, paused) {
  const queued = batches.filter((b) => b.status === 'pending');
  const requested = queued.find((b) => b.startRequested);
  // A requested batch stays the named next batch even while auto-advance is
  // paused. Pausing is persistent: it is never bypassed by a panel heartbeat or
  // an earlier Run next click.
  return requested || queued[0] || null;
}

function queueSetPaused(paused) {
  return new Promise((resolve) => {
    chrome.storage.local.set({ [Q_PAUSED]: !!paused }, async () => {
      await setQueueWait(paused ? { reason: 'paused' } : null);
      logEvent('info', 'run', paused ? 'Automatic queue progression paused' : 'Automatic queue progression resumed');
      if (!paused) await queueTick('queue-resumed');
      else broadcastQueue();
      resolve({ ok: true, paused: !!paused });
    });
  });
}

function queueRequeueBatch(batchId, position) {
  return withQueueLock(async () => {
    const batches = await queueGet();
    const batch = batches.find((b) => b.id === batchId);
    if (!batch) return { ok: false, reason: 'not found' };
    if (batch.status === 'running' || batch.status === 'pending') return { ok: false, reason: 'already queued' };
    if (!requeueBatchInPlace(batches, batch, position === 'next' ? 'next' : 'back')) {
      await queueSave(batches);
      return { ok: false, reason: 'nothing left to run' };
    }
    delete batch.startRequested;
    await queueSave(batches);
    logEvent('info', 'run', `Queued "${batch.name}" after the active batch`, { position: position || 'back' });
    if (!runningBatch(batches)) await queueTickUnlocked('requeued');
    else scheduleQueueAlarm(1500);
    return { ok: true, queued: true, status: batch.status };
  });
}

// Exclude upcoming work without stopping it as a failed/interrupted run. It is
// intentionally different from Stop: no chunks are converted to stopped, and no
// page message is sent. One Queue action puts it back without losing progress.
function queueHoldBatch(batchId) {
  return withQueueLock(async () => {
    const batches = await queueGet();
    const batch = batches.find((b) => b.id === batchId);
    if (!batch) return { ok: false, reason: 'not found' };
    if (batch.status === 'running') return { ok: false, reason: 'running' };
    if (batch.status === 'pending') batch.heldFrom = 'pending';
    batch.status = 'held';
    batch.holdReason = 'Excluded from automatic progression';
    delete batch.startRequested;
    batch.stats = computeStats(batch);
    await queueSave(batches);
    logEvent('info', 'run', `Excluded "${batch.name}" from the queue; its chunks are preserved`);
    if (!runningBatch(batches)) await queueTickUnlocked('batch-held');
    return { ok: true };
  });
}

function queuePauseBatch(batchId) {
  return withQueueLock(async () => {
    const batches = await queueGet();
    const batch = batches.find((b) => b.id === batchId);
    if (!batch) return { ok: false, reason: 'not found' };
    if (batch.status !== 'running') return { ok: false, reason: 'not running' };
    const targetId = await tabIdForBatch(batch);
    if (typeof targetId !== 'number') return { ok: false, reason: 'no fish.audio text-to-speech tab' };
    const res = await new Promise((r) => chrome.tabs.sendMessage(targetId, {
      action: 'pauseAutomation', batchId, runId: batch.runId || null
    }, r)).catch(() => null);
    if (!res || !res.ok) return { ok: false, reason: 'the page did not accept it' };
    batch.suspended = true;
    batch.suspendedAt = Date.now();
    batch.suspendedReason = 'paused by you';
    await queueSave(batches);
    return { ok: true };
  });
}

// Put a batch back into the queue: every chunk it still owes (failed, stopped,
// deferred) becomes pending again and its per-run bookkeeping starts fresh.
// position: 'back' (after everything queued), 'next' (after the running batch and
// any batch already asked to run next) or 'keep'. Returns false when the batch has
// nothing left to generate.
function requeueBatchInPlace(batches, batch, position) {
  for (const c of batch.chunks) {
    if (c.status === 'failed' || c.status === 'stopped' || c.status === 'deferred' ||
        c.status === 'generating' || c.status === 'downloading') {
      c.status = 'pending';
      c.error = null;
    }
  }
  batch.stats = computeStats(batch);
  if (batch.stats.pending === 0) {
    batch.status = deriveStatus(batch, false);
    return false;
  }
  batch.status = 'pending';
  batch.completedAt = null;
  batch.autoRetried = false;
  batch.interruptions = 0;
  batch.creditAcknowledged = false;
  delete batch.holdReason;
  delete batch.creditParked;
  delete batch.creditParkedAt;
  delete batch.creditParkedAvailable;
  if (batch.suspended) { delete batch.suspended; delete batch.suspendedAt; delete batch.suspendedReason; }

  if (position === 'back' || position === 'next') {
    const at = batches.indexOf(batch);
    if (at >= 0) batches.splice(at, 1);
    let insert;
    if (position === 'back') {
      insert = batches.length;
    } else {
      insert = 0;
      batches.forEach((b, i) => {
        if (b.status === 'running' || (b.status === 'pending' && b.startRequested)) insert = i + 1;
      });
    }
    batches.splice(insert, 0, batch);
  }
  return true;
}

// ---- wait reason ------------------------------------------------------------
function getQueueWait() {
  return new Promise((resolve) => {
    chrome.storage.local.get([Q_WAIT], (res) => { void chrome.runtime.lastError; resolve((res && res[Q_WAIT]) || null); });
  });
}

// Record (or clear, with null) why the queue is holding. Broadcast only on a real
// change, so a 5 second retry loop does not repaint the panel every 5 seconds.
async function setQueueWait(wait) {
  const prev = await getQueueWait();
  const key = (w) => (w ? `${w.reason}|${w.batchId || ''}|${JSON.stringify(w.detail || null)}` : '');
  if (key(prev) === key(wait)) return;
  const value = wait ? { reason: wait.reason, batchId: wait.batchId || null, detail: wait.detail || null, at: Date.now() } : null;
  await new Promise((r) => chrome.storage.local.set({ [Q_WAIT]: value }, r));
  broadcastQueue();
}

// ---- run lock -------------------------------------------------------------

// The queue itself is the authority on whether a run is in flight. It lives in
// chrome.storage.local, so unlike an in-memory flag it survives the service
// worker being evicted, which MV3 does after roughly 30 seconds idle. An
// in-memory lock cannot do that job: when the worker is torn down the lock goes
// with it, and the next queued batch starts alongside one that is still running.
function runningBatch(batches) {
  return batches.find((b) => b.status === 'running') || null;
}

function matchesRunCommand(message, batchId, runId) {
  return message && message.batchId === batchId && !!message.runId && message.runId === runId;
}

function acquireRunLock(batchId) {
  const now = Date.now();
  if (runLock) {
    const held = now - runLock.since;
    if (held < RUN_LOCK_STALE_MS && runLock.batchId !== batchId) {
      return false;
    }
    if (held >= RUN_LOCK_STALE_MS) {
      logEvent('warn', 'run', `Took over a stale run lock (held ${Math.round(held / 1000)}s)`, { previous: runLock.batchId });
    }
  }
  runLock = { batchId, since: now };
  return true;
}

// Keep the lock warm while a batch is demonstrably alive. Without this, "since"
// stayed pinned to the moment of acquisition, so after RUN_LOCK_STALE_MS the lock
// declared itself stale mid-run and the next queued batch launched in parallel.
function touchRunLock(batchId) {
  if (runLock && runLock.batchId === batchId) runLock.since = Date.now();
}

function releaseRunLock(batchId) {
  if (runLock && runLock.batchId === batchId) runLock = null;
}

// The lock exists to guard a batch that is running. When the queue says that
// batch is no longer running (stopped, finished, rehydrated after a worker
// restart), the lock is a leftover and used to refuse every Start for up to two
// minutes, which looked like a dead play button. Drop it.
function reconcileRunLock(batches) {
  if (!runLock) return;
  const owner = (batches || []).find((b) => b.id === runLock.batchId);
  if (!owner || owner.status !== 'running') runLock = null;
}

function isRunLocked() {
  if (!runLock) return false;
  if (Date.now() - runLock.since >= RUN_LOCK_STALE_MS) {
    runLock = null;
    return false;
  }
  return true;
}

// ---- panel liveness -------------------------------------------------------
//
// Nothing may start or continue unless the side panel is open. Two mechanisms,
// because neither alone is trustworthy:
//
//   * A close event, which is instant but can be dropped by Chrome while the
//     panel is being torn down.
//   * A heartbeat the panel writes to storage every 10s. If it goes stale the
//     panel is gone, whatever happened to that message.
//
// The heartbeat lives in chrome.storage.local rather than a variable for the same
// reason the run lock does not: MV3 evicts this worker after ~30s idle, and an
// in-memory flag would forget a run that is still going.

function panelSeenAt() {
  return new Promise((resolve) => {
    chrome.storage.local.get([Q_PANEL_SEEN], (res) => resolve((res && res[Q_PANEL_SEEN]) || 0));
  });
}

async function panelClosedAt() {
  return new Promise((resolve) => {
    chrome.storage.local.get([Q_PANEL_CLOSED], (res) => resolve((res && res[Q_PANEL_CLOSED]) || 0));
  });
}

async function isPanelOpen() {
  // A panel that announced it was closing is treated as open only for the grace
  // window. Stored as a timestamp so a worker eviction cannot extend or lose it.
  const closed = await panelClosedAt();
  if (closed > 0) return Date.now() - closed < PANEL_REOPEN_GRACE_MS;
  const seen = await panelSeenAt();
  // Never seen means the panel has not been opened since install, in which case
  // there is nothing to run anyway.
  return seen > 0 && Date.now() - seen < PANEL_STALE_MS;
}

// Suspend a live run because the panel went away. This is the same mechanism as
// pressing Pause: the page's chunk loop halts with its state intact and re-runs the
// in-flight chunk on resume, so nothing is lost.
//
// The batch deliberately KEEPS status "running". It still owns the single run slot,
// and that is exactly what stops a second batch from starting while it waits for
// you to come back. Only the card's appearance changes, via batch.suspended.
// Assumes the queue lock is already held. queueTickUnlocked() and
// queueChunkUpdate() both call this from inside their own locked section, and
// withQueueLock is deliberately NOT re-entrant, so they must use this variant.
// Everything else goes through suspendForClosedPanel() below.
// The tab a batch is driving: the one it was launched on when that tab is still a
// fish.audio TTS tab, otherwise the first one. Stop, pause and resume used to go
// to tabs[0] blindly, so with two fish.audio tabs open a Stop could land on the
// wrong page and leave the real run going.
async function tabIdForBatch(batch) {
  const tabs = await new Promise((r) => chrome.tabs.query({ url: FISH_TTS_QUERY }, r));
  if (!tabs || !tabs.length) return null;
  const own = batch && typeof batch.tabId === 'number' ? tabs.find((t) => t.id === batch.tabId) : null;
  const pick = own || tabs[0];
  return pick && typeof pick.id === 'number' ? pick.id : null;
}

async function suspendForClosedPanelUnlocked(reason) {
  const batches = await queueGet();
  const batch = runningBatch(batches);
  if (!batch || batch.suspended) return false;

  const targetId = await tabIdForBatch(batch);
  if (typeof targetId === 'number') {
    try {
      chrome.tabs.sendMessage(targetId, { action: 'pauseAutomation', batchId: batch.id, runId: batch.runId || null }, () => { void chrome.runtime.lastError; });
    } catch (e) { /* the tab is gone; the batch is already parked */ }
  }

  batch.suspended = true;
  batch.suspendedAt = Date.now();
  batch.suspendedReason = reason || 'the side panel was closed';
  await queueSave(batches);
  logEvent('warn', 'run', `Suspended "${batch.name}" — ${batch.suspendedReason}. Reopen the panel to carry on.`, {
    batch: batch.id
  });
  broadcast({ action: 'queueChanged' });
  return true;
}

function suspendForClosedPanel(reason) {
  return withQueueLock(() => suspendForClosedPanelUnlocked(reason));
}

// Every queue mutation is a whole-array read-modify-write, so resuming has to be
// in the same chain as everything else. It used to run outside it: the resume
// cleared batch.suspended, then queueBatchFinished's write landed with the copy it
// had read a moment earlier, and the flag came back. A finished batch therefore
// stayed "resumable", and since the panel pings every 10 seconds, the worker
// resumed it, the page reported "finished", and the done notification fired again
// — every 10 seconds, forever. That is the toast loop from 29 Oct.
//
// The lock is taken twice, not held across the tab message. A tab that is gone or
// busy never answers, and awaiting that while holding the chain would stall every
// queue write in the worker.
async function resumeSuspendedBatch(reason) {
  const target = await withQueueLock(async () => {
    const batches = await queueGet();
    const batch = batches.find((b) => b.suspended && b.status === 'running');
    // A manual pause is persistent. Only the explicit Resume action clears it.
    if (batch && batch.suspendedReason === 'paused by you') return null;

    if (!batch) {
      // Nothing runnable is suspended. Clear any leftover flag so the next
      // heartbeat cannot pick a finished batch up again.
      const stale = batches.find((b) => b.suspended);
      if (stale) {
        stale.suspended = false;
        delete stale.suspendedAt;
        delete stale.suspendedReason;
        await queueSave(batches);
        logEvent('info', 'run', `Cleared a stale suspend flag on "${stale.name}"`, { status: stale.status });
        broadcast({ action: 'queueChanged' });
      }
      return null;
    }
    return { id: batch.id, name: batch.name, tabId: batch.tabId, runId: batch.runId || null };
  });

  if (!target) return false;

  const tabId = await tabIdForBatch(target);
  if (typeof tabId !== 'number') {
    // No page to resume on. Stay suspended rather than claiming otherwise.
    return false;
  }

  let ok = false;
  try {
    const res = await new Promise((r) => chrome.tabs.sendMessage(tabId, { action: 'resumeAutomation', batchId: target.id, runId: target.runId }, r));
    ok = !!(res && res.ok);
  } catch (e) { ok = false; }
  if (!ok) return false;

  return withQueueLock(async () => {
    const batches = await queueGet();
    const batch = batches.find((b) => b.id === target.id);
    if (!batch) return false;
    batch.suspended = false;
    delete batch.suspendedAt;
    delete batch.suspendedReason;
    await queueSave(batches);
    touchRunLock(batch.id);
    logEvent('info', 'run', `Resumed "${batch.name}"`, { reason: reason || 'the side panel was reopened' });
    broadcast({ action: 'queueChanged' });
    return true;
  });
}

// Called on every heartbeat. Also the self-heal for a suspension that was a false
// alarm, which is the real risk here: Chrome throttles timers in a backgrounded
// tab, so an open but idle panel can go quiet long enough to look closed. One
// successful ping undoes that, so a throttled tab costs at most a pause rather
// than a batch that needs manual intervention.
async function onPanelPing() {
  await chrome.storage.local.set({ [Q_PANEL_SEEN]: Date.now(), [Q_PANEL_CLOSED]: 0 });
  stopReopenCountdown();
  const resumed = await resumeSuspendedBatch('the side panel is open again');
  // A ping is both a persisted heartbeat and an MV3 wake-up. Schedule an alarm
  // rather than relying on this service worker remaining alive for a cooldown.
  await queueTick('panel-heartbeat');
  return resumed;
}

const QUEUE_ALARM = 'fishflow-queue';
function scheduleQueueAlarm(delayMs) {
  try { chrome.alarms.create(QUEUE_ALARM, { when: Date.now() + Math.max(1000, delayMs || 1000) }); }
  catch (e) { /* the in-worker timer below remains a best-effort fallback */ }
}

function scheduleQueueWake(delayMs) {
  scheduleQueueAlarm(delayMs);
  clearQueueTimer();
  queueTimer = setTimeout(() => { queueTick('scheduled-wake').catch(() => {}); }, Math.max(50, delayMs));
}

try {
  if (chrome.alarms && chrome.alarms.onAlarm) {
    chrome.alarms.onAlarm.addListener((alarm) => {
      if (alarm && alarm.name === QUEUE_ALARM) queueTick('queue-alarm').catch(() => {});
    });
  }
} catch (e) { /* alarms are the durability net, not the only scheduler */ }

// ---- panel closed: reopen window -------------------------------------------
// The panel tells us it is closing (pagehide). If a batch is running, do not stop
// it straight away: the run carries on for PANEL_REOPEN_GRACE_MS while the toolbar
// icon counts down. Reopening the panel in time cancels everything; otherwise the
// batch is suspended exactly as before. Nothing is running = nothing to wait for.
let reopenCountdownTimer = null;

function stopReopenCountdown() {
  if (reopenCountdownTimer) { clearInterval(reopenCountdownTimer); reopenCountdownTimer = null; }
  try { chrome.action.setBadgeText({ text: '' }); } catch (e) { /* best effort */ }
}

async function onPanelClosing() {
  const batches = await queueGet();
  const running = runningBatch(batches);
  if (!running || running.suspended) {
    // Idle: record the close at once so nothing keeps watching credits.
    await chrome.storage.local.set({ [Q_PANEL_CLOSED]: Date.now() });
    return false;
  }

  const closedAt = Date.now();
  await chrome.storage.local.set({ [Q_PANEL_CLOSED]: closedAt });
  logEvent('warn', 'run',
    `The side panel was closed while "${running.name}" is running. Reopen it within ${PANEL_REOPEN_GRACE_MS / 1000}s to keep generating.`,
    { batch: running.id });

  try {
    chrome.action.setBadgeBackgroundColor({ color: '#d93025' });
  } catch (e) { /* best effort */ }
  const tick = () => {
    const left = Math.ceil((closedAt + PANEL_REOPEN_GRACE_MS - Date.now()) / 1000);
    if (left <= 0) { stopReopenCountdown(); return false; }
    try { chrome.action.setBadgeText({ text: String(left) }); } catch (e) { /* best effort */ }
    return true;
  };
  if (reopenCountdownTimer) clearInterval(reopenCountdownTimer);
  tick();
  reopenCountdownTimer = setInterval(tick, 1000);

  try {
    chrome.notifications.create('ff-panel-closed', {
      type: 'basic',
      iconUrl: 'icons/icon128.png',
      title: 'FishFlow panel closed',
      message: `Click the FishFlow icon within ${PANEL_REOPEN_GRACE_MS / 1000} seconds to keep "${running.name}" running.`,
      priority: 2
    }, () => { void chrome.runtime.lastError; });
  } catch (e) { /* notifications are optional */ }

  setTimeout(async () => {
    // Re-read: a heartbeat in the meantime clears the flag and cancels the stop.
    const still = await panelClosedAt();
    if (still !== closedAt) return;
    stopReopenCountdown();
    try { chrome.notifications.clear('ff-panel-closed', () => { void chrome.runtime.lastError; }); } catch (e) { /* ignore */ }
    await suspendForClosedPanel('the side panel was closed');
  }, PANEL_REOPEN_GRACE_MS + 250);
  return true;
}

// Credits are only watched while someone can see the answer: the panel is open,
// or a batch is running and needs the balance for its own pre-flight checks.
async function creditMonitorAllowed() {
  const closed = await panelClosedAt();
  if (closed === 0) {
    const seen = await panelSeenAt();
    if (seen > 0 && Date.now() - seen < PANEL_STALE_MS) return true;
  }
  const batches = await queueGet();
  return !!runningBatch(batches);
}

// ---- the drainer ----------------------------------------------------------

function clearQueueTimer() {
  if (queueTimer) { clearTimeout(queueTimer); queueTimer = null; }
}

async function setCooldown(ms) {
  const until = Date.now() + ms;
  await new Promise((r) => chrome.storage.local.set({ [Q_COOLDOWN]: until }, r));
  return until;
}

async function getCooldown() {
  const res = await new Promise((r) => chrome.storage.local.get([Q_COOLDOWN], r));
  return (res && res[Q_COOLDOWN]) || 0;
}

// One entry point decides whether a batch may start right now. Everything that
// could start a run funnels through here so there is exactly ONE launch path.
function queueTick(reason) {
  // Probe outside the mutation lock: a slow or missing tab must not block Stop,
  // Pause, or progress messages. The probe revalidates its batch/run under lock.
  return watchdogActiveRun().then(() => withQueueLock(() => queueTickUnlocked(reason)));
}

async function watchdogActiveRun() {
  if (watchdogCheck) return watchdogCheck;
  watchdogCheck = (async () => {
    const active = await withQueueLock(async () => {
      const batches = await queueGet();
      const batch = runningBatch(batches);
      if (!batch || batch.suspended || typeof batch.tabId !== 'number' || !batch.runId) return null;
      return {
        batchId: batch.id, runId: batch.runId, tabId: batch.tabId,
        since: batch.runStartedAt || batch.startedAt || Date.now()
      };
    });
    if (!active || Date.now() - active.since < WATCHDOG_GRACE_MS) return;

    const verdict = await new Promise((resolve) => {
      let settled = false;
      const done = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      };
      // No callback is unknown, not proof that the page died. In particular, a
      // throttled/sleeping tab must never be stopped based on a timeout alone.
      const timer = setTimeout(() => done('unknown'), 1500);
      try {
        chrome.tabs.sendMessage(active.tabId, { action: 'getStatus' }, (status) => {
          if (chrome.runtime.lastError) return done('lost');
          if (!status || typeof status.isRunning !== 'boolean') return done('unknown');
          if (status.batchId === active.batchId && status.runId === active.runId && status.isRunning) {
            return done('alive'); // includes an intentionally paused page run
          }
          done('lost');
        });
      } catch (e) { done('lost'); }
    });

    if (verdict === 'alive') {
      watchdogMisses = { batchId: active.batchId, runId: active.runId, count: 0 };
      touchRunLock(active.batchId);
      return;
    }
    if (verdict === 'unknown') {
      watchdogMisses = { batchId: active.batchId, runId: active.runId, count: 0 };
      return;
    }

    const misses = watchdogMisses.batchId === active.batchId && watchdogMisses.runId === active.runId
      ? watchdogMisses.count + 1 : 1;
    watchdogMisses = { batchId: active.batchId, runId: active.runId, count: misses };
    if (misses < WATCHDOG_MISSES) return;

    await withQueueLock(async () => {
      const batches = await queueGet();
      const batch = batches.find((b) => b.id === active.batchId);
      // Completion, manual Stop, or a newer run may have won while the probe was
      // in flight. Only mutate the exact run we inspected, never its successor.
      if (!batch || batch.status !== 'running' || batch.runId !== active.runId || batch.suspended) return;

      const interruptions = (batch.interruptions || 0) + 1;
      batch.interruptions = interruptions;
      for (const chunk of batch.chunks) {
        if (chunk.status === 'generating' || chunk.status === 'downloading') {
          if (interruptions <= MAX_INTERRUPTIONS) {
            chunk.status = 'pending';
            chunk.error = 'Interrupted before completion';
          } else {
            chunk.status = 'stopped';
            chunk.error = 'Stopped after repeated page interruptions';
          }
        } else if (interruptions > MAX_INTERRUPTIONS && chunk.status === 'pending') {
          chunk.status = 'stopped';
          chunk.error = 'Stopped after repeated page interruptions';
        }
      }

      delete batch.runId;
      delete batch.suspended;
      delete batch.suspendedAt;
      delete batch.suspendedReason;
      batch.status = interruptions <= MAX_INTERRUPTIONS ? 'pending' : 'stopped';
      batch.completedAt = interruptions <= MAX_INTERRUPTIONS ? null : Date.now();
      batch.stats = computeStats(batch);
      releaseRunLock(batch.id);
      clearExpectedDownloads('active run interrupted');
      await new Promise((r) => chrome.storage.local.set({ [Q_ACTIVE]: null, automationActive: false }, r));
      await queueSave(batches);
      watchdogMisses = { batchId: null, runId: null, count: 0 };
      logEvent('warn', 'run', interruptions <= MAX_INTERRUPTIONS
        ? `Recovered interrupted run of "${batch.name}" (${interruptions}/${MAX_INTERRUPTIONS}); unfinished chunks returned to the queue`
        : `Stopped "${batch.name}" after ${interruptions - 1} repeated page interruptions`,
        { batch: batch.id, interruptions });
      // Avoid immediately claiming work on the same page before the next ordinary
      // queue tick. Other already-queued batches remain eligible after the cooldown.
      await setCooldown(INTER_BATCH_COOLDOWN_MS);
    });
  })().finally(() => { watchdogCheck = null; });
  return watchdogCheck;
}

async function queueTickUnlocked(reason) {
  clearQueueTimer();
  const batches = await queueGet();
  const paused = await queuePausedNow();
  const next = findNextPendingBatch(batches, paused);
  const waitFor = async (waitReason, detail, retryMs) => {
    await setQueueWait(Object.assign({ reason: waitReason, batchId: next ? next.id : null }, detail || null));
    if (retryMs) scheduleQueueWake(retryMs);
    return false;
  };

  const busy = runningBatch(batches);
  if (busy) {
    await setQueueWait({ reason: 'running', batchId: next ? next.id : busy.id, detail: {
      runningBatchId: busy.id, runningBatchName: busy.name
    } });
    if (!busy.suspended) scheduleQueueWake(WATCHDOG_INTERVAL_MS);
    return false;
  }
  if (!next) { await setQueueWait(null); return false; }
  if (paused) return waitFor('paused', null, 0);
  reconcileRunLock(batches);
  if (isRunLocked()) return waitFor('launch-lock', null, 2000);
  if (!(await isPanelOpen())) {
    if (!panelClosedWarned) {
      panelClosedWarned = true;
      logEvent('warn', 'run', 'Holding the queue: the FishFlow panel is closed. Open it to carry on.');
    }
    return waitFor('panel-closed', null, INTER_BATCH_COOLDOWN_MS);
  }
  panelClosedWarned = false;
  const until = await getCooldown();
  const remaining = until - Date.now();
  if (remaining > 0) return waitFor('cooldown', { until }, remaining + 50);
  await setQueueWait(null);
  const launched = await launchBatchUnlocked(next.id, reason);
  if (launched) scheduleQueueWake(WATCHDOG_INTERVAL_MS);
  return launched;
}

function launchBatch(batchId, reason) {
  return withQueueLock(() => launchBatchUnlocked(batchId, reason));
}

// Does the content script in this tab answer? A tab can exist, match the URL and
// still have no live script in it -- that is exactly what happens to every tab
// that was open when the extension was reloaded. Asking is the only way to know;
// the old code found out from a failed sendMessage five seconds later.
function tabResponds(tabId) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (v) => { if (!settled) { settled = true; clearTimeout(timer); resolve(v); } };
    const timer = setTimeout(() => done(false), 1500);
    try {
      chrome.tabs.sendMessage(tabId, { action: 'getStatus' }, (res) => {
        if (chrome.runtime.lastError) return done(false);
        done(!!res && typeof res.isRunning === 'boolean');
      });
    } catch (e) { done(false); }
  });
}

// Which tab should this batch drive? The tab it was started from, if that tab is
// still open and still has a script in it. Otherwise the first fish.audio tab
// that actually answers. Otherwise nothing, and the batch waits.
// STRICT voice rule: a batch whose narrator has a modelId may only be driven on a
// tab whose URL carries that exact modelId. A bare text-to-speech page (no modelId)
// does not qualify. Batches without a modelId (OTHER, or queued before narrators
// existed) are not restricted.
const lastVoiceWarnAt = {};
function tabHasBatchVoice(batch, tab) {
  const wanted = batch && batch.settings && batch.settings.narratorModelId;
  if (!wanted) return true;
  const N = self.FishFlowNarrators;
  if (!N) return true;
  return N.checkVoiceUrl(wanted, tab && tab.url).ok;
}

async function pickTargetTab(batch) {
  const allTabs = await new Promise((r) => chrome.tabs.query({ url: FISH_TTS_QUERY }, r));
  if (!allTabs || !allTabs.length) return { tab: null, reason: 'no-tab' };

  const tabs = allTabs.filter((t) => tabHasBatchVoice(batch, t));
  if (!tabs.length) {
    return {
      tab: null, reason: 'wrong-voice', count: allTabs.length,
      urls: allTabs.map((t) => t.url)
    };
  }

  const pinned = batch.tabId ? tabs.find((t) => t.id === batch.tabId) : null;
  if (pinned && await tabResponds(pinned.id)) return { tab: pinned, how: 'started here' };

  for (const t of tabs) {
    if (pinned && t.id === pinned.id) continue;
    if (await tabResponds(t.id)) return { tab: t, how: pinned ? 'pinned tab is gone' : 'fallback' };
  }

  return { tab: null, reason: 'silent', count: tabs.length };
}

async function launchBatchUnlocked(batchId, reason) {
const batches = await queueGet();
const batch = batches.find((b) => b.id === batchId);
if (!batch) return false;
if (batch.status === 'running') return true;

// Hard single-run gate, and the panel gate. queueTickUnlocked checks both of
// these already, but launchBatch is also reachable directly, so the same rules
// are enforced here where they cannot be bypassed.
const busy = runningBatch(batches);
if (busy && busy.id !== batchId) {
  logEvent('warn', 'run', `Launch of "${batch.name}" refused: "${busy.name}" is still running`, {
    running: busy.id, requested: batchId
  });
  return false;
}

if (!(await isPanelOpen())) {
  logEvent('warn', 'run', `Launch of "${batch.name}" refused: the side panel is closed`);
  return false;
}

if (!acquireRunLock(batchId)) {
  logEvent('warn', 'run', `Launch of "${batch.name}" refused: run lock held`);
  return false;
}

// Find a fish.audio tab to drive.
const pick = await pickTargetTab(batch);
if (!pick.tab) {
  releaseRunLock(batchId);
  await setQueueWait({ reason: pick.reason, batchId: batch.id, detail: {
    count: pick.count || 0,
    narratorName: (batch.settings && batch.settings.narratorName) || null
  } });
  if (pick.reason === 'no-tab') {
    logEvent('warn', 'run', `No fish.audio text-to-speech tab open, "${batch.name}" stays queued`);
  } else if (pick.reason === 'wrong-voice') {
    // Say it once a minute, not on every 5 second retry.
    const nowMs = Date.now();
    if (nowMs - (lastVoiceWarnAt[batchId] || 0) > 60000) {
      lastVoiceWarnAt[batchId] = nowMs;
      const s0 = batch.settings || {};
      logEvent('error', 'run',
        `"${batch.name}" stays queued: no fish.audio tab is on the "${s0.narratorName || 'selected'}" voice page. Open https://fish.audio/app/text-to-speech/?modelId=${s0.narratorModelId}`,
        { modelId: s0.narratorModelId, tabs: pick.urls });
    }
  } else {
    // The most common cause by far: the tab was open when the extension was
    // reloaded, so it has no content script until it is refreshed.
    logEvent('warn', 'run',
      `The fish.audio tab is not answering, "${batch.name}" stays queued. Refresh that tab.`,
      { tabs: pick.count, batch: batch.name });
  }
  scheduleQueueWake(5000);
  return false;
}
const target = pick.tab;
// If the batch had to move, it stays moved. Otherwise every retry would look at
// the dead pinned tab again first.
if (batch.tabId !== target.id) batch.tabId = target.id;

// No credit pre-flight. An estimated shortfall is not a decision: fish.audio
// bills as chunks are submitted and answers 402 when the wallet is actually
// empty. That page response is the only stop signal, so a batch keeps going for
// as long as there are credits left, whatever a forecast predicted.
// Claim the batch and reset any chunk left mid-flight by a previous attempt.
batch.status = 'running';
// This token belongs to exactly one launch. A late page event from an older run
// must not modify the stopped batch or clear a newer run's active state.
batch.runId = qId() + '-run';
watchdogMisses = { batchId: batch.id, runId: batch.runId, count: 0 };
batch.startedAt = batch.startedAt || Date.now();
// Start of THIS run, for the panel's ETA (chunks done before it do not count).
batch.runStartedAt = Date.now();
for (const c of batch.chunks) {
  if (c.status === 'generating' || c.status === 'downloading') {
    c.status = 'pending';
  }
}
batch.stats = computeStats(batch);
await queueSave(batches);
await new Promise((r) => chrome.storage.local.set({ [Q_ACTIVE]: batchId, automationActive: true }, r));

// Per-batch naming. This is what gives each batch its own prefix.
const s = batch.settings || {};
// Reset the download FIFO and counter at every batch boundary, otherwise
// batch 2 would keep numbering from where batch 1 finished.
clearExpectedDownloads('batch launched: ' + batch.name);
// Assign in memory as well as in storage: onChanged is delivered asynchronously,
// and the first download of a short batch could otherwise be named with the
// previous batch's starting number.
const launchStartNumber = Math.max(1, parseInt(s.startNumber, 10) || 1);
currentStartNumber = launchStartNumber;

// The prefix on the batch card and the prefix used for filenames have to be the
// same string. They are read from two different fields — batch.prefix (what the
// panel draws) and batch.settings.prefix (what this line used to trust) — and a
// cloned, restored or re-launched batch can carry only one of them. When the
// settings copy was empty the card still read "3. Part 1" while every file was
// saved as 002.wav, 003.wav... with no prefix at all.
const launchPrefix = (batch.prefix && String(batch.prefix).trim())
  ? batch.prefix
  : (s.prefix || '');
// Set the naming globals now, not when onChanged arrives. A chunk can finish
// before the storage event lands, and it would be named with the previous
// batch's prefix.
currentPrefix = launchPrefix;
currentFileNamingMode = s.namingMode || 'custom';
currentNamingSeparator = s.separator || 'dash';
await new Promise((r) => chrome.storage.local.set({
  downloadPrefix: launchPrefix,
  fileNamingMode: s.namingMode || 'custom',
  namingSeparator: s.separator || 'dash',
  downloadCounter: 1,
  // Per-batch, so two queued batches keep their own starting number.
  downloadStartNumber: launchStartNumber
}, r));

// Every chunk still owed goes to the page, including a chunk left as "deferred"
// by an older build. The page decides when the wallet is empty; we never hold
// work back on an estimate.
const pending = batch.chunks.filter((c) => c.status !== 'done');
logEvent('info', 'run', `Started "${batch.name}"`, {
  reason: reason || 'manual',
  chunks: pending.length,
  prefix: batch.prefix || '(none)',
  tabId: target.id,
  tab: pick.how
});

// The page answers, and it will refuse if it is already driving another batch.
// Treating that refusal as success would leave the worker holding a lock and a
// "running" batch that nothing is actually running, so the refusal is handled
// exactly like a send failure: unwind and try again later.
async function rollbackLaunch(batchId, batchName, reason) {
  await restoreConflictingExtensions();
  releaseRunLock(batchId);
  const again = await queueGet();
  const b2 = again.find((x) => x.id === batchId);
  if (b2) { b2.status = 'pending'; b2.stats = computeStats(b2); }
  await queueSave(again);
  await setQueueWait({ reason: 'launch-refused', batchId, detail: { message: String(reason || '') } });
  await new Promise((r) => chrome.storage.local.set({ [Q_ACTIVE]: null, automationActive: false }, r));
  logEvent('warn', 'run', `"${batchName}" was not started: ${reason}`);
  scheduleQueueWake(5000);
  return false;
}

const sendRunBatch = () => chrome.tabs.sendMessage(target.id, {
  action: 'runBatch',
  batchId: batch.id,
  runId: batch.runId,
  batchName: batch.name,
  trimSilence: !!s.trimSilence,
  downloadFilter: s.downloadFilter || 'cleanOnly',
  // Batches queued before 4.7.0 carry no flag. They were submitted under the
  // old contract, so they run exactly as they would have: untagged.
  autoTagAll: s.autoTagAll === true,
  // The page re-checks its own address against this before every chunk. Empty for
  // OTHER and for batches queued before narrators existed: nothing is enforced.
  narratorModelId: s.narratorModelId || '',
  chunks: pending.map((c) => ({ index: c.index, text: c.text }))
});

// Every earlier refusal has already returned. Only now is the launch committed,
// so this is the first safe point to switch off a competing download namer.
await disableConflictingExtensions();

let pageAck = null;
try {
  pageAck = await sendRunBatch();
} catch (err) {
  return rollbackLaunch(batchId, batch.name, String(err && err.message ? err.message : err));
}

// The page can be left holding a batch the queue no longer considers running
// (stopped or parked while the page was paused, or a worker restart in between).
// It then refuses every new batch until fish.audio is refreshed, and the play
// button looks dead. If the batch it names is NOT running here, it is a ghost:
// tell the page to drop it and launch once more.
if (pageAck && pageAck.ok === false && pageAck.reason === 'already running') {
  const current = await queueGet();
  const ghost = current.find((x) => x.id === pageAck.batchId);
  if (!ghost || ghost.status !== 'running') {
    logEvent('warn', 'run', `The page was still holding "${pageAck.batchId}", which is not running. Clearing it and starting "${batch.name}" again.`);
    try { await chrome.tabs.sendMessage(target.id, {
      action: 'stopRun', batchId: pageAck.batchId, runId: pageAck.runId
    }); } catch (e) { /* page will refuse again below */ }
    await new Promise((r) => setTimeout(r, 2000));
    try {
      pageAck = await sendRunBatch();
    } catch (err) {
      return rollbackLaunch(batchId, batch.name, String(err && err.message ? err.message : err));
    }
  }
}

if (pageAck && pageAck.ok === false) {
  return rollbackLaunch(batchId, batch.name, pageAck.reason || 'the page refused');
}

// Ensure an idle page with a lost content script is still checked even when it
// can no longer send its own contentAlive heartbeat.
scheduleQueueWake(WATCHDOG_INTERVAL_MS);
return true;

}

function queueChunkUpdate(batchId, index, status, error, runId) {
  return withQueueLock(async () => {
const batches = await queueGet();
const batch = batches.find((b) => b.id === batchId);
if (!batch || !runId || batch.runId !== runId) {
  return { ok: false, reason: 'stale run' };
}
// A chunk can finish downloading in the same instant Stop is pressed: the page
// only learns about the stop when the background messages it, so its "done"
// arrives a moment after the batch is already stopped. Refusing that report left
// the queue showing "stopped" for a chunk whose WAV was on disk, and the next run
// generated it again — a real credit loss (v4.12.3). A completion from the same
// run is always worth recording; every other late status is still refused.
const lateDone = status === 'done' && batch.status !== 'running';
if (batch.status !== 'running' && !lateDone) {
  return { ok: false, reason: 'stale run' };
}
const chunk = batch.chunks.find((c) => c.index === index);
if (!chunk) return;

chunk.status = status;
if (error) chunk.error = error;
// A chunk that finally succeeds must not keep the error from the attempt that
// failed before it; the card would show a red message beside a green badge.
if (status === 'done') { chunk.error = null; chunk.doneAt = Date.now(); }
if (status === 'generating' || status === 'downloading') chunk.attempts = (chunk.attempts || 0) + 1;
batch.stats = computeStats(batch);
await queueSave(batches);

// Progress is proof of life for the run lock.
touchRunLock(batchId);

// A run in progress is the one case where the panel can close without any queue
// event to notice, so check liveness on every chunk update. With a 60s heartbeat
// window this catches a closed panel within about a minute of the last ping.
if (!(await isPanelOpen())) await suspendForClosedPanelUnlocked('the side panel was closed');
return { ok: true };

  });
}

// ---------------------------------------------------------------------------
// ALREADY ON DISK? (v4.12.4)
// ---------------------------------------------------------------------------
// Re-running a batch used to regenerate anything the queue had lost track of, and
// the credits went with it. Before a chunk is generated the page asks whether that
// exact file is already there. Only the worker can answer: it owns the naming
// settings, and chrome.downloads is the only file-existence check an extension
// gets — `exists` goes false when the user moves or deletes the file, so a stale
// record can never make us skip a chunk that is no longer on disk.
//
// A hit never skips on its own. It parks the run and puts the question on the
// batch, where the panel draws it and the user answers. Nothing is guessed.
function findExistingChunkFile(chunkNum, chunkText, ctx, allowVariants = false) {
  return new Promise((resolve) => {
    if (!chrome.downloads || typeof chrome.downloads.search !== 'function') { resolve(null); return; }
    let re;
    try {
      const { stem } = buildChunkFileName(chunkNum, chunkText, 'a', 'wav', ctx);
      const escaped = String(stem).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      // Anchored to a path separator, not just to the end of the string. Without
      // the leading boundary a prefix-less chunk "001.wav" matched
      // "5. Part 5-001.wav" — a file from a different batch — and asked a question
      // about the wrong file. (^|[\/]) so it works whether Chrome hands the regex
      // the absolute path or only the basename.
      // A finished batch may have kept variant b or c only; the finish audit
      // accepts those instead of failing a healthy chunk for lacking take a.
      re = new RegExp('(^|[\\\\/])' + escaped + (allowVariants ? '[a-z]?' : '') + '\\.(wav|mp3)$', 'i');
    } catch (e) { resolve(null); return; }

    let settled = false;
    const done = (v) => { if (!settled) { settled = true; resolve(v); } };
    const timer = setTimeout(() => done(null), 4000);
    try {
      chrome.downloads.search({ filenameRegex: re.source, exists: true, limit: 25 }, (items) => {
        void chrome.runtime.lastError;
        clearTimeout(timer);
        const hit = (items || []).find((d) => d && d.exists && d.state === 'complete');
        if (!hit) { done(null); return; }
        done({
          basename: String(hit.filename || '').split(/[\\/]/).pop() || '',
          path: hit.filename || '',
          size: typeof hit.fileSize === 'number' && hit.fileSize > 0 ? hit.fileSize : null,
          at: hit.endTime || hit.startTime || null,
          downloadId: hit.id
        });
      });
    } catch (e) { clearTimeout(timer); done(null); }
  });
}

function beginChunkReview(batchId, chunkNum, chunkText) {
  return withQueueLock(async () => {
    const batches = await queueGet();
    const batch = batches.find((b) => b.id === batchId);
    if (!batch || batch.status !== 'running') return { ok: true, file: null };

    const file = await findExistingChunkFile(chunkNum, chunkText, namingContextFor(batch));
    if (!file) return { ok: true, file: null };

    batch.review = {
      chunkNum: chunkNum,
      index: Number(chunkNum) - 1,
      file: file.basename,
      path: file.path,
      size: file.size,
      at: file.at,
      askedAt: Date.now()
    };
    batch.stats = computeStats(batch);
    await queueSave(batches);

    logEvent('warn', 'download',
      `Chunk ${chunkNum} already has ${file.basename} on disk — waiting for your call before spending credits`,
      { batch: batch.id, size: file.size, at: file.at });
    return { ok: true, file };
  });
}

function resolveChunkReview(batchId, choice) {
  return withQueueLock(async () => {
    const batches = await queueGet();
    const batch = batches.find((b) => b.id === batchId);
    if (!batch || !batch.review) return { ok: false, reason: 'no review pending' };

    const review = batch.review;
    const skip = choice === 'skip';
    delete batch.review;
    await queueSave(batches);

    const targetId = await tabIdForBatch(batch);
    if (typeof targetId === 'number') {
      try {
        chrome.tabs.sendMessage(targetId, {
          action: 'reviewDecision',
          batchId: batch.id,
          runId: batch.runId || null,
          chunkNum: review.chunkNum,
          choice: skip ? 'skip' : 'generate'
        }, () => { void chrome.runtime.lastError; });
      } catch (e) { /* the tab is gone; the run will stop on its own */ }
    }

    logEvent('info', 'run',
      `Chunk ${review.chunkNum}: ${skip ? 'keeping the file on disk' : 'generating again, as you asked'}`,
      { batch: batch.id, file: review.file });
    return { ok: true };
  });
}

// ---------------------------------------------------------------------------
// DESKTOP NOTIFICATIONS (v4.9.7)
// Two Windows facts shape everything below:
//
// 1. There is no duration option. Windows owns it (5s, or 7s when "show more
//    time" is on in Accessibility) and priority -1/-2 is rejected on Windows, so
//    the only way to shorten a toast is to clear it by hand a moment after it is
//    created.
// 2. chrome.notifications.onClicked is delivered ONLY to the profile that created
//    the toast. With several Chrome profiles running FishFlow side by side, a
//    click on profile 3's toast lands in profile 3's worker and nowhere else.
//    That is exactly the routing needed to bring that profile forward, so the
//    handler below never has to guess which profile the user meant.
// ---------------------------------------------------------------------------
const NOTIFY_DISMISS_MS = 5000;

// Notification ids carry the tab the batch ran in, so a click can still find the
// right tab after the worker has been suspended and restarted. "|" is the
// delimiter because batch ids (b-1729…-x4f2z) are full of dashes.
function notificationIdFor(kind, batch) {
  const tabId = typeof batch.tabId === 'number' ? batch.tabId : 0;
  return `ff|${kind}|${tabId}|${batch.id}`;
}

function showNotification(kind, batch, options) {
  const id = notificationIdFor(kind, batch);
  try {
    chrome.notifications.create(id, Object.assign({
      type: 'basic',
      iconUrl: chrome.runtime.getURL('icons/icon128.png'),
      priority: 2
    }, options), () => { void chrome.runtime.lastError; });
  } catch (e) { return; }

  // Best effort: if the worker is suspended inside these few seconds the toast
  // simply lives out its normal Windows length. Nothing else depends on this.
  // (Five seconds: two was gone before it could be read.)
  setTimeout(() => {
    try { chrome.notifications.clear(id, () => { void chrome.runtime.lastError; }); } catch (e) { /* already gone */ }
  }, NOTIFY_DISMISS_MS);
}

function tabGet(tabId) {
  return new Promise((resolve) => {
    try {
      chrome.tabs.get(tabId, (tab) => { void chrome.runtime.lastError; resolve(tab || null); });
    } catch (e) { resolve(null); }
  });
}

function windowForTab(tab) {
  return new Promise((resolve) => {
    const fallback = () => {
      try {
        chrome.windows.getLastFocused({}, (w) => { void chrome.runtime.lastError; resolve(w || null); });
      } catch (e) { resolve(null); }
    };
    if (!tab || typeof tab.windowId !== 'number') return fallback();
    try {
      chrome.windows.get(tab.windowId, (w) => { void chrome.runtime.lastError; if (w) resolve(w); else fallback(); });
    } catch (e) { fallback(); }
  });
}

// Raise the clicked toast's profile and put its fish.audio tab on screen. Every
// window and tab resolved here belongs to the clicked profile already, so this is
// the whole "jump to that Chrome profile" feature.
async function focusNotificationTarget(notificationId) {
  const parts = String(notificationId || '').split('|');
  if (parts[0] !== 'ff') return;
  const wantedTabId = parseInt(parts[2], 10);

  let tab = null;
  if (wantedTabId) {
    const found = await tabGet(wantedTabId);
    // Chrome reuses tab ids, and the page may have been navigated away since the
    // batch ran, so only a fish.audio tab is worth raising.
    if (found && /^https?:\/\/(www\.)?fish\.audio\//i.test(found.url || found.pendingUrl || '')) tab = found;
  }
  if (!tab) {
    const tabs = await new Promise((r) => {
      try { chrome.tabs.query({ url: FISH_TTS_QUERY }, (t) => { void chrome.runtime.lastError; r(t || []); }); }
      catch (e) { r([]); }
    });
    tab = tabs[0] || null;
  }
  if (tab && typeof tab.id === 'number') {
    try { await chrome.tabs.update(tab.id, { active: true }); } catch (e) { /* tab vanished */ }
  }

  const win = await windowForTab(tab);
  if (!win) return;
  // A minimized window ignores focus until it is restored first.
  if (win.state === 'minimized') {
    await new Promise((r) => chrome.windows.update(win.id, { state: 'normal' }, () => { void chrome.runtime.lastError; r(); }));
  }
  await new Promise((r) => chrome.windows.update(win.id, { focused: true }, () => { void chrome.runtime.lastError; r(); }));
}

try {
  if (chrome.notifications && chrome.notifications.onClicked) {
    chrome.notifications.onClicked.addListener((id) => {
      // Raising a window is a courtesy; it must never surface as an extension error.
      focusNotificationTarget(id).catch(() => { /* best effort */ });
    });
  }
} catch (e) {
  console.warn('[Background] notification click handler unavailable', e);
}

// Native OS notification for a settled batch. Chrome renders this as a Windows
// toast, so it reaches the user even when the side panel and the fish.audio tab
// are in the background. Best effort only: a missing permission or a headless
// platform must never affect the queue.
function notifyBatchFinished(batch, batches, reason) {
  try {
    // A manual Stop or a switched-off extension is not a finished run worth a
    // toast; the user already knows, and the batch is parked rather than done.
    if (reason === 'stopped' || reason === 'extension-disabled') return;
    if (!currentNotificationsEnabled) return;
    if (!chrome.notifications || !chrome.notifications.create) return;
    const s = batch.stats || computeStats(batch);

    // Running dry deserves its own toast. The batch did not finish: it was cut off
    // mid-run and the rest of the queue went down with it, which "6 files ready, 1
    // failed" hides behind wording that reads like an ordinary partial run. The one
    // fact that matters at that moment is that nothing else will run until the
    // balance is topped up.
    if (reason === 'out_of_credits') {
      const waiting = (batches || []).filter((b) => b.id !== batch.id && b.status === 'pending').length;
      const bits = [`${s.done} of ${s.total} file${s.total === 1 ? '' : 's'} saved`];
      if (waiting) bits.push(`${waiting} waiting batch${waiting === 1 ? '' : 'es'} stopped`);
      showNotification('credits', batch, {
        title: 'FishFlow — out of credits',
        message: `${batch.name}: ${bits.join(', ')}. Top up, then Retry.`,
        contextMessage: 'Click to open this Chrome profile'
      });
      return;
    }

    const bits = [];
    if (s.done) bits.push(`${s.done} file${s.done === 1 ? '' : 's'} ready`);
    if (s.failed) bits.push(`${s.failed} failed`);
    if (s.stopped) bits.push(`${s.stopped} stopped`);
    if (!bits.length) bits.push('no chunks were generated');

    // Tell the user when the whole chain is finished, not just this batch.
    const queueDone = !(batches || []).some((b) =>
      b.id !== batch.id && (b.status === 'running' || b.status === 'pending'));

    // A batch that ended with chunks still owed (failed or stopped) is paused,
    // not finished. "All batches finished" over "1 file ready, 2 stopped" read
    // as if the work were complete.
    const incomplete = (s.failed || 0) + (s.stopped || 0) > 0;
    if (incomplete) {
      showNotification('batch', batch, {
        title: 'FishFlow — Batch Paused',
        message: `${batch.name}: ${bits.join(', ')}. Retry to finish it.`,
        contextMessage: 'Click to open this Chrome profile'
      });
      return;
    }

    showNotification('batch', batch, {
      title: queueDone ? 'FishFlow — all batches finished' : `FishFlow — ${batch.name} finished`,
      message: `${batch.name}: ${bits.join(', ')}${queueDone ? '. Queue complete.' : ''}`,
      contextMessage: 'Click to open this Chrome profile'
    });
  } catch (e) { /* notifications must never break the queue */ }
}

// Ask the page for a real balance and give it a moment to land. Every credit
// decision the worker makes reads the ledger the page publishes, so this is the
// difference between "the last number we happened to see" and "what is actually
// left" before another batch is planned.
async function refreshCreditsFromPage(batch, waitMs) {
  let targetId = null;
  try { targetId = await tabIdForBatch(batch); } catch (e) { targetId = null; }
  if (typeof targetId !== 'number') return false;
  try {
    chrome.tabs.sendMessage(targetId, { action: 'checkCredits' }, () => { void chrome.runtime.lastError; });
  } catch (e) { return false; }
  logEvent('info', 'credits', 'Refreshing the balance before the next batch');
  // v4.12.9: read the team dashboard in a background tab at every batch
  // finish, as the accuracy cross-check. The tab takes its snapshot and closes
  // itself; it sends no token and drives no clicks. The API read above stays the
  // authority for launch decisions when the team page cannot be reached.
  try {
    const creds = await new Promise((resolve) => {
      try {
        chrome.tabs.sendMessage(targetId, { action: 'getSessionCredentials' }, (v) => {
          void chrome.runtime.lastError;
          resolve(v || {});
        });
      } catch (e) { resolve({}); }
    });
    if (creds && creds.teamId) {
      logEvent('info', 'accounts', 'Reading the Team page balance after the batch');
      await openCaptureTab(creds.teamId);
    }
  } catch (e) { /* the API balance remains the fallback */ }
  await new Promise((r) => setTimeout(r, waitMs));
  return true;
}

// ---------------------------------------------------------------------------
// TAGGED TEXT EXPORT (v4.17.0)
// Auto Tag All asks fish.audio's /enhance/text for tags before a chunk is
// submitted. That tagged string used to live only long enough to be pasted into
// the editor. It is kept here instead: one small session-storage entry per
// chunk, because a book is hundreds of chunks and rewriting one blob per chunk
// would grow quadratically. When the batch settles, the entries are joined into
// one .txt beside the audio files and removed.
// ---------------------------------------------------------------------------
const TAGGED_KEY_PREFIX = 'ffTagged_';

async function noteTaggedChunk(batchId, chunkNum, text) {
  // Off by default (v4.18.0): with the setting off nothing is collected at all,
  // so a run the user does not want saved never fills session storage.
  if (!currentSaveTaggedText) return;
  if (!batchId || !Number.isFinite(Number(chunkNum))) return;
  if (typeof text !== 'string' || !text) return;
  const key = TAGGED_KEY_PREFIX + batchId + '_' + Number(chunkNum);
  try {
    await chrome.storage.session.set({ [key]: text });
  } catch (e) { /* the export is a convenience, never fatal to the run */ }
}

// "3. Part 1 - tagged.txt" sits beside "3. Part 1-001.wav" in fishflow/.
function taggedFileName(batch) {
  const base = sanitizePrefixForFilename(batch.prefix)
    || sanitizePrefixForFilename(batch.name)
    || 'batch';
  return DOWNLOAD_SUBDIR + base + ' - tagged.txt';
}

function downloadTextFile(filename, text) {
  // A data URL is the only way a service worker can hand Chrome text: MV3
  // workers have no URL.createObjectURL. onDeterminingFilename names our text
  // exports from this map, because the filename passed to downloads.download()
  // does not survive the listener.
  const url = 'data:text/plain;charset=utf-8,' + encodeURIComponent(text);
  namedDownloadTargets.set(url, filename);
  if (namedDownloadTargets.size > 20) {
    namedDownloadTargets.delete(namedDownloadTargets.keys().next().value);
  }
  try {
    chrome.downloads.download({ url, filename, conflictAction: 'uniquify', saveAs: false }, () => {
      const err = chrome.runtime.lastError;
      if (err) logEvent('warn', 'run', 'Could not save the tagged text file', err.message);
    });
  } catch (e) {
    logEvent('warn', 'run', 'Could not save the tagged text file', String(e && e.message ? e.message : e));
  }
}

async function writeTaggedExport(batch) {
  if (!batch || !batch.id) return 0;
  const prefix = TAGGED_KEY_PREFIX + batch.id + '_';
  const all = await new Promise((resolve) => {
    try {
      chrome.storage.session.get(null, (res) => { void chrome.runtime.lastError; resolve(res || {}); });
    } catch (e) { resolve({}); }
  });
  const keys = Object.keys(all).filter((k) => k.startsWith(prefix));
  if (!keys.length) return 0;

  // Off: sweep anything collected before the toggle was switched off, so the
  // text of a run the user does not want saved does not sit in session storage.
  if (!currentSaveTaggedText) {
    try {
      chrome.storage.session.remove(keys, () => { void chrome.runtime.lastError; });
    } catch (e) { /* cleared when the browser closes anyway */ }
    return 0;
  }

  // Chunk order, not key order: "10" sorts before "9" as a string.
  keys.sort((a, b) => Number(a.slice(prefix.length)) - Number(b.slice(prefix.length)));

  const lines = [
    `${batch.name} — tagged text`,
    batch.prefix ? `Prefix: ${batch.prefix}` : null,
    `Chunks tagged: ${keys.length}`,
    `Saved: ${new Date().toLocaleString()}`,
    ''
  ].filter((line) => line !== null);

  for (const key of keys) {
    const num = String(Number(key.slice(prefix.length))).padStart(3, '0');
    lines.push(`--- Chunk ${num} ---`, all[key], '');
  }

  downloadTextFile(taggedFileName(batch), lines.join('\n'));
  try {
    chrome.storage.session.remove(keys, () => { void chrome.runtime.lastError; });
  } catch (e) { /* stale entries are harmless: a re-run overwrites them */ }
  logEvent('info', 'run', `Saved tagged text for "${batch.name}" (${keys.length} chunks)`, { batch: batch.id });
  return keys.length;
}

function queueBatchFinished(batchId, reason, runId) {
  return withQueueLock(async () => {
const batches = await queueGet();
const batch = batches.find((b) => b.id === batchId);
if (!batch || batch.status !== 'running' || !runId || batch.runId !== runId) {
  return { ok: false, reason: 'stale run' };
}
releaseRunLock(batchId);
await new Promise((r) => chrome.storage.local.set({ [Q_ACTIVE]: null, automationActive: false }, r));
clearExpectedDownloads('batch finished');

  if (batch) {
    // A batch that has settled cannot be suspended. The flag was surviving a
    // finish whenever the run was suspended while its last chunk was in flight,
    // and the queue card then drew a 54/54 batch as "Paused" — which is what the
    // panel showed on 29 Oct while the log spammed "Resume requested".
    if (batch.suspended) {
      delete batch.suspended;
      delete batch.suspendedAt;
      delete batch.suspendedReason;
    }

    // A batch reporting "finished" while chunks are still marked generating means
    // the page stopped early (popup, navigation, worker restart). Those chunks were
    // never produced, so they go back to pending rather than being counted as done.
    const stranded = batch.chunks.filter((c) => c.status === 'generating' || c.status === 'downloading');
    if (stranded.length) {
      for (const c of stranded) {
        c.status = 'pending';
        c.error = 'Interrupted before completion';
      }
      logEvent('warn', 'run', `${stranded.length} chunk(s) of "${batch.name}" were interrupted and re-queued`, {
        batch: batch.name
      });
    }

    // One automatic second pass before calling it. Popups and page hiccups fail a
    // single chunk often enough that a batch ends "partial" with one red chunk in
    // 22, which used to need a manual Retry. Failed chunks are re-armed here and
    // the batch is relaunched once; a failure on the retry pass stands.
    // Only a normal finish earns the second pass. Stopped, out-of-credits and
    // extension-disabled runs must stay stopped, even if an earlier chunk failed.
    // A null/undefined reason is a normal finish from an older content script.
    const autoRetryAllowed = reason !== 'stopped' &&
      reason !== 'out_of_credits' && reason !== 'extension-disabled';
    const failedChunks = autoRetryAllowed
      ? batch.chunks.filter((c) => c.status === 'failed')
      : [];
    if (failedChunks.length && !batch.autoRetried) {
      batch.autoRetried = true;
      for (const c of failedChunks) {
        c.status = 'pending';
        c.error = null;
      }
      batch.status = 'pending';
      batch.completedAt = null;
      batch.collapsed = false;
      batch.stats = computeStats(batch);
      logEvent('warn', 'run',
        `Retrying ${failedChunks.length} failed chunk(s) of "${batch.name}" once more before stopping`,
        { indices: failedChunks.map((c) => c.index), batch: batch.id });
      await queueSave(batches);
      await setCooldown(INTER_BATCH_COOLDOWN_MS);
      scheduleQueueWake(INTER_BATCH_COOLDOWN_MS + 50);
      return { ok: true, retrying: true };
    }

    // A real 402 is the only credit stop. The page has already spent what it
    // could; the refused chunk and everything after it stay in the batch as
    // Stopped, so one Retry after topping up picks them up under their original
    // numbers. There is no "Waiting credits" state and no auto-wake on a balance
    // report — a top-up alone never decides when generation resumes.
    if (reason === 'out_of_credits') {
      let owed = 0;
      for (const c of batch.chunks) {
        const creditFail = c.status === 'failed' && /credit|402/i.test(String(c.error || ''));
        if (c.status === 'pending' || c.status === 'deferred' || creditFail) {
          c.status = 'stopped';
          c.error = null;
          owed++;
        }
      }
      if (owed) logEvent('warn', 'credits', `${owed} chunk(s) of "${batch.name}" stopped: the page reports no credits. Retry after topping up.`, { batch: batch.id, owed });
    }

    // A "done" row is a promise that its WAV exists. Verify that promise before
    // the batch is allowed to say Complete: a lost download or a worker restart
    // used to leave a hole in the numbered set with every chunk coloured green.
    const evidence = batchDownloadEvidence.get(batchId);
    if (evidence && evidence.size) {
      const ctx = namingContextFor(batch);
      let missing = 0;
      for (const c of batch.chunks) {
        if (c.status !== 'done' || !evidence.has(String(c.index + 1))) continue;
        const file = await findExistingChunkFile(c.index + 1, c.text || '', ctx, true);
        if (file) continue;
        c.status = 'failed';
        c.error = 'File missing on disk after generation';
        missing++;
      }
      if (missing) {
        logEvent('warn', 'run', `${missing} chunk(s) of "${batch.name}" were marked done but their file was not on disk — re-run them`, {
          batch: batch.id, missing
        });
      }
      batchDownloadEvidence.delete(batchId);
    }

    batch.status = deriveStatus(batch, false);
    batch.completedAt = Date.now();
    batch.stats = computeStats(batch);
    delete batch.review;
    if (batch.status === 'done') batch.collapsed = true;
    logEvent(batch.status === 'done' ? 'success' : 'warn', 'run',
      `Batch "${batch.name}" ${batch.status}`, batch.stats);
    notifyBatchFinished(batch, batches, reason);
    await restoreConflictingExtensions();
  } else {
  logEvent('warn', 'run', `A batch reported finished but was not found (${batchId})`);
}

await queueSave(batches);

// v4.17.0: the tagged text of this run, as a file beside the audio. Done for
// every terminal reason — a stopped or out-of-credits run still tagged the
// chunks it generated, and losing that text is losing work.
if (batch) await writeTaggedExport(batch);

// Out of credits stops the WHOLE queue, as decided.
if (reason === 'out_of_credits') {
  for (const b of batches) {
    if (b.status === 'pending') b.status = 'stopped';
  }
  logEvent('error', 'credits', 'Out of credits. The whole queue has been stopped.', { reason });
  await queueSave(batches);
  await setQueueWait(null);
  await restoreConflictingExtensions();
  return { ok: true };
}

await setCooldown(INTER_BATCH_COOLDOWN_MS);
scheduleQueueWake(INTER_BATCH_COOLDOWN_MS + 50);

  });
}

// Stop one batch only. Other queued batches carry on.
function queueStopBatch(batchId, reason) {
  return withQueueLock(async () => {
const batches = await queueGet();
const batch = batches.find((b) => b.id === batchId);
if (!batch) return;

const wasRunning = batch.status === 'running';
for (const c of batch.chunks) {
  if (c.status === 'pending' || c.status === 'generating' || c.status === 'downloading') {
    c.status = 'stopped';
  }
}
batch.status = 'stopped';
batch.completedAt = Date.now();
batch.stats = computeStats(batch);
delete batch.review;
logEvent('info', 'run', `Stopped batch "${batch.name}"`, { reason: reason || 'user', wasRunning, stats: batch.stats });
await queueSave(batches);

// A stopped run still tagged the chunks it produced; keep that text.
await writeTaggedExport(batch);

if (wasRunning) {
  releaseRunLock(batchId);
  await new Promise((r) => chrome.storage.local.set({ [Q_ACTIVE]: null, automationActive: false }, r));
  clearExpectedDownloads('batch stopped by user');
  const targetId = await tabIdForBatch(batch);
  if (typeof targetId === 'number') {
    // Stop only this batch's own page and run, never another fish.audio tab.
    try {
      chrome.tabs.sendMessage(targetId, { action: 'stopRun', batchId, runId: batch.runId || null }, () => { void chrome.runtime.lastError; });
    } catch (e) { /* tab is gone */ }
  }
  await setCooldown(INTER_BATCH_COOLDOWN_MS);
  scheduleQueueWake(INTER_BATCH_COOLDOWN_MS + 50);
  // Another batch may still be running; only re-enable when the queue is idle.
  if (!batches.some((b) => b.id !== batchId && b.status === 'running')) {
    await restoreConflictingExtensions();
  }
}

  });
}

// Called on worker start. A batch left marked "running" belongs to a worker that
// died, so its in-flight chunks go back to pending and the chain resumes.
function queueRehydrate() {
  return withQueueLock(async () => {
const batches = await queueGet();
let touched = false;
for (const b of batches) {
  if (b.status === 'running') {
    for (const c of b.chunks) {
      if (c.status === 'generating' || c.status === 'downloading') c.status = 'pending';
    }
    b.status = deriveStatus(b, false);
    delete b.runId;
    delete b.review;
    b.stats = computeStats(b);
    touched = true;
    logEvent('warn', 'run', `Recovered interrupted batch "${b.name}"`, b.stats);
  }
}
if (touched) await new Promise((r) => chrome.storage.local.set({ [Q_ACTIVE]: null, automationActive: false }, r));
if (touched) await queueSave(batches);
if (!batches.some((b) => b.status === 'running')) {
  await restoreConflictingExtensions();
}
runLock = null;
// Sweep anything that sat in the bin past its 48 hours while the worker was dead.
await trashGet();
queueTick('worker-start');

  });
}

// Optional lifecycle events. Guarded because a throw here would abort the rest of
// this file, and the onMessage listener below is what makes the whole extension
// work. A missing optional API must never be able to kill it.
try {
  if (chrome.runtime.onStartup) chrome.runtime.onStartup.addListener(() => { queueRehydrate(); });
  if (chrome.runtime.onInstalled) chrome.runtime.onInstalled.addListener(() => {
    queueRehydrate();
    // Reloading the extension kills any capture tab that was mid-read, leaving
    // lastAttempt set with no lastCaptured. There is no tab left to wait for, so
    // clear the attempt and let the next account ping try again immediately.
    resetIncompleteAccountAttempts();
  });
} catch (e) {
  console.warn('[Background] lifecycle events unavailable', e);
}

function queueEditBatch(batchId, mutate) {
  return withQueueLock(async () => {
const batches = await queueGet();
const batch = batches.find((b) => b.id === batchId);
if (!batch) return { ok: false, reason: 'not found' };
mutate(batch);
await queueSave(batches);
return { ok: true };

  });
}

// Run this batch ahead of the others.
function queueRunNow(batchId) {
  return withQueueLock(async () => {
    const batches = await queueGet();
    const batch = batches.find((b) => b.id === batchId);
    if (!batch) return { ok: false, reason: 'not found' };
    if (batch.status === 'running') return { ok: false, reason: 'already running' };

    // Run next is scheduling, never preemption. Re-arm stopped/failed/excluded
    // chunks but leave already pending work alone. The chosen batch follows any
    // earlier Run next choice, so several clicks remain FIFO.
    if (batch.status !== 'pending') {
      for (const c of batch.chunks) {
        if (c.status !== 'done') {
          c.status = 'pending';
          c.error = null;
        }
      }
    }
    batch.stats = computeStats(batch);
    if (batch.stats.pending === 0) return { ok: false, reason: 'nothing left to run' };
    batch.status = 'pending';
    batch.startRequested = true;
    batch.completedAt = null;
    batch.autoRetried = false;
    batch.creditAcknowledged = false;
    delete batch.holdReason;
    // Clear any leftover credit-park mark from an older build. A top-up no
    // longer moves other batches by itself: only the batch the user starts
    // is scheduled.
    delete batch.creditParked;
    delete batch.creditParkedAt;
    delete batch.creditParkedAvailable;
    if (batch.suspended) {
      delete batch.suspended;
      delete batch.suspendedAt;
      delete batch.suspendedReason;
    }
    const at = batches.indexOf(batch);
    batches.splice(at, 1);
    let insert = 0;
    batches.forEach((b, i) => {
      if (b.status === 'running' || (b.status === 'pending' && b.startRequested)) insert = i + 1;
    });
    batches.splice(insert, 0, batch);
    await queueSave(batches);
    logEvent('info', 'run', `Scheduled "${batch.name}" to run next; the active batch is not interrupted`);

    const busy = runningBatch(batches);
    const paused = await queuePausedNow();
    if (busy || paused || isRunLocked()) {
      return { ok: true, started: false, scheduled: true };
    }
    // An idle explicit request may start immediately; a busy queue keeps the
    // existing inter-batch cooldown instead of racing the completion event.
    await new Promise((r) => chrome.storage.local.set({ [Q_COOLDOWN]: 0 }, r));
    const started = await queueTickUnlocked('run-now');
    return { ok: true, started, scheduled: !started };
  });
}

// ---------------------------------------------------------------------------
// Trash (v4.5.0)
// Removing a batch no longer destroys it. It is moved here whole, with a
// timestamp, and anything older than TRASH_TTL_MS is swept on the next touch, so
// the bin cannot grow forever without anyone having to empty it.
// ---------------------------------------------------------------------------

function trashSave(list) {
  return new Promise((r) => chrome.storage.local.set({ [Q_TRASH]: list }, r));
}

// Reads also purge. Doing it here rather than only at worker start means the 48
// hour limit is honoured even if the extension sat idle the whole time.
function trashGet() {
  return new Promise((resolve) => {
    chrome.storage.local.get([Q_TRASH], (res) => {
      const list = Array.isArray(res && res[Q_TRASH]) ? res[Q_TRASH] : [];
      const cutoff = Date.now() - TRASH_TTL_MS;
      const kept = list.filter((b) => b && b.id && b.trashedAt && b.trashedAt >= cutoff);
      const expired = list.length - kept.length;
      if (expired > 0) {
        logEvent('info', 'input', `Trash swept ${expired} batch(es) older than 48 hours`, {
          names: list.filter((b) => !kept.includes(b)).map((b) => b && b.name)
        });
        trashSave(kept);
      }
      resolve(kept);
    });
  });
}

// Move batches out of the queue and into the bin, remembering where each one sat
// so a restore can put it back in the same spot. Call inside the queue lock.
async function trashMove(batches, victims, reason) {
  if (!victims.length) return 0;
  const trash = await trashGet();
  const now = Date.now();
  for (const b of victims) {
    b.trashedAt = now;
    b.trashedOrder = batches.indexOf(b);
    b.trashedReason = reason || null;
    trash.push(b);
  }
  await trashSave(trash);
  await queueSave(batches.filter((b) => victims.indexOf(b) === -1));
  logEvent('warn', 'input', `Moved ${victims.length} batch(es) to the trash`, {
    names: victims.map((b) => b.name), reason: reason || null
  });
  return victims.length;
}

function queueTrashBatch(batchId) {
  return withQueueLock(async () => {
    const batches = await queueGet();
    const batch = batches.find((b) => b.id === batchId);
    if (!batch) return { ok: false, reason: 'not found' };
    if (batch.status === 'running') {
      logEvent('warn', 'run', `Refused to trash "${batch.name}" because it is running — stop it first`);
      return { ok: false, reason: 'running' };
    }
    releaseRunLock(batchId);
    await trashMove(batches, [batch], 'removed');
    if (!isRunLocked()) queueTick('after-trash');
    return { ok: true };
  });
}

// Bin every batch that has already finished. Running and waiting batches stay put,
// because they still owe audio.
function queueTrashFinished() {
  return withQueueLock(async () => {
    const batches = await queueGet();
    const victims = batches.filter((b) => b.status !== 'running' && b.status !== 'pending');
    const count = await trashMove(batches, victims, 'finished');
    if (!isRunLocked()) queueTick('after-trash-finished');
    return { ok: true, count };
  });
}

function queueGetTrash() {
  return withQueueLock(async () => ({ ok: true, batches: await trashGet() }));
}

function queueRestoreBatch(trashId) {
  return withQueueLock(async () => {
    const trash = await trashGet();
    const item = trash.find((b) => b.id === trashId);
    if (!item) return { ok: false, reason: 'not in the trash' };

    const batches = await queueGet();
    if (batches.some((b) => b.id === trashId)) return { ok: false, reason: 'already in the queue' };

    const at = Number.isFinite(item.trashedOrder)
      ? Math.min(Math.max(item.trashedOrder, 0), batches.length)
      : batches.length;

    delete item.trashedAt;
    delete item.trashedOrder;
    delete item.trashedReason;
    item.stats = computeStats(item);
    item.completedAt = null;
    // A batch that still owes chunks rejoins the queue so it runs again; one that
    // was completely finished comes back as finished, not as pending work.
    item.status = deriveStatus(item, false) === 'done' ? 'done' : 'pending';

    batches.splice(at, 0, item);
    await queueSave(batches);
    await trashSave(trash.filter((b) => b.id !== trashId));

    logEvent('info', 'run', `Restored "${item.name}" from the trash`, {
      status: item.status, stats: item.stats
    });
    if (item.status === 'pending' && !isRunLocked()) queueTick('after-restore');
    return { ok: true, status: item.status };
  });
}

function queueDeleteForever(trashId) {
  return withQueueLock(async () => {
    const trash = await trashGet();
    const item = trash.find((b) => b.id === trashId);
    if (!item) return { ok: false, reason: 'not in the trash' };
    await trashSave(trash.filter((b) => b.id !== trashId));
    logEvent('warn', 'input', `Deleted "${item.name}" from the trash for good`, { name: item.name });
    return { ok: true };
  });
}

function queueEmptyTrash() {
  return withQueueLock(async () => {
    const trash = await trashGet();
    if (!trash.length) return { ok: true, count: 0 };
    await trashSave([]);
    logEvent('warn', 'input', `Emptied the trash (${trash.length} batch(es) deleted for good)`, {
      names: trash.map((b) => b.name)
    });
    return { ok: true, count: trash.length };
  });
}

// Manual Resume from a card. Clears the worker-side suspended flag as well as
// telling the page to carry on, otherwise the next heartbeat would immediately
// suspend it again.
function queueResumeBatch(batchId) {
  return withQueueLock(async () => {
    const batches = await queueGet();
    const batch = batches.find((b) => b.id === batchId);
    if (!batch) return { ok: false, reason: 'not found' };
    if (batch.status !== 'running') return { ok: false, reason: 'not running' };

    const targetId = await tabIdForBatch(batch);
    if (typeof targetId !== 'number') return { ok: false, reason: 'no fish.audio text-to-speech tab' };

    let ok = false;
    try {
      const res = await new Promise((r) => chrome.tabs.sendMessage(targetId, { action: 'resumeAutomation', batchId, runId: batch.runId || null }, r));
      ok = !!(res && res.ok);
    } catch (e) { ok = false; }
    if (!ok) return { ok: false, reason: 'the page did not accept it' };

    batch.suspended = false;
    delete batch.suspendedAt;
    delete batch.suspendedReason;
    batch.stats = computeStats(batch);
    await queueSave(batches);
    touchRunLock(batch.id);
    logEvent('info', 'run', `Resumed "${batch.name}"`);
    return { ok: true };
  });
}

function queueEditChunk(batchId, index, text) {
  return withQueueLock(async () => {
const batches = await queueGet();
const batch = batches.find((b) => b.id === batchId);
if (!batch) return { ok: false };
if (batch.status === 'running') return { ok: false, reason: 'running' };
const chunk = batch.chunks.find((c) => c.index === index);
if (!chunk) return { ok: false, reason: 'no chunk' };

const clean = String(text || '').replace(/\r\n/g, '\n').trim();
if (!clean) return { ok: false, reason: 'empty' };
if (clean.length > 500) return { ok: false, reason: 'too long', chars: clean.length };

chunk.text = clean;
chunk.chars = clean.length;
chunk.status = 'pending';
chunk.error = null;
batch.stats = computeStats(batch);
// Editing text is not a Queue command. A stopped or excluded batch stays out
// until the user explicitly asks to run it again.
if (batch.status !== 'held' && batch.status !== 'stopped') batch.status = deriveStatus(batch, false);
logEvent('info', 'input', `Edited chunk ${index + 1} of "${batch.name}"`, { chars: clean.length });
await queueSave(batches);
return { ok: true };

  });
}

function queueRetryChunks(batchId, indices) {
  return withQueueLock(async () => {
const batches = await queueGet();
const batch = batches.find((b) => b.id === batchId);
if (!batch) return { ok: false };
if (batch.status === 'running') return { ok: false, reason: 'running' };

// One Retry picks up everything the batch still owes: real failures, chunks the
// user stopped, and chunks that were deferred because the balance ran out. The
// page numbers by original batch position, so a retry after switching to a fresh
// account re-downloads them under their original 001/002/003 names.
const list = Array.isArray(indices) && indices.length
  ? indices
  : batch.chunks
      .filter((c) => c.status === 'failed' || c.status === 'stopped' || c.status === 'deferred')
      .map((c) => c.index);

for (const i of list) {
  const c = batch.chunks.find((x) => x.index === i);
  if (c) { c.status = 'pending'; c.error = null; }
}
batch.stats = computeStats(batch);
batch.status = deriveStatus(batch, false);
batch.completedAt = null;
// A manual Retry puts the batch back in the queue, so the credit-park mark it
// carried is spent.
delete batch.creditParked;
delete batch.creditParkedAt;
delete batch.creditParkedAvailable;
// A manual Retry is a new launch, so the earlier "Continue anyway" answer no
// longer applies: the launch pre-flight gets to check the live balance again.
// batch.creditPolicy ("Generate what I can afford") is deliberately KEPT: the
// pre-flight then re-cuts silently against the new balance instead of raising
// the same dialog on every Retry (v4.11.0).
batch.creditAcknowledged = false;
// A manual Retry earns a fresh automatic pass at the end, too.
batch.autoRetried = false;
logEvent('info', 'run', `Requeued ${list.length} chunk(s) in "${batch.name}"`);
await queueSave(batches);
if (!isRunLocked()) queueTick('after-retry');
return { ok: true, count: list.length };

  });
}

// Copy a batch's text and settings into a fresh pending batch. Chunk status is
// deliberately reset: a duplicate is a new run, even when the source is finished
// or stopped. It stays queued (no tick here) so duplicating a finished batch
// cannot silently spend credits; if another batch is running, the ordinary
// finish handler will pick it up.
function queueDuplicateBatch(batchId) {
  return withQueueLock(async () => {
    const batches = await queueGet();
    const source = batches.find((b) => b.id === batchId);
    if (!source) return { ok: false, reason: 'not found' };

    const now = Date.now();
    const copy = {
      id: qId(),
      // Keep the link to the source obvious. Renumbering would collide with the
      // active-only counter used by addBatch whenever the source is finished.
      name: `${source.name} copy`,
      prefix: source.prefix || '',
      tabId: typeof source.tabId === 'number' ? source.tabId : null,
      createdAt: now,
      status: 'pending',
      collapsed: false,
      settings: JSON.parse(JSON.stringify(source.settings || {})),
      chunks: source.chunks.map((c, i) => ({
        index: i,
        text: c.text,
        chars: c.chars || c.text.length,
        status: 'pending',
        error: null,
        attempts: 0
      })),
      stats: null,
      startedAt: null,
      completedAt: null,
      autoRetried: false,
      creditPolicy: source.creditPolicy || null
    };
    copy.stats = computeStats(copy);

    batches.push(copy);
    await queueSave(batches);
    logEvent('success', 'run', `Duplicated "${source.name}" as "${copy.name}"`, {
      chunks: copy.chunks.length,
      prefix: copy.prefix || '(none)',
      source: source.id
    });
    return { ok: true, batch: copy };
  });
}

function queueRemoveChunk(batchId, index) {
  return withQueueLock(async () => {
const batches = await queueGet();
const batch = batches.find((b) => b.id === batchId);
if (!batch) return { ok: false };
if (batch.status === 'running') return { ok: false, reason: 'running' };
if (batch.chunks.length <= 1) {
  logEvent('warn', 'run', `Refused to remove the last chunk of "${batch.name}"`);
  return { ok: false, reason: 'last chunk' };
}
batch.chunks = batch.chunks.filter((c) => c.index !== index);
// Reindex so the UI, the 001/002 numbering and the retry paths stay in step.
batch.chunks.forEach((c, i) => { c.index = i; });
batch.stats = computeStats(batch);
if (batch.status !== 'held') batch.status = deriveStatus(batch, false);
logEvent('warn', 'input', `Removed chunk ${index + 1} from "${batch.name}"`, { left: batch.chunks.length });
await queueSave(batches);
return { ok: true };

  });
}

// Remove several chunks in one write (v4.11.0). Indices are the current ones;
// the survivors are renumbered once, so the order of removal cannot matter.
function queueRemoveChunks(batchId, indices) {
  return withQueueLock(async () => {
    const batches = await queueGet();
    const batch = batches.find((b) => b.id === batchId);
    if (!batch) return { ok: false, reason: 'not found' };
    if (batch.status === 'running') return { ok: false, reason: 'running' };
    const drop = new Set((Array.isArray(indices) ? indices : []).map(Number));
    if (!drop.size) return { ok: false, reason: 'nothing selected' };
    const keep = batch.chunks.filter((c) => !drop.has(c.index));
    if (keep.length === 0) return { ok: false, reason: 'that would remove every chunk; delete the batch instead' };
    const removed = batch.chunks.length - keep.length;
    batch.chunks = keep;
    batch.chunks.forEach((c, i) => { c.index = i; });
    batch.stats = computeStats(batch);
    if (batch.status !== 'held' && batch.status !== 'stopped') batch.status = deriveStatus(batch, false);
    logEvent('warn', 'input', `Removed ${removed} chunk(s) from "${batch.name}"`, { left: batch.chunks.length });
    await queueSave(batches);
    return { ok: true, count: removed };
  });
}

// Sweep Stuck (v4.11.0, after TurboFlow). The recovery button for a queue that
// claims to be running but is not: a dead tab, a page that stopped answering, a
// lock left behind by a crash. Everything in flight in the target batch (or in
// every running batch when batchId is null) is marked failed with a clear reason,
// the run lock and active flags are cleared, and the page is told to stop. The
// chunks then come back with one Retry, under their original numbers.
function queueSweepStuck(batchId) {
  return withQueueLock(async () => {
    const batches = await queueGet();
    const targets = batches.filter((b) => batchId
      ? b.id === batchId
      : (b.status === 'running' || b.chunks.some((c) => c.status === 'generating' || c.status === 'downloading')));
    let swept = 0;
    let anyRunning = false;
    for (const b of targets) {
      const wasRunning = b.status === 'running';
      if (wasRunning) anyRunning = true;
      for (const c of b.chunks) {
        const inFlight = c.status === 'generating' || c.status === 'downloading';
        // Pending chunks of a batch that was running are swept too: leaving them
        // pending would relaunch the same wedged batch on the next tick.
        if (inFlight || ((wasRunning || batchId) && c.status === 'pending')) {
          c.status = 'failed';
          c.error = 'Swept (stuck); Retry to redo';
          swept++;
        }
      }
      if (b.suspended) { delete b.suspended; delete b.suspendedAt; delete b.suspendedReason; }
      b.status = deriveStatus(b, false);
      b.completedAt = Date.now();
      b.stats = computeStats(b);
      if (runLock && runLock.batchId === b.id) runLock = null;
    }
    // A global sweep also clears a lock that no batch owns any more.
    if (!batchId && runLock && !batches.some((b) => b.id === runLock.batchId && b.status === 'running')) runLock = null;
    await queueSave(batches);

    const activeId = await new Promise((r) => chrome.storage.local.get([Q_ACTIVE], (v) => { void chrome.runtime.lastError; r((v || {})[Q_ACTIVE] || null); }));
    const clearActive = !batchId || anyRunning || (activeId && targets.some((b) => b.id === activeId));
    if (clearActive) {
      await new Promise((r) => chrome.storage.local.set({ [Q_ACTIVE]: null, automationActive: false }, r));
      clearExpectedDownloads('swept stuck');
      const tabs = await new Promise((r) => chrome.tabs.query({ url: FISH_TTS_QUERY }, r));
      for (const t of (tabs || [])) {
        try { chrome.tabs.sendMessage(t.id, { action: 'stopRun' }, () => { void chrome.runtime.lastError; }); } catch (e) { /* tab gone */ }
      }
    }
    const where = batchId && targets[0] ? ` in "${targets[0].name}"` : '';
    logEvent('warn', 'run', swept
      ? `Swept ${swept} stuck chunk(s)${where}. Press Retry failed to redo them.`
      : 'Sweep found nothing stuck; cleared the run state anyway', { swept, batches: targets.length });
    if (clearActive) {
      if (queueTimer) { clearTimeout(queueTimer); queueTimer = null; }
      await setCooldown(INTER_BATCH_COOLDOWN_MS);
      queueTimer = setTimeout(() => { queueTick('after-sweep'); }, INTER_BATCH_COOLDOWN_MS + 50);
    }
    return { ok: true, count: swept };
  });
}

// Import a queue export (v4.11.0). Every batch gets a new id and lands stopped,
// so importing never spends credits by itself. Chunk statuses collapse to
// done / pending; anything in flight at export time is pending again.
function queueImportBatches(list) {
  return withQueueLock(async () => {
    const input = Array.isArray(list) ? list : (list && typeof list === 'object' ? [list] : []);
    const batches = await queueGet();
    let added = 0;
    for (const src of input) {
      if (!src || !Array.isArray(src.chunks) || !src.chunks.length) continue;
      const chunks = src.chunks
        .map((c) => (typeof c === 'string' ? { text: c } : c))
        .filter((c) => c && typeof c.text === 'string' && c.text.trim());
      if (!chunks.length) continue;
      const b = {
        id: qId(),
        name: String(src.name || 'Imported batch').slice(0, 120),
        prefix: String(src.prefix || ''),
        tabId: null,
        createdAt: Date.now() + added,
        status: 'stopped',
        collapsed: true,
        settings: (src.settings && typeof src.settings === 'object') ? JSON.parse(JSON.stringify(src.settings)) : {},
        creditPolicy: src.creditPolicy === 'affordable' ? 'affordable' : null,
        chunks: chunks.map((c, i) => ({
          index: i,
          text: c.text,
          chars: c.text.length,
          status: c.status === 'done' ? 'done' : 'pending',
          error: null,
          attempts: 0
        })),
        stats: null,
        startedAt: null,
        completedAt: null,
        autoRetried: false
      };
      b.stats = computeStats(b);
      b.status = b.stats.pending === 0 ? 'done' : 'stopped';
      batches.push(b);
      added++;
    }
    if (!added) return { ok: false, reason: 'no batches with text found in that file' };
    await queueSave(batches);
    logEvent('info', 'input', `Imported ${added} batch(es). They are stopped; press Start on one to run it.`, { added });
    return { ok: true, count: added };
  });
}

// Kept as the old action name so a stale panel still does something sane: it now
// moves finished batches to the trash rather than destroying them.
function queueClearFinished() {
  return queueTrashFinished();
}

// Pre-submit forecast for the side panel. Measures the batch the user is about
// to add against the live balance and the batches already in front of it, so
// the warning can name both this batch and any queued batch it would starve.
// This is the multi-batch check: the old one compared raw characters to
// credits, which almost never fired.
async function queueCreditForecast(token, teamId, lengths, autoTagAll, mode) {
  const batches = await queueGet();
  const queued = batches
    .filter((b) => b.status === 'running' || b.status === 'pending')
    .map((b) => ({ id: b.id, name: b.name, status: b.status, cost: remainingCredits(b) }));
  const candidateCost = FishFlowCredits.lengthsCredits(lengths, !!autoTagAll);
  if (!token || !teamId) return { ok: false, reason: 'no session token', candidateCost };
  const res = await fetchCreditsFromApi(token, teamId);
  if (!res.ok) return { ok: false, reason: res.reason, candidateCost };

  const forecast = FishFlowCredits.forecastQueue(res.credits, queued, candidateCost, mode);
  return {
    ok: true,
    balance: res.credits,
    total: res.total,
    reserved: queued.reduce((sum, b) => sum + b.cost, 0),
    queued,
    candidateCost,
    candidateFunded: forecast.candidateFunded,
    candidateShortBy: forecast.candidateShortBy,
    candidateStartsAfter: forecast.candidate ? forecast.candidate.startsAfter : 0,
    blocked: forecast.items.filter((i) => !i.funded && i.status !== 'candidate')
  };
}

// ---------------------------------------------------------------------------
// Credits via the official API (v3.4.0)
// The page keeps its session token in localStorage. The content script reads it
// and hands it here; the service worker performs the request so it carries the
// extension's host permission for api.fish.audio and is not subject to CORS.
// Read-only GET. The token is never logged and never written to storage.
// ---------------------------------------------------------------------------
const FISH_API = 'https://api.fish.audio';

function fetchCreditsFromApi(token, teamId) {
  if (!token || !teamId) {
    return Promise.resolve({ ok: false, reason: 'missing token or team id' });
  }

  return fetch(`${FISH_API}/wallet/${encodeURIComponent(teamId)}/package`, {
    method: 'GET',
    // Must be 'omit': the API replies Access-Control-Allow-Credentials: false,
    // so sending cookies makes the browser reject the response outright.
    credentials: 'omit',
    headers: {
      'accept': 'application/json',
      'x-team-id': teamId,
      'x-workspace-id': teamId,
      'Authorization': `Bearer ${token}`
    }
  })
    .then((res) => {
      if (!res.ok) return { ok: false, reason: `http ${res.status}` };
      return res.json();
    })
    .then((json) => {
      const balance = parseInt(json && json.balance, 10);
      if (Number.isNaN(balance)) return { ok: false, reason: 'no balance field' };
      return { ok: true, credits: balance, total: json.total, type: json.type };
    })
    .catch((err) => ({ ok: false, reason: String(err && err.message ? err.message : err) }));
}

// ---------------------------------------------------------------------------
// Auto Tag All (v4.7.0)
// The page's own "Auto Tag All" button POSTs the editor text to /enhance/text
// and writes the tagged script back into the editor. The extension makes the
// same request itself instead of clicking that button, for two reasons:
//   - the tagged text comes back as a string, so a chunk can be tagged BEFORE
//     it reaches the editor. Nothing then depends on the page's editor state,
//     which fillText() writes by innerHTML and TipTap does not necessarily
//     track, nor on a button that may be missing or busy.
//   - there is no UI to wait on, no spinner to race and no toast to dismiss.
// Observed request (user HAR, 23 Oct 2026):
//   POST /enhance/text  {"payload":{"text":"...","version":"s2.1-pro"}}
//   -> {"enhanced_script":"On your counter, your [emphasis] phone screams ..."}
// Same auth as the credits call: bearer token, cookies omitted because the API
// answers Access-Control-Allow-Credentials: false.
// ---------------------------------------------------------------------------
const TTS_VERSION_FALLBACK = 's2.1-pro';

function enhanceTextFromApi(token, teamId, text, version) {
  if (!token || !teamId) return Promise.resolve({ ok: false, reason: 'missing token or team id' });
  if (!text) return Promise.resolve({ ok: false, reason: 'empty text' });

  return fetch(`${FISH_API}/enhance/text`, {
    method: 'POST',
    credentials: 'omit',
    headers: {
      'accept': 'application/json',
      'content-type': 'application/json',
      'x-team-id': teamId,
      'x-workspace-id': teamId,
      'Authorization': `Bearer ${token}`
    },
    body: JSON.stringify({ payload: { text, version: version || TTS_VERSION_FALLBACK } })
  })
    .then(async (res) => {
      // Kept in one step on purpose. Splitting the status check and the body
      // read into two .then()s lets the second one run on the first one's error
      // object, which turns "http 401" into "no enhanced_script in the response"
      // and hides the one detail that says the session token expired.
      if (!res.ok) return { ok: false, reason: `http ${res.status}` };
      const json = await res.json();
      const enhanced = json && typeof json.enhanced_script === 'string' ? json.enhanced_script : null;
      if (!enhanced) return { ok: false, reason: 'no enhanced_script in the response' };
      return { ok: true, text: enhanced };
    })
    .catch((err) => ({ ok: false, reason: String(err && err.message ? err.message : err) }));
}

// Handle messages from content script or popup

// ---- download ownership (v4.11.1) -------------------------------------------
// FishFlow shares the browser with other download-naming extensions (TurboFlow in
// particular). These decide which downloads are FishFlow's business at all.

function ownBlobUrlPrefix() {
  return `blob:chrome-extension://${chrome.runtime.id}/`;
}

// Started by this extension: the trimmed WAV, the merged track, the log export.
function isOwnExtensionDownload(item) {
  if (!item) return false;
  if (item.byExtensionId === chrome.runtime.id) return true;
  return !!item.url && item.url.startsWith(ownBlobUrlPrefix());
}

// Started by, or served from, ANOTHER extension. fish.audio's own page downloads
// carry no byExtensionId and an https or page blob URL, so they never match.
function isForeignExtensionDownload(item) {
  if (!item || isOwnExtensionDownload(item)) return false;
  if (item.byExtensionId) return true;
  const url = String(item.url || '');
  return url.startsWith('blob:chrome-extension://') || url.startsWith('chrome-extension://');
}

// One log line per foreign extension per worker life: enough to show in the Logs
// tab that FishFlow saw, and deliberately left alone, another extension's files.
const foreignDownloadNoted = new Set();
function noteForeignDownload(item) {
  const who = item.byExtensionName || item.byExtensionId || 'another extension';
  if (foreignDownloadNoted.has(who)) return;
  foreignDownloadNoted.add(who);
  logEvent('info', 'download', `Left a download from ${who} alone (it names its own files)`, {
    file: item.filename || null
  });
}

// Safety net: once a chunk FishFlow named has its final path, check that the path
// is the one FishFlow asked for. Chrome gives a naming conflict to whichever
// extension was installed or reloaded last, so if anything ever wins over FishFlow
// again, the Logs tab says so by chunk instead of the folder silently filling with
// UUID names. Chrome's uniquify (" (1)") still counts as a match.
chrome.downloads.onChanged.addListener((delta) => {
  if (!delta) return;
  // Completion is the earliest event that proves the bytes are on disk. The
  // filename may be absent from a state-only delta, so this cannot sit behind
  // the filename check below.
  if (delta.state && pendingDownloadProofs.has(delta.id)) {
    if (delta.state.current === 'complete') settleDownloadProof(delta.id, true);
    else if (delta.state.current === 'interrupted') {
      settleDownloadProof(delta.id, false, 'The download was interrupted');
    }
  }
  if (!delta.filename || !delta.filename.current) return;
  const wanted = resolvedDownloadNames.get(delta.id);
  if (!wanted) return;
  const got = String(delta.filename.current).split(/[\\/]/).pop();
  const wantBase = String(wanted).split('/').pop().replace(/\.[^.]+$/, '');
  if (got.startsWith(wantBase)) return;
  logEvent('error', 'download', `Another extension renamed FishFlow's "${wanted}" to "${got}"`, {
    downloadId: delta.id,
    hint: 'Chrome lets the most recently installed or reloaded extension win a naming conflict. Reload FishFlow and report this log.'
  });
});

// The one place a prefix is cleaned before it becomes a filename. Spaces and the
// full stop of a chapter number are kept: "3. Part 1" names the file
// "3. Part 1-001.wav", not "3_Part_1-001.wav". Until v4.11.5 every run of spaces
// was turned into "_" here and the dot was filtered out, so the panel showed one
// string and the disk got another. Only characters a filename cannot carry are
// removed.
// Keep in sync with sanitizePrefix() in popup.js: this names the file on disk,
// that one fills the Prefix box, and the two must agree.
function sanitizePrefixForFilename(raw) {
  return String(raw || '')
    .replace(/[^a-zA-Z0-9_\-\s.\u4e00-\u9fa5]/g, '')
    // "3.Part" is a chapter marker with the space knocked out; put it back.
    // (?!\d) keeps a real decimal such as "3.5" untouched.
    .replace(/^(\d{1,4})\.(?!\d)\s*/, '$1. ')
    .replace(/\s+/g, ' ')
    .trim()
    // Windows drops a trailing dot or space from a name, so drop it here.
    .replace(/[.\s]+$/, '');
}

// Intercept and rename downloads instantly
chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
  // v4.11.1: never touch a download that belongs to another extension.
  //
  // Chrome lets every extension with this listener suggest a name, and when two
  // suggest one, the one installed (or reloaded) most recently wins. TurboFlow
  // names only its own downloads and answers suggest() with nothing for the rest,
  // which Chrome treats as "no opinion". FishFlow did not return the courtesy:
  // with Trim Silence on it took ANY "blob:chrome-extension://" download for a
  // trimmed chunk, so each TurboFlow video saved during a FishFlow run used up a
  // slot in the naming queue (every later FishFlow file then carried the wrong
  // number) and, when FishFlow had been reloaded more recently, overwrote
  // TurboFlow's own filename as well. Releasing other extensions' downloads
  // untouched, first thing, ends both.
  if (isForeignExtensionDownload(item)) {
    noteForeignDownload(item);
    suggest();
    return;
  }

  // The Logs tab saves a plain-text report through chrome.downloads. It is an
  // extension-initiated blob, which otherwise looks exactly like a trimmed audio
  // download during a run, so it must be named here and then released.
  //
  // Neither the `filename` passed to chrome.downloads.download() nor
  // item.filename survives a listener: suggest() with no name means "use the URL's
  // own name", and for a blob that is the UUID at the end of the blob. The export
  // therefore landed as "bd6612fa-709f-4e5e-8b47-10adbf8d7e2e.txt" while the log
  // claimed the friendly name. popup.js now registers the name it wants against the
  // blob URL before it starts the download, and this is where it is read back.
  const registeredName = item.url ? namedDownloadTargets.get(item.url) : null;
  if (registeredName) {
    const record = typeof registeredName === 'string' ? null : registeredName;
    const name = record ? registeredName.filename : registeredName;
    if (record) {
      // A panel-named trimmed WAV. Its chunk is carried on the registration, so
      // no FIFO slot is consumed and a repeat event cannot rename the following
      // chunk. If the same ticket is seen again, reuse its first name.
      const ticketKey = record.ticket
        ? record.ticket + ':' + (record.variant || 'a')
        : null;
      const prior = ticketKey && resolvedDownloadTickets.get(ticketKey);
      const finalName = prior || name;
      if (ticketKey && !prior) {
        resolvedDownloadTickets.set(ticketKey, finalName);
        if (resolvedDownloadTickets.size > 200) {
          resolvedDownloadTickets.delete(resolvedDownloadTickets.keys().next().value);
        }
      }
      if (record.batchId && record.chunkNum) {
        resolvedDownloadNames.set(item.id, finalName);
        const rawItemUrl = String(item.url || '');
        const urlKey = String(item.finalUrl || (rawItemUrl.startsWith('https://') ? rawItemUrl : ''));
        if (urlKey) {
          resolvedDownloadUrls.set(urlKey, { name: finalName, at: Date.now() });
          if (resolvedDownloadUrls.size > 200) {
            resolvedDownloadUrls.delete(resolvedDownloadUrls.keys().next().value);
          }
        }
        recordPendingDownload(item.id, {
          batchId: record.batchId,
          runId: record.runId,
          chunkNum: record.chunkNum
        });
      }
      suggest({ filename: finalName, conflictAction: 'uniquify' });
      return;
    }
    suggest({ filename: name, conflictAction: 'uniquify' });
    return;
  }

  // Our own text exports only. A .txt saved from any website used to get a
  // suggestion here too, which put FishFlow in a naming conflict with whatever
  // else wanted to name it.
  const ownDownload = isOwnExtensionDownload(item);
  if (ownDownload && ((item.mime && item.mime.startsWith('text/')) || (item.filename && /\.txt$/i.test(item.filename)))) {
    // No registration (an older panel, or the message was lost). item.filename is
    // the only clue left, and it may already be the blob's UUID.
    suggest(item.filename ? { filename: item.filename, conflictAction: 'uniquify' } : undefined);
    return;
  }

  const isActive = currentActive;

  // Preserve custom merged track filenames (ours only, for the same reason)
  if (ownDownload && item.filename && (
    item.filename.includes('Merged') || 
    item.filename.includes('- Merged')
  )) {
    logEvent('info', 'download', `Preserved merged filename: ${item.filename}`);
    suggest({ filename: item.filename, conflictAction: 'uniquify' });
    return;
  }

  const isSelf = item.byExtensionId === chrome.runtime.id;
  // Extension blobs only. This used to accept ANY "blob:" URL, and fish.audio's own
  // download button hands the browser a blob too, so the page's raw file was treated
  // as a second target for the same chunk and took a second slot from the naming
  // queue. The trimmed WAV popup.js creates is already covered by isSelf.
  // v4.11.1: and only THIS extension's blobs. "Any extension's blob" matched every
  // TurboFlow video download as well.
  const isExtensionBlob = !!item.url && item.url.startsWith(ownBlobUrlPrefix());
  const urlMatches = (item.url && item.url.includes('fish.audio')) || (item.finalUrl && item.finalUrl.includes('fish.audio'));
  const referrerMatches = item.referrer && item.referrer.includes('fish.audio');
  const isFromFishAudio = urlMatches || referrerMatches;

  // Determine if this download is the target audio file to rename and save
  // When silence trimming is active, popup.js cancels the raw page download and triggers the trimmed WAV download (isSelf/isExtensionBlob).
  // When silence trimming is inactive, the raw page download (isFromFishAudio && !isSelf) is saved directly.
  const isTargetDownload = isActive && (
    (currentTrimSilenceActive && (isSelf || isExtensionBlob)) ||
    (!currentTrimSilenceActive && isFromFishAudio && !isSelf)
  );

  if (isTargetDownload) {
    // One download, one name, one queue slot.
    //
    // Chrome fires this listener again when the response redirects, and fish.audio
    // redirects: the first event carries the UUID .wav name, the second the
    // "SleepyCatHey-…mp3" name for the same file. Both used to fall through to the
    // queue below, so a single download consumed TWO slots and the queue drained
    // twice as fast as the run produced files. Once it emptied, every later chunk
    // was named from the single global activeChunkNum, which is why files carried
    // one chunk's number and another chunk's audio.
    const alreadyNamed = resolvedDownloadNames.get(item.id);
    if (alreadyNamed) {
      suggest({ filename: alreadyNamed, conflictAction: 'uniquify' });
      return;
    }
    // Redirects have a stable https URL; blob URLs are unique per download and
    // are handled by their own registration, so they never dedupe by URL.
    const rawUrl = String(item.url || '');
    const urlKey = String(item.finalUrl || (rawUrl.startsWith('https://') ? rawUrl : ''));
    const urlRecord = urlKey ? resolvedDownloadUrls.get(urlKey) : null;
    const urlNamed = urlRecord && Date.now() - urlRecord.at < URL_DEDUPE_MS
      ? urlRecord.name
      : null;
    if (urlNamed) {
      suggest({ filename: urlNamed, conflictAction: 'uniquify' });
      return;
    }

    // Determine extension
    let ext = 'mp3';
    if (currentTrimSilenceActive || (item.filename && item.filename.endsWith('.wav'))) {
      ext = 'wav';
    } else if (item.filename) {
      const parts = item.filename.split('.');
      ext = parts.length > 1 ? parts.pop() : 'mp3';
    }

    // Deterministically resolve chunkNum and variant from FIFO queue
    let chunkNumToUse = activeChunkNum;
    let chunkTextToUse = currentChunkText;
    let variantCharToUse = currentVariantChar;
    // Which batch asked for this download. Carried on the registry entry rather
    // than read from storage, because by the time a slow file lands the batch may
    // already have been stopped and the active id cleared.
    let registeredBatchId = null;
    let registeredRunId = null;
    let registeredTicket = null;

    if (expectedDownloadsQueue.length > 0) {
      const currentTarget = expectedDownloadsQueue[0];
      chunkNumToUse = currentTarget.chunkNum;
      chunkTextToUse = currentTarget.chunkText;
      variantCharToUse = currentTarget.variantChar;
      registeredBatchId = currentTarget.batchId || null;
      registeredRunId = currentTarget.runId || null;
      registeredTicket = currentTarget.ticket || null;

      // Cycle variant char for next item of this chunk
      currentTarget.variantChar = String.fromCharCode(currentTarget.variantChar.charCodeAt(0) + 1);
      currentTarget.variantsRemaining--;

      if (currentTarget.variantsRemaining <= 0) {
        expectedDownloadsQueue.shift();
      }
    } else {
      // Nothing was registered for this download. Name it after the chunk the page
      // last announced, but do NOT invent a new variant letter: advancing
      // currentVariantChar here is what produced "_a" and "_b" files that were
      // byte-identical, because the second one was the same download arriving
      // twice, not a second take of the same line.
      variantCharToUse = 'a';
      logEvent('warn', 'download', `Download with no registered chunk — named after chunk ${activeChunkNum}`, {
        from: item.filename
      });
    }

    // One helper decides the name, and the pre-run existence check calls the same
    // one, so what we look for and what we write can never disagree. A ticket that
    // was already named (redirect with a new download id) keeps that name.
    const ticketKey = registeredTicket
      ? registeredTicket + ':' + variantCharToUse
      : null;
    const ticketedName = ticketKey ? resolvedDownloadTickets.get(ticketKey) : null;
    const newName = ticketedName ||
      buildChunkFileName(chunkNumToUse, chunkTextToUse, variantCharToUse, ext).name;
    if (ticketKey && !ticketedName) {
      resolvedDownloadTickets.set(ticketKey, newName);
      if (resolvedDownloadTickets.size > 200) {
        resolvedDownloadTickets.delete(resolvedDownloadTickets.keys().next().value);
      }
    }

    logEvent('info', 'download', `Renamed download -> ${newName}`, {
      from: item.filename, chunk: chunkNumToUse, variant: variantCharToUse,
      trimmed: currentTrimSilenceActive, queueLeft: expectedDownloadsQueue.length
    });
    // Keep this download's proof until the file is complete. A rename is only a
    // promise; marking done here is what let a cancelled download look finished.
    recordPendingDownload(item.id, {
      batchId: registeredBatchId,
      runId: registeredRunId,
      chunkNum: chunkNumToUse
    });
    // Remembered so a second determine event for the same download re-applies this
    // name instead of consuming another queue slot. Capped so a long session cannot
    // grow it without bound.
    resolvedDownloadNames.set(item.id, newName);
    if (resolvedDownloadNames.size > 200) {
      resolvedDownloadNames.delete(resolvedDownloadNames.keys().next().value);
    }
    const rawItemUrl = String(item.url || '');
    const namedUrl = String(item.finalUrl || (rawItemUrl.startsWith('https://') ? rawItemUrl : ''));
    if (namedUrl) {
      resolvedDownloadUrls.set(namedUrl, { name: newName, at: Date.now() });
      if (resolvedDownloadUrls.size > 200) {
        resolvedDownloadUrls.delete(resolvedDownloadUrls.keys().next().value);
      }
    }
    suggest({ filename: newName, conflictAction: 'uniquify' });
  } else {
    // Release non-target downloads instantly (e.g. raw downloads when trimming is active)
    suggest();
  }
});

// ---------------------------------------------------------------------------
// ACCOUNTS LEDGER (v4.10.0)
// One Chrome profile holds several fish.audio logins. chrome.storage.local is
// scoped to this profile, so the whole table lives here and survives worker
// eviction, panel closes and browser restarts.
//
//   active_team_id  stable key for one account (an email address can change)
//   email           read only from the team dashboard
//   credits         wallet API / creditsUpdate, refreshed constantly
//   resetLabel      read only from the team dashboard
//
// When the worker sees a team id with no fresh record, it opens the dashboard
// (/app/team-dashboard/, formerly /app/team/) with active:false beside the
// focused tab. The page's own content script reports a snapshot; this worker
// merges it, closes the marked tab and tells the panel. Only tabs carrying
// #ff-capture are ours, so a dashboard page the user opened by hand is never
// closed.
// ---------------------------------------------------------------------------

function newAccountRecord(teamId) {
  return {
    teamId: teamId,
    email: null,
    credits: null,
    creditsTotal: null,
    resetLabel: null,
    resetAt: null,
    firstSeen: Date.now(),
    lastSeen: Date.now(),
    lastCaptured: null,
    lastAttempt: null
  };
}

function normaliseLedger(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const accounts = source.accounts && typeof source.accounts === 'object' && !Array.isArray(source.accounts)
    ? source.accounts
    : {};
  const out = {
    version: 2,
    currentTeamId: typeof source.currentTeamId === 'string' ? source.currentTeamId : null,
    accounts: {},
    accountOrder: []
  };
  for (const key of Object.keys(accounts)) {
    if (!key || !accounts[key] || typeof accounts[key] !== 'object') continue;
    out.accounts[key] = Object.assign(newAccountRecord(key), accounts[key], { teamId: key });
  }
  // The list is capped at 50 accounts. When it overflows the least recently
  // seen rows go, so an old build's stray key cannot grow the store forever.
  const recentFirst = Object.keys(out.accounts).sort((a, b) =>
    (out.accounts[b].lastSeen || 0) - (out.accounts[a].lastSeen || 0));
  if (recentFirst.length > MAX_LEDGER_ACCOUNTS) {
    for (const key of recentFirst.slice(MAX_LEDGER_ACCOUNTS)) delete out.accounts[key];
  }

  const savedOrder = Array.isArray(source.accountOrder) ? source.accountOrder : recentFirst;
  const seen = new Set();
  for (const id of savedOrder) {
    if (typeof id === 'string' && out.accounts[id] && !seen.has(id)) {
      out.accountOrder.push(id);
      seen.add(id);
    }
  }
  // Preserve explicit positions while adding accounts created since the order
  // was saved. Missing accounts are appended in their existing recency order.
  for (const id of recentFirst) {
    if (out.accounts[id] && !seen.has(id)) {
      out.accountOrder.push(id);
      seen.add(id);
    }
  }
  return out;
}

// A FAILED storage read must never look like an empty ledger. While the
// extension is being reloaded Chrome can invoke the callback with no result at
// all (the very failure that used to crash syncFromStorage on downloadPrefix).
// Normalising that into {} and writing it back erased every recorded account on
// the first account ping after a reload. null means "storage unavailable", and
// every writer below bails out without saving.
function readAccountsLedger() {
  return new Promise((resolve) => {
    try {
      chrome.storage.local.get([ACCOUNTS_KEY], (res) => {
        const err = chrome.runtime.lastError;
        if (err || !res || typeof res !== 'object') return resolve(null);
        resolve(normaliseLedger(res[ACCOUNTS_KEY]));
      });
    } catch (e) { resolve(null); }
  });
}

function writeAccountsLedger(ledger) {
  return new Promise((resolve) => {
    try {
      chrome.storage.local.set({ [ACCOUNTS_KEY]: ledger }, () => {
        void chrome.runtime.lastError;
        resolve();
      });
    } catch (e) { resolve(); }
  });
}

// Every ledger mutation is a read-modify-write. Two messages arriving together
// (a 30s account ping and a credit update, or two tabs from different logins)
// could both read the same snapshot, and the later write would erase the earlier
// one's rows. One queue makes each mutation see the previous result.
let ledgerQueue = Promise.resolve();

function withLedger(mutator) {
  const job = ledgerQueue.then(async () => {
    const ledger = await readAccountsLedger();
    if (!ledger) return null;
    const result = await mutator(ledger);
    await writeAccountsLedger(ledger);
    return result === undefined ? ledger : result;
  });
  // A failed job must not poison the chain for the next message.
  ledgerQueue = job.then(() => {}, () => {});
  return job;
}

// One-shot repair for the rows wiped by the reload bug (v4.10.4). Every
// successful capture wrote a log line of the form
//   "Logged a@gmail.com — 246 credits, reset Dec 8, 2026 19:00"
// so the last 24 hours of the activity log still know the email, balance and
// reset date. This rebuilds only emails that are NOT already in the ledger and
// is therefore safe to run on every read; it never overwrites a live row.
// Restored rows are keyed by email, so they are not marked "current" until that
// account is captured again — which is the honest state.
const LOGGED_ACCOUNT_RE = /^Logged\s+(.+?)\s+—\s+(\d+)\s+credits,\s+reset\s+(.+)$/;
const EMAIL_SHAPE_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function readActivityLog() {
  return new Promise((resolve) => {
    try {
      chrome.storage.local.get([LOG_KEY], (res) => {
        void chrome.runtime.lastError;
        resolve(pruneLogs(Array.isArray(res && res[LOG_KEY]) ? res[LOG_KEY] : []));
      });
    } catch (e) { resolve([]); }
  });
}

function readStorageValue(key) {
  return new Promise((resolve) => {
    try {
      chrome.storage.local.get([key], (res) => {
        void chrome.runtime.lastError;
        resolve(res && res[key] !== undefined ? res[key] : null);
      });
    } catch (e) { resolve(null); }
  });
}

function writeStorageValue(key, value) {
  try {
    chrome.storage.local.set({ [key]: value }, () => { void chrome.runtime.lastError; });
  } catch (e) { /* best effort */ }
}

async function restoreAccountsFromLogs() {
  // One-shot. Once the repair has run, a row removed by hand must stay removed
  // even though its old "Logged ..." line is still in the log.
  if (await readStorageValue(ACCOUNTS_RESTORE_KEY)) return 0;

  const entries = await readActivityLog();
  if (!entries.length) return 0;

  const found = new Map();
  for (const entry of entries) {
    if (!entry || entry.src !== 'accounts' || typeof entry.msg !== 'string') continue;
    const m = entry.msg.match(LOGGED_ACCOUNT_RE);
    if (!m) continue;
    const email = m[1].trim();
    if (!EMAIL_SHAPE_RE.test(email)) continue;
    const key = email.toLowerCase();
    const previous = found.get(key);
    if (!previous || (entry.t || 0) > previous.t) {
      found.set(key, {
        email,
        credits: parseInt(m[2], 10),
        resetLabel: m[3].trim(),
        t: entry.t || Date.now()
      });
    }
  }
  if (!found.size) return 0;

  // Read once before queueing a write, so a normal panel refresh with nothing
  // to restore does not rewrite the ledger at all.
  const before = await readAccountsLedger();
  if (!before) return 0;
  const already = new Set(Object.values(before.accounts)
    .map((rec) => String(rec.email || '').toLowerCase())
    .filter(Boolean));
  if ([...found.keys()].every((key) => already.has(key))) {
    // Every email the log knows about is already recorded: the repair has
    // effectively run, so lock it and stop rescanning on every panel refresh.
    writeStorageValue(ACCOUNTS_RESTORE_KEY, Date.now());
    return 0;
  }

  let added = 0;
  const result = await withLedger((ledger) => {
    const present = new Set(Object.values(ledger.accounts)
      .map((rec) => String(rec.email || '').toLowerCase())
      .filter(Boolean));
    for (const [key, item] of found) {
      if (present.has(key)) continue;
      const id = 'restored:' + key;
      if (ledger.accounts[id]) continue;
      const resetAt = Date.parse(item.resetLabel);
      ledger.accounts[id] = Object.assign(newAccountRecord(id), {
        email: item.email,
        credits: Number.isFinite(item.credits) ? item.credits : null,
        creditsTotal: null,
        resetLabel: item.resetLabel,
        resetAt: Number.isFinite(resetAt) ? resetAt : null,
        firstSeen: item.t,
        lastSeen: item.t,
        lastCaptured: null
      });
      present.add(key);
      added += 1;
    }
    return added;
  });

  // Storage was unavailable: leave the repair unlocked so it can try again.
  if (result === null) return 0;
  writeStorageValue(ACCOUNTS_RESTORE_KEY, Date.now());

  if (added > 0) {
    logEvent('info', 'accounts', `Restored ${added} account${added === 1 ? '' : 's'} from the activity log`);
  }
  return added;
}

function broadcastAccountsChanged() {
  try {
    chrome.runtime.sendMessage({ action: 'accountsChanged' }, () => { void chrome.runtime.lastError; });
  } catch (e) { /* no panel open */ }
}

function isCaptureTab(tab) {
  return !!(tab && /^https:\/\/fish\.audio\/app\/team(?:-dashboard)?\/[^#]*#ff-capture/i.test(tab.url || ''));
}

// A complete capture is good for six hours. A failed one is retried in ten
// minutes, but never in a tight loop that would open a tab on every poll.
function captureDue(rec) {
  if (!rec) return true;
  const now = Date.now();
  if (rec.lastCaptured && now - rec.lastCaptured < ACCOUNT_REFRESH_MS) return false;
  if (rec.lastAttempt && now - rec.lastAttempt < ACCOUNT_RETRY_MS) return false;
  return true;
}

// v4.16.4: a page load is an explicit ask, not a poll. The 6h window and the
// once-per-session flag exist so an idle tab does not reopen the dashboard
// forever — they must not swallow a refresh the user just did. Only a short
// floor remains, so a double-F5 cannot stack two capture tabs on top of each
// other while the first is still loading.
const ACCOUNT_FRESH_FLOOR_MS = 5000;

function freshCaptureDue(rec) {
  if (!rec) return true;
  const now = Date.now();
  const last = Math.max(rec.lastCaptured || 0, rec.lastAttempt || 0);
  return now - last >= ACCOUNT_FRESH_FLOOR_MS;
}

// One capture per account per browser session. storage.session is cleared when
// the browser closes, which is the "for that session" boundary: a capture done
// while the user was on /app/ is not repeated when a TTS page appears later.
// A DIFFERENT account still gets its own capture because the key carries the
// team id. A manual visit to the team dashboard sets the same flag.
function accountCapturedThisSession(teamId) {
  const key = ACCOUNT_SESSION_PREFIX + teamId;
  return new Promise((resolve) => {
    try {
      chrome.storage.session.get([key], (res) => {
        void chrome.runtime.lastError;
        resolve(!!(res && res[key]));
      });
    } catch (e) { resolve(false); }
  });
}

function markAccountCapturedThisSession(teamId) {
  const key = ACCOUNT_SESSION_PREFIX + teamId;
  try {
    chrome.storage.session.set({ [key]: Date.now() }, () => { void chrome.runtime.lastError; });
  } catch (e) { /* captureDue remains the backstop */ }
}

// Remembers which attempt has already been explained, so the deferral note is
// written once per window instead of on every 30s ping.
const accountDeferNoted = new Map();

// Opens the hidden team dashboard tab and records the attempt. Shared by the
// automatic path (gated) and the manual Check button (ungated), so both produce
// the same log lines and the same in-flight bookkeeping.
const ACCOUNT_CAPTURE_TIMEOUT_MS = 30000;
const accountCaptureStartedAt = new Map();

// v4.11.0: an in-flight entry whose tab never reported used to block every
// later Check until the tab happened to close. Anything older than the timeout
// is abandoned: its tab is closed and the slot is freed.
async function expireStaleCapture(flightKey) {
  if (!accountCaptureInFlight.has(flightKey)) return false;
  const started = accountCaptureStartedAt.get(flightKey) || 0;
  if (Date.now() - started < ACCOUNT_CAPTURE_TIMEOUT_MS) return false;
  const tabId = accountCaptureInFlight.get(flightKey);
  accountCaptureInFlight.delete(flightKey);
  accountCaptureStartedAt.delete(flightKey);
  try { await chrome.tabs.remove(tabId); } catch (e) { /* already gone */ }
  logEvent('warn', 'accounts', 'Team dashboard check timed out: the page never reported. Is this profile signed in to fish.audio?');
  broadcastAccountsChanged();
  return true;
}

async function openCaptureTab(teamId) {
  const flightKey = teamId || '__manual__';
  await expireStaleCapture(flightKey);
  if (accountCaptureInFlight.has(flightKey)) return false;

  // A worker evicted mid-capture leaves its marked tab behind. Clear those, but
  // never a tab that is still being waited on.
  const liveIds = new Set(accountCaptureInFlight.values());
  const teamTabs = await new Promise((resolve) => {
    try {
      chrome.tabs.query({ url: FISH_TEAM_QUERY }, (t) => {
        void chrome.runtime.lastError;
        resolve(t || []);
      });
    } catch (e) { resolve([]); }
  });
  for (const tab of teamTabs) {
    if (isCaptureTab(tab) && !liveIds.has(tab.id)) {
      try { await chrome.tabs.remove(tab.id); } catch (e) { /* already gone */ }
    }
  }

  // "Beside our focused tab": insert directly after the active tab in the same
  // window, with active:false so focus never moves off the TTS page.
  const activeTab = await new Promise((resolve) => {
    try {
      chrome.tabs.query({ active: true, currentWindow: true }, (t) => {
        void chrome.runtime.lastError;
        resolve((t && t[0]) || null);
      });
    } catch (e) { resolve(null); }
  });
  const options = { url: FISH_TEAM_CAPTURE_URL, active: false };
  if (activeTab && typeof activeTab.index === 'number') {
    options.index = activeTab.index + 1;
    options.windowId = activeTab.windowId;
  }

  let tab = null;
  try { tab = await chrome.tabs.create(options); }
  catch (e) {
    logEvent('warn', 'accounts', 'Could not open the team dashboard capture tab', String(e));
    return false;
  }
  if (!tab || typeof tab.id !== 'number') return false;

  accountCaptureInFlight.set(flightKey, tab.id);
  accountCaptureStartedAt.set(flightKey, Date.now());
  accountDeferNoted.delete(flightKey);
  // Watchdog. team-snapshot.js force-sends after 15s, so 30s with no snapshot
  // means the page never loaded the script (signed out, redirected, crashed).
  setTimeout(() => {
    if (accountCaptureInFlight.get(flightKey) === tab.id) expireStaleCapture(flightKey);
  }, ACCOUNT_CAPTURE_TIMEOUT_MS + 500);
  if (teamId) {
    await withLedger((ledger) => {
      const rec = ledger.accounts[teamId];
      if (rec) rec.lastAttempt = Date.now();
    });
  }
  logEvent('info', 'accounts', `Reading account ${teamId || 'the signed-in account'} in a background tab`);
  return true;
}

async function maybeCaptureAccount(teamId, fresh = false) {
  if (!teamId || accountCaptureInFlight.has(teamId)) return;
  const current = await readAccountsLedger();
  if (!current) return;
  const record = current.accounts[teamId];
  if (fresh) {
    // A refresh or a fresh navigation always gets its own read (v4.16.4).
    if (!freshCaptureDue(record)) return;
  } else if (!captureDue(record)) {
    // An interrupted capture (extension reload, closed tab) leaves lastAttempt
    // set with no email on the record. Doing this silently looked exactly like
    // the panel had stopped refreshing, so say why the wait exists.
    const blockedByAttempt = !!(record && record.lastAttempt && !record.lastCaptured &&
      Date.now() - record.lastAttempt < ACCOUNT_RETRY_MS);
    if (blockedByAttempt && accountDeferNoted.get(teamId) !== record.lastAttempt) {
      accountDeferNoted.set(teamId, record.lastAttempt);
      const waitSec = Math.max(0, Math.ceil((record.lastAttempt + ACCOUNT_RETRY_MS - Date.now()) / 1000));
      logEvent('info', 'accounts', `Capture for ${teamId} retries in ${waitSec}s after an interrupted attempt`);
    }
    return;
  }
  // The once-per-session flag is a poll guard; a page load has already been
  // allowed past it above.
  if (!fresh && await accountCapturedThisSession(teamId)) return;
  await openCaptureTab(teamId);
}

// The Check button in the Accounts modal. It bypasses the 6h refresh window and
// the per-session flag on purpose: the user asked for a read right now. When the
// current account is not known yet (no content script, or a capture that never
// reported) it still opens the tab, because team-snapshot.js reads the team id
// from the page itself.
async function checkCurrentAccount(hintTeamId) {
  let ledger = await readAccountsLedger();
  if (!ledger) {
    logEvent('warn', 'accounts', 'Manual check refused: the account store could not be read');
    return { ok: false, reason: 'storage unavailable' };
  }
  // v4.11.0: the panel reads the team id from the fish.audio tab and sends it
  // along. An empty ledger (new profile, purge, or a content script orphaned by
  // an extension reload) no longer means "check nobody in particular".
  if (hintTeamId && ledger.currentTeamId !== hintTeamId) {
    await observeAccountRecordOnly(hintTeamId);
    ledger = (await readAccountsLedger()) || ledger;
  }
  const teamId = ledger.currentTeamId || hintTeamId || null;
  if (teamId) await expireStaleCapture(teamId);
  await expireStaleCapture('__manual__');
  if ((teamId && accountCaptureInFlight.has(teamId)) || accountCaptureInFlight.has('__manual__')) {
    return { ok: false, reason: 'already checking' };
  }
  const record = teamId ? ledger.accounts[teamId] : null;
  const label = (record && record.email) || teamId || 'the signed-in account';
  logEvent('info', 'accounts', `Manual check requested for ${label}`);
  const opened = await openCaptureTab(teamId);
  if (!opened) {
    logEvent('warn', 'accounts', `Manual check for ${label} could not open the team dashboard tab`);
    return { ok: false, reason: 'could not open the team dashboard tab' };
  }
  return { ok: true, teamId };
}

// Marks teamId as the current account without starting an automatic capture
// (the manual Check opens its own tab right after).
async function observeAccountRecordOnly(teamId) {
  if (!teamId) return;
  const changed = await withLedger((ledger) => {
    const wasDifferent = ledger.currentTeamId !== teamId;
    ledger.currentTeamId = teamId;
    if (!ledger.accounts[teamId]) ledger.accounts[teamId] = newAccountRecord(teamId);
    ledger.accounts[teamId].lastSeen = Date.now();
    return wasDifferent;
  });
  if (changed) broadcastAccountsChanged();
}

async function observeAccount(teamId, fresh = false) {
  if (!teamId) return;
  const changed = await withLedger((ledger) => {
    const wasDifferent = ledger.currentTeamId !== teamId;
    ledger.currentTeamId = teamId;
    if (!ledger.accounts[teamId]) ledger.accounts[teamId] = newAccountRecord(teamId);
    ledger.accounts[teamId].lastSeen = Date.now();
    return wasDifferent;
  });
  // Storage was unavailable mid-reload. Doing nothing is the only safe choice:
  // writing a fresh ledger here is exactly what used to erase the other rows.
  if (changed === null) return;
  if (changed) broadcastAccountsChanged();
  await maybeCaptureAccount(teamId, fresh);
}

// Which in-flight key (team id or '__manual__') owns this tab, if any.
function flightKeyForTab(tabId) {
  if (typeof tabId !== 'number') return null;
  for (const [key, id] of accountCaptureInFlight) {
    if (id === tabId) return key;
  }
  return null;
}

async function mergeTeamSnapshot(message, sender) {
  const senderTabId = sender && sender.tab && typeof sender.tab.id === 'number' ? sender.tab.id : null;
  const flightKey = flightKeyForTab(senderTabId);
  let teamId = message && message.teamId;
  // v4.11.0: a snapshot without a team id used to be dropped silently, which
  // left the hidden tab open and the in-flight entry set forever, so every later
  // Check was refused. Fall back to the team id the check was opened for, then
  // the ledger's current account, then the email itself.
  if (!teamId && flightKey && flightKey !== '__manual__') teamId = flightKey;
  if (!teamId) {
    const ledger = await readAccountsLedger();
    if (ledger && ledger.currentTeamId) teamId = ledger.currentTeamId;
  }
  if (!teamId && message && message.email) teamId = 'email:' + String(message.email).toLowerCase();
  if (!teamId) {
    logEvent('warn', 'accounts', 'Team dashboard page reported no team id and no email, nothing was recorded',
      { excerpt: (message && message.debugText) || '' });
    if (flightKey) accountCaptureInFlight.delete(flightKey);
    if (senderTabId !== null && (isCaptureTab(sender.tab) || flightKey)) {
      try { await chrome.tabs.remove(senderTabId); } catch (e) { /* already closed */ }
    }
    broadcastAccountsChanged();
    return;
  }
  // Read this before the in-flight entry is cleared below.
  const ownCaptureTab = !!(senderTabId !== null && flightKey);
  if (flightKey) accountCaptureInFlight.delete(flightKey);
  let summary = null;
  const written = await withLedger((ledger) => {
    if (!ledger.accounts[teamId]) ledger.accounts[teamId] = newAccountRecord(teamId);
    const rec = ledger.accounts[teamId];

    if (message.email) rec.email = message.email;
    if (Number.isFinite(message.credits)) rec.credits = message.credits;
    if (Number.isFinite(message.creditsTotal)) rec.creditsTotal = message.creditsTotal;
    if (message.resetLabel) {
      rec.resetLabel = message.resetLabel;
      rec.resetAt = Number.isFinite(message.resetAt) ? message.resetAt : null;
    }
    rec.lastSeen = Date.now();
    if (message.complete) rec.lastCaptured = Date.now();
    // This page IS the signed-in account, so it owns the green marker. Setting
    // it only while it was empty left the marker on whichever account happened
    // to be recorded first, which made a real capture look unregistered.
    ledger.currentTeamId = teamId;
    summary = {
      email: rec.email || teamId,
      credits: rec.credits,
      resetLabel: rec.resetLabel,
      complete: !!message.complete
    };
    return true;
  });

  if (written === null) {
    logEvent('warn', 'accounts', 'Team dashboard snapshot dropped: storage unavailable');
  } else if (summary.complete) {
    markAccountCapturedThisSession(teamId);
    logEvent('info', 'accounts', `Logged ${summary.email} — ${summary.credits} credits, reset ${summary.resetLabel}`);
  } else {
    // Partial reads still keep whatever was found, but are retried after the
    // short cooldown rather than being treated as a finished capture.
    logEvent('warn', 'accounts', `Incomplete team dashboard capture for ${summary.email}`,
      { excerpt: message.debugText || '' });
  }
  // v4.16.2: the captured balance is the site's own number, so it also fills the
  // panel's Credits pill. cachedCredits used to be written only when a
  // text-to-speech tab published an API read, which is why the pill stayed empty
  // after a capture until a TTS page was opened. The panel already listens to
  // this key, so one write updates every open panel.
  if (written !== null && Number.isFinite(message.credits)) {
    writeStorageValue('cachedCredits', message.credits);
  }
  accountCaptureInFlight.delete(teamId);
  broadcastAccountsChanged();

  // The marker is the normal signal. The tracked id is the backstop for a SPA
  // redirect that drops the fragment before the snapshot is sent. A dashboard
  // tab the user opened by hand matches neither and stays open.
  if (sender && sender.tab && typeof sender.tab.id === 'number' &&
      (isCaptureTab(sender.tab) || ownCaptureTab)) {
    try { await chrome.tabs.remove(sender.tab.id); } catch (e) { /* already closed */ }
  }
}

// creditsUpdate already arrives on every balance refresh. Reusing it keeps the
// current account's row live without a second API call or a new timer.
async function noteAccountCredits(teamId, credits) {
  if (!Number.isFinite(credits)) return;
  await withLedger((ledger) => {
    const key = teamId || ledger.currentTeamId;
    if (!key || !ledger.accounts[key]) return;
    ledger.accounts[key].credits = credits;
    ledger.accounts[key].lastSeen = Date.now();
  });
}

// An interrupted capture leaves a record with lastAttempt but no lastCaptured
// and no email. After an install/update/reload there is no capture tab left to
// wait for, so clearing the attempt lets the next account ping try again at
// once instead of serving out the retry window.
async function resetIncompleteAccountAttempts() {
  const ledger = await readAccountsLedger();
  if (!ledger) return;
  const stale = Object.values(ledger.accounts).some((rec) => !rec.lastCaptured && rec.lastAttempt);
  if (!stale) return;
  await withLedger((current) => {
    for (const rec of Object.values(current.accounts)) {
      if (!rec.lastCaptured && rec.lastAttempt) rec.lastAttempt = null;
    }
  });
}

// The per-row cross (v4.10.5). Removes one account the user says they no longer
// need. The signed-in account is deliberately protected: the next 30s ping
// would recreate it, so "removed" would be a lie. Any other account comes back
// on its own the next time it is signed into, which is the honest undo.
async function reorderAccounts(accountOrder) {
  if (!Array.isArray(accountOrder) || accountOrder.some((id) => typeof id !== 'string')) {
    return { ok: false, reason: 'invalid order' };
  }
  const result = await withLedger((ledger) => {
    const current = ledger.accountOrder;
    const unique = new Set(accountOrder);
    if (unique.size !== accountOrder.length || accountOrder.length !== current.length ||
        accountOrder.some((id) => !ledger.accounts[id])) {
      return { ok: false, reason: 'account list changed' };
    }
    ledger.accountOrder = accountOrder.slice();
    return { ok: true, accountOrder: ledger.accountOrder.slice() };
  });
  if (result === null) return { ok: false, reason: 'storage unavailable' };
  if (!result.ok) return result;
  broadcastAccountsChanged();
  return result;
}

async function forgetAccount(teamId) {
  if (!teamId) return { ok: false, reason: 'missing team id' };
  let email = null;
  let protectedCurrent = false;
  const removed = await withLedger((ledger) => {
    const rec = ledger.accounts[teamId];
    if (!rec) return false;
    if (ledger.currentTeamId === teamId) { protectedCurrent = true; return false; }
    email = rec.email || teamId;
    delete ledger.accounts[teamId];
    ledger.accountOrder = ledger.accountOrder.filter((id) => id !== teamId);
    return true;
  });
  if (removed === null) return { ok: false, reason: 'storage unavailable' };
  if (!removed) {
    return { ok: false, reason: protectedCurrent ? 'current account' : 'not found' };
  }
  logEvent('info', 'accounts', `Removed ${email} from the accounts list`);
  broadcastAccountsChanged();
  return { ok: true, email };
}

chrome.tabs.onRemoved.addListener((tabId) => {
  for (const [teamId, id] of accountCaptureInFlight) {
    if (id === tabId) {
      accountCaptureInFlight.delete(teamId);
      accountCaptureStartedAt.delete(teamId);
    }
  }
});
