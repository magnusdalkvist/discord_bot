const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { fishApiKey, fishModel, fishVoiceId, ttsBoostDb, dataDir } = require("../config");
const { runFfmpeg, audioSeconds, OPUS_OUTPUT, SAMPLE_RATE } = require("./audio");
const freesound = require("./freesound");

const CACHE_DIR = path.join(dataDir, "tts-cache");
// Room for previews from the website without pushing out entrance/leave clips
const MAX_CACHE_FILES = 2000;
const MAX_CACHE_BYTES = 1024 ** 3;
const PRUNE_DELAY_MS = 60_000;
const MAX_TEXT_LENGTH = 200;
const COOLDOWN_MS = 10_000;
const REQUEST_TIMEOUT_MS = 90_000;
// Longest sequence (repeated songs add up fast); the rest is cut off
const MAX_SEQUENCE_SECONDS = 600;
// Fade at a [stop] cut, so a sound cut mid-wave doesn't click
const STOP_FADE_SECONDS = 0.05;
// Bump when the audio format or processing changes, so old clips aren't reused
const CACHE_VERSION = "opus1";

fs.mkdirSync(CACHE_DIR, { recursive: true });

// Same text being generated twice at once (e.g. two joins) shares one request
const inFlight = new Map();
// userId -> timestamp of last /tts say
const lastUse = new Map();

const hash = (value) => crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
const cachePath = (key, ext = "ogg") => path.join(CACHE_DIR, `${key}.${ext}`);

// Drop the least recently used clips once the cache is over its limits. Runs in
// the background at most once a minute instead of after every clip.
let pruneTimer = null;
function schedulePrune() {
  if (pruneTimer) return;
  pruneTimer = setTimeout(() => {
    pruneCache()
      .catch((error) => console.error("Error pruning TTS cache:", error))
      .finally(() => (pruneTimer = null));
  }, PRUNE_DELAY_MS);
  pruneTimer.unref();
}

async function pruneCache() {
  const names = await fs.promises.readdir(CACHE_DIR);
  const files = [];
  for (const name of names) {
    const full = path.join(CACHE_DIR, name);
    const stat = await fs.promises.stat(full).catch(() => null);
    if (stat?.isFile()) files.push({ full, mtimeMs: stat.mtimeMs, size: stat.size });
  }
  files.sort((a, b) => a.mtimeMs - b.mtimeMs);
  let count = files.length;
  let bytes = files.reduce((sum, f) => sum + f.size, 0);
  for (const f of files) {
    if (count <= MAX_CACHE_FILES && bytes <= MAX_CACHE_BYTES) break;
    await fs.promises.rm(f.full, { force: true });
    count--;
    bytes -= f.size;
  }
}

// A cached file is touched when used, so pruning keeps recently used clips
function useCached(filePath) {
  if (!fs.existsSync(filePath)) return false;
  const now = new Date();
  fs.promises.utimes(filePath, now, now).catch(() => {});
  return true;
}

// Build outPath unless it's cached. The same file asked for twice at once (two
// joins, repeats, equal layer tracks) shares one build.
function buildCached(outPath, build) {
  if (useCached(outPath)) return outPath;
  if (inFlight.has(outPath)) return inFlight.get(outPath);
  const promise = (async () => {
    const tmp = `${outPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
    try {
      await build(tmp);
      await fs.promises.rename(tmp, outPath);
    } finally {
      fs.rmSync(tmp, { force: true });
    }
    schedulePrune();
    return outPath;
  })().finally(() => inFlight.delete(outPath));
  inFlight.set(outPath, promise);
  return promise;
}

async function requestTts(text, voiceId) {
  const body = { text, format: "mp3" };
  if (voiceId) body.reference_id = voiceId;

  const res = await fetch("https://api.fish.audio/v1/tts", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${fishApiKey}`,
      "Content-Type": "application/json",
      model: fishModel,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  if (!res.ok) {
    const detail = (await res.text().catch(() => "")).slice(0, 300);
    throw new Error(`Fish Audio TTS failed (${res.status}): ${detail}`);
  }
  return Buffer.from(await res.arrayBuffer());
}

// Make Fish output (around -23 LUFS) about as loud as the soundboard (-10 LUFS at
// the default boost): normalize, compress so quiet syllables come up, add gain,
// and limit peaks so it doesn't clip
const LOUDNESS_CHAIN = [
  "loudnorm=I=-16:TP=-1.5:LRA=11",
  "acompressor=threshold=0.1:ratio=4:attack=5:release=80",
  `volume=${ttsBoostDb}dB`,
  "alimiter=limit=0.89:attack=1:release=50:level=false",
].join(",");

/**
 * Generate TTS audio (or reuse a cached file) and return the Ogg/Opus path.
 * @param {string} text - Text to speak (already cleaned)
 * @param {string|string[]} [voiceId] - Fish Audio reference_id, or an array of ids for a
 *   multi-speaker request using <|speaker:N|> tags; defaults to FISH_VOICE_ID
 * @returns {Promise<string>}
 */
async function generateTts(text, voiceId = fishVoiceId, { maxLength = MAX_TEXT_LENGTH } = {}) {
  if (!fishApiKey) throw new Error("FISH_API_KEY is not set");
  if (!text) throw new Error("Nothing to say");
  if (text.length > maxLength) {
    throw new Error(`Text is too long (max ${maxLength} characters)`);
  }

  const outPath = cachePath(hash([CACHE_VERSION, fishModel, voiceId || "", text, "boost", ttsBoostDb]));
  return buildCached(outPath, async (tmp) => {
    const raw = `${tmp}.mp3`;
    await fs.promises.writeFile(raw, await requestTts(text, voiceId));
    try {
      await runFfmpeg(["-loglevel", "error", "-i", raw, "-af", LOUDNESS_CHAIN, ...OPUS_OUTPUT, "-y", tmp]);
    } catch (error) {
      // Better to play it quiet than not at all
      console.error("TTS loudness normalization failed, using raw audio:", error);
      await runFfmpeg(["-loglevel", "error", "-i", raw, ...OPUS_OUTPUT, "-y", tmp]);
    } finally {
      fs.rmSync(raw, { force: true });
    }
  });
}

// Like Promise.all(items.map(fn)) but at most `limit` running at once
async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

// Input idx as [a<idx>], at `volume` (0-1) if given
const resampleFilter = (idx, volume) =>
  `[${idx}:a]aresample=${SAMPLE_RATE},aformat=sample_fmts=fltp:channel_layouts=stereo` +
  `${volume === undefined ? "" : `,volume=${volume}`}[a${idx}]`;

/**
 * Generate a sequence of speech, exact-length silences and sound files as one file.
 * @param {Array<{text: string, voiceArg: string|string[]} | {pause: number} | {sound: string} | {sfx: string} | {layer: Array}>} parts
 *   `sound` is a path to an existing audio file (e.g. a soundboard sound), `sfx` a Freesound search or id
 * @param {Object} [opts] - passed to generateTts (e.g. maxLength)
 * @returns {Promise<string>} Path to the Ogg/Opus file
 */
async function generateSequence(parts, opts) {
  // [sfx ...] sounds are looked up and downloaded now (throws freesound.SfxError)
  if (parts.some((p) => p.sfx)) {
    parts = await Promise.all(
      parts.map(async (p) => (p.sfx ? { sound: (await freesound.resolve(p.sfx)).file, volume: p.volume } : p)),
    );
  }
  // [layer] tracks become one mixed file first, then sit in the sequence like a sound
  if (parts.some((p) => p.layer)) {
    parts = await Promise.all(
      parts.map(async (p) => (p.layer ? { sound: await mixLayer(p, opts) } : p)),
    );
  }
  const speech = parts.filter((p) => p.text !== undefined);
  if (parts.length === 1 && speech.length === 1 && speech[0].volume === undefined) {
    return generateTts(speech[0].text, speech[0].voiceArg, opts);
  }

  // Each speech piece is generated (and cached) on its own, a few at a time
  const files = await mapLimit(speech, 4, (p) => generateTts(p.text, p.voiceArg, opts));

  // Interleave generated files, pauses and sounds in the original order
  const order = [];
  let i = 0;
  for (const p of parts) {
    if (p.pause) order.push({ pause: p.pause });
    // Sound files never change (a new upload gets a new id), so the path is enough
    else if (p.sound) order.push(p.volume === undefined ? { file: p.sound } : { file: p.sound, volume: p.volume });
    else order.push(p.volume === undefined ? { file: files[i++] } : { file: files[i++], volume: p.volume });
  }
  if (order.length === 1 && order[0].file && order[0].volume === undefined) return order[0].file;

  const args = ["-loglevel", "error"];
  const filters = [];
  order.forEach((item, idx) => {
    if (item.pause) {
      args.push("-f", "lavfi", "-t", String(item.pause), "-i", `anullsrc=r=${SAMPLE_RATE}:cl=stereo`);
    } else {
      args.push("-i", item.file);
    }
    filters.push(resampleFilter(idx, item.volume));
  });
  const inputs = order.map((_, idx) => `[a${idx}]`).join("");
  filters.push(`${inputs}concat=n=${order.length}:v=0:a=1[out]`);
  args.push("-filter_complex", filters.join(";"), "-map", "[out]", "-t", String(MAX_SEQUENCE_SECONDS), ...OPUS_OUTPUT, "-y");

  // Clip files are content-addressed, so this key changes whenever any piece does
  return buildCached(cachePath(hash([CACHE_VERSION, "seq", order])), (tmp) => runFfmpeg([...args, tmp]));
}

/**
 * Mix the tracks of a [layer]. A track ending in [stop] cuts all of them when it
 * gets there, and `stopAt` ([stop 20s]) cuts them that many seconds in; the
 * earliest cut wins.
 * @param {{layer: Array<Array>, stopAt?: number}} part
 */
async function mixLayer({ layer, stopAt }, opts) {
  const tracks = await Promise.all(
    layer.map(async (track) => {
      const file = await generateSequence(
        track.filter((p) => !p.stop),
        opts,
      );
      return { file, stopsAt: track.some((p) => p.stop) ? await audioSeconds(file) : undefined };
    }),
  );
  const cuts = [stopAt, ...tracks.map((t) => t.stopsAt)].filter((s) => s !== undefined);
  return mixFiles(
    tracks.map((t) => t.file),
    cuts.length ? Math.min(...cuts) : undefined,
  );
}

/**
 * A copy of an audio file at a volume from 0 to 1 (cached); the file itself at 1.
 * @returns {Promise<string>}
 */
function atVolume(file, volume) {
  if (volume === undefined || volume === null || volume === 1) return Promise.resolve(file);
  const args = ["-loglevel", "error", "-i", file, "-filter_complex", `${resampleFilter(0, volume)}`, "-map", "[a0]"];
  args.push(...OPUS_OUTPUT, "-y");
  return buildCached(cachePath(hash([CACHE_VERSION, "volume", file, volume])), (tmp) => runFfmpeg([...args, tmp]));
}

/**
 * Play audio files on top of each other (as long as the longest one) as one file.
 * @param {string[]} files
 * @param {number} [cut] - seconds after which everything stops (with a short fade)
 * @returns {Promise<string>} Path to the mixed Ogg/Opus file (cached)
 */
async function mixFiles(files, cut) {
  const args = ["-loglevel", "error"];
  const filters = files.map((f, idx) => {
    args.push("-i", f);
    return resampleFilter(idx);
  });
  // No volume drop per track (normalize=0); the limiter keeps the sum from clipping
  const stop =
    cut === undefined
      ? ""
      : `atrim=end=${cut},afade=t=out:st=${Math.max(0, cut - STOP_FADE_SECONDS)}:d=${STOP_FADE_SECONDS},`;
  filters.push(
    `${files.map((_, idx) => `[a${idx}]`).join("")}amix=inputs=${files.length}:duration=longest:normalize=0,` +
      `${stop}alimiter=limit=0.89:attack=1:release=50:level=false[out]`,
  );
  args.push("-filter_complex", filters.join(";"), "-map", "[out]", ...OPUS_OUTPUT, "-y");
  const key = cut === undefined ? [CACHE_VERSION, "mix", files] : [CACHE_VERSION, "mix", files, cut];
  return buildCached(cachePath(hash(key)), (tmp) => runFfmpeg([...args, tmp]));
}

/**
 * Turn Discord markup into speakable text: mentions -> names, custom emoji -> names.
 * @param {string} text
 * @param {Object} [guild]
 */
function cleanText(text, guild) {
  return text
    // Invisible characters (zero-width spaces etc.) would break tag matching
    .replace(/[\u200B-\u200D\u2060\uFEFF\u00AD]/g, "")
    .replace(/<@!?(\d+)>/g, (_, id) => guild?.members.cache.get(id)?.displayName ?? "someone")
    .replace(/<@&(\d+)>/g, (_, id) => guild?.roles.cache.get(id)?.name ?? "a role")
    .replace(/<#(\d+)>/g, (_, id) => guild?.channels.cache.get(id)?.name ?? "a channel")
    .replace(/<a?:(\w+):\d+>/g, "$1")
    // Speaker tags are added by the parser; typed ones would mix up the voices
    .replace(/<\|\s*speaker\s*:\s*\d+\s*\|>/gi, " ")
    // Markdown links: keep the text, or [text] would be taken as a tag
    .replace(/\[([^\[\]]*)\]\(\s*(?:https?:\/\/|www\.|mailto:)[^)\s]*\s*\)/gi, "$1")
    .replace(/https?:\/\/\S+/g, "link")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Fill a greeting template. Supports {name}. Brackets are stripped from the name
 * so a display name can't inject voice/sound/pause tags.
 */
function renderTemplate(template, member) {
  const name = member.displayName.replace(/[\[\]<>]/g, "").trim() || "someone";
  return template.replace(/\{name\}/gi, () => name);
}

/**
 * Returns remaining cooldown in seconds (0 if the user may speak) and records the use.
 */
function checkCooldown(userId) {
  const now = Date.now();
  const last = lastUse.get(userId) || 0;
  const remaining = COOLDOWN_MS - (now - last);
  if (remaining > 0) return Math.ceil(remaining / 1000);
  // Website visitors count too, so old entries are dropped now and then
  if (lastUse.size > 1000) {
    for (const [id, used] of lastUse) if (now - used > COOLDOWN_MS) lastUse.delete(id);
  }
  lastUse.set(userId, now);
  return 0;
}

module.exports = {
  generateTts,
  generateSequence,
  atVolume,
  cleanText,
  renderTemplate,
  checkCooldown,
  schedulePrune,
  CACHE_DIR,
  MAX_TEXT_LENGTH,
};
