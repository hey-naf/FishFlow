// The per-profile codename that prefixes an exported log.
//
// Chrome does not expose the profile name or folder to an extension, so the code
// is minted once and kept in that profile's own chrome.storage.local. This loads
// the real block out of popup.js rather than a copy of it, so a change there that
// breaks the shape fails here.
//
// Run: node --test "tests/**/*.test.mjs"
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = fs.readFileSync(path.resolve(HERE, '..', 'popup.js'), 'utf8');

const START = SRC.indexOf('const PROFILE_ID_KEY');
const END_MARK = 'return `Profile ${profileCodename}`;';
const END = SRC.indexOf(END_MARK);
if (START < 0 || END < 0) throw new Error('profile block not found in popup.js');
// Cut through the function's closing brace whatever the line endings (CRLF).
const BLOCK = SRC.slice(START, SRC.indexOf('}', END + END_MARK.length) + 1);

// A tiny chrome.storage.local, with the same callback shape the panel uses.
function makeStorage(initial = {}) {
  const store = { ...initial };
  return {
    store,
    chrome: {
      runtime: { lastError: undefined },
      storage: {
        local: {
          get: (keys, cb) => {
            const out = {};
            for (const k of (Array.isArray(keys) ? keys : [keys])) if (k in store) out[k] = store[k];
            cb(out);
          },
          set: (obj, cb) => { Object.assign(store, obj); if (cb) cb(); }
        }
      }
    }
  };
}

function load(storage) {
  const factory = new Function('chrome', 'crypto', `${BLOCK}
    return { profileTag, loadProfileCodename, generateProfileCodename };`);
  return factory(storage.chrome, globalThis.crypto);
}

test('a generated codename is four characters with no lookalikes', () => {
  const api = load(makeStorage());
  const alphabet = /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}$/;
  for (let i = 0; i < 200; i++) {
    const id = api.generateProfileCodename();
    assert.match(id, alphabet, `bad codename: ${id}`);
    assert.doesNotMatch(id, /[IO01]/, `lookalike character in ${id}`);
  }
});

test('the first load mints a codename and keeps it', async () => {
  const s = makeStorage();
  const api = load(s);
  const id = await api.loadProfileCodename();
  assert.match(id, /^[A-Z0-9]{4}$/);
  assert.equal(s.store.faaProfileId, id, 'it is persisted for the next session');
});

test('the codename is stable across sessions', async () => {
  const first = makeStorage();
  const id = await load(first).loadProfileCodename();

  // A second panel open reads the same storage.
  const second = makeStorage(first.store);
  const again = await load(second).loadProfileCodename();
  assert.equal(again, id, 'a profile keeps its name');
});

test('a stored codename is reused, uppercased', async () => {
  const s = makeStorage({ faaProfileId: ' qvya ' });
  const api = load(s);
  assert.equal(await api.loadProfileCodename(), 'QVYA');
});

test('a corrupt stored value is replaced rather than used', async () => {
  const s = makeStorage({ faaProfileId: 'no good!' });
  const id = await load(s).loadProfileCodename();
  assert.match(id, /^[A-Z0-9]{4}$/);
  assert.notEqual(id, 'no good!');
});

test('profileTag reads "Profile XXXX"', async () => {
  const s = makeStorage({ faaProfileId: 'TY92' });
  const api = load(s);
  await api.loadProfileCodename();
  assert.equal(api.profileTag(), 'Profile TY92');
});

test('profileTag still works if called before the load finished', () => {
  const s = makeStorage({ faaProfileId: 'QYVA' });
  const api = load(s);
  // No await: the panel can export before the async read lands.
  assert.match(api.profileTag(), /^Profile [A-Z0-9]{4}$/);
});

// ---- the exported log's filename ----
// Same trick: the real function is lifted out of popup.js, with the clock and the
// profile tag injected, so the shape is pinned exactly rather than approximately.

const NAME_START = SRC.indexOf('function logDownloadName()');
const NAME_END_MARK = "return name.replace(/[\\\\/:*?\"<>|]/g, '.');";
const NAME_END = SRC.indexOf(NAME_END_MARK);
if (NAME_START < 0 || NAME_END < 0) throw new Error('logDownloadName not found in popup.js');
const NAME_BLOCK = SRC.slice(NAME_START, SRC.indexOf('}', NAME_END + NAME_END_MARK.length) + 1);

function buildName() {
  const factory = new Function('chrome', 'profileTag', 'Date', `${NAME_BLOCK}
    return logDownloadName;`);
  // 9.31.51 pm on 29 Oct 2026
  class FakeDate {
    getHours() { return 21; }
    getMinutes() { return 31; }
    getSeconds() { return 51; }
    getDate() { return 29; }
    getMonth() { return 9; }
    getFullYear() { return 2026; }
  }
  const chrome = { runtime: { getManifest: () => ({ version: '4.9.21' }) } };
  return factory(chrome, () => 'Profile QVYA', FakeDate)();
}

test('the log filename is FishFlow first, then the profile, with seconds', () => {
  assert.equal(
    buildName(),
    'FishFlow - Profile QVYA - v4.9.21 - 9.31.51 pm - 29.10.2026.txt'
  );
});

test('the log filename carries no folder and no illegal characters', () => {
  const name = buildName();
  assert.ok(!name.includes('/'), 'no subfolder: logs go to the normal download folder');
  assert.ok(!name.includes('\\'));
  assert.match(name, /^[^\\/:*?"<>|]+\.txt$/);
});
