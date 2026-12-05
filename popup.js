let scriptChunks = [];
let fileChunks = [];
let textChunks = [];
let loadedFileName = '';
let isRunning = false;
let isPausedState = false;
let activeTab = 'text'; // 'text' or 'file'
let runningTabId = null;
let splitMode = 'cutlist'; // 'smart' | 'triple' | 'cutlist'

// FishFlow only drives the text-to-speech page. A fish.audio tab on the home
// page, a voice page or /app/ is not a target and must not read as Connected.
const FISH_TTS_QUERY = 'https://fish.audio/app/text-to-speech/*';
const FISH_TTS_PATH = '/app/text-to-speech/';

// Every download goes into this folder under the browser's download directory,
// which is G:\Downloads\fishflow here. chrome.downloads creates it on first use.
// background.js applies the same prefix when it renames a chunk, because that
// listener replaces the filename rather than extending it.
const DOWNLOAD_SUBDIR = 'fishflow/';

// A four-character name for this Chrome profile, so an exported log says which
// profile it came from. Chrome does not expose the profile name or folder to
// extensions, so it is generated once and kept in this profile's own
// chrome.storage.local — the same trick TurboFlow uses for its "Profile QVYA".
// The alphabet drops I, O, 0 and 1 because the code is read back out of a filename.
const PROFILE_ID_KEY = 'faaProfileId';
const PROFILE_ID_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
let profileCodename = '';

function generateProfileCodename() {
  const bytes = new Uint8Array(4);
  try {
    crypto.getRandomValues(bytes);
  } catch (e) {
    for (let i = 0; i < 4; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  let id = '';
  for (let i = 0; i < 4; i++) id += PROFILE_ID_ALPHABET[bytes[i] % PROFILE_ID_ALPHABET.length];
  return id;
}

function loadProfileCodename() {
  return new Promise((resolve) => {
    try {
      chrome.storage.local.get([PROFILE_ID_KEY], (res) => {
        void chrome.runtime.lastError;
        const stored = res && typeof res[PROFILE_ID_KEY] === 'string'
          ? res[PROFILE_ID_KEY].trim().toUpperCase()
          : '';
        if (/^[A-Z0-9]{4,8}$/.test(stored)) {
          profileCodename = stored;
          resolve(stored);
          return;
        }
        const fresh = generateProfileCodename();
        profileCodename = fresh;
        try { chrome.storage.local.set({ [PROFILE_ID_KEY]: fresh }); } catch (e) { /* in-memory only */ }
        resolve(fresh);
      });
    } catch (e) {
      profileCodename = profileCodename || generateProfileCodename();
      resolve(profileCodename);
    }
  });
}

function profileTag() {
  // If the panel was used before the async load finished, generate and keep it.
  if (!profileCodename) {
    profileCodename = generateProfileCodename();
    try { chrome.storage.local.set({ [PROFILE_ID_KEY]: profileCodename }); } catch (e) { /* in-memory only */ }
  }
  return `Profile ${profileCodename}`;
}
function isTtsTabUrl(url) {
  try {
    const u = new URL(url);
    return u.origin === 'https://fish.audio' && u.pathname.startsWith(FISH_TTS_PATH);
  } catch (e) {
    return false;
  }
}

// Credits and completed state tracking variables
let estimatedBatchCredits = 0;
let currentCredits = null;
let isCompletedState = false;

// The one way the balance is ever stored. Every writer can hand over a non-number:
// a removed storage key arrives as undefined, a creditsUpdate with no payload
// arrives as undefined, and JSON storage turns NaN into null. The guards below
// only ever tested for null, so undefined went straight into
// `currentCredits.toLocaleString()` and threw "Cannot read properties of
// undefined" out of the storage listener — the error in the panel's console.
function setCurrentCredits(value) {
  const n = Number(value);
  const usable = value !== null && value !== undefined && value !== '' && Number.isFinite(n);
  currentCredits = usable ? n : null;
}

// True only when there is a real balance to show or compare against.
function hasCredits() {
  return Number.isFinite(currentCredits);
}

// Per-chunk status tracking
let chunkStatuses = []; // 'pending' | 'generating' | 'completed' | 'failed'

// DOM Elements
const scriptFileInput = document.getElementById('scriptFile');
const fileInfoBar = document.getElementById('fileInfoBar');
const fileNameEl = document.getElementById('fileName');
const clearFileBtn = document.getElementById('clearFile');

const tabFileBtn = document.getElementById('tabFileBtn');
const tabTextBtn = document.getElementById('tabTextBtn');
const fileTabContent = document.getElementById('fileTabContent');
const textTabContent = document.getElementById('textTabContent');
const directTextArea = document.getElementById('directTextArea');
const clearTextBtn = document.getElementById('clearTextBtn');
const cleanTextBtn = document.getElementById('cleanTextBtn');
const draftChunkCount = document.getElementById('draftChunkCount');
const scriptCharCount = document.getElementById('scriptCharCount');
const scriptToolbar = document.getElementById('scriptToolbar');

const configHeader = document.getElementById('configHeader');
const configArrow = document.getElementById('configArrow');
const configContent = document.getElementById('configContent');
const renameToggle = document.getElementById('renameToggle');
const fileNamingModeSelect = document.getElementById('fileNamingMode');
const prefixInputRow = document.getElementById('prefixInputRow');
const renamePrefixInput = document.getElementById('renamePrefix');
const namingSeparatorSelect = document.getElementById('namingSeparator');
const splitModeSelect = document.getElementById('splitMode');
const autoTagAllToggle = document.getElementById('autoTagAllToggle');
const stripPrefixToggle = document.getElementById('stripPrefixToggle');
// Narrator picker (v4.9.8). The catalog and the modelId parsing live in
// narrators.js, so the dropdown and the page check can never disagree about
// which voice a modelId belongs to.
const narratorBtn = document.getElementById('narratorBtn');
const narratorNameEl = document.getElementById('narratorName');
const narratorAvatarEl = document.getElementById('narratorAvatar');
const narratorMenuEl = document.getElementById('narratorMenu');
const Narrators = window.FishFlowNarrators || null;
let selectedNarratorId = Narrators ? Narrators.DEFAULT_ID : null;
const PANEL_PING_MS = 10000;   // must match background.js
let directInputTimer = null;   // debounce handle for the text box

const textDropWrap = document.getElementById('textDropWrap');
const textDropOverlayLabel = document.getElementById('textDropOverlayLabel');
const textDropOverlayHint = document.getElementById('textDropOverlayHint');
const textDropStatus = document.getElementById('textDropStatus');

const chunkListContainer = document.getElementById('chunkList');

const progressSection = document.getElementById('progressSection') || { style: {}, classList: { add(){}, remove(){}, toggle(){} }, addEventListener(){} };
const progressStatus = document.getElementById('progressStatus') || { style: {}, classList: { add(){}, remove(){}, toggle(){} }, addEventListener(){} };
const progressPercent = document.getElementById('progressPercent') || { style: {}, classList: { add(){}, remove(){}, toggle(){} }, addEventListener(){} };
const progressBarFill = document.getElementById('progressBarFill') || { style: {}, classList: { add(){}, remove(){}, toggle(){} }, addEventListener(){} };
const statusSpinner = document.getElementById('statusSpinner') || { style: {}, classList: { add(){}, remove(){}, toggle(){} }, addEventListener(){} };
const statusMessage = document.getElementById('statusMessage') || { style: {}, classList: { add(){}, remove(){}, toggle(){} }, addEventListener(){} };

const startBtn = document.getElementById('startBtn');
const addQueueBtn = document.getElementById('addQueueBtn');
const startNumberInput = document.getElementById('startNumberInput');

// Start and Add to Queue share one enabled state: both need a draft and a live
// fish.audio tab, so they should never disagree about whether they can be used.
function setStartEnabled(enabled) {
  if (startBtn) startBtn.disabled = !enabled;
  if (addQueueBtn) addQueueBtn.disabled = !enabled;
}
const runningControls = document.getElementById('runningControls') || { style: {}, classList: { add(){}, remove(){}, toggle(){} }, addEventListener(){} };
const pauseBtn = document.getElementById('pauseBtn') || { style: {}, classList: { add(){}, remove(){}, toggle(){} }, addEventListener(){} };
const resumeBtn = document.getElementById('resumeBtn') || { style: {}, classList: { add(){}, remove(){}, toggle(){} }, addEventListener(){} };
const stopBtn = document.getElementById('stopBtn') || { style: {}, classList: { add(){}, remove(){}, toggle(){} }, addEventListener(){} };

const retryControls = document.getElementById('retryControls') || { style: {}, classList: { add(){}, remove(){}, toggle(){} }, addEventListener(){} };
const retryFailedBtn = document.getElementById('retryFailedBtn');
const clearQueueBtn = document.getElementById('clearQueueBtn');

const errorCard = document.getElementById('errorCard');
const errorMessage = document.getElementById('errorMessage');
const connectionStatusBadge = document.getElementById('connectionStatus');

const mainTabQueueBtn = document.getElementById('mainTabQueueBtn');
const mainTabBatchesBtn = document.getElementById('mainTabBatchesBtn');
const mainTabLibraryBtn = document.getElementById('mainTabLibraryBtn');
const mainTabAudioMgmtBtn = document.getElementById('mainTabAudioMgmtBtn');
const mainTabLogsBtn = document.getElementById('mainTabLogsBtn');
const mainQueueContainer = document.getElementById('mainQueueContainer');
const mainBatchesContainer = document.getElementById('mainBatchesContainer');
const mainLibraryContainer = document.getElementById('mainLibraryContainer');
const mainAudioMgmtContainer = document.getElementById('mainAudioMgmtContainer');
const mainLogsContainer = document.getElementById('mainLogsContainer');
const mainSettingsContainer = document.getElementById('mainSettingsContainer');
const mainTabsBar = document.getElementById('mainTabsBar');
const settingsBtn = document.getElementById('settingsBtn');
const extensionsBtn = document.getElementById('extensionsBtn');
const settingsDoneBtn = document.getElementById('settingsDoneBtn');
const accountsBtn = document.getElementById('accountsBtn');
const accountsOverlay = document.getElementById('accountsOverlay');
const accountsCloseBtn = document.getElementById('accountsCloseBtn');
const accountsCheckBtn = document.getElementById('accountsCheckBtn');
const accountsBody = document.getElementById('accountsBody');
const accountsOrderAnnouncement = document.getElementById('accountsOrderAnnouncement');
const accountsCount = document.getElementById('accountsCount');
const accountsSortBar = document.querySelector('.accounts-sortbar');
const accountsSortDirBtn = document.getElementById('accountsSortDirBtn');
// Sort state (v4.15.1). Declared up here, with the other element handles: the
// panel calls loadAccountsSort() during its own start-up, so a const declared
// further down the file would still be in its temporal dead zone at that point
// and the saved order would never load.
const ACCOUNTS_SORT_KEY = 'ffAccountsSort';
const ACCOUNT_SORT_KEYS = ['manual', 'reset', 'credits', 'name'];
// Recovery date is most useful soonest-first, credits as "what can I spend",
// and names A-Z. The arrow beside the picker flips any of them.
const ACCOUNT_SORT_DEFAULT_DIR = { manual: 'asc', reset: 'asc', credits: 'desc', name: 'asc' };
let accountsSort = { key: 'manual', dir: 'asc' };
let accountsDragTeamId = null;
let accountsRenderDeferred = false;
const accountEmailBadge = document.getElementById('accountEmailBadge');
const accountEmailText = document.getElementById('accountEmailText');
let lastNonSettingsTab = 'queue';

// Reads the values the page hook is actually enforcing, rather than keeping a
// second copy here that could disagree with it.
async function renderEnforcedAudioSettings() {
  const el = document.getElementById('enforcedAudioSettings');
  if (!el) return;
  const none = 'Open a fish.audio text-to-speech tab to see the enforced audio settings.';
  try {
    const tabs = await chrome.tabs.query({ url: FISH_TTS_QUERY });
    const t = tabs && tabs[0];
    if (!t || typeof t.id !== 'number') { el.textContent = none; return; }
    const res = await chrome.tabs.sendMessage(t.id, { action: 'getEnforcedAudioSettings' });
    const s = res && res.settings;
    if (!s) {
      el.textContent = 'Text-to-speech tab found, but the page hook has not started. Reload that tab.';
      return;
    }
    const row = (k, v) =>
      '<div style="display:flex;justify-content:space-between;padding:3px 0;border-bottom:1px solid rgba(255,255,255,0.04);">' +
      '<span>' + escapeHtml(k) + '</span><span style="color:var(--text-main);font-weight:600;">' + escapeHtml(String(v)) + '</span></div>';
    el.innerHTML =
      row('Volume', s.volume) +
      row('Speed', s.speed + 'x') +
      row('Loudness', s.normalizeLoudness ? 'On' : 'Off') +
      row('Text Normalization', s.normalize ? 'On' : 'Off') +
      row('Tag compatible', 'Client-side only — check manually');
  } catch (e) {
    el.textContent = none;
  }
}

// The chunk preview and undo/redo bar are direct children of <body> rather
// than of mainQueueContainer, because the chunk counter has to appear on both
// Control and Queue. popup.html hides them on the other tabs via body[data-tab],
// which leaves this file free to keep toggling their inline display whenever the
// content changes. The Start and Add to Queue buttons sit in the script card's
// submit toolbar, so they are hidden with mainQueueContainer.

const batchListEl = document.getElementById('batchList');
const queueSortBtn = document.getElementById('queueSortBtn');
const batchEmptyEl = document.getElementById('batchEmptyState');
const batchEmptyTitleEl = document.getElementById('batchEmptyTitle');
const batchEmptyHintEl = document.getElementById('batchEmptyHint');
const batchCountEl = document.getElementById('batchCount');
const batchCountLabelEl = document.getElementById('batchCountLabel');
const batchStatsBar = document.getElementById('batchStatsBar');
const batchSearchEl = document.getElementById('batchSearch');
const qsQueuedBatchesEl = document.getElementById('qsQueuedBatches');
const qsRunningBatchesEl = document.getElementById('qsRunningBatches');
const qsDoneBatchesEl = document.getElementById('qsDoneBatches');
const qsFailedBatchesEl = document.getElementById('qsFailedBatches');
const qsStoppedBatchesEl = document.getElementById('qsStoppedBatches');
const qsTotalWrapEl = document.getElementById('qsTotalWrap');
const qsRunningWrapEl = document.getElementById('qsRunningWrap');
const qsQueuedWrapEl = document.getElementById('qsQueuedWrap');
const qsDoneWrapEl = document.getElementById('qsDoneWrap');
const qsFailedWrapEl = document.getElementById('qsFailedWrap');
const qsStoppedWrapEl = document.getElementById('qsStoppedWrap');
const globalRetryFailedBtn = document.getElementById('globalRetryFailedBtn');
const globalStopBtn = document.getElementById('globalStopBtn');
const queueStateBarEl = document.getElementById('queueStateBar');
const queueStateTitleEl = document.getElementById('queueStateTitle');
const queueStateDetailEl = document.getElementById('queueStateDetail');
const queuePauseToggleBtn = document.getElementById('queuePauseToggle');
const queuePauseLabelEl = document.getElementById('queuePauseLabel');
const trashToggleBtn = document.getElementById('trashToggleBtn');
const trashFinishedBatchesBtn = document.getElementById('trashFinishedBatchesBtn');
const trashPanelEl = document.getElementById('trashPanel');
const trashListEl = document.getElementById('trashList');
const trashCountEl = document.getElementById('trashCount');
const trashBadgeEl = document.getElementById('trashBadge');
const emptyTrashBtn = document.getElementById('emptyTrashBtn');
let trashBatches = [];
let trashOpen = false;
const audioLibraryList = document.getElementById('audioLibraryList');
const clearLibraryBtn = document.getElementById('clearLibraryBtn');
const trimSilenceToggle = document.getElementById('trimSilenceToggle');
const notificationsToggle = document.getElementById('notificationsToggle');

let isMainLibraryTab = false;

const undoBtn = document.getElementById('undoBtn');
const redoBtn = document.getElementById('redoBtn');

let historyStack = [];
let redoStack = [];
let isRestoringHistory = false;

function pushHistorySnapshot() {
  if (isRestoringHistory) return;
  const snapshot = {
    text: directTextArea.value || '',
    textChunks: [...textChunks],
    fileChunks: [...fileChunks],
    loadedFileName: loadedFileName,
    activeTab: activeTab
  };
  
  // Don't push duplicate snapshots
  if (historyStack.length > 0) {
    const last = historyStack[historyStack.length - 1];
    if (last.text === snapshot.text && 
        last.textChunks.length === snapshot.textChunks.length && 
        last.fileChunks.length === snapshot.fileChunks.length) {
      return;
    }
  }
  
  historyStack.push(snapshot);
  if (historyStack.length > 50) historyStack.shift();
  redoStack = [];
  updateUndoRedoButtons();
}

function updateUndoRedoButtons() {
  if (undoBtn) undoBtn.disabled = historyStack.length <= 1;
  if (redoBtn) redoBtn.disabled = redoStack.length === 0;
}

function performUndo() {
  if (historyStack.length <= 1) return;
  isRestoringHistory = true;
  
  const current = historyStack.pop();
  redoStack.push(current);
  
  const prev = historyStack[historyStack.length - 1];
  restoreHistorySnapshot(prev);
  
  isRestoringHistory = false;
  updateUndoRedoButtons();
}

function performRedo() {
  if (redoStack.length === 0) return;
  isRestoringHistory = true;
  
  const next = redoStack.pop();
  historyStack.push(next);
  restoreHistorySnapshot(next);
  
  isRestoringHistory = false;
  updateUndoRedoButtons();
}

function restoreHistorySnapshot(snap) {
  if (!snap) return;
  directTextArea.value = snap.text;
  textChunks = snap.textChunks ? [...snap.textChunks] : [];
  fileChunks = snap.fileChunks ? [...snap.fileChunks] : [];
  loadedFileName = snap.loadedFileName || '';
  
  switchTab(snap.activeTab || activeTab);
  chrome.storage.local.set({
    savedDirectText: snap.text,
    savedTextChunks: textChunks,
    savedChunks: fileChunks,
    savedFileName: loadedFileName
  });
  renderChunkList();
}

// Initialize popup on load
document.addEventListener('DOMContentLoaded', async () => {
  // Read (or mint) this profile's four-character name before anything can export
  // a log, so the filename and the header agree with what is in storage.
  await loadProfileCodename();

  // Version badge reads straight from the manifest so it can never drift
  const appVersionEl = document.getElementById('appVersion');
  if (appVersionEl) {
    try {
      const manifest = chrome.runtime.getManifest();
      const version = 'v' + (manifest ? manifest.version : '');
      appVersionEl.textContent = version;
      appVersionEl.title = `FishFlow ${version} — click to copy`;        appVersionEl.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(version);
          showToast('Copied ' + version);
        } catch (e) {
          showToast('Could not copy the version', 'err');
        }
      });
      // First line of the log for this panel session: which build just opened.
      logEvent('info', 'ext', `FishFlow ${version} ready`);
    } catch (e) {
      appVersionEl.textContent = '';
    }
  }

  // Setup Undo and Redo Button Click Listeners
  if (undoBtn) undoBtn.addEventListener('click', performUndo);
  if (redoBtn) redoBtn.addEventListener('click', performRedo);
  // Setup Main Navigation Tabs
  if (mainTabQueueBtn && mainTabLibraryBtn && mainTabAudioMgmtBtn) {
    mainTabQueueBtn.addEventListener('click', () => switchMainTab('queue'));
    mainTabLibraryBtn.addEventListener('click', () => switchMainTab('library'));
    mainTabAudioMgmtBtn.addEventListener('click', () => switchMainTab('audiomgmt'));
  }
  setupLogsTab();
  setupBatchesTab();
  // The gear toggles: it opens Settings, and clicking it again goes back to
  // wherever you were. Done does the same thing, so neither is a dead end.
  if (settingsBtn) {
    settingsBtn.addEventListener('click', () => {
      switchMainTab(mainSettingsContainer && mainSettingsContainer.style.display !== 'none'
        ? lastNonSettingsTab
        : 'settings');
    });
  }
  if (settingsDoneBtn) settingsDoneBtn.addEventListener('click', () => switchMainTab(lastNonSettingsTab));

  // The puzzle opens this extension's own page in chrome://extensions, which is
  // where it has to be reloaded after an update. The id comes from the runtime, so
  // it is right in every profile whether the extension is loaded unpacked or
  // installed; the URL the browser ends up with is
  // chrome://extensions/?id=<id>.
  if (extensionsBtn) {
    extensionsBtn.addEventListener('click', () => {
      const url = `chrome://extensions/?id=${encodeURIComponent(chrome.runtime.id)}`;
      try {
        chrome.tabs.create({ url }, (tab) => {
          if (chrome.runtime.lastError) {
            logEvent('error', 'ext', 'Could not open the extension page: ' + chrome.runtime.lastError.message);
          }
        });
      } catch (e) {
        logEvent('error', 'ext', 'Could not open the extension page: ' + (e && e.message ? e.message : e));
      }
    });
  }

  // Accounts ledger (v4.10.0): the header badge and the popover both read the
  // worker's ledger. The badge always shows the current account; the popover
  // shows every account this Chrome profile has ever signed into.
  setupAccountsPanel();
  loadAccountsSort();

  // Live updates for both the log and the queue.
  chrome.runtime.onMessage.addListener((message) => {
    if (!message) return;
    if (message.action === 'accountsChanged') {
      refreshAccounts();
      return;
    }
    if (message.action === 'queueChanged') {
      refreshQueue();
    } else if (message.action === 'logsAppended' && Array.isArray(message.entries)) {
      logEntries = message.entries.concat(logEntries).slice(0, 1500);
      if (logUndoBuffer) logUndoBuffer.keep = message.entries.concat(logUndoBuffer.keep);
      if (mainLogsContainer && mainLogsContainer.style.display !== 'none') renderLogs();
    } else if (message.action === 'logsCleared') {
      logEntries = [];
      if (mainLogsContainer && mainLogsContainer.style.display !== 'none') renderLogs();
    }
  });
  if (clearLibraryBtn) {
    clearLibraryBtn.addEventListener('click', async () => {
      if (confirm("Are you sure you want to clear all saved audios from the library?")) {
        await clearAudioLibrary();
        renderAudioLibrary();
      }
    });
  }

  // Setup Trim Silence Toggle
  if (trimSilenceToggle) {
    trimSilenceToggle.addEventListener('change', () => {
      chrome.storage.local.set({ trimSilenceActive: trimSilenceToggle.checked });
      logEvent('info', 'toggle', `Auto-Trim Silence set to ${trimSilenceToggle.checked ? 'on' : 'off'}`);
    });
  }

  // Batch notifications are on by default. The worker reads the same key before
  // creating a toast, so turning this off silences it immediately.
  if (notificationsToggle) {
    chrome.storage.local.get(['notificationsEnabled'], (res) => {
      notificationsToggle.checked = res.notificationsEnabled !== false;
    });
    notificationsToggle.addEventListener('change', () => {
      chrome.storage.local.set({ notificationsEnabled: notificationsToggle.checked });
      logEvent('info', 'toggle', `Batch Notifications set to ${notificationsToggle.checked ? 'on' : 'off'}`);
    });
  }

  // The tagged-text file is off by default (v4.18.0): it is a second download
  // per batch and most runs do not need it. The worker reads the same key before
  // it keeps or writes anything.
  const taggedTextToggle = document.getElementById('taggedTextToggle');
  if (taggedTextToggle) {
    chrome.storage.local.get(['saveTaggedText'], (res) => {
      taggedTextToggle.checked = res.saveTaggedText === true;
    });
    taggedTextToggle.addEventListener('change', () => {
      chrome.storage.local.set({ saveTaggedText: taggedTextToggle.checked });
      logEvent('info', 'toggle', `Save Tagged Text set to ${taggedTextToggle.checked ? 'on' : 'off'}`);
    });
  }

  // The conflict guard is on by default. The worker also reads this key at
  // launch; the panel owns the user-gesture retry for a re-enable Chrome refused.
  const disableConflictingToggle = document.getElementById('disableConflictingToggle');
  if (disableConflictingToggle) {
    chrome.storage.local.get(['disableConflictingExtensions'], (res) => {
      disableConflictingToggle.checked = !res || res.disableConflictingExtensions !== false;
    });
    disableConflictingToggle.addEventListener('change', () => {
      chrome.storage.local.set({ disableConflictingExtensions: disableConflictingToggle.checked });
      logEvent('info', 'toggle', `Disable conflicting extensions set to ${disableConflictingToggle.checked ? 'on' : 'off'}`);
      if (!disableConflictingToggle.checked) restoreConflictingFromPanel(true);
    });
  }
  restoreConflictingFromPanel();

  // The worker writes cachedCredits on every balance read. The panel used to
  // copy it only at boot, so after a batch it could show the balance from before
  // the last debit (554 while the Team page already read 359). Keep the pill in
  // step with the number the worker and the Team page actually see.
  chrome.storage.onChanged.addListener((ch, area) => {
    if (area !== 'local' || !ch.cachedCredits) return;
    setCurrentCredits(ch.cachedCredits.newValue);
    updateCreditsDisplay();
    checkCreditsAlerts();
  });

  // The two answers to "this chunk already has a file on disk" (v4.12.4).
  const reviewKeepBtn = document.getElementById('reviewKeepBtn');
  if (reviewKeepBtn) reviewKeepBtn.addEventListener('click', () => answerReview('skip'));
  const reviewRedoBtn = document.getElementById('reviewRedoBtn');
  if (reviewRedoBtn) reviewRedoBtn.addEventListener('click', () => answerReview('generate'));

  // Setup drag & drop script import on the Text Input box
  setupTextDropZone();

  // Keep the per-chunk "Chunk N - <prefix>" labels in step with the naming fields
  const refreshChunkLabels = () => { if (scriptChunks.length > 0) renderChunkList(); };
  if (renamePrefixInput) renamePrefixInput.addEventListener('input', refreshChunkLabels);
  if (renameToggle) renameToggle.addEventListener('change', refreshChunkLabels);
  if (fileNamingModeSelect) fileNamingModeSelect.addEventListener('change', refreshChunkLabels);

  // Setup Credits Status Button Click
  const creditsStatus = document.getElementById('creditsStatus');
  if (creditsStatus) {
    creditsStatus.addEventListener('click', () => {
      chrome.tabs.query({ active: true, currentWindow: true }, ([tab]) => {
        if (tab && tab.url && isTtsTabUrl(tab.url)) {
          chrome.tabs.sendMessage(tab.id, { action: 'requestCreditsUpdate' }, () => {
            if (chrome.runtime.lastError) {}
          });
          alert("To sync your credits balance, click on your profile/team icon (top-right corner) of the fish.audio page to open the credits menu.");
        }
      });
    });
  }

  // 1. Setup Accordion Settings toggle
  configHeader.addEventListener('click', toggleConfigPanel);

  // 2. Setup Auto-Rename inputs
  renameToggle.addEventListener('change', handleRenameToggle);
  if (renamePrefixInput) {
    let prefixLogTimer = null;
    renamePrefixInput.addEventListener('input', () => {
      resetToReadyState();
      chrome.storage.local.set({ renamePrefixValue: renamePrefixInput.value });
      clearTimeout(prefixLogTimer);
      prefixLogTimer = setTimeout(() => {
        logEvent('info', 'toggle', 'Prefix set', { value: renamePrefixInput.value });
      }, 700);
    });
  }

  // Custom prefix is the default File Naming mode. A stored mode from an older
  // build is moved across once, so a stale choice cannot keep the panel on
  // "001, 002, 003" after the default changed; after that the user's own pick
  // wins. Both restore paths go through here, so they cannot disagree.
  function resolveFileNamingMode(res) {
    if (res.faaNamingDefault !== true) {
      chrome.storage.local.set({ faaNamingDefault: true, fileNamingMode: 'custom' });
      return 'custom';
    }
    return (res.fileNamingMode === 'numbering' || res.fileNamingMode === 'prompt')
      ? res.fileNamingMode
      : 'custom';
  }

  function updatePrefixVisibility() {
    if (fileNamingModeSelect && prefixInputRow) {
      prefixInputRow.style.display = (fileNamingModeSelect.value === 'custom') ? 'flex' : 'none';
    }
  }

  if (fileNamingModeSelect) {
    chrome.storage.local.get(['fileNamingMode', 'faaNamingDefault'], (res) => {
      fileNamingModeSelect.value = resolveFileNamingMode(res);
      updatePrefixVisibility();
    });
    fileNamingModeSelect.addEventListener('change', () => {
      updatePrefixVisibility();
      chrome.storage.local.set({ fileNamingMode: fileNamingModeSelect.value });
      logEvent('info', 'toggle', `File Naming set to "${fileNamingModeSelect.value}"`);
    });
  }

  if (namingSeparatorSelect) {
    chrome.storage.local.get(['namingSeparator'], (res) => {
      if (res.namingSeparator) namingSeparatorSelect.value = res.namingSeparator;
    });
    namingSeparatorSelect.addEventListener('change', () => {
      chrome.storage.local.set({ namingSeparator: namingSeparatorSelect.value });
      logEvent('info', 'toggle', `Separator set to "${namingSeparatorSelect.value}"`);
    });
  }

  // 3. Setup Split Mode change
  const downloadFilterModeSelect = document.getElementById('downloadFilterMode');
  if (downloadFilterModeSelect) {
    chrome.storage.local.get(['downloadFilterMode'], (res) => {
      if (res.downloadFilterMode) downloadFilterModeSelect.value = res.downloadFilterMode;
    });
    downloadFilterModeSelect.addEventListener('change', () => {
      chrome.storage.local.set({ downloadFilterMode: downloadFilterModeSelect.value });
      logEvent('info', 'toggle', `Download Filter set to "${downloadFilterModeSelect.value}"`);
    });
  }

  const autoMergeToggle = document.getElementById('autoMergeToggle');
  if (autoMergeToggle) {
    chrome.storage.local.get(['autoMergeActive'], (res) => {
      autoMergeToggle.checked = res.autoMergeActive !== undefined ? res.autoMergeActive : false;
    });
    autoMergeToggle.addEventListener('change', () => {
      chrome.storage.local.set({ autoMergeActive: autoMergeToggle.checked });
      logEvent('info', 'toggle', `Auto-Download Merged Track set to ${autoMergeToggle.checked ? 'on' : 'off'}`);
    });
  }

  splitModeSelect.addEventListener('change', handleSplitModeChange);

  // Auto Tag All (v4.7.0). On unless it has been turned off: a new batch then
  // tags each chunk through fish.audio's own /enhance/text before generating it.
  // Stored globally like the other defaults, and copied into each batch's own
  // settings at submit time.
  if (autoTagAllToggle) {
    chrome.storage.local.get(['autoTagAll'], (res) => {
      autoTagAllToggle.checked = res.autoTagAll !== undefined ? res.autoTagAll : true;
    });
    autoTagAllToggle.addEventListener('change', () => {
      chrome.storage.local.set({ autoTagAll: autoTagAllToggle.checked });
      logEvent('info', 'toggle', `Auto Tag All set to ${autoTagAllToggle.checked ? 'on' : 'off'}`);
      // Tags are billed, so the batch-vs-credits figure changes with this toggle.
      estimatedBatchCredits = FishFlowCredits.lengthsCredits(
        scriptChunks.map((c) => c.length), autoTagAllToggle.checked
      );
      checkCreditsAlerts();
    });
  }

  // Strip Prefix name. On by default: a dropped script file fills the Prefix box
  // with its chapter marker only ("0. Veo Prompts - Chapter 1 - 70 cuts" ->
  // "Chapter 1"). Stored globally like the other defaults; off keeps the whole
  // filename, which is what every build before this one did.
  if (stripPrefixToggle) {
    chrome.storage.local.get(['stripPrefixName'], (res) => {
      stripPrefixToggle.checked = res.stripPrefixName !== false;
    });
    stripPrefixToggle.addEventListener('change', () => {
      chrome.storage.local.set({ stripPrefixName: stripPrefixToggle.checked });
      logEvent('info', 'toggle', `Strip Prefix name set to ${stripPrefixToggle.checked ? 'on' : 'off'}`);
    });
  }

  // Narrator picker. The choice is sticky: it stays the default for the next batch
  // until it is changed, exactly like the split mode.
  if (narratorBtn && narratorMenuEl && Narrators) {
    narratorBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      setNarratorMenuOpen();
    });
    narratorMenuEl.addEventListener('click', (e) => {
      const row = e.target.closest('[data-nid]');
      if (!row) return;
      setSelectedNarrator(row.dataset.nid);
      setNarratorMenuOpen(false);
    });
    // Clicking away is handled by the shared dropdown listener, which knows the
    // narrator panel through narratorDd (see ANIMATED DROPDOWNS below).
    document.addEventListener('keydown', (e) => {
      if (e.key && e.key === 'Escape') setNarratorMenuOpen(false);
    });
    renderNarratorControl();
  }

  // Start Number: the first download of the batch is saved from here. Kept as a
  // global default and copied into each batch's own settings at submit time, so
  // two queued batches can start at different numbers.
  if (startNumberInput) {
    chrome.storage.local.get(['batchStartNumber'], (res) => {
      const n = parseInt(res.batchStartNumber, 10);
      startNumberInput.value = (Number.isFinite(n) && n > 0) ? n : 1;
    });
    const storeStartNumber = () => {
      let n = parseInt(startNumberInput.value, 10);
      if (!Number.isFinite(n) || n < 1) n = 1;
      if (n > 100000) n = 100000;
      startNumberInput.value = n;
      chrome.storage.local.set({ batchStartNumber: n });
    };
    startNumberInput.addEventListener('change', () => {
      storeStartNumber();
      logEvent('info', 'toggle', `Start Number set to ${startNumberInput.value}`);
    });
  }

  // 4. Setup File Upload events
  scriptFileInput.addEventListener('change', handleFileUpload);
  clearFileBtn.addEventListener('click', handleFileClear);

  // 5. Setup Tab Switching events
  tabFileBtn.addEventListener('click', () => switchTab('file'));
  tabTextBtn.addEventListener('click', () => switchTab('text'));

  // 6. Setup Direct Textarea input handler and clear button
  // Debounced (v3.5.0): the old handler ran a full re-split, a storage write, a
  // complete list rebuild, a tabs.query and a history snapshot on EVERY keypress,
  // which is what made typing feel sticky on long scripts.
  directTextArea.addEventListener('input', () => {
    // The counter is cheap and has to keep up with typing, so it does not wait
    // for the debounce that the re-split and storage write sit behind.
    updateScriptCharCount();
    clearTimeout(directInputTimer);
    directInputTimer = setTimeout(() => {
      resetToReadyState();
      handleDirectTextInput();
      logEvent('info', 'input', 'Script text edited', {
        chars: directTextArea.value.length, chunks: textChunks.length
      });
    }, 300);
  });
  clearTextBtn.addEventListener('click', handleTextClear);
  if (cleanTextBtn) {
    cleanTextBtn.addEventListener('click', handleTextClean);
  }
  const purgeAllBtn = document.getElementById('purgeAllBtn');
  if (purgeAllBtn) {
    purgeAllBtn.addEventListener('click', handlePurgeEverything);
  }

  // 7. Setup Controls
  startBtn.addEventListener('click', () => {
    if (isCompletedState) {
      resetToReadyState();
      return;
    }
    if (scriptChunks.length === 0) {
      showError('Nothing to submit. Add some text or drop a file first.');
      return;
    }
    // Start puts this batch in front and launches it as soon as the slot is free.
    submitCurrentBatch('start');
  });

  if (addQueueBtn) {
    addQueueBtn.addEventListener('click', () => {
      if (isCompletedState) {
        resetToReadyState();
        return;
      }
      if (scriptChunks.length === 0) {
        showError('Nothing to submit. Add some text or drop a file first.');
        return;
      }
      // Queue appends in order; the worker launches it automatically when the
      // batch in front of it finishes.
      submitCurrentBatch('queue');
    });
  }

  // 8. Load stored state
  await initAudioDB();

  chrome.storage.local.get([
    'fileNamingMode',
    'faaNamingDefault',
    'savedChunks', 
    'savedFileName', 
    'renameActive', 
    'renamePrefixValue',
    'savedDirectText',
    'savedTextChunks',
    'activeTab',
    'runningTabId',
    'splitMode',
    'faaSplitModeDefault',
    'narratorId',
    // Both default migrations below are one-time, so their flags have to come
    // back from storage. Missing here, they read as undefined on every open and
    // the migration re-ran each time — which silently undid a deliberate pick of
    // the old default.
    'faaNarratorDefaultAlhaitham',
    'faaNarratorDefaultKurzgesagt',
    'faaNarratorDefaultAvoid',
    'cachedCredits',
    'trimSilenceActive'
  ], async (result) => {
    // Restore Trim Silence Setting
    if (trimSilenceToggle) {
      trimSilenceToggle.checked = result.trimSilenceActive !== undefined ? result.trimSilenceActive : true;
    }

    // Cut List Lines is the default split mode. A stored 'smart' cannot be told
    // apart from the old default — it was preselected, nobody had to pick it —
    // so the first boot after this version moves it across once. After that the
    // stored value is whatever was actually chosen and is restored as-is.
    if (result.faaSplitModeDefault !== true) {
      splitMode = 'cutlist';
      chrome.storage.local.set({ faaSplitModeDefault: true, splitMode });
    } else {
      splitMode = (result.splitMode === 'triple' || result.splitMode === 'smart')
        ? result.splitMode
        : 'cutlist';
    }
    splitModeSelect.value = splitMode;

    // The saved narrator wins when this build still knows it; a stale id or a
    // fresh profile falls back to the catalog's first row.
    if (Narrators) {
      const stored = (result.narratorId && Narrators.byId(result.narratorId))
        ? result.narratorId
        : Narrators.DEFAULT_ID;
      // 4.12.7: Alhaitham became the default, because fish.audio bills it at 1x
      // credits and SleepyCatHey? WHAT at 2x for the same text. A saved
      // 'sleepycat' is just the old default nobody had to pick, so it moves
      // across once. A saved Adrian, LUM3 or OTHER was a real choice and stays.
      if (result.faaNarratorDefaultAlhaitham !== true) {
        selectedNarratorId = stored === 'sleepycat' ? Narrators.DEFAULT_ID : stored;
        chrome.storage.local.set({
          faaNarratorDefaultAlhaitham: true,
          narratorId: selectedNarratorId
        });
      } else {
        selectedNarratorId = stored;
      }
      // 4.12.10: Kurzgesagt is the default now, also at 1x credits. Alhaitham
      // was only ever the default — nobody had to pick it — so a saved
      // 'alhaitham' moves across once. Adrian, LUM3, OTHER and any model:<id>
      // from a Proceeded mismatch were real choices and stay.
      if (result.faaNarratorDefaultKurzgesagt !== true) {
        if (selectedNarratorId === 'alhaitham') selectedNarratorId = Narrators.DEFAULT_ID;
        chrome.storage.local.set({
          faaNarratorDefaultKurzgesagt: true,
          narratorId: selectedNarratorId
        });
      }
      // 4.21.0: Avoid is the default storyteller now. Kurzgesagt was only ever
      // the default, so a saved 'kurzgesagt' moves across once. This runs after
      // the two migrations above, so a profile that still had Alhaitham lands on
      // Avoid in one pass instead of stopping at Kurzgesagt. Anything else —
      // Adrian, LUM3, OTHER, a model:<id> from a Proceeded mismatch and a
      // Kurzgesagt picked after this version — is a real choice and stays.
      if (result.faaNarratorDefaultAvoid !== true) {
        if (selectedNarratorId === 'kurzgesagt') selectedNarratorId = Narrators.DEFAULT_ID;
        chrome.storage.local.set({
          faaNarratorDefaultAvoid: true,
          narratorId: selectedNarratorId
        });
      }
      renderNarratorControl();
    }

    // v4.0.0: carry a leftover single-run draft over so nothing is silently lost
    // on upgrade. It comes back as an editable draft on the Control tab and is
    // NOT auto-submitted.
    if (!result.faaMigratedV4 && (result.savedDirectText || (result.savedChunks && result.savedChunks.length))) {
      const carried = [];
      if (result.savedDirectText) {
        carried.push(...parseTextIntoChunks(result.savedDirectText));
      } else if (result.savedChunks && result.savedChunks.length) {
        carried.push(...result.savedChunks);
      }
      if (carried.length) {
        const text = result.savedDirectText || carried.join('\n\n\n');
        if (directTextArea) directTextArea.value = text;
        textChunks = parseTextIntoChunks(text);
        scriptChunks = textChunks;
        chunkStatuses = textChunks.map(() => 'pending');
        logEvent('info', 'input', `Carried ${textChunks.length} chunk(s) over from the old single-run queue`, { chars: text.length });
      }
      chrome.storage.local.set({ faaMigratedV4: true });
    }

    // Restore file content
    if (result.savedChunks && result.savedChunks.length > 0) {
      fileChunks = result.savedChunks;
      loadedFileName = result.savedFileName || 'Loaded script.txt';
      renderFileList();
    }
    
    // Restore direct text content
    if (result.savedDirectText) {
      directTextArea.value = result.savedDirectText;
      if (result.savedTextChunks) {
        textChunks = result.savedTextChunks;
      } else {
        textChunks = parseTextIntoChunks(result.savedDirectText);
      }
    }
    
    // Restore active tab
    activeTab = result.activeTab || 'text';

    // Restore renaming config
    if (result.renameActive !== undefined) {
      renameToggle.checked = result.renameActive;
      if (renamePrefixInput) renamePrefixInput.disabled = !result.renameActive;
      if (fileNamingModeSelect) fileNamingModeSelect.disabled = !result.renameActive;
      if (namingSeparatorSelect) namingSeparatorSelect.disabled = !result.renameActive;
    } else {
      renameToggle.checked = true;
      if (renamePrefixInput) renamePrefixInput.disabled = false;
      chrome.storage.local.set({ renameActive: true });
    }
    
    if (fileNamingModeSelect) {
      fileNamingModeSelect.value = resolveFileNamingMode(result);
      updatePrefixVisibility();
    }
    if (result.namingSeparator && namingSeparatorSelect) {
      namingSeparatorSelect.value = result.namingSeparator;
    }
    if (result.renamePrefixValue && renamePrefixInput) {
      renamePrefixInput.value = result.renamePrefixValue;
    }

    if (result.cachedCredits !== undefined) {
      setCurrentCredits(result.cachedCredits);
      updateCreditsDisplay();
    }

    // Set scriptChunks based on active tab and switch UI
    switchTab(activeTab);

    // 9. Check status and restore UI if already running
    let tab = null;
    if (result.runningTabId) {
      try {
        tab = await chrome.tabs.get(result.runningTabId);
        if (tab && tab.url && isTtsTabUrl(tab.url)) {
          runningTabId = result.runningTabId;
        }
      } catch (e) {
        runningTabId = null;
      }
    }

    // v4.0.0: the queue is the source of truth for what is running, so restore
    // from it rather than from a single-run tab id.
    await refreshQueue();

    const running = batches.find((b) => b.status === 'running');
    if (running) {
      isRunning = true;
      const [activeTabObj] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (activeTabObj && activeTabObj.url && isTtsTabUrl(activeTabObj.url)) {
        connectionStatusBadge.textContent = 'Connected';
        runningTabId = activeTabObj.id;
      } else {
        connectionStatusBadge.textContent = 'Running in background';
      }
      connectionStatusBadge.classList.add('connected');
      hideError();
      logEvent('info', 'run', 'Reconnected to a running batch on panel open', { batch: running.name });
    } else {
      runningTabId = null;
      isRunning = false;
    }

    // Credits are not watched while the panel is closed, so ask for a fresh
    // balance now that it is open instead of showing the last cached one.
    await checkTabStatus(true);

    // Last, now that the restored script is in the box, settle the broom's state.
    // The restore paths above assign directTextArea.value directly rather than
    // going through handleDirectTextInput, so this is the only place that sees it.
    updateCleanBtnState();
  });

  // Listen to message updates from Content Script
  chrome.runtime.onMessage.addListener(handleContentMessages);

  // Monitor tab changes
  chrome.tabs.onActivated.addListener(handleTabActivation);
  chrome.tabs.onUpdated.addListener(handleTabUpdates);

  setupPanelLiveness();
});

// ---------------------------------------------------------------------------
// ACCOUNTS LEDGER (v4.10.0, modal UI v4.10.1)
// The worker owns the records; this block only renders them. A record is keyed
// by active_team_id, so an account stays the same card even if its email ever
// changes. The current account is highlighted and its address sits in the header.
// escapeHtml() already exists further down this file; it is reused, not copied.
// ---------------------------------------------------------------------------

// Custom order is the saved drag order the worker keeps; the other three are
// computed on render and never touch the ledger.
function accountsSortLabel(rec) {
  return rec.email || rec.teamId || '';
}

// null means "unknown" and always sorts to the bottom, whichever direction is
// active: an account without a reset date is not "soonest".
function accountSortValue(rec, key) {
  if (key === 'reset') return Number.isFinite(rec.resetAt) ? rec.resetAt : null;
  if (key === 'credits') return Number.isFinite(rec.credits) ? rec.credits : null;
  return accountsSortLabel(rec).toLowerCase();
}

function sortAccounts(accounts) {
  if (accountsSort.key === 'manual') return accounts;
  const key = accountsSort.key;
  const dir = accountsSort.dir === 'desc' ? -1 : 1;
  return accounts.slice().sort((a, b) => {
    const av = accountSortValue(a, key);
    const bv = accountSortValue(b, key);
    if (av === null && bv === null) return accountsSortLabel(a).localeCompare(accountsSortLabel(b));
    if (av === null) return 1;
    if (bv === null) return -1;
    const cmp = key === 'name'
      ? av.localeCompare(bv, undefined, { sensitivity: 'base' })
      : av - bv;
    if (cmp !== 0) return cmp * dir;
    return accountsSortLabel(a).localeCompare(accountsSortLabel(b)) * dir;
  });
}

function syncAccountsSortControls() {
  if (accountsSortBar) {
    accountsSortBar.querySelectorAll('.accounts-sort-btn').forEach((btn) => {
      const active = btn.dataset.sort === accountsSort.key;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
  }
  if (accountsBody) accountsBody.classList.toggle('is-sorted', accountsSort.key !== 'manual');
  if (!accountsSortDirBtn) return;
  const manual = accountsSort.key === 'manual';
  const ascending = accountsSort.dir !== 'desc';
  accountsSortDirBtn.disabled = manual;
  accountsSortDirBtn.dataset.dir = accountsSort.dir;
  accountsSortDirBtn.textContent = ascending ? '\u2191' : '\u2193';
  accountsSortDirBtn.title = manual
    ? 'Custom order keeps the positions you set by dragging'
    : (ascending ? 'Ascending \u2014 click to reverse' : 'Descending \u2014 click to reverse');
  accountsSortDirBtn.setAttribute('aria-label', manual
    ? 'Sort direction is not used in custom order'
    : (ascending ? 'Sorted ascending, reverse' : 'Sorted descending, reverse'));
}

function persistAccountsSort() {
  try {
    chrome.storage.local.set({ [ACCOUNTS_SORT_KEY]: { key: accountsSort.key, dir: accountsSort.dir } });
  } catch (e) { /* the choice simply does not survive the session */ }
}

function loadAccountsSort() {
  try {
    chrome.storage.local.get([ACCOUNTS_SORT_KEY], (res) => {
      void chrome.runtime.lastError;
      const saved = res && res[ACCOUNTS_SORT_KEY];
      if (saved && ACCOUNT_SORT_KEYS.includes(saved.key)) {
        accountsSort = { key: saved.key, dir: saved.dir === 'desc' ? 'desc' : 'asc' };
      }
      syncAccountsSortControls();
      refreshAccounts();
    });
  } catch (e) {
    syncAccountsSortControls();
  }
}

function accountsPanelOpen() {
  return !!(accountsOverlay && accountsOverlay.classList.contains('is-open'));
}

function closeAccountsPanel() {
  if (!accountsOverlay) return;
  accountsOverlay.classList.remove('is-open');
  accountsOverlay.setAttribute('aria-hidden', 'true');
  if (accountsBtn) {
    accountsBtn.classList.remove('active');
    accountsBtn.setAttribute('aria-expanded', 'false');
    accountsBtn.focus({ preventScroll: true });
  }
}

function openAccountsPanel() {
  if (!accountsOverlay) return;
  refreshAccounts();
  accountsOverlay.classList.add('is-open');
  accountsOverlay.setAttribute('aria-hidden', 'false');
  if (accountsBtn) {
    accountsBtn.classList.add('active');
    accountsBtn.setAttribute('aria-expanded', 'true');
  }
  if (accountsCloseBtn) accountsCloseBtn.focus({ preventScroll: true });
}

function setupAccountsPanel() {
  if (accountsBtn) {
    accountsBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      if (accountsPanelOpen()) closeAccountsPanel();
      else openAccountsPanel();
    });
  }
  if (accountsCloseBtn) accountsCloseBtn.addEventListener('click', closeAccountsPanel);
  if (accountsCheckBtn) accountsCheckBtn.addEventListener('click', runAccountCheck);
  // One button per sort mode. Buttons rather than a <select> because the native
  // select popup does not open inside this blurred, transformed modal.
  if (accountsSortBar) {
    accountsSortBar.addEventListener('click', (event) => {
      const btn = event.target && event.target.closest
        ? event.target.closest('.accounts-sort-btn')
        : null;
      if (!btn) return;
      const next = btn.dataset.sort;
      if (!ACCOUNT_SORT_KEYS.includes(next)) return;
      accountsSort = { key: next, dir: ACCOUNT_SORT_DEFAULT_DIR[next] || 'asc' };
      persistAccountsSort();
      syncAccountsSortControls();
      refreshAccounts();
    });
  }
  if (accountsSortDirBtn) {
    accountsSortDirBtn.addEventListener('click', () => {
      if (accountsSort.key === 'manual') return;
      accountsSort = { key: accountsSort.key, dir: accountsSort.dir === 'asc' ? 'desc' : 'asc' };
      persistAccountsSort();
      syncAccountsSortControls();
      refreshAccounts();
    });
  }
  // Rows are replaced on refresh, so row actions use list-level delegation.
  if (accountsBody) {
    accountsBody.addEventListener('click', (event) => {
      const btn = event.target && event.target.closest
        ? event.target.closest('.account-row-remove')
        : null;
      if (!btn) return;
      event.stopPropagation();
      removeAccount(btn.dataset.teamId, btn.dataset.email);
    });
    accountsBody.addEventListener('keydown', (event) => {
      const handle = event.target && event.target.closest
        ? event.target.closest('.account-row-reorder')
        : null;
      // A computed order is not draggable, so the keyboard reorder is off too.
      if (accountsSort.key !== 'manual') return;
      if (!handle || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return;
      event.preventDefault();
      const row = handle.closest('.account-row');
      const rows = Array.from(accountsBody.querySelectorAll('.account-row'));
      const index = rows.indexOf(row);
      const nextIndex = index + (event.key === 'ArrowUp' ? -1 : 1);
      if (index < 0 || nextIndex < 0 || nextIndex >= rows.length) return;
      const target = rows[nextIndex];
      if (event.key === 'ArrowUp') accountsBody.insertBefore(row, target);
      else accountsBody.insertBefore(target, row);
      updateAccountRowPositions();
      saveAccountOrderFromDom(handle.dataset.teamId, handle.dataset.email);
      handle.focus({ preventScroll: true });
    });
    accountsBody.addEventListener('dragstart', (event) => {
      const handle = event.target && event.target.closest
        ? event.target.closest('.account-row-reorder')
        : null;
      const row = handle && handle.closest('.account-row');
      if (!row || accountsSort.key !== 'manual') { event.preventDefault(); return; }
      accountsDragTeamId = row.dataset.teamId;
      row.classList.add('is-dragging');
      if (event.dataTransfer) {
        event.dataTransfer.effectAllowed = 'move';
        event.dataTransfer.setData('text/plain', accountsDragTeamId);
      }
    });
    accountsBody.addEventListener('dragover', (event) => {
      if (!accountsDragTeamId) return;
      const row = event.target && event.target.closest
        ? event.target.closest('.account-row')
        : null;
      if (!row || row.dataset.teamId === accountsDragTeamId) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
      accountsBody.querySelectorAll('.is-drop-target').forEach((el) => el.classList.remove('is-drop-target'));
      row.classList.add('is-drop-target');
    });
    accountsBody.addEventListener('drop', (event) => {
      if (!accountsDragTeamId) return;
      const target = event.target && event.target.closest
        ? event.target.closest('.account-row')
        : null;
      if (!target || target.dataset.teamId === accountsDragTeamId) return;
      event.preventDefault();
      const dragged = accountsBody.querySelector(`.account-row[data-team-id="${CSS.escape(accountsDragTeamId)}"]`);
      if (!dragged) return;
      const rect = target.getBoundingClientRect();
      accountsBody.insertBefore(dragged, event.clientY < rect.top + rect.height / 2 ? target : target.nextSibling);
      const rows = Array.from(accountsBody.querySelectorAll('.account-row'));
      const newIndex = rows.indexOf(dragged);
      const handle = dragged.querySelector('.account-row-reorder');
      updateAccountRowPositions();
      saveAccountOrderFromDom(accountsDragTeamId, handle && handle.dataset.email, newIndex + 1);
    });
    accountsBody.addEventListener('dragend', () => {
      accountsDragTeamId = null;
      accountsBody.querySelectorAll('.is-dragging, .is-drop-target').forEach((el) => {
        el.classList.remove('is-dragging', 'is-drop-target');
      });
      if (accountsRenderDeferred) {
        accountsRenderDeferred = false;
        refreshAccounts();
      }
    });
  }
  // Only a click on the dimmed backdrop closes the sheet; clicks inside the
  // card, including on its rows, stay put.
  if (accountsOverlay) {
    accountsOverlay.addEventListener('click', (event) => {
      if (event.target === accountsOverlay) closeAccountsPanel();
    });
  }
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && accountsPanelOpen()) closeAccountsPanel();
  });
}

// Values come back as pieces so the dimmed total and the countdown pill can be
// styled without building markup out of ledger data.
function accountCreditsParts(rec) {
  if (!Number.isFinite(rec.credits)) return { value: '-', total: '' };
  return {
    value: rec.credits.toLocaleString(),
    total: Number.isFinite(rec.creditsTotal) ? ' / ' + rec.creditsTotal.toLocaleString() : ''
  };
}

// fish.audio shows a date but no timezone, so the raw label is kept verbatim
// and only a coarse countdown is added beside it.
function accountResetParts(rec) {
  const full = rec.resetLabel || '';
  if (!full) return { label: '-', countdown: '', passed: false, full: '' };
  // The row shows a short date; the verbatim label (fish.audio states no
  // timezone) is kept for the tooltip.
  let label = full;
  if (Number.isFinite(rec.resetAt)) {
    try {
      label = new Date(rec.resetAt).toLocaleString([], {
        month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false
      });
    } catch (e) { label = full; }
  }
  if (!Number.isFinite(rec.resetAt)) return { label, countdown: '', passed: false, full };
  const diff = rec.resetAt - Date.now();
  if (diff <= 0) return { label, countdown: 'passed', passed: true, full };
  const days = Math.floor(diff / 86400000);
  const hours = Math.floor((diff % 86400000) / 3600000);
  const countdown = days > 0
    ? `${days}d ${hours}h`
    : `${hours}h ${Math.floor((diff % 3600000) / 60000)}m`;
  return { label, countdown, passed: false, full };
}

function formatAccountSeen(rec) {
  if (!rec.lastSeen) return 'not seen yet';
  try {
    return 'seen ' + new Date(rec.lastSeen).toLocaleString([], {
      month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit'
    });
  } catch (e) {
    return 'seen recently';
  }
}

async function refreshAccounts() {
  if (accountsDragTeamId) { accountsRenderDeferred = true; return; }
  syncAccountsSortControls();
  const focusedHandle = accountsBody && accountsBody.contains(document.activeElement)
    ? document.activeElement.closest('.account-row-reorder')
    : null;
  const focusedTeamId = focusedHandle && focusedHandle.dataset.teamId;
  const res = await qsend({ action: 'accountsGet' });
  // A transient storage failure (extension reload) or an unreachable worker is
  // NOT an empty ledger. Keep the last good render instead of flashing
  // "0 recorded" and "Account unknown".
  if (res && res.ok === false) return;
  const ledger = res && res.ok && res.ledger
    ? res.ledger
    : { accounts: {}, currentTeamId: null };
  const accountsById = ledger.accounts || {};
  const accountOrder = Array.isArray(ledger.accountOrder) ? ledger.accountOrder : [];
  const orderedIds = accountOrder.filter((id) => accountsById[id]);
  const orderedSet = new Set(orderedIds);
  let accounts = orderedIds.map((id) => accountsById[id]);
  accounts.push(...Object.values(accountsById)
    .filter((rec) => !orderedSet.has(rec.teamId))
    .sort((a, b) => (b.lastSeen || 0) - (a.lastSeen || 0)));
  accounts = sortAccounts(accounts);

  if (accountEmailBadge || accountEmailText) {
    const current = ledger.currentTeamId ? ledger.accounts[ledger.currentTeamId] : null;
    const email = current && current.email ? current.email : 'Account unknown';
    if (accountEmailText) accountEmailText.textContent = email;
    if (accountEmailBadge) {
      accountEmailBadge.title = current && current.email
        ? `Signed in as ${current.email}`
        : 'Signed-in fish.audio account';
      accountEmailBadge.classList.toggle('is-current', !!(current && current.email));
    }
  }

  if (accountsCount) accountsCount.textContent = `${accounts.length} recorded`;
  if (!accountsBody) return;

  if (!accounts.length) {
    accountsBody.innerHTML = '<div class="accounts-empty">No accounts recorded yet.<br>Open a fish.audio tab and the first one will be noted.</div>';
    return;
  }

  let html = '';
  for (let accountIndex = 0; accountIndex < accounts.length; accountIndex++) {
    const rec = accounts[accountIndex];
    const isCurrent = rec.teamId === ledger.currentTeamId;
    const label = rec.email || rec.teamId;
    const credits = accountCreditsParts(rec);
    const reset = accountResetParts(rec);
    const tip = `${label} · ${reset.full || 'reset unknown'} · ${formatAccountSeen(rec)}`;

    html += `<div class="account-row${isCurrent ? ' is-current' : ''}" role="listitem" data-team-id="${escapeHtml(rec.teamId)}" title="${escapeHtml(tip)}">`;
    html += `<button type="button" class="account-row-reorder" draggable="true" data-team-id="${escapeHtml(rec.teamId)}" ` +
            `data-email="${escapeHtml(label)}" aria-label="Reorder ${escapeHtml(label)}" ` +
            `aria-keyshortcuts="ArrowUp ArrowDown" title="Drag to reorder; use Up or Down arrow keys">` +
            '<svg viewBox="0 0 16 16" width="13" height="13" fill="currentColor" aria-hidden="true">' +
            '<circle cx="5" cy="3" r="1"></circle><circle cx="11" cy="3" r="1"></circle>' +
            '<circle cx="5" cy="8" r="1"></circle><circle cx="11" cy="8" r="1"></circle>' +
            '<circle cx="5" cy="13" r="1"></circle><circle cx="11" cy="13" r="1"></circle>' +
            '</svg></button>';
    html += '<span class="account-row-dot"></span>';
    html += `<span class="account-row-email">${escapeHtml(label)}</span>`;
    html += `<span class="account-row-credit">${escapeHtml(credits.value)}<span class="account-row-total">${escapeHtml(credits.total)}</span></span>`;
    html += `<span class="account-row-reset">${escapeHtml(reset.label)}` +
            (reset.countdown
              ? `<span class="account-row-count${reset.passed ? ' passed' : ''}">${escapeHtml(reset.countdown)}</span>`
              : '') +
            '</span>';
    // No cross on the signed-in account: the 30s ping would recreate it, so a
    // removal there would not stick. It gets an empty cell to keep the columns
    // aligned.
    if (!isCurrent) {
      html += `<button type="button" class="account-row-remove" data-team-id="${escapeHtml(rec.teamId)}" ` +
              `data-email="${escapeHtml(label)}" title="Remove ${escapeHtml(label)}" ` +
              `aria-label="Remove ${escapeHtml(label)}">` +
              '<svg viewBox="0 0 24 24" width="10" height="10" stroke="currentColor" stroke-width="2.4" ' +
              'fill="none" stroke-linecap="round" aria-hidden="true">' +
              '<line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line>' +
              '</svg></button>';
    }
    html += '</div>';
  }
  accountsBody.innerHTML = html;
  updateAccountRowPositions();
  if (focusedTeamId) {
    const nextHandle = accountsBody.querySelector(`.account-row-reorder[data-team-id="${CSS.escape(focusedTeamId)}"]`);
    if (nextHandle) nextHandle.focus({ preventScroll: true });
  }
}

function updateAccountRowPositions() {
  if (!accountsBody) return;
  const rows = Array.from(accountsBody.querySelectorAll('.account-row'));
  rows.forEach((row, index) => {
    const handle = row.querySelector('.account-row-reorder');
    if (handle) {
      handle.setAttribute('aria-posinset', String(index + 1));
      handle.setAttribute('aria-setsize', String(rows.length));
      handle.setAttribute('aria-label', `Reorder ${handle.dataset.email}, position ${index + 1} of ${rows.length}`);
    }
  });
}

async function saveAccountOrderFromDom(teamId, email, positionHint) {
  if (!accountsBody) return;
  const accountOrder = Array.from(accountsBody.querySelectorAll('.account-row'))
    .map((row) => row.dataset.teamId);
  const foundPosition = accountOrder.indexOf(teamId) + 1;
  const position = Number.isInteger(positionHint) ? positionHint : foundPosition;
  const label = email || 'Account';
  const result = await qsend({ action: 'accountsReorder', accountOrder });
  if (result && result.ok) {
    if (accountsOrderAnnouncement) accountsOrderAnnouncement.textContent = `${label} moved to position ${position} of ${accountOrder.length}.`;
    return;
  }
  if (accountsOrderAnnouncement) accountsOrderAnnouncement.textContent = 'Account order was not saved. The list has been refreshed.';
  await refreshAccounts();
}

// Removes one row from the ledger. The worker refuses the signed-in account;
// every other account is re-added on its own the next time it is signed into.
async function removeAccount(teamId, email) {
  if (!teamId) return;
  const res = await qsend({ action: 'accountsForget', teamId });
  if (res && res.ok) {
    showToast(`Removed ${email || 'account'}`);
    refreshAccounts();
    return;
  }
  if (res && res.reason === 'current account') {
    showToast('The signed-in account cannot be removed', 'err');
    return;
  }
  showToast('Could not remove that account', 'err');
}

// Manual check (v4.10.10). The worker replies as soon as the hidden tab is
// opened, not when the snapshot lands, so the button shows a busy state and
// re-enables on a timer. The real refresh arrives through accountsChanged.
let accountsCheckTimer = 0;
async function runAccountCheck() {
  if (!accountsCheckBtn || accountsCheckBtn.disabled) return;
  const label = accountsCheckBtn.querySelector('.accounts-check-label');
  accountsCheckBtn.disabled = true;
  accountsCheckBtn.classList.add('is-busy');
  if (label) label.textContent = 'Checking';

  // v4.11.0: hand the worker the team id straight from the fish.audio tab, so a
  // check works even when the ledger has never heard of this account. A worker
  // that never answers no longer leaves the button spinning: 10s and it fails
  // with a reason instead of a bare "Could not start the check".
  let hint = null;
  try { hint = (await readSessionCredentials()).teamId || null; } catch (e) { hint = null; }
  const res = await Promise.race([
    qsend({ action: 'accountsCheck', teamId: hint }),
    new Promise((r) => setTimeout(() => r({ ok: false, reason: 'the background worker did not answer' }), 10000))
  ]);
  const failed = !res || !res.ok;

  if (failed) {
    const reason = (res && res.reason) || 'no reply from the background worker';
    if (reason === 'already checking') {
      showToast('A check is already running');
    } else if (reason === 'storage unavailable') {
      showToast('Could not read the account store', 'err');
    } else {
      showToast('Could not start the check: ' + reason, 'err');
      logEvent('warn', 'accounts', 'Manual check failed: ' + reason, { teamIdFromPage: hint || null });
    }
  }

  clearTimeout(accountsCheckTimer);
  accountsCheckTimer = setTimeout(() => {
    if (!accountsCheckBtn) return;
    accountsCheckBtn.disabled = false;
    accountsCheckBtn.classList.remove('is-busy');
    if (label) label.textContent = 'Check';
    refreshAccounts();
  }, failed ? 0 : 5000);
}

// ---------------------------------------------------------------------------
// Panel liveness (v4.6.0)
// ---------------------------------------------------------------------------
// The extension only works while this panel is open. The worker refuses to launch
// anything when it is closed, and suspends a run that is already going.
//
// A heartbeat is the reliable half. Chrome can drop a message sent while the panel
// is being torn down, so a close event alone is not enough, and an in-memory flag
// would be lost every time MV3 evicts the worker.
//
// visibilitychange is deliberately NOT used. A side panel follows its host tab's
// visibility, so switching to another tab would look exactly like closing the panel
// and would suspend a batch for no reason. pagehide is the honest signal.
let panelPingTimer = null;
let panelCloseSent = false;

function setupPanelLiveness() {
  const ping = () => {
    if (panelCloseSent) return;
    qsend({ action: 'panelPing' });
  };

  ping();
  if (panelPingTimer) clearInterval(panelPingTimer);
  panelPingTimer = setInterval(ping, PANEL_PING_MS);

  window.addEventListener('pagehide', () => {
    panelCloseSent = true;
    if (panelPingTimer) { clearInterval(panelPingTimer); panelPingTimer = null; }
    qsend({ action: 'panelClosing' });
  });
}

// Accordion Panel Toggle
function toggleConfigPanel() {
  const isOpen = configContent.classList.contains('open');
  if (isOpen) {
    configContent.classList.remove('open');
    configArrow.style.transform = 'rotate(0deg)';
  } else {
    configContent.classList.add('open');
    configArrow.style.transform = 'rotate(90deg)';
  }
}

// Rename Toggle Input Change
function handleRenameToggle() {
  resetToReadyState();
  const isActive = renameToggle.checked;
  if (renamePrefixInput) renamePrefixInput.disabled = !isActive;
  if (fileNamingModeSelect) fileNamingModeSelect.disabled = !isActive;
  if (namingSeparatorSelect) namingSeparatorSelect.disabled = !isActive;
  chrome.storage.local.set({ renameActive: isActive });
}

// Split Mode Change handler
function handleSplitModeChange() {
  resetToReadyState();
  splitMode = splitModeSelect.value;
  chrome.storage.local.set({ splitMode: splitMode });

  // Re-parse current inputs
  if (activeTab === 'file') {
    chrome.storage.local.get(['savedRawFileText'], (res) => {
      if (res.savedRawFileText) {
        processParsedText(res.savedRawFileText);
      }
    });
  } else {
    handleDirectTextInput();
  }
}

// The submit toolbar is one DOM node shared by both input tabs. Moving it,
// rather than duplicating the buttons, keeps one set of IDs and one set of
// listeners. On the File tab the text-only clean/clear controls are hidden
// because there is no text box under them.
function mountScriptToolbar(tab) {
  if (!scriptToolbar) return;
  const host = document.getElementById(tab === 'file' ? 'fileTabFooter' : 'textTabFooter');
  if (!host) return;
  scriptToolbar.classList.toggle('file-mode', tab === 'file');
  if (scriptToolbar.parentElement !== host) host.appendChild(scriptToolbar);
}

// Switch between tabs
function switchTab(tab) {
  if (isRunning) return;

  activeTab = tab;
  chrome.storage.local.set({ activeTab: activeTab });

  if (tab === 'file') {
    tabFileBtn.classList.add('active');
    tabTextBtn.classList.remove('active');
    fileTabContent.style.display = 'block';
    textTabContent.style.display = 'none';
    
    scriptChunks = fileChunks;
    
    if (renameToggle.checked && !renamePrefixInput.value) {
      if (loadedFileName) {
        const defaultPrefix = prefixFromDroppedFile(loadedFileName);
        renamePrefixInput.value = defaultPrefix;
        chrome.storage.local.set({ renamePrefixValue: defaultPrefix });
      }
    }
  } else {
    tabFileBtn.classList.remove('active');
    tabTextBtn.classList.add('active');
    fileTabContent.style.display = 'none';
    textTabContent.style.display = 'block';
    
    scriptChunks = textChunks;
  }

  // Sync chunk statuses with new chunks, preserving existing status where possible
  chunkStatuses = scriptChunks.map((_, i) => chunkStatuses[i] || 'pending');
  
  renderChunkList();
  checkTabStatus();
  mountScriptToolbar(tab);
}

// Helper to parse text based on splitMode
function parseTextIntoChunks(text) {
  if (!text) return [];
  if (splitMode === 'smart') {
    return splitTextIntoSmartChunks(text);
  } else if (splitMode === 'cutlist') {
    return splitIntoCutListLines(text);
  } else {
    // Legacy 3 blank lines split
    const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    return normalized.split(/\n\s*\n\s*\n+/).map(chunk => chunk.trim()).filter(chunk => chunk.length > 0);
  }
}

// Longest single chunk we hand to fish.audio. The site hard-rejects anything over
// 500 characters, so the splitters work to 420 and leave headroom.
const CHUNK_SPLIT_LIMIT = 420;

// Break a single over-long line on word boundaries. Falls back to a hard cut at
// the limit for text with no spaces to offer (CJK), matching the Smart Chapter
// splitter's behaviour.
function hardSplitLongLine(line, limit) {
  const pieces = [];
  let remaining = line;
  while (remaining.length > limit) {
    let splitIdx = remaining.lastIndexOf(' ', limit);
    if (splitIdx === -1) splitIdx = limit;
    pieces.push(remaining.substring(0, splitIdx).trim());
    remaining = remaining.substring(splitIdx).trim();
  }
  if (remaining) pieces.push(remaining);
  return pieces.filter(p => p.length > 0);
}

// A leading "Cut 12:" label, in any of the shapes a cut list turns up in:
// bullets, blockquotes and heading hashes are tolerated, and the number may be
// written as "Cut #12". Only "cut" is matched on purpose: "Line 4:" and "Beat 2:"
// turn up inside ordinary narration, and eating those would corrupt real scripts.
const CUT_LABEL_RE = /^[\s>*#-]*cut\s*#?\s*\d+\s*[:.)\-–—]?\s*/i;

// Remove ONE pair of quotes wrapping the whole string. Interior quotes are left
// alone, so dialogue survives: 'and says two words. "I\'m done."' keeps its inner
// pair. A line that opens with a quote but has an odd number of interior quotes is
// left completely untouched, because that is a sentence containing a quote rather
// than a wrapped fragment.
function stripWrappingQuotes(str) {
  if (str.length < 2) return str;
  const opens = str[0] === '"' || str[0] === '\u201C';
  const closes = str[str.length - 1] === '"' || str[str.length - 1] === '\u201D';
  if (!opens || !closes) return str;
  const inner = str.slice(1, -1);
  const innerQuotes = (inner.match(/"/g) || []).length;
  if (innerQuotes % 2 !== 0) return str;
  return inner;
}

// Line-scoped markdown leftovers. Needed because Cut List Lines parses a raw
// cut list on its own, without stripMarkdown ever running: a chunk that reaches
// fish.audio still carrying "**" gets read out loud as "asterisk asterisk", which
// is the exact problem stripMarkdown exists to prevent. Only unambiguous paired
// markers are touched. Bare "*" and "_" are left alone, exactly as stripMarkdown
// leaves them, because "5 * 3" and user_id are far more common than stray italics.
function stripInlineEmphasis(str) {
  return String(str)
    .replace(/^[ \t]{0,3}#{1,6}[ \t]+/, '')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/\*\*\*([^*\n]+)\*\*\*/g, '$1')
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/__([^_\n]+)__/g, '$1')
    .replace(/~~([^~\n]+)~~/g, '$1')
    .replace(/==([^=\n]+)==/g, '$1');
}

// Clean one line of a cut list: drop the "Cut N:" label and the quotes that wrap
// the narration. Quotes are handled on both sides of the label because either can
// come first: 'Cut 5: "text"' and '"Cut 5: text"' are both out there. Emphasis has
// to go first, since '**Cut 5: "text"**' only becomes recognisable as a cut label
// once the asterisks are out of the way. Running it twice changes nothing, so
// cleaning an already-clean list is safe.
function stripCutListMarkers(line) {
  let out = stripInlineEmphasis(String(line || '').trim());
  if (!out) return '';
  out = stripWrappingQuotes(out).replace(CUT_LABEL_RE, '').trim();
  out = stripWrappingQuotes(out).trim();
  return out;
}

// Cut List Lines mode: one chunk per non-empty line, full stop. No sentence
// packing and no 420-char merging, because a cut is a fixed unit of narration and
// each one is meant to become its own audio file. Labels and wrapping quotes are
// stripped here as well, so a raw cut list that was dropped but never cleaned
// still chunks correctly.
function splitIntoCutListLines(text) {
  if (!text) return [];
  const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const chunks = [];

  for (const rawLine of normalized.split('\n')) {
    const line = stripCutListMarkers(rawLine);
    if (!line) continue;
    if (line.length > CHUNK_SPLIT_LIMIT) {
      for (const piece of hardSplitLongLine(line, CHUNK_SPLIT_LIMIT)) chunks.push(piece);
    } else {
      chunks.push(line);
    }
  }

  return chunks;
}

// Is this text a cut list? Requires at least two labelled lines, and a majority of
// the non-empty lines to be labelled, so a script that merely mentions "Cut 3:" once
// in passing is not mistaken for a cut list.
function looksLikeCutList(text) {
  if (!text) return false;
  const lines = String(text).split('\n').map(l => l.trim()).filter(l => l.length > 0);
  if (lines.length === 0) return false;
  let labelled = 0;
  for (const line of lines) {
    if (CUT_LABEL_RE.test(line)) labelled++;
  }
  return labelled >= 2 && labelled * 2 >= lines.length;
}

// The broom: markdown syntax first, then cut labels and wrapping quotes. Blank
// lines are left exactly as stripMarkdown left them, because 2+ blank lines are
// still chapter boundaries for the Smart Chapter splitter, and the Cut List Lines
// splitter ignores them either way.
function cleanScriptText(text) {
  const normalized = String(text || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  return stripMarkdown(normalized)
    .split('\n')
    .map(l => stripCutListMarkers(l))
    .join('\n')
    .replace(/[ \t]+\n/g, '\n')
    .trim();
}

// Hybrid Smart Chapter Split: Respects 3-line gaps (2+ blank lines) as hard chapter boundaries,
// while applying smart sentence-packing (max ~420 chars) within each chapter section.
function splitTextIntoSmartChunks(text) {
  if (!text) return [];
  const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  
  // 1. Split on hard chapter/section boundaries (3-line gaps / 2+ blank lines)
  const chapters = normalized.split(/\n\s*\n\s*\n+/).map(c => c.trim()).filter(c => c.length > 0);
  
  const allChunks = [];
  
  for (const chapter of chapters) {
    const segments = [];
    const paragraphs = chapter.split('\n');
    
    for (let para of paragraphs) {
      para = para.trim();
      if (!para) continue;
      
      // Split paragraph into sentences (supports Latin, CJK, and common punctuation)
      const sentences = para.match(/[^.!?。！？]+[.!?。！？]+(?:\s+|$)|[^.!?。！？]+(?:\s+|$)/g) || [para];
      for (const sentence of sentences) {
        const trimmed = sentence.trim();
        if (trimmed) {
          segments.push(trimmed);
        }
      }
    }
    
    // Group sentences within this chapter up to 420 chars
    let currentChunk = "";
    
    for (const seg of segments) {
      if (seg.length > CHUNK_SPLIT_LIMIT) {
        if (currentChunk) {
          allChunks.push(currentChunk);
          currentChunk = "";
        }
        // One over-long sentence becomes its own run of full-length chunks.
        const pieces = hardSplitLongLine(seg, CHUNK_SPLIT_LIMIT);
        allChunks.push(...pieces.slice(0, -1));
        currentChunk = pieces.length ? pieces[pieces.length - 1] : "";
      } else {
        const testChunk = currentChunk ? currentChunk + " " + seg : seg;
        if (testChunk.length <= CHUNK_SPLIT_LIMIT) {
          currentChunk = testChunk;
        } else {
          allChunks.push(currentChunk);
          currentChunk = seg;
        }
      }
    }
    
    if (currentChunk) {
      allChunks.push(currentChunk);
    }
  }

  return allChunks;
}

// The broom is only meaningful with something to clean. The running-state guard
// lives in handleTextClean, matching how the dustbin beside it already behaves.
//
// The icon dims once the text is already clean or the box is empty. The test is
// the same comparison handleTextClean uses before it decides between
// "Cleaned - N chunks" and "Nothing left to clean", so the icon and the status
// line can never disagree about whether there is work to do.
function updateCleanBtnState() {
  if (!cleanTextBtn) return;
  const text = String(directTextArea.value || '');
  const hasText = !!text.trim();

  cleanTextBtn.disabled = !hasText;

  const hasWork = hasText && cleanScriptText(text) !== text.replace(/\s+$/, '');
  cleanTextBtn.classList.toggle('nothing-to-clean', hasText && !hasWork);

  cleanTextBtn.title = hasWork
    ? 'Clean text in place — strip markdown, Cut N: labels and wrapping quotes'
    : (hasText ? 'Nothing left to clean — no markdown, labels or quotes found' : 'Nothing to clean yet');
}

// Characters in the script box, counted as typed. Every path that changes the
// text (typing, drop, clean, clear, undo/restore) ends up here or in
// renderChunkList, so the number can never lag behind what is in the box.
function updateScriptCharCount() {
  if (!scriptCharCount) return;
  const chars = String(directTextArea.value || '').length;
  scriptCharCount.textContent = `${chars} Chars`;
}

// Handle quick text box input in real-time
function handleDirectTextInput() {
  const text = directTextArea.value;
  const hadChunks = textChunks.length > 0;
  textChunks = parseTextIntoChunks(text);

  updateScriptCharCount();
  updateCleanBtnState();

  chrome.storage.local.set({
    savedDirectText: text,
    savedTextChunks: textChunks
  });

  if (activeTab === 'text') {
    scriptChunks = textChunks;
    chunkStatuses = scriptChunks.map(() => 'pending');
    renderChunkList();

    // chrome.tabs.query is comparatively expensive, so only pay for it when the
    // queue crosses the empty/non-empty boundary. Otherwise reuse the last known
    // connection state to flip the button.
    if (hadChunks !== (textChunks.length > 0)) {
      checkTabStatus();
    } else {
      setStartEnabled(!isRunning && textChunks.length > 0 && lastKnownConnected);
    }
  }
  pushHistorySnapshot();
}

/* ==========================================================================
   DRAG & DROP SCRIPT IMPORT (v3.3.0)
   Drops a .md / .txt / .docx file straight onto the Text Input box.
   Purely local: FileReader -> textarea. Nothing is uploaded anywhere.
   ========================================================================== */

const DROP_ACCEPTED_EXT = /\.(md|markdown|mdown|mkdn|txt|text|docx)$/i;

let dropDragDepth = 0;
let dropStatusTimer = null;

function showDropStatus(msg, kind) {
  if (!textDropStatus) return;
  clearTimeout(dropStatusTimer);
  textDropStatus.textContent = msg;
  textDropStatus.className = 'drop-status visible' + (kind ? ' ' + kind : '');
  if (kind) {
    dropStatusTimer = setTimeout(() => {
      textDropStatus.className = 'drop-status';
    }, 8000);
  }
}

// Strip Markdown syntax so TTS reads clean narration instead of "asterisk asterisk".
// Blank lines are deliberately PRESERVED: the Smart Chapter Split needs 2+ blank
// lines to detect chapter boundaries, so runs are capped at 2, never collapsed to 1.
function stripMarkdown(text) {
  if (!text) return '';

  let out = String(text).replace(/\r\n/g, '\n').replace(/\r/g, '\n');

  // YAML front matter
  out = out.replace(/^---\n[\s\S]*?\n---\n?/, '');

  // Fenced code blocks: remove the fence markers, keep the readable body
  out = out.replace(/^[ \t]*(`{3,}|~{3,})[^\n]*\n([\s\S]*?)\n[ \t]*\1[ \t]*$/gm,
    (m, fence, body) => body);

  // Images: drop entirely, alt text is noise for narration
  out = out.replace(/!\[[^\]]*\]\([^)]*\)/g, '');

  // Links -> keep the label only
  out = out.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1');
  out = out.replace(/\[([^\]]*)\]\[[^\]]*\]/g, '$1');

  // Footnote definitions
  out = out.replace(/^[ \t]*\[\^[^\]]+\]:[^\n]*$/gm, '');

  // Inline code
  out = out.replace(/`([^`\n]+)`/g, '$1');

  // Escaped punctuation (runs before emphasis rules so \* stays literal)
  out = out.replace(/\\([\\`*_{}[\]()#+\-.!>~|])/g, '$1');

  // Bold / italic / strikethrough / highlight.
  // Single * and _ use left/right-flanking guards so maths like "5 * 3" and
  // snake_case names like user_id are never mistaken for emphasis.
  out = out.replace(/\*\*\*([^*\n]+)\*\*\*/g, '$1');
  out = out.replace(/\*\*([^*\n]+)\*\*/g, '$1');
  out = out.replace(/(?<![*\w])\*(?![\s*])([^*\n]+?)(?<![*\s])\*(?!\*)/g, '$1');
  out = out.replace(/__([^_\n]+)__/g, '$1');
  out = out.replace(/(?<![\w_])_(?![\s_])([^_\n]+?)(?<![\s_])_(?![\w_])/g, '$1');
  out = out.replace(/~~([^~\n]+)~~/g, '$1');
  out = out.replace(/==([^=\n]+)==/g, '$1');

  // Horizontal rules -> empty line (keeps the blank-line gap count)
  out = out.replace(/^[ \t]*([-*_])[ \t]*(?:\1[ \t]*){2,}$/gm, '');

  // Blockquote markers
  out = out.replace(/^[ \t]*>[ \t]?/gm, '');

  // ATX headings
  out = out.replace(/^[ \t]{0,3}#{1,6}[ \t]+/gm, '');
  out = out.replace(/^[ \t]{0,3}#{1,6}[ \t]*$/gm, '');
  // Setext heading underlines
  out = out.replace(/^[ \t]{0,3}=+[ \t]*$/gm, '');

  // Table separator rows, then flatten remaining table rows
  out = out.replace(/^[ \t]*\|?[ \t]*:?-{2,}:?[ \t]*(?:\|[ \t]*:?-{2,}:?[ \t]*)*\|?[ \t]*$/gm, '');
  out = out.replace(/^[ \t]*\|.*\|[ \t]*$/gm,
    row => row.replace(/\|/g, ' ').replace(/\s{2,}/g, ' ').trim());

  // Task list checkboxes (with or without a leading list marker), then list markers
  out = out.replace(/^[ \t]*(?:[-*+][ \t]+)?\[[ xX]\][ \t]*/gm, '');
  out = out.replace(/^[ \t]*[-*+][ \t]+/gm, '');
  out = out.replace(/^[ \t]*\d{1,3}[.)][ \t]+/gm, '');

  // HTML tags
  out = out.replace(/<br\s*\/?>/gi, '\n');
  out = out.replace(/<\/?[a-z][^>\n]*>/gi, '');

  // Trailing whitespace per line; cap blank-line runs at 2 (never fewer)
  out = out.split('\n').map(l => l.replace(/[ \t]+$/, '')).join('\n');
  out = out.replace(/\n{4,}/g, '\n\n\n');

  return out.trim();
}

// Markdown stripping is always on for dropped script files (v3.5.0).
function cleanDroppedText(text) {
  const normalized = String(text || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  return stripMarkdown(normalized);
}

function isAcceptedDropFile(file) {
  if (!file) return false;
  if (file.name === 'File Transfer' || file.type === 'application/x-moz-file') return false;
  return DROP_ACCEPTED_EXT.test(file.name || '');
}

function readDroppedFile(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Could not read that file.'));
    reader.onload = (evt) => {
      if (/\.docx$/i.test(file.name)) {
        mammoth.extractRawText({ arrayBuffer: evt.target.result })
          .then(res => resolve(res.value || ''))
          .catch(err => reject(new Error('Could not read the Word document: ' + err.message)));
      } else {
        resolve(String(evt.target.result || ''));
      }
    };
    if (/\.docx$/i.test(file.name)) {
      reader.readAsArrayBuffer(file);
    } else {
      reader.readAsText(file, 'UTF-8');
    }
  });
}

/* ==========================================================================
   MULTI-FILE DROP -> ONE BATCH PER FILE (v4.13.0)
   Dropping several script files used to glue them into the textarea with blank
   lines between them, which made ONE batch: one prefix, one download run, and
   the parts only separated by chunk numbers. A multi-part story is not one
   batch. Each part is its own prefix and its own run, and the parts have to go
   out in order.

   So a multi-file drop now stages one batch per file, shows that list before
   anything reaches the queue, and lets the order be changed first. Every batch
   takes the current Batch Settings as its defaults; only the prefix differs,
   because it comes from each filename.
   ========================================================================== */

// The prefix a batch made from this file will carry. Same rule the single-file
// drop already used: only when renaming is on and set to a custom prefix, so a
// numbering run keeps its plain 001, 002 names instead of inventing one.
function prefixForDroppedFile(fileName) {
  if (!renameToggle || !renameToggle.checked) return '';
  if (!fileNamingModeSelect || fileNamingModeSelect.value !== 'custom') return '';
  return prefixFromDroppedFile(fileName);
}

// Windows can hand Chrome a multi-file drop in the reverse of the order the
// files were listed in. Numbered parts must reach the review sheet as 1, 2 …
// 10, so compare names the way a person reads them: digit runs by value, the
// rest by letter. A plain string comparison breaks the tie when numeric order
// alone calls two names equal ("01" vs "1"), so the result never depends on
// which file the OS happened to list first.
function compareDroppedFileNames(a, b) {
  const an = String((a && a.name) || '');
  const bn = String((b && b.name) || '');
  const natural = an.localeCompare(bn, undefined, { numeric: true, sensitivity: 'base' });
  return natural || (an < bn ? -1 : an > bn ? 1 : 0);
}

// Split each file into chunks once, with the split mode that is in Batch Settings
// right now. The same array is what the review counts and what gets queued, so
// the number on screen can never disagree with the number of files downloaded.
function stageDroppedFiles(files) {
  const staged = [];
  // Sort a copy so the caller's array keeps the order the OS gave it. The review
  // sheet shows this order and still lets the user move any file up or down.
  for (const f of files.slice().sort(compareDroppedFileNames)) {
    const chunks = parseTextIntoChunks(f.text);
    if (!chunks.length) continue;
    staged.push({
      name: f.name,
      prefix: prefixForDroppedFile(f.name),
      chunks,
      chars: chunks.reduce((a, c) => a + c.length, 0),
      // Only 3-Blank-Lines mode can produce one; the other two cap at 420.
      over: chunks.filter((c) => c.length > 500).length
    });
  }
  return staged;
}

const DR_ICON_UP = '<svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 15 12 9 18 15"></polyline></svg>';
const DR_ICON_DOWN = '<svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"></polyline></svg>';
const DR_ICON_DROP = '<svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18"></path><path d="m6 6 12 12"></path></svg>';

// The review sheet. Resolves with the staged list in the chosen order, or null
// when it was cancelled. Nothing is queued until this resolves, so a drop can
// always be looked at — and backed out of — before it costs anything.
function openDropReview(staged) {
  return new Promise((resolve) => {
    const list = staged.slice();
    const overlay = document.createElement('div');
    overlay.className = 'drop-review-overlay';
    const box = document.createElement('div');
    box.className = 'drop-review';
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-modal', 'true');
    box.setAttribute('aria-label', 'Review dropped script files');
    overlay.appendChild(box);
    document.body.appendChild(overlay);

    let closed = false;
    const close = (value) => {
      if (closed) return;
      closed = true;
      document.removeEventListener('keydown', onKey, true);
      overlay.remove();
      resolve(value);
    };
    // Capture phase, so the panel's own shortcuts never see the key first.
    const onKey = (ev) => {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopPropagation();
        close(null);
      }
    };
    document.addEventListener('keydown', onKey, true);

    const draw = () => {
      const totalChunks = list.reduce((a, e) => a + e.chunks.length, 0);
      const totalChars = list.reduce((a, e) => a + e.chars, 0);
      const over = list.reduce((a, e) => a + e.over, 0);
      const many = list.length === 1 ? '' : 's';

      box.innerHTML = `
        <div class="dr-head">
          <div class="dr-title">${list.length} file${many} &rarr; ${list.length} batch${many}</div>
          <div class="dr-sub">One batch per file, run in this order, one after another. Each takes the Batch Settings below and its own prefix.</div>
        </div>
        <div class="dr-list">
          ${list.map((e, i) => `
            <div class="dr-row" data-i="${i}">
              <span class="dr-num">${i + 1}</span>
              <div class="dr-info">
                <div class="dr-name" title="${escapeHtml(e.name)}">${escapeHtml(e.name)}</div>
                <div class="dr-meta">
                  ${e.prefix
                    ? `<span class="dr-prefix" title="Prefix for this batch's downloads">${escapeHtml(e.prefix)}</span>`
                    : '<span class="dr-prefix none">numbered only</span>'}
                  <span>${e.chunks.length} chunk${e.chunks.length === 1 ? '' : 's'}</span>
                  <span>${e.chars.toLocaleString()} chars</span>
                  ${e.over ? `<span class="dr-warn" title="fish.audio rejects anything over 500 characters">${e.over} over 500</span>` : ''}
                </div>
              </div>
              <div class="dr-move">
                <button type="button" data-move="up" data-i="${i}" title="Run this one earlier" aria-label="Move up"${i === 0 ? ' disabled' : ''}>${DR_ICON_UP}</button>
                <button type="button" data-move="down" data-i="${i}" title="Run this one later" aria-label="Move down"${i === list.length - 1 ? ' disabled' : ''}>${DR_ICON_DOWN}</button>
                <button type="button" class="dr-remove" data-move="remove" data-i="${i}" title="Leave this file out of the queue" aria-label="Leave this file out">${DR_ICON_DROP}</button>
              </div>
            </div>`).join('')}
        </div>
        <div class="dr-foot">
          <div class="dr-total">${list.length} batch${many} · ${totalChunks} chunk${totalChunks === 1 ? '' : 's'} · ${totalChars.toLocaleString()} chars${over ? ` · ${over} over 500 characters` : ''}</div>
          <div class="dr-btns">
            <button type="button" class="dr-cancel" id="drCancel">Cancel</button>
            <button type="button" class="dr-add" id="drAdd"${list.length ? '' : ' disabled'}>${list.length ? `Add ${list.length} batch${many} to queue` : 'Nothing to add'}</button>
          </div>
        </div>`;
    };

    draw();

    box.addEventListener('click', (ev) => {
      const moveBtn = ev.target.closest('button[data-move]');
      if (moveBtn) {
        const i = Number(moveBtn.dataset.i);
        const act = moveBtn.dataset.move;
        if (act === 'remove') {
          list.splice(i, 1);
        } else if (act === 'up' && i > 0) {
          [list[i - 1], list[i]] = [list[i], list[i - 1]];
        } else if (act === 'down' && i < list.length - 1) {
          [list[i + 1], list[i]] = [list[i], list[i + 1]];
        }
        draw();
        return;
      }
      if (ev.target.closest('#drCancel')) { close(null); return; }
      if (ev.target.closest('#drAdd')) close(list.slice());
    });
  });
}

// Queue the reviewed batches: one add per file, in the order shown. Each add goes
// through the same path as the "Add to queue" button, so the parts land as
// separate pending batches and the queue runs them one at a time, in order.
// A failure part-way keeps what was already queued and says so, rather than
// pretending the whole drop went in.
async function queueDroppedBatches(staged) {
  const base = currentBatchSettings();

  // The tab the drop came from, exactly as the single-batch submit pins it. Null
  // when the panel is not sitting on a fish.audio tab; the worker then falls back
  // to any tab that answers.
  let tabId = null;
  try {
    const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (activeTab && typeof activeTab.id === 'number' && activeTab.url && isTtsTabUrl(activeTab.url)) {
      tabId = activeTab.id;
    }
  } catch (e) { tabId = null; }

  const added = [];
  for (const entry of staged) {
    const settings = Object.assign({}, base, { prefix: entry.prefix });
    const res = await qsend({
      action: 'queueAddBatch',
      enqueueOnly: false,
      batch: {
        prefix: entry.prefix,
        chunks: entry.chunks,
        settings,
        tabId,
        creditAcknowledged: false
      }
    });
    if (!res || !res.ok || !res.batch) {
      logEvent('error', 'input', `Queueing "${entry.name}" failed after ${added.length} of ${staged.length}`, {
        reason: (res && res.reason) || 'no response'
      });
      break;
    }
    added.push(res.batch);
    logEvent('info', 'input', `Queued "${entry.name}" as ${res.batch.name}`, {
      prefix: entry.prefix || '(none)',
      chunks: entry.chunks.length,
      characters: entry.chars
    });
  }
  return added;
}

// Drop -> review -> queue, in that order. Returns how many batches were added.
async function submitDroppedFiles(staged) {
  const voiceOk = await ensureBatchVoiceAllowed();
  if (!voiceOk) {
    // The voice dialog has already explained the mismatch. Say plainly that the
    // reviewed list did not go in, so the closed sheet is not mistaken for a
    // successful drop.
    showDropStatus('Nothing was queued: the fish.audio page is on a different voice. Fix that, then drop the files again.', 'err');
    return 0;
  }

  const added = await queueDroppedBatches(staged);
  if (!added.length) {
    showError('Could not add the batches to the queue. Try reloading the extension.');
    return 0;
  }

  lastHighlightedBatchId = added[0].id;
  await refreshQueue();
  switchMainTab('batches');
  requestAnimationFrame(() => {
    const card = batchListEl && batchListEl.querySelector(`.batch-card[data-bid="${added[0].id}"]`);
    if (card) {
      card.scrollIntoView({ block: 'center', behavior: 'smooth' });
      card.classList.add('flash');
      setTimeout(() => card.classList.remove('flash'), 1700);
    }
  });

  if (added.length < staged.length) {
    showToast(`Added ${added.length} of ${staged.length} batches`, 'err');
  } else {
    showToast(`${added.length} batch${added.length === 1 ? '' : 'es'} queued in order`);
  }
  return added.length;
}

function setupTextDropZone() {
  if (!textDropWrap || !directTextArea || !textTabContent) return;

  // The whole Text Input tab is the drop target, not just the textarea. In a
  // narrow side panel the textarea alone is a small target, and a drag that
  // slips off it would fall through to the browser, which navigates the side
  // panel to the dropped file and blanks the UI.
  const zone = textTabContent;

  const setDragState = (state) => {
    textDropWrap.classList.remove('drag-over', 'drag-invalid');
    zone.classList.remove('drag-over', 'drag-invalid');
    if (state) {
      textDropWrap.classList.add(state);
      zone.classList.add(state);
    }
    if (textDropOverlayLabel) {
      textDropOverlayLabel.textContent = state === 'drag-invalid'
        ? 'Wrong file type'
        : 'Drop to load script';
    }
    if (textDropOverlayHint) {
      textDropOverlayHint.textContent = state === 'drag-invalid'
        ? 'Use a .md, .txt or .docx file'
        : '2+ files become separate batches · Shift merges';
    }
  };

  const carriesFiles = (e) => {
    const dt = e.dataTransfer;
    if (!dt) return false;
    if (dt.types) {
      for (const t of dt.types) if (t === 'Files') return true;
    }
    return false;
  };

  // Filenames are not readable mid-drag, only MIME types. Use those to colour the
  // highlight honestly: blue if anything text-like is coming, red if clearly not.
  const dragLooksAccepted = (e) => {
    const items = e.dataTransfer && e.dataTransfer.items ? Array.from(e.dataTransfer.items) : [];
    if (items.length === 0) return true;
    return items.some(item => {
      const type = (item.type || '').toLowerCase();
      if (!type) return true;
      if (type.startsWith('text/')) return true;
      return type === 'application/octet-stream';
    });
  };

  zone.addEventListener('dragenter', (e) => {
    if (!carriesFiles(e)) return;
    e.preventDefault();
    e.stopPropagation();
    dropDragDepth++;
    setDragState(dragLooksAccepted(e) ? 'drag-over' : 'drag-invalid');
    logEvent('info', 'input', 'File drag entered the Text Input tab', {
      mimeTypes: e.dataTransfer.items ? Array.from(e.dataTransfer.items).map(i => i.type) : []
    });
  });

  zone.addEventListener('dragover', (e) => {
    if (!carriesFiles(e)) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = 'copy';
    if (dropDragDepth > 0) setDragState(dragLooksAccepted(e) ? 'drag-over' : 'drag-invalid');
  });

  // Always decrement, even if the event no longer looks like a file drag,
  // otherwise dropDragDepth can stick above zero and the highlight never clears.
  zone.addEventListener('dragleave', (e) => {
    e.stopPropagation();
    dropDragDepth = Math.max(0, dropDragDepth - 1);
    if (dropDragDepth === 0) setDragState(null);
  });

  zone.addEventListener('dragend', () => {
    dropDragDepth = 0;
    setDragState(null);
  });

  zone.addEventListener('drop', async (e) => {
    e.preventDefault();
    e.stopPropagation();
    dropDragDepth = 0;
    setDragState(null);

    if (isRunning) {
      logEvent('warn', 'input', 'Drop refused: automation is running');
      showDropStatus('Stop the automation before loading a new script.', 'err');
      return;
    }

    const files = e.dataTransfer && e.dataTransfer.files
      ? Array.from(e.dataTransfer.files)
      : [];

    if (files.length === 0) {
      // Chrome sometimes hands over a zero-length list for certain drags.
      const items = e.dataTransfer && e.dataTransfer.items ? Array.from(e.dataTransfer.items) : [];
      logEvent('error', 'input', 'Drop gave us no files', { itemKinds: items.map(i => i.kind) });
      showDropStatus('That drop contained no readable file. Try again.', 'err');
      return;
    }

    logEvent('info', 'input', `Drop received: ${files.map(f => f.name).join(', ')}`, {
      names: files.map(f => f.name),
      types: files.map(f => f.type),
      bytes: files.map(f => f.size),
      shiftKey: !!e.shiftKey
    });

    const accepted = files.filter(isAcceptedDropFile);
    const skipped = files.length - accepted.length;

    if (accepted.length === 0) {
      logEvent('warn', 'input', `Drop rejected, unsupported type: ${files.map(f => f.name).join(', ')}`);
      showDropStatus('Unsupported file type. Drop a .md or .txt script file.', 'err');
      return;
    }

    const loaded = [];
    for (const file of accepted) {
      try {
        const cleaned = cleanDroppedText(await readDroppedFile(file));
        if (cleaned) loaded.push({ name: file.name, text: cleaned });
      } catch (err) {
        showDropStatus(`${file.name}: ${err.message}`, 'err');
      }
    }

    if (!loaded.length) {
      showDropStatus('That file has no readable text in it.', 'err');
      return;
    }

    // v4.13.0: two or more files are two or more batches, not one merged script.
    // The review sheet comes first so the order and the prefixes can be checked
    // before anything reaches the queue. Shift is the escape hatch that keeps the
    // old merge: everything goes into the box as one script to edit by hand.
    if (loaded.length > 1 && !e.shiftKey) {
      const staged = stageDroppedFiles(loaded);
      if (!staged.length) {
        showDropStatus('Those files have no readable text in them.', 'err');
        return;
      }
      logEvent('info', 'input', `Drop staged ${staged.length} batches for review: ${staged.map(s => s.name).join(', ')}`, {
        prefixes: staged.map(s => s.prefix), chunks: staged.map(s => s.chunks.length), skipped
      });
      const chosen = await openDropReview(staged);
      if (!chosen) {
        logEvent('info', 'input', 'Multi-file drop cancelled at the review sheet; nothing was queued');
        showDropStatus('Drop cancelled — nothing was added to the queue.');
        return;
      }
      const count = await submitDroppedFiles(chosen);
      if (count === chosen.length) {
        showDropStatus(`${count} batch${count === 1 ? '' : 'es'} queued in order${skipped > 0 ? ` · ${skipped} unsupported file${skipped === 1 ? '' : 's'} skipped` : ''}.`, 'ok');
      } else if (count > 0) {
        showDropStatus(`Only ${count} of ${chosen.length} batches reached the queue — the rest were not added.`, 'err');
      }
      return;
    }

    const incoming = loaded.map(f => f.text).join('\n\n');

    logEvent('info', 'input', `Dropped ${accepted.length} file(s): ${accepted.map(f => f.name).join(', ')}`, {
      skipped, shiftAppend: !!e.shiftKey
    });

    resetToReadyState();

    const appendMode = e.shiftKey;
    const existing = directTextArea.value || '';
    directTextArea.value = (appendMode && existing.trim())
      ? existing.replace(/\s+$/, '') + '\n\n' + incoming
      : incoming;

    handleDirectTextInput();

    // v4.0.0: prefill the prefix from the dropped filename, matching what the
    // File Upload tab already did. Without this, dropping "Chapter 7.md" left the
    // prefix blank and every download would have lost its chapter name.
    // Strip Prefix name (on by default) reduces a long episode title to just its
    // chapter marker first.
    if (renameToggle && renameToggle.checked &&
        fileNamingModeSelect && fileNamingModeSelect.value === 'custom' &&
        accepted.length === 1) {
      const fromName = prefixFromDroppedFile(accepted[0].name);
      if (fromName) {
        renamePrefixInput.value = fromName;
        chrome.storage.local.set({ renamePrefixValue: fromName });
        renderChunkList();
        logEvent('info', 'input', `Prefix prefilled from filename: "${fromName}"`);
      }
    }

    const count = textChunks.length;
    const isCutList = looksLikeCutList(incoming);
    let msg = `${appendMode ? 'Appended' : 'Loaded'} ${accepted.map(f => f.name).join(', ')} — ${count} chunk${count === 1 ? '' : 's'}.`;
    msg += ' Markdown syntax stripped.';
    if (isCutList) {
      msg += ' Looks like a cut list — press the broom to strip the "Cut N:" labels and quotes.';
    }
    if (skipped > 0) msg += ` ${skipped} unsupported file${skipped === 1 ? '' : 's'} skipped.`;
    // A cut list is not ready to generate yet: every line still carries its label
    // and its wrapping quotes. Red rather than green, so it reads as "there is a
    // step left" instead of "done", and is not mistaken for a finished load.
    showDropStatus(msg, isCutList ? 'todo' : 'ok');
  });

  // Panel-wide guard. Without this, a file dropped anywhere outside the Text
  // Input tab (header, tab bar, settings card, empty space) makes Chrome
  // navigate the side panel to that file, which blanks the whole UI and looks
  // exactly like "the drop did nothing".
  const guard = (e) => { if (carriesFiles(e)) e.preventDefault(); };
  document.addEventListener('dragover', guard);
  document.addEventListener('dragenter', guard);
  document.addEventListener('drop', (e) => {
    if (!carriesFiles(e)) return;
    e.preventDefault();
    if (!zone.contains(e.target)) {
      logEvent('warn', 'input', 'Drop landed outside the Text Input tab and was ignored safely');
      showDropStatus('Drop your file on the "Enter Script Content" box.', 'err');
    }
  });
}

// Broom button: clean the text in place. Strips markdown, "Cut N:" labels and
// wrapping quotes, leaving one narration line per cut. The text box is rewritten
// rather than cleaned silently at generation time, so what you see is exactly what
// gets narrated, and a single undo puts the raw cut list back.
//
// When the text turns out to be a cut list, the split mode is switched to Cut List
// Lines as well. Otherwise cleaning a 34-cut file would leave it on Smart Chapter
// Split, which packs sentences together and turns those 34 cuts into a handful of
// long chunks. Detection has to happen on the raw text, before the labels are gone.
function handleTextClean() {
  if (isRunning) {
    logEvent('warn', 'input', 'Clean Text ignored: automation is running');
    return;
  }

  const before = directTextArea.value || '';
  if (!before.trim()) {
    showDropStatus('Nothing to clean yet — drop a script or paste some text first.', 'err');
    return;
  }

  const wasCutList = looksLikeCutList(before);
  const after = cleanScriptText(before);

  if (after === before.replace(/\s+$/, '')) {
    // Not a failure, just a no-op: the text is already clean. Green, because there
    // is nothing to act on and nothing went wrong.
    showDropStatus('Nothing left to clean — no markdown, labels or quotes found.', 'ok');
    return;
  }

  resetToReadyState();
  directTextArea.value = after;

  // The mode has to be settled BEFORE re-parsing, otherwise the chunk list is
  // built with the old splitter and the count in the status line lies.
  let modeSwitched = false;
  if (wasCutList && splitMode !== 'cutlist') {
    splitMode = 'cutlist';
    splitModeSelect.value = 'cutlist';
    chrome.storage.local.set({ splitMode: splitMode });
    modeSwitched = true;
    logEvent('info', 'input', 'Cut list detected: split mode set to Cut List Lines');
  }

  handleDirectTextInput();

  let msg;
  if (wasCutList) {
    msg = `Cleaned — ${textChunks.length} chunks. Cut labels and quotes removed, one line per cut.`;
    if (modeSwitched) msg += ' Split mode set to Cut List Lines.';
  } else {
    msg = `Cleaned — ${textChunks.length} chunks. Markdown syntax removed.`;
  }
  logEvent('info', 'input', `Cleaned script text: ${before.length} -> ${after.length} chars, ${textChunks.length} chunks`, {
    cutList: wasCutList, splitMode
  });
  showDropStatus(msg, 'ok');
}

// Clear Text Input, file upload, storage, and preview list (Reset Workspace)
function handleTextClear() {
  if (isRunning) {
    logEvent('warn', 'input', 'Clear Text ignored: automation is running');
    return;
  }
  logEvent('info', 'input', 'Cleared script text and queue');

  pushHistorySnapshot();
  resetToReadyState();
  directTextArea.value = '';
  textChunks = [];
  updateScriptCharCount();
  updateCleanBtnState();
  
  fileChunks = [];
  loadedFileName = '';
  scriptFileInput.value = '';
  fileInfoBar.style.display = 'none';

  chrome.storage.local.remove([
    'savedDirectText', 
    'savedTextChunks',
    'savedChunks',
    'savedFileName',
    'savedRawFileText',
    'downloadCounter',
    'downloadPrefix'
  ]);

  scriptChunks = [];
  chunkStatuses = [];
  chunkListContainer.style.display = 'none';
  chunkListContainer.innerHTML = '';
  retryControls.style.display = 'none';
  const listSummary = document.getElementById('listSummary');
  if (listSummary) listSummary.style.display = 'none';
  
  const warningCard = document.getElementById('creditWarningCard');
  if (warningCard) warningCard.style.display = 'none';
  
  pushHistorySnapshot();
  
  setStartEnabled(false);
  hideError();
  checkTabStatus();
}

// Complete Purge (IndexedDB Blobs, Audio Library, Queue, Inputs, Storage)
async function handlePurgeEverything() {
  if (isRunning) {
    alert("Please stop the active automation before purging.");
    return;
  }

  if (!confirm("Are you sure you want to purge EVERYTHING?\n\nThis will permanently delete:\n• All stored IndexedDB audio blobs (reclaiming disk space)\n• Saved Audio Library\n• Current Automation Queue\n• Text input & uploaded script file\n\nYour Accounts ledger is kept (names, credits, reset dates).")) {
    return;
  }

  logEvent('warn', 'ext', 'Purge Everything confirmed by user');
  try {
    // 1. Close and delete IndexedDB to wipe all stored audio blobs from disk
    if (audioDb) {
      audioDb.close();
      audioDb = null;
    }
    await new Promise((resolve) => {
      const req = indexedDB.deleteDatabase('FishAudioAutomatorDB');
      req.onsuccess = () => resolve();
      req.onerror = () => resolve();
      req.onblocked = () => resolve();
    });

    // Re-initialize fresh empty IndexedDB
    await initAudioDB();

    // 2. Clear chrome local storage, but KEEP the Accounts ledger. The dustbin
    //    is about generated audio, the queue and draft state — not the record of
    //    which login holds which credits and when it resets. Removing an explicit
    //    key list (rather than clear-then-restore) means a failed read can never
    //    turn into a full wipe.
    //    These two names must match ACCOUNTS_KEY and ACCOUNTS_RESTORE_KEY in
    //    background.js; the panel and the worker are separate scripts.
    const keepKeys = new Set(['ffAccountLedger', 'ffAccountsRestoredAt']);
    await new Promise((resolve) => {
      chrome.storage.local.get(null, (all) => {
        if (chrome.runtime.lastError || !all || typeof all !== 'object') {
          resolve();
          return;
        }
        const doomed = Object.keys(all).filter((key) => !keepKeys.has(key));
        if (!doomed.length) {
          resolve();
          return;
        }
        chrome.storage.local.remove(doomed, () => {
          void chrome.runtime.lastError;
          resolve();
        });
      });
    });

    // 3. Reset in-memory state
    scriptChunks = [];
    fileChunks = [];
    textChunks = [];
    loadedFileName = '';
    isRunning = false;
    isPausedState = false;
    isCompletedState = false;
    chunkStatuses = [];
    historyStack = [];
    redoStack = [];

    // 4. Reset DOM Inputs & Displays
    if (directTextArea) directTextArea.value = '';
    if (scriptFileInput) scriptFileInput.value = '';
    if (fileInfoBar) fileInfoBar.style.display = 'none';
    if (fileNameEl) fileNameEl.textContent = '';
    
    // Clear chunk list UI & stats
    if (chunkListContainer) {
      chunkListContainer.style.display = 'none';
      chunkListContainer.innerHTML = '';
    }
    if (retryControls) retryControls.style.display = 'none';
    
    const listSummary = document.getElementById('listSummary');
    if (listSummary) listSummary.style.display = 'none';
    
    const warningCard = document.getElementById('creditWarningCard');
    if (warningCard) warningCard.style.display = 'none';

    // 5. Re-render Audio Library (now empty)
    if (typeof renderAudioLibrary === 'function') {
      renderAudioLibrary();
    }

    // 6. Update buttons & status
    setStartEnabled(false);
    hideError();
    checkTabStatus();
    updateUndoRedoButtons();

    alert("Successfully purged everything! All IndexedDB audio blobs, Audio Library, Queue, and Inputs have been cleared.");
  } catch (err) {
    console.error('[Popup] Purge error:', err);
    alert("Error during purge: " + err.message);
  }
}

// Check if the active tab is a fish.audio text-to-speech page. Only that page
// is a valid target; /app/ and the site root are not.
//
// v4.16.2: the Credits pill is NOT tied to the active tab any more. It used to
// be shown only while a TTS page (or a running batch) was in front, which made
// the balance vanish on the dashboard and the home page — exactly where the
// accounts capture has just read it. It stays on screen and shows
// "Credits: ----" until a balance exists.
let lastKnownConnected = false;
async function checkTabStatus(shouldRequestCredits = false) {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

    if (tab && tab.url && isTtsTabUrl(tab.url)) {
      // Log the transition only, not every poll while already connected.
      if (!lastKnownConnected) logEvent('info', 'ext', 'Connected to fish.audio text-to-speech');
      lastKnownConnected = true;
      connectionStatusBadge.textContent = 'Connected';
      connectionStatusBadge.classList.add('connected');
      hideError();
      setStartEnabled(scriptChunks.length > 0 && !isRunning);

      updateCreditsDisplay();

      // Trigger automatic request to scan credits from page only if requested
      if (shouldRequestCredits) {
        chrome.tabs.sendMessage(tab.id, { action: 'requestCreditsUpdate' }, () => {
          if (chrome.runtime.lastError) {}
        });
      }

      return tab;
    } else {
      // An active tab outside the TTS page is never "Connected". A batch can
      // still be running in the background on its own TTS tab, so say that
      // instead of pretending the current tab is a target.
      lastKnownConnected = false;
      setStartEnabled(false);
      if (isRunning) {
        connectionStatusBadge.textContent = 'Running in background';
        connectionStatusBadge.classList.remove('connected');
        hideError();
        updateCreditsDisplay();
        return null;
      }

      connectionStatusBadge.textContent = 'Not connected';
      connectionStatusBadge.classList.remove('connected');
      showError('Open https://fish.audio/app/text-to-speech/ to begin');
      updateCreditsDisplay();
      return null;
    }
  } catch (err) {
    showError('Error connecting to active tab');
    return null;
  }
}

// Handler for tab selection changes
async function handleTabActivation(activeInfo) {
  // Always re-evaluate the active tab's URL. The old running-tab shortcut could
  // label any tab as Connected just because the batch was on it before, even
  // after it had navigated away from the text-to-speech page.
  void activeInfo;
  await checkTabStatus(false);
}

// Handler for tab navigation updates
async function handleTabUpdates(tabId, changeInfo, tab) {
  if (changeInfo.status === 'complete') {
    if (!isRunning) {
      await checkTabStatus(true);
    } else if (tabId === runningTabId) {
      if (tab.url && !isTtsTabUrl(tab.url)) {
        resetUI();
      }
    }
  }
}

// File Upload Handler
function handleFileUpload(e) {
  resetToReadyState();
  const file = e.target.files[0];
  if (!file) return;

  logEvent('info', 'input', `File selected: ${file.name}`, { bytes: file.size });
  loadedFileName = file.name;
  const parts = file.name.split('.');
  const extension = parts.length > 1 ? parts.pop().toLowerCase() : '';

  const reader = new FileReader();

  if (extension === 'docx') {
    reader.onload = function(evt) {
      const arrayBuffer = evt.target.result;
      
      // Parse DOCX to raw text using Mammoth
      mammoth.extractRawText({ arrayBuffer: arrayBuffer })
        .then(function(result) {
          const text = result.value;
          chrome.storage.local.set({ savedRawFileText: text });
          processParsedText(text);
        })
        .catch(function(err) {
          showError('Failed to parse Word document: ' + err.message);
        });
    };
    reader.readAsArrayBuffer(file);
  } else {
    // Treat as standard text file (.txt, .md)
    reader.onload = function(evt) {
      const text = evt.target.result;
      chrome.storage.local.set({ savedRawFileText: text });
      processParsedText(text);
    };
    reader.readAsText(file, 'UTF-8');
  }
}

// Helper to process the extracted text and update state/UI
function processParsedText(text) {
  fileChunks = parseTextIntoChunks(text);
  
  if (fileChunks.length === 0) {
    showError('No valid chunks found in file');
    return;
  }

  const defaultPrefix = prefixFromDroppedFile(loadedFileName);
  if (!renamePrefixInput.value || renamePrefixInput.value === '') {
    renamePrefixInput.value = defaultPrefix;
  }

  chrome.storage.local.set({
    savedChunks: fileChunks,
    savedFileName: loadedFileName,
    renamePrefixValue: renamePrefixInput.value
  });

  if (activeTab === 'file') {
    scriptChunks = fileChunks;
    chunkStatuses = scriptChunks.map(() => 'pending');
    renderFileList();
    renderChunkList();
    checkTabStatus();
  }
}

// Clear File Handler
function handleFileClear() {
  logEvent('info', 'input', 'Cleared uploaded file');
  resetToReadyState();
  fileChunks = [];
  loadedFileName = '';
  chunkStatuses = [];
  chrome.storage.local.remove(['savedChunks', 'savedFileName', 'savedRawFileText']);
  
  scriptFileInput.value = '';
  fileInfoBar.style.display = 'none';
  
  if (activeTab === 'file') {
    scriptChunks = [];
    chunkListContainer.style.display = 'none';
    chunkListContainer.innerHTML = '';
    retryControls.style.display = 'none';
    const listSummary = document.getElementById('listSummary');
    if (listSummary) listSummary.style.display = 'none';
    setStartEnabled(false);
  }
  hideError();
}

function renderFileList() {
  fileNameEl.innerHTML = `<svg viewBox="0 0 24 24" width="13" height="13" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round" style="vertical-align: -1px; margin-right: 4px;"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path><polyline points="14 2 14 8 20 8"></polyline></svg> <strong>${loadedFileName}</strong> (${fileChunks.length} chunks)`;
  fileInfoBar.style.display = 'flex';
}

// Render the interactable script chunk list with status badges and retry buttons
function renderChunkList() {
  chunkListContainer.innerHTML = '';

  updateScriptCharCount();

  if (draftChunkCount) {
    draftChunkCount.textContent = scriptChunks.length === 1
      ? '1 chunk'
      : `${scriptChunks.length} chunks`;
  }

  if (scriptChunks.length === 0) {
    chunkListContainer.style.display = 'none';
    retryControls.style.display = 'none';
    estimatedBatchCredits = 0;
    checkCreditsAlerts();
    return;
  }

  // What this batch is expected to cost at fish.audio's billed rate. Auto Tag
  // All adds tags before submission and those tags are billed, so the helper
  // in credits.js includes them when the toggle is on.
  const autoTagOn = autoTagAllToggle ? autoTagAllToggle.checked : true;
  estimatedBatchCredits = FishFlowCredits.lengthsCredits(scriptChunks.map((c) => c.length), autoTagOn);
  checkCreditsAlerts();

  // Ensure chunkStatuses is synced with scriptChunks length
  while (chunkStatuses.length < scriptChunks.length) {
    chunkStatuses.push('pending');
  }

  // Every status is drawn on its own row now, so the five-number strip that
  // used to sit above the list said nothing the list did not already say. Only
  // the failure count is still needed, for the Retry failed control.
  const failed = chunkStatuses.filter(s => s === 'failed').length;

  // Show/hide retry controls
  if (failed > 0 && !isRunning) {
    retryControls.style.display = 'flex';
  } else {
    retryControls.style.display = 'none';
  }

  scriptChunks.forEach((chunk, index) => {
    const charCount = chunk.length;
    const isExceeded = charCount > 500;
    const status = chunkStatuses[index] || 'pending';
    const isFailed = status === 'failed';
    const isCompleted = status === 'completed';
    const isGenerating = status === 'generating';

    const item = document.createElement('div');
    item.className = 'chunk-item fade-in';
    item.id = `chunk-item-${index}`;

    // Status badge label
    let statusLabel = 'Pending';
    let statusClass = 'pending';
    if (isCompleted) { statusLabel = 'Generated'; statusClass = 'completed'; }
    else if (isFailed) { statusLabel = 'Failed'; statusClass = 'failed'; }
    else if (isGenerating) { statusLabel = 'Generating'; statusClass = 'generating'; }

    item.innerHTML = `
      <div class="chunk-left">
        <div class="chunk-status-dot ${status}" id="dot-${index}"></div>
        <div class="chunk-meta">
          <div class="chunk-text-preview">${escapeHtml(chunk)}</div>
          <div class="chunk-id">${escapeHtml(chunkLabel(index))}</div>
        </div>
      </div>
      <div class="chunk-right">
        <span class="status-badge ${statusClass}">${statusLabel}</span>
        <span class="char-badge ${isExceeded ? 'warning' : ''}">${charCount}c</span>
        ${isFailed ? `
          <button class="retry-icon-btn" data-index="${index}" title="Retry this chunk">
            <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/></svg>
          </button>
        ` : ''}
        ${!isRunning && !isCompleted ? `
          <button class="delete-chunk-btn" data-index="${index}" title="Remove chunk" style="background: transparent; border: none; color: var(--color-danger); cursor: pointer; font-size: 14px; padding: 0 4px; opacity: 0.5; transition: opacity 0.2s; line-height: 1;"><svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg></button>
        ` : ''}
      </div>
    `;

    chunkListContainer.appendChild(item);
  });

  // Attach retry buttons
  chunkListContainer.querySelectorAll('.retry-icon-btn').forEach(btn => {
    btn.addEventListener('click', (evt) => {
      evt.stopPropagation();
      const idx = parseInt(btn.getAttribute('data-index'), 10);
      retrySingleChunk(idx);
    });
  });

  // Attach delete buttons
  chunkListContainer.querySelectorAll('.delete-chunk-btn').forEach(btn => {
    btn.addEventListener('click', (evt) => {
      evt.stopPropagation();
      const idxToDelete = parseInt(btn.getAttribute('data-index'), 10);
      deleteChunkAtIndex(idxToDelete);
    });
  });

  chunkListContainer.style.display = 'block';
}

// The one place a prefix is cleaned. It has to survive as a filename, but it
// must not lose what the file was actually called:
//   "3.Part 1"  -> "3. Part 1"     (dot kept, spaced like a chapter marker)
//   "Ch 3 - 54 cuts" -> "Ch 3 - 54 cuts"   (spaces stay spaces)
// Until v4.11.5 the dot was filtered out and every run of spaces became "_", so
// the box read "3Part 1" and the files saved as "3_Part_1". Only characters a
// filename cannot carry are removed here.
// Keep in sync with sanitizePrefixForFilename() in background.js: that one names
// the file on disk, this one fills the box, and they must agree.
function sanitizePrefix(raw) {
  return String(raw || '')
    .replace(/[^a-zA-Z0-9_\-\s.\u4e00-\u9fa5]/g, '')
    // "3.Part" is a chapter marker with the space knocked out; put it back.
    // (?!\d) keeps a real decimal such as "3.5" untouched.
    .replace(/^(\d{1,4})\.(?!\d)\s*/, '$1. ')
    .replace(/\s+/g, ' ')
    .trim()
    // Windows drops a trailing dot or space from a name, so drop it here where
    // the result is visible rather than silently on disk.
    .replace(/[.\s]+$/, '');
}

// Script files often arrive named like "0. Veo Prompts - Chapter 1 - 70 cuts.md",
// and the whole sentence became the saved-file prefix. Keep only the chapter
// marker and its number, accepting Chapter/Chap/Ch with optional separators:
//   Chapter 1, Chapter - 2, Chapter1, Ch 2, Ch - 2, Ch.2, CH_12
// If no marker exists the filename is left alone rather than truncated, so an
// ordinary "Hook" file still prefills as "Hook".
function chapterPrefixFromFilename(name) {
  // The caller has usually stripped the real extension already; only a known
  // script suffix is removed here so a marker like "Ch.2" keeps its dot.
  const base = String(name || '').replace(/\.(?:md|txt|markdown|docx?)$/i, '').trim();
  const match = base.match(/\b(chapter|chap|ch)\.?\s*[-–—_.:]*\s*(\d{1,4})(?!\d)/i);
  if (!match) return base;
  const word = /^chapter/i.test(match[1]) ? 'Chapter' : /^chap/i.test(match[1]) ? 'Chap' : 'Ch';
  return `${word} ${parseInt(match[2], 10)}`;
}

// What a dropped script file should prefill into the Prefix box: the chapter
// marker when Strip Prefix name is on (the default), the whole filename when off.
// Cleaned here so every caller gets the same string.
function prefixFromDroppedFile(fileName) {
  const raw = String(fileName || '').replace(/\.[^/.]+$/, '');
  const strip = stripPrefixToggle ? stripPrefixToggle.checked : true;
  return sanitizePrefix(strip ? chapterPrefixFromFilename(raw) : raw);
}

// The prefix that will actually be used for this batch's filenames, or '' if none.
function currentPrefixLabel() {
  if (!renameToggle || !renameToggle.checked) return '';
  if (fileNamingModeSelect && fileNamingModeSelect.value !== 'custom') return '';
  return (renamePrefixInput.value || '').trim();
}

// Label shown under each chunk preview, e.g. "Chunk 1 - Chapter 7"
function chunkLabel(index) {
  const prefix = currentPrefixLabel();
  return prefix ? `Chunk ${index + 1} - ${prefix}` : `Chunk ${index + 1}`;
}

// Delete chunk at a specific index handler
function deleteChunkAtIndex(idx) {
  if (isRunning) {
    logEvent('warn', 'input', `Delete chunk ${idx + 1} ignored: automation is running`);
    return;
  }
  logEvent('warn', 'input', `Deleted chunk ${idx + 1}`, { preview: (scriptChunks[idx] || '').slice(0, 60) });

  pushHistorySnapshot();
  resetToReadyState();
  scriptChunks.splice(idx, 1);
  if (chunkStatuses.length > idx) {
    chunkStatuses.splice(idx, 1);
  }
  
  if (activeTab === 'file') {
    fileChunks = scriptChunks;
    chrome.storage.local.set({ savedChunks: fileChunks });
  } else {
    textChunks = scriptChunks;
    const newText = textChunks.join('\n\n\n');
    directTextArea.value = newText;
    chrome.storage.local.set({ 
      savedDirectText: newText,
      savedTextChunks: textChunks
    });
  }
  
  pushHistorySnapshot();
  renderChunkList();
  checkTabStatus();
}

// Retry a single failed chunk
async function retrySingleChunk(index) {
  if (isRunning) return;
  if (!runningTabId) {
    const tab = await checkTabStatus();
    if (!tab) return;
    runningTabId = tab.id;
  }
  
  chunkStatuses[index] = 'pending';
  renderChunkList();
  
  try {
    await chrome.tabs.sendMessage(runningTabId, {
      action: 'retryChunks',
      indices: [index],
      chunks: scriptChunks
    });
  } catch (err) {
    showError("Could not retry. Refresh the tab and try again.");
  }
}

// Retry all failed chunks
// Clear queue - remove completed and failed items
// Pause Automation
// Resume Automation
// Stop Automation
// Handler for messages from the page content script.
// v4.0.0: per-chunk progress and batch completion are owned by the service
// worker and the queue, so only download bookkeeping, pause state, credits and
// errors arrive here now.
function handleContentMessages(message) {
  if (message.action === 'registerDownload') {
    const entry = {
      ticket: message.ticket || null,
      chunkNum: message.chunkNum,
      chunkText: message.chunkText || '',
      variantChar: 'a',
      variantsRemaining: message.variantsCount || 1,
      batchId: message.batchId || null,
      runId: message.runId || null
    };
    popupExpectedDownloads.push(entry);
    if (entry.ticket) latestDownloadTicket = entry.ticket;
    // A panel left open through dozens of batches must not grow this forever.
    while (popupExpectedDownloads.length > 50) popupExpectedDownloads.shift();
  } else if (message.action === 'setChunkNum') {
    currentActiveProcessingChunk = message.chunkNum;
    currentActiveProcessingText = message.chunkText || '';
    if (!chunkVariantCounter[currentActiveProcessingChunk]) {
      chunkVariantCounter[currentActiveProcessingChunk] = 'a';
    }
  } else if (message.action === 'paused') {
    isPausedState = true;
    pauseBtn.style.display = 'none';
    resumeBtn.style.display = 'block';
  } else if (message.action === 'chunkError') {
    logEvent('error', 'run', 'Chunk reported an error', { index: message.chunkIndex, error: message.error });
  } else if (message.action === 'error') {
    showError(message.error);
  } else if (message.action === 'creditsUpdate') {
    setCurrentCredits(message.credits);
    // Never write a blank balance back: setting undefined removes the key, and
    // the storage listener would then read newValue undefined on the next pass.
    if (hasCredits()) chrome.storage.local.set({ cachedCredits: currentCredits });
    updateCreditsDisplay();
    checkCreditsAlerts();
  } else if (message.action === 'queueChanged') {
    refreshQueue();
  }
}

// ---------------------------------------------------------------------------
// BACKEND AUDIO (v4.20.0)
// ---------------------------------------------------------------------------
// fish.audio returns the finished take on POST api.fish.audio/task itself
// (application/octet-stream, task id in the `task-id` header). page-hook.js reads
// that response and the content script forwards the bytes here with the chunk
// they belong to. The panel then does what it already did — trim, library, named
// download — with no download event to race and no filename queue to fall out of
// step with.
const processedBackendTaskIds = new Set();

function decodeBase64Audio(base64) {
  const binary = atob(String(base64 || ''));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function handleBackendAudio(message, sendResponse) {
  const takes = Array.isArray(message.takes) ? message.takes : [];
  if (!takes.length) {
    sendResponse({ ok: false, reason: 'no audio in the message' });
    return;
  }
  const trimActive = trimSilenceToggle ? trimSilenceToggle.checked : true;
  const files = [];

  try {
    for (const take of takes) {
      const taskId = String((take && take.taskId) || '');
      if (taskId && processedBackendTaskIds.has(taskId)) {
        logEvent('warn', 'download', `Chunk ${message.chunkNum}: that take was already saved — skipped`, { taskId });
        continue;
      }

      let bytes;
      try {
        bytes = decodeBase64Audio(take && take.bytesBase64);
      } catch (e) {
        throw new Error('the captured audio could not be decoded: ' + String((e && e.message) || e));
      }
      if (!bytes.length) throw new Error('the captured audio was empty');

      const blob = new Blob([bytes], { type: (take && take.mime) || 'audio/mpeg' });
      const claim = {
        chunkNum: message.chunkNum,
        variant: (take && take.variant) || 'a',
        chunkText: message.chunkText || '',
        batchId: message.batchId || null,
        runId: message.runId || null,
        ticket: message.ticket || null
      };
      const saved = await saveChunkAudio(claim, blob, { trim: trimActive });

      if (taskId) {
        processedBackendTaskIds.add(taskId);
        if (processedBackendTaskIds.size > 200) {
          processedBackendTaskIds.delete(processedBackendTaskIds.values().next().value);
        }
      }
      files.push(saved.filename);
      logEvent('info', 'download',
        `Chunk ${message.chunkNum}: ${saved.filename} saved to the library, download started`, {
          taskId, bytes: bytes.length, trimmed: trimActive, variant: saved.variant
        });
    }
    sendResponse({ ok: true, files });
  } catch (e) {
    const reason = String((e && e.message) || e);
    logEvent('error', 'download', `Chunk ${message.chunkNum}: could not save the captured audio`, reason);
    sendResponse({ ok: false, reason });
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || message.action !== 'backendAudio') return false;
  handleBackendAudio(message, sendResponse);
  return true; // async: the response arrives after trimming and the download starts
});

function resetUI() {
  isRunning = false;
  isPausedState = false;
  runningTabId = null;
  isCompletedState = false;

  // Start is an icon button now. Its markup never changes; only the disabled
  // state does, through setStartEnabled().
  
  runningControls.style.display = 'none';
  progressSection.style.display = 'none';
  retryControls.style.display = 'none';
  statusSpinner.classList.remove('visible');

  directTextArea.disabled = false;
  scriptFileInput.disabled = false;

  chrome.storage.local.remove(['runningTabId']);

  chunkStatuses = [];

  if (activeTab === 'file') {
    scriptChunks = fileChunks;
  } else {
    chrome.storage.local.get(['savedDirectText', 'savedTextChunks'], (result) => {
      if (result.savedTextChunks) {
        textChunks = result.savedTextChunks;
      } else if (result.savedDirectText) {
        textChunks = parseTextIntoChunks(result.savedDirectText);
      }
      scriptChunks = textChunks;
      chunkStatuses = scriptChunks.map(() => 'pending');
      renderChunkList();
    });
  }

  const warningCard = document.getElementById('creditWarningCard');
  if (warningCard) warningCard.style.display = 'none';

  checkCreditsAlerts();

  renderChunkList();
  checkTabStatus();
}

function updateCreditsDisplay() {
  const creditsStatus = document.getElementById('creditsStatus');
  if (creditsStatus) {
    if (hasCredits()) {
      creditsStatus.textContent = `Credits: ${currentCredits.toLocaleString()}`;
    } else {
      // The pill is always on screen now (v4.16.2). Four dashes, not "--", so a
      // balance that has not been read yet cannot look like a real number.
      creditsStatus.textContent = `Credits: ----`;
    }
  }
}

function checkCreditsAlerts() {
  const creditsStatus = document.getElementById('creditsStatus');
  const warningCard = document.getElementById('creditWarningCard');
  const warningMsg = document.getElementById('creditWarningMessage');
  
  if (hasCredits()) {
    const autoTagOn = autoTagAllToggle ? autoTagAllToggle.checked : true;
    const isExceeded = estimatedBatchCredits > currentCredits;
    const isLowCredits = currentCredits <= 500 || isExceeded;

    // Only the Credits pill reacts to a low balance. The Connected badge is
    // two-state only — grey when idle, green when connected — so a low balance
    // can never be misread as a connection problem.
    if (connectionStatusBadge) connectionStatusBadge.classList.remove('low-credits');

    // Credits pill: yellow when low, red when this batch alone cannot fit.
    if (creditsStatus) {
      creditsStatus.classList.toggle('low-credits', isLowCredits && !isExceeded);
      creditsStatus.classList.toggle('alert-active', isExceeded);
    }
    
    // Display warning card if low or exceeded
    if (warningCard && warningMsg) {
      if (isExceeded) {
        warningMsg.innerHTML = `<strong>Batch exceeds credits</strong> — about <strong>${estimatedBatchCredits.toLocaleString()}</strong> credits needed${autoTagOn ? ' (tags included)' : ''}, <strong>${currentCredits.toLocaleString()}</strong> available`;
        warningCard.style.display = 'flex';
        warningCard.style.background = 'rgba(255, 69, 58, 0.15)';
        warningCard.style.borderColor = 'rgba(255, 69, 58, 0.3)';
        warningCard.style.color = 'var(--color-danger)';
      } else if (currentCredits <= 500) {
        warningMsg.innerHTML = `<strong>Low credits</strong> — <strong>${currentCredits.toLocaleString()}</strong> remaining`;
        warningCard.style.display = 'flex';
        warningCard.style.background = 'rgba(255, 214, 10, 0.15)';
        warningCard.style.borderColor = 'rgba(255, 214, 10, 0.3)';
        warningCard.style.color = 'var(--color-warning)';
      } else {
        warningCard.style.display = 'none';
      }
    }
  } else {
    if (connectionStatusBadge) connectionStatusBadge.classList.remove('low-credits');
    if (creditsStatus) {
      creditsStatus.classList.remove('low-credits');
      creditsStatus.classList.remove('alert-active');
    }
    if (warningCard) warningCard.style.display = 'none';
  }
}

function resetToReadyState() {
  if (!isCompletedState) return;
  isCompletedState = false;
  
  renderChunkList();
  checkTabStatus();
}

function showError(msg) {
  errorMessage.textContent = msg;
  errorCard.style.display = 'flex';
}

function hideError() {
  errorCard.style.display = 'none';
}

function escapeHtml(text) {
  return String(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

// ---------------------------------------------------------------------------
// Toast + clipboard
// ---------------------------------------------------------------------------
// A single reused pill. Rebuilding the DOM each time would let a burst of
// double-clicks stack identical toasts, and a stale setTimeout from a previous
// toast could hide the new one early.
const TOAST_MS = 1600;
let toastTimer = null;

function showToast(msg, kind = 'ok') {
  const wrap = document.getElementById('toastWrap');
  if (!wrap) return;
  wrap.innerHTML = '';
  if (toastTimer) { clearTimeout(toastTimer); toastTimer = null; }

  const tick = kind === 'err'
    ? '<svg viewBox="0 0 24 24" width="14" height="14" stroke="currentColor" stroke-width="2.2" fill="none" stroke-linecap="round"><circle cx="12" cy="12" r="9"></circle><line x1="12" y1="7" x2="12" y2="13"></line><line x1="12" y1="16.5" x2="12.01" y2="16.5"></line></svg>'
    : '<svg viewBox="0 0 24 24" width="14" height="14" stroke="currentColor" stroke-width="2.6" fill="none" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"></polyline></svg>';

  const el = document.createElement('div');
  el.className = 'toast toast-' + kind;
  el.innerHTML = tick + '<span></span>';
  el.querySelector('span').textContent = msg;
  wrap.appendChild(el);

  toastTimer = setTimeout(() => {
    if (!el.isConnected) return;
    el.classList.add('leaving');
    setTimeout(() => { el.remove(); if (toastTimer) toastTimer = null; }, 240);
  }, TOAST_MS);
}

// The worker tries to re-enable at the end of a run. Chrome can refuse a call
// made without a user gesture, so the panel retries on open and says plainly
// when it still cannot finish the job. Keys mirror background.js exactly.
const PANEL_CONFLICT_IDS = [
  'hphnmcphiedhkcpgffemcnhghainbpai',
  'bnfjjfgjpdagdiiiifdkjbjnadgdjaoe'
];
const PANEL_CONFLICT_RESTORE_KEY = 'ffConflictingDisabledIds';

async function restoreConflictingFromPanel(force = false) {
  if (!chrome.management || !chrome.management.setEnabled) return;
  let stored;
  try { stored = await chrome.storage.local.get([PANEL_CONFLICT_RESTORE_KEY, 'faaBatches', 'faaActiveBatchId']); }
  catch (e) { return; }
  const ids = Array.isArray(stored && stored[PANEL_CONFLICT_RESTORE_KEY])
    ? stored[PANEL_CONFLICT_RESTORE_KEY].filter((id) => PANEL_CONFLICT_IDS.includes(id))
    : [];
  if (!ids.length) return;

  // Opening the panel mid-run must not switch a competing download namer back on.
  if (!force) {
    const active = (stored.faaBatches || []).find((b) =>
      b && b.id === stored.faaActiveBatchId && b.status === 'running');
    if (active) return;
  }

  const pending = [];
  for (const id of ids) {
    try { await chrome.management.setEnabled(id, true); }
    catch (e) { pending.push(id); }
  }
  try { await chrome.storage.local.set({ [PANEL_CONFLICT_RESTORE_KEY]: pending }); }
  catch (e) { /* the next panel open can try again */ }

  if (!pending.length) {
    logEvent('info', 'extensions', 'Re-enabled the extensions disabled for the last run');
    return;
  }
  const message = `Chrome blocked re-enabling ${pending.length} extension${pending.length === 1 ? '' : 's'} disabled for the last run. Please enable ${pending.join(', ')} in chrome://extensions.`;
  showToast('Could not restore conflicting extensions — see the notification.', 'err');
  try {
    chrome.notifications.create('fishflow-conflict-restore', {
      type: 'basic',
      iconUrl: chrome.runtime.getURL('icons/icon128.png'),
      title: 'FishFlow — enable an extension manually',
      message,
      priority: 2
    }, () => { void chrome.runtime.lastError; });
  } catch (e) { /* a toast was already shown */ }
}

// Clipboard API first, hidden-textarea fallback second. The fallback matters in a
// side panel, where the async write can be refused outright.
async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch (e) {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      return ok;
    } catch (e2) {
      return false;
    }
  }
}

// The card shows the prefix as it was typed ("3. Part 1"), and the file on disk
// carries the same string now that spaces and dots are kept. Copying still runs
// the cleaner so a character the box allowed but a filename cannot carry (a
// typed colon, say) does not travel into a paste.
function prefixFilenameForm(prefix) {
  return sanitizePrefix(prefix);
}

// Double-clicking the prefix in a batch heading copies it. The card is briefly
// tinted green so you can see WHICH prefix went, because after a copy the one
// thing you cannot check is the clipboard you cannot see.
async function copyBatchPrefix(prefix, sourceEl) {
  if (!prefix) {
    showToast('This batch has no prefix', 'err');
    return;
  }
  // What lands on disk, not what the label reads.
  const onDisk = prefixFilenameForm(prefix);
  const toCopy = onDisk || prefix;
  const ok = await copyText(toCopy);
  if (!ok) {
    showToast('Could not reach the clipboard', 'err');
    logEvent('error', 'run', `Copying prefix "${toCopy}" failed`);
    return;
  }
  // Show the copied form in the toast: the underscore is the whole point here.
  showToast(toCopy === prefix ? 'Copied to clipboard' : `Copied "${toCopy}"`);
  logEvent('success', 'run',
    toCopy === prefix
      ? `Copied prefix "${toCopy}" to the clipboard`
      : `Copied prefix "${toCopy}" (saved form of "${prefix}") to the clipboard`);
  if (sourceEl) {
    sourceEl.classList.add('copied');
    setTimeout(() => sourceEl.classList.remove('copied'), 700);
  }
}

/* ==========================================================================
   v2.4.0 AUDIO ENGINE & LIBRARY DASHBOARD HELPERS
   ========================================================================== */

/* ==========================================================================
   BATCH QUEUE CLIENT (v4.0.0)
   The service worker owns the queue. Everything here is either a message to
   it or a render of what it reports back.
   ========================================================================== */
let batches = [];
let queueBusy = false;
let queuePaused = false;
let queueWait = null;
let nextBatchId = null;
let lastHighlightedBatchId = null;
// Display order only. The worker's batch array stays in execution order, so
// switching this never changes which batch runs next.
// The button cycles through these in order, so the third click is back to the
// first — one compact control instead of a dropdown in the search row.
const QUEUE_SORT_ORDERS = ['newest', 'oldest', 'name'];
const QUEUE_SORT_LABELS = { newest: 'Newest', oldest: 'Oldest', name: 'Name' };
const QUEUE_SORT_TIPS = {
  newest: 'Showing newest first',
  oldest: 'Showing oldest first',
  name: 'Showing by name, A to Z (the prefix on each card)'
};
let queueSortOrder = 'newest';
// A click on a batch prefix is held this long to see whether a second click is
// coming. Chrome's own double-click window is ~500ms, which is far too slow to
// make a single click on the prefix feel responsive; 250ms sits comfortably
// above a deliberate second click and below a human's patience for a toggle.
const PREFIX_DBLCLICK_MS = 250;
let prefixClickTimer = null;
const editingChunks = new Set();   // "batchId:index" keys of open editors

// v4.11.0 (TurboFlow parity): per-batch selection. A batch in select mode shows a
// checkbox on every row; Copy, Retry and Remove then act on the ticked rows.
// Panel-only state: a selection is a view concern, not something to persist.
const selectModeBatches = new Set();
const selectedChunks = new Map();      // batchId -> Set(chunk index)
const selectAnchor = new Map();        // batchId -> last clicked index (shift-range)

function batchSelection(bid) {
  let set = selectedChunks.get(bid);
  if (!set) { set = new Set(); selectedChunks.set(bid, set); }
  return set;
}

// Selected indices that still exist, in batch order.
function selectedIndicesFor(b) {
  const set = selectedChunks.get(b.id);
  if (!set || !set.size) return [];
  return b.chunks.filter((c) => set.has(c.index)).map((c) => c.index);
}

function clearBatchSelection(bid) {
  selectedChunks.delete(bid);
  selectAnchor.delete(bid);
}

// Copy prompts the way TurboFlow does: the raw text, one prompt per line, in
// batch order. One line per chunk is also what the default Cut List splitter
// reads, so pasting the copy back into the Control tab rebuilds the same chunks.
async function copyBatchPrompts(b, onlySelected) {
  const idx = onlySelected ? new Set(selectedIndicesFor(b)) : null;
  const rows = b.chunks.filter((c) => !idx || idx.has(c.index));
  const texts = rows.map((c) => String(c.text || '').replace(/\s*\n+\s*/g, ' ').trim()).filter(Boolean);
  if (!texts.length) {
    showToast(onlySelected ? 'Nothing selected to copy' : 'This batch has no text to copy', 'err');
    return;
  }
  const ok = await copyText(texts.join('\n'));
  if (!ok) {
    showToast('Could not reach the clipboard', 'err');
    logEvent('error', 'run', `Copying prompts of "${b.name}" failed`);
    return;
  }
  showToast(`Copied ${texts.length} prompt${texts.length === 1 ? '' : 's'}`);
  logEvent('success', 'run', `Copied ${texts.length} ${onlySelected ? 'selected ' : ''}prompt(s) from "${b.name}"`);
}

// Live ETA for a running batch (after TurboFlow's): the average gap between the
// most recent finished chunks of THIS run, times what is left. Needs two samples;
// before that the card says nothing rather than guess.
function batchEtaLabel(b) {
  if (b.status !== 'running') return '';
  const since = Number(b.runStartedAt) || 0;
  const stamps = b.chunks
    .map((c) => Number(c.doneAt) || 0)
    .filter((t) => t && t >= since)
    .sort((x, y) => x - y)
    .slice(-12);
  const s = b.stats || {};
  const left = (s.pending || 0) + (s.generating || 0);
  if (!left) return '';
  let per = 0;
  if (stamps.length >= 2) per = (stamps[stamps.length - 1] - stamps[0]) / (stamps.length - 1);
  else if (stamps.length === 1 && since) per = stamps[0] - since;
  if (!per || per < 1000) return '';
  const ms = per * left;
  const min = Math.round(ms / 60000);
  if (ms < 60000) return `~${Math.max(1, Math.round(ms / 1000))}s left`;
  if (min < 60) return `~${min}min left`;
  return `~${Math.floor(min / 60)}h ${min % 60}m left`;
}

// Short form of a voice model id for the chip tooltip.
function shortModelLabel(id) {
  if (!id) return '';
  try { if (Narrators && Narrators.shortModelId) return Narrators.shortModelId(id); } catch (e) { /* fall through */ }
  return String(id).slice(0, 8);
}

// Queue export (v4.11.0): every batch with its text, settings and chunk status.
function exportQueueToFile() {
  if (!batches.length) { showToast('The queue is empty', 'err'); return; }
  const data = batches.map((b) => ({
    name: b.name,
    prefix: b.prefix || '',
    createdAt: b.createdAt,
    status: b.status,
    settings: b.settings || {},
    creditPolicy: b.creditPolicy || null,
    chunks: b.chunks.map((c) => ({ text: c.text, status: c.status }))
  }));
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${pad(d.getDate())}.${pad(d.getMonth() + 1)}.${d.getFullYear()}`;
  const first = prefixFilenameForm(batches[0].prefix || batches[0].name) || 'queue';
  const name = batches.length === 1
    ? `fishflow---${first}---${stamp}.json`
    : `fishflow---${first}---${batches.length}batches---${stamp}.json`;
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
  showToast(`Exported ${batches.length} batch${batches.length === 1 ? '' : 'es'}`);
  logEvent('info', 'input', `Exported the queue (${batches.length} batch(es)) to ${name}`);
}

async function importQueueFromFile(file) {
  if (!file) return;
  let parsed;
  try {
    parsed = JSON.parse(await file.text());
  } catch (e) {
    showToast('That file is not valid JSON', 'err');
    logEvent('error', 'input', 'Queue import failed: not JSON', String(e && e.message || e));
    return;
  }
  const res = await qsend({ action: 'queueImportBatches', batches: parsed });
  if (!res || !res.ok) {
    showToast('Import failed: ' + ((res && res.reason) || 'unknown'), 'err');
    return;
  }
  showToast(`Imported ${res.count} batch${res.count === 1 ? '' : 'es'} (stopped)`);
  refreshQueue();
}

async function sweepStuck(bid) {
  const label = bid ? 'this batch' : 'the queue';
  const ok = confirm(`Sweep stuck work in ${label}?\n\nEverything still marked generating or pending in ${bid ? 'it' : 'the running batch'} is marked failed and the run is reset. Nothing is deleted; press Retry failed afterwards to redo those chunks.`);
  if (!ok) return;
  const res = await qsend({ action: 'queueSweepStuck', batchId: bid || null });
  if (!res || !res.ok) {
    showToast('Sweep failed: ' + ((res && res.reason) || 'unknown'), 'err');
  } else {
    showToast(res.count ? `Swept ${res.count} stuck chunk${res.count === 1 ? '' : 's'}` : 'Nothing was stuck; run state reset');
  }
  if (bid) pausedBatchIds.delete(bid); else pausedBatchIds.clear();
  refreshQueue();
}
const pausedBatchIds = new Set();  // batches the user paused from the card

async function sendToPage(action) {
  const tabs = await chrome.tabs.query({ url: FISH_TTS_QUERY }).catch(() => []);
  const t = tabs && tabs[0];
  if (!t || typeof t.id !== 'number') {
    logEvent('warn', 'run', `Cannot ${action}: no fish.audio text-to-speech tab is open`);
    return false;
  }
  try {
    await chrome.tabs.sendMessage(t.id, { action });
    return true;
  } catch (e) {
    logEvent('error', 'run', `Cannot ${action}: the page did not respond`, String(e && e.message ? e.message : e));
    return false;
  }
}

function qsend(message) {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(message, (res) => {
        if (chrome.runtime.lastError) { resolve({ ok: false, reason: 'worker unreachable' }); return; }
        resolve(res || { ok: false });
      });
    } catch (e) {
      resolve({ ok: false, reason: String(e) });
    }
  });
}

// The "already on disk" question (v4.12.4). The worker parks the run and stores the
// question on the batch; this draws it and sends the answer back. Everything else
// in the panel stays usable — only that one chunk waits.
function renderReviewBanner() {
  const el = document.getElementById('reviewBanner');
  if (!el) return;
  const batch = (batches || []).find((b) => b && b.review);
  if (!batch) { el.style.display = 'none'; return; }

  const r = batch.review;
  const chunk = (batch.chunks || []).find((c) => c.index === r.index) || {};
  let when = 'earlier';
  try { when = r.at ? new Date(r.at).toLocaleString() : when; } catch (e) { /* keep the fallback */ }
  const size = r.size ? `${Math.round(r.size / 1024)} KB` : 'size unknown';

  document.getElementById('reviewTitle').textContent = `Chunk ${r.chunkNum} already has a file on disk`;
  document.getElementById('reviewSub').textContent = `${r.file} · ${size} · ${when} — same line?`;
  document.getElementById('reviewText').textContent = (chunk.text || '').slice(0, 200) || '(chunk text unavailable)';
  el.style.display = 'block';
}

function answerReview(choice) {
  const batch = (batches || []).find((b) => b && b.review);
  if (!batch) return;
  qsend({ action: 'resolveReview', batchId: batch.id, choice: choice });
  // Hide at once so the buttons cannot be pressed twice; the worker's queueChanged
  // brings the real state back a moment later.
  batch.review = null;
  renderReviewBanner();
}

async function refreshQueue() {
  const res = await qsend({ action: 'queueGetAll' });
  if (!res || !res.ok) return;
  batches = res.batches || [];
  queueBusy = !!res.busy;
  queuePaused = !!res.paused;
  queueWait = res.wait || null;
  nextBatchId = res.nextBatchId || null;
  renderQueueTab();
  renderReviewBanner();
  updateSubmitButton();
  // Keep the bin's badge honest after anything that moves a batch out of the queue.
  if (trashBadgeEl || trashOpen) refreshTrash();
}

// Search covers the name, the prefix and every chunk's text, so a batch can be
// found by any part of the script that was queued.
function batchMatchesSearch(b, query) {
  if (!query) return true;
  const parts = [b.name || '', b.prefix || '', (b.settings && b.settings.narratorName) || ''];
  for (const c of b.chunks || []) parts.push(c.text || '');
  return parts.join(' ').toLowerCase().includes(query);
}

// The summary row mirrors TurboFlow's queue strip: four states, plus stopped
// only when a stopped batch actually exists. It also owns the disabled state of
// the two global actions, so they can never offer work that is not there.
function renderQueueSummary() {
  let queued = 0;
  let running = 0;
  let done = 0;
  let failed = 0;
  let stopped = 0;

  for (const b of batches) {
    if (b.status === 'pending') queued++;
    else if (b.status === 'running') running++;
    else if (b.status === 'done') done++;
    else if (b.status === 'stopped') stopped++;
    else if (b.status === 'failed' || b.status === 'partial') failed++;
  }

  if (batchStatsBar) batchStatsBar.style.display = batches.length ? 'flex' : 'none';
  if (qsQueuedBatchesEl) qsQueuedBatchesEl.textContent = String(queued);
  if (qsRunningBatchesEl) qsRunningBatchesEl.textContent = String(running);
  if (qsDoneBatchesEl) qsDoneBatchesEl.textContent = String(done);
  if (qsFailedBatchesEl) qsFailedBatchesEl.textContent = String(failed);
  if (qsStoppedBatchesEl) qsStoppedBatchesEl.textContent = String(stopped);
  // Only the counts that are actually non-zero. A row reading "0 running ·
  // 0 queued · 0 done · 0 failed" tells the reader nothing and costs a line of
  // attention on every glance. The total stays, because it is the one number
  // that is always meaningful.
  if (qsTotalWrapEl) qsTotalWrapEl.hidden = batches.length === 0;
  if (qsRunningWrapEl) qsRunningWrapEl.hidden = running === 0;
  if (qsQueuedWrapEl) qsQueuedWrapEl.hidden = queued === 0;
  if (qsDoneWrapEl) qsDoneWrapEl.hidden = done === 0;
  if (qsFailedWrapEl) qsFailedWrapEl.hidden = failed === 0;
  if (qsStoppedWrapEl) qsStoppedWrapEl.hidden = stopped === 0;

  if (globalRetryFailedBtn) {
    const retryable = batches.filter((b) => {
      if (b.status === 'running') return false;
      const s = b.stats || {};
      return (s.failed || 0) + (s.stopped || 0) > 0;
    });
    globalRetryFailedBtn.disabled = retryable.length === 0;
    globalRetryFailedBtn.title = retryable.length
      ? `Retry failed and stopped chunks in ${retryable.length} batch${retryable.length === 1 ? '' : 'es'}`
      : 'Nothing to retry — no failed or stopped chunks';
  }

  const sweepBtnEl = document.getElementById('globalSweepStuckBtn');
  if (sweepBtnEl) {
    const stuck = batches.filter((b) => b.status === 'running' || (b.stats && b.stats.generating > 0));
    sweepBtnEl.disabled = stuck.length === 0;
    sweepBtnEl.title = stuck.length
      ? 'Running batch looks frozen? Mark its in-flight and pending chunks failed and reset the run. Retry failed redoes them.'
      : 'Nothing is running, so nothing can be stuck';
  }

  if (globalStopBtn) {
    const runningBatch = batches.find((b) => b.status === 'running');
    globalStopBtn.disabled = !runningBatch;
    globalStopBtn.title = runningBatch ? `Stop "${runningBatch.name}"` : 'No batch is running';
  }

  renderQueueState();
}

// Why the queue is not moving. Drawn as one short line, and only when there IS
// something to explain: a healthy queue says nothing, because the cards already
// show what is running and what is next. The old panel spent two lines and a
// border on "Batch 4 is running / Next up: Batch 1", which was true almost all
// the time and therefore worth nothing.
function renderQueueState() {
  if (!queueStateBarEl) return;
  const next = batches.find((b) => b.id === nextBatchId);
  const running = batches.find((b) => b.status === 'running');
  let title = '';
  let detail = '';
  let tone = '';
  let show = false;

  if (queuePaused) {
    show = true;
    tone = 'paused';
    title = 'Paused';
    detail = next ? `next: ${next.name}` : 'automatic progression is paused';
  } else if (queueWait) {
    const reason = queueWait.reason;
    // "Running", "cooling down" and "starting" are all normal progress: the
    // cards say so, and a line repeating it would flash on every hand-over.
    if (reason !== 'running' && reason !== 'cooldown' && reason !== 'launch-lock') {
      show = true;
      tone = 'waiting';
      if (reason === 'panel-closed') {
        title = 'Panel closed';
        detail = 'open FishFlow to continue the queue';
      } else if (reason === 'no-tab') {
        title = 'Waiting for fish.audio';
        detail = next ? `open a text-to-speech tab for ${next.name}` : 'open a text-to-speech tab';
      } else if (reason === 'wrong-voice') {
        title = 'Wrong voice';
        const voice = queueWait.detail && queueWait.detail.narratorName;
        detail = voice ? `open a fish.audio tab using ${voice}` : 'open a fish.audio tab using this batch’s voice';
      } else if (reason === 'silent') {
        title = 'Tab not responding';
        detail = 'refresh the fish.audio text-to-speech tab';
      } else {
        title = 'Waiting';
        detail = next ? `next: ${next.name}` : 'the queue will continue shortly';
      }
    }
  } else if (running && running.suspended) {
    show = true;
    tone = 'paused';
    title = 'Paused';
    detail = `${running.name} is suspended`;
  }

  queueStateBarEl.hidden = !show;
  queueStateBarEl.classList.toggle('paused', tone === 'paused');
  if (queueStateTitleEl) queueStateTitleEl.textContent = title;
  if (queueStateDetailEl) queueStateDetailEl.textContent = detail;
  if (queuePauseToggleBtn) {
    const paused = !!queuePaused;
    queuePauseToggleBtn.hidden = batches.length === 0;
    queuePauseToggleBtn.setAttribute('aria-pressed', paused ? 'true' : 'false');
    queuePauseToggleBtn.title = paused
      ? 'Resume automatic progression of queued batches'
      : 'Pause automatic progression; the current batch will continue';
    queuePauseToggleBtn.disabled = false;
  }
  if (queuePauseLabelEl) queuePauseLabelEl.textContent = queuePaused ? 'Resume' : 'Pause';
}

// The name a batch is sorted by is the name the card shows: the prefix when it
// has one ("5. Part 1"), otherwise the batch's own name ("Batch 7"). Reading the
// same string the user reads is what makes "Name" group a dropped set into the
// order the files were numbered in.
function queueSortLabel(b) {
  const prefix = String((b && b.prefix) || '').trim();
  if (prefix) return prefix;
  return String((b && b.name) || '').trim();
}

// Digit runs compare by value, the rest by letter, so "Part 2" precedes
// "Part 10" and "2. Part 1" precedes "10. Part 1" — the same reading order
// compareDroppedFileNames() gives the review sheet. A plain string comparison
// breaks the tie when numeric order alone calls two names equal ("01" vs "1"),
// so the result never depends on which batch the worker listed first.
function compareQueueBatchNames(a, b) {
  const an = queueSortLabel(a);
  const bn = queueSortLabel(b);
  const natural = an.localeCompare(bn, undefined, { numeric: true, sensitivity: 'base' });
  return natural || (an < bn ? -1 : an > bn ? 1 : 0);
}

// Sort a copy for the screen. `batches` itself stays in execution order, so a
// duplicate or a queued batch still runs when the worker says it does.
function sortQueueBatches(list, mode) {
  const rows = list.slice();
  const created = (b) => Number(b && b.createdAt) || 0;
  if (mode === 'name') {
    // Oldest first inside one name: two batches can share a prefix after an
    // edit, and the order must not shuffle between renders.
    rows.sort((a, b) => compareQueueBatchNames(a, b) || created(a) - created(b));
  } else if (mode === 'oldest') {
    rows.sort((a, b) => created(a) - created(b));
  } else {
    rows.sort((a, b) => created(b) - created(a));
  }
  return rows;
}

// Re-render only the batch that changed, so a status tick never rebuilds the
// whole list. This is what keeps the Queue tab smooth with several batches open.
function renderQueueTab() {
  if (!batchListEl) return;

  renderQueueSummary();

  if (!batches.length) {
    batchListEl.innerHTML = '';
    if (batchEmptyEl) batchEmptyEl.style.display = 'block';
    if (batchEmptyTitleEl) batchEmptyTitleEl.textContent = 'No batches yet';
    if (batchEmptyHintEl) batchEmptyHintEl.textContent = 'Add prompts on the Control tab and queue or start them.';
    if (batchCountEl) batchCountEl.textContent = '0';
    if (batchCountLabelEl) batchCountLabelEl.textContent = 'batches';
    return;
  }

  if (batchCountEl) batchCountEl.textContent = String(batches.length);
  if (batchCountLabelEl) batchCountLabelEl.textContent = batches.length === 1 ? 'batch' : 'batches';

  const query = (batchSearchEl ? batchSearchEl.value : '').trim().toLowerCase();
  let visibleCount = 0;

  const wanted = batches.map((b) => b.id);
  // Drop cards for batches that no longer exist.
  for (const card of Array.from(batchListEl.querySelectorAll('.batch-card'))) {
    if (!wanted.includes(card.dataset.bid)) card.remove();
  }
  for (const bid of Array.from(selectModeBatches)) {
    if (!wanted.includes(bid)) { selectModeBatches.delete(bid); clearBatchSelection(bid); }
  }

  // Sort a copy for the screen. `batches` remains the execution order, so a
  // duplicate or a queued batch still runs when the worker says it does.
  const ordered = sortQueueBatches(batches, queueSortOrder);

  ordered.forEach((b, i) => {
    let card = batchListEl.querySelector(`.batch-card[data-bid="${b.id}"]`);
    if (!card) {
      card = document.createElement('div');
      card.dataset.bid = b.id;
      batchListEl.appendChild(card);
    }
    // Keep DOM order matching queue order without rebuilding untouched cards.
    if (batchListEl.children[i] !== card) {
      batchListEl.insertBefore(card, batchListEl.children[i] || null);
    }
    renderBatchCard(card, b);
    const matches = batchMatchesSearch(b, query);
    card.classList.toggle('bc-hidden', !matches);
    if (matches) visibleCount++;
  });

  if (batchEmptyEl) {
    batchEmptyEl.style.display = visibleCount ? 'none' : 'block';
    if (!visibleCount) {
      if (batchEmptyTitleEl) batchEmptyTitleEl.textContent = 'No matching batches';
      if (batchEmptyHintEl) batchEmptyHintEl.textContent = 'Try a different name, prefix or chunk text.';
    }
  }
}

function batchStatusClass(status) {
  return 'st-' + (status || 'pending');
}

// "Oct 24, 11:15 PM" — the batch card's timestamp, matching TurboFlow's tag.
function formatBatchTime(ts) {
  const d = new Date(ts);
  if (isNaN(d.getTime())) return '';
  return d.toLocaleString([], {
    month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit'
  });
}

// Inline SVG rather than Unicode glyphs. The old retry button used U+21BB,
// which most Windows fonts render as a boxed "missing glyph" box, and a text
// label next to two symbols broke the alignment. Stroke style matches the rest
// of the panel's icons. Play, pause and stop are filled rather than stroked
// because that is the convention everyone already reads them by.
const ICON_EDIT = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"></path><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"></path></svg>';
const ICON_RETRY = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 2v6h6"></path><path d="M3.51 15a9 9 0 1 0 2.13-9.36L3 8"></path></svg>';
const ICON_REMOVE = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18"></path><path d="m6 6 12 12"></path></svg>';
const ICON_SAVE = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"></path><polyline points="17 21 17 13 7 13 7 21"></polyline><polyline points="7 3 7 8 15 8"></polyline></svg>';
const ICON_CANCEL = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18"></path><path d="m6 6 12 12"></path></svg>';
const ICON_START = '<svg viewBox="0 0 24 24" width="12" height="12" fill="currentColor" stroke="none"><polygon points="6.5 4 20 12 6.5 20"></polygon></svg>';
const ICON_PAUSE = '<svg viewBox="0 0 24 24" width="12" height="12" fill="currentColor" stroke="none"><rect x="6" y="4.5" width="4" height="15" rx="1.2"></rect><rect x="14" y="4.5" width="4" height="15" rx="1.2"></rect></svg>';
const ICON_STOP = '<svg viewBox="0 0 24 24" width="12" height="12" fill="currentColor" stroke="none"><rect x="5.5" y="5.5" width="13" height="13" rx="2"></rect></svg>';
const ICON_TRASH = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path><line x1="10" y1="11" x2="10" y2="17"></line><line x1="14" y1="11" x2="14" y2="17"></line></svg>';
const ICON_RESTORE = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 14 4 9 9 4"></polyline><path d="M20 20v-7a4 4 0 0 0-4-4H4"></path></svg>';
const ICON_COPY = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"></path><rect x="8" y="2" width="8" height="4" rx="1"></rect></svg>';
const ICON_SELECT = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m3 7 2 2 4-4"></path><path d="m3 17 2 2 4-4"></path><line x1="13" y1="7" x2="21" y2="7"></line><line x1="13" y1="17" x2="21" y2="17"></line></svg>';
const ICON_SWEEP = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m19 3-7.5 7.5"></path><path d="M11.5 10.5 7 15l2 2 4.5-4.5"></path><path d="M7 15c-2 0-4 1.5-4 6 4.5 0 6-2 6-4"></path></svg>';
const ICON_DUPLICATE = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path></svg>';

// One batch-level action button. The word lives in the tooltip and in
// aria-label, so the header keeps its width and the buttons stay round.
function batchActionBtn(act, bid, icon, tip, aria, opts) {
  const o = opts || {};
  const cls = (o.danger || o.active) ? ` class="${o.danger ? 'danger' : ''}${o.active ? ' active' : ''}"` : '';
  return `<button${cls} data-act="${act}" data-bid="${bid}" title="${escapeHtml(tip)}" aria-label="${escapeHtml(aria)}"${o.disabled ? ' disabled' : ''}>${icon}</button>`;
}

function renderBatchCard(card, b) {
  const s = b.stats || { total: b.chunks.length, pending: 0, generating: 0, done: 0, failed: 0, stopped: 0 };
  // A suspended batch is still "running" in the queue's own terms, because it
  // still owns the single run slot. It is presented as paused, in blue, so a card
  // that is deliberately idle is never mistaken for one that is working.
  //
  // Only while it is actually still running. A stale flag on a settled batch used
  // to draw a 54/54 card as "Paused", directly under a header reading
  // "0 running 1 complete".
  const suspended = !!b.suspended && b.status === 'running';
  card.className = 'batch-card '
    + (suspended ? 'st-suspended' : batchStatusClass(b.status))
    + (b.collapsed ? ' collapsed' : '');

  // The bar measures work actually completed, not work merely attempted.
  // Deriving it from total - pending - generating counted failed and stopped
  // chunks as finished, so a card reading "4 done, 0 failed, 12 stopped"
  // reported 100%. Only a chunk that came back with audio moves the bar.
  const finished = s.done;
  const pct = s.total ? Math.round((finished / s.total) * 100) : 0;
  const fillClass = b.status === 'done' ? 'pf-done'
    : b.status === 'failed' ? 'pf-failed'
    : b.status === 'partial' ? 'pf-partial'
    : b.status === 'stopped' ? 'pf-stopped'
    : b.status === 'pending' ? 'pf-pending' : 'pf-running';
  const pctClass = b.status === 'done' ? 'pct-done'
    : b.status === 'failed' ? 'pct-failed'
    : b.status === 'partial' ? 'pct-partial'
    : b.status === 'running' ? 'pct-running' : '';

  const actions = [];
  const isRunning = b.status === 'running';
  const isLive = isRunning || b.status === 'pending';
  if (isRunning) {
    // Pause/Resume drive the page's own loop, which is still mid-batch. A batch
    // suspended because the panel was closed always offers Resume, since that is
    // the one thing that can unstick it.
    if (suspended || pausedBatchIds.has(b.id)) {
      actions.push(batchActionBtn('resume', b.id, ICON_START,
        suspended ? 'Resume this batch' : 'Resume this batch', 'Resume batch'));
    } else {
      actions.push(batchActionBtn('pause', b.id, ICON_PAUSE, 'Pause this batch where it is', 'Pause batch'));
    }
  }
  if (!isRunning) {
    const hasWork = s.pending > 0 || s.failed > 0 || s.stopped > 0;
    if (b.status === 'held') {
      actions.push(batchActionBtn('queue', b.id, ICON_RESTORE,
        'Put this excluded batch back in the queue; completed chunks stay saved and unfinished chunks are made eligible to run', 'Queue batch'));
    } else {
      actions.push(batchActionBtn('run', b.id, ICON_START,
        hasWork ? 'Run this batch next, after the active batch finishes'
                : 'Nothing left to run — every chunk in this batch is already done',
        'Run next', { disabled: !hasWork }));
      if (b.status === 'pending') {
        actions.push(batchActionBtn('exclude', b.id, ICON_REMOVE,
          'Exclude this batch from automatic progression without changing chunk state', 'Exclude batch', { danger: true }));
      }
    }
  }
  if (isLive) actions.push(batchActionBtn('stop', b.id, ICON_STOP, 'Stop this batch', 'Stop batch'));
  // Delete sits in the header, TurboFlow's way, so a collapsed card can still be
  // cleared without opening it. It stays off a running batch: the run owns those
  // chunks until it is stopped.
  if (!isRunning) {
    actions.push(batchActionBtn('remove', b.id, ICON_TRASH,
      'Move this batch to the trash — you can restore it for 48 hours', 'Move to trash', { danger: true }));
  }
  // Retry, sweep, select, copy and clone live in the card footer, the way
  // TurboFlow's batch footer carries them. They all act on the chunk list, which
  // is only on screen when the card is open.
  const owed = (s.failed || 0) + (s.stopped || 0);
  const owedParts = [];
  if (s.failed) owedParts.push(`${s.failed} failed`);
  if (s.stopped) owedParts.push(`${s.stopped} stopped`);
  // A running batch cannot take a manual retry: queueRetryChunks refuses it and
  // the click used to look dead. Say why on hover instead of offering a button
  // that does nothing. The automatic second pass at batch finish still applies.
  const retryTip = isRunning
    ? 'Retry is unavailable while this batch is running. Failed chunks are retried automatically once it finishes; if one fails again, press Retry failed then.'
    : `Retry the ${owed} unfinished chunk${owed === 1 ? '' : 's'} (${owedParts.join(', ')}). They keep their original numbers, so this picks up where it left off.`;

  const totalChars = b.chunks.reduce((a, c) => a + (c.chars || 0), 0);
  const stateWord = suspended ? 'Paused'
    : b.status === 'partial' ? 'Incomplete'
    : b.status === 'done' ? 'Completed'
    : b.status === 'running' ? 'Running'
    : b.status === 'pending' ? 'Queued'
    : b.status === 'failed' ? 'Failed'
    : b.status === 'stopped' ? 'Stopped'
    : b.status === 'held' ? 'Excluded'
    : b.status;
  const stateClass = suspended ? 'suspended' : b.status;
  const created = Number(b.createdAt) || 0;
  const createdLabel = created ? formatBatchTime(created) : '';
  // v4.11.0: which voice this batch speaks with, always visible on the card.
  const bs = b.settings || {};
  const voiceName = bs.narratorName
    || (bs.narratorId && Narrators && Narrators.byId(bs.narratorId) ? Narrators.byId(bs.narratorId).name : '')
    || (bs.narratorModelId ? `Voice ${shortModelLabel(bs.narratorModelId)}` : '');
  const voiceTip = voiceName
    ? `Speaker: ${voiceName}${bs.narratorModelId ? ` (model ${bs.narratorModelId})` : ''}`
    : 'No speaker was recorded for this batch (queued by an older version)';
  const etaLabel = batchEtaLabel(b);
  const inSelect = selectModeBatches.has(b.id);
  const selIdx = inSelect ? selectedIndicesFor(b) : [];
  const selBar = inSelect ? `
    <div class="batch-selbar">
      <span class="batch-selcount">${selIdx.length} of ${b.chunks.length} selected</span>
      <button class="bf-btn" data-act="sel-all" data-bid="${b.id}" title="Tick every chunk">All</button>
      <button class="bf-btn" data-act="sel-none" data-bid="${b.id}" title="Untick everything">None</button>
      <button class="bf-btn" data-act="sel-failed" data-bid="${b.id}" title="Tick failed and stopped chunks">Unfinished</button>
      <span style="flex:1"></span>
      <button class="bf-btn" data-act="sel-copy" data-bid="${b.id}" title="Copy the ticked prompts, one per line"${selIdx.length ? '' : ' disabled'}>${ICON_COPY} Copy</button>
      <button class="bf-btn primary" data-act="sel-retry" data-bid="${b.id}" title="Run the ticked chunks again"${selIdx.length && !isRunning ? '' : ' disabled'}>${ICON_RETRY} Retry</button>
      <button class="bf-btn danger" data-act="sel-remove" data-bid="${b.id}" title="Remove the ticked chunks from this batch"${selIdx.length && !isRunning ? '' : ' disabled'}>${ICON_REMOVE} Remove</button>
    </div>` : '';
  const stuckable = isRunning || (s.generating || 0) > 0;

  // The number is the batch's identity now, not the word in front of it. "Batch
  // 1 — 8. Part 1" spent half the header repeating the queue's own vocabulary;
  // a badge reads faster and lets the prefix chip carry the only name that
  // matters. A batch imported under a custom name keeps that name instead.
  const numMatch = /^Batch\s+(\d+)$/i.exec(String(b.name || '').trim());
  const batchNum = numMatch ? numMatch[1] : '';
  const chipText = b.prefix || (batchNum ? '' : String(b.name || ''));
  const chipTip = b.prefix
    ? `Double-click to copy ${prefixFilenameForm(b.prefix)} — the prefix as it is saved`
    : escapeHtml(String(b.name || ''));

  // One quiet line, not five pills. The done/failed counts already live in
  // "3/6" and in the state word, so only the numbers that are NOT implied
  // (total chunks, characters, time) are spelled out, plus failures when there
  // are any — those are the ones that need acting on.
  const metaBits = [
    `<span class="bm" title="${escapeHtml(voiceTip)}">&#127908; ${escapeHtml(voiceName || 'Unknown speaker')}</span>`,
    `<span class="bm">${s.total} chunk${s.total === 1 ? '' : 's'}</span>`,
    `<span class="bm">${totalChars.toLocaleString()} chars</span>`
  ];
  if (s.failed) metaBits.push(`<span class="bm bad">${s.failed} failed</span>`);
  if (s.stopped) metaBits.push(`<span class="bm warn">${s.stopped} stopped</span>`);
  if (createdLabel) metaBits.push(`<span class="bm" title="Created ${escapeHtml(new Date(created).toLocaleString())}">${escapeHtml(createdLabel)}</span>`);

  // A batch that has not started has nothing to measure yet; the empty track was
  // one more line of furniture on every card in the list.
  const showProgress = pct > 0 || (b.status !== 'pending' && b.status !== 'held');

  const html = `
    <div class="batch-hdr">
      <span class="batch-caret">
        <svg viewBox="0 0 24 24" width="12" height="12" stroke="currentColor" stroke-width="2.5" fill="none" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"></polyline></svg>
      </span>
      <div class="batch-hdr-info">
        <div class="batch-hdr-top">
          ${batchNum ? `<span class="batch-num" title="Batch ${escapeHtml(batchNum)}">${escapeHtml(batchNum)}</span>` : ''}
          ${chipText ? `<span class="batch-prefix" data-prefix="${escapeHtml(b.prefix || '')}" title="${chipTip}">${escapeHtml(chipText)}</span>` : ''}
          <span class="batch-count${s.total && s.done === s.total ? ' full' : ''}" title="${s.done} of ${s.total} chunks generated">${s.done}/${s.total}</span>
          <span class="batch-tag tag-${stateClass}">${escapeHtml(stateWord)}</span>
          ${etaLabel ? `<span class="batch-eta" title="Based on the pace of the last finished chunks">${escapeHtml(etaLabel)}</span>` : ''}
        </div>
        <div class="batch-hdr-meta">${metaBits.join('<span class="bm-sep">·</span>')}</div>
      </div>
      <div class="batch-hdr-actions">${actions.join('')}</div>
    </div>
    ${showProgress ? `<div class="batch-prog">
      <div class="batch-pbar"><div class="batch-pfill ${fillClass}" style="width:${pct}%"></div></div>
      <span class="batch-pct ${pctClass}">${pct}%</span>
    </div>` : ''}
    ${b.collapsed ? '' : selBar}
    ${b.collapsed ? '' : `<div class="batch-chunks">${b.chunks.map((c) => renderBatchChunkRow(b, c)).join('')}</div>`}
    ${b.collapsed ? '' : `<div class="batch-footer">
      <div class="bf-group">
        ${owed > 0 ? `<button class="bf-btn primary" data-act="retry" data-bid="${b.id}" title="${escapeHtml(retryTip)}" aria-label="Retry ${owed} unfinished chunk${owed === 1 ? '' : 's'}"${isRunning ? ' disabled' : ''}>${ICON_RETRY} Retry failed</button>` : ''}
        ${stuckable ? `<button class="bf-btn" data-act="sweep" data-bid="${b.id}" title="Mark everything in flight or still pending in this batch as failed and reset the run. Use when a batch looks frozen. Retry failed then redoes those chunks." aria-label="Sweep stuck">${ICON_SWEEP} Sweep stuck</button>` : ''}
      </div>
      <div class="bf-group">
        <button class="bf-btn${inSelect ? ' primary' : ''}" data-act="select-toggle" data-bid="${b.id}" title="${inSelect ? 'Leave select mode' : 'Tick chunks to copy, retry or remove only those'}" aria-label="Select chunks">${ICON_SELECT} Select</button>
        <button class="bf-btn" data-act="copy-prompts" data-bid="${b.id}" title="${selIdx.length ? `Copy ${selIdx.length} selected prompt${selIdx.length === 1 ? '' : 's'}` : `Copy all ${b.chunks.length} prompts`}" aria-label="Copy prompts">${ICON_COPY} Copy</button>
        <button class="bf-btn" data-act="duplicate" data-bid="${b.id}" title="Duplicate this batch — same chunks and settings, added to the queue" aria-label="Duplicate batch">${ICON_DUPLICATE} Clone</button>
      </div>
    </div>`}
  `;

  // Preserve any open editor textarea across a status-driven repaint.
  const openKeys = new Set();
  card.querySelectorAll('[data-editing]').forEach((ta) => {
    openKeys.add(ta.dataset.editing);
    editingChunks.add(ta.dataset.editing);
  });

  card.innerHTML = html;

  openKeys.forEach((key) => {
    const host = card.querySelector(`[data-chunk-host="${key}"]`);
    if (host) {
      const idx = Number(key.split(':')[1]);
      const original = (b.chunks.find((c) => c.index === idx) || {}).text || '';
      const ta = document.createElement('textarea');
      ta.className = 'chunk-edit-area';
      ta.dataset.editing = key;
      ta.value = original;
      host.replaceWith(ta);
      ta.focus();
    }
  });
}

function renderBatchChunkRow(b, c) {
  const key = b.id + ':' + c.index;
  const editing = editingChunks.has(key);
  const preview = c.text.length > 150 ? c.text.slice(0, 150) + '…' : c.text;
  const label = b.prefix ? `Chunk ${c.index + 1} - ${b.prefix}` : `Chunk ${c.index + 1}`;
  const reviewing = !!(b.review && b.review.index === c.index);
  const badge = reviewing ? 'Waiting for you'
    : c.status === 'done' ? 'Generated'
    : c.status === 'failed' ? 'Failed'
    : c.status === 'stopped' ? 'Stopped'
    : c.status === 'generating' || c.status === 'downloading' ? 'Working'
    : 'Pending';
  const cls = reviewing ? 'deferred'
    : c.status === 'done' ? 'completed'
    : c.status === 'failed' ? 'failed'
    : c.status === 'generating' || c.status === 'downloading' ? 'generating' : 'pending';
  const over = c.chars > 500;
  // The character count earns its place only when it is about to matter:
  // fish.audio rejects anything over 500, and the splitters work to 420. The
  // count is always on the row — it is the one number that tells you whether a
  // line will survive the submit — and turns red once it is over the limit.
  // A running batch is being executed right now, so its chunks are locked.
  const locked = b.status === 'running';
  const dis = locked ? ' disabled' : '';

  if (editing) {
    return `<div class="bp-row bp-editing">
      <div class="bp-edit-head">
        <span class="bp-edit-label">${escapeHtml(label)} · max 500 characters</span>
      </div>
      <div data-chunk-host="${key}"></div>
      <div class="bp-actions bp-edit-actions">
        <button data-act="chunk-save" data-bid="${b.id}" data-index="${c.index}" title="Save changes" aria-label="Save changes">${ICON_SAVE}</button>
        <button data-act="chunk-cancel" data-bid="${b.id}" data-index="${c.index}" title="Cancel editing" aria-label="Cancel editing">${ICON_CANCEL}</button>
      </div>
    </div>`;
  }

  const inSelect = selectModeBatches.has(b.id);
  const ticked = inSelect && batchSelection(b.id).has(c.index);
  const charsTip = over
    ? `${c.chars} characters — over the 500 limit, fish.audio will reject this line`
    : `${c.chars} characters`;
  return `<div class="bp-row${ticked ? ' bp-selected' : ''}">
    ${inSelect ? `<input type="checkbox" class="bp-check" data-bid="${b.id}" data-index="${c.index}"${ticked ? ' checked' : ''} title="Shift-click to tick a range" aria-label="Select chunk ${c.index + 1}">` : ''}
    <span class="bp-num">${c.index + 1}.</span>
    <span class="bp-text" title="${escapeHtml(c.text)}">${escapeHtml(preview)}${c.error ? ` <span class="bp-err">— ${escapeHtml(c.error)}</span>` : ''}</span>
    <span class="bp-chars${over ? ' warn' : ''}" title="${escapeHtml(charsTip)}">${c.chars}</span>
    <span class="bp-status ${cls}">${badge}</span>
    <span class="bp-actions">
      <button data-act="chunk-copy" data-bid="${b.id}" data-index="${c.index}" title="Copy this prompt" aria-label="Copy chunk ${c.index + 1}">${ICON_COPY}</button>
      <button data-act="chunk-edit" data-bid="${b.id}" data-index="${c.index}" title="${locked ? 'Stop the batch first' : 'Edit this chunk'}" aria-label="Edit chunk ${c.index + 1}"${dis}>${ICON_EDIT}</button>
      <button data-act="chunk-retry" data-bid="${b.id}" data-index="${c.index}" title="Retry this chunk" aria-label="Retry chunk ${c.index + 1}"${dis}>${ICON_RETRY}</button>
      <button class="danger" data-act="chunk-remove" data-bid="${b.id}" data-index="${c.index}" title="${locked ? 'Stop the batch first' : 'Remove this chunk'}" aria-label="Remove chunk ${c.index + 1}"${dis}>${ICON_REMOVE}</button>
    </span>
  </div>`;
}

async function retryAllFailedChunks() {
  const targets = batches.filter((b) => {
    if (b.status === 'running') return false;
    const s = b.stats || {};
    return (s.failed || 0) + (s.stopped || 0) > 0;
  });

  if (!targets.length) {
    logEvent('info', 'run', 'Nothing to retry — no failed or stopped chunks');
    return;
  }

  let touched = 0;
  let chunks = 0;
  for (const b of targets) {
    const res = await qsend({ action: 'queueRetryChunks', batchId: b.id });
    if (res && res.ok) {
      touched++;
      chunks += res.count || 0;
    }
  }

  logEvent(touched ? 'success' : 'warn', 'run',
    touched
      ? `Retried ${chunks} chunk(s) across ${touched} batch(es)`
      : 'Retry Failed could not requeue anything',
    { batches: touched, chunks });
  refreshQueue();
}

async function stopRunningBatch() {
  const running = batches.find((b) => b.status === 'running');
  if (!running) {
    logEvent('info', 'run', 'Stop pressed but no batch is running');
    return;
  }

  await qsend({ action: 'queueStopBatch', batchId: running.id, reason: 'user' });
  pausedBatchIds.delete(running.id);
  refreshQueue();
}

async function toggleQueuePause() {
  const res = await qsend({ action: 'queueSetPaused', paused: !queuePaused });
  if (!res || !res.ok) {
    showToast('Could not update queue pause state', 'err');
    return;
  }
  queuePaused = !!res.paused;
  await refreshQueue();
  showToast(queuePaused ? 'Automatic queue progression paused' : 'Queue progression resumed');
}

function bindQueueEvents() {
  if (batchListEl && batchListEl.dataset.wired) return;
  if (!batchListEl) return;
  batchListEl.dataset.wired = '1';

  bindTrashEvents();

  batchListEl.addEventListener('click', async (e) => {
    // Row checkbox (select mode). Shift-click ticks or unticks the whole range
    // from the last clicked row, to the state of the row just clicked.
    const check = e.target.closest('input.bp-check');
    if (check) {
      e.stopPropagation();
      const bid = check.dataset.bid;
      const idx = Number(check.dataset.index);
      const set = batchSelection(bid);
      const on = check.checked;
      const anchor = selectAnchor.get(bid);
      if (e.shiftKey && typeof anchor === 'number') {
        const lo = Math.min(anchor, idx);
        const hi = Math.max(anchor, idx);
        for (let i = lo; i <= hi; i++) { if (on) set.add(i); else set.delete(i); }
      } else if (on) set.add(idx); else set.delete(idx);
      selectAnchor.set(bid, idx);
      renderQueueTab();
      return;
    }
    const btn = e.target.closest('button[data-act]');
    if (btn) {
      e.stopPropagation();
      const bid = btn.dataset.bid;
      const idx = Number(btn.dataset.index);
      switch (btn.dataset.act) {
        case 'run': {
          const res = await qsend({ action: 'queueRunNow', batchId: bid });
          if (!res.ok && res.reason === 'busy') {
            logEvent('warn', 'run', 'Cannot schedule this batch while another batch is active');
            showToast('This batch is already running or cannot be scheduled yet.', 'err');
          } else if (res && !res.ok) {
            showToast('Could not start this batch: ' + (res.reason || 'unknown reason'), 'err');
          }
          refreshQueue();
          break;
        }
        case 'exclude': {
          const res = await qsend({ action: 'queueHoldBatch', batchId: bid });
          if (!res || !res.ok) showToast('Could not exclude this batch: ' + ((res && res.reason) || 'unknown'), 'err');
          await refreshQueue();
          break;
        }
        case 'queue': {
          const res = await qsend({ action: 'queueRequeueBatch', batchId: bid, position: 'back' });
          if (!res || !res.ok) showToast('Could not queue this batch: ' + ((res && res.reason) || 'unknown'), 'err');
          await refreshQueue();
          break;
        }
        case 'stop':
          await qsend({ action: 'queueStopBatch', batchId: bid, reason: 'user' });
          pausedBatchIds.delete(bid);
          refreshQueue();
          break;
        case 'pause': {
          if (await sendToPage('pauseAutomation')) {
            pausedBatchIds.add(bid);
            renderQueueTab();
          }
          break;
        }
        case 'resume': {
          // Ask the worker rather than the page. A batch suspended because the
          // panel was closed carries a worker-side flag, and resuming the page
          // alone would leave that flag set so the next heartbeat suspends it again.
          const res = await qsend({ action: 'queueResumeBatch', batchId: bid });
          if (res && res.ok) {
            pausedBatchIds.delete(bid);
          } else if (await sendToPage('resumeAutomation')) {
            pausedBatchIds.delete(bid);
          }
          refreshQueue();
          break;
        }
        case 'remove':
          await qsend({ action: 'queueTrashBatch', batchId: bid });
          refreshQueue();
          break;
        case 'retry': {
          // The worker refuses a running batch too; bail here so a click that
          // lands during a status change never looks like it did something.
          const b = batches.find((x) => x.id === bid);
          if (!b || b.status === 'running') break;
          await qsend({ action: 'queueRetryChunks', batchId: bid });
          refreshQueue();
          break;
        }
        case 'duplicate': {
          const res = await qsend({ action: 'queueDuplicateBatch', batchId: bid });
          if (!res || !res.ok) {
            logEvent('warn', 'input', 'Could not duplicate: ' + ((res && res.reason) || 'unknown'));
          }
          refreshQueue();
          break;
        }
        case 'select-toggle': {
          if (selectModeBatches.has(bid)) {
            selectModeBatches.delete(bid);
            clearBatchSelection(bid);
          } else {
            selectModeBatches.add(bid);
            // Like TurboFlow: entering select mode pre-ticks what is unfinished.
            const b = batches.find((x) => x.id === bid);
            const set = batchSelection(bid);
            set.clear();
            if (b) for (const c of b.chunks) if (c.status === 'failed' || c.status === 'stopped' || c.status === 'deferred') set.add(c.index);
            if (b && b.collapsed) {
              b.collapsed = false;
              qsend({ action: 'queueSetCollapsed', batchId: bid, collapsed: false });
            }
          }
          renderQueueTab();
          break;
        }
        case 'copy-prompts': {
          const b = batches.find((x) => x.id === bid);
          if (!b) break;
          const useSel = selectModeBatches.has(bid) && selectedIndicesFor(b).length > 0;
          await copyBatchPrompts(b, useSel);
          break;
        }
        case 'sel-all':
        case 'sel-none':
        case 'sel-failed': {
          const b = batches.find((x) => x.id === bid);
          if (!b) break;
          const set = batchSelection(bid);
          set.clear();
          if (btn.dataset.act === 'sel-all') for (const c of b.chunks) set.add(c.index);
          if (btn.dataset.act === 'sel-failed') for (const c of b.chunks) if (c.status === 'failed' || c.status === 'stopped' || c.status === 'deferred') set.add(c.index);
          renderQueueTab();
          break;
        }
        case 'sel-copy': {
          const b = batches.find((x) => x.id === bid);
          if (b) await copyBatchPrompts(b, true);
          break;
        }
        case 'sel-retry': {
          const b = batches.find((x) => x.id === bid);
          if (!b || b.status === 'running') break;
          const list = selectedIndicesFor(b);
          if (!list.length) break;
          const res = await qsend({ action: 'queueRetryChunks', batchId: bid, indices: list });
          if (res && res.ok) showToast(`Requeued ${res.count} chunk${res.count === 1 ? '' : 's'}`);
          else showToast('Retry failed: ' + ((res && res.reason) || 'unknown'), 'err');
          refreshQueue();
          break;
        }
        case 'sel-remove': {
          const b = batches.find((x) => x.id === bid);
          if (!b || b.status === 'running') break;
          const list = selectedIndicesFor(b);
          if (!list.length) break;
          if (!confirm(`Remove ${list.length} chunk(s) from "${b.name}"?\n\nThe rest are renumbered.`)) break;
          const res = await qsend({ action: 'queueRemoveChunks', batchId: bid, indices: list });
          if (res && res.ok) {
            clearBatchSelection(bid);
            showToast(`Removed ${res.count} chunk${res.count === 1 ? '' : 's'}`);
          } else {
            showToast('Not removed: ' + ((res && res.reason) || 'unknown'), 'err');
          }
          refreshQueue();
          break;
        }
        case 'sweep':
          await sweepStuck(bid);
          break;
        case 'chunk-copy': {
          const b = batches.find((x) => x.id === bid);
          const c = b && b.chunks.find((x) => x.index === idx);
          if (!c) break;
          const ok = await copyText(c.text || '');
          showToast(ok ? `Copied chunk ${idx + 1}` : 'Could not reach the clipboard', ok ? 'ok' : 'err');
          break;
        }
        case 'chunk-edit': {
          const b = batches.find((x) => x.id === bid);
          if (b && b.status === 'running') return;
          editingChunks.add(bid + ':' + idx);
          renderQueueTab();
          break;
        }
        case 'chunk-cancel': {
          editingChunks.delete(bid + ':' + idx);
          renderQueueTab();
          break;
        }
        case 'chunk-save': {
          const key = bid + ':' + idx;
          const ta = batchListEl.querySelector(`[data-editing="${key}"]`);
          const text = ta ? ta.value : '';
          const res = await qsend({ action: 'queueEditChunk', batchId: bid, index: idx, text });
          if (!res.ok) {
            logEvent('error', 'input', 'Chunk edit refused: ' + (res.reason || 'unknown'));
            if (res.reason === 'too long') {
              showError(`That chunk is ${res.chars} characters. fish.audio refuses anything over 500.`);
            }
          }
          editingChunks.delete(key);
          refreshQueue();
          break;
        }
        case 'chunk-retry': {
          const b = batches.find((x) => x.id === bid);
          if (b && b.status === 'running') return;
          await qsend({ action: 'queueRetryChunks', batchId: bid, indices: [idx] });
          refreshQueue();
          break;
        }
        case 'chunk-remove': {
          const b = batches.find((x) => x.id === bid);
          if (b && b.status === 'running') return;
          const res = await qsend({ action: 'queueRemoveChunk', batchId: bid, index: idx });
          if (res && res.ok) clearBatchSelection(bid);
          if (!res.ok) logEvent('warn', 'input', 'Chunk not removed: ' + (res.reason || 'unknown'));
          refreshQueue();
          break;
        }
      }
      return;
    }

    // Click anywhere else on the header toggles collapse.
    const hdr = e.target.closest('.batch-hdr');
    if (!hdr) return;
    const card = hdr.closest('.batch-card');
    if (!card) return;
    const bid = card.dataset.bid;
    const b = batches.find((x) => x.id === bid);
    if (!b) return;

    const toggle = () => {
      b.collapsed = !b.collapsed;
      renderQueueTab();
      qsend({ action: 'queueSetCollapsed', batchId: bid, collapsed: b.collapsed });
    };

    // The prefix is also the double-click-to-copy target. A double-click is
    // really two clicks, so collapsing on the first one would flip the card
    // open and then shut again: two repaints and two worker writes for nothing,
    // and the card would visibly twitch. So a click on the prefix waits to find
    // out whether a second one is coming, and only collapses if it is not.
    if (e.target.closest('.batch-prefix')) {
      if (prefixClickTimer) clearTimeout(prefixClickTimer);
      prefixClickTimer = setTimeout(() => {
        prefixClickTimer = null;
        toggle();
      }, PREFIX_DBLCLICK_MS);
      return;
    }

    toggle();
  });

  // user-select:none in the stylesheet already stops the blue highlight, but a
  // drag that STARTS on the prefix and travels over the batch name would still
  // select that text. Killing the gesture at mousedown closes that gap. This has
  // to be mousedown, not click: by click time the selection has already begun.
  batchListEl.addEventListener('mousedown', (e) => {
    if (e.target.closest('.batch-prefix')) e.preventDefault();
  });

  // Double-click on a prefix copies it and cancels the pending single-click
  // collapse, so a double-click never changes the card's open state.
  batchListEl.addEventListener('dblclick', (e) => {
    const prefixEl = e.target.closest('.batch-prefix');
    if (!prefixEl) return;
    e.preventDefault();
    e.stopPropagation();
    if (prefixClickTimer) { clearTimeout(prefixClickTimer); prefixClickTimer = null; }
    copyBatchPrefix(prefixEl.dataset.prefix || prefixEl.textContent.trim(), prefixEl);
  });

  if (trashFinishedBatchesBtn) {
    trashFinishedBatchesBtn.addEventListener('click', async () => {
      const res = await qsend({ action: 'queueTrashFinished' });
      if (res && res.count) {
        logEvent('warn', 'input', `Trashed ${res.count} finished batch(es)`, { count: res.count });
        setTrashOpen(true);
      } else {
        logEvent('info', 'run', 'Nothing to trash — no finished batches in the queue');
      }
      refreshQueue();
    });
  }

  if (trashToggleBtn) {
    trashToggleBtn.addEventListener('click', () => setTrashOpen(!trashOpen));
  }

  if (emptyTrashBtn) {
    emptyTrashBtn.addEventListener('click', async () => {
      if (!trashBatches.length) return;
      if (!confirm(`Delete ${trashBatches.length} batch(es) from the trash for good?\n\nThis cannot be undone.`)) return;
      const res = await qsend({ action: 'queueEmptyTrash' });
      if (res && res.ok) logEvent('warn', 'input', `Emptied the trash (${res.count})`, { count: res.count });
      refreshQueue();
    });
  }

  if (batchSearchEl && !batchSearchEl.dataset.wired) {
    batchSearchEl.dataset.wired = '1';
    batchSearchEl.addEventListener('input', () => renderQueueTab());
  }

  if (globalRetryFailedBtn && !globalRetryFailedBtn.dataset.wired) {
    globalRetryFailedBtn.dataset.wired = '1';
    globalRetryFailedBtn.addEventListener('click', retryAllFailedChunks);
  }

  if (globalStopBtn && !globalStopBtn.dataset.wired) {
    globalStopBtn.dataset.wired = '1';
    globalStopBtn.addEventListener('click', stopRunningBatch);
  }

  if (queuePauseToggleBtn && !queuePauseToggleBtn.dataset.wired) {
    queuePauseToggleBtn.dataset.wired = '1';
    queuePauseToggleBtn.addEventListener('click', toggleQueuePause);
  }

  // v4.11.0: Sweep Stuck and the More menu (export / import / copy all).
  const sweepBtn = document.getElementById('globalSweepStuckBtn');
  if (sweepBtn && !sweepBtn.dataset.wired) {
    sweepBtn.dataset.wired = '1';
    sweepBtn.addEventListener('click', () => sweepStuck(null));
  }
  const moreBtn = document.getElementById('queueMoreBtn');
  const moreMenu = document.getElementById('queueMoreMenu');
  if (moreBtn && moreMenu && !moreBtn.dataset.wired) {
    moreBtn.dataset.wired = '1';
    moreBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      moreMenu.hidden = !moreMenu.hidden;
    });
    moreMenu.addEventListener('click', () => { moreMenu.hidden = true; });
    document.addEventListener('click', (e) => {
      if (!moreMenu.hidden && !e.target.closest('.queue-more-wrap')) moreMenu.hidden = true;
    });
    const importInput = document.getElementById('queueImportInput');
    const on = (id, fn) => { const el = document.getElementById(id); if (el) el.addEventListener('click', fn); };
    on('queueExportBtn', exportQueueToFile);
    on('queueImportBtn', () => { if (importInput) { importInput.value = ''; importInput.click(); } });
    if (importInput) importInput.addEventListener('change', () => importQueueFromFile(importInput.files && importInput.files[0]));
    on('queueCopyAllBtn', async () => {
      const texts = [];
      const ordered = batches.slice().sort((a, b) => (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0));
      for (const b of ordered) for (const c of b.chunks) {
        const t = String(c.text || '').replace(/\s*\n+\s*/g, ' ').trim();
        if (t) texts.push(t);
      }
      if (!texts.length) { showToast('The queue has no text to copy', 'err'); return; }
      const ok = await copyText(texts.join('\n'));
      showToast(ok ? `Copied ${texts.length} prompts from ${ordered.length} batch${ordered.length === 1 ? '' : 'es'}` : 'Could not reach the clipboard', ok ? 'ok' : 'err');
    });
  }
}

// The trash panel is a sibling of #batchList, not a child, so the queue's delegated
// click handler never sees its buttons. It gets its own delegation rather than
// being moved inside the list, because a trashed batch must not render as a queue
// card and be mistaken for work that is still owed.
function bindTrashEvents() {
  if (!trashListEl || trashListEl.dataset.wired) return;
  trashListEl.dataset.wired = '1';

  trashListEl.addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-act]');
    if (!btn) return;
    e.stopPropagation();
    const tid = btn.dataset.tid;

    if (btn.dataset.act === 'trash-restore') {
      const res = await qsend({ action: 'queueRestoreBatch', trashId: tid });
      if (!res || !res.ok) {
        logEvent('warn', 'input', 'Could not restore: ' + ((res && res.reason) || 'unknown'));
      } else if (res.status === 'pending') {
        logEvent('info', 'run', 'Restored a batch that still had work; it is back in the queue');
      } else {
        logEvent('info', 'run', 'Restored a finished batch');
      }
      refreshQueue();
      return;
    }

    if (btn.dataset.act === 'trash-delete') {
      const row = btn.closest('.trash-row');
      const name = row && row.querySelector('.trash-name') ? row.querySelector('.trash-name').textContent.trim() : 'this batch';
      if (!confirm(`Delete "${name}" for good?\n\nThis cannot be undone.`)) return;
      const res = await qsend({ action: 'queueDeleteForever', trashId: tid });
      if (!res || !res.ok) {
        logEvent('warn', 'input', 'Could not delete: ' + ((res && res.reason) || 'unknown'));
      }
      refreshQueue();
    }
  });
}

function setTrashOpen(open) {
  trashOpen = !!open;
  if (trashToggleBtn) trashToggleBtn.setAttribute('aria-expanded', trashOpen ? 'true' : 'false');
  if (trashPanelEl) trashPanelEl.hidden = !trashOpen;
  if (trashOpen) refreshTrash();
}

// The worker owns the bin and sweeps anything past 48 hours on read, so this is a
// straight fetch and render rather than any local filtering.
async function refreshTrash() {
  if (!trashListEl) return;
  const res = await qsend({ action: 'queueGetTrash' });
  trashBatches = res && res.ok && Array.isArray(res.batches) ? res.batches : [];
  renderTrash();
}

function timeAgo(ts) {
  const mins = Math.max(0, Math.round((Date.now() - Number(ts || 0)) / 60000));
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.round(mins / 60);
  if (hours < 48) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

function renderTrash() {
  const n = trashBatches.length;
  if (trashBadgeEl) {
    trashBadgeEl.hidden = n === 0;
    trashBadgeEl.textContent = String(n);
  }
  if (trashCountEl) trashCountEl.textContent = String(n);
  if (emptyTrashBtn) emptyTrashBtn.disabled = n === 0;

  if (!trashOpen) return;
  if (!trashListEl) return;

  if (n === 0) {
    trashListEl.innerHTML = '<div class="trash-empty">Nothing in the trash.</div>';
    return;
  }

  trashListEl.innerHTML = trashBatches.map((b) => {
    const s = b.stats || { total: (b.chunks || []).length, done: 0, failed: 0, stopped: 0 };
    const bits = [`${s.done || 0}/${s.total} done`];
    if (s.failed) bits.push(`${s.failed} failed`);
    if (s.stopped) bits.push(`${s.stopped} stopped`);
    return `<div class="trash-row" data-tid="${escapeHtml(b.id)}">
      <div class="trash-info">
        <div class="trash-name">${escapeHtml(b.name)}${b.prefix ? ` — ${escapeHtml(b.prefix)}` : ''}</div>
        <div class="trash-meta">${escapeHtml(bits.join(' · '))} · ${escapeHtml(timeAgo(b.trashedAt))}</div>
      </div>
      <div class="trash-actions">
        <button class="icon-sq primary" data-act="trash-restore" data-tid="${escapeHtml(b.id)}"
          title="Put this batch back in the queue, in its original position" aria-label="Restore ${escapeHtml(b.name)}">${ICON_RESTORE}</button>
        <button class="icon-sq danger" data-act="trash-delete" data-tid="${escapeHtml(b.id)}"
          title="Delete this batch for good" aria-label="Delete ${escapeHtml(b.name)}">${ICON_TRASH}</button>
      </div>
    </div>`;
  }).join('');
}

// The sort button always states the order currently on screen, not the one a
// click would switch to. With three modes the tooltip names the next one, so a
// second click is never a guess.
function applyQueueSortButton() {
  if (!queueSortBtn) return;
  const i = Math.max(0, QUEUE_SORT_ORDERS.indexOf(queueSortOrder));
  const next = QUEUE_SORT_ORDERS[(i + 1) % QUEUE_SORT_ORDERS.length];
  queueSortBtn.textContent = QUEUE_SORT_LABELS[queueSortOrder] || QUEUE_SORT_LABELS.newest;
  queueSortBtn.title = `${QUEUE_SORT_TIPS[queueSortOrder] || QUEUE_SORT_TIPS.newest} — click for ${QUEUE_SORT_LABELS[next].toLowerCase()}`;
}

function setupBatchesTab() {
  if (mainTabBatchesBtn && !mainTabBatchesBtn.dataset.wired) {
    mainTabBatchesBtn.dataset.wired = '1';
    mainTabBatchesBtn.addEventListener('click', () => switchMainTab('batches'));
  }
  if (queueSortBtn && !queueSortBtn.dataset.wired) {
    queueSortBtn.dataset.wired = '1';
    chrome.storage.local.get(['queueSortOrder', 'faaQueueSortDefault'], (res) => {
      // Newest first is the default. A stored 'oldest' from an older build is the
      // old default rather than a deliberate choice, so the first boot after this
      // version flips it once; from then on the toggle is left alone.
      if (res.faaQueueSortDefault !== true) {
        queueSortOrder = 'newest';
        chrome.storage.local.set({ faaQueueSortDefault: true, queueSortOrder });
      } else {
        queueSortOrder = QUEUE_SORT_ORDERS.includes(res.queueSortOrder) ? res.queueSortOrder : 'newest';
      }
      applyQueueSortButton();
      renderQueueTab();
    });
    queueSortBtn.addEventListener('click', () => {
      const i = Math.max(0, QUEUE_SORT_ORDERS.indexOf(queueSortOrder));
      queueSortOrder = QUEUE_SORT_ORDERS[(i + 1) % QUEUE_SORT_ORDERS.length];
      chrome.storage.local.set({ queueSortOrder });
      applyQueueSortButton();
      renderQueueTab();
      logEvent('info', 'toggle', queueSortOrder === 'name'
        ? 'Queue sorted by name'
        : `Queue sorted ${queueSortOrder} first`);
    });
  }
  bindQueueEvents();
}

// Start is the circular icon button now. Only the Add to Queue tooltip changes
// with how much work is already waiting.
function updateSubmitButton() {
  if (!addQueueBtn) return;
  const waiting = batches.filter((b) => b.status === 'pending').length;
  addQueueBtn.title = waiting
    ? `${waiting} batch(es) already queued — this one runs after them`
    : 'Add this batch to the queue without starting it';
}

// Collect every problem with this submission and show them together, so it is
// never three dialogs in a row. Nothing here hard-blocks.
async function collectSubmitWarnings() {
  const warnings = [];
  const chunks = scriptChunks;

  // 1. Over-length chunks. Smart Chapter Split and Cut List Lines both cap at 420,
  //    so this can only bite in 3-Blank-Lines mode, but it is a guaranteed failure
  //    on fish.audio.
  const over = chunks.filter((c) => c.length > 500);
  if (over.length) {
    const longest = Math.max(...over.map((c) => c.length));
    const many = over.length > 1;
    warnings.push([
      `${over.length} chunk${many ? 's are' : ' is'} over 500 characters (longest ${longest})`,
      `fish.audio rejects anything longer, so ${many ? 'they' : 'it'} will fail`
    ]);
  }

  // 2. Blank prefix, but only when it would actually change the filenames.
  const namingMode = fileNamingModeSelect ? fileNamingModeSelect.value : 'custom';
  const renameOn = renameToggle ? renameToggle.checked : false;
  if (renameOn && namingMode === 'custom' && !currentPrefixLabel()) {
    warnings.push([
      'Prefix is blank',
      'Downloads will be named 001.wav with no chapter name'
    ]);
  }

  return warnings;
}

function showSubmitWarningDialog(warnings, opts = {}) {
  return new Promise((resolve) => {
    const danger = !!opts.danger;
    const title = opts.title || 'Ready to submit?';
    const accent = danger ? '#ff6961' : 'var(--color-warning)';
    const overlay = document.createElement('div');
    overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.65);display:flex;align-items:center;justify-content:center;z-index:9999;padding:16px;';
    const box = document.createElement('div');
    box.style.cssText = `background:#1c1c1e;border:1px solid ${danger ? 'rgba(255,69,58,0.5)' : 'rgba(255,214,10,0.4)'};border-radius:12px;padding:14px;max-width:100%;width:100%;box-shadow:0 10px 40px rgba(0,0,0,0.6);`;
    box.innerHTML = `
      <div style="display:flex;align-items:center;gap:7px;margin-bottom:9px;">
        <span style="color:${accent};font-size:15px;">&#9888;</span>
        <span style="font-size:13px;font-weight:600;color:var(--text-main);">${escapeHtml(title)}</span>
      </div>
      <div style="font-size:11.5px;color:var(--text-secondary);line-height:1.6;">
        ${warnings.map((w, i) => {
          // A warning may be one line or a short block. Each line gets its own
          // marker row, so the eye lands on the number instead of on a paragraph.
          const lines = Array.isArray(w) ? w : [w];
          const edge = danger && i === 0 ? 'rgba(255,69,58,0.6)' : 'rgba(255,214,10,0.5)';
          return lines
            .map((line) => `<div style="margin-bottom:6px;padding-left:9px;border-left:2px solid ${edge};">${escapeHtml(line)}</div>`)
            .join('');
        }).join('')}
      </div>
      <div style="display:flex;gap:7px;margin-top:13px;">
        <button id="swGoBack" style="flex:1;padding:8px;border-radius:8px;border:1px solid var(--border-color);background:transparent;color:var(--text-main);cursor:pointer;font-family:inherit;font-size:12px;">Go Back</button>
        <button id="swContinue" style="flex:1;padding:8px;border-radius:8px;border:1px solid ${accent};background:transparent;color:${accent};cursor:pointer;font-family:inherit;font-size:12px;font-weight:600;">Proceed</button>
      </div>`;
    overlay.appendChild(box);
    document.body.appendChild(overlay);

    const done = (val) => { overlay.remove(); resolve(val); };
    box.querySelector('#swGoBack').addEventListener('click', () => done(false));
    box.querySelector('#swContinue').addEventListener('click', () => done(true));
    box.querySelector('#swGoBack').focus();
  });
}

// The session token lives in the fish.audio page's localStorage. The panel is a
// different origin, so it must be fetched through the content script.
async function readSessionCredentials() {
  try {
    const tabs = await chrome.tabs.query({ url: FISH_TTS_QUERY });
    const t = tabs && tabs[0];
    if (!t || typeof t.id !== 'number') return { token: null, teamId: null };
    const res = await chrome.tabs.sendMessage(t.id, { action: 'getSessionCredentials' });
    return { token: (res && res.token) || null, teamId: (res && res.teamId) || null };
  } catch (e) {
    return { token: null, teamId: null };
  }
}

/* ==========================================================================
   NARRATOR (v4.9.8)
   A batch renders in exactly one fish.audio voice, so the panel records which
   one and checks it against the page before anything is queued. The check reads
   only the tab URL's modelId: taskId, version and any other tail params ride
   along without changing the voice, so comparing whole URLs would call a
   correct page wrong the moment fish.audio adds a param.
   ========================================================================== */
function currentNarrator() {
  return Narrators ? Narrators.byId(selectedNarratorId) : null;
}

// The voice list is the same floating listbox the selects use (see ANIMATED
// DROPDOWNS below). Describing it as a dd object lets the shared positioning,
// outside-click and scroll-reposition code treat it like any other dropdown
// instead of maintaining a second, differently-behaved panel.
const narratorDd = {
  trigger: narratorBtn,
  wrap: narratorBtn,
  panel: narratorMenuEl,
  minWidth: 196,
  open: false,
  closeTimer: 0,
  onClose: () => {
    if (narratorMenuEl) narratorMenuEl.setAttribute('aria-hidden', 'true');
  }
};

function openNarratorPanel() {
  if (!narratorMenuEl || !narratorBtn) return;
  // Only one listbox at a time, whichever kind it is.
  if (ffDdCurrent && ffDdCurrent !== narratorDd) ffDdClose(ffDdCurrent);

  renderNarratorControl();

  narratorDd.open = true;
  ffDdCurrent = narratorDd;

  // The list reads at the size of the control it belongs to, like the selects.
  narratorMenuEl.style.fontSize = window.getComputedStyle(narratorBtn).fontSize;
  narratorMenuEl.style.display = 'block';
  narratorMenuEl.scrollTop = 0;
  narratorMenuEl.classList.remove('is-open');
  narratorMenuEl.setAttribute('aria-hidden', 'false');

  ffDdPosition(narratorDd);
  if (!narratorDd.open) return;   // ffDdPosition closes a control with no box

  narratorBtn.classList.add('is-open');
  narratorBtn.setAttribute('aria-expanded', 'true');

  requestAnimationFrame(() => {
    if (!narratorDd.open) return;
    narratorMenuEl.classList.add('is-open');
    const focusTarget = narratorMenuEl.querySelector('.ff-dd-option[aria-selected="true"]')
      || narratorMenuEl.querySelector('.ff-dd-option');
    if (focusTarget) focusTarget.focus({ preventScroll: true });
  });
}

function closeNarratorPanel(focusTrigger) {
  if (!narratorDd.open) return;
  narratorDd.open = false;
  if (ffDdCurrent === narratorDd) ffDdCurrent = null;

  narratorMenuEl.classList.remove('is-open');
  narratorBtn.classList.remove('is-open');
  narratorBtn.setAttribute('aria-expanded', 'false');
  narratorMenuEl.setAttribute('aria-hidden', 'true');

  clearTimeout(narratorDd.closeTimer);
  narratorDd.closeTimer = setTimeout(() => {
    if (!narratorDd.open) narratorMenuEl.style.display = 'none';
  }, FF_DD_CLOSE_MS);

  if (focusTrigger) narratorBtn.focus({ preventScroll: true });
}

function setNarratorMenuOpen(open) {
  if (!narratorMenuEl || !narratorBtn) return;
  const willOpen = open === undefined ? !narratorDd.open : !!open;
  if (willOpen) openNarratorPanel(); else closeNarratorPanel();
}

function renderNarratorControl() {
  if (!Narrators) return;
  const current = currentNarrator() || Narrators.byId(Narrators.DEFAULT_ID);
  if (narratorNameEl) narratorNameEl.textContent = current ? current.name : 'No narrator';
  if (narratorBtn) {
    // The row has no paragraph under it, so the whole hint lives here.
    const voiceHint = 'Checked against the voice selected on fish.audio when you start a batch.';
    narratorBtn.title = current
      ? `${current.name} — the voice this batch renders in. ${voiceHint}`
      : `The voice this batch renders in. ${voiceHint}`;
  }
  if (narratorAvatarEl) {
    if (current && current.icon) {
      narratorAvatarEl.src = current.icon;
      narratorAvatarEl.classList.remove('blank');
      narratorAvatarEl.alt = current.name;
    } else {
      narratorAvatarEl.removeAttribute('src');
      narratorAvatarEl.classList.add('blank');
      narratorAvatarEl.alt = '';
    }
  }
  if (!narratorMenuEl) return;
  // The selected voice is always listed, even when this build does not know it:
  // that is the "model:<id>" row a Proceeded mismatch leaves behind, and hiding it
  // would leave the button showing a voice the list claims is not selected.
  const rows = Narrators.list.slice();
  if (current && !rows.some((n) => n.id === current.id)) rows.push(current);
  narratorMenuEl.innerHTML = rows.map((n, i) => {
    const on = !!current && n.id === current.id;
    // Same row shape as every other dropdown (.ff-dd-option), plus the avatar a
    // voice needs. --ff-i is the row's stagger step; the stylesheet delays by it.
    return `
    <button type="button" class="ff-dd-option narrator-option${on ? ' selected' : ''}" role="option"
      style="--ff-i: ${Math.min(i, FF_DD_STAGGER_CAP)}"
      aria-selected="${on ? 'true' : 'false'}" data-nid="${escapeHtml(n.id)}" title="${escapeHtml(n.name)}">
      ${n.icon
        ? `<img class="narrator-avatar" src="${escapeHtml(n.icon)}" alt="">`
        : '<span class="narrator-avatar blank"></span>'}
      <span class="ff-dd-option-label">${escapeHtml(n.name)}</span>
      ${on ? FF_DD_CHECK_SVG : ''}
    </button>`;
  }).join('');
}

function setSelectedNarrator(id, opts) {
  const o = opts || {};
  if (!Narrators) return;
  const next = Narrators.byId(id);
  if (!next) return;
  selectedNarratorId = id;
  chrome.storage.local.set({ narratorId: id });
  renderNarratorControl();
  if (o.log !== false) logEvent('info', 'toggle', `Narrator set to ${next.name}`);
}

// Which voice the fish.audio page actually has loaded, taking the tab the batch
// would target: the active fish.audio tab, else the first one open.
async function readPageNarrator() {
  let tab = null;
  try {
    const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (active && active.url && isTtsTabUrl(active.url)) tab = active;
  } catch (e) { tab = null; }
  if (!tab) {
    try {
      const tabs = await chrome.tabs.query({ url: FISH_TTS_QUERY });
      tab = (tabs && tabs[0]) || null;
    } catch (e) { tab = null; }
  }
  if (!tab || !tab.url) return { tab: null, modelId: '', narrator: null };
  const modelId = Narrators ? Narrators.modelIdFromUrl(tab.url) : '';
  return { tab, modelId, narrator: modelId ? Narrators.narratorFor(modelId) : null };
}

// A wrong voice is the most expensive mistake this panel can make: every chunk
// renders in the wrong voice and the whole batch has to be generated again. So it
// refuses outright instead of warning in passing. There is no "proceed anyway":
// the batch only runs on a page carrying its modelId (or when OTHER is chosen).
// Resolves 'back' or 'open' (navigate the tab to the batch voice's own page).
function showNarratorMismatchDialog(chosen, pageNarrator, verdict) {
  return new Promise((resolve) => {
    const noModel = verdict.reason === 'no-model';
    const pageName = noModel
      ? 'No voice in the address (plain text-to-speech page)'
      : (pageNarrator
        ? pageNarrator.name
        : `Unknown voice (${Narrators ? Narrators.shortModelId(verdict.pageModelId) : 'unknown'})`);
    const avatarFor = (n) => (n && n.icon)
      ? `<img src="${escapeHtml(n.icon)}" alt="" style="width:30px;height:30px;border-radius:50%;object-fit:cover;flex:0 0 auto;">`
      : '<span style="width:30px;height:30px;border-radius:50%;background:linear-gradient(135deg,#3a3a3c,#1c1c1e);flex:0 0 auto;"></span>';
    const voiceRow = (n, name, accent, why) => `
      <div style="display:flex;align-items:center;gap:9px;padding:7px 9px;border-radius:9px;background:rgba(0,0,0,0.28);border:1px solid ${accent};">
        ${avatarFor(n)}
        <span style="display:flex;flex-direction:column;min-width:0;">
          <span style="font-size:9.5px;color:var(--text-secondary);text-transform:uppercase;letter-spacing:0.04em;">${escapeHtml(why)}</span>
          <span style="font-size:12px;color:var(--text-main);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(name)}</span>
        </span>
      </div>`;

    const overlay = document.createElement('div');
    overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.65);display:flex;align-items:center;justify-content:center;z-index:9999;padding:16px;';
    const box = document.createElement('div');
    box.style.cssText = 'background:#1c1c1e;border:1px solid rgba(255,69,58,0.5);border-radius:12px;padding:14px;max-width:100%;width:100%;box-shadow:0 10px 40px rgba(0,0,0,0.6);';
    box.innerHTML = `
      <div style="display:flex;align-items:center;gap:7px;margin-bottom:9px;">
        <span style="color:#ff6961;font-size:15px;">&#9888;</span>
        <span style="font-size:13px;font-weight:600;color:var(--text-main);">Wrong voice page on fish.audio</span>
      </div>
      <div style="font-size:11.5px;color:var(--text-secondary);line-height:1.6;margin-bottom:10px;">
        ${noModel
          ? 'The fish.audio tab is on the plain text-to-speech page, which has no voice in its address.'
          : 'The fish.audio tab has a different voice loaded than this batch.'}
        Generating there would render every chunk in the wrong voice, so this batch is blocked.
      </div>
      <div style="display:flex;flex-direction:column;gap:6px;">
        ${voiceRow(chosen, chosen.name, 'rgba(255,69,58,0.45)', 'This batch needs')}
        ${voiceRow(noModel ? null : pageNarrator, pageName, 'rgba(255,159,10,0.45)', 'On fish.audio now')}
      </div>
      <div style="font-size:10.5px;color:var(--text-secondary);line-height:1.5;margin-top:9px;word-break:break-all;">
        The page address must contain
        <strong style="color:var(--text-main);">?modelId=${escapeHtml(chosen.modelId)}</strong>.
        Pick <strong style="color:var(--text-main);">OTHER</strong> in the Narrator dropdown to skip this check for a voice that is not listed.
      </div>
      <div style="display:flex;gap:7px;margin-top:13px;">
        <button id="nmGoBack" style="flex:1;padding:8px;border-radius:8px;border:1px solid var(--border-color);background:transparent;color:var(--text-main);cursor:pointer;font-family:inherit;font-size:12px;">Go Back</button>
        <button id="nmOpen" style="flex:1.4;padding:8px;border-radius:8px;border:1px solid rgba(52,199,89,0.6);background:transparent;color:#34c759;cursor:pointer;font-family:inherit;font-size:12px;font-weight:600;">Open ${escapeHtml(chosen.name)}</button>
      </div>`;
    overlay.appendChild(box);
    document.body.appendChild(overlay);

    const done = (val) => { overlay.remove(); resolve(val); };
    box.querySelector('#nmGoBack').addEventListener('click', () => done('back'));
    box.querySelector('#nmOpen').addEventListener('click', () => done('open'));
    box.querySelector('#nmGoBack').focus();
  });
}

function currentBatchSettings() {
  const narrator = currentNarrator();
  return {
    splitMode,
    // Which voice this batch belongs to. Stored on the batch, not only globally,
    // so a queued or cloned batch keeps its own narrator.
    narratorId: narrator ? narrator.id : null,
    narratorName: narrator ? narrator.name : '',
    narratorModelId: narrator ? narrator.modelId : '',
    autoTagAll: autoTagAllToggle ? autoTagAllToggle.checked : true,
    trimSilence: trimSilenceToggle ? trimSilenceToggle.checked : true,
    downloadFilter: (document.getElementById('downloadFilterMode') || {}).value || 'cleanOnly',
    namingMode: fileNamingModeSelect ? fileNamingModeSelect.value : 'custom',
    separator: namingSeparatorSelect ? namingSeparatorSelect.value : 'dash',
    prefix: currentPrefixLabel(),
    startNumber: (() => {
      const n = parseInt(startNumberInput ? startNumberInput.value : '1', 10);
      return (Number.isFinite(n) && n > 0) ? Math.min(n, 100000) : 1;
    })()
  };
}

function clearControlForm() {
  directTextArea.value = '';
  textChunks = [];
  fileChunks = [];
  scriptChunks = [];
  chunkStatuses = [];
  loadedFileName = '';
  if (scriptFileInput) scriptFileInput.value = '';
  if (fileInfoBar) fileInfoBar.style.display = 'none';
  if (renamePrefixInput) renamePrefixInput.value = '';
  if (chunkListContainer) {
    chunkListContainer.style.display = 'none';
    chunkListContainer.innerHTML = '';
  }
  // The draft is gone, so both submit buttons must go back to disabled until
  // new text or a file arrives.
  setStartEnabled(false);
  historyStack = [];
  redoStack = [];
  updateUndoRedoButtons();
  chrome.storage.local.remove([
    'savedDirectText', 'savedTextChunks', 'savedChunks',
    'savedFileName', 'savedRawFileText', 'renamePrefixValue'
  ]);
}

// The strict voice gate, shared by every path that puts a batch in the queue:
// the single-batch submit and the multi-file drop. Returns true when the batch may
// be queued, false when it was blocked (or when the user went to fix the page).
//
// STRICT: a narrator with a modelId needs a page whose URL carries that exact
// modelId. A bare /app/text-to-speech/ page (no modelId) is refused too, and there
// is no Proceed: the only ways forward are to open the right page or to pick
// OTHER. Only the modelId is compared, so taskId / version / any other tail params
// never matter.
async function ensureBatchVoiceAllowed() {
  const page = await readPageNarrator();
  const chosenNarrator = currentNarrator();
  if (!chosenNarrator || !page.tab || !Narrators) return true;

  const verdict = Narrators.checkVoiceUrl(chosenNarrator.modelId, page.tab.url);
  if (verdict.ok) return true;

  const pageLabel = page.narrator ? page.narrator.name
    : (verdict.reason === 'no-model' ? 'no voice in the address' : `model ${verdict.pageModelId}`);
  logEvent('warn', 'input',
    `Submission blocked, wrong voice page: batch "${chosenNarrator.name}" vs fish.audio "${pageLabel}"`,
    { batchModelId: chosenNarrator.modelId, pageModelId: verdict.pageModelId, reason: verdict.reason, url: page.tab.url });
  const action = await showNarratorMismatchDialog(chosenNarrator, page.narrator, verdict);
  if (action === 'open') {
    const url = `https://fish.audio/app/text-to-speech/?modelId=${chosenNarrator.modelId}`;
    try { await chrome.tabs.update(page.tab.id, { url }); } catch (e) { /* tab vanished */ }
    logEvent('info', 'run', `Opened the "${chosenNarrator.name}" page on the fish.audio tab; submit again once it has loaded`);
  } else {
    logEvent('info', 'input', 'Submission cancelled: the fish.audio page does not have the batch voice');
  }
  return false;
}

async function submitCurrentBatch(mode = 'start') {
  const chunks = scriptChunks.slice();
  if (chunks.length === 0) {
    showError('Nothing to submit. Add some text or drop a file first.');
    return;
  }

  // The narrator must match the page before anything is queued: a mismatch renders
  // the whole batch in the wrong voice. The rule itself lives in
  // ensureBatchVoiceAllowed(), which the multi-file drop uses as well.
  if (!(await ensureBatchVoiceAllowed())) return;

  const warnings = await collectSubmitWarnings();
  if (warnings.length) {
    // The dialog takes a warning as either one line or a short block; the log
    // gets the block flattened, so an entry stays a single readable line.
    const flat = warnings.map((w) => (Array.isArray(w) ? w.join(' ') : w));
    logEvent('warn', 'input', `Submission warnings: ${flat.length}`, { warnings: flat });
    const go = await showSubmitWarningDialog(warnings, { title: 'Ready to submit?' });
    if (!go) {
      logEvent('info', 'input', 'Submission cancelled at the warning dialog');
      return;
    }
  }

  const settings = currentBatchSettings();

  // Pin the batch to the tab the user is looking at. The worker used to take the
  // first fish.audio tab it could find, which is the leftmost one -- with two
  // tabs open that is regularly not the tab the batch was started from, and
  // after an extension reload the untargeted tab has no live content script at
  // all, so the run bounced off a dead tab every five seconds. The panel is the
  // only place that knows which tab was on screen at submit time.
  let startTabId = null;
  try {
    const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (activeTab && typeof activeTab.id === 'number' && activeTab.url && isTtsTabUrl(activeTab.url)) {
      startTabId = activeTab.id;
    }
  } catch (e) { startTabId = null; }

  // The worker names the batch, because only it knows the real queue length.
  const res = await qsend({
    action: 'queueAddBatch',
    // "Start" enqueues without the automatic tick, then jumps the new batch to the
    // front itself, so it is not stuck behind older pending work. "Add to Queue"
    // lets the queue drain in order and starts this one when its turn comes.
    enqueueOnly: mode === 'start',
    batch: {
      prefix: settings.prefix,
      chunks,
      settings,
      tabId: startTabId
    }
  });

  if (!res || !res.ok) {
    showError('Could not add the batch to the queue. Try reloading the extension.');
    return;
  }

  if (mode === 'start') {
    const run = await qsend({ action: 'queueRunNow', batchId: res.batch.id });
    if (run && run.ok) {
      logEvent('info', 'run', 'Started the batch immediately');
    } else if (run && run.reason === 'busy') {
      logEvent('info', 'run', 'Another batch is running, so this one waits its turn');
    }
  } else {
    logEvent('info', 'run', 'Batch added to the queue; it starts when the batch ahead of it finishes');
  }

  lastHighlightedBatchId = res.batch.id;
  clearControlForm();
  await refreshQueue();

  if (mode === 'start') {
    // Start puts the batch in front and launches it, so the Queue tab is where
    // the user wants to be: jump there and flash the card.
    switchMainTab('batches');
    requestAnimationFrame(() => {
      const card = batchListEl && batchListEl.querySelector(`.batch-card[data-bid="${res.batch.id}"]`);
      if (card) {
        card.scrollIntoView({ block: 'center', behavior: 'smooth' });
        card.classList.add('flash');
        setTimeout(() => card.classList.remove('flash'), 1700);
      }
    });
  } else {
    // Add to Queue stays on Control so the next script can be dropped straight
    // in. The Queue tab acknowledges the batch instead of taking the screen.
    pulseQueueTab();
  }
}

// "Add to Queue" keeps the user on Control, so the Queue tab has to confirm the
// batch on its own: the icon slides in from the left while fading up, and the
// tab gets one quiet accent wash. Re-triggering before the first pulse ends
// restarts it cleanly instead of being cancelled by the old timer.
let queuePulseTimer = 0;
function pulseQueueTab() {
  if (!mainTabBatchesBtn) return;
  clearTimeout(queuePulseTimer);
  mainTabBatchesBtn.classList.remove('ff-queue-received');
  void mainTabBatchesBtn.offsetWidth;
  mainTabBatchesBtn.classList.add('ff-queue-received');
  // Must outlast the longest of the two animations (1.25s wash), or the class
  // is pulled mid-fade and the green snaps off.
  queuePulseTimer = setTimeout(() => {
    if (mainTabBatchesBtn) mainTabBatchesBtn.classList.remove('ff-queue-received');
  }, 1450);
}

function switchMainTab(tab) {
  // Tab switches are deliberately NOT logged. They produced identical one-line
  // entries that buried the events worth debugging. Settings toggles, runs,
  // downloads, credit and error events are still logged where they happen.
  isMainLibraryTab = (tab === 'library');
  if (mainTabQueueBtn) mainTabQueueBtn.classList.toggle('active', tab === 'queue');
  if (mainTabBatchesBtn) mainTabBatchesBtn.classList.toggle('active', tab === 'batches');
  if (mainTabLibraryBtn) mainTabLibraryBtn.classList.toggle('active', tab === 'library');
  if (mainTabAudioMgmtBtn) mainTabAudioMgmtBtn.classList.toggle('active', tab === 'audiomgmt');
  if (mainTabLogsBtn) mainTabLogsBtn.classList.toggle('active', tab === 'logs');

  if (mainQueueContainer) mainQueueContainer.style.display = (tab === 'queue') ? 'block' : 'none';
  if (mainBatchesContainer) mainBatchesContainer.style.display = (tab === 'batches') ? 'block' : 'none';
  if (mainLibraryContainer) mainLibraryContainer.style.display = (tab === 'library') ? 'block' : 'none';
  if (mainAudioMgmtContainer) mainAudioMgmtContainer.style.display = (tab === 'audiomgmt') ? 'block' : 'none';
  if (mainLogsContainer) mainLogsContainer.style.display = (tab === 'logs') ? 'block' : 'none';
  if (mainSettingsContainer) mainSettingsContainer.style.display = (tab === 'settings') ? 'block' : 'none';
  if (tab === 'settings') renderEnforcedAudioSettings();

  // The Settings page lives outside the tab bar, so remember where to go back to.
  if (tab !== 'settings') lastNonSettingsTab = tab;
  if (mainTabsBar) mainTabsBar.style.display = (tab === 'settings') ? 'none' : '';
  if (settingsBtn) settingsBtn.classList.toggle('active', tab === 'settings');
  // Drives the body-level Control controls: they are visible on Control only,
  // except the chunk counter which is also wanted on Queue. See popup.html.
  document.body.dataset.tab = tab;

  if (tab === 'library') renderAudioLibrary();
  if (tab === 'logs') loadLogs();
  if (tab === 'batches') refreshQueue();

  // Motion (v4.9.13): the container that just arrived rises the last 5px into
  // place. Removing then re-adding the class needs a reflow between, or flipping
  // back and forth replays nothing. No fill mode is used, so no transform is
  // left behind to become a containing block for fixed-position children.
  const arriving = {
    queue: mainQueueContainer,
    batches: mainBatchesContainer,
    library: mainLibraryContainer,
    audiomgmt: mainAudioMgmtContainer,
    logs: mainLogsContainer,
    settings: mainSettingsContainer
  }[tab];
  if (arriving) {
    arriving.classList.remove('ff-tab-enter');
    void arriving.offsetWidth;
    arriving.classList.add('ff-tab-enter');
  }
}

/* ==========================================================================
   ACTIVITY LOG (v3.6.0)
   All logging is funnelled through the background worker, which is the only
   writer, so the panel / page / worker cannot clobber each other's entries.
   ========================================================================== */
const logListEl = document.getElementById('logList');
const logEmptyStateEl = document.getElementById('logEmptyState');
const logCountEl = document.getElementById('logCount');
const logFilterSourceEl = document.getElementById('logFilterSource');
const logSearchEl = document.getElementById('logSearch');
const logFollowBtn = document.getElementById('logFollowBtn');
const logFilterButtons = Array.from(document.querySelectorAll('[data-log-filter]'));
const lfcAllEl = document.getElementById('lfcAll');
const lfcErrorsEl = document.getElementById('lfcErrors');
const lfcActivityEl = document.getElementById('lfcActivity');
const lfcPageEl = document.getElementById('lfcPage');
const logAutoScrollEl = document.getElementById('logAutoScroll');
const downloadLogsBtn = document.getElementById('downloadLogsBtn');
const copyLogsBtn = document.getElementById('copyLogsBtn');
const clearLogsBtn = document.getElementById('clearLogsBtn');
const logUndoBar = document.getElementById('logUndoBar');
const logUndoBtn = document.getElementById('logUndoBtn');
const logUndoCountdown = document.getElementById('logUndoCountdown');
const logUndoText = document.getElementById('logUndoText');

let logEntries = [];
let logFilterMode = 'all';
let logSearchTerm = '';
let logUndoTimer = null;
let logUndoBuffer = null;
const LOG_UNDO_SECONDS = 5;

function logEvent(level, source, message, detail) {
  try {
    chrome.runtime.sendMessage({
      action: 'logEvent', level, source, message, detail
    }, () => { if (chrome.runtime.lastError) { /* worker asleep; drop quietly */ } });
  } catch (e) { /* never let logging break the feature it is describing */ }
}

function loadLogs() {
  chrome.runtime.sendMessage({ action: 'getLogs' }, (res) => {
    if (chrome.runtime.lastError || !res) return;
    logEntries = res.entries || [];
    renderLogs();
  });
}

function logIsError(entry) {
  return entry.lvl === 'error' || entry.lvl === 'warn';
}

function logIsPage(entry) {
  return entry.src === 'page';
}

function logFilterMatch(entry) {
  if (logSearchTerm) {
    const hay = `${entry.msg || ''} ${entry.src || ''} ${entry.detail || ''}`.toLowerCase();
    if (!hay.includes(logSearchTerm)) return false;
  }

  if (logFilterMode === 'all') return true;
  if (logFilterMode === 'error') return logIsError(entry);
  if (logFilterMode === 'activity') return !logIsPage(entry) && !logIsError(entry);
  if (logFilterMode === 'page') return logIsPage(entry);
  if (logFilterMode === 'source') {
    const f = logFilterSourceEl ? logFilterSourceEl.value : 'all';
    if (f === 'all') return true;
    if (f === 'ext') return !logIsPage(entry);
    return entry.src === f;
  }
  return true;
}

function updateLogFilterButtons() {
  for (const btn of logFilterButtons) {
    const active = btn.dataset.logFilter === logFilterMode;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
  }
}

function setLogFilterMode(mode) {
  logFilterMode = mode;
  if (logFilterSourceEl && mode !== 'source') logFilterSourceEl.value = 'all';
  updateLogFilterButtons();
  renderLogs();
}

function syncLogFollowButton() {
  if (!logFollowBtn || !logAutoScrollEl) return;
  const on = !!logAutoScrollEl.checked;
  logFollowBtn.classList.toggle('active', on);
  logFollowBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
  logFollowBtn.title = on ? 'Auto-scroll to newest (on)' : 'Auto-scroll to newest (off)';
}

function renderLogCounts() {
  const all = logEntries.length;
  const errors = logEntries.filter(logIsError).length;
  const page = logEntries.filter(logIsPage).length;
  const activity = logEntries.filter((e) => !logIsPage(e) && !logIsError(e)).length;

  if (logCountEl) logCountEl.textContent = String(all);
  if (lfcAllEl) lfcAllEl.textContent = String(all);
  if (lfcErrorsEl) lfcErrorsEl.textContent = String(errors);
  if (lfcActivityEl) lfcActivityEl.textContent = String(activity);
  if (lfcPageEl) lfcPageEl.textContent = String(page);
}

// 12-hour, seconds, no milliseconds: "07:01:14 PM". The old 24-hour stamp with
// milliseconds read like a debug dump and made every row wider than it needed.
function formatLogTime(ts) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  let h = d.getHours();
  const suffix = h >= 12 ? 'PM' : 'AM';
  h = h % 12;
  if (h === 0) h = 12;
  return `${p(h)}:${p(d.getMinutes())}:${p(d.getSeconds())} ${suffix}`;
}

// One 14px line icon per row. Level wins, because a failure has to look like a
// failure whatever produced it; after that the source says what kind of work the
// line is about. The marker stays out of the message text, so search and
// filtering still see only words.
const LOG_MARK_PATHS = {
  error:    '<circle cx="12" cy="12" r="9"/><path d="M15 9 9 15M9 9l6 6"/>',
  warn:     '<path d="M12 3 2 20h20L12 3z"/><path d="M12 9v5M12 17.5v.01"/>',
  success:  '<path d="M20 6 9 17l-5-5"/>',
  done:     '<path d="M5 21V4"/><path d="M5 5h11l-2 3 2 3H5"/>',
  pause:    '<path d="M9 5v14M15 5v14"/>',
  play:     '<path d="m7 4 12 8-12 8z"/>',
  credits:  '<circle cx="12" cy="12" r="9"/><path d="M15 9.5c-.6-1-1.7-1.5-3-1.5-1.7 0-3 .8-3 2s1.3 2 3 2 3 .8 3 2-1.3 2-3 2c-1.3 0-2.4-.5-3-1.5M12 6v12"/>',
  download: '<path d="M12 3v12M7 10l5 5 5-5M4 20h16"/>',
  input:    '<path d="M4 7h16M4 12h10M4 17h7"/>',
  page:     '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a15 15 0 0 1 0 18M12 3a15 15 0 0 0 0 18"/>',
  registry: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9h18M9 9v11"/>',
  ext:      '<circle cx="12" cy="12" r="4"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3"/>',
  toggle:   '<path d="M4 8h16M4 16h16"/><circle cx="9" cy="8" r="2"/><circle cx="15" cy="16" r="2"/>',
  run:      '<path d="m7 4 12 8-12 8z"/>',
  info:     '<circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8v.01"/>'
};

const LOG_MARK_BY_SOURCE = {
  run: 'run', download: 'download', credits: 'credits', page: 'page',
  input: 'input', registry: 'registry', ext: 'ext', toggle: 'toggle'
};

function logMarkKey(entry) {
  const lvl = entry.lvl || 'info';
  const msg = String(entry.msg || '');

  if (lvl === 'error') return 'error';
  if (lvl === 'warn') return 'warn';
  if (/^Batch ".*" done$/.test(msg) || msg === 'Batch finished') return 'done';
  if (lvl === 'success') return 'success';

  if (msg.startsWith('Suspended') || msg.startsWith('Paused')) return 'pause';
  if (msg.startsWith('Resumed') || msg.startsWith('Resume requested')) return 'play';
  if (msg.startsWith('Balance')) return 'credits';
  if (msg.startsWith('Renamed download')) return 'download';

  return LOG_MARK_BY_SOURCE[entry.src] || 'info';
}

function logMarkSvg(entry) {
  const path = LOG_MARK_PATHS[logMarkKey(entry)] || LOG_MARK_PATHS.info;
  return `<svg viewBox="0 0 24 24" width="14" height="14" fill="none"` +
    ` stroke="currentColor" stroke-width="1.6" stroke-linecap="round"` +
    ` stroke-linejoin="round" aria-hidden="true">${path}</svg>`;
}

// What kind of work a row is about, for colour. The level (error/warn/success)
// still wins where it applies — a failure has to look like a failure — so these
// only colour the ordinary INFO rows, which were all the same grey and turned a
// 500-line run into one undifferentiated wall. The keys follow what the run is
// *doing*, not which file emitted the line: "Queued Batch 4" and "Chunk 4/13
// starting" are both [run], but they mean completely different things to whoever
// is watching the batch, so they get different colours.
const LOG_CATEGORY_BY_SOURCE = {
  run: 'submit', download: 'download', credits: 'credits', page: 'page',
  input: 'input', registry: 'system', ext: 'system', toggle: 'system',
  accounts: 'system'
};

function logCategory(entry) {
  const msg = String(entry.msg || '');

  // Stop outranks pause: "Chunk loop stopped by user" must not read as a pause.
  if (/^Stopped |stopped by user|^Page told to stop|^Chunk loop stopped|^Stopping /.test(msg)) return 'stop';
  if (/^Pausing |^Paused|^Pause requested|^Suspended|^Resumed|^Resume requested/.test(msg)) return 'pause';
  if (/^Chunk \d+\/\d+ starting/.test(msg)) return 'generation';
  if (/^Renamed download|^Chunk \d+: downloaded/.test(msg)) return 'download';
  if (/^Queued |^Batch added to the queue|^Scheduled |^Started "|^Started the batch|^Started a partial run/.test(msg)) return 'submit';
  if (/^Balance /.test(msg)) return 'credits';

  return LOG_CATEGORY_BY_SOURCE[entry.src] || 'system';
}

function renderLogs() {
  if (!logListEl) return;

  renderLogCounts();
  const visible = logEntries.filter(logFilterMatch);

  if (logListEl) logListEl.style.display = visible.length ? 'block' : 'none';
  if (logEmptyStateEl) {
    logEmptyStateEl.style.display = visible.length === 0 ? 'block' : 'none';
    logEmptyStateEl.textContent = logEntries.length
      ? 'No log entries match this filter or search.'
      : 'No log entries yet. Everything the extension and the page do will appear here.';
  }

  const atBottom = logAutoScrollEl ? logAutoScrollEl.checked : false;
  const frag = document.createDocumentFragment();

  for (const entry of visible) {
    const row = document.createElement('div');
    row.className = 'log-entry lvl-' + (entry.lvl || 'info') + ' cat-' + logCategory(entry);
    // The structured detail is not printed; it made the console unreadable. It
    // stays on the row as a hover title, and the export still contains it fully.
    row.title = entry.detail
      ? `${entry.src || 'ext'} — ${entry.detail}`
      : (entry.src || 'ext');

    const time = document.createElement('span');
    time.className = 'log-time';
    time.textContent = formatLogTime(entry.t);

    const mark = document.createElement('span');
    mark.className = 'log-mark';
    mark.innerHTML = logMarkSvg(entry);

    const msg = document.createElement('span');
    msg.className = 'log-msg';
    msg.textContent = entry.msg || '';

    row.appendChild(time);
    row.appendChild(mark);
    row.appendChild(msg);
    frag.appendChild(row);
  }

  logListEl.innerHTML = '';
  logListEl.appendChild(frag);

  if (atBottom) logListEl.scrollTop = 0; // newest is at the top
}

function logsAsText() {
  const header = `FishFlow — activity log\nProfile: ${profileTag()}\nExported: ${new Date().toLocaleString()}\nEntries: ${logEntries.length}\n${'-'.repeat(64)}`;
  const body = logEntries.map((e) => {
    const d = new Date(e.t);
    const p = (n) => String(n).padStart(2, '0');
    const stamp = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
    const line = `[${stamp}] [${(e.lvl || 'info').toUpperCase()}] [${e.src || 'ext'}] ${e.msg || ''}`;
    return e.detail ? `${line}\n    ${e.detail}` : line;
  }).join('\n');
  return `${header}\n${body}`;
}

// FishFlow - Profile QVYA - v4.9.21 - 9.31.51 pm - 29.10.2026.txt
//
// The time used to be written "11:23" on the assumption that Chrome sanitises the
// colon on its way to disk. It does not: chrome.downloads.download validates the
// filename first and rejects the whole call with "Invalid filename", so every
// export on Windows failed with that error in the log. Illegal characters are
// replaced here, before the name is handed to Chrome.
//
// "FishFlow" leads so the files group together in a download list sorted by name,
// and the profile follows it rather than leading, because the app is what you look
// for first. Seconds are included: three profiles exporting the same batch produce
// names that differ only in the codename otherwise, and re-exports a minute apart
// collided.
function logDownloadName() {
  const d = new Date();
  let h = d.getHours();
  const ampm = h >= 12 ? 'pm' : 'am';
  h = h % 12;
  if (h === 0) h = 12;
  const pad = (n) => String(n).padStart(2, '0');
  let version = '0.0.0';
  try {
    const manifest = chrome.runtime.getManifest();
    version = (manifest && manifest.version) || version;
  } catch (e) { /* keep the placeholder */ }
  const name = `FishFlow - ${profileTag()} - v${version} - ${h}.${pad(d.getMinutes())}.${pad(d.getSeconds())} ${ampm} - ${pad(d.getDate())}.${pad(d.getMonth() + 1)}.${d.getFullYear()}.txt`;
  return name.replace(/[\\/:*?"<>|]/g, '.');
}

function downloadAllLogs() {
  if (logEntries.length === 0) {
    logEvent('warn', 'ext', 'Download pressed but the log is empty');
    return;
  }
  // The log is a report, not media, so it goes to the browser's normal download
  // folder rather than into the fishflow media folder.
  const filename = logDownloadName();
  let url = null;
  try {
    const blob = new Blob([logsAsText()], { type: 'text/plain;charset=utf-8' });
    url = URL.createObjectURL(blob);

    const start = () => chrome.downloads.download({
      url,
      filename,
      conflictAction: 'uniquify',
      saveAs: false
    }, (downloadId) => {
      // Chrome needs the blob URL alive until it has read it; releasing it
      // immediately can produce a zero-byte file on a slow disk.
      setTimeout(() => URL.revokeObjectURL(url), 15000);
      if (chrome.runtime.lastError) {
        logEvent('error', 'ext', 'Log download failed: ' + (chrome.runtime.lastError.message || 'unknown error'));
        return;
      }
      logEvent('success', 'ext', `Downloaded ${logEntries.length} log entries as ${filename}`, { downloadId });
    });

    // The name has to be registered with the worker BEFORE the download starts:
    // the download listener there is the only thing that can name a blob, and it
    // cannot see the `filename` above. If the worker is asleep the callback still
    // fires, and the export goes ahead with the name Chrome picks.
    chrome.runtime.sendMessage({ action: 'registerNamedDownload', url, filename }, () => {
      void chrome.runtime.lastError;
      start();
    });
  } catch (e) {
    if (url) URL.revokeObjectURL(url);
    logEvent('error', 'ext', 'Log download failed: ' + (e && e.message ? e.message : e));
  }
}

// Downloads a blob the panel made, into the fishflow folder, under a name the
// worker is told about first. A downloads listener can only suggest a name and a
// blob has none of its own, so the name has to travel there before the download
// starts. Used for the merged track, which used to go through an <a download>
// and so could not be placed in a subfolder at all.
function downloadNamedBlob(url, bareName) {
  const filename = DOWNLOAD_SUBDIR + bareName;
  const start = () => chrome.downloads.download({ url, filename, conflictAction: 'uniquify' }, () => {
    void chrome.runtime.lastError;
    // Chrome needs the blob alive until it has read it.
    setTimeout(() => { try { URL.revokeObjectURL(url); } catch (e) { /* already gone */ } }, 15000);
  });
  chrome.runtime.sendMessage({ action: 'registerNamedDownload', url, filename }, () => {
    void chrome.runtime.lastError;
    start();
  });
}

async function copyAllLogs() {
  if (logEntries.length === 0) {
    logEvent('warn', 'ext', 'Copy All pressed but the log is empty');
    return;
  }
  const text = logsAsText();
  try {
    await navigator.clipboard.writeText(text);
    logEvent('success', 'ext', `Copied all ${logEntries.length} log entries to the clipboard`);
  } catch (e) {
    // Clipboard API can be blocked in a side panel; fall back to a hidden textarea.
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
      logEvent('success', 'ext', `Copied all ${logEntries.length} log entries (fallback path)`);
    } catch (e2) {
      logEvent('error', 'ext', 'Copy All failed: ' + (e2 && e2.message ? e2.message : e2));
    }
  }
}

function cancelLogUndo() {
  if (logUndoTimer) { clearInterval(logUndoTimer); logUndoTimer = null; }
  logUndoBuffer = null;
  if (logUndoBar) logUndoBar.style.display = 'none';
}

function undoLogDelete() {
  if (!logUndoBuffer) return;
  const { entries, keep } = logUndoBuffer;
  cancelLogUndo();
  chrome.runtime.sendMessage({ action: 'restoreLogs', entries, keep }, (res) => {
    if (chrome.runtime.lastError || !res) return;
    logEntries = res.entries || [];
    renderLogs();
    logEvent('success', 'ext', `Undid log delete, restored ${entries.length} entries`);
  });
}

function clearLogsWithUndo() {
  if (logEntries.length === 0) {
    logEvent('warn', 'ext', 'Delete pressed but the log was already empty');
    return;
  }

  const removed = logEntries.slice();
  // Anything logged from this moment on must survive the undo.
  const keep = [];

  cancelLogUndo();
  logUndoBuffer = { entries: removed, keep };

  chrome.runtime.sendMessage({ action: 'clearLogs' }, () => {
    if (chrome.runtime.lastError) return;
    logEntries = [];
    renderLogs();

    if (logUndoText) logUndoText.textContent = `Deleted ${removed.length} log entries`;
    if (logUndoBar) logUndoBar.style.display = 'flex';
    logEvent('info', 'ext', `Deleted ${removed.length} log entries (undo available for ${LOG_UNDO_SECONDS}s)`);

    let remaining = LOG_UNDO_SECONDS;
    if (logUndoCountdown) logUndoCountdown.textContent = remaining + 's';
    logUndoTimer = setInterval(() => {
      remaining -= 1;
      if (logUndoCountdown) logUndoCountdown.textContent = Math.max(0, remaining) + 's';
      if (remaining <= 0) {
        cancelLogUndo();
        logEvent('info', 'ext', 'Undo window expired, delete is permanent');
      }
    }, 1000);
  });
}

function setupLogsTab() {
  if (mainTabLogsBtn && !mainTabLogsBtn.dataset.wired) {
    mainTabLogsBtn.dataset.wired = '1';
    mainTabLogsBtn.addEventListener('click', () => switchMainTab('logs'));
  }
  if (downloadLogsBtn && !downloadLogsBtn.dataset.wired) {
    downloadLogsBtn.dataset.wired = '1';
    downloadLogsBtn.addEventListener('click', downloadAllLogs);
  }
  if (copyLogsBtn && !copyLogsBtn.dataset.wired) {
    copyLogsBtn.dataset.wired = '1';
    copyLogsBtn.addEventListener('click', copyAllLogs);
  }
  if (clearLogsBtn && !clearLogsBtn.dataset.wired) {
    clearLogsBtn.dataset.wired = '1';
    clearLogsBtn.addEventListener('click', clearLogsWithUndo);
  }
  if (logUndoBtn && !logUndoBtn.dataset.wired) {
    logUndoBtn.dataset.wired = '1';
    logUndoBtn.addEventListener('click', undoLogDelete);
  }
  for (const btn of logFilterButtons) {
    if (btn.dataset.wired) continue;
    btn.dataset.wired = '1';
    btn.addEventListener('click', () => {
      setLogFilterMode(btn.dataset.logFilter);
      logEvent('info', 'toggle', `Log filter set to "${btn.dataset.logFilter}"`);
    });
  }
  if (logSearchEl && !logSearchEl.dataset.wired) {
    logSearchEl.dataset.wired = '1';
    logSearchEl.addEventListener('input', () => {
      logSearchTerm = logSearchEl.value.trim().toLowerCase();
      renderLogs();
    });
  }
  if (logFilterSourceEl && !logFilterSourceEl.dataset.wired) {
    logFilterSourceEl.dataset.wired = '1';
    logFilterSourceEl.addEventListener('change', () => {
      logFilterMode = logFilterSourceEl.value === 'all' ? 'all' : 'source';
      updateLogFilterButtons();
      renderLogs();
      logEvent('info', 'toggle', `Log filter set to "${logFilterSourceEl.value}"`);
    });
  }
  if (logFollowBtn && !logFollowBtn.dataset.wired) {
    logFollowBtn.dataset.wired = '1';
    logFollowBtn.addEventListener('click', () => {
      if (!logAutoScrollEl) return;
      logAutoScrollEl.checked = !logAutoScrollEl.checked;
      logAutoScrollEl.dispatchEvent(new Event('change'));
      syncLogFollowButton();
      if (logAutoScrollEl.checked && logListEl) logListEl.scrollTop = 0;
    });
  }
  if (logAutoScrollEl && !logAutoScrollEl.dataset.wired) {
    logAutoScrollEl.dataset.wired = '1';
    logAutoScrollEl.addEventListener('change', () => {
      syncLogFollowButton();
      logEvent('info', 'toggle', `Log follow set to ${logAutoScrollEl.checked ? 'on' : 'off'}`);
    });
  }

  updateLogFilterButtons();
  syncLogFollowButton();
}

let audioDb = null;

function initAudioDB() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('FishAudioAutomatorDB', 1);
    request.onupgradeneeded = (e) => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains('audios')) {
        const store = db.createObjectStore('audios', { keyPath: 'id', autoIncrement: true });
        store.createIndex('chunkIndex', 'chunkIndex', { unique: false });
        store.createIndex('timestamp', 'timestamp', { unique: false });
      }
    };
    request.onsuccess = (e) => {
      audioDb = e.target.result;
      resolve(audioDb);
    };
    request.onerror = (e) => reject(e);
  });
}

async function saveAudioToLibrary(audioData) {
  if (!audioDb) await initAudioDB();
  return new Promise((resolve, reject) => {
    const tx = audioDb.transaction('audios', 'readwrite');
    const store = tx.objectStore('audios');
    store.add(audioData);
    tx.oncomplete = () => resolve();
    tx.onerror = (e) => reject(e);
  });
}

async function getAllAudiosFromLibrary() {
  if (!audioDb) await initAudioDB();
  return new Promise((resolve, reject) => {
    const tx = audioDb.transaction('audios', 'readonly');
    const store = tx.objectStore('audios');
    const request = store.getAll();
    request.onsuccess = () => resolve(request.result || []);
    request.onerror = (e) => reject(e);
  });
}

async function clearAudioLibrary() {
  if (!audioDb) await initAudioDB();
  return new Promise((resolve, reject) => {
    const tx = audioDb.transaction('audios', 'readwrite');
    const store = tx.objectStore('audios');
    store.clear();
    tx.oncomplete = () => resolve();
    tx.onerror = (e) => reject(e);
  });
}

// Keep track of internal extension downloads to prevent infinite interception loops
const handledDownloadIds = new Set();
const internalDownloadUrls = new Set();
// A page download can fire twice with two ids during a redirect. Key the raw
// bytes by URL for a short window, so the second event cannot be trimmed and
// named again — but a genuine later re-download from the same URL still runs.
const handledRawDownloadUrls = new Map();
const chunkVariantCounter = {}; // { chunkIndex: 'a' | 'b' | 'c'... }
const popupExpectedDownloads = []; // FIFO Queue of expected downloads
let currentActiveProcessingChunk = 1;
let currentActiveProcessingText = '';
// The content script sends one ticket per generation. Both this panel and the
// worker see it, so a trimmed blob can be tied back to its own chunk instead of
// taking whatever slot happens to be at the head of a queue.
let latestDownloadTicket = null;
const consumedDownloadTickets = new Set();

// Resolve a raw download to its chunk the moment Chrome announces it.
//
// The panel used to do this after fetching and trimming the audio. Trimming a
// 30-second take takes longer than the chunk loop's gap to the next chunk, so by
// then latestDownloadTicket belonged to chunk N+1: chunk N's bytes were saved
// under chunk N+1's name, and chunk N+1's own download was then dropped as a
// "repeat event" of an already-used ticket. That is the "chunk 2 holds chunk 1's
// audio" report, with chunk 1 left on "Working" because its proof never arrived.
// A download's identity is known at onCreated, so it is claimed here, before the
// first await, and the rest of the handler only reads the claim.
function claimPopupDownload() {
  const ticket = latestDownloadTicket;
  const ticketIndex = ticket && !consumedDownloadTickets.has(ticket)
    ? popupExpectedDownloads.findIndex((e) => e.ticket === ticket)
    : -1;
  if (ticketIndex >= 0) return takePopupRegistration(popupExpectedDownloads[ticketIndex]);
  if (ticket && consumedDownloadTickets.has(ticket)) return { duplicate: true };
  if (popupExpectedDownloads.length > 0) return takePopupRegistration(popupExpectedDownloads[0]);
  return null;
}

function takePopupRegistration(target) {
  const claim = {
    duplicate: false,
    chunkNum: target.chunkNum,
    variant: target.variantChar,
    chunkText: target.chunkText,
    batchId: target.batchId || null,
    runId: target.runId || null,
    ticket: target.ticket || null
  };
  target.variantChar = String.fromCharCode(target.variantChar.charCodeAt(0) + 1);
  target.variantsRemaining -= 1;
  if (target.variantsRemaining <= 0) {
    const at = popupExpectedDownloads.indexOf(target);
    if (at >= 0) popupExpectedDownloads.splice(at, 1);
  }
  if (target.ticket) {
    consumedDownloadTickets.add(target.ticket);
    if (consumedDownloadTickets.size > 200) {
      consumedDownloadTickets.delete(consumedDownloadTickets.values().next().value);
    }
  }
  return claim;
}

// Delete a raw download's file. chrome.downloads.erase() only clears history, so
// a raw file that finished before the cancel landed stayed on disk next to its
// trimmed replacement. removeFile() deletes the bytes and only works on a
// completed download; the erase afterwards clears the entry.
function removeRawDownloadFile(downloadId) {
  const finish = () => chrome.downloads.erase({ id: downloadId }, () => { void chrome.runtime.lastError; });
  if (typeof chrome.downloads.removeFile !== 'function') {
    finish();
    return;
  }
  chrome.downloads.removeFile(downloadId, () => {
    void chrome.runtime.lastError;
    finish();
  });
}

// Intercept raw page downloads to trim silence before saving to disk & Audio Library
if (chrome.downloads && chrome.downloads.onCreated) {
  chrome.downloads.onCreated.addListener(async (item) => {
    if (!item || !item.url) return;
    
    // Ignore downloads initiated by our own extension or already handled IDs
    if (handledDownloadIds.has(item.id)) return;
    const rawUrlKey = String(item.finalUrl || item.url || '');
    const rawSeenAt = rawUrlKey ? handledRawDownloadUrls.get(rawUrlKey) : null;
    if (rawSeenAt && Date.now() - rawSeenAt < 10000) {
      handledDownloadIds.add(item.id);
      return;
    }
    if (rawUrlKey) {
      handledRawDownloadUrls.set(rawUrlKey, Date.now());
      if (handledRawDownloadUrls.size > 200) {
        handledRawDownloadUrls.delete(handledRawDownloadUrls.keys().next().value);
      }
    }
    if (item.byExtensionId === chrome.runtime.id) {
      handledDownloadIds.add(item.id);
      return;
    }
    if (item.url.startsWith('blob:chrome-extension://') || internalDownloadUrls.has(item.url)) {
      handledDownloadIds.add(item.id);
      return;
    }
    
    const isAudio = (item.mime && item.mime.startsWith('audio/')) || 
                    item.url.includes('fish.audio') ||
                    item.filename.endsWith('.mp3') || 
                    item.filename.endsWith('.wav');
    if (!isAudio) return;

    // Ignore master merged downloads
    if (item.filename && (item.filename.includes('Merged') || item.filename.includes('- Merged'))) return;

    // Mark item as handled to prevent concurrent double-firing
    handledDownloadIds.add(item.id);

    const isTrimActive = trimSilenceToggle ? trimSilenceToggle.checked : true;

    // Claim this download's chunk now, before the first await below. Everything
    // that follows (fetch, decode, trim, distortion analysis, IndexedDB) can take
    // longer than the gap to the next chunk, and the chunk loop does not wait for
    // any of it.
    let claim = null;
    if (isTrimActive) {
      claim = claimPopupDownload();
      if (claim && claim.duplicate) return;
    }

    if (isTrimActive) {
      // Cancel and erase the raw untrimmed download from the page.
      //
      // Only if it is still running. A small file can finish between onCreated and
      // this call, and cancelling a download that has already completed makes
      // Chrome report "Download must be in progress" / "Invalid download state" as
      // an unchecked runtime error on the extension's errors page — the two lines
      // that kept appearing there after a run.
      chrome.downloads.search({ id: item.id }, (found) => {
        const searchErr = chrome.runtime.lastError;
        if (searchErr || !found || !found.length) return;
        const state = found[0].state;
        if (state === 'in_progress') {
          chrome.downloads.cancel(item.id, () => {
            if (chrome.runtime.lastError) {
              // It finished between the search and the cancel. Delete the raw file
              // rather than leave an untrimmed copy beside the trimmed one.
              removeRawDownloadFile(item.id);
              return;
            }
            chrome.downloads.erase({ id: item.id }, () => { void chrome.runtime.lastError; });
          });
          return;
        }
        // Already finished or interrupted before the cancel could land.
        if (state === 'complete') removeRawDownloadFile(item.id);
        else chrome.downloads.erase({ id: item.id }, () => { void chrome.runtime.lastError; });
      });

      try {
        const resp = await fetch(item.url);
        const rawBlob = await resp.blob();
        const saved = await saveChunkAudio(claim, rawBlob, {
          trim: true,
          sourceFilename: item.filename
        });
        console.log(`[Popup] Replaced raw download with silence-trimmed WAV: ${saved.filename}`);
      } catch (err) {
        console.error('[Popup] Silence trimming replacement error:', err);
      }
    }
  });
}

// One place that turns raw generated audio into the file on disk and the Audio
// Library entry. Two callers:
//   * backendAudio (v4.20.0) — the MP3 taken straight from the POST /task
//     response, which is the path a normal run uses;
//   * the legacy downloads listener above — only when a capture timed out.
// The chunk identity always arrives as `claim`. Nothing is inferred from a
// download's position in a queue, and nothing waits on the next chunk's state.
async function saveChunkAudio(claim, rawBlob, opts) {
  opts = opts || {};
  const trim = opts.trim !== false;
  const ext = trim ? 'wav' : 'mp3';

  // Trim silence (-45dB) and measure the result. Untrimmed audio still goes
  // through the same naming and proof path, it just skips the two audio passes.
  const finalBlob = trim ? await trimSilenceFromAudioBlob(rawBlob, -45) : rawBlob;
  const analysis = trim
    ? await detectAudioDistortion(finalBlob)
    : { duration: 0, distortionRegions: [] };

  const storageData = await new Promise(r => chrome.storage.local.get(['activeChunkNum', 'downloadPrefix', 'downloadCounter', 'downloadStartNumber', 'fileNamingMode', 'namingSeparator', 'faaBatches', 'faaActiveBatchId'], r));

  let chunkIdx = claim && claim.chunkNum
    ? claim.chunkNum
    : (currentActiveProcessingChunk || storageData.activeChunkNum || storageData.downloadCounter || 1);
  let variant = claim && claim.variant ? claim.variant : 'a';
  let chunkPromptText = claim ? (claim.chunkText || currentActiveProcessingText) : currentActiveProcessingText;

  // Only the legacy path can arrive without a claim, and then the page's own
  // download name is the last clue left.
  if ((!claim || !claim.chunkNum) && opts.sourceFilename) {
    const match = opts.sourceFilename.match(/_(\d{3})_([a-z])\./i) ||
                  opts.sourceFilename.match(/(\d{3})_([a-z])\./i) ||
                  opts.sourceFilename.match(/(\d+)_([a-z])\./i);
    if (match) {
      chunkIdx = parseInt(match[1], 10);
      variant = match[2].toLowerCase();
    }
  }

  const namingMode = storageData.fileNamingMode || (fileNamingModeSelect ? fileNamingModeSelect.value : 'custom');
  const namingSep = storageData.namingSeparator || (namingSeparatorSelect ? namingSeparatorSelect.value : 'dash');
  // The batch card is the promise the filename has to keep. If the stored prefix
  // is missing but a batch is running with one, take the batch's — a file named
  // 002.wav under a card reading "3. Part 1" is the exact bug this guards.
  const runningBatch = (storageData.faaBatches || []).find(b => b && b.id === storageData.faaActiveBatchId);
  const rawPrefix = storageData.downloadPrefix
    || (runningBatch && (runningBatch.prefix || (runningBatch.settings && runningBatch.settings.prefix)))
    || '';

  let sep = '-';
  if (namingSep === 'underscore') sep = '_';
  else if (namingSep === 'dot') sep = '.';
  else if (namingSep === 'none') sep = '';

  let cleanPrefix = '';
  if (namingMode === 'custom' && rawPrefix) {
    cleanPrefix = sanitizePrefix(rawPrefix);
  } else if (namingMode === 'prompt') {
    const chunkObj = scriptChunks[chunkIdx - 1];
    const chunkText = chunkPromptText || (chunkObj ? (typeof chunkObj === 'string' ? chunkObj : chunkObj.text || '') : '');
    if (chunkText) {
      cleanPrefix = chunkText.trim().split(/\s+/).slice(0, 3).join('_').replace(/[^a-zA-Z0-9_\-\u4e00-\u9fa5]/g, '');
    }
  }

  // Start Number offsets what is saved, not what the page calls the chunk.
  const startNo = Math.max(1, parseInt(storageData.downloadStartNumber, 10) || 1);
  const saveNum = startNo + Math.max(0, chunkIdx - 1);
  const indexStr = String(saveNum).padStart(3, '0');
  // First take is the plain name; a re-take appends its letter, matching what
  // background.js writes: 018.wav, 018b.wav, 018c.wav.
  const variantSuffix = variant === 'a' ? '' : variant;
  const filename = cleanPrefix
    ? `${cleanPrefix}${sep}${indexStr}${variantSuffix}.${ext}`
    : `${indexStr}${variantSuffix}.${ext}`;

  await saveAudioToLibrary({
    chunkIndex: saveNum,
    variant: variant,
    filename: filename,
    blob: finalBlob,
    timestamp: Date.now(),
    duration: analysis.duration,
    distortionRegions: analysis.distortionRegions
  });

  if (isMainLibraryTab) {
    renderAudioLibrary();
  }

  // Register the exact name against this blob URL in the worker BEFORE starting
  // the download: onDeterminingFilename then names it from its identity, not from
  // a positional queue, and only a completed file marks the chunk done.
  const blobUrl = URL.createObjectURL(finalBlob);
  internalDownloadUrls.add(blobUrl);
  const finalName = DOWNLOAD_SUBDIR + filename;
  const startDownload = () => chrome.downloads.download({
    url: blobUrl,
    // The library keeps the bare name; the file on disk carries the folder.
    filename: finalName,
    conflictAction: 'uniquify'
  }, (downloadId) => {
    if (chrome.runtime.lastError) {
      // Silence download creation errors
    }
    if (downloadId) {
      handledDownloadIds.add(downloadId);
    }
  });

  await new Promise((resolve) => {
    chrome.runtime.sendMessage({
      action: 'registerNamedDownload',
      url: blobUrl,
      filename: finalName,
      ticket: claim ? claim.ticket : null,
      batchId: claim ? claim.batchId : null,
      runId: claim ? claim.runId : null,
      chunkNum: chunkIdx,
      variant: variant
    }, () => {
      void chrome.runtime.lastError;
      startDownload();
      resolve();
    });
  });

  return { filename: filename, finalName: finalName, chunkIdx: chunkIdx, variant: variant };
}

/* --- Native Web Audio API Smart Silence Trimming & Pause Compression --- */
async function trimSilenceFromAudioBlob(blob, thresholdDb = -45, maxPauseMs = 350, targetPauseMs = 200) {
  try {
    const arrayBuffer = await blob.arrayBuffer();
    const audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    const audioBuffer = await audioCtx.decodeAudioData(arrayBuffer);
    
    const numChannels = audioBuffer.numberOfChannels;
    const sampleRate = audioBuffer.sampleRate;
    const length = audioBuffer.length;
    
    const threshold = Math.pow(10, thresholdDb / 20); // -45dB is ~0.0056
    const windowSize = Math.floor(sampleRate * 0.01); // 10ms analysis window
    
    const maxPauseSamples = Math.floor(sampleRate * (maxPauseMs / 1000));
    const targetPauseSamples = Math.floor(sampleRate * (targetPauseMs / 1000));
    const leadBuffer = Math.floor(sampleRate * 0.04); // 40ms safety lead-in
    const tailBuffer = Math.floor(sampleRate * 0.05); // 50ms safety tail

    // 1. Find overall speech start and end (trim outer dead air)
    let globalStart = 0;
    for (let i = 0; i < length; i += windowSize) {
      let maxAmp = 0;
      const end = Math.min(i + windowSize, length);
      for (let c = 0; c < numChannels; c++) {
        const ch = audioBuffer.getChannelData(c);
        for (let j = i; j < end; j++) {
          const amp = Math.abs(ch[j]);
          if (amp > maxAmp) maxAmp = amp;
        }
      }
      if (maxAmp >= threshold) {
        globalStart = Math.max(0, i - leadBuffer);
        break;
      }
    }

    let globalEnd = length;
    for (let i = length; i > 0; i -= windowSize) {
      let maxAmp = 0;
      const start = Math.max(0, i - windowSize);
      for (let c = 0; c < numChannels; c++) {
        const ch = audioBuffer.getChannelData(c);
        for (let j = start; j < i; j++) {
          const amp = Math.abs(ch[j]);
          if (amp > maxAmp) maxAmp = amp;
        }
      }
      if (maxAmp >= threshold) {
        globalEnd = Math.min(length, i + tailBuffer);
        break;
      }
    }

    if (globalStart >= globalEnd) {
      audioCtx.close();
      return blob;
    }

    // 2. Identify continuous speech blocks and compress unnaturally long pauses (>350ms)
    const speechBlocks = [];
    let currentBlockStart = null;
    let silenceStart = null;

    for (let i = globalStart; i < globalEnd; i += windowSize) {
      let maxAmp = 0;
      const end = Math.min(i + windowSize, globalEnd);
      for (let c = 0; c < numChannels; c++) {
        const ch = audioBuffer.getChannelData(c);
        for (let j = i; j < end; j++) {
          const amp = Math.abs(ch[j]);
          if (amp > maxAmp) maxAmp = amp;
        }
      }

      const isSpeech = maxAmp >= threshold;
      if (isSpeech) {
        if (currentBlockStart === null) {
          currentBlockStart = Math.max(globalStart, i - leadBuffer);
        }
        silenceStart = null;
      } else {
        if (currentBlockStart !== null) {
          if (silenceStart === null) {
            silenceStart = i;
          }
          // If silent gap exceeds maxPauseMs, close the current speech block
          if (i - silenceStart >= maxPauseSamples) {
            const blockEnd = Math.min(globalEnd, silenceStart + tailBuffer);
            speechBlocks.push({ start: currentBlockStart, end: blockEnd });
            currentBlockStart = null;
            silenceStart = null;
          }
        }
      }
    }

    if (currentBlockStart !== null) {
      speechBlocks.push({ start: currentBlockStart, end: globalEnd });
    }

    if (speechBlocks.length === 0) {
      audioCtx.close();
      return blob;
    }

    // 3. Assemble compressed audio with clean 200ms natural pauses
    let totalOutputSamples = 0;
    for (let b = 0; b < speechBlocks.length; b++) {
      totalOutputSamples += (speechBlocks[b].end - speechBlocks[b].start);
      if (b < speechBlocks.length - 1) {
        totalOutputSamples += targetPauseSamples;
      }
    }

    const outputBuffer = audioCtx.createBuffer(numChannels, totalOutputSamples, sampleRate);

    for (let c = 0; c < numChannels; c++) {
      const src = audioBuffer.getChannelData(c);
      const dest = outputBuffer.getChannelData(c);
      let writePos = 0;

      for (let b = 0; b < speechBlocks.length; b++) {
        const block = speechBlocks[b];
        const blockLen = block.end - block.start;
        dest.set(src.subarray(block.start, block.end), writePos);

        // Apply smooth 4ms anti-pop crossfades at block transitions
        const fadeSamples = Math.min(Math.floor(sampleRate * 0.004), Math.floor(blockLen / 2));
        if (b > 0) {
          for (let f = 0; f < fadeSamples; f++) {
            dest[writePos + f] *= (f / fadeSamples);
          }
        }
        if (b < speechBlocks.length - 1) {
          for (let f = 0; f < fadeSamples; f++) {
            dest[writePos + blockLen - 1 - f] *= (f / fadeSamples);
          }
        }

        writePos += blockLen;
        if (b < speechBlocks.length - 1) {
          writePos += targetPauseSamples;
        }
      }
    }

    const wavBlob = audioBufferToWavBlob(outputBuffer);
    audioCtx.close();
    return wavBlob;
  } catch (err) {
    console.error('Silence trimming fallback to original:', err);
    return blob;
  }
}

function audioBufferToWavBlob(buffer) {
  const numChannels = buffer.numberOfChannels;
  const sampleRate = buffer.sampleRate;
  const format = 1;
  const bitDepth = 16;
  
  let result;
  if (numChannels === 2) {
    const l = buffer.getChannelData(0);
    const r = buffer.getChannelData(1);
    result = new Float32Array(l.length + r.length);
    let idx = 0;
    for (let i = 0; i < l.length; i++) {
      result[idx++] = l[i];
      result[idx++] = r[i];
    }
  } else {
    result = buffer.getChannelData(0);
  }
  
  const bytesPerSample = bitDepth / 8;
  const blockAlign = numChannels * bytesPerSample;
  const dataSize = result.length * bytesPerSample;
  const bufferSize = 44 + dataSize;
  const arrayBuffer = new ArrayBuffer(bufferSize);
  const view = new DataView(arrayBuffer);
  
  writeWavHeader(view, numChannels, sampleRate, format, bitDepth, dataSize);
  
  let offset = 44;
  for (let i = 0; i < result.length; i++, offset += 2) {
    const s = Math.max(-1, Math.min(1, result[i]));
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7FFF, true);
  }
  
  return new Blob([arrayBuffer], { type: 'audio/wav' });
}

function writeWavHeader(view, numChannels, sampleRate, format, bitDepth, dataSize) {
  const writeStr = (off, str) => {
    for (let i = 0; i < str.length; i++) view.setUint8(off + i, str.charCodeAt(i));
  };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, format, true);
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * numChannels * (bitDepth / 8), true);
  view.setUint16(32, numChannels * (bitDepth / 8), true);
  view.setUint16(34, bitDepth, true);
  writeStr(36, 'data');
  view.setUint32(40, dataSize, true);
}

/* --- Voice Distortion & Glitch Detector --- */
async function detectAudioDistortion(blob) {
  try {
    const arrayBuffer = await blob.arrayBuffer();
    const audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    const audioBuffer = await audioCtx.decodeAudioData(arrayBuffer);
    const data = audioBuffer.getChannelData(0);
    const sampleRate = audioBuffer.sampleRate;
    const duration = audioBuffer.duration;
    
    const windowSize = Math.floor(sampleRate * 0.1);
    const regions = [];
    
    for (let i = 0; i < data.length; i += windowSize) {
      const end = Math.min(i + windowSize, data.length);
      let clippedCount = 0;
      let glitchCount = 0;
      
      for (let j = i; j < end; j++) {
        const amp = Math.abs(data[j]);
        if (amp >= 0.98) clippedCount++;
        if (j > i && Math.abs(data[j] - data[j - 1]) > 0.6) glitchCount++;
      }
      
      if (clippedCount > 10 || glitchCount > 20) {
        regions.push({ start: i / sampleRate, end: end / sampleRate });
      }
    }
    
    audioCtx.close();
    
    const merged = [];
    for (const r of regions) {
      if (merged.length === 0) {
        merged.push({ ...r });
      } else {
        const last = merged[merged.length - 1];
        if (r.start - last.end < 0.4) {
          last.end = r.end;
        } else {
          merged.push({ ...r });
        }
      }
    }
    return { duration, distortionRegions: merged };
  } catch (err) {
    return { duration: 0, distortionRegions: [] };
  }
}

/* --- Serial Speed Button Handler --- */
const SPEED_STEPS = [1, 1.1, 1.25, 1.4, 1.5, 1.75, 2];

function cycleSpeed(btnEl, audioEl) {
  const currentSpeed = parseFloat(btnEl.dataset.speed || '1');
  let nextIdx = SPEED_STEPS.indexOf(currentSpeed) + 1;
  if (nextIdx >= SPEED_STEPS.length) nextIdx = 0;
  
  const newSpeed = SPEED_STEPS[nextIdx];
  btnEl.dataset.speed = newSpeed;
  btnEl.textContent = `Speed: ${newSpeed}x`;
  if (audioEl) {
    audioEl.playbackRate = newSpeed;
  }
}

/* --- Real-time Queue ETA Tracker --- */
let etaBatchStartTime = null;

function resetEtaTracker() {
  etaBatchStartTime = Date.now();
  const etaEl = document.getElementById('qsEta');
  if (etaEl) etaEl.textContent = '⏱️ ETA: Calculating...';
}

function updateEtaCounter(completedCount, totalCount) {
  const etaEl = document.getElementById('qsEta');
  if (!etaEl || !etaBatchStartTime || completedCount === 0) return;
  
  const elapsedSeconds = (Date.now() - etaBatchStartTime) / 1000;
  const avgTimePerChunk = elapsedSeconds / completedCount;
  const remainingChunks = totalCount - completedCount;
  const remainingSeconds = Math.max(0, Math.round(remainingChunks * avgTimePerChunk));
    const mins = Math.floor(remainingSeconds / 60);
    const secs = remainingSeconds % 60;
    const formattedTime = `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
    
    etaEl.textContent = `⏱️ ETA: ~${formattedTime}`;
}

async function deleteAudioFromLibrary(id) {
  if (!audioDb) await initAudioDB();
  return new Promise((resolve, reject) => {
    const tx = audioDb.transaction('audios', 'readwrite');
    const store = tx.objectStore('audios');
    store.delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = (e) => reject(e);
  });
}

async function clearAudioLibrary() {
  if (!audioDb) await initAudioDB();
  return new Promise((resolve, reject) => {
    const tx = audioDb.transaction('audios', 'readwrite');
    const store = tx.objectStore('audios');
    store.clear();
    tx.oncomplete = () => resolve();
    tx.onerror = (e) => reject(e);
  });
}

let currentLibrarySortOrder = 'newest';

/* --- Audio Library UI Renderer --- */
async function renderAudioLibrary() {
  if (!audioLibraryList) return;
  let items = await getAllAudiosFromLibrary();

  const countBadge = document.getElementById('libraryCountBadge');
  if (countBadge) {
    countBadge.textContent = `(${items.length} ${items.length === 1 ? 'audio' : 'audios'})`;
  }

  const sortBtn = document.getElementById('librarySortBtn');
  if (sortBtn) {
    sortBtn.textContent = currentLibrarySortOrder === 'newest' ? 'Newest' : 'Oldest';
    sortBtn.onclick = () => {
      currentLibrarySortOrder = currentLibrarySortOrder === 'newest' ? 'oldest' : 'newest';
      renderAudioLibrary();
    };
  }

  if (items.length === 0) {
    audioLibraryList.innerHTML = `
      <div style="text-align: center; color: var(--text-secondary); padding: 30px 10px; font-size: 12px;">
        No audio in the library yet.<br>Generate a batch to collect the first take and its re-takes.
      </div>`;
    return;
  }

  items.sort((a, b) => {
    const timeA = a.timestamp || 0;
    const timeB = b.timestamp || 0;
    if (currentLibrarySortOrder === 'newest') {
      return timeB - timeA;
    } else {
      return timeA - timeB;
    }
  });

  let html = '';
  items.forEach(v => {
    const audioUrl = URL.createObjectURL(v.blob);
    const isDistorted = v.distortionRegions && v.distortionRegions.length > 0;
    const statusBadgeHtml = isDistorted ? 
      `<span style="font-size: 10px; padding: 2px 6px; border-radius: 4px; background: rgba(255, 69, 58, 0.2); color: var(--color-danger); border: 1px solid rgba(255,69,58,0.4); display: inline-flex; align-items: center; gap: 4px;"><svg viewBox="0 0 24 24" width="11" height="11" stroke="currentColor" stroke-width="2.5" fill="none" stroke-linecap="round" stroke-linejoin="round"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"></path><line x1="12" y1="9" x2="12" y2="13"></line><line x1="12" y1="17" x2="12.01" y2="17"></line></svg> Distortion</span>` : 
      `<span style="font-size: 10px; padding: 2px 6px; border-radius: 4px; background: rgba(48, 209, 88, 0.15); color: var(--color-success); display: inline-flex; align-items: center; gap: 4px;"><svg viewBox="0 0 24 24" width="11" height="11" stroke="currentColor" stroke-width="2.5" fill="none" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"></polyline></svg> Clean</span>`;
      
    const dateObj = new Date(v.timestamp || Date.now());
    const timeStr = dateObj.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const targetAudioId = `audio_${v.id || (v.chunkIndex + '_' + v.variant)}`;

    html += `
      <div class="card" style="margin-bottom: 6px; padding: 10px; background: rgba(0,0,0,0.3); border: 1px solid rgba(255,255,255,0.08); border-radius: 8px;">
        <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 6px;">
          <div>
            <span style="font-size: 12px; font-weight: 700; color: #fff;">Chunk ${v.chunkIndex}${v.variant}</span>
            <span style="font-size: 10px; color: var(--text-secondary); margin-left: 6px;">(${timeStr})</span>
          </div>
          <div style="display: flex; align-items: center; gap: 6px;">
            ${statusBadgeHtml}
            <button class="delete-audio-btn" data-id="${v.id}" title="Remove audio" style="background: transparent; border: none; color: var(--color-danger); cursor: pointer; padding: 2px 4px; display: inline-flex; align-items: center; line-height: 1;"><svg viewBox="0 0 24 24" width="13" height="13" stroke="currentColor" stroke-width="2.5" fill="none" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg></button>
          </div>
        </div>
        
        <audio controls id="${targetAudioId}" src="${audioUrl}" style="width: 100%; height: 36px; margin-bottom: 6px; border-radius: 6px;"></audio>
        
        <div style="display: flex; justify-content: space-between; align-items: center; gap: 6px;">
          <button class="btn btn-outline speed-cycle-btn" data-target="${targetAudioId}" data-speed="1" style="padding: 4px 8px; font-size: 10px; flex: none;">Speed: 1x</button>
          <a href="${audioUrl}" download="Chunk_${v.chunkIndex}${v.variant && v.variant !== 'a' ? v.variant : ''}_trimmed.wav" class="btn btn-primary" style="padding: 4px 10px; font-size: 10px; flex: none; text-decoration: none; background: #30d158; color: #000; font-weight: 600; display: inline-flex; align-items: center; gap: 4px;"><svg viewBox="0 0 24 24" width="12" height="12" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round"><circle cx="6" cy="6" r="3"></circle><circle cx="6" cy="18" r="3"></circle><line x1="20" y1="4" x2="8.12" y2="15.88"></line><line x1="14.47" y1="14.48" x2="20" y2="20"></line><line x1="8.12" y1="8.12" x2="12" y2="12"></line></svg> Download (Silence Removed)</a>
        </div>
      </div>`;
  });
  
  audioLibraryList.innerHTML = html;
  
  // Bind sort change
  if (sortSelect) {
    sortSelect.onchange = () => renderAudioLibrary();
  }

  // Bind individual delete cross buttons
  document.querySelectorAll('.delete-audio-btn').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      const id = e.currentTarget.dataset.id;
      if (id) {
        await deleteAudioFromLibrary(isNaN(id) ? id : parseInt(id, 10));
        renderAudioLibrary();
      }
    });
  });

  // Bind speed buttons
  document.querySelectorAll('.speed-cycle-btn').forEach(btn => {
    btn.addEventListener('click', (e) => {
      const targetId = e.currentTarget.dataset.target;
      const audioEl = document.getElementById(targetId);
      cycleSpeed(e.currentTarget, audioEl);
    });
  });

  // Bind Master Audio Merger
  const mergeMasterBtn = document.getElementById('mergeMasterBtn');
  if (mergeMasterBtn) {
    mergeMasterBtn.onclick = async () => {
      const items = await getAllAudiosFromLibrary();
      if (items.length === 0) {
        alert("No audios in library to merge yet!");
        return;
      }
      
      const chunkMap = {};
      items.forEach(item => {
        if (!chunkMap[item.chunkIndex]) chunkMap[item.chunkIndex] = item;
      });
      
      const sortedChunks = Object.keys(chunkMap).sort((a,b) => a - b).map(idx => chunkMap[idx]);
      
      try {
        mergeMasterBtn.innerHTML = `<svg viewBox="0 0 24 24" width="15" height="15" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18V5l12-2v13"></path><circle cx="6" cy="18" r="3"></circle><circle cx="18" cy="16" r="3"></circle></svg> <span>Merging Chunks...</span>`;
        const masterBlob = await mergeAudioBlobs(sortedChunks.map(c => c.blob));
        
        const masterUrl = URL.createObjectURL(masterBlob);
        const prefixInput = document.getElementById('renamePrefix');
        const prefix = (prefixInput && prefixInput.value) ? prefixInput.value.trim() : 'Script';
        downloadNamedBlob(masterUrl, `${prefix} - Merged.wav`);
        
        mergeMasterBtn.innerHTML = `<svg viewBox="0 0 24 24" width="15" height="15" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18V5l12-2v13"></path><circle cx="6" cy="18" r="3"></circle><circle cx="18" cy="16" r="3"></circle></svg> <span>Download Merged Track</span> <span style="font-size: 10px; font-weight: 500; opacity: 0.85; background: rgba(255, 255, 255, 0.2); padding: 2px 6px; border-radius: 4px;">Trimmed WAV</span>`;
      } catch (err) {
        console.error('Merge audio failed:', err);
        alert("Failed to merge audio chunks: " + err.message);
        mergeMasterBtn.innerHTML = `<svg viewBox="0 0 24 24" width="15" height="15" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18V5l12-2v13"></path><circle cx="6" cy="18" r="3"></circle><circle cx="18" cy="16" r="3"></circle></svg> <span>Download Merged Track</span> <span style="font-size: 10px; font-weight: 500; opacity: 0.85; background: rgba(255, 255, 255, 0.2); padding: 2px 6px; border-radius: 4px;">Trimmed WAV</span>`;
      }
    };
  }
}

async function mergeAudioBlobs(blobs) {
  if (blobs.length === 0) throw new Error("No blobs to merge");
  if (blobs.length === 1) return blobs[0];
  
  const audioCtx = new (window.AudioContext || window.webkitAudioContext)();
  const audioBuffers = [];
  
  for (const b of blobs) {
    const ab = await b.arrayBuffer();
    const decoded = await audioCtx.decodeAudioData(ab);
    audioBuffers.push(decoded);
  }
  
  const numChannels = audioBuffers[0].numberOfChannels;
  const sampleRate = audioBuffers[0].sampleRate;
  let totalLength = 0;
  audioBuffers.forEach(b => { totalLength += b.length; });
  
  const mergedBuffer = audioCtx.createBuffer(numChannels, totalLength, sampleRate);
  for (let c = 0; c < numChannels; c++) {
    const destChannel = mergedBuffer.getChannelData(c);
    let offset = 0;
    for (const b of audioBuffers) {
      const srcChannel = b.getChannelData(c);
      destChannel.set(srcChannel, offset);
      offset += b.length;
    }
  }
  
  const wavBlob = audioBufferToWavBlob(mergedBuffer);
  audioCtx.close();
  return wavBlob;
}

async function triggerAutoMasterMerge() {
  const autoMergeToggle = document.getElementById('autoMergeToggle');
  const isAutoActive = autoMergeToggle ? autoMergeToggle.checked : false;
  if (!isAutoActive) return;

  setTimeout(async () => {
    try {
      const items = await getAllAudiosFromLibrary();
      if (items.length === 0) return;

      const chunkMap = {};
      items.forEach(item => {
        if (!chunkMap[item.chunkIndex]) chunkMap[item.chunkIndex] = item;
      });

      const sortedChunks = Object.keys(chunkMap).sort((a,b) => a - b).map(idx => chunkMap[idx]);
      if (sortedChunks.length === 0) return;

      console.log(`[Popup] Auto-merging ${sortedChunks.length} audio chunks...`);
      const masterBlob = await mergeAudioBlobs(sortedChunks.map(c => c.blob));

      const masterUrl = URL.createObjectURL(masterBlob);
      const prefixInput = document.getElementById('renamePrefix');
      const prefix = (prefixInput && prefixInput.value) ? prefixInput.value.trim() : 'Script';
      downloadNamedBlob(masterUrl, `${prefix} - Merged.wav`);
      console.log('[Popup] Triggered auto-download for merged master audio:', `${prefix} - Merged.wav`);
    } catch (err) {
      console.error('[Popup] Auto master merge failed:', err);
    }
  }, 1500);
}

function formatDistortionTimes(regions) {
  return regions.map(r => `${formatTime(r.start)}-${formatTime(r.end)}`).join(', ');
}

function formatTime(secs) {
  const m = Math.floor(secs / 60);
  const s = Math.floor(secs % 60);
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}
/* ==========================================================================
   ANIMATED DROPDOWNS (v4.9.13)
   --------------------------------------------------------------------------
   Chrome draws a <select>'s option popup outside the page. It cannot be styled,
   positioned or animated at all — that OS box is why the settings rows felt
   dead. This replaces the POPUP only, not the select.

   The native <select> stays mounted, visible, and remains the single source of
   truth: popup.js keeps reading .value and listening for 'change' exactly as
   before. What changes is that it loses its arrow (appearance: none, see
   .ff-dd>select) and gets a transparent trigger over it that draws the chevron
   and opens the fixed listbox. Picking a row sets select.value and dispatches a
   bubbling 'change', which is byte-for-byte what a real selection did.

   The panel is position: fixed and parented to <body>, so no scrolling card
   can ever clip it.
   ========================================================================== */
const FF_DD_STAGGER_CAP = 8;   // steps before the per-row delay stops growing
const FF_DD_CLOSE_MS = 200;    // matches the panel's close transition
const FF_DD_GAP = 6;           // trigger-to-panel gap
const FF_DD_EDGE = 8;          // never closer than this to a viewport edge
const FF_DD_CHEVRON_SVG = '<svg class="ff-dd-chevron" viewBox="0 0 24 24" fill="none"' +
  ' stroke="currentColor" stroke-width="2.2" stroke-linecap="round"' +
  ' stroke-linejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>';
const FF_DD_CHECK_SVG = '<svg class="ff-dd-check" viewBox="0 0 24 24" width="13" height="13"' +
  ' fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"' +
  ' stroke-linejoin="round" aria-hidden="true"><path d="M20 6L9 17l-5-5"/></svg>';

let ffDdCurrent = null;

function ffDdLabel(select) {
  const row = select.closest('.toggle-row');
  const rowLabel = row && row.querySelector('.toggle-label');
  if (rowLabel && rowLabel.textContent.trim()) return rowLabel.textContent.trim();
  return select.getAttribute('aria-label') || select.title || 'Options';
}

// Place the panel against its trigger: right-aligned, clamped to the viewport,
// and flipped above the trigger when there is more room there.
function ffDdPosition(dd) {
  const panel = dd.panel;
  const rect = dd.trigger.getBoundingClientRect();
  // A control inside a collapsed card has no box; showing the panel at its
  // static position there would drop a stray listbox at the bottom of the page.
  if (!rect.width && !rect.height) {
    ffDdClose(dd);
    return;
  }

  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const maxWidth = vw - FF_DD_EDGE * 2;
  const width = Math.min(Math.max(rect.width, dd.minWidth), maxWidth);
  let left = rect.right - width;
  left = Math.max(FF_DD_EDGE, Math.min(left, vw - width - FF_DD_EDGE));

  // Width first, then measure: a narrower panel re-wraps its labels, which
  // changes the height the flip test depends on.
  panel.style.width = Math.round(width) + 'px';
  panel.style.left = Math.round(left) + 'px';
  panel.style.maxHeight = '';
  panel.style.top = '0px';
  panel.style.bottom = '';

  const panelH = panel.offsetHeight;
  const below = vh - rect.bottom - FF_DD_GAP - FF_DD_EDGE;
  const above = rect.top - FF_DD_GAP - FF_DD_EDGE;
  const up = panelH > below && above > below;

  panel.style.maxHeight = Math.max(96, Math.round(up ? above : below)) + 'px';

  if (up) {
    panel.classList.add('ff-dd-up');
    panel.style.top = '';
    panel.style.bottom = Math.round(vh - rect.top + FF_DD_GAP) + 'px';
  } else {
    panel.classList.remove('ff-dd-up');
    panel.style.bottom = '';
    panel.style.top = Math.round(rect.bottom + FF_DD_GAP) + 'px';
  }
}

// Rebuild the rows from the live <option> list. Called on open, so a select
// whose options are filled in later still shows the truth.
function ffDdRebuild(dd) {
  const select = dd.select;
  const panel = dd.panel;
  const chosen = select.value;
  let step = 0;

  panel.textContent = '';

  Array.prototype.forEach.call(select.options, (opt) => {
    if (opt.hidden || opt.style.display === 'none') return;

    const on = opt.value === chosen;
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'ff-dd-option';
    row.setAttribute('role', 'option');
    row.setAttribute('aria-selected', on ? 'true' : 'false');
    row.style.setProperty('--ff-i', String(Math.min(step, FF_DD_STAGGER_CAP)));
    step++;

    if (opt.disabled) {
      row.disabled = true;
      row.setAttribute('aria-disabled', 'true');
    } else {
      row.addEventListener('click', () => ffDdChoose(dd, opt.value));
    }

    const label = document.createElement('span');
    label.className = 'ff-dd-option-label';
    label.textContent = opt.textContent.replace(/\s+/g, ' ').trim();
    row.appendChild(label);
    if (on) row.insertAdjacentHTML('beforeend', FF_DD_CHECK_SVG);

    panel.appendChild(row);
  });
}

function ffDdOpen(dd) {
  if (dd.select.disabled) return;
  if (ffDdCurrent && ffDdCurrent !== dd) ffDdClose(ffDdCurrent);

  ffDdRebuild(dd);

  const panel = dd.panel;
  ffDdCurrent = dd;
  dd.open = true;

  // The list reads at the size of the control it belongs to.
  panel.style.fontSize = window.getComputedStyle(dd.select).fontSize;

  panel.style.display = 'block';
  panel.scrollTop = 0;
  panel.classList.remove('is-open');
  ffDdPosition(dd);
  if (!dd.open) return;   // ffDdPosition closes a control with no box

  dd.wrap.classList.add('is-open');
  dd.trigger.setAttribute('aria-expanded', 'true');

  // One frame with the closed transform in place, then the transition has
  // somewhere to come from.
  requestAnimationFrame(() => {
    if (!dd.open) return;
    panel.classList.add('is-open');
    const focusTarget = panel.querySelector('.ff-dd-option[aria-selected="true"]')
      || panel.querySelector('.ff-dd-option:not(:disabled)');
    if (focusTarget) focusTarget.focus({ preventScroll: true });
  });
}

function ffDdClose(dd, focusTrigger) {
  if (!dd || !dd.open) return;
  dd.open = false;
  if (ffDdCurrent === dd) ffDdCurrent = null;

  dd.panel.classList.remove('is-open');
  dd.wrap.classList.remove('is-open');
  dd.trigger.setAttribute('aria-expanded', 'false');

  // A dd that keeps extra state in sync (the narrator's aria-hidden) hooks in
  // here, so a close driven by the outside-click handler behaves identically to
  // one driven by its own trigger.
  if (typeof dd.onClose === 'function') dd.onClose();

  clearTimeout(dd.closeTimer);
  dd.closeTimer = setTimeout(() => {
    if (!dd.open) dd.panel.style.display = 'none';
  }, FF_DD_CLOSE_MS);

  if (focusTrigger) dd.trigger.focus({ preventScroll: true });
}

function ffDdChoose(dd, value) {
  const select = dd.select;
  const changed = select.value !== value;
  select.value = value;
  ffDdClose(dd, true);
  if (changed) select.dispatchEvent(new Event('change', { bubbles: true }));
}

function ffDdBuild(select) {
  if (select.dataset.ffDd || select.multiple || select.size > 1) return;
  select.dataset.ffDd = '1';

  const wrap = document.createElement('div');
  wrap.className = 'ff-dd';

  // An inline px width moves to the wrapper, which has to be the same box the
  // select was for the trigger to sit exactly on top of it.
  const inlineWidth = (select.style.width || '').trim();
  const px = /^(\d+(?:\.\d+)?)px$/i.exec(inlineWidth);
  if (px) {
    wrap.style.width = px[1] + 'px';
    select.style.width = '100%';
    if (parseFloat(px[1]) <= 110) wrap.classList.add('ff-dd-compact');
  }
  // The log filter is a pill, so its focus ring has to be round too.
  if (select.classList.contains('log-source-select')) wrap.classList.add('ff-dd-pill');

  select.parentNode.insertBefore(wrap, select);
  wrap.appendChild(select);

  const trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.className = 'ff-dd-trigger';
  trigger.setAttribute('aria-haspopup', 'listbox');
  trigger.setAttribute('aria-expanded', 'false');
  trigger.setAttribute('aria-label', ffDdLabel(select));
  trigger.innerHTML = FF_DD_CHEVRON_SVG;
  wrap.appendChild(trigger);

  const panel = document.createElement('div');
  panel.className = 'ff-dd-panel';
  panel.setAttribute('role', 'listbox');
  panel.setAttribute('aria-label', trigger.getAttribute('aria-label'));
  document.body.appendChild(panel);

  // The select keeps its painted value and its value/change contract, but the
  // trigger owns pointer and keyboard interaction from here on.
  select.setAttribute('tabindex', '-1');
  select.setAttribute('aria-hidden', 'true');

  const dd = {
    select: select,
    wrap: wrap,
    trigger: trigger,
    panel: panel,
    // The listbox is never narrower than a comfortable reading width, which the
    // 170px trigger here and the ~120px log pill both fall short of.
    minWidth: wrap.classList.contains('ff-dd-pill') ? 152 : 196,
    open: false,
    closeTimer: 0
  };
  select.__ffDd = dd;

  trigger.addEventListener('click', (event) => {
    event.preventDefault();
    if (dd.open) ffDdClose(dd, true); else ffDdOpen(dd);
  });

  trigger.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      ffDdOpen(dd);
    } else if (event.key === 'Escape') {
      ffDdClose(dd);
    }
  });

  panel.addEventListener('keydown', (event) => {
    const rows = Array.prototype.slice.call(panel.querySelectorAll('.ff-dd-option:not(:disabled)'));
    const index = rows.indexOf(document.activeElement);

    if (event.key === 'ArrowDown') {
      event.preventDefault();
      (rows[Math.min(index + 1, rows.length - 1)] || rows[0]).focus();
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      (rows[Math.max(index - 1, 0)] || rows[0]).focus();
    } else if (event.key === 'Home') {
      event.preventDefault();
      if (rows[0]) rows[0].focus();
    } else if (event.key === 'End') {
      event.preventDefault();
      if (rows.length) rows[rows.length - 1].focus();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      ffDdClose(dd, true);
    } else if (event.key === 'Tab') {
      ffDdClose(dd);
    }
  });

  // A select can be disabled or have its options rewritten after the fact; keep
  // the trigger honest rather than freezing the state it was built with.
  if (typeof MutationObserver === 'function') {
    const observer = new MutationObserver(() => {
      trigger.disabled = select.disabled;
      if (dd.open) ffDdRebuild(dd);
    });
    observer.observe(select, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['disabled', 'hidden', 'style']
    });
  }
}

function ffDdEnhanceAll() {
  Array.prototype.forEach.call(
    document.querySelectorAll('select:not([data-ff-dd])'),
    ffDdBuild
  );
}

document.addEventListener('pointerdown', (event) => {
  ffDdEnhanceAll();
  if (!ffDdCurrent) return;
  if (ffDdCurrent.panel.contains(event.target) || ffDdCurrent.wrap.contains(event.target)) return;
  ffDdClose(ffDdCurrent);
}, true);

document.addEventListener('focusin', (event) => {
  if (!ffDdCurrent) return;
  if (ffDdCurrent.panel.contains(event.target) || ffDdCurrent.wrap.contains(event.target)) return;
  ffDdClose(ffDdCurrent);
}, true);

// The panel is fixed, so it has to be re-placed whenever the page under it moves.
['scroll', 'resize'].forEach((type) => {
  window.addEventListener(type, (event) => {
    if (!ffDdCurrent) return;
    if (type === 'scroll' && ffDdCurrent.panel.contains(event.target)) return;
    ffDdPosition(ffDdCurrent);
  }, true);
});

ffDdEnhanceAll();
