// Backend-driven audio (v4.20.0).
//
// The 4 Dec 2026 HAR of a manual generation proves the whole flow:
//   POST https://api.fish.audio/task  ->  200, application/octet-stream,
//   the finished MP3 in the body (51,059 bytes) and `task-id` in the headers.
//   platform.r2.fish.audio, the URL the Download button fetches, returns the
//   exact same bytes (same length, same ID3 tag, same ETag).
//
// So the audio is taken from the generation response itself. These tests pin the
// rules that make that safe: the claim is armed before the click, a response is
// only accepted for a claim that is actually waiting, and the legacy Download
// button path survives as a fallback.
//
// Run: node --test tests/*.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CONTENT_SRC = fs.readFileSync(path.resolve(HERE, '..', 'content.js'), 'utf8');
const PAGE_HOOK_SRC = fs.readFileSync(path.resolve(HERE, '..', 'page-hook.js'), 'utf8');
const POPUP_SRC = fs.readFileSync(path.resolve(HERE, '..', 'popup.js'), 'utf8');

function extractFunction(src, name) {
  const start = src.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`no ${name}() found`);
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

function claimSandbox() {
  const helpers = ['normalizeTaskText', 'taskAudioDecision']
    .map((name) => extractFunction(CONTENT_SRC, name))
    .join('\n');
  const ttlMatch = CONTENT_SRC.match(/const RECENT_CHUNK_TEXT_TTL_MS = (\d+);/);
  const ttl = ttlMatch ? Number(ttlMatch[1]) : 15000;
  const context = { console };
  vm.createContext(context);
  // taskAudioDecision defaults its `recent` argument to the module-level list.
  vm.runInContext(
    `let recentChunkTexts = [];\nconst RECENT_CHUNK_TEXT_TTL_MS = ${ttl};\n${helpers}\n` +
    'this.decide = taskAudioDecision; this.norm = normalizeTaskText;',
    context);
  return context;
}

function makeClaim(overrides = {}) {
  return Object.assign({
    chunkNum: 3,
    text: 'Turn the desk lamp off.',
    armedAt: 1000,
    satisfied: false,
    audio: [],
    firstAt: 0
  }, overrides);
}

function capture(overrides = {}) {
  return Object.assign({
    taskId: 'b61cf5bf3c6649de8829a2b69f335840',
    text: 'Turn the desk lamp off.',
    byteLength: 51059,
    bytesBase64: 'SUQzAwAAAAAAOw==',
    at: 1500
  }, overrides);
}

test('the first response after the claim belongs to that chunk', () => {
  const ctx = claimSandbox();
  assert.equal(ctx.decide(makeClaim(), capture()), 'primary');
});

test('a response from before the claim existed is stale, not the chunk', () => {
  const ctx = claimSandbox();
  const claim = makeClaim({ armedAt: 5000 });
  assert.equal(ctx.decide(claim, capture({ at: 4999 })), 'stale');
});

test("the chunk that just finished cannot hand its late second take to the next one", () => {
  const ctx = claimSandbox();
  const recent = [{ text: 'Turn the desk lamp off.', at: 2000 }];
  const next = makeClaim({ text: 'Open the window.', armedAt: 5000 });

  // The page's own second take of the finished line, arriving after the next
  // chunk armed its claim. It is the finished chunk's audio, not this one's.
  assert.equal(ctx.decide(next, capture({ text: 'Turn the desk lamp off.', at: 5600 }), recent), 'orphan');

  // The line this chunk actually sent is still its own.
  assert.equal(ctx.decide(next, capture({ text: 'Open the window.', at: 5600 }), recent), 'primary');

  // Two consecutive chunks with the same line: the current claim wins, so a
  // duplicate line is never mistaken for the previous chunk's leftover.
  const same = makeClaim({ text: 'Turn the desk lamp off.', armedAt: 5000 });
  assert.equal(ctx.decide(same, capture({ text: 'Turn the desk lamp off.', at: 5600 }), recent), 'primary');

  // Once the memory has expired, that line could be a genuine new chunk.
  assert.equal(ctx.decide(next, capture({ text: 'Turn the desk lamp off.', at: 20000 }), recent), 'primary');
});

test('a finished chunk remembers its line just long enough to catch that take', () => {
  const body = extractFunction(CONTENT_SRC, 'releaseTaskClaim');
  assert.match(body, /recentChunkTexts\.push/);
  assert.match(body, /normalizeTaskText\(claim\.text\)/);
  assert.match(body, /RECENT_CHUNK_TEXT_TTL_MS/);
  assert.match(body, /taskClaim = null/);
});

// The pure rules above decide; this drives the real functions the chunk loop
// calls, to prove a captured response actually lands on the claim that is being
// awaited and reaches the panel message with the chunk's own identity.
function captureSandbox() {
  const names = [
    'normalizeTaskText', 'taskAudioDecision', 'armTaskClaim', 'releaseTaskClaim',
    'handleTaskAudioCapture', 'waitForCapturedAudio'
  ];
  const helpers = names.map((name) => extractFunction(CONTENT_SRC, name)).join('\n');
  const constant = (name, fallback) => {
    const m = CONTENT_SRC.match(new RegExp(`const ${name} = (\\d+);`));
    return `const ${name} = ${m ? Number(m[1]) : fallback};`;
  };
  const context = { console, setInterval, clearInterval };
  vm.createContext(context);
  vm.runInContext(`
    let taskClaim = null;
    let lastTaskAudioNote = '';
    let recentChunkTexts = [];
    let isStopped = false;
    const logEntries = [];
    function logEvent(...args) { logEntries.push(args); }
    ${constant('BACKEND_AUDIO_TIMEOUT_MS', 30000)}
    ${constant('BOTH_TAKES_GRACE_MS', 4000)}
    ${constant('RECENT_CHUNK_TEXT_TTL_MS', 15000)}
    ${constant('RECENT_CHUNK_TEXT_KEEP', 5)}
    ${helpers}
    this.api = {
      armTaskClaim, releaseTaskClaim, handleTaskAudioCapture, waitForCapturedAudio,
      claim: () => taskClaim,
      logs: () => logEntries
    };
  `, context);
  return context;
}

test('a captured primary is the audio the chunk loop was waiting for', async () => {
  const ctx = captureSandbox();
  const claim = ctx.api.armTaskClaim({ chunkNum: 2, text: 'Turn the desk lamp off.' });
  ctx.api.handleTaskAudioCapture(capture({ at: Date.now() }));

  assert.equal(claim.satisfied, true, 'the first answer satisfies the claim');
  const takes = await ctx.api.waitForCapturedAudio(claim, 5000, false);
  assert.equal(takes.length, 1);
  assert.equal(takes[0].byteLength, 51059);
  assert.equal(takes[0].taskId, 'b61cf5bf3c6649de8829a2b69f335840');

  ctx.api.releaseTaskClaim(claim);
  assert.equal(ctx.api.claim(), null, 'a released claim takes nothing else');
});

test('a late second take is logged and never becomes the next chunk audio', () => {
  const ctx = captureSandbox();
  const first = ctx.api.armTaskClaim({ chunkNum: 1, text: 'Turn the desk lamp off.' });
  ctx.api.handleTaskAudioCapture(capture({ at: Date.now() }));
  ctx.api.releaseTaskClaim(first);

  const next = ctx.api.armTaskClaim({ chunkNum: 2, text: 'Open the window.' });
  ctx.api.handleTaskAudioCapture(capture({ text: 'Turn the desk lamp off.', at: Date.now() }));
  assert.equal(next.satisfied, false);
  assert.equal(next.audio.length, 0);
  assert.ok(ctx.api.logs().some((l) => /late second take/.test(String(l[2]))),
    'the ignored take is explained in the log');
});

test('with no claim waiting, audio is ignored rather than guessed at', () => {
  const ctx = claimSandbox();
  assert.equal(ctx.decide(null, capture()), 'ignore');
});

test('an empty or unreadable capture is refused', () => {
  const ctx = claimSandbox();
  assert.equal(ctx.decide(makeClaim(), capture({ bytesBase64: '' })), 'ignore');
  assert.equal(ctx.decide(makeClaim(), { at: 1500 }), 'ignore');
});

test("the page's second take is the same line's extra take, never the next chunk's", () => {
  const ctx = claimSandbox();
  const claim = makeClaim({ satisfied: true, audio: [capture()] });
  assert.equal(ctx.decide(claim, capture({ taskId: 'second', at: 2600 })), 'extra');

  // A different line arriving while this claim is live is not this chunk's audio.
  assert.equal(ctx.decide(claim, capture({ text: 'A completely different line.', at: 2600 })), 'ignore');

  // Two takes is the maximum; a third is dropped.
  const full = makeClaim({ satisfied: true, audio: [capture(), capture({ taskId: 'second' })] });
  assert.equal(ctx.decide(full, capture({ taskId: 'third' })), 'ignore');
});

test('whitespace and line breaks in the generated text do not defeat the match', () => {
  const ctx = claimSandbox();
  assert.equal(ctx.decide(makeClaim({ satisfied: true, audio: [capture()] }),
    capture({ text: '  Turn the desk\n lamp   off. ' })), 'extra');
  assert.equal(ctx.norm(' a\n\nb  '), 'a b');
});

test('the claim is armed before Generate is clicked', () => {
  const start = CONTENT_SRC.indexOf('claim = armTaskClaim({');
  const click = CONTENT_SRC.indexOf('clickGenerate();', start);
  assert.ok(start > 0 && click > start, 'armTaskClaim and clickGenerate are both in the chunk loop');
  assert.ok(!CONTENT_SRC.slice(start, click).includes('await'),
    'nothing can await between arming the claim and spending the click');
});

test('the claim matches the tagged line but names the file from the chunk', () => {
  const start = CONTENT_SRC.indexOf('claim = armTaskClaim({');
  const arm = CONTENT_SRC.slice(start, CONTENT_SRC.indexOf('});', start));
  assert.match(arm, /text:\s*textForChunk/, 'the text the page actually sends is the match key');
  assert.match(arm, /displayText:\s*chunk/, 'naming keeps the chunk as written');

  const send = extractFunction(CONTENT_SRC, 'sendCapturedAudioToPanel');
  assert.match(send, /chunkText: claim\.displayText \|\| claim\.text/,
    'the panel must not name a file from an auto-tag prefix');
});

test('the capture wait is wall clock, and Generate is released after it', () => {
  const body = extractFunction(CONTENT_SRC, 'waitForCapturedAudio');
  assert.match(body, /Date\.now\(\) - startedAt >= timeoutMs/,
    'a backgrounded tab must not stretch the timeout by counting ticks');
  assert.match(CONTENT_SRC, /generationInFlight = false;\n\n    \/\/ Since the click/,
    'the capture path must clear the in-flight flag or the next Generate is ignored');
});

test('the page hook tees the response instead of replacing it', () => {
  const body = extractFunction(PAGE_HOOK_SRC, 'captureTaskResponse');
  assert.match(body, /res\.clone\(\)/, 'the page keeps its own Response body');
  assert.match(body, /get\('task-id'\)/, 'the task id comes from the response header');
  assert.match(body, /octet-stream/, 'only the audio response is taken');
  assert.match(body, /arrayBuffer\(\)/, 'the body is read as bytes');
});

test('the request text is read from parameters.text, the field that was observed', () => {
  const context = { console, JSON };
  vm.createContext(context);
  vm.runInContext(`${extractFunction(PAGE_HOOK_SRC, 'taskTextFromBody')}\nthis.read = taskTextFromBody;`, context);
  assert.equal(context.read(JSON.stringify({ parameters: { text: 'hello there' } })), 'hello there');
  assert.equal(context.read(JSON.stringify({ type: 'tts' })), '');
  assert.equal(context.read('not json'), '');
  assert.equal(context.read(undefined), '');
});

test('the base64 hand-off round-trips the bytes exactly', () => {
  const context = {
    console,
    btoa: (s) => Buffer.from(s, 'latin1').toString('base64'),
    Uint8Array
  };
  vm.createContext(context);
  vm.runInContext(`${extractFunction(PAGE_HOOK_SRC, 'bytesToBase64')}\nthis.encode = bytesToBase64;`, context);
  const bytes = Uint8Array.from([0, 1, 2, 250, 251, 255, 73, 68, 51]);
  const back = Buffer.from(context.encode(bytes), 'base64');
  assert.deepEqual([...back], [...bytes]);
  assert.equal(Buffer.from(context.encode(new Uint8Array(0)), 'base64').length, 0);
});

test('the panel answers the backend message and reuses one save path', () => {
  const handler = extractFunction(POPUP_SRC, 'handleBackendAudio');
  assert.match(handler, /saveChunkAudio\(claim, blob/, 'the captured audio goes through the shared save path');
  assert.match(handler, /sendResponse\(\{ ok: true, files \}\)/, 'the content script is told the save happened');

  const listenerAt = POPUP_SRC.indexOf("message.action !== 'backendAudio'");
  assert.ok(listenerAt > 0, 'a listener answers backendAudio');
  const listener = POPUP_SRC.slice(listenerAt, listenerAt + 400);
  assert.match(listener, /return true;/, 'the response is async, so the port must stay open');

  const save = extractFunction(POPUP_SRC, 'saveChunkAudio');
  assert.match(save, /trimSilenceFromAudioBlob/, 'trimming stays where it was');
  assert.match(save, /saveAudioToLibrary/, 'the library entry stays');
  assert.match(save, /registerNamedDownload/, 'the name is registered before the download starts');
  assert.match(save, /chrome\.downloads\.download/, 'the file is still written by Chrome');

  const legacy = POPUP_SRC.slice(POPUP_SRC.indexOf('chrome.downloads.onCreated.addListener'));
  assert.match(legacy.slice(0, 8000), /saveChunkAudio\(claim, rawBlob/,
    'the legacy download path calls the same function');
});

test('a normal chunk no longer clicks the page download button', () => {
  const start = CONTENT_SRC.indexOf('claim = armTaskClaim({');
  const legacy = CONTENT_SRC.indexOf('// ---- legacy fallback', start);
  const normalPath = CONTENT_SRC.slice(start, legacy);
  assert.ok(!/simulateClick\(btnsToClick/.test(normalPath),
    'the backend path must not click Download');
  assert.match(normalPath, /sendCapturedAudioToPanel/);
  assert.match(CONTENT_SRC.slice(legacy), /simulateClick\(btnsToClick\[0\]\)/,
    'the fallback still clicks Download the way v4.19.3 did');
});

// ---- the shipped page hook, driven with a stub page ------------------------
// page-hook.js is an IIFE that patches window.fetch, so these run the real file
// against a stub window and check exactly what it posts.

function hookSandbox(makeResponse) {
  const posted = [];
  const nativeCalls = [];
  const win = {
    postMessage(message, origin) { posted.push({ message, origin }); },
    fetch(input, init) {
      nativeCalls.push({ input, init });
      return Promise.resolve(makeResponse(nativeCalls.length));
    }
  };
  const context = {
    window: win,
    document: {
      documentElement: { setAttribute() {} },
      addEventListener() {},
      dispatchEvent() {}
    },
    location: { href: 'https://fish.audio/app/text-to-speech/', origin: 'https://fish.audio' },
    URL,
    btoa: (s) => Buffer.from(s, 'latin1').toString('base64'),
    Uint8Array,
    console
  };
  vm.createContext(context);
  vm.runInContext(PAGE_HOOK_SRC, context);
  return { context, posted, nativeCalls };
}

function taskResponse(bytes) {
  const copy = Buffer.from(bytes);
  const headers = {
    'task-id': 'b61cf5bf3c6649de8829a2b69f335840',
    'content-type': 'application/octet-stream'
  };
  return {
    status: 200,
    headers: { get: (name) => headers[String(name).toLowerCase()] || '' },
    clone() {
      return {
        arrayBuffer: async () => copy.buffer.slice(copy.byteOffset, copy.byteOffset + copy.byteLength)
      };
    },
    // Reading the original here would consume the page's own stream.
    arrayBuffer: async () => { throw new Error('the page response was consumed'); },
    body: {
      getReader() {
        let done = false;
        return {
          read: async () => (done ? { done: true } : ((done = true), { done: false, value: copy }))
        };
      }
    }
  };
}

test('the hook posts the generated bytes and leaves the page stream intact', async () => {
  const bytes = Buffer.from('ID3 fake mp3 payload', 'latin1');
  const { context, posted, nativeCalls } = hookSandbox(() => taskResponse(bytes));
  const body = JSON.stringify({ type: 'tts', parameters: { text: 'hello there', normalize: true } });

  const res = await context.window.fetch('https://api.fish.audio/task', { method: 'POST', body });
  await new Promise((r) => setTimeout(r, 30));

  assert.equal(nativeCalls.length, 1, 'the page request is issued exactly once');
  assert.equal(nativeCalls[0].init.method, 'POST');

  const msg = posted.map((p) => p.message).find((m) => m.kind === 'task-audio');
  assert.ok(msg, 'the audio was handed to the extension');
  assert.equal(msg.text, 'hello there', 'the line comes from parameters.text');
  assert.equal(msg.taskId, 'b61cf5bf3c6649de8829a2b69f335840');
  assert.equal(msg.byteLength, bytes.length);
  assert.deepEqual([...Buffer.from(msg.bytesBase64, 'base64')], [...bytes]);

  const read = await res.body.getReader().read();
  assert.deepEqual([...read.value], [...bytes], 'the page can still read its own response');
});

test('a rejected generation is reported instead of waited out', async () => {
  const { context, posted } = hookSandbox(() => ({
    status: 500,
    headers: { get: (name) => (String(name).toLowerCase() === 'content-type' ? 'application/json' : '') }
  }));
  await context.window.fetch('https://api.fish.audio/task', {
    method: 'POST',
    body: JSON.stringify({ parameters: { text: 'x', normalize: true } })
  });
  await new Promise((r) => setTimeout(r, 20));

  const failed = posted.map((p) => p.message).find((m) => m.kind === 'task-audio-failed');
  assert.ok(failed, 'the extension is told the generation was refused');
  assert.match(failed.reason, /HTTP 500/);
});
