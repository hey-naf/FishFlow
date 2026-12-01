// Runs in the page's MAIN world, not the extension's isolated world.
//
// The extension's other content script lives in an isolated world, where
// wrapping window.fetch has no effect on the page's own requests: each world has
// its own copy of the global. Declaring this script with "world": "MAIN" puts it
// in the same context as the site's code, so the patch below actually applies.
//
// Why patch the request instead of clicking the UI: these values must be right on
// EVERY run. The page keeps them in its own draft state, which can be stale, reset
// by a reload, or changed by hand. Rewriting the outgoing payload makes the
// guarantee independent of what the form currently displays.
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

  // ---- fetch -------------------------------------------------------------
  const nativeFetch = window.fetch;
  if (typeof nativeFetch === 'function') {
    window.fetch = function faaFetch(input, init) {
      try {
        const url = typeof input === 'string' ? input
          : (input && typeof input.url === 'string' ? input.url : '');
        const method = ((init && init.method) ||
          (input && input.method) || 'GET').toUpperCase();

        if ((method === 'PUT' || method === 'POST') && init && typeof init.body === 'string') {
          const report = [];
          const rewritten = rewriteBody(url, init.body, report);
          if (rewritten !== null) {
            reportApplied(report);
            // init is the caller's object; copy before touching it.
            const nextInit = Object.assign({}, init, { body: rewritten });
            return nativeFetch.call(this, input, nextInit);
          }
        }
      } catch (e) {
        // Never let the patch break a request. Fall through untouched.
      }
      return nativeFetch.apply(this, arguments);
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
      try {
        if ((this.__faaMethod === 'PUT' || this.__faaMethod === 'POST') && typeof body === 'string') {
          const report = [];
          const rewritten = rewriteBody(this.__faaUrl, body, report);
          if (rewritten !== null) {
            reportApplied(report);
            return nativeSend.call(this, rewritten);
          }
        }
      } catch (e) { /* fall through untouched */ }
      return nativeSend.apply(this, arguments);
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
