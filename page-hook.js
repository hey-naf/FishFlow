// Runs in the page's MAIN world, not the extension's isolated world.
//
// The extension's other content script lives in an isolated world, where
// wrapping window.fetch has no effect on the page's own requests: each world has
// its own copy of the global. Declaring this script with "world": "MAIN" puts it
// in the same context as the site's code, so the patch below actually applies.
//
// Two jobs, both proven from HAR captures rather than assumed:
//
// 1. Rewrite the outgoing audio settings (below). These values must be right on
//    EVERY run, and the page keeps them in its own draft state, which can be
//    stale, reset by a reload, or changed by hand.
//
// 2. Hand the generated audio itself to the extension. In the 4 Dec 2026 capture
//    (fish.audio manual voice generation and download), POST api.fish.audio/task
//    answers 200 with content-type application/octet-stream and the complete MP3
//    in the body (51,059 bytes, ~3.2 s of audio), plus a `task-id` response
//    header. The bytes are identical to what the Download button later fetches
//    from platform.r2.fish.audio (same length, same ID3 tag, same ETag). So the
//    audio does not have to be fished out of the downloads system at all: it
//    arrives in the same response as the generation, already tied to the request
//    that was made. That removes the whole class of "the file got named after the
//    next chunk" bugs, because there is no separate download event to race.
(() => {
  'use strict';

  // Guard against double injection (extension reload, SPA re-entry).
  if (window.__faaAudioHookInstalled) return;
  window.__faaAudioHookInstalled = true;

  // The values confirmed in the user's fish.audio HAR captures:
  //   PUT api.fish.audio/tts-draft  ->  audio_settings
  //     prosody.volume             = 3        "Volume"
  //     prosody.speed              = 1.3      "Speed"
  //     prosody.normalize_loudness = true     "Loudness Normalization"
  //     normalize                  = true     "Text Normalization"
  //   POST api.fish.audio/task     ->  parameters.normalize
  //
  // "Tag Compatible Mode" is deliberately NOT here: it appears in no request or
  // response body in any capture, so it is very likely a download-side (ID3 tag)
  // concern rather than a generation parameter. Guessing a field name and
  // injecting it could get every request rejected with a 400, so it is left alone.
  const ENFORCED = Object.freeze({
    volume: 3,
    speed: 1.3,
    normalizeLoudness: true,
    normalize: true
  });

  const PUBLISH_ATTR = 'data-faa-audio-settings';
  const VERSION_ATTR = 'data-faa-tts-version';

  function publish() {
    try {
      document.documentElement.setAttribute(PUBLISH_ATTR, JSON.stringify(ENFORCED));
    } catch (e) { /* attribute is a nicety, never fatal */ }
  }
  publish();

  // Auto Tag All (v4.7.0) sends the page's model version to /enhance/text, so the
  // tags it asks for match the model that will actually generate the audio. This
  // only records the value the page itself puts in its own draft and task bodies;
  // it changes nothing about those requests.
  function publishVersion(version) {
    try {
      document.documentElement.setAttribute(VERSION_ATTR, version);
    } catch (e) { /* attribute is a nicety, never fatal */ }
  }

  // Only touch the two endpoints whose schema we have actually observed.
  function classify(url) {
    let u;
    try {
      u = new URL(url, location.href);
    } catch (e) {
      return null;
    }
    if (u.hostname !== 'api.fish.audio') return null;
    const p = u.pathname.replace(/\/+$/, '');
    if (p === '/tts-draft') return 'draft';
    if (p === '/task') return 'task';
    return null;
  }

  // Mutates a copy of the parsed body and reports what changed. Returns null when
  // there is nothing to do, so the caller can pass the original through untouched.
  function applySettings(kind, body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
    const changed = [];
    const next = body;

    // Both bodies carry the TTS model version. Recorded even when nothing needs
    // changing, because Auto Tag All needs it before the first generation.
    if (typeof next.version === 'string' && next.version) publishVersion(next.version);

    if (kind === 'draft') {
      // Build from what is there so a future field fish.audio adds is preserved.
      const a = next.audio_settings && typeof next.audio_settings === 'object'
        ? next.audio_settings
        : (next.audio_settings = {});

      if (a.prosody && typeof a.prosody === 'object') {
        if (a.prosody.volume !== ENFORCED.volume) {
          changed.push('volume ' + a.prosody.volume + '->' + ENFORCED.volume);
          a.prosody.volume = ENFORCED.volume;
        }
        if (a.prosody.speed !== ENFORCED.speed) {
          changed.push('speed ' + a.prosody.speed + '->' + ENFORCED.speed);
          a.prosody.speed = ENFORCED.speed;
        }
        if (a.prosody.normalize_loudness !== ENFORCED.normalizeLoudness) {
          changed.push('loudness ' + a.prosody.normalize_loudness + '->' + ENFORCED.normalizeLoudness);
          a.prosody.normalize_loudness = ENFORCED.normalizeLoudness;
        }
      } else {
        a.prosody = {
          volume: ENFORCED.volume,
          speed: ENFORCED.speed,
          normalize_loudness: ENFORCED.normalizeLoudness
        };
        changed.push('prosody (created)');
      }

      if (a.normalize !== ENFORCED.normalize) {
        changed.push('normalize ' + a.normalize + '->' + ENFORCED.normalize);
        a.normalize = ENFORCED.normalize;
      }
    }

    if (kind === 'task') {
      // The generate call repeats the text-normalisation flag. The draft is the
      // source of truth, but forcing this too means a stale value in the page's
      // in-memory state cannot slip through.
      const p = next.parameters && typeof next.parameters === 'object'
        ? next.parameters
        : null;
      if (p && p.normalize !== ENFORCED.normalize) {
        changed.push('task.normalize ' + p.normalize + '->' + ENFORCED.normalize);
        p.normalize = ENFORCED.normalize;
      }
    }

    return changed.length ? changed : null;
  }

  // Serialises only when the body is a string, which is how both endpoints send
  // it. Anything else is left completely alone.
  function rewriteBody(url, raw, report) {
    const kind = classify(url);
    if (!kind || typeof raw !== 'string' || !raw) return null;
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (e) {
      return null;
    }
    let changed;
    try {
      changed = applySettings(kind, parsed);
    } catch (e) {
      return null;
    }
    if (!changed) return null;
    let out;
    try {
      out = JSON.stringify(parsed);
    } catch (e) {
      return null;
    }
    report.push({ endpoint: kind, changed });
    return out;
  }

  // ---- generated audio capture ------------------------------------------
  // POST /task answers with the MP3 itself. The extension needs those bytes, but
  // the page needs the same Response untouched, so the patch tees it: clone()
  // must be called before the page reads the body, and the clone is read here in
  // the background. Reading the clone does not disturb the original stream.
  const TASK_AUDIO_SOURCE = 'fishflow-page-hook';

  // The request body names the text that was generated. The content script put
  // that exact text in the editor, so it is the one field that can tie a response
  // back to the chunk that asked for it without relying on arrival order.
  function taskTextFromBody(raw) {
    if (typeof raw !== 'string' || !raw) return '';
    try {
      const parsed = JSON.parse(raw);
      const p = parsed && parsed.parameters;
      return p && typeof p.text === 'string' ? p.text : '';
    } catch (e) {
      return '';
    }
  }

  // btoa() takes a binary string, and String.fromCharCode.apply on a 50 KB array
  // would blow the argument limit, so encode in slices.
  function bytesToBase64(bytes) {
    const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    let out = '';
    const STEP = 0x8000;
    for (let i = 0; i < view.length; i += STEP) {
      out += String.fromCharCode.apply(null, view.subarray(i, i + STEP));
    }
    return btoa(out);
  }

  function announce(kind, payload) {
    try {
      window.postMessage(Object.assign({
        source: TASK_AUDIO_SOURCE,
        kind,
        at: Date.now()
      }, payload), location.origin);
    } catch (e) { /* reporting is best effort */ }
  }

  function handOffTaskAudio(taskId, text, bytes) {
    if (!bytes || !bytes.byteLength) {
      announce('task-audio-failed', { taskId, text, reason: 'empty response body' });
      return;
    }
    // A TTS take is tens of kilobytes. This cap only exists so a wrong match
    // (a future non-audio endpoint) cannot push a huge buffer through the page.
    if (bytes.byteLength > 32 * 1024 * 1024) {
      announce('task-audio-failed', { taskId, text, reason: 'response too large: ' + bytes.byteLength + ' bytes' });
      return;
    }
    announce('task-audio', {
      taskId,
      text,
      bytesBase64: bytesToBase64(bytes),
      byteLength: bytes.byteLength
    });
  }

  // The page may consume the response as a stream, so the clone is taken in the
  // first microtask after the response resolves — before the caller's own .then.
  function captureTaskResponse(promise, requestText) {
    try {
      promise.then((res) => {
        try {
          if (!res) return;
          const taskId = ((res.headers && res.headers.get && res.headers.get('task-id')) || '').trim();
          if (res.status !== 200) {
            // Generate was rejected. Say so instead of letting the extension wait
            // out its 30s for audio that is never coming.
            announce('task-audio-failed', {
              taskId,
              text: requestText,
              reason: 'POST /task answered HTTP ' + res.status
            });
            return;
          }
          const type = (res.headers && res.headers.get && res.headers.get('content-type')) || '';
          if (!/octet-stream|audio\//i.test(type)) {
            announce('task-audio-failed', {
              taskId,
              text: requestText,
              reason: 'unexpected response type: ' + (type || 'none')
            });
            return;
          }
          const clone = res.clone();
          clone.arrayBuffer().then((buf) => handOffTaskAudio(taskId, requestText, buf))
            .catch((e) => announce('task-audio-failed', {
              taskId, text: requestText, reason: String((e && e.message) || e)
            }));
        } catch (e) {
          announce('task-audio-failed', {
            taskId: '', text: requestText, reason: String((e && e.message) || e)
          });
        }
      }, () => { /* the page's own failure is not ours to report */ });
    } catch (e) { /* never break the request */ }
  }

  // ---- fetch -------------------------------------------------------------
  const nativeFetch = window.fetch;
  if (typeof nativeFetch === 'function') {
    window.fetch = function faaFetch(input, init) {
      let outInit = init;
      let kind = null;
      let method = 'GET';
      let bodyText = '';
      try {
        const url = typeof input === 'string' ? input
          : (input && typeof input.url === 'string' ? input.url : '');
        method = ((init && init.method) ||
          (input && input.method) || 'GET').toUpperCase();
        kind = classify(url);
        bodyText = init && typeof init.body === 'string' ? init.body : '';

        if ((method === 'PUT' || method === 'POST') && bodyText) {
          const report = [];
          const rewritten = rewriteBody(url, bodyText, report);
          if (rewritten !== null) {
            reportApplied(report);
            bodyText = rewritten;
            // init is the caller's object; copy before touching it.
            outInit = Object.assign({}, init, { body: rewritten });
          }
        }
      } catch (e) {
        // Never let the patch break a request. The call below still goes out.
      }

      // Exactly one call. Everything above only decided how to place it.
      const response = nativeFetch.call(this, input, outInit);
      if (kind === 'task' && method === 'POST') {
        captureTaskResponse(response, taskTextFromBody(bodyText));
      }
      return response;
    };
  }

  // ---- XMLHttpRequest ----------------------------------------------------
  // Some paths still use XHR, and the extension must not depend on which.
  const XHR = window.XMLHttpRequest;
  if (XHR && XHR.prototype) {
    const nativeOpen = XHR.prototype.open;
    const nativeSend = XHR.prototype.send;

    XHR.prototype.open = function faaOpen(method, url) {
      try {
        this.__faaUrl = typeof url === 'string' ? url : (url && url.url) || '';
        this.__faaMethod = String(method || 'GET').toUpperCase();
      } catch (e) { /* ignore */ }
      return nativeOpen.apply(this, arguments);
    };

    XHR.prototype.send = function faaSend(body) {
      let outBody = body;
      try {
        if ((this.__faaMethod === 'PUT' || this.__faaMethod === 'POST') && typeof body === 'string') {
          const report = [];
          const rewritten = rewriteBody(this.__faaUrl, body, report);
          if (rewritten !== null) {
            reportApplied(report);
            outBody = rewritten;
          }
        }
      } catch (e) { /* fall through untouched */ }

      // Same audio capture as the fetch patch, for a page that uses XHR instead.
      // There is no clone() here, but reading xhr.response does not consume it.
      try {
        if (classify(this.__faaUrl) === 'task' && this.__faaMethod === 'POST') {
          const requestText = taskTextFromBody(outBody);
          this.addEventListener('load', () => {
            try {
              if (this.status !== 200) return;
              const res = this.response;
              const taskId = String(this.getResponseHeader('task-id') || '').trim();
              if (res instanceof Blob) {
                res.arrayBuffer().then((buf) => handOffTaskAudio(taskId, requestText, buf)).catch(() => {});
              } else if (res instanceof ArrayBuffer) {
                handOffTaskAudio(taskId, requestText, res);
              } else {
                announce('task-audio-failed', {
                  taskId, text: requestText,
                  reason: 'XHR responseType did not expose the bytes (responseType=' + this.responseType + ')'
                });
              }
            } catch (e) { /* ignore */ }
          }, { once: true });
        }
      } catch (e) { /* ignore */ }

      return nativeSend.call(this, outBody);
    };
  }

  // ---- reporting ---------------------------------------------------------
  // The isolated-world content script cannot see this scope, so hand the result
  // over with a DOM event it can listen for.
  function reportApplied(entries) {
    try {
      for (const e of entries) {
        document.dispatchEvent(new CustomEvent('faa-audio-settings-applied', {
          detail: { endpoint: e.endpoint, changed: e.changed, settings: ENFORCED }
        }));
      }
    } catch (err) { /* reporting is best effort */ }
  }
})();
