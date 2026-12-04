/*
 * QuickPronounce - MV3 service worker.
 *
 * Owns everything that must be central: the context menu, the keyboard
 * command, ALL network calls, the daily cap ledger, the recent-words list,
 * and local instrumentation. The content script and the popup never touch the
 * API directly - they send a message and this worker answers.
 *
 * Session-only caches (dictionary models, audio base64) live in plain Maps.
 * They evaporate when the worker is suspended; that is fine, they refill
 * lazily. Anything that must persist goes through chrome.storage via store.js.
 */

/* global importScripts */
importScripts(
  "../core/globals.js",
  "../core/util.js",
  "../core/config.js",
  "../core/respell.js",
  "../core/readings.js",
  "../core/normalize.js",
  "../core/offlineData.js",
  "../core/offlineCache.js",
  "../core/store.js",
  "../core/analytics.js",
  "../core/ratePrompt.js",
  "../core/cap.js",
  "../core/wotd.js",
  "../core/api.js"
);

var QP = self.QP;
var EV = QP.analytics.EVENTS;

// Files to (re-)inject when a tab predates the extension and has no content
// script. Order matters: globals first, entry point last.
var CONTENT_FILES = [
  "src/core/globals.js",
  "src/core/util.js",
  "src/core/config.js",
  "src/core/respell.js",
  "src/core/readings.js",
  "src/core/normalize.js",
  "src/core/audioCache.js",
  "src/core/theme.js",
  "src/content/card.css.js",
  "src/content/card.js",
  "src/content/content.js"
];

var memModels = new Map(); // word -> shaped dictionary model
var memAudio = new Map(); // "word::accent[::readingId]" -> { base64, format }

var OFFSCREEN_URL = "src/offscreen/offscreen.html";
var playbackCounter = 0;
var playbackTabs = new Map(); // playbackId -> tabId, for requests that came from a content script

// ---------------------------------------------------------------------------
// Install / context menu
// ---------------------------------------------------------------------------
chrome.runtime.onInstalled.addListener(function (details) {
  chrome.contextMenus.create(
    {
      id: "qp-pronounce",
      title: "Pronounce with QuickPronounce",
      contexts: ["selection"]
    },
    function () {
      void chrome.runtime.lastError; // ignore "duplicate id" on reload
    }
  );

  if (details.reason === "install") {
    QP.store.setMeta({ installedAt: Date.now() }).then(QP.ratePrompt.ensureSeeded);
    QP.analytics.track(EV.INSTALLED, {});
    chrome.tabs.create({ url: chrome.runtime.getURL("src/welcome/welcome.html") });
  } else if (details.reason === "update") {
    // Installs from before the rating prompt existed: seed its counters from
    // local history so existing regulars don't start from zero.
    QP.ratePrompt.ensureSeeded();
  }
});

chrome.contextMenus.onClicked.addListener(function (info, tab) {
  if (info.menuItemId !== "qp-pronounce" || !tab || tab.id == null) return;
  var text = info.selectionText || "";
  if (!text.trim()) return; // nothing usable (e.g. a canvas-rendered editor getSelection() can't read); stay silent
  requestOnPageCard(tab.id, text, "context_menu");
});

// ---------------------------------------------------------------------------
// Keyboard command
// ---------------------------------------------------------------------------
chrome.commands.onCommand.addListener(function (command) {
  if (command !== "pronounce-selection") return;
  chrome.tabs.query({ active: true, currentWindow: true }, function (tabs) {
    var tab = tabs && tabs[0];
    if (!tab || tab.id == null) return;
    ensureContentScript(tab.id)
      .then(function () {
        return sendToTab(tab.id, { type: "GET_SELECTION" });
      })
      .then(function (resp) {
        var text = (resp && resp.text) || "";
        // Nothing selected, or the page doesn't expose a real selection to
        // getSelection() (Google Docs/Slides/Classroom draw text on a canvas/
        // overlay and don't; see the on-page pill, which already stays
        // silent in this case via looksLikeLookup). Showing "Select a single
        // word" here would blame the wrong thing - so match the pill and do
        // nothing instead.
        if (!text.trim()) return;
        requestOnPageCard(tab.id, text, "keyboard");
      })
      .catch(function () {
        /* restricted page (chrome://, web store, PDF viewer, ...) */
      });
  });
});

// ---------------------------------------------------------------------------
// Messages from content script / popup
// ---------------------------------------------------------------------------
chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
  if (!msg || !msg.type) return;

  if (msg.type === "LOOKUP") {
    runLookup(msg.word, msg.source || "unknown").then(sendResponse);
    return true; // async
  }
  if (msg.type === "GET_AUDIO") {
    getAudio(msg.word, msg.accent, msg.reading).then(sendResponse);
    return true;
  }
  if (msg.type === "RATE_PROMPT") {
    var action = msg.action === "seen" || msg.action === "rate" || msg.action === "later" ? msg.action : "dismiss";
    if (action === "seen") QP.analytics.track(EV.RATE_PROMPT_SHOWN, {});
    else QP.analytics.track(EV.RATE_PROMPT_ACTION, { action: action });
    QP.ratePrompt.respond(action).then(function () {
      sendResponse({ ok: true });
    });
    return true;
  }
  if (msg.type === "GET_WOTD") {
    getWordOfTheDay(msg.date).then(sendResponse);
    return true;
  }
  if (msg.type === "WOTD_EVENT") {
    var wev = {
      played: EV.WOTD_PLAYED,
      opened: EV.WOTD_OPENED,
      dismissed: EV.WOTD_DISMISSED,
      expanded: EV.WOTD_EXPANDED
    }[msg.action];
    if (wev) QP.analytics.track(wev, { word: msg.word });
    if (msg.action === "dismissed") {
      dismissWordOfTheDay(msg.date).then(function () {
        sendResponse({ ok: true });
      });
      return true;
    }
    return false;
  }
  if (msg.type === "GET_USAGE") {
    QP.cap.snapshot().then(sendResponse);
    return true;
  }
  if (msg.type === "PLAY_AUDIO") {
    var tabId = sender && sender.tab && sender.tab.id != null ? sender.tab.id : null;
    playAudio(msg.base64, msg.format, tabId, msg.rate).then(sendResponse);
    return true;
  }
  if (msg.type === "STOP_AUDIO") {
    stopAudio(msg.playbackId);
    return false;
  }
  if (msg.type === "AUDIO_EVENT") {
    // From the offscreen document. chrome.runtime.sendMessage only reaches
    // other extension pages (this worker, the popup) - never a content
    // script in a tab, which needs tabs.sendMessage instead. Relay it there.
    relayAudioEventToTab(msg);
    return false;
  }
  return false;
});

// ---------------------------------------------------------------------------
// Messages from quickpronounce.site (manifest externally_connectable)
// ---------------------------------------------------------------------------
// Lets the website tell that the extension is installed, so it can ask an
// existing user for a store rating instead of offering an install. Answers
// with nothing beyond that: no install id, no usage, no words.
//   QP_HELLO  -> { installed, version, store, rateDone }
//   QP_RATED  the user chose to rate from the site: end the card's prompt too
var SITE_ORIGIN_RE = /^https:\/\/([a-z0-9-]+\.)*quickpronounce\.site$/;

chrome.runtime.onMessageExternal.addListener(function (msg, sender, sendResponse) {
  if (!msg || !sender || !SITE_ORIGIN_RE.test(sender.origin || "")) return;

  if (msg.type === "QP_HELLO") {
    QP.store
      .getRatePrompt()
      .then(function (state) {
        sendResponse({
          installed: true,
          version: chrome.runtime.getManifest().version,
          store: storeName(),
          rateDone: !!(state && state.done)
        });
      })
      .catch(function () {
        sendResponse({ installed: true, version: chrome.runtime.getManifest().version, store: storeName(), rateDone: false });
      });
    return true; // async
  }
  if (msg.type === "QP_RATED") {
    QP.analytics.track(EV.RATE_PROMPT_ACTION, { action: "rate", from: "site" });
    QP.ratePrompt.respond("rate").then(
      function () {
        sendResponse({ ok: true });
      },
      function () {
        sendResponse({ ok: false });
      }
    );
    return true;
  }
  // Anything else gets an immediate answer, so the page never waits on it.
  sendResponse({ ok: false, error: "unknown_message" });
});

// Which store this copy came from (store installs carry its update_url).
function storeName() {
  var updateUrl = chrome.runtime.getManifest().update_url || "";
  if (updateUrl.indexOf("edge.microsoft.com") !== -1) return "edge";
  if (updateUrl.indexOf("google.com") !== -1) return "chrome";
  return "unpacked";
}

// ---------------------------------------------------------------------------
// Core pipeline
// ---------------------------------------------------------------------------
function requestOnPageCard(tabId, rawText, source) {
  ensureContentScript(tabId)
    .then(function () {
      return runLookup(rawText, source);
    })
    .then(function (result) {
      return sendToTab(tabId, { type: "SHOW_CARD", result: result });
    })
    .catch(function () {
      /* nothing we can do on a page we can't script */
    });
}

async function runLookup(rawWord, source) {
  var norm = QP.normalize.normalizeWord(rawWord);
  if (!norm.ok) return { state: "invalid" };

  var word = norm.word;

  var cap = await QP.cap.record(word);
  if (!cap.allowed) {
    QP.analytics.track(EV.CAP_HIT, { source: source });
    return { state: "cap", word: word, usage: cap.usage, recents: await QP.store.getRecents() };
  }

  if (memModels.has(word)) {
    QP.analytics.track(EV.CACHED_LOOKUP, { source: source });
    return withRatePrompt(
      okResult(memModels.get(word), {
        cached: true,
        multiword: norm.multiword,
        usage: cap.usage
      }),
      source
    );
  }

  try {
    var model = await QP.api.getDictionary(word);
    memModels.set(word, model);
    await addRecent(model);
    await trackLookup(source, { found: true, data: "api" });
    return withRatePrompt(okResult(model, { multiword: norm.multiword, usage: cap.usage }), source);
  } catch (err) {
    var kind = (err && err.kind) || "unknown";

    if (kind === "not_found") {
      var suggestions = (err && err.suggestions) || [];
      await trackLookup(source, { found: false, suggestions: suggestions.length });
      return { state: "not_found", word: word, suggestions: suggestions, usage: cap.usage };
    }

    if (kind === "network" || kind === "timeout") {
      var offline = QP.offlineCache.lookup(word);
      if (offline) {
        memModels.set(word, offline);
        await addRecent(offline);
        await trackLookup(source, { found: true, data: "offline" });
        return withRatePrompt(
          okResult(offline, {
            offline: true,
            multiword: norm.multiword,
            usage: cap.usage
          }),
          source
        );
      }
      return { state: "error", kind: kind, word: word, usage: cap.usage };
    }

    if (kind === "rate_limited") {
      return {
        state: "error",
        kind: "rate_limited",
        retryAfter: err.retryAfter || 60,
        word: word,
        usage: cap.usage
      };
    }

    // unauthorized / bad_response / server_error / unknown
    return { state: "error", kind: kind, word: word, usage: cap.usage };
  }
}

function okResult(model, extra) {
  extra = extra || {};
  return {
    state: "ok",
    model: {
      word: model.word,
      partOfSpeech: model.partOfSpeech || null,
      definition: model.definition || null,
      senses: Array.isArray(model.senses) ? model.senses : [],
      // Heteronyms only; see core/readings.js. Offline copies have neither.
      readings: Array.isArray(model.readings) ? model.readings : null,
      otherSenses: Array.isArray(model.otherSenses) ? model.otherSenses : [],
      bestGuess: !!model.bestGuess,
      ipa: model.ipa || { us: null, uk: null },
      syllables: model.syllables || { us: [], uk: [] },
      respell: {
        us: QP.respell.toRespelling(model.syllables && model.syllables.us),
        uk: QP.respell.toRespelling(model.syllables && model.syllables.uk)
      },
      syllableCount: {
        us: QP.respell.syllableCount(model.syllables && model.syllables.us),
        uk: QP.respell.syllableCount(model.syllables && model.syllables.uk)
      },
      url: QP.config.wordUrl(model.word)
    },
    cached: !!extra.cached,
    offline: !!extra.offline,
    multiword: !!extra.multiword,
    usage: extra.usage || null
  };
}

// Every successful lookup feeds the rating prompt's counters; only an on-page
// card can carry the prompt itself (never the popup, whose sources all start
// with "popup"). The card reports it "seen" once it reveals it. A failure here
// must never cost the user their result.
async function withRatePrompt(result, source) {
  try {
    var canShow = String(source || "").indexOf("popup") !== 0;
    var prompt = await QP.ratePrompt.onSuccessfulLookup({ canShow: canShow });
    if (prompt) result.ratePrompt = prompt;
  } catch (e) {
    /* never block a lookup on the prompt */
  }
  return result;
}

async function addRecent(model) {
  await QP.store.addRecent({
    word: model.word,
    ipa: model.ipa,
    syllables: model.syllables,
    definition: model.definition,
    partOfSpeech: model.partOfSpeech,
    // Heteronyms: replaying from Recent must play the default reading, not
    // plain audio where the voice picks a pronunciation.
    defaultReading:
      model.readings && model.readings[0]
        ? { id: model.readings[0].id, inherited: model.readings[0].inherited }
        : null,
    ts: Date.now()
  });
}

async function trackLookup(source, props) {
  var meta = await QP.store.getMeta();
  if (!meta.firstLookupDone) {
    await QP.store.setMeta({ firstLookupDone: true });
    QP.analytics.track(EV.FIRST_LOOKUP, { source: source });
  }
  QP.analytics.track(EV.LOOKUP, Object.assign({ source: source }, props || {}));
}

// ---------------------------------------------------------------------------
// Word of the day (popup card). One request per local date, cached in
// chrome.storage so every later popup open that day is instant. A miss
// (before the schedule starts, offline, API error) is cached too, for
// WOTD_RETRY_MS, so a quiet failure doesn't turn into a request per open.
// Never touches the lookup cap: showing and playing it are free.
// ---------------------------------------------------------------------------
var WOTD_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

async function getWordOfTheDay(date) {
  if (!WOTD_DATE_RE.test(String(date || ""))) return { ok: false };
  var cached = await QP.store.getWotd();
  var now = Date.now();

  if (!cached || cached.date !== date || (!cached.word && now >= (cached.retryAt || 0))) {
    var record = { date: date, word: null };
    try {
      record.word = await QP.api.getWordOfTheDay(date);
    } catch (err) {
      record.retryAt = now + QP.config.WOTD_RETRY_MS;
    }
    // Keep "already logged as shown today" across a retry on the same date.
    if (cached && cached.date === date && cached.shownLogged) record.shownLogged = true;
    cached = record;
    await QP.store.setWotd(cached);
  }

  if (!cached.word) return { ok: false };
  // First time today's word is seen: log it and count the day toward the
  // streak (consecutive local days; see wotd.js nextStreak).
  var streak = await QP.store.getWotdStreak();
  if (!cached.shownLogged) {
    cached.shownLogged = true;
    await QP.store.setWotd(cached);
    QP.analytics.track(EV.WOTD_SHOWN, { word: cached.word.word });
    streak = QP.wotd.nextStreak(streak, date);
    await QP.store.setWotdStreak(streak);
  }
  return {
    ok: true,
    word: cached.word,
    dismissed: !!cached.dismissed,
    streak: streak && streak.last === date ? streak.count || 1 : 1
  };
}

// "Got it": remember for this date only, so tomorrow's word opens in full.
async function dismissWordOfTheDay(date) {
  var cached = await QP.store.getWotd();
  if (!cached || cached.date !== date || cached.dismissed) return;
  cached.dismissed = true;
  await QP.store.setWotd(cached);
}

async function getAudio(word, accent, readingId) {
  var norm = QP.normalize.normalizeWord(word);
  if (!norm.ok) return { ok: false, kind: "invalid" };
  if (readingId != null && !QP.readings.isReadingId(readingId)) return { ok: false, kind: "reading_invalid" };

  var acc = accent === "uk" ? "uk" : "us";
  var key = norm.word + "::" + acc + (readingId ? "::" + readingId : "");

  if (memAudio.has(key)) {
    return Object.assign({ ok: true, cached: true }, memAudio.get(key));
  }
  try {
    var res = await QP.api.getAudio(norm.word, acc, readingId || undefined);
    memAudio.set(key, res);
    return Object.assign({ ok: true }, res);
  } catch (err) {
    return {
      ok: false,
      kind: (err && err.kind) || "unknown",
      retryAfter: err && err.retryAfter
    };
  }
}

// ---------------------------------------------------------------------------
// Offscreen audio playback
//
// Playing the fetched audio in the content script's own page is what used to
// get silently blocked: the <audio>/blob: URL lives in the host page's DOM,
// so a host CSP with no media-src (falling back to a strict default-src)
// refuses to load it. The offscreen document is a chrome-extension:// page
// with its own CSP, so it's never subject to whatever the host page sends.
// This just relays base64 audio there; src/offscreen/offscreen.js does the
// actual decoding + playing and reports state back via broadcast messages
// tagged with a playbackId.
// ---------------------------------------------------------------------------
function ensureOffscreenDocument() {
  return chrome.offscreen
    .createDocument({
      url: OFFSCREEN_URL,
      reasons: ["AUDIO_PLAYBACK"],
      justification:
        "Play pronunciation audio in an extension-owned page so the host page's Content-Security-Policy can't block it."
    })
    .catch(function (err) {
      // "Only a single offscreen document may be created" - one already
      // exists from an earlier lookup (or a concurrent request won the
      // race); that's the success case, not a failure.
      var msg = String((err && err.message) || err);
      if (msg.indexOf("single offscreen") === -1 && msg.indexOf("already exists") === -1) throw err;
    });
}

function playAudio(base64, format, tabId, rate) {
  var playbackId = ++playbackCounter;
  if (tabId != null) playbackTabs.set(playbackId, tabId);
  return ensureOffscreenDocument()
    .then(function () {
      chrome.runtime.sendMessage(
        { type: "OFFSCREEN_PLAY", playbackId: playbackId, base64: base64, format: format, rate: rate },
        function () {
          void chrome.runtime.lastError;
        }
      );
      return { ok: true, playbackId: playbackId };
    })
    .catch(function (err) {
      playbackTabs.delete(playbackId);
      return { ok: false, kind: "offscreen_unavailable", message: err && err.message };
    });
}

function stopAudio(playbackId) {
  chrome.runtime.sendMessage({ type: "OFFSCREEN_STOP", playbackId: playbackId }, function () {
    void chrome.runtime.lastError; // no offscreen doc / nothing playing is fine
  });
}

// The popup gets AUDIO_EVENT directly (it's an extension page, same as this
// worker); only a content script - living in a tab's own page - needs it
// forwarded explicitly.
function relayAudioEventToTab(msg) {
  var tabId = playbackTabs.get(msg.playbackId);
  if (msg.event === "ended" || msg.event === "stopped" || msg.event === "error") {
    playbackTabs.delete(msg.playbackId);
  }
  if (tabId == null) return;
  chrome.tabs.sendMessage(tabId, msg, function () {
    void chrome.runtime.lastError; // tab navigated away/closed: nothing to update
  });
}

// ---------------------------------------------------------------------------
// Tab messaging helpers
// ---------------------------------------------------------------------------
function sendToTab(tabId, message) {
  return new Promise(function (resolve, reject) {
    try {
      chrome.tabs.sendMessage(tabId, message, function (resp) {
        var e = chrome.runtime.lastError;
        if (e) reject(new Error(e.message));
        else resolve(resp);
      });
    } catch (e) {
      reject(e);
    }
  });
}

// Make sure the content script is live in a tab. The static registration
// covers pages loaded after install; this handles tabs that predate it.
// Injection needs activeTab (granted by the context-menu click / command
// gesture) plus the scripting permission.
function ensureContentScript(tabId) {
  return sendToTab(tabId, { type: "PING" })
    .then(function () {
      return true;
    })
    .catch(function () {
      return new Promise(function (resolve, reject) {
        chrome.scripting.executeScript(
          { target: { tabId: tabId }, files: CONTENT_FILES },
          function () {
            var e = chrome.runtime.lastError;
            if (e) reject(new Error(e.message));
            else resolve(true);
          }
        );
      });
    });
}
