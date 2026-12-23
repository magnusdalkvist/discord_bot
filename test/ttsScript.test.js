const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "bot-test-"));
process.env.DB_PATH = ":memory:";
process.env.FISH_VOICE_ID = "";

const db = require("../utils/db");
const { addVoice } = require("../utils/ttsVoices");
const { parseVoiceTags } = require("../utils/ttsScript");

const CARTMAN = "a".repeat(32);
const KYLE = "b".repeat(32);
addVoice("g1", "Cartman", CARTMAN);
addVoice("g1", "Kyle Broflovski", KYLE);
db.prepare("INSERT INTO sounds (guild_id, name, file, created_at) VALUES ('g1', 'Fart', 'g1/1.ogg', 0)").run();

const parse = (text, guildId = "g1") => parseVoiceTags(text, undefined, { guildId });

test("switches voices by name and short name", () => {
  const { parts, transcript } = parse("[cartman] hey [kyle] oh my god");
  assert.deepEqual(
    parts.map((p) => [p.voiceArg, p.text]),
    [
      [CARTMAN, "hey"],
      [KYLE, "oh my god"],
    ],
  );
  assert.match(transcript, /Cartman/);
  assert.match(transcript, /Kyle Broflovski/);
});

test("voices and sounds belong to their server", () => {
  const { parts } = parse("[cartman] hey [fart]", "g2");
  assert.equal(parts.length, 1);
  assert.equal(parts[0].voiceArg, undefined);
  // Unknown names stay in the text as Fish cues
  assert.equal(parts[0].text, "[cartman] hey [fart]");
});

test("plays soundboard sounds by name", () => {
  const { parts, transcript } = parse("hi [FART]");
  assert.equal(parts[1].sound, path.join(process.env.DATA_DIR, "sounds", "g1", "1.ogg"));
  assert.match(transcript, /🔊 \*Fart\*/);
});

test("exact pauses split requests", () => {
  const { parts } = parse("a [2s] b [1,5 sek] c");
  assert.deepEqual(
    parts.map((p) => p.pause ?? p.text),
    ["a", 2, "b", 1.5, "c"],
  );
});

test("repeats are written out, trailing pause dropped", () => {
  const { parts } = parse("[repeat 3] [fart] [0.5s] [/repeat]");
  assert.deepEqual(
    parts.map((p) => (p.sound ? "sound" : p.pause)),
    ["sound", 0.5, "sound", 0.5, "sound"],
  );
});

test("layers become parallel tracks", () => {
  const { parts } = parse("[layer] [cartman] a [+] [kyle] b [/layer]");
  assert.equal(parts.length, 1);
  assert.equal(parts[0].layer.length, 2);
  assert.equal(parts[0].layer[1][0].voiceArg, KYLE);
});

test("[stop] ends a layer track", () => {
  const { parts, transcript } = parse("[layer] [fart] [+] [kyle] enough [1s] [stop] [/layer] after");
  assert.deepEqual(
    parts[0].layer[1].map((p) => p.stop ?? p.pause ?? p.text),
    ["enough", 1, true],
  );
  assert.equal(parts[0].stopAt, undefined);
  assert.equal(parts[1].text, "after");
  assert.match(transcript, /stop everything/);
  // A pause alone is a timer, and closing cues may follow
  assert.equal(parse("[layer] [fart] [+] [5s] [stop] [/layer]").parts[0].layer[1][0].pause, 5);
  assert.ok(!parse("[layer] [fart] [+] [singing] la [stop] [/singing] [/layer]").error);
});

test("[stop 20s] cuts a layer at a time, even with one track", () => {
  const { parts, transcript } = parse("[layer] [fart] [stop 2,5s] [/layer]");
  assert.equal(parts[0].stopAt, 2.5);
  assert.equal(parts[0].layer.length, 1);
  assert.match(transcript, /cut off at 2.5s/);
  assert.equal(parse("[layer] [stop at 30] [fart] [+] hi [stop 20 sec] [/layer]").parts[0].stopAt, 20);
});

test("[stop] mistakes are explained", () => {
  assert.match(parse("hi [stop]").error, /inside a \[layer\]/);
  assert.match(parse("hi [stop 5s]").error, /inside a \[layer\]/);
  assert.match(parse("[layer] [fart] [+] a [stop] b [/layer]").error, /last thing/);
  assert.match(parse("[layer] [fart] [+] [stop] [/layer]").error, /before \[stop\]/);
  assert.match(parse("[layer] [fart] [+] [repeat 2] a [stop] [/repeat] [/layer]").error, /repeat/);
  assert.match(parse("[layer] [fart] [stop 0s] [/layer]").error, /time from/);
  // Words that only start with "stop" are still Fish cues
  assert.equal(parse("[stopping] hi").parts[0].text, "[stopping] hi");
});

test("[volume] changes everything after it, per layer track", () => {
  const { parts, transcript } = parse(
    "a [volume 0.5] b [fart] [volume 0.25] [fart] [/volume] c " +
      "[vol 50%] [layer] [volume 0.2] [fart] [+] [kyle] d [/layer] e",
  );
  const vol = (p) => p.volume ?? 1;
  assert.deepEqual(
    parts.map((p) => (p.layer ? p.layer.map((t) => t.map(vol)) : vol(p))),
    [1, 0.5, 0.5, 0.25, 1, [[0.2], [0.5]], 0.5],
  );
  assert.equal(parts[1].text, "b");
  assert.match(transcript, /Kyle Broflovski \(50%\):\*\* d/);
  assert.match(parse("[volume 2] a").error, /0 to 1/);
});

test("[fart 0.5] isn't a volume", () => {
  assert.equal(parse("[fart 0.5]").parts[0].text, "[fart 0.5]");
});

test("only spoken words count towards the text limit", () => {
  const words = "a".repeat(1995);
  // Voices, cues left for Fish, pauses and sounds
  const tags = "[cartman] [laughing] [fart] [kyle] [1s] ".repeat(40);
  assert.ok(!parse(`${tags} ${words}`).error);
  assert.ok(!parse(`[singing] <whisper>${words}</whisper> [/singing]`).error);
  assert.match(parse(`${tags} ${words} [kyle] and more`).error, /2004 characters are spoken/);
  // Text inside a repeat is made once, so it counts once
  assert.ok(!parse(`[repeat 20] ${words} [/repeat]`).error);
});

test("no limit on sounds and pauses", () => {
  assert.ok(!parse("a [1s] b [1s] c [1s] d [1s] e [1s] f [1s] g").error);
  assert.ok(!parse("[fart] [1s] ".repeat(30)).error);
});

test("limits are enforced", () => {
  assert.match(parse("[repeat 99] a [/repeat]").error, /1 to 20/);
  assert.match(parse("a [11s] b").error, /at most 10 seconds/);
  assert.match(parse("[2s]").error, /nothing to say/);
});
