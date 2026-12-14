/*
 * Toolbar popup: manual lookup, recent words, today's usage. It renders the
 * exact same card as the on-page one (QP.card), talking to the service worker
 * for lookups and audio so all the caching and cap logic stays in one place.
 */
(function () {
  var QP = window.QP;

  var $ = function (id) {
    return document.getElementById(id);
  };
  var form = $("pp-form");
  var input = $("pp-input");
  var result = $("pp-result");
  var recentsList = $("pp-recents-list");
  var recentsEmpty = $("pp-recents-empty");
  var usageEl = $("pp-usage");
  var suggestList = $("pp-suggest");

  // Bring the shared card stylesheet into this document.
  var style = document.createElement("style");
  style.textContent = QP.cardCss || "";
  document.head.appendChild(style);

  QP.analytics.track(QP.analytics.EVENTS.POPUP_OPENED, {});

  var accent = "us";

  function sendMessage(payload) {
    return new Promise(function (resolve, reject) {
      try {
        chrome.runtime.sendMessage(payload, function (resp) {
          var e = chrome.runtime.lastError;
          if (e) reject(new Error(e.message));
          else resolve(resp);
        });
      } catch (err) {
        reject(err);
      }
    });
  }

  var activeCardCtx = null;
  var atCap = false; // the card on show is the cap screen

  // Recent chips play outside any card, so they keep their own context.
  var recentsCtx = {
    get accent() {
      return accent;
    },
    compact: true,
    requestAudio: function (word, acc, readingId) {
      return sendMessage({ type: "GET_AUDIO", word: word, accent: acc, reading: readingId }).catch(function () {
        return { ok: false, kind: "network" };
      });
    }
  };

  function cardCtx() {
    var ctx = {
      accent: accent,
      compact: true,
      allowAutoplay: true,
      requestAudio: function (word, acc, readingId) {
        return sendMessage({ type: "GET_AUDIO", word: word, accent: acc, reading: readingId }).catch(function () {
          return { ok: false, kind: "network" };
        });
      },
      onRetry: function () {
        doLookup(input.value, "popup");
      },
      // a "Similar words" chip on a not-in-dictionary card
      onLookupWord: function (word) {
        input.value = word;
        hideSuggestions();
        doLookup(word, "suggestion");
      },
      onClose: function () {
        QP.card.stopPlayback(ctx);
        result.hidden = true;
        result.innerHTML = "";
        syncWotd();
      },
      openUrl: function (url) {
        chrome.tabs.create({ url: url });
      }
    };
    return ctx;
  }

  // --- word of the day -------------------------------------------------
  // Fetched (and cached per local date) by the service worker. Two states:
  // the full card until "Got it", then a small "Today <word>" pill in the
  // header for the rest of that day (tap it to open the card again). Showing
  // and playing it never count toward the free lookup limit; "Full entry"
  // opens the word's page on the website.
  var wotdSection = $("pp-wotd");
  var wotdPill = $("pp-wotd-pill");
  var wotdWord = null; // today's model once loaded, else null (nothing shown)
  var wotdDismissed = false; // "Got it" pressed today (stored per date)
  var wotdExpanded = false; // re-opened from the pill, this popup only
  var wotdStreak = 1;
  var wotdDate = QP.wotd.localDate();

  // Shared by the card's and the pill's play buttons: one playback at a time.
  var wotdCtx = {
    get accent() {
      return accent;
    },
    compact: true,
    requestAudio: function (word, acc, readingId) {
      return sendMessage({ type: "GET_AUDIO", word: word, accent: acc, reading: readingId }).catch(function () {
        return { ok: false, kind: "network" };
      });
    }
  };

  function stopWotd() {
    QP.card.stopPlayback(wotdCtx);
  }

  function wotdAccent(w) {
    return accent === "uk" && w.ipa.uk ? "uk" : w.ipa.us ? "us" : "uk";
  }

  function onWotdPlay() {
    if (activeCardCtx) QP.card.stopPlayback(activeCardCtx);
    QP.card.stopPlayback(recentsCtx);
    sendMessage({ type: "WOTD_EVENT", action: "played", word: wotdWord.word }).catch(function () {});
  }

  // The full card shows unless "Got it" was pressed today (and it wasn't
  // re-opened) or a lookup result is on show; the pill shows whenever the
  // card doesn't, so today's word is always one tap away.
  function syncWotd() {
    var full = !!wotdWord && (!wotdDismissed || wotdExpanded) && result.hidden;
    wotdSection.hidden = !full;
    wotdPill.hidden = !wotdWord || full;
  }

  function renderWotd() {
    if (!wotdWord) return syncWotd();
    var w = wotdWord;
    var acc = wotdAccent(w);

    $("pp-wotd-new").hidden = wotdDismissed;
    var side = $("pp-wotd-side");
    side.textContent = wotdStreak >= 2 ? wotdStreak + " days in a row" : QP.wotd.shortDate(w.date);
    side.classList.toggle("pp-wotd-streak", wotdStreak >= 2);
    $("pp-wotd-word").textContent = w.word;
    $("pp-wotd-meta").textContent = [w.partOfSpeech, w.difficulty].filter(Boolean).join(" · ");
    var respell = QP.respell.toRespelling(w.syllables[acc]);
    $("pp-wotd-ipa").textContent = [w.ipa[acc], respell].filter(Boolean).join(" · ");
    $("pp-wotd-def").textContent = w.definition;
    $("pp-wotd-ex").textContent = w.example ? "“" + w.example + "”" : "";

    stopWotd();
    var playSlot = $("pp-wotd-play");
    playSlot.innerHTML = "";
    playSlot.appendChild(QP.card.makePlayButton(w.word, acc, wotdCtx, { icon: true, onPlay: onWotdPlay }));

    // Header pill: a recent-word chip with a "Today" label. Long words drop
    // the label so the pill never crowds the header.
    // Same markup as a recent chip (card.js makeRecentChip) so it picks up
    // the chip styles in both themes, with the play button's own onPlay.
    wotdPill.innerHTML = "";
    var chip = document.createElement("li");
    chip.className = "qp-rchip";
    chip.appendChild(QP.card.makePlayButton(w.word, acc, wotdCtx, { icon: true, soft: true, onPlay: onWotdPlay }));
    var open = document.createElement("button");
    open.type = "button";
    open.className = "qp-rchip__word qp-rchip__word--open qp-focusable";
    if (w.word.length <= 10) {
      var label = document.createElement("span");
      label.className = "pp-wotd-pill-label";
      label.textContent = "Today";
      open.appendChild(label);
    }
    var name = document.createElement("span");
    name.className = "pp-wotd-pill-word";
    name.textContent = w.word;
    open.appendChild(name);
    open.title = "Word of the day: " + w.word;
    open.setAttribute("aria-label", "Show today's word, " + w.word);
    open.addEventListener("click", expandWotd);
    chip.appendChild(open);
    wotdPill.appendChild(chip);
    syncWotd();
  }

  // Pill tapped: bring the full card back (closing a result if one is open).
  function expandWotd() {
    if (!wotdWord) return;
    if (!result.hidden) closeResult();
    wotdExpanded = true;
    sendMessage({ type: "WOTD_EVENT", action: "expanded", word: wotdWord.word }).catch(function () {});
    syncWotd();
  }

  $("pp-wotd-got").addEventListener("click", function () {
    if (!wotdWord) return;
    stopWotd();
    wotdDismissed = true;
    wotdExpanded = false;
    $("pp-wotd-new").hidden = true;
    sendMessage({ type: "WOTD_EVENT", action: "dismissed", word: wotdWord.word, date: wotdDate }).catch(function () {});
    syncWotd();
  });

  $("pp-wotd-entry").addEventListener("click", function () {
    if (!wotdWord) return;
    sendMessage({ type: "WOTD_EVENT", action: "opened", word: wotdWord.word }).catch(function () {});
    chrome.tabs.create({ url: QP.config.wordUrl(wotdWord.word) });
  });

  function loadWotd() {
    sendMessage({ type: "GET_WOTD", date: wotdDate })
      .then(function (res) {
        wotdWord = res && res.ok && res.word ? res.word : null;
        wotdDismissed = !!(res && res.dismissed);
        wotdStreak = (res && res.streak) || 1;
        renderWotd();
      })
      .catch(function () {
        wotdWord = null;
        syncWotd();
      });
  }

  function closeResult() {
    if (activeCardCtx) QP.card.stopPlayback(activeCardCtx);
    activeCardCtx = null;
    result.hidden = true;
    result.innerHTML = "";
    atCap = false;
    $("pp-recents-title").textContent = "Recent";
    refreshUsage();
  }

  function showView(view) {
    if (activeCardCtx) QP.card.stopPlayback(activeCardCtx);
    QP.card.stopPlayback(recentsCtx);
    stopWotd();
    // At the cap, the list below the card is what can still be played.
    atCap = view.state === "cap";
    $("pp-recents-title").textContent = atCap ? "Still playable" : "Recent";
    result.hidden = false;
    syncWotd();
    activeCardCtx = cardCtx();
    QP.card.render(result, view, activeCardCtx);
  }

  // Audio now plays in the extension's offscreen document (see card.js), not
  // a local <audio> element, so it no longer dies automatically when this
  // popup closes - stop it explicitly.
  window.addEventListener("pagehide", function () {
    if (activeCardCtx) QP.card.stopPlayback(activeCardCtx);
    QP.card.stopPlayback(recentsCtx);
    stopWotd();
  });

  var clearBtn = $("pp-clear");
  function syncClear() {
    clearBtn.hidden = !input.value;
  }

  clearBtn.addEventListener("click", function () {
    input.value = "";
    syncClear();
    hideSuggestions();
    if (activeCardCtx) QP.card.stopPlayback(activeCardCtx);
    activeCardCtx = null;
    result.hidden = true;
    result.innerHTML = "";
    syncWotd();
    atCap = false;
    $("pp-recents-title").textContent = "Recent";
    refreshUsage();
    input.focus();
  });

  function doLookup(raw, source) {
    var text = String(raw || "").trim();
    if (!text) return;
    syncClear();
    showView({ kind: "loading", word: text.split(/\s+/)[0] });
    sendMessage({ type: "LOOKUP", word: text, source: source })
      .then(function (res) {
        showView(res || { state: "error", kind: "unknown" });
        refreshUsage();
        refreshRecents();
      })
      .catch(function () {
        showView({ state: "error", kind: "network" });
      });
  }

  form.addEventListener("submit", function (e) {
    e.preventDefault();
    hideSuggestions();
    doLookup(input.value, "popup");
  });

  // --- search suggestions --------------------------------------------
  // Bundled wordlist (src/data/wordlist.txt), loaded lazily on first focus
  // or keystroke and kept in memory only for this popup's lifetime - the
  // popup's JS is torn down on close, so there is nothing to persist here.
  var suggestions = [];
  var suggestIndex = -1;
  var suggestQuery = "";
  var wordlistPromise = null;

  function ensureWordlist() {
    if (!wordlistPromise) {
      wordlistPromise = QP.suggest.load(chrome.runtime.getURL("src/data/wordlist.txt"));
    }
    return wordlistPromise;
  }

  function hideSuggestions() {
    suggestions = [];
    suggestIndex = -1;
    suggestQuery = "";
    suggestList.hidden = true;
    suggestList.innerHTML = "";
    input.setAttribute("aria-expanded", "false");
  }

  function renderSuggestions() {
    suggestList.innerHTML = "";
    suggestions.forEach(function (word, i) {
      var li = document.createElement("li");
      var btn = document.createElement("button");
      btn.type = "button";
      btn.className = "pp-suggest-item" + (i === suggestIndex ? " pp-suggest-active" : "");
      btn.setAttribute("role", "option");
      // Muted typed prefix + bold completed remainder, e.g. "behal" + "f".
      var typed = document.createElement("span");
      typed.className = "pp-suggest-typed";
      typed.textContent = word.slice(0, suggestQuery.length);
      var rest = document.createElement("span");
      rest.className = "pp-suggest-rest";
      rest.textContent = word.slice(suggestQuery.length);
      btn.appendChild(typed);
      btn.appendChild(rest);
      // Plain click, same as the recent chips and every other button in this
      // popup - nothing here hides the dropdown on blur, so there is no
      // input-blur race to dodge with a mousedown+preventDefault trick.
      btn.addEventListener("click", function () {
        selectSuggestion(word);
      });
      li.appendChild(btn);
      suggestList.appendChild(li);
    });
    suggestList.hidden = suggestions.length === 0;
    input.setAttribute("aria-expanded", suggestions.length > 0 ? "true" : "false");
  }

  function updateSuggestions() {
    var text = input.value.trim().toLowerCase();
    if (!text) {
      hideSuggestions();
      return;
    }
    ensureWordlist().then(function (list) {
      // The list the user is still typing may have moved on by the time the
      // (one-time) load resolves - re-check against the live input value.
      if (input.value.trim().toLowerCase() !== text) return;
      var matches = QP.suggest.pickPrefixMatches(list, text, 5);
      var exact = matches.indexOf(text) !== -1;
      suggestions = exact ? [] : matches;
      suggestIndex = -1;
      suggestQuery = text;
      renderSuggestions();
    });
  }

  // Selecting a suggestion performs the exact same lookup as pressing Enter.
  function selectSuggestion(word) {
    input.value = word;
    hideSuggestions();
    doLookup(word, "popup_suggest");
  }

  input.addEventListener("focus", function () {
    ensureWordlist();
  });

  input.addEventListener("input", function () {
    syncClear();
    updateSuggestions();
  });

  input.addEventListener("keydown", function (e) {
    if (suggestList.hidden || suggestions.length === 0) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      suggestIndex = suggestIndex < suggestions.length - 1 ? suggestIndex + 1 : 0;
      renderSuggestions();
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      suggestIndex = suggestIndex > 0 ? suggestIndex - 1 : suggestions.length - 1;
      renderSuggestions();
    } else if (e.key === "Enter") {
      if (suggestIndex >= 0) {
        e.preventDefault();
        selectSuggestion(suggestions[suggestIndex]);
      } else {
        hideSuggestions();
      }
    } else if (e.key === "Escape") {
      hideSuggestions();
    }
  });

  document.addEventListener("mousedown", function (e) {
    if (!suggestList.hidden && !e.target.closest(".pp-search-wrap")) {
      hideSuggestions();
    }
  });

  $("pp-settings").addEventListener("click", function () {
    if (chrome.runtime.openOptionsPage) chrome.runtime.openOptionsPage();
  });

  $("pp-site").addEventListener("click", function (e) {
    e.preventDefault();
    chrome.tabs.create({ url: QP.config.SITE_URL });
  });

  function refreshRecents() {
    QP.store.getRecents().then(function (list) {
      QP.card.stopPlayback(recentsCtx);
      recentsList.innerHTML = "";
      if (!list.length) {
        recentsEmpty.hidden = false;
        return;
      }
      recentsEmpty.hidden = true;
      list.forEach(function (item) {
        recentsList.appendChild(
          QP.card.makeRecentChip(item, accent, recentsCtx, function () {
            QP.analytics.track(QP.analytics.EVENTS.RECENT_OPENED, { word: item.word });
            input.value = item.word;
            doLookup(item.word, "popup_recent");
          })
        );
      });
    });
  }

  function refreshUsage() {
    sendMessage({ type: "GET_USAGE" })
      .then(function (u) {
        if (!u) {
          usageEl.textContent = "";
          return;
        }
        if (atCap) {
          usageEl.textContent = "Replays are always free";
          return;
        }
        var txt = u.used + " word" + (u.used === 1 ? "" : "s") + " looked up today";
        if (u.remaining === 0 && u.resetsAt) {
          txt = "Free lookups reset in ~" + QP.util.hoursUntil(u.resetsAt) + "h";
        }
        usageEl.textContent = txt;
      })
      .catch(function () {
        usageEl.textContent = "";
      });
  }

  QP.store.getSettings().then(function (s) {
    accent = s.accent === "uk" ? "uk" : "us";
    QP.theme.applyToPage(s.theme);
    refreshRecents();
    refreshUsage();
    loadWotd(); // after the accent is known, so the IPA shown matches it
  });

  input.focus();
})();
