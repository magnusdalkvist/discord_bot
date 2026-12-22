const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "bot-test-"));
process.env.DB_PATH = ":memory:";
process.env.SOUND_LIMIT_PER_GUILD = "1";

const sounds = require("../utils/sounds");
const { runFfmpeg, OPUS_OUTPUT } = require("../utils/audio");

test("saved TTS clips get their own board, but share names", async () => {
  const clip = path.join(process.env.DATA_DIR, "clip.ogg");
  await runFfmpeg(["-loglevel", "error", "-f", "lavfi", "-i", "sine=d=1.5", ...OPUS_OUTPUT, "-y", clip]);

  const normal = await sounds.addSoundFromOpus("g1", "Fart", clip);
  const saved = await sounds.addSoundFromOpus("g1", "Hello there", clip, { board: "tts" });

  assert.deepEqual(sounds.listSounds("g1").map((s) => s.name), ["Fart"]);
  assert.deepEqual(sounds.listSounds("g1", "tts").map((s) => s.name), ["Hello there"]);
  assert.deepEqual(sounds.suggestSounds("g1", "", undefined, "tts").map((c) => c.name), ["Hello there"]);
  assert.equal(Math.round(saved.duration), 2);

  // Buttons, stats and [name] tags find either board
  assert.equal(sounds.getSound("g1", saved.id).board, "tts");
  assert.equal(sounds.findSoundByName("g1", "hello there").id, saved.id);
  assert.match(sounds.validateSoundName("g1", "fart"), /already/);

  // Each board has its own limit (1 here)
  assert.match(sounds.checkLimit("g1"), /limit/);
  assert.match(sounds.checkLimit("g1", "tts"), /TTS soundboard is full/);
  assert.equal(sounds.checkLimit("g2", "tts"), null);
  assert.ok(sounds.deleteSound("g1", normal.id));
});
