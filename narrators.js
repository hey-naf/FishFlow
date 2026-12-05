// FishFlow narrator catalog.
//
// A batch is rendered in exactly one fish.audio voice, so every batch records
// which narrator it belongs to and the page is checked against that choice before
// anything is submitted.
//
// The page states its voice in the URL: /app/text-to-speech/?modelId=<id>. Lots
// of other params can follow — taskId, version, and whatever the site adds next —
// and none of them change which voice is loaded, so only the modelId is compared.
// Comparing whole URLs would call a correct page wrong the moment fish.audio adds
// a tail.
//
// Adding a narrator: copy its modelId out of the fish.audio address bar, drop an
// avatar in icons/, and add a row here. Nothing else needs to change.
(function (root) {
  const NARRATORS = [
    // First row, so this is the default for a fresh install. Avoid is the main
    // storyteller — the voice the narration scripts are written for.
    {
      id: 'avoid',
      name: 'Avoid',
      modelId: '1895c0459f104f1d91303439cd03819e',
      icon: 'icons/Avoid.png'
    },
    // Second row. The default from 4.12.10 to 4.20.0, because fish.audio bills
    // it at 1x credits; a saved 'kurzgesagt' moves across to Avoid once, so it
    // stays a deliberate pick from then on.
    {
      id: 'kurzgesagt',
      name: 'Kurzgesagt',
      modelId: '289f9e644b2644f69e38b677d2b03ebe',
      icon: 'icons/Kurzgesagt.png'
    },
    // Default from 4.12.7 to 4.12.9, and still the fallback when a saved
    // profile had it selected. Also 1x credits, so neither costs more
    // than the other.
    {
      id: 'alhaitham',
      name: 'Alhaitham',
      modelId: '92a2600282e547f098b4a8de1bc9a44a',
      icon: 'icons/Alhaitham.png'
    },
    {
      id: 'sleepycat',
      name: 'SleepyCatHey? WHAT',
      modelId: '0d472141c45549ff993bb70198a3a89e',
      icon: 'icons/SleepyCatHey-WHAT.png'
    },
    {
      id: 'adrian',
      name: 'Adrian',
      modelId: 'bf322df2096a46f18c579d0baa36f41d',
      icon: 'icons/Adrian.png'
    },
    {
      id: 'lum3',
      name: 'LUM3 YT - Frugal Shopper',
      modelId: '88b5a20d3d564c51ad6171d54acbde77',
      icon: 'icons/LUM3 YT - Frugal Shopper.jpg'
    }
  ];

  // Fallback row for any voice that is not in the catalog. It carries no modelId,
  // which is how every check recognises it: no voice is enforced, whatever the
  // page has loaded. Always the LAST row, and never the default.
  const OTHER_ID = 'other';
  NARRATORS.push({
    id: OTHER_ID,
    name: 'OTHER',
    modelId: '',
    icon: '',
    other: true
  });

  // The first row is the default for a fresh install.
  const DEFAULT_ID = NARRATORS[0].id;

  // A voice that is not in the catalog still has to survive a Proceed, otherwise
  // the next submit would warn about it again forever. Those are stored as
  // "model:<id>" so they can be told apart from catalog ids.
  const MODEL_PREFIX = 'model:';

  function shortModelId(modelId) {
    const s = String(modelId || '');
    return s ? s.slice(0, 8) : 'unknown';
  }

  function synth(modelId) {
    return {
      id: MODEL_PREFIX + modelId,
      name: `Other voice (${shortModelId(modelId)})`,
      modelId,
      icon: '',
      custom: true
    };
  }

  function byModelId(modelId) {
    const wanted = String(modelId || '').toLowerCase();
    if (!wanted) return null;
    return NARRATORS.find((n) => n.modelId.toLowerCase() === wanted) || null;
  }

  // Anything that has a modelId can become a narrator: a catalog voice by name,
  // or a synthesized one for a voice this build does not list.
  function narratorFor(modelId) {
    const known = byModelId(modelId);
    if (known) return known;
    return modelId ? synth(String(modelId)) : null;
  }

  function byId(id) {
    const hit = NARRATORS.find((n) => n.id === id);
    if (hit) return hit;
    const raw = String(id || '');
    return raw.startsWith(MODEL_PREFIX) ? synth(raw.slice(MODEL_PREFIX.length)) : null;
  }

  // Only the modelId drives the voice, whatever else is in the query string.
  function modelIdFromUrl(url) {
    try {
      const u = new URL(url);
      return u.searchParams.get('modelId') || '';
    } catch (e) {
      const m = /[?&]modelId=([^&#]+)/i.exec(String(url || ''));
      return m ? decodeURIComponent(m[1]) : '';
    }
  }

  // The strict rule. A batch whose narrator has a modelId may run ONLY on a page
  // whose URL carries that exact modelId. A bare /app/text-to-speech/ address has
  // no modelId at all, and that is a mismatch too: fish.audio renders it in
  // whatever voice it last remembered, which is how a batch once came out in the
  // wrong voice with nothing flagged. OTHER (no modelId) enforces nothing.
  //
  //   ok      true when the page may be used
  //   reason  'ok' | 'other' | 'none' | 'no-model' | 'mismatch'
  function checkVoiceUrl(modelId, url) {
    const wanted = String(modelId || '').toLowerCase();
    if (!wanted) return { ok: true, reason: 'other', pageModelId: modelIdFromUrl(url) };
    const page = modelIdFromUrl(url);
    if (!page) return { ok: false, reason: 'no-model', pageModelId: '' };
    if (page.toLowerCase() !== wanted) return { ok: false, reason: 'mismatch', pageModelId: page };
    return { ok: true, reason: 'ok', pageModelId: page };
  }

  root.FishFlowNarrators = {
    list: NARRATORS,
    OTHER_ID,
    checkVoiceUrl,
    DEFAULT_ID,
    byId,
    byModelId,
    narratorFor,
    modelIdFromUrl,
    shortModelId
  };
})(typeof self !== 'undefined' ? self : this);
