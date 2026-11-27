/*
 * Every tunable constant for the extension lives here. Nothing else in the
 * codebase should hardcode an endpoint, a path, a limit, or a QuickPronounce
 * URL. Change the API surface in one place.
 *
 * ---------------------------------------------------------------------------
 * AUTH NOTE
 * ---------------------------------------------------------------------------
 * The extension holds no API key and no credential of any kind. A published
 * extension can't keep a secret - anything shipped here is extractable from
 * the packed .crx - so instead of an API key, api.js sends a random install
 * id (see store.js getInstallId, generated once per install with
 * crypto.randomUUID) as X-Install-Id. The API uses it to give each install
 * its own fair daily quota (server-side, backed by Redis - see
 * quickpronounce_api/lib/installQuota.js) instead of every install sharing
 * one bucket. It identifies an install, not a person: no account, no email,
 * nothing else attached to it.
 */
(function () {
  var QP = (self.QP = self.QP || {});

  QP.config = {
    // --- API ---------------------------------------------------------------
    API_BASE: "https://api.quickpronounce.site",

    // GET /ext/v1/dictionary/:word  -> definitions + phonetics + syllables (no audio)
    // The /ext/v1/* routes are the extension's own backend: same data and
    // response shape as the public /v1/* API, gated by X-Install-Id instead
    // of X-API-Key so nothing here needs a shipped credential.
    dictionaryPath: function (word) {
      return "/ext/v1/dictionary/" + encodeURIComponent(word);
    },
    // GET /ext/v1/pronunciation/:word?accent=us|uk -> phonetics + syllables + one base64 mp3
    // readingId (optional): one heteronym reading's id, for that pronunciation.
    pronunciationPath: function (word, accent, readingId) {
      return (
        "/ext/v1/pronunciation/" +
        encodeURIComponent(word) +
        "?accent=" +
        encodeURIComponent(accent === "uk" ? "uk" : "us") +
        (readingId ? "&reading=" + encodeURIComponent(readingId) : "")
      );
    },

    // GET /v1/word-of-the-day?date=YYYY-MM-DD -> one word per local date.
    // A public /v1 route with no key (shared with the website and the app),
    // not an /ext/v1 one: nothing install-specific about it.
    wotdPath: function (date) {
      return "/v1/word-of-the-day?date=" + encodeURIComponent(date);
    },
    // After a miss (before the schedule starts, offline, API error) wait this
    // long before asking again, so every popup open isn't a request.
    WOTD_RETRY_MS: 60 * 60 * 1000,

    // --- QuickPronounce site links --------------------------------------
    SITE_URL: "https://www.quickpronounce.site",
    // ?src= tells the waitlist where a sign-up came from (must match SOURCES
    // in Pronounce_web/src/lib/plus.js and api/lib/plusWaitlist.js).
    PLUS_URL: "https://www.quickpronounce.site/plus/extension?src=ext_cap",
    PLUS_LOW_URL: "https://www.quickpronounce.site/plus/extension?src=ext_low",
    PLUS_OPTIONS_URL: "https://www.quickpronounce.site/plus/extension?src=ext_options",
    // Show the quiet "running low" line once this few lookups are left.
    PLUS_LOW_AT: 5,
    CONTACT_URL: "https://www.quickpronounce.site/contact",
    // The extension's own policy, not the website's - different data
    // practices (see Pronounce_web/src/pages/ExtensionPrivacyPolicy.js).
    // Only resolves once that page is deployed.
    PRIVACY_URL: "https://www.quickpronounce.site/extension-privacy-policy",
    // The site auto-runs a lookup for /?word=<word> (see Pronounce_web Home.js).
    wordUrl: function (word) {
      return "https://www.quickpronounce.site/?word=" + encodeURIComponent(word);
    },
    // Where "Rate it" on the card's rating prompt goes (see ratePrompt.js):
    // the store this copy was installed from. Store installs carry that
    // store's update_url in their manifest; unpacked copies have none and
    // fall back to Chrome.
    REVIEWS_URL: (function () {
      var updateUrl = "";
      try {
        updateUrl = chrome.runtime.getManifest().update_url || "";
      } catch (e) {
        // No extension context (e.g. the Node self-test).
      }
      return updateUrl.indexOf("edge.microsoft.com") !== -1
        ? "https://microsoftedge.microsoft.com/addons/detail/cdofocmpfjicnombfglekognaaeppljl"
        : "https://chromewebstore.google.com/detail/kndljjhkhmmgpleahjpkpopafinkkajk/reviews";
    })(),

    // --- Behaviour -------------------------------------------------------
    REQUEST_TIMEOUT_MS: 8000,

    // Free usage: ~N unique NEW words per rolling window. Replaying a word
    // already looked up in the window does not consume another lookup.
    DAILY_UNIQUE_WORD_LIMIT: 40,
    CAP_WINDOW_MS: 24 * 60 * 60 * 1000,

    // One-line "Rate it" request on the on-page card, for engaged installs
    // only (see ratePrompt.js for the rules).
    RATE_PROMPT: {
      MIN_INSTALL_DAYS: 7,
      MIN_ACTIVE_DAYS: 4,
      MIN_LOOKUPS: 25,
      MAX_SHOWS: 4,
      REASK_DELAY_MS: 7 * 24 * 60 * 60 * 1000
    },

    RECENTS_MAX: 10,
    ANALYTICS_BUFFER_MAX: 250,

    // API accepts up to 80 chars; longer selections are almost never one word.
    MAX_WORD_LEN: 80,
    // If a selection is longer than this, we treat it as "not a single word".
    MAX_SELECTION_LEN: 120
  };
})();
