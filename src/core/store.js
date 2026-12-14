/*
 * Thin promise wrapper over chrome.storage.local. Used by the service worker,
 * popup, and options page. The content script does NOT load this module: it
 * reads the `settings` key directly (see content.js) and never writes.
 *
 * Keys:
 *   settings         { selectionButton:boolean, accent:"us"|"uk" }
 *   autoplay         boolean, off when absent. Its own key because the card's
 *                    toggle writes it too (see card.js)
 *   recents          [{ word, ipa, syllables, definition, partOfSpeech, ts }]  (<= RECENTS_MAX)
 *   capLedger        { <word>: firstLookupTs }  (rolling window, pruned on read)
 *   analyticsBuffer  [{ event, props, ts }]     (local only, ring buffer)
 *   installMeta      { installedAt, firstLookupDone }
 *   ratePrompt       { seeded, fullHistory, activeDays, lookups, shows, nextAt, done }
 *                    (rating prompt counters, see ratePrompt.js)
 *   installId        random UUID, generated once, sent as X-Install-Id so the
 *                    API can give this install its own fair daily quota
 *                    without an account or a shipped credential (api.js)
 */
(function () {
  var QP = (self.QP = self.QP || {});

  var KEYS = {
    SETTINGS: "settings",
    AUTOPLAY: "autoplay",
    RECENTS: "recents",
    CAP: "capLedger",
    ANALYTICS: "analyticsBuffer",
    META: "installMeta",
    RATE_PROMPT: "ratePrompt",
    INSTALL_ID: "installId",
    WOTD: "wordOfTheDay",
    WOTD_STREAK: "wordOfTheDayStreak"
  };

  var DEFAULT_SETTINGS = { selectionButton: true, accent: "us", theme: "system" };

  function get(key) {
    return new Promise(function (resolve) {
      try {
        chrome.storage.local.get(key, function (res) {
          if (chrome.runtime.lastError) return resolve(undefined);
          resolve(res && Object.prototype.hasOwnProperty.call(res, key) ? res[key] : undefined);
        });
      } catch (e) {
        resolve(undefined);
      }
    });
  }

  function set(obj) {
    return new Promise(function (resolve) {
      try {
        chrome.storage.local.set(obj, function () {
          void chrome.runtime.lastError;
          resolve();
        });
      } catch (e) {
        resolve();
      }
    });
  }

  async function getSettings() {
    var s = await get(KEYS.SETTINGS);
    var merged = Object.assign({}, DEFAULT_SETTINGS, s && typeof s === "object" ? s : {});
    merged.accent = merged.accent === "uk" ? "uk" : "us";
    merged.selectionButton = merged.selectionButton !== false;
    merged.theme = merged.theme === "light" || merged.theme === "dark" ? merged.theme : "system";
    return merged;
  }

  async function setSettings(patch) {
    var next = Object.assign({}, await getSettings(), patch || {});
    var obj = {};
    obj[KEYS.SETTINGS] = next;
    await set(obj);
    return next;
  }

  async function getAutoplay() {
    return (await get(KEYS.AUTOPLAY)) === true;
  }

  async function setAutoplay(on) {
    var obj = {};
    obj[KEYS.AUTOPLAY] = on === true;
    await set(obj);
  }

  async function getRecents() {
    var r = await get(KEYS.RECENTS);
    return Array.isArray(r) ? r : [];
  }

  async function addRecent(snapshot) {
    var list = await getRecents();
    list = list.filter(function (x) {
      return x && x.word !== snapshot.word;
    });
    list.unshift(snapshot);
    if (list.length > QP.config.RECENTS_MAX) list = list.slice(0, QP.config.RECENTS_MAX);
    var obj = {};
    obj[KEYS.RECENTS] = list;
    await set(obj);
    return list;
  }

  async function clearRecents() {
    var obj = {};
    obj[KEYS.RECENTS] = [];
    await set(obj);
  }

  async function getCapLedger() {
    var c = await get(KEYS.CAP);
    return c && typeof c === "object" ? c : {};
  }

  async function setCapLedger(ledger) {
    var obj = {};
    obj[KEYS.CAP] = ledger || {};
    await set(obj);
  }

  async function getAnalyticsBuffer() {
    var a = await get(KEYS.ANALYTICS);
    return Array.isArray(a) ? a : [];
  }

  async function setAnalyticsBuffer(arr) {
    var obj = {};
    obj[KEYS.ANALYTICS] = Array.isArray(arr) ? arr : [];
    await set(obj);
  }

  async function getMeta() {
    var m = await get(KEYS.META);
    return m && typeof m === "object" ? m : {};
  }

  async function setMeta(patch) {
    var next = Object.assign({}, await getMeta(), patch || {});
    var obj = {};
    obj[KEYS.META] = next;
    await set(obj);
    return next;
  }

  async function getRatePrompt() {
    var r = await get(KEYS.RATE_PROMPT);
    return r && typeof r === "object" ? r : {};
  }

  async function setRatePrompt(state) {
    var obj = {};
    obj[KEYS.RATE_PROMPT] = state || {};
    await set(obj);
  }

  // Not a secret, not tied to any account — just a random label so the API
  // can meter this install's usage fairly instead of every install sharing
  // one budget. Generated once and reused for the life of the install.
  async function getInstallId() {
    var existing = await get(KEYS.INSTALL_ID);
    if (typeof existing === "string" && existing) return existing;
    // Store installs always carry an update_url; an unpacked copy (a test
    // browser, a manual "Load unpacked") has none, and the API leaves test- ids
    // out of usage history. Existing ids are kept above, so this never changes
    // anyone's id.
    var unpacked = !chrome.runtime.getManifest().update_url;
    var id = (unpacked ? "test-" : "") + crypto.randomUUID();
    var obj = {};
    obj[KEYS.INSTALL_ID] = id;
    await set(obj);
    return id;
  }

  // Today's word of the day, cached for the local date it was fetched for:
  //   { date, word: <model from wotd.shape> | null, retryAt?, shownLogged?,
  //     dismissed? (the user pressed "Got it" today: show it as the header pill) }
  // word null = asked and there was none (or it failed); retryAt says when to
  // ask again.
  async function getWotd() {
    var w = await get(KEYS.WOTD);
    return w && typeof w === "object" ? w : null;
  }

  async function setWotd(record) {
    var obj = {};
    obj[KEYS.WOTD] = record || null;
    await set(obj);
  }

  // { last: "YYYY-MM-DD", count } - consecutive local days the word of the
  // day was seen (see wotd.js nextStreak). Local only, never sent anywhere.
  async function getWotdStreak() {
    var s = await get(KEYS.WOTD_STREAK);
    return s && typeof s === "object" ? s : null;
  }

  async function setWotdStreak(streak) {
    var obj = {};
    obj[KEYS.WOTD_STREAK] = streak || null;
    await set(obj);
  }

  QP.store = {
    KEYS: KEYS,
    getWotd: getWotd,
    setWotd: setWotd,
    getWotdStreak: getWotdStreak,
    setWotdStreak: setWotdStreak,
    DEFAULT_SETTINGS: DEFAULT_SETTINGS,
    getSettings: getSettings,
    setSettings: setSettings,
    getAutoplay: getAutoplay,
    setAutoplay: setAutoplay,
    getRecents: getRecents,
    addRecent: addRecent,
    clearRecents: clearRecents,
    getCapLedger: getCapLedger,
    setCapLedger: setCapLedger,
    getAnalyticsBuffer: getAnalyticsBuffer,
    setAnalyticsBuffer: setAnalyticsBuffer,
    getMeta: getMeta,
    setMeta: setMeta,
    getRatePrompt: getRatePrompt,
    setRatePrompt: setRatePrompt,
    getInstallId: getInstallId
  };
})();
