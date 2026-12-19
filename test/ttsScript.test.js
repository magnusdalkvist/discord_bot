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

test("limits are enforced", () => {
  assert.match(parse("a [1s] b [1s] c [1s] d [1s] e [1s] f [1s] g").error, /Too many pauses/);
  assert.match(parse("[repeat 99] a [/repeat]").error, /1 to 20/);
  assert.match(parse("a [11s] b").error, /at most 10 seconds/);
  assert.match(parse("[2s]").error, /nothing to say/);
});
