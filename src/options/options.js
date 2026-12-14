/*
 * Options page wiring. All settings live in chrome.storage.local via QP.store.
 * Preferences (on-page button, autoplay, accent, theme) only take effect when the user
 * presses Save changes. The buttons further down the page (clear recents, reset
 * usage and so on) are one-off actions and run straight away.
 */
(function () {
  var QP = window.QP;
  var $ = function (id) {
    return document.getElementById(id);
  };

  function sendMessage(payload) {
    return new Promise(function (resolve) {
      try {
        chrome.runtime.sendMessage(payload, function (resp) {
          void chrome.runtime.lastError;
          resolve(resp);
        });
      } catch (e) {
        resolve(null);
      }
    });
  }

  // --- preferences, saved by the Save changes button -------------------
  var selBtn = $("op-selbtn");
  var autoplayBox = $("op-autoplay");
  var accentRadios = document.querySelectorAll('input[name="op-accent"]');
  var themeRadios = document.querySelectorAll('input[name="op-theme"]');
  var saveBtn = $("op-save");
  var saveStatus = $("op-save-status");
  var saved = null; // what's in storage; null until it has loaded

  function radioValue(radios) {
    var picked = Array.prototype.find.call(radios, function (r) {
      return r.checked;
    });
    return picked ? picked.value : null;
  }

  function currentForm() {
    return {
      selectionButton: selBtn.checked,
      autoplay: autoplayBox.checked,
      accent: radioValue(accentRadios) === "uk" ? "uk" : "us",
      theme: QP.theme.normalize(radioValue(themeRadios))
    };
  }

  function isDirty() {
    if (!saved) return false;
    var form = currentForm();
    return (
      form.selectionButton !== saved.selectionButton ||
      form.autoplay !== saved.autoplay ||
      form.accent !== saved.accent ||
      form.theme !== saved.theme
    );
  }

  function onFormChange() {
    var dirty = isDirty();
    saveBtn.disabled = !dirty;
    saveStatus.textContent = dirty ? "Unsaved changes" : "";
  }

  Promise.all([QP.store.getSettings(), QP.store.getAutoplay()]).then(function (loaded) {
    var s = loaded[0];
    saved = { selectionButton: s.selectionButton, autoplay: loaded[1], accent: s.accent, theme: s.theme };
    selBtn.checked = s.selectionButton;
    autoplayBox.checked = saved.autoplay;
    accentRadios.forEach(function (r) {
      r.checked = r.value === s.accent;
    });
    themeRadios.forEach(function (r) {
      r.checked = r.value === s.theme;
    });
    QP.theme.applyToPage(s.theme);
  });

  // The card has its own autoplay toggle. Follow it, so a later save here
  // can't quietly put the old value back.
  chrome.storage.onChanged.addListener(function (changes, area) {
    if (area !== "local" || !changes.autoplay || !saved) return;
    var on = changes.autoplay.newValue === true;
    if (on === saved.autoplay) return; // our own save coming back
    saved.autoplay = on;
    autoplayBox.checked = saved.autoplay;
    onFormChange();
  });

  selBtn.addEventListener("change", onFormChange);
  autoplayBox.addEventListener("change", onFormChange);
  accentRadios.forEach(function (r) {
    r.addEventListener("change", onFormChange);
  });
  themeRadios.forEach(function (r) {
    r.addEventListener("change", onFormChange);
  });

  saveBtn.addEventListener("click", function () {
    var form = currentForm();
    saveBtn.disabled = true;
    var prefs = { selectionButton: form.selectionButton, accent: form.accent, theme: form.theme };
    Promise.all([QP.store.setSettings(prefs), QP.store.setAutoplay(form.autoplay)]).then(function () {
      saved = form;
      QP.theme.applyToPage(form.theme);
      saveStatus.textContent = "Saved";
    });
  });

  window.addEventListener("beforeunload", function (e) {
    if (isDirty()) e.preventDefault();
  });

  // --- which browser, for the wording only --------------------------------
  // Edge's user agent carries "Edg/"; everything else this ships on is Chrome.
  var browserName = /\bEdg\//.test(navigator.userAgent) ? "Edge" : "Chrome";
  $("op-browser-name").textContent = browserName;

  // --- keyboard shortcut ----------------------------------------------------
  var shortcutEl = $("op-shortcut");
  function showShortcut(shortcut) {
    shortcutEl.innerHTML = "";
    if (!shortcut) {
      shortcutEl.textContent = "Not set";
      return;
    }
    shortcut.split("+").forEach(function (key) {
      var k = document.createElement("kbd");
      k.textContent = key;
      shortcutEl.appendChild(k);
    });
  }
  if (chrome.commands && chrome.commands.getAll) {
    chrome.commands.getAll(function (cmds) {
      var c = (cmds || []).find(function (x) {
        return x.name === "pronounce-selection";
      });
      showShortcut(c && c.shortcut);
    });
  }
  $("op-change-shortcut").addEventListener("click", function () {
    chrome.tabs.create({ url: "chrome://extensions/shortcuts" });
  });

  // --- recents --------------------------------------------------------------
  function refreshRecents() {
    QP.store.getRecents().then(function (list) {
      $("op-recents-count").textContent =
        list.length === 0
          ? "No recent words stored."
          : list.length +
            (list.length === 1 ? " word" : " words") +
            " stored in this browser. Nothing here is synced or uploaded.";
      $("op-clear-recents").disabled = list.length === 0;
    });
  }
  $("op-clear-recents").addEventListener("click", function () {
    QP.store.clearRecents().then(refreshRecents);
  });

  // --- usage: a count only, the limit itself is not advertised ---------------
  function refreshUsage() {
    sendMessage({ type: "GET_USAGE" }).then(function (u) {
      if (!u) {
        $("op-usage").textContent = "Usage isn't available right now.";
        return;
      }
      $("op-usage").textContent =
        u.used + (u.used === 1 ? " word" : " words") + " looked up in the last 24 hours";
      var hint = "Words you've already looked up still replay for free.";
      if (u.remaining === 0 && u.resetsAt) {
        hint = "Your next lookup frees up in about " + QP.util.hoursUntil(u.resetsAt) + " hours. " + hint;
      }
      $("op-usage-hint").textContent = hint;
    });
  }

  // --- diagnostics ----------------------------------------------------------
  function refreshDiag() {
    QP.analytics.summary().then(function (sum) {
      var lines = [];
      lines.push("events total: " + sum.total);
      if (sum.firstAt) lines.push("since: " + new Date(sum.firstAt).toLocaleString());
      lines.push("");
      Object.keys(QP.analytics.EVENTS).forEach(function (k) {
        var name = QP.analytics.EVENTS[k];
        lines.push(name.padEnd(20, " ") + " " + (sum.counts[name] || 0));
      });
      $("op-diag").textContent = lines.join("\n");
    });
  }
  $("op-copy-diag").addEventListener("click", function () {
    QP.analytics.all().then(function (all) {
      var text = JSON.stringify(all, null, 2);
      navigator.clipboard.writeText(text).then(
        function () {
          var b = $("op-copy-diag");
          var was = b.textContent;
          b.textContent = "Copied";
          setTimeout(function () {
            b.textContent = was;
          }, 1200);
        },
        function () {}
      );
    });
  });
  $("op-clear-diag").addEventListener("click", function () {
    QP.analytics.clear().then(refreshDiag);
  });

  // --- links and version ----------------------------------------------------
  $("op-site").href = QP.config.SITE_URL;
  $("op-privacy").href = QP.config.PRIVACY_URL;
  $("op-plus").href = QP.config.PLUS_OPTIONS_URL;
  $("op-feedback").href = QP.config.CONTACT_URL;
  $("op-version").textContent =
    "QuickPronounce for " + browserName + " \u00b7 v" + chrome.runtime.getManifest().version;

  refreshRecents();
  refreshUsage();
  refreshDiag();
})();
