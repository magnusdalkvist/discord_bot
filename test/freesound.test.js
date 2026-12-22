const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "bot-test-"));
process.env.DB_PATH = ":memory:";
process.env.FREESOUND_API_KEY = "test-key";
process.env.FISH_VOICE_ID = "";

const { runFfmpeg } = require("../utils/audio");
const freesound = require("../utils/freesound");
const { parseVoiceTags, sfxCredits } = require("../utils/ttsScript");

// A fake Freesound: answers searches and sound lookups, and serves one mp3
const calls = [];
let mp3;
const result = (id, name) => ({
  id,
  name,
  username: "someone",
  license: "http://creativecommons.org/licenses/by/4.0/",
  duration: 1,
  url: `https://freesound.org/s/${id}/`,
  previews: { "preview-hq-mp3": `https://cdn.freesound.org/previews/${id}.mp3` },
});
global.fetch = async (url, opts = {}) => {
  url = String(url);
  calls.push(url);
  const json = (body) => new Response(JSON.stringify(body), { status: 200 });
  if (url.startsWith("https://freesound.org/apiv2/")) {
    assert.equal(opts.headers.Authorization, "Token test-key");
    if (url.includes("/search/")) {
      const q = new URL(url).searchParams.get("query");
      // Like Freesound: every word has to match; "night" and "nothing" never do
      const none = q.split(" ").some((w) => ["nothing", "night", "at"].includes(w));
      return json({ count: 2, results: none ? [] : [result(11, `${q} 1`), result(12, `${q} 2`)] });
    }
    const id = Number(url.match(/sounds\/(\d+)/)[1]);
    return id === 404 ? new Response("{}", { status: 404 }) : json(result(id, `sound ${id}`));
  }
  if (url.startsWith("https://cdn.freesound.org/")) return new Response(fs.readFileSync(mp3));
  throw new Error(`unexpected fetch ${url}`);
};

test.before(async () => {
  mp3 = path.join(process.env.DATA_DIR, "tone.mp3");
  await runFfmpeg(["-loglevel", "error", "-f", "lavfi", "-i", "sine=d=1", "-y", mp3]);
});

const apiCalls = () => calls.filter((u) => u.includes("/apiv2/")).length;

test("[sfx] tags parse to Freesound parts and count as sounds", () => {
  const { parts, transcript } = parseVoiceTags("hi [sfx: Dog  Bark] [sfx 123]", undefined, { guildId: "g1" });
  assert.deepEqual(parts.slice(1), [{ sfx: "dog bark" }, { sfx: "123" }]);
  assert.match(transcript, /dog bark\* \(Freesound\)/);
  assert.deepEqual(parseVoiceTags("[volume 0.3] [sfx Dog Bark]", undefined, { guildId: "g1" }).parts, [
    { sfx: "dog bark", volume: 0.3 },
  ]);
  const many = "[sfx a] [sfx b] [sfx c] [sfx d] [sfx e] [sfx f]";
  assert.match(parseVoiceTags(many, undefined, { guildId: "g1" }).error, /Too many sounds/);
});

test("a search is fetched once, then remembered", async () => {
  const sound = await freesound.resolve("dog bark");
  assert.equal(sound.id, 11);
  assert.ok(fs.existsSync(sound.file));
  // Search only: the result already had the preview link
  assert.equal(apiCalls(), 1);

  calls.length = 0;
  assert.equal((await freesound.resolve("Dog   BARK")).id, 11);
  assert.equal((await freesound.resolve("11")).id, 11);
  assert.equal(calls.length, 0, "no requests for a sound that's already here");

  // Picking another search result needs no second lookup either
  await freesound.search("cat");
  calls.length = 0;
  await freesound.fetchSound(12);
  assert.equal(apiCalls(), 0);
});

test("filler words are left out, and a failed search tries fewer words", async () => {
  calls.length = 0;
  const sound = await freesound.resolve("crackling campfire at night");
  const queries = calls.filter((u) => u.includes("/search/")).map((u) => new URL(u).searchParams.get("query"));
  assert.deepEqual(queries, ["crackling campfire night", "crackling campfire"]);
  // Remembered under the words as typed
  calls.length = 0;
  assert.equal((await freesound.resolve("crackling campfire at night")).id, sound.id);
  assert.equal(calls.length, 0);
});

test("credits name the creator and licence", () => {
  const { parts } = parseVoiceTags("[sfx dog bark]", undefined, { guildId: "g1" });
  assert.match(sfxCredits(parts), /\[dog bark 1\]\(<https:\/\/freesound.org\/s\/11\/>\) by someone \(CC BY\)/);
  assert.equal(sfxCredits(parseVoiceTags("hi", undefined, { guildId: "g1" }).parts), "");
});

test("licences get short names, as names or URLs", () => {
  assert.equal(freesound.shortLicense("https://creativecommons.org/licenses/by-nc/4.0/"), "CC BY-NC");
  assert.equal(freesound.shortLicense("Attribution NonCommercial"), "CC BY-NC");
  assert.equal(freesound.shortLicense("http://creativecommons.org/publicdomain/zero/1.0/"), "CC0");
  assert.equal(freesound.shortLicense("Attribution"), "CC BY");
});

test("problems come back as SfxError with a message for people", async () => {
  await assert.rejects(freesound.resolve("nothing"), (e) => e instanceof freesound.SfxError && /nothing for/.test(e.message));
  await assert.rejects(freesound.resolve("404"), (e) => e instanceof freesound.SfxError && /no sound #404/.test(e.message));
});

test("autocomplete stops before the budget, playing keeps going", async () => {
  const before = freesound.usage().lastMinute;
  let i = 0;
  for (; i < 60; i++) {
    try {
      await freesound.search(`budget ${i}`, { use: "autocomplete" });
    } catch (e) {
      assert.ok(e instanceof freesound.SfxError);
      break;
    }
  }
  assert.equal(before + i, 35);
  await freesound.search("still works");
});
