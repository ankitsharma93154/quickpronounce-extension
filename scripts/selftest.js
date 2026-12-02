#!/usr/bin/env node
/*
 * Headless unit checks for the framework-free logic modules. Loads the core
 * classic scripts into one sandbox with stubbed `self` / `chrome`, then
 * asserts behaviour. No test framework.
 *
 *   node scripts/selftest.js
 */
"use strict";

const fs = require("fs");
const path = require("path");
const vm = require("vm");

const ROOT = path.join(__dirname, "..");
let passed = 0;
let failed = 0;

function ok(name, cond) {
  if (cond) {
    passed++;
    console.log("  ok   " + name);
  } else {
    failed++;
    console.error("  FAIL " + name);
  }
}
function eq(name, a, b) {
  ok(name + "  (" + JSON.stringify(a) + " === " + JSON.stringify(b) + ")", JSON.stringify(a) === JSON.stringify(b));
}

// --- sandbox with in-memory chrome.storage.local ----------------------
const storageData = {};
let sandboxManifest = { update_url: "https://clients2.google.com/service/update2/crx" };
const chromeStub = {
  runtime: { lastError: null, getManifest: () => sandboxManifest },
  storage: {
    local: {
      get(key, cb) {
        const out = {};
        if (typeof key === "string") {
          if (key in storageData) out[key] = storageData[key];
        }
        cb(out);
      },
      set(obj, cb) {
        Object.assign(storageData, obj);
        cb && cb();
      }
    }
  }
};

const sandbox = { console };
sandbox.self = sandbox;
sandbox.window = sandbox;
sandbox.chrome = chromeStub;
sandbox.atob = (b64) => Buffer.from(b64, "base64").toString("binary");
vm.createContext(sandbox);

function load(rel) {
  const code = fs.readFileSync(path.join(ROOT, rel), "utf8");
  vm.runInContext(code, sandbox, { filename: rel });
}

["src/core/globals.js", "src/core/util.js", "src/core/config.js", "src/core/respell.js", "src/core/readings.js", "src/core/normalize.js", "src/core/audioCache.js", "src/core/store.js", "src/core/cap.js", "src/core/offlineData.js", "src/core/offlineCache.js", "src/core/wotd.js", "src/core/api.js", "src/core/suggest.js", "src/core/ratePrompt.js"].forEach(load);

const QP = sandbox.QP;

(async function run() {
  console.log("normalize:");
  eq('"running," -> running', QP.normalize.normalizeWord('"running,"').word, "running");
  eq("(accommodation) -> accommodation", QP.normalize.normalizeWord("(accommodation)").word, "accommodation");
  eq('"Hello!" -> hello', QP.normalize.normalizeWord('"Hello!"').word, "hello");
  eq("Running -> running", QP.normalize.normalizeWord("Running").word, "running");
  eq("don't kept", QP.normalize.normalizeWord("don't").word, "don't");
  eq("well-being kept", QP.normalize.normalizeWord("well-being").word, "well-being");
  {
    const r = QP.normalize.normalizeWord("quick brown fox");
    ok("multiword flagged + first token", r.multiword === true && r.word === "quick");
  }
  {
    // first token may be a real short word; that is fine, it has a pronunciation
    const r = QP.normalize.normalizeWord("a quick brown fox");
    ok("multiword picks first token 'a'", r.multiword === true && r.word === "a");
  }
  {
    // leading punctuation token is skipped to the first token with letters
    const r = QP.normalize.normalizeWord('"  -- quick brown');
    ok("skips punctuation-only leading token", r.word === "quick" && r.multiword === true);
  }
  ok("whitespace -> not ok", QP.normalize.normalizeWord("   ").ok === false);
  ok("digits/punct only -> not ok", QP.normalize.normalizeWord("123 -- !!").ok === false);
  eq("leading spaces + comma", QP.normalize.normalizeWord("  ,word ").word, "word");

  console.log("respell:");
  eq(
    "pronunciation respelling",
    QP.respell.toRespelling([
      { text: "pruh", stress: 0 },
      { text: "nun", stress: 2 },
      { text: "see", stress: 0 },
      { text: "ay", stress: 1 },
      { text: "shuhn", stress: 0 }
    ]),
    "pruh·Nun·see·AY·shuhn"
  );
  eq("empty syllables -> ''", QP.respell.toRespelling([]), "");
  eq("count", QP.respell.syllableCount([{ text: "a" }, { text: "b" }, { text: "" }]), 2);

  console.log("offlineCache:");
  ok("has(pronunciation)", QP.offlineCache.has("pronunciation") === true);
  ok("lookup miss -> null", QP.offlineCache.lookup("zzznotaword") === null);
  {
    const hit = QP.offlineCache.lookup("schedule");
    ok("schedule has us+uk ipa", !!(hit && hit.ipa.us && hit.ipa.uk && hit.ipa.us !== hit.ipa.uk));
  }

  console.log("cap (limit forced to 3):");
  QP.config.DAILY_UNIQUE_WORD_LIMIT = 3;
  await QP.cap.reset();
  let r1 = await QP.cap.record("alpha");
  ok("1st new word allowed + consumed", r1.allowed && r1.consumed);
  let r2 = await QP.cap.record("alpha");
  ok("same word again: allowed, not consumed", r2.allowed && !r2.consumed && r2.alreadyKnown);
  await QP.cap.record("bravo");
  await QP.cap.record("charlie");
  let r5 = await QP.cap.record("delta");
  ok("4th new word blocked", r5.allowed === false && r5.usage.remaining === 0);
  let r6 = await QP.cap.record("bravo");
  ok("known word still allowed at cap", r6.allowed === true && r6.consumed === false);
  const snap = await QP.cap.snapshot();
  eq("snapshot used", snap.used, 3);
  ok("snapshot resetsAt in the future", typeof snap.resetsAt === "number" && snap.resetsAt > Date.now());

  console.log("pickSenses (duplicate-POS entry selection):");
  {
    // real shape from the dataset: "sir" has three separate Noun entries -
    // the first is an unrelated initialism, so it must be skipped in favor
    // of the real "titular prefix" sense further down the list.
    const entries = [
      { partOfSpeech: "Noun", definitions: ["Initialism of surface insulation resistance."] },
      { partOfSpeech: "Name", definitions: ["Initialism of Special Intensive Revision, a voter-roll revision process in India."] },
      { partOfSpeech: "Adjective", definitions: ["Initialism of susceptible-infected/infectious-removed/recovered."] },
      { partOfSpeech: "Noun", definitions: ["The titular prefix given to a knight or baronet."] },
      { partOfSpeech: "Name", definitions: ["Alternative form of Syr."] },
      { partOfSpeech: "Noun", definitions: ["A man of a higher rank or position."] },
      { partOfSpeech: "Verb", definitions: ["To address another individual using \"sir\"."] }
    ];
    const senses = QP.api.pickSenses(entries, "Noun");
    const noun = senses.find((s) => s.pos === "Noun");
    ok("sir: Noun sense skips the initialism entry", noun && noun.definition === "The titular prefix given to a knight or baronet.");
    ok("sir: primary Noun sense still leads", senses[0].pos === "Noun");
  }
  {
    // "ad": first Noun entry is an initialism, a later Noun entry is the
    // real meaning - same shape, different word, confirms it's not a
    // one-off fix for "sir" specifically.
    const entries = [
      { partOfSpeech: "Noun", definitions: ["Initialism of assistant director."] },
      { partOfSpeech: "Adverb", definitions: ["Initialism of Anno Domini (borrowed from Latin); in the year of our Lord."] },
      { partOfSpeech: "Adjective", definitions: ["Initialism of antidumping."] },
      { partOfSpeech: "Name", definitions: ["Initialism of Abu Dhabi."] },
      { partOfSpeech: "Noun", definitions: ["Advantage; also, designating the left-hand side, from the player's point of view."] },
      { partOfSpeech: "Preposition", definitions: ["to, toward"] }
    ];
    const senses = QP.api.pickSenses(entries, "Noun");
    const noun = senses.find((s) => s.pos === "Noun");
    eq("ad: Noun sense skips the initialism entry", noun.definition, "Advantage; also, designating the left-hand side, from the player's point of view.");
  }
  {
    // "app": the alt-form-of signal, not initialism - a different family of
    // the same underlying problem.
    const entries = [
      { partOfSpeech: "Noun", definitions: ["Alternative form of app."] },
      { partOfSpeech: "Name", definitions: ["A surname from German."] },
      { partOfSpeech: "Noun", definitions: ["An application (program), especially a small one designed for a mobile device."] }
    ];
    const senses = QP.api.pickSenses(entries, "Noun");
    const noun = senses.find((s) => s.pos === "Noun");
    eq("app: Noun sense skips the alt-form entry", noun.definition, "An application (program), especially a small one designed for a mobile device.");
  }
  {
    // "aaa"-shaped: every entry sharing the POS is non-primary - there is no
    // better option, so the first one must be kept rather than discarded.
    const entries = [
      { partOfSpeech: "Noun", definitions: ["Initialism of abdominal aortic aneurysm."] },
      { partOfSpeech: "Noun", definitions: ["Initialism of abdominal aortic aneurysm; a second listing."] }
    ];
    const senses = QP.api.pickSenses(entries, "Noun");
    eq("aaa: no better option -> first entry kept", senses[0].definition, "Initialism of abdominal aortic aneurysm.");
  }
  {
    // control: duplicate POS where the first entry is already a plain,
    // ordinary sense - must NOT be swapped for a later one just because a
    // later one exists (first-wins is correct here, e.g. "bank" - financial
    // institution vs. riverbank, both legitimate, neither should be demoted).
    const entries = [
      { partOfSpeech: "Noun", definitions: ["A financial institution."] },
      { partOfSpeech: "Name", definitions: ["A surname."] },
      { partOfSpeech: "Noun", definitions: ["The edge of a river or lake."] }
    ];
    const senses = QP.api.pickSenses(entries, "Noun");
    const noun = senses.find((s) => s.pos === "Noun");
    eq("bank-like: first legitimate Noun sense is left alone", noun.definition, "A financial institution.");
  }
  {
    // control: ordinary word, one entry per POS, no duplicates at all -
    // completely unaffected by this change.
    const entries = [{ partOfSpeech: "Noun", definitions: ["The formal or informal way in which a word is made to sound when spoken."] }];
    const senses = QP.api.pickSenses(entries, "Noun");
    eq("single-entry word unchanged", senses.length, 1);
    eq("single-entry word: definition intact", senses[0].definition, "The formal or informal way in which a word is made to sound when spoken.");
  }

  console.log("pickSenses (multiple definitions per part of speech):");
  {
    // several entries and several definitions per entry share one POS: all are
    // gathered, ordinary ones first, obscure ones demoted, duplicates dropped,
    // capped at three.
    const entries = [
      { partOfSpeech: "Verb", definitions: ["(archaic) To flow.", "To move quickly on foot."] },
      { partOfSpeech: "Verb", definitions: ["To operate or manage.", "To move quickly on foot."] },
      { partOfSpeech: "Verb", definitions: ["To continue over time."] }
    ];
    const senses = QP.api.pickSenses(entries, "Verb");
    eq("multi-def: capped at 3", senses[0].definitions.length, 3);
    eq("multi-def: ordinary senses lead, in order", senses[0].definitions, [
      "To move quickly on foot.",
      "To operate or manage.",
      "To continue over time."
    ]);
    eq("multi-def: definition is the first ranked one", senses[0].definition, "To move quickly on foot.");
  }
  {
    const entries = [{ partOfSpeech: "Noun", definitions: ["A test."] }];
    const senses = QP.api.pickSenses(entries, "Noun");
    eq("single definition stays a one-item list", senses[0].definitions, ["A test."]);
  }

  console.log("suggest (prefix matching over a bundled wordlist):");
  {
    const list = ["ace", "act", "action", "actor", "add", "apple", "banana", "bandana", "band"].sort();
    eq(
      "multiple suggestions share a prefix, in sorted order",
      QP.suggest.pickPrefixMatches(list, "ac"),
      ["ace", "act", "action", "actor"]
    );
    eq(
      "limit caps the number of suggestions",
      QP.suggest.pickPrefixMatches(list, "ac", 2),
      ["ace", "act"]
    );
    eq("no-match prefix -> empty list", QP.suggest.pickPrefixMatches(list, "zzz"), []);
    eq(
      "prefix matching an exact entry still returns it among matches",
      QP.suggest.pickPrefixMatches(list, "band"),
      ["band", "bandana"]
    );
    eq(
      "single-candidate prefix",
      QP.suggest.pickPrefixMatches(list, "app"),
      ["apple"]
    );
    eq("empty prefix matches from the start of the list", QP.suggest.pickPrefixMatches(list, "", 3), ["ace", "act", "action"]);
  }

  console.log("ratePrompt (engaged-user rating prompt):");
  {
    const RP = QP.ratePrompt;
    const DAY = 24 * 60 * 60 * 1000;
    const now = Date.now();
    const days = (n) => Array.from({ length: n }, (_, i) => RP.localDay(now - i * DAY));
    const st = (o) => Object.assign({ seeded: true, fullHistory: false, activeDays: [], lookups: 0, shows: 0, nextAt: 0, done: false }, o);
    const old = now - 8 * DAY;

    ok("eligible: 8d old, 25 lookups, 4 days", RP.due(st({ lookups: 25, activeDays: days(4) }), old, now) === true);
    ok("not eligible: installed 6 days ago", RP.due(st({ lookups: 25, activeDays: days(4) }), now - 6 * DAY, now) === false);
    ok("not eligible: no installedAt", RP.due(st({ lookups: 25, activeDays: days(4) }), undefined, now) === false);
    ok("not eligible: 24 lookups", RP.due(st({ lookups: 24, activeDays: days(4) }), old, now) === false);
    ok("not eligible: 3 active days", RP.due(st({ lookups: 25, activeDays: days(3) }), old, now) === false);
    ok("full history stands in for active days", RP.due(st({ lookups: 25, activeDays: days(1), fullHistory: true }), old, now) === true);
    ok("full history still needs 25 lookups", RP.due(st({ lookups: 10, fullHistory: true }), old, now) === false);
    ok("never after done", RP.due(st({ lookups: 99, activeDays: days(9), done: true }), old, now) === false);
    ok("still due after 3 seen shows", RP.due(st({ lookups: 99, activeDays: days(9), shows: 3 }), old, now) === true);
    ok("never after 4 seen shows", RP.due(st({ lookups: 99, activeDays: days(9), shows: 4 }), old, now) === false);
    ok("not before nextAt", RP.due(st({ lookups: 99, activeDays: days(9), shows: 1, nextAt: now + DAY }), old, now) === false);

    // seeding from the local analytics buffer
    const ev = (event, props, ts) => ({ event, props, ts });
    const seeded = RP.seedFrom([
      ev("lookup", { found: true }, now),
      ev("lookup", { found: true }, now - DAY),
      ev("cached_lookup", {}, now - 2 * DAY),
      ev("lookup", { found: false }, now - 3 * DAY),
      ev("popup_opened", {}, now - 4 * DAY),
      ev("cap_hit", {}, now - 5 * DAY)
    ]);
    eq("seed counts found + cached lookups only", seeded.lookups, 3);
    eq("seed counts their distinct days", seeded.activeDays.length, 3);
    ok("seed: short buffer is not full history", seeded.fullHistory === false && seeded.seeded === true);
    const full = RP.seedFrom(Array.from({ length: QP.config.ANALYTICS_BUFFER_MAX }, () => ev("lookup", { found: true }, now)));
    ok("seed: full buffer -> fullHistory", full.fullHistory === true && full.lookups === QP.config.ANALYTICS_BUFFER_MAX);

    // full flow through storage
    await QP.store.setMeta({ installedAt: old });
    await QP.store.setRatePrompt(st({ lookups: 23, activeDays: days(4) }));
    eq("24th lookup: no prompt yet", await RP.onSuccessfulLookup({ canShow: true }), null);
    eq("popup lookup counts but never shows", await RP.onSuccessfulLookup({ canShow: false }), null);
    eq("next on-page lookup: first variant", await RP.onSuccessfulLookup({ canShow: true }), { variant: "first" });
    eq("an unseen offer costs nothing: offered again", await RP.onSuccessfulLookup({ canShow: true }), { variant: "first" });
    eq("offers alone never count as shows", (await QP.store.getRatePrompt()).shows, 0);
    const beforeSeen = Date.now();
    await RP.respond("seen");
    let rp = await QP.store.getRatePrompt();
    ok("seen counts one show and holds it to the next local day", rp.shows === 1 && rp.nextAt === RP.startOfNextDay(beforeSeen) && rp.nextAt > beforeSeen);
    eq("same day after seen: no prompt", await RP.onSuccessfulLookup({ canShow: true }), null);
    await RP.respond("later");
    rp = await QP.store.getRatePrompt();
    ok("later does not end it, and waits a week", rp.done === false && rp.nextAt >= beforeSeen + QP.config.RATE_PROMPT.REASK_DELAY_MS);
    await QP.store.setRatePrompt(Object.assign(rp, { nextAt: 0 }));
    eq("after the delay: second variant", await RP.onSuccessfulLookup({ canShow: true }), { variant: "second" });
    for (let i = 0; i < 3; i++) {
      await RP.respond("seen");
      await QP.store.setRatePrompt(Object.assign(await QP.store.getRatePrompt(), { nextAt: 0 }));
    }
    rp = await QP.store.getRatePrompt();
    ok("ignored shows alone do not set done (other tabs would pull it)", rp.done === false && rp.shows === 4);
    eq("never a fifth", await RP.onSuccessfulLookup({ canShow: true }), null);

    await QP.store.setRatePrompt(st({ lookups: 99, activeDays: days(5) }));
    await RP.respond("rate");
    ok("rate ends it", (await QP.store.getRatePrompt()).done === true);
    await QP.store.setRatePrompt(st({ lookups: 99, activeDays: days(5) }));
    await RP.respond("dismiss");
    ok("dismiss ends it", (await QP.store.getRatePrompt()).done === true);

    // an install from before this feature: no ratePrompt key yet
    delete storageData.ratePrompt;
    await QP.store.setAnalyticsBuffer(Array.from({ length: 30 }, (_, i) => ev("lookup", { found: true }, now - (i % 5) * DAY)));
    eq("unseeded install seeds lazily and qualifies", await RP.onSuccessfulLookup({ canShow: true }), { variant: "first" });
    const after = await QP.store.getRatePrompt();
    ok("lazy seed kept history (30 + this one)", after.seeded === true && after.lookups === 31 && after.activeDays.length === 5);
  }

  // Heteronym readings. The fixture is real /ext/v1/dictionary response data
  // (dataset v5.1); fetch is a fake, nothing leaves this process.
  console.log("\nreadings (validation):");
  {
    const R = QP.readings;
    const fixture = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", "readings-v5.1.json"), "utf8"));
    const word = (w) => JSON.parse(JSON.stringify(fixture[w]));

    for (const w of ["record", "belay", "laser", "cos", "lead"]) {
      const rs = R.valid(word(w));
      ok(w + ": accepted, default first, exactly one default", rs && rs[0].isDefault && rs.filter((r) => r.isDefault).length === 1);
    }
    eq("ordinary word -> null", R.valid(word("apple")), null);
    eq("missing data -> null", R.valid(undefined), null);
    {
      const { isHeteronym, readings, ...old } = word("record");
      eq("response without the fields -> null", R.valid(old), null);
    }
    const malformed = {
      "isHeteronym not true": (d) => { d.isHeteronym = "true"; },
      "one reading": (d) => { d.readings = d.readings.slice(0, 1); },
      "readings not an array": (d) => { d.readings = "nope"; },
      "bad id": (d) => { d.readings[1].id = "verb"; },
      "duplicate id": (d) => { d.readings[1].id = d.readings[0].id; },
      "no default": (d) => { d.readings[0].isDefault = false; },
      "two defaults": (d) => { d.readings[1].isDefault = true; },
      "missing phonetics": (d) => { delete d.readings[1].phonetics; },
      "non-string IPA": (d) => { d.readings[1].phonetics.us = 5; },
      "missing inherited": (d) => { delete d.readings[1].inherited; },
      "null reading": (d) => { d.readings[1] = null; },
      "entryIndexes out of range": (d) => { d.readings[1].entryIndexes = [99, -1, 1.5]; },
      "entries missing": (d) => { delete d.entries; }
    };
    for (const name of Object.keys(malformed)) {
      const d = word("record");
      malformed[name](d);
      eq("malformed (" + name + ") -> null", R.valid(d), null);
    }
    {
      const d = word("record");
      d.readings[0].entryIndexes = [0, 1, 42];
      eq("out-of-range indexes dropped, valid kept", R.valid(d)[0].entryIndexes, [0, 1]);
    }

    console.log("\nreadings (accents and labels):");
    const laser = R.valid(word("laser"));
    const inheritedUs = laser.find((r) => r.inherited.us);
    {
      const v = R.forAccent(inheritedUs, "us");
      ok("inherited accent: unavailable, no IPA or respelling", !v.available && v.ipa === null && v.syllables.length === 0 && v.respell === "");
      const u = R.forAccent(inheritedUs, "uk");
      ok("same reading in the other accent plays", u.available && u.ipa === inheritedUs.ipa.uk && u.syllableCount > 0);
    }
    eq("lead tabs", R.tabLabels(R.valid(word("lead")), "us"), ["lehd", "leed"]);
    eq("record tabs US", R.tabLabels(R.valid(word("record")), "us"), ["REH-kerd", "rih-KAWRD"]);
    eq("record tabs UK", R.tabLabels(R.valid(word("record")), "uk"), ["REH-kawd", "rih-KAWD"]);
    eq("laser tabs US (other accent marked)", R.tabLabels(laser, "us"), ["LAY-zer", "LAY-suhr (UK)"]);
    eq("belay tabs UK", R.tabLabels(R.valid(word("belay")), "uk"), ["BEE-lay", "BEE-lay (US)", "bih-LAY"]);
    eq("cos tabs US (identical numbered)", R.tabLabels(R.valid(word("cos")), "us"), ["kahs", "kuhz 1", "kuhz 2"]);

    console.log("\nreadings (model + audio requests, fake fetch):");
    const calls = [];
    let respond = null;
    sandbox.crypto = require("crypto").webcrypto;
    sandbox.AbortController = AbortController;
    sandbox.setTimeout = setTimeout;
    sandbox.clearTimeout = clearTimeout;
    sandbox.fetch = async (url) => {
      calls.push(url);
      const { status, body } = respond(url);
      return { status, json: async () => body, headers: { get: () => null } };
    };
    const okBody = (data) => ({ status: 200, body: { success: true, data } });
    const pathOf = (u) => u.slice(QP.config.API_BASE.length);

    respond = (u) => okBody(fixture[decodeURIComponent(u.split("/").pop())]);
    const record = await QP.api.getDictionary("record");
    eq("record: reading ids in order", record.readings.map((r) => r.id), word("record").readings.map((r) => r.id));
    eq("record: noun reading's senses", record.readings[0].senses.map((s) => s.pos), ["Noun", "Adjective"]);
    eq("record: verb reading's senses", record.readings[1].senses.map((s) => s.pos), ["Verb"]);
    eq("record: surname goes to otherSenses", record.otherSenses.map((s) => s.pos), ["Name"]);
    ok("record: word-level fields untouched", record.ipa.us === fixture.record.phonetics.us && record.senses.length > 0 && record.partOfSpeech === "Noun");
    const apple = await QP.api.getDictionary("apple");
    ok("ordinary word: readings null, otherSenses []", apple.readings === null && apple.otherSenses.length === 0);

    respond = (u) => okBody({ reading: { id: "r-3f3a836454" }, audio: { content: "QUJD", format: "mp3" } });
    calls.length = 0;
    const clip = await QP.api.getAudio("record", "uk", "r-3f3a836454");
    eq("reading audio URL", pathOf(calls[0]), "/ext/v1/pronunciation/record?accent=uk&reading=r-3f3a836454");
    eq("reading audio returned", clip, { base64: "QUJD", format: "mp3" });
    calls.length = 0;
    await QP.api.getAudio("apple", "us");
    eq("plain audio URL unchanged", pathOf(calls[0]), "/ext/v1/pronunciation/apple?accent=us");

    const kindOf = async (fn) => {
      try {
        await fn();
        return "no error";
      } catch (e) {
        return e.kind;
      }
    };
    respond = () => okBody({ reading: { id: "r-0000000000" }, audio: { content: "QUJD" } });
    eq("clip for a different reading is refused", await kindOf(() => QP.api.getAudio("record", "us", "r-3f3a836454")), "bad_response");
    respond = () => okBody({ audio: { content: "QUJD" } });
    eq("clip naming no reading is refused", await kindOf(() => QP.api.getAudio("record", "us", "r-3f3a836454")), "bad_response");
    respond = () => ({ status: 422, body: { success: false, message: "x", code: "reading_accent_unavailable" } });
    eq("422 -> reading_unavailable", await kindOf(() => QP.api.getAudio("laser", "us", "r-a52e0d97c5")), "reading_unavailable");
    for (const code of ["invalid_reading", "not_heteronym", "unknown_reading"]) {
      respond = () => ({ status: 400, body: { success: false, message: "x", code } });
      eq("400 " + code + " -> reading_invalid", await kindOf(() => QP.api.getAudio("record", "us", "r-0000000000")), "reading_invalid");
    }
    respond = () => ({ status: 400, body: { success: false, message: "x" } });
    eq("other 400 stays unknown", await kindOf(() => QP.api.getAudio("record", "us")), "unknown");

    console.log("\nword of the day (model + request, fake fetch):");
    {
      const W = QP.wotd;
      eq("localDate pads month and day", W.localDate(new Date(2026, 0, 5, 23, 30)), "2026-01-05");
      eq("localDate uses local, not UTC, date", W.localDate(new Date(2026, 11, 1, 23, 59)), "2026-12-01");
      eq("shortDate", W.shortDate("2026-12-02"), "Dec 2");
      eq("shortDate on junk", W.shortDate("tomorrow"), "");
      const day = {
        date: "2026-12-02",
        word: "fasten",
        partOfSpeech: "verb",
        difficulty: "intermediate",
        phonetics: { us: "/ˈfæsn/", uk: "/ˈfɑːsn/" },
        definition: "To attach or connect in a secure manner.",
        example: "Fasten your seat belts before the ride starts."
      };
      eq("shape keeps the card fields", W.shape(day), {
        date: "2026-12-02",
        word: "fasten",
        partOfSpeech: "verb",
        difficulty: "intermediate",
        ipa: { us: "/ˈfæsn/", uk: "/ˈfɑːsn/" },
        syllables: { us: [], uk: [] },
        definition: "To attach or connect in a secure manner.",
        example: "Fasten your seat belts before the ride starts."
      });
      const withSyl = W.shape(Object.assign({}, day, {
        syllables: { us: [{ text: "fa", stress: 1 }, { text: "suhn", stress: 0 }], uk: [{ text: "fah", stress: 1 }, { text: "suhn", stress: 0 }] }
      }));
      eq("respelling from the day's syllables", QP.respell.toRespelling(withSyl.syllables.us), "FA·suhn");

      eq("previousDate", W.previousDate("2026-12-01"), "2026-11-30");
      eq("previousDate across a year", W.previousDate("2027-01-01"), "2026-12-31");
      eq("previousDate across Feb", W.previousDate("2028-03-01"), "2028-02-29");
      eq("streak starts at 1", W.nextStreak(null, "2026-12-01"), { last: "2026-12-01", count: 1 });
      eq("next day adds one", W.nextStreak({ last: "2026-12-01", count: 3 }, "2026-12-02"), { last: "2026-12-02", count: 4 });
      eq("same day changes nothing", W.nextStreak({ last: "2026-12-02", count: 4 }, "2026-12-02"), { last: "2026-12-02", count: 4 });
      eq("a missed day resets", W.nextStreak({ last: "2026-12-01", count: 9 }, "2026-12-03"), { last: "2026-12-03", count: 1 });
      ok("shape refuses a day without a definition", W.shape(Object.assign({}, day, { definition: "" })) === null);
      ok("shape refuses a day without IPA", W.shape(Object.assign({}, day, { phonetics: {} })) === null);
      eq("unknown difficulty dropped", W.shape(Object.assign({}, day, { difficulty: "expert" })).difficulty, null);

      calls.length = 0;
      respond = () => okBody(day);
      const got = await QP.api.getWordOfTheDay("2026-12-02");
      eq("wotd URL (public /v1, local date)", pathOf(calls[0]), "/v1/word-of-the-day?date=2026-12-02");
      eq("wotd model word", got.word, "fasten");
      respond = () => ({ status: 404, body: { success: false, message: "x", code: "before_schedule" } });
      eq("before the schedule -> not_found", await kindOf(() => QP.api.getWordOfTheDay("2026-11-28")), "not_found");
      respond = () => okBody({ word: "fasten" });
      eq("incomplete day -> bad_response", await kindOf(() => QP.api.getWordOfTheDay("2026-12-02")), "bad_response");

      console.log("\nnot in dictionary (similar words):");
      const missWith = async (body) => {
        respond = () => ({ status: 404, body: body });
        try {
          await QP.api.getDictionary("suplier");
        } catch (e) {
          return e;
        }
        return null;
      };
      let miss = await missWith({ success: false, message: "x", suggestions: ["supplier"] });
      eq("miss is not_found", miss && miss.kind, "not_found");
      eq("miss carries suggestions", miss.suggestions, ["supplier"]);
      miss = await missWith({ success: false, message: "x" });
      eq("older API (no field) -> []", miss.suggestions, []);
      miss = await missWith({ success: false, suggestions: ["Receive", "receive", "a b", "<x>", 7, "relieve", "deceive", "fourth"] });
      eq("cleaned: lowercase, deduped, plain words, max 3", miss.suggestions, ["receive", "relieve", "deceive"]);
    }

    console.log("\nreadings (audio cache):");
    const AC = QP.audioCache;
    AC.put("record", "us", "PLAIN", "mp3");
    AC.put("record", "us", "VERB", "mp3", "r-3f3a836454");
    eq("plain clip keeps its key", AC.get("record", "us").base64, "PLAIN");
    eq("reading clip separate", AC.get("record", "us", "r-3f3a836454").base64, "VERB");
    ok("other reading not found", AC.get("record", "us", "r-c353b877a8") === null && !AC.has("record", "uk", "r-3f3a836454"));
    AC.clear();
  }

  console.log("install id:");
  {
    const STORE = sandbox.QP.store;
    const fresh = async () => {
      const o = {};
      o[STORE.KEYS.INSTALL_ID] = "";
      await new Promise((res) => chromeStub.storage.local.set(o, res));
      return STORE.getInstallId();
    };
    sandboxManifest = {};
    ok("an unpacked copy gets a test- id", /^test-[0-9a-f-]{36}$/i.test(await fresh()));
    const kept = await STORE.getInstallId();
    sandboxManifest = { update_url: "https://clients2.google.com/service/update2/crx" };
    eq("an existing id is never changed", await STORE.getInstallId(), kept);
    ok("a store install gets a plain id", /^[0-9a-f-]{36}$/i.test(await fresh()));
    ok("the API accepts both shapes", /^[a-z0-9-]{20,64}$/i.test("test-" + kept.replace(/^test-/, "")) );
  }

  console.log("\n" + (failed ? failed + " FAILED, " : "") + passed + " passed");
  process.exit(failed ? 1 : 0);
})();
