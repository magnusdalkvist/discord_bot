const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { Readable } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const db = require("./db");
const { dataDir, freesoundApiKey, freesoundMaxSeconds } = require("../config");
const { toOpus } = require("./audio");

// Sound effects straight from freesound.org, without adding them to the
// soundboard: [sfx dog bark] in a TTS message, or /sfx. A search is remembered
// (so the same words keep giving the same sound) and each sound is downloaded
// once, as its MP3 preview (originals need OAuth), into data/freesound/<id>.ogg.
// API terms: non-commercial use, 60 requests a minute, 2000 a day, and credit
// the creators as their licence asks: every place that plays one shows its credit.

const API = "https://freesound.org/apiv2";
const FILES_DIR = path.join(dataDir, "freesound");
const TMP_DIR = path.join(dataDir, "tmp");
const FIELDS = "id,name,username,license,duration,url,previews";
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_PREVIEW_BYTES = 20 * 1024 * 1024;
// Autocomplete fires on every key press, so its searches are kept a while
const SEARCH_CACHE_MS = 6 * 60 * 60 * 1000;
const SEARCH_CACHE_SIZE = 1000;
// Our own count of API requests, kept under Freesound's limits (60 a minute,
// 2000 a day). Autocomplete is only a nicety, so it stops well before playing does.
// Preview files come from Freesound's CDN and aren't API requests.
const BUDGET = {
  play: { minute: 55, day: 1900 },
  autocomplete: { minute: 35, day: 1500 },
};
const BUDGET_KEY = "freesound_requests";
// Freesound sounds are all over the place in loudness; bring them to about the
// soundboard's level (uploads are around -10 to -14 LUFS)
const LOUDNESS = "loudnorm=I=-14:TP=-1.5:LRA=11";

/** A problem the person can fix or should know about; the message is for them. */
class SfxError extends Error {}

const enabled = () => Boolean(freesoundApiKey);

const stmts = {
  getSound: db.prepare("SELECT * FROM freesound_sounds WHERE id = ?"),
  putSound: db.prepare(
    "INSERT INTO freesound_sounds (id, name, username, license, url, duration, created_at) " +
      "VALUES (@id, @name, @username, @license, @url, @duration, @createdAt) " +
      "ON CONFLICT(id) DO UPDATE SET name = excluded.name, username = excluded.username, " +
      "license = excluded.license, url = excluded.url, duration = excluded.duration",
  ),
  getQuery: db.prepare("SELECT sound_id FROM freesound_queries WHERE query = ?"),
  putQuery: db.prepare(
    "INSERT INTO freesound_queries (query, sound_id, created_at) VALUES (?, ?, ?) " +
      "ON CONFLICT(query) DO UPDATE SET sound_id = excluded.sound_id, created_at = excluded.created_at",
  ),
};

// Requests in the last minute (timestamps) and today (UTC, kept over restarts)
let lastMinute = [];
let today = (() => {
  try {
    return JSON.parse(db.getKv(BUDGET_KEY)) ?? { day: "", n: 0 };
  } catch {
    return { day: "", n: 0 };
  }
})();

/** Count a request, or throw if it would go over the budget for `use`. */
function spend(use) {
  const now = Date.now();
  const day = new Date(now).toISOString().slice(0, 10);
  if (today.day !== day) today = { day, n: 0 };
  lastMinute = lastMinute.filter((t) => now - t < 60_000);
  const limit = BUDGET[use] ?? BUDGET.play;
  if (lastMinute.length >= limit.minute || today.n >= limit.day) {
    throw new SfxError(
      today.n >= limit.day
        ? "The bot has used its Freesound requests for today. Sounds it has used before still work."
        : "Freesound is busy for the bot right now. Try again in a minute.",
    );
  }
  lastMinute.push(now);
  today.n++;
  db.setKv(BUDGET_KEY, JSON.stringify(today));
}

/** How many requests have been used, for the logs / curious admins */
const usage = () => ({ lastMinute: lastMinute.filter((t) => Date.now() - t < 60_000).length, today: today.n });

const normQuery = (q) => String(q).toLowerCase().replace(/\s+/g, " ").trim();
// Freesound only finds sounds that match every word, and small words like "at"
// are rarely in names or tags: "crackling campfire at night" finds nothing,
// "crackling campfire night" does. They're left out of the search.
const FILLER = new Set(
  "a an the at in on of to for with and or by from into onto over under some sound sounds effect effects sfx".split(" "),
);
const searchWords = (q) => {
  const words = normQuery(q).split(" ");
  const kept = words.filter((w) => !FILLER.has(w));
  return (kept.length ? kept : words).join(" ");
};
// If a search finds nothing, at most this many shorter ones are tried
const MAX_RETRIES = 2;
const filePath = (id) => path.join(FILES_DIR, `${Number(id)}.ogg`);
// [sfx 12345] / [sfx #12345] is a Freesound id, anything else is a search
const asId = (key) => {
  const m = String(key).trim().match(/^#?(\d{1,10})$/);
  return m ? Number(m[1]) : null;
};

// Freesound gives a name ("Attribution NonCommercial") or a licence URL
const LICENSES = [
  [/zero|cc0/i, "CC0"],
  [/non\s*commercial|\/by-nc[/-]/i, "CC BY-NC"],
  [/sampling/i, "Sampling+"],
  [/attribution|\/by\//i, "CC BY"],
];
const shortLicense = (license) => LICENSES.find(([re]) => re.test(license || ""))?.[1] ?? (license || "");

/**
 * @typedef {{id: number, name: string, username: string, license: string, url: string,
 *   duration: number|null, file?: string}} Sfx
 */

/** "Dog bark by someone (CC BY)" */
const credit = (s) => `${s.name} by ${s.username} (${shortLicense(s.license)})`;
/** Markdown with a link to the sound's page, for Discord */
const creditLink = (s) => `[${s.name.replace(/[[\]]/g, "")}](<${s.url}>) by ${s.username} (${shortLicense(s.license)})`;

async function request(pathAndQuery, { timeout = REQUEST_TIMEOUT_MS, use = "play" } = {}) {
  if (!enabled()) throw new SfxError("Sound effects from Freesound aren't set up on this bot.");
  spend(use);
  let res;
  try {
    res = await fetch(`${API}${pathAndQuery}`, {
      // The header keeps the key out of URLs (and so out of logs)
      headers: { Authorization: `Token ${freesoundApiKey}` },
      signal: AbortSignal.timeout(timeout),
    });
  } catch (error) {
    throw new SfxError(error.name === "TimeoutError" ? "Freesound took too long to answer." : "Couldn't reach Freesound.");
  }
  if (res.status === 404) return null;
  if (res.status === 429) throw new SfxError("Freesound's limit for this bot is used up for now. Try again later.");
  if (!res.ok) {
    const detail = (await res.text().catch(() => "")).slice(0, 200);
    console.error(`Freesound ${pathAndQuery.split("?")[0]} failed (${res.status}): ${detail}`);
    throw new SfxError("Freesound didn't answer properly. Try again later.");
  }
  return res.json();
}

const toSfx = (r) => ({
  id: r.id,
  name: String(r.name ?? `Sound ${r.id}`).slice(0, 100),
  username: String(r.username ?? "unknown"),
  license: String(r.license ?? ""),
  url: String(r.url ?? `https://freesound.org/s/${r.id}/`),
  duration: typeof r.duration === "number" ? r.duration : null,
  preview: r.previews?.["preview-hq-mp3"] ?? r.previews?.["preview-lq-mp3"],
});

const searchCache = new Map();
// Every result a search returned, so picking one needs no second request
const seen = new Map();
const remember = (map, key, value, max) => {
  map.delete(key);
  if (map.size >= max) map.delete(map.keys().next().value);
  map.set(key, value);
};

/**
 * Search Freesound (results that fit the length limit, best match first).
 * @returns {Promise<Array<Sfx & {preview?: string}>>}
 */
async function search(query, { limit = 15, timeout, use = "play" } = {}) {
  const q = searchWords(query);
  if (!q) return [];
  const cached = searchCache.get(q);
  if (cached && Date.now() - cached.at < SEARCH_CACHE_MS) return cached.results.slice(0, limit);

  const params = new URLSearchParams({
    query: q,
    filter: `duration:[0 TO ${freesoundMaxSeconds}]`,
    fields: FIELDS,
    page_size: "25",
  });
  const data = await request(`/search/?${params}`, { timeout, use });
  const results = (data?.results ?? []).map(toSfx);
  remember(searchCache, q, { at: Date.now(), results }, SEARCH_CACHE_SIZE);
  for (const r of results) remember(seen, r.id, r, SEARCH_CACHE_SIZE * 5);
  return results.slice(0, limit);
}

/** Only download previews from Freesound itself */
function checkPreviewUrl(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  return u.protocol === "https:" && (u.hostname === "freesound.org" || u.hostname.endsWith(".freesound.org"));
}

async function download(url) {
  if (!checkPreviewUrl(url)) throw new SfxError("Freesound sent a preview from somewhere unexpected.");
  const res = await fetch(url, { signal: AbortSignal.timeout(30_000) }).catch(() => null);
  if (!res?.ok || !res.body) throw new SfxError("Couldn't download the sound from Freesound.");
  fs.mkdirSync(TMP_DIR, { recursive: true });
  const file = path.join(TMP_DIR, `${crypto.randomUUID()}.mp3`);
  let size = 0;
  try {
    await pipeline(
      Readable.fromWeb(res.body),
      async function* limit(source) {
        for await (const chunk of source) {
          size += chunk.length;
          if (size > MAX_PREVIEW_BYTES) throw new SfxError("That Freesound sound is too big.");
          yield chunk;
        }
      },
      fs.createWriteStream(file),
    );
  } catch (error) {
    fs.rmSync(file, { force: true });
    throw error instanceof SfxError ? error : new SfxError("Couldn't download the sound from Freesound.");
  }
  return file;
}

// Same sound asked for twice at once (layers, two messages) shares one download
const inFlight = new Map();

/**
 * Make sure a Freesound sound is on disk; returns it with `file`.
 * @param {Sfx & {preview?: string}} [known] - search result, saves looking it up again
 * @returns {Promise<Sfx>}
 */
function fetchSound(id, known) {
  id = Number(id);
  const row = stmts.getSound.get(id);
  if (row && fs.existsSync(filePath(id))) return Promise.resolve({ ...row, file: filePath(id) });
  if (inFlight.has(id)) return inFlight.get(id);

  const promise = (async () => {
    known = known?.preview ? known : seen.get(id);
    const info = known?.preview ? known : await request(`/sounds/${id}/?fields=${FIELDS}`).then((r) => r && toSfx(r));
    if (!info) throw new SfxError(`Freesound has no sound #${id}.`);
    if (!info.preview) throw new SfxError(`Freesound sound #${id} has no preview to play.`);
    if (info.duration != null && info.duration > freesoundMaxSeconds) {
      throw new SfxError(`Freesound sound #${id} is too long (max ${freesoundMaxSeconds}s).`);
    }

    const mp3 = await download(info.preview);
    fs.mkdirSync(FILES_DIR, { recursive: true });
    const tmp = `${filePath(id)}.${crypto.randomUUID()}.tmp`;
    try {
      await toOpus(mp3, tmp, { maxSeconds: freesoundMaxSeconds, filters: LOUDNESS });
      fs.renameSync(tmp, filePath(id));
    } catch (error) {
      console.error(`Converting Freesound sound ${id} failed:`, error.message);
      throw new SfxError("Couldn't read the sound Freesound sent.");
    } finally {
      fs.rmSync(mp3, { force: true });
      fs.rmSync(tmp, { force: true });
    }
    const { preview, ...sfx } = info;
    stmts.putSound.run({ ...sfx, createdAt: Date.now() });
    return { ...sfx, file: filePath(id) };
  })().finally(() => inFlight.delete(id));
  inFlight.set(id, promise);
  return promise;
}

/**
 * The sound for a [sfx ...] tag: a Freesound id, or the best match for the
 * words. A search keeps giving the same sound once it's been picked.
 * @returns {Promise<Sfx>}
 */
async function resolve(key) {
  const id = asId(key);
  if (id) return fetchSound(id);

  const q = normQuery(key);
  const known = stmts.getQuery.get(q);
  if (known) {
    try {
      return await fetchSound(known.sound_id);
    } catch (error) {
      // Removed from Freesound since: search again
      if (!(error instanceof SfxError)) throw error;
    }
  }
  // Nothing found: drop words from the end ("crackling campfire night" ->
  // "crackling campfire"), a couple of times at most
  let words = searchWords(q).split(" ");
  let [best] = await search(words.join(" "), { limit: 1 });
  for (let retry = 0; !best && retry < MAX_RETRIES && words.length > 1; retry++) {
    words = words.slice(0, -1);
    [best] = await search(words.join(" "), { limit: 1 });
  }
  if (!best) throw new SfxError(`Freesound has nothing for "${q}". Try other words, or pick one with /sfx.`);
  const sound = await fetchSound(best.id, best);
  stmts.putQuery.run(q, sound.id, Date.now());
  return sound;
}

/** A sound that's already been fetched, without asking Freesound (null if not). */
function known(key) {
  const id = asId(key) ?? stmts.getQuery.get(normQuery(key))?.sound_id;
  const row = id && stmts.getSound.get(id);
  return row ? { ...row, file: filePath(row.id) } : null;
}

module.exports = {
  enabled,
  search,
  fetchSound,
  resolve,
  known,
  credit,
  creditLink,
  shortLicense,
  SfxError,
  usage,
};
