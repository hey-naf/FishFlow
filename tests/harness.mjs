// Test harness for background.js.
//
// The service worker cannot be imported, so it is evaluated in a vm context with a
// stubbed `chrome`. Everything the naming and queue code touches is real: the same
// source file, the same listeners, the same storage round-trips. Only the browser
// is fake.
//
// Usage:
//   const w = createWorker();
//   w.setState({ automationActive: true, downloadPrefix: 'Ch 3' });
//   w.register(7);
//   const name = await w.download({ id: 1001, filename: 'uuid.wav' });
//
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WORKER = path.resolve(HERE, '..', 'background.js');

// Any unknown chrome.* path resolves to a callable that is itself a stub, so
// chrome.sidePanel.setPanelBehavior(...) works without being declared.
function deepStub() {
  const fn = function () { return Promise.resolve(); };
  return new Proxy(fn, {
    get(t, prop) {
      if (prop === 'then') return undefined;
      if (prop === 'toString' || prop === Symbol.toPrimitive) return () => '';
      if (prop in t) return t[prop];
      const child = deepStub();
      t[prop] = child;
      return child;
    },
    apply() { return Promise.resolve(); }
  });
}

export function createWorker(options = {}) {
  const store = { ...(options.storage || {}) };
  const sessionStore = { swInitLogged: Date.now(), ...(options.session || {}) };
  if (options.batches) store.faaBatches = options.batches;

  const state = {
    determining: null,
    onMessage: null,
    onStorageChanged: null,
    tabMessages: [],
    tabCalls: [],
    alarms: new Map(),
    tabsCreated: 0,
    downloads: [],
    storageGetUndefined: !!options.storageGetUndefined,
    tabs: options.tabs === undefined ? [{ id: 1 }] : options.tabs,
    tabReply: options.tabReply === undefined ? { ok: true } : options.tabReply
  };

  const chrome = deepStub();

  chrome.runtime = {
    id: 'test-ext-id',
    lastError: undefined,
    getManifest: () => ({ version: 'test' }),
    onMessage: { addListener: (fn) => { state.onMessage = fn; } },
    onInstalled: { addListener: (fn) => { state.onInstalled = fn; } },
    onStartup: { addListener: (fn) => { state.onStartup = fn; } },
    sendMessage: () => {},
    getURL: (p) => 'chrome-extension://test-ext-id/' + p
  };

  chrome.downloads = {
    onDeterminingFilename: { addListener: (fn) => { state.determining = fn; } },
    onCreated: { addListener: () => {} },
    onChanged: { addListener: (fn) => { state.onDownloadChanged = fn; } },
    // What is "already on disk". Tests set it with api.setDiskFiles(); the query is
    // honoured the way Chrome honours it, including filenameRegex and exists, so a
    // test cannot pass by having the worker skip the filter.
    search: (q, cb) => {
      let items = (state.diskFiles || []).slice();
      if (q && q.filenameRegex) {
        try {
          const re = new RegExp(q.filenameRegex, 'i');
          items = items.filter((d) => re.test(String(d.filename || '')));
        } catch (e) { items = []; }
      }
      if (q && q.exists === true) items = items.filter((d) => d.exists !== false);
      if (cb) cb(items);
    },
    cancel: (id, cb) => cb && cb(),
    erase: (q, cb) => cb && cb(),
    // Every download the worker starts, so tests can read what it wrote.
    download: (o, cb) => { state.downloads.push(o); if (cb) cb(1); }
  };

  chrome.storage = {
    local: {
      get: (keys, cb) => {
        // While the extension is reloaded Chrome can invoke the callback with no
        // result at all. Reproducing that here guards syncFromStorage().
        if (state.storageGetUndefined) {
          chrome.runtime.lastError = { message: 'No SW' };
          if (cb) cb(undefined);
          chrome.runtime.lastError = undefined;
          return Promise.resolve(undefined);
        }
        const list = Array.isArray(keys) ? keys : [keys];
        const out = {};
         for (const k of list) if (k in store) out[k] = structuredClone(store[k]);
        if (cb) cb(out);
        return Promise.resolve(out);
      },
      set: (obj, cb) => { Object.assign(store, structuredClone(obj)); if (cb) cb(); return Promise.resolve(); },
      remove: (keys, cb) => {
        const list = Array.isArray(keys) ? keys : [keys];
        for (const k of list) delete store[k];
        if (cb) cb();
        return Promise.resolve();
      }
    },
    // Session storage backs the "capture once per account per session" flag.
    // swInitLogged is pre-seeded so adding a real stub does not change the
    // startup log line the existing tests see.
    session: {
      get: (keys, cb) => {
        // get(null) means "everything", which the tagged-text export uses.
        let out = {};
        if (keys === null || keys === undefined) {
          out = { ...sessionStore };
        } else {
          const list = Array.isArray(keys) ? keys : [keys];
          for (const k of list) if (k in sessionStore) out[k] = sessionStore[k];
        }
        if (cb) cb(out);
        return Promise.resolve(out);
      },
      set: (obj, cb) => { Object.assign(sessionStore, obj); if (cb) cb(); return Promise.resolve(); },
      remove: (keys, cb) => {
        const list = Array.isArray(keys) ? keys : [keys];
        for (const k of list) delete sessionStore[k];
        if (cb) cb();
        return Promise.resolve();
      }
    },
    onChanged: { addListener: (fn) => { state.onStorageChanged = fn; } }
  };

  chrome.tabs = {
    query: (q, cb) => cb(state.tabs),
    sendMessage: (id, msg, cb) => {
      state.tabMessages.push(msg && msg.action);
      state.tabCalls.push({ id, message: structuredClone(msg) });
      if (state.tabs && !state.tabs.some((tab) => tab.id === id)) {
        chrome.runtime.lastError = { message: 'No tab with id: ' + id };
        if (cb) { Promise.resolve().then(() => { cb(undefined); chrome.runtime.lastError = undefined; }); return; }
        chrome.runtime.lastError = undefined;
        return Promise.resolve(undefined);
      }
      const reply = typeof state.tabReply === 'function' ? state.tabReply(msg, id) : state.tabReply;
      if (cb) { Promise.resolve(reply).then(cb); return; }
      return Promise.resolve(reply);
    },
    // The accounts ledger opens a background capture tab and closes it again.
    // These stubs keep that path rehearsable without a real browser.
    onRemoved: { addListener: () => {} },
    create: (options) => {
      state.tabsCreated += 1;
      return Promise.resolve(Object.assign({ id: 900 + state.tabsCreated }, options));
    },
    remove: () => Promise.resolve(),
    update: (id, info, cb) => {
      const tab = Object.assign({ id }, info);
      if (cb) cb(tab);
      return Promise.resolve(tab);
    }
  };

  chrome.notifications = { create: () => {}, clear: () => {}, onClicked: { addListener: () => {} } };
  chrome.sidePanel = { setPanelBehavior: () => Promise.resolve() };
  chrome.action = { setBadgeText: () => {}, setBadgeBackgroundColor: () => {} };
  state.management = structuredClone(options.management || []);
  state.managementCalls = [];
  chrome.management = {
    getSelf: () => ({ id: 'test-ext-id' }),
    getAll: async () => state.management,
    setEnabled: async (id, enabled) => {
      state.managementCalls.push({ id, enabled });
      const item = state.management.find((x) => x && x.id === id);
      if (!item) throw new Error('no such extension');
      item.enabled = enabled;
    }
  };
  chrome.alarms = {
    create: (name, info) => { state.alarms.set(name, info); },
    clear: (name) => { state.alarms.delete(name); return Promise.resolve(true); },
    onAlarm: { addListener: (fn) => { state.onAlarm = fn; } }
  };

  const timers = new Set();
  const timer = (fn, ms, ...args) => {
    const id = setTimeout(() => { timers.delete(id); fn(...args); }, ms);
    id.unref();
    timers.add(id);
    return id;
  };
  const interval = (fn, ms) => { const id = setInterval(fn, ms); id.unref(); timers.add(id); return id; };

  const sandbox = {
    chrome, console, setTimeout: timer, clearTimeout, setInterval: interval, clearInterval,
    Promise, Date, Math, JSON, URL,
    Blob: class {},
    importScripts: () => {}
  };
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;

  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(WORKER, 'utf8'), sandbox, { filename: 'background.js' });

  if (!state.determining) throw new Error('background.js did not register onDeterminingFilename');
  if (!state.onMessage) throw new Error('background.js did not register runtime.onMessage');

  const api = {
    store,
    sessionStore,
    state,
    dispose() { for (const id of timers) { clearTimeout(id); clearInterval(id); } },
    async alarm(name = 'fishflow-queue') {
      if (state.onAlarm) await state.onAlarm({ name });
    },

    // Fire the storage.onChanged listener the worker uses to pick up settings.
    setState(changes) {
      const payload = {};
      for (const [k, v] of Object.entries(changes)) payload[k] = { newValue: v };
      state.onStorageChanged(payload, 'local');
    },

    // content.js -> worker messages.
    send(message) {
      return new Promise((resolve) => {
        const handled = state.onMessage(message, {}, resolve);
        if (handled !== true) resolve(undefined);
      });
    },

    // Fires chrome.runtime.onInstalled, which an unpacked reload triggers.
    install(reason = 'update') {
      if (state.onInstalled) state.onInstalled({ reason });
    },

    register(chunkNum, variantsCount = 1, batchId = null, runId = null, ticket = null) {
      return api.send({ action: 'registerDownload', chunkNum, chunkText: 'text ' + chunkNum, variantsCount, batchId, runId, ticket });
    },

    // Pretend these downloads are on disk, as chrome.downloads.search would see them.
    setDiskFiles(items) { state.diskFiles = items || []; },

    // Chrome's final download event. Drives the proof that a file exists.
    completeDownload(id, filename) {
      if (!state.onDownloadChanged) throw new Error('no download onChanged listener');
      state.onDownloadChanged({ id, state: { current: 'complete' }, filename: filename ? { current: filename } : undefined });
    },

    interruptDownload(id) {
      if (!state.onDownloadChanged) throw new Error('no download onChanged listener');
      state.onDownloadChanged({ id, state: { current: 'interrupted' } });
    },

    setChunk(chunkNum) {
      return api.send({ action: 'setChunkNum', chunkNum, chunkText: 'text ' + chunkNum });
    },

    // One onDeterminingFilename event. Resolves with the suggested filename, or
    // null when the listener released the download untouched.
    download({ id, filename, url, byExtensionId, mime }) {
      return new Promise((resolve) => {
        let answered = false;
        const suggest = (opts) => {
          if (answered) return;
          answered = true;
          resolve(opts && opts.filename ? opts.filename : null);
        };
        state.determining({
          id,
          filename,
          url: url || 'blob:chrome-extension://test-ext-id/audio',
          byExtensionId: byExtensionId === undefined ? 'test-ext-id' : byExtensionId,
          mime: mime || 'audio/wav'
        }, suggest);
      });
    },

    // A download the fish.audio page started itself.
    pageDownload({ id, filename, url }) {
      return api.download({
        id,
        filename,
        url: url || 'blob:https://fish.audio/xyz',
        // null, not undefined: undefined means "default to our extension id".
        byExtensionId: null
      });
    },

    ping() {
      return api.send({ action: 'panelPing' });
    },

    panelClosed() {
      return api.send({ action: 'panelClosing' });
    }
  };

  return api;
}

// A batch record shaped the way queueGet() validates it: id, chunks, settings.
export function makeBatch(over = {}) {
  return {
    id: over.id || 'b-test',
    name: over.name || 'Batch 1',
    status: over.status || 'running',
    settings: {},
    chunks: over.chunks || [{ index: 0, status: 'done' }, { index: 1, status: 'generating' }],
    ...over
  };
}

// Small helper so a stuck promise fails the test instead of hanging the runner.
export function within(promise, ms = 2000) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('timed out after ' + ms + 'ms')), ms))
  ]);
}
