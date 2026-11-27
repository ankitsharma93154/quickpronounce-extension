/*
 * Word of the day: pure helpers shared by the service worker (fetch + cache)
 * and the popup (which asks for "today" in the user's own timezone).
 *
 * The API (GET /v1/word-of-the-day?date=YYYY-MM-DD, quickpronounce_api
 * lib/wordOfTheDay.js) is open, no key. It serves one word per calendar date
 * from 2026-12-01; before that, or on any failure, the popup simply shows no
 * word-of-the-day card.
 */
(function () {
  var QP = (self.QP = self.QP || {});

  var pad = function (n) {
    return (n < 10 ? "0" : "") + n;
  };

  // The viewer's LOCAL calendar date. Never toISOString(): that is the UTC
  // date, which flips at 7 PM in New York.
  function localDate(d) {
    d = d || new Date();
    return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate());
  }

  var LEVELS = { beginner: 1, intermediate: 1, advanced: 1 };

  // The API's data object -> the popup's model, or null if anything the card
  // needs is missing. A malformed day shows no card rather than a broken one.
  function shape(data) {
    if (!data || typeof data !== "object") return null;
    var word = typeof data.word === "string" ? data.word.trim() : "";
    var ph = data.phonetics || {};
    if (!word || !data.definition || !data.date) return null;
    if (!ph.us && !ph.uk) return null;
    var sy = data.syllables || {};
    var list = function (x) {
      return Array.isArray(x) ? x : [];
    };
    return {
      date: String(data.date),
      word: word,
      partOfSpeech: data.partOfSpeech ? String(data.partOfSpeech) : null,
      difficulty: LEVELS[data.difficulty] ? data.difficulty : null,
      ipa: { us: ph.us || null, uk: ph.uk || null },
      // Respelled syllables, same shape as the dictionary's (core/respell.js).
      syllables: { us: list(sy.us), uk: list(sy.uk) },
      definition: String(data.definition),
      example: data.example ? String(data.example) : null
    };
  }

  // The YYYY-MM-DD before `ymd` (for the streak). Date-only arithmetic in UTC,
  // so no DST change can skip or repeat a day.
  function previousDate(ymd) {
    var t = Date.parse(String(ymd) + "T00:00:00Z");
    if (isNaN(t)) return "";
    return new Date(t - 86400000).toISOString().slice(0, 10);
  }

  // Streak after seeing the word on `date`: consecutive local days the word
  // of the day was seen. Seeing it twice on one day changes nothing.
  function nextStreak(prev, date) {
    prev = prev && typeof prev === "object" ? prev : {};
    if (prev.last === date) return { last: date, count: prev.count || 1 };
    if (prev.last && prev.last === previousDate(date)) return { last: date, count: (prev.count || 1) + 1 };
    return { last: date, count: 1 };
  }

  // "Dec 2" for the card header, from a YYYY-MM-DD string. Built from the
  // parts so no timezone can shift it a day.
  var MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  function shortDate(ymd) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(ymd || ""));
    if (!m) return "";
    return MONTHS[Number(m[2]) - 1] + " " + Number(m[3]);
  }

  QP.wotd = {
    localDate: localDate,
    shape: shape,
    shortDate: shortDate,
    previousDate: previousDate,
    nextStreak: nextStreak
  };
})();
