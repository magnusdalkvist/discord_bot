const { VOICE_ID_RE, findVoice, voiceName, getUserVoice } = require("./ttsVoices");
const { findSoundByName } = require("./sounds");
const freesound = require("./freesound");
const { generateSequence, renderTemplate } = require("./tts");

// Shared parser for TTS "scripts": used by /tts say and by entrance/leave messages.

// Max typed length, tags included: Discord's own limit for a command option
const MAX_SCRIPT_LENGTH = 6000;
// Max spoken text: only the words count, not [tags] or <tags>
const MAX_SPOKEN_LENGTH = 2000;
const MAX_PAUSE_SECONDS = 10;
// Separate Fish requests per message (pauses and wrapped cues split requests).
// There's no limit on the number of sounds and pauses; this and MAX_PLAYED_PARTS
// keep a message from turning into hundreds of requests or ffmpeg inputs.
const MAX_PIECES = 50;
// [repeat 3] ... [/repeat]: the pause/sound/piece limits count what's typed once
// (each round replays the same clips), these cap what comes out of the repeats
const MAX_REPEAT = 20;
const MAX_PLAYED_PARTS = 200;
// [repeat 3], [repeat x3], [repeat 3 times]; a missing [/repeat] closes at the end
const REPEAT_OPEN = /^\[\s*repeat\s*(?:x\s*)?(\d+)?\s*(?:x|times)?\s*\]$/i;
const REPEAT_CLOSE = /^\[\s*\/\s*repeat(?:\s+\d+)?\s*\]$/i;
// A missing [/layer] closes at the end of the message
const LAYER_BLOCK = /\[\s*layer\s*\]([\s\S]*?)(?:\[\s*\/\s*layer\s*\]|$)/gi;
const LAYER_SEP = /\[\s*\+\s*\]/;
// Placeholder left where a layer block was; \u0000 can't be typed in Discord
const LAYER_REF = /^\u0000layer(\d+)$/;
// [stop] in a layer track cuts every track of the layer when that track gets there
const STOP_TAG = /^\[\s*stop\s*\]$/i;
// [stop 20s] / [stop at 20s] anywhere in a layer cuts it 20 seconds in
const STOP_AT = /\[\s*stop\s+(?:at\s+)?(\d+(?:[.,]\d+)?)\s*(?:s|sec|secs|seconds?|sek|sekunder)?\s*\]/gi;
const ANY_STOP = /\[\s*stop(?:\s+(?:at\s+)?\d[^\[\]]*)?\]/i;
const MAX_STOP_SECONDS = 600;
// [sfx dog bark] / [sfx: dog bark] / [sfx 12345]: a Freesound sound, fetched when
// the audio is made (search words or a Freesound id)
const SFX_TAG = /^\s*sfx\s*(?::\s*|\s+)(.+?)\s*$/i;
// [volume 0.3] / [vol 30%]: everything after it at that volume, until the next
// [volume] or [/volume] (back to the volume it started at). Each layer track
// starts at the volume in effect where the layer is, and changes only its own.
const VOLUME_TAG = /^\[\s*vol(?:ume)?\s*:?\s*(\d*[.,]?\d+)\s*(%)?\s*\]$/i;
const VOLUME_CLOSE = /^vol(?:ume)?$/i;
// Only set when it changes anything
const withVolume = (part, volume) => (volume === undefined || volume === 1 ? part : { ...part, volume });
const percent = (volume) => (volume === undefined ? "" : ` (${Math.round(volume * 100)}%)`);

// Every speech/pause/sound part, including the ones inside layers
const leafParts = (parts) => parts.flatMap((p) => (p.layer ? p.layer.flatMap(leafParts) : [p]));
// The words of a speech token, without the cues left in it for Fish ([laughing] ha)
const spokenText = (text) => text.replace(/\[[^\[\]]*\]|<[^<>]*>/g, " ").replace(/\s+/g, " ").trim();

// Every token as typed, including the ones inside layers and repeats (once each)
const leafTokens = (tokens) =>
  tokens.flatMap((t) =>
    t.repeat ? leafTokens(t.body) : t.layer ? t.layer.flatMap((l) => leafTokens(l.tokens)) : [t],
  );
// How many parts get played once repeats are written out
const playedCount = (parts) =>
  parts.reduce(
    (n, p) =>
      n + (p.repeat ? p.repeat * playedCount(p.body) : p.layer ? p.layer.reduce((m, l) => m + playedCount(l), 0) : 1),
    0,
  );
// Write repeats out as plain parts
const expandRepeats = (parts) =>
  parts.flatMap((p) => (p.repeat ? Array.from({ length: p.repeat }, () => expandRepeats(p.body)).flat() : [p]));

// [2s], [1.5s], [pause 2], [wait 3 sec], [2 sek]
const PAUSE_TAG = /^\[\s*(?:(?:pause|wait|pause for)\s*)?(\d+(?:[.,]\d+)?)\s*(?:s|sec|secs|seconds?|sek|sekunder)?\s*\]$/i;

// Paired tags S3 Pro applies to the wrapped words only, inside one request
const SCOPED_TAGS = new Set(["whisper", "emphasis", "soft", "fast", "slow", "stress", "forceful"]);

// A wrapping cue is { name, angle }: [singing]...[/singing] (angle=false) or a
// scoped tag <whisper>...</whisper> (angle=true). Other <x>...</x> pairs aren't
// S3 Pro tags, so they're sent as [x] directions instead.
const normCue = (c) => c.toLowerCase().replace(/\s+/g, " ").trim();
const angleCue = (name) => ({ name: name.trim(), angle: SCOPED_TAGS.has(normCue(name)) });
const cueKey = (c) => `${c.angle ? "a" : "b"}:${normCue(c.name)}`;
const cueTag = (cues) => cues.map((c) => (c.angle ? `<${c.name}>` : `[${c.name}]`)).join(" ");
// Apply open cues to one piece: [x] cues are prefixed, <x> cues wrap the text
const wrapAngles = (t) =>
  t.cues.filter((c) => c.angle).reduceRight((acc, c) => `<${c.name}>${acc}</${c.name}>`, t.text);
const bracketTag = (t) => cueTag(t.cues.filter((c) => !c.angle));

// Join segments into one text; a [x] direction is only written when it changes,
// so "[singing] a <emphasis>b</emphasis> c" isn't sent as "[singing] a [singing] ..."
function joinSegments(segments) {
  let prev = "";
  return segments
    .map((t) => {
      const tag = bracketTag(t);
      const out = tag && tag !== prev ? `${tag} ${wrapAngles(t)}` : wrapAngles(t);
      prev = tag;
      return out;
    })
    .join(" ");
}

// Turn a run of voice segments into one Fish request
function buildSpeech(segments) {
  const voiceIds = [...new Set(segments.map((m) => m.voiceId))];
  // A run has one volume: a [volume] change ends it
  const volume = segments[0].volume;
  if (voiceIds.length === 1) {
    return withVolume({ text: joinSegments(segments), voiceArg: voiceIds[0] }, volume);
  }
  return withVolume(
    {
      text: segments.map((m) => `<|speaker:${voiceIds.indexOf(m.voiceId)}|>${joinSegments([m])}`).join(""),
      voiceArg: voiceIds,
    },
    volume,
  );
}

// Group speech between pauses/splits into Fish requests, one voice per request.
// (Fish's multi-speaker mode bleeds voices, on S2 and S3 Pro alike: lines come
// out in the wrong speaker's voice, so each voice gets its own request.)
// Repeats stay { repeat, body } here, with the body grouped on its own.
function groupParts(tokens) {
  const parts = [];
  let run = [];
  const endRun = () => {
    if (run.length) parts.push(buildSpeech(run));
    run = [];
  };
  for (const t of tokens) {
    if (t.text !== undefined) {
      if (run.length && (run[0].voiceId !== t.voiceId || run[0].volume !== t.volume)) endRun();
      run.push(t);
      continue;
    }
    endRun();
    if (t.pause !== undefined) parts.push({ pause: Math.round(t.pause * 100) / 100 });
    if (t.sound) parts.push(withVolume({ sound: t.sound.file, soundName: t.sound.name }, t.volume));
    if (t.sfx) parts.push(withVolume({ sfx: t.sfx }, t.volume));
    if (t.stop) parts.push({ stop: true });
    if (t.layer) {
      parts.push({
        layer: t.layer.map((l) => l.parts),
        transcripts: t.layer.map((l) => l.transcript),
        ...(t.stopAt !== undefined && { stopAt: t.stopAt }),
      });
    }
    if (t.repeat) {
      const body = groupParts(t.body);
      if (body.length) parts.push({ repeat: t.repeat, body });
    }
  }
  endRun();
  return parts;
}

// Discord quotes don't nest, so deeper levels are indented inside the quote
const quote = (text) =>
  text
    .split("\n")
    .map((line) => (line.startsWith("> ") ? `> \u2003${line.slice(2)}` : `> ${line}`))
    .join("\n");

// One line per request, as sent to Fish; repeats and layers are quoted blocks
function formatTranscript(parts, guildId) {
  return parts
    .map((p) =>
      p.repeat
        ? `🔂 *${p.repeat} times:*\n${quote(formatTranscript(p.body, guildId))}`
        : p.layer
        ? `🎚️ *at the same time${p.stopAt !== undefined ? `, cut off at ${p.stopAt}s` : ""}:*\n` +
          p.transcripts.map(quote).join("\n> ➕\n")
        : p.stop
        ? "⏹️ *stop everything*"
        : p.pause !== undefined
        ? `⏸️ *${p.pause}s*`
        : p.sound
        ? `🔊 *${p.soundName}*${percent(p.volume)}`
        : p.sfx
        ? `🔊 *${p.sfx}* (Freesound)${percent(p.volume)}`
        : `🗣️ **${[].concat(p.voiceArg).map((id) => voiceName(id, guildId)).join(" & ")}${percent(p.volume)}:** ${p.text}`,
    )
    .join("\n");
}

/**
 * Parse [voice], [2s] and wrapped [cue]...[/cue] tags.
 * - A bracket matching a voice switches speaker.
 * - A bracket like [2s] inserts an exact pause.
 * - [singing] ... [/singing] applies the cue to everything inside, re-applied
 *   after every pause and voice switch, and starts/ends exactly at the tags.
 * - Any other bracket (e.g. [whispers], [long pause]) is left in as a Fish cue.
 * - [repeat 3] ... [/repeat] plays everything inside 3 times, every round the same.
 * - [sfx dog bark] plays a Freesound sound (the best match, or [sfx 12345] by id).
 * - [volume 0.3] plays everything after it at 30%, until [volume 1] or [/volume].
 * - [layer] a [+] b [/layer] plays tracks at the same time; [stop] at the end of a
 *   track cuts all of them when that track gets there, [stop 20s] cuts them 20s in.
 * Voices and [sound] names are the ones of the server `guildId`.
 * Tokens: { voiceId, text, cues } speech, { pause } silence, { split } a request
 * boundary without silence, { repeat, body } with the repeated tokens, { stop }
 * the end of a layer, { layer, stopAt } with the parsed tracks.
 * @param {string} text
 * @param {string|undefined} startVoiceId
 * @param {{guildId?: string, nested?: boolean}} [opts]
 * @returns {{parts, transcript, tokens} | {error}} parts have the repeats written out
 */
function parseVoiceTags(text, startVoiceId, { guildId, nested = false, volume: startLevel = 1 } = {}) {
  // Cut out [layer] ... [/layer] blocks; each track is parsed on its own when
  // its placeholder is reached, so it starts in the voice active at that point
  const layers = [];
  text = text.replace(LAYER_BLOCK, (_, inner) => {
    layers.push(inner);
    return `[\u0000layer${layers.length - 1}]`;
  });
  if (/\[\s*\/?\s*layer\s*\]/i.test(text)) {
    return { error: nested ? "Layers can't be inside layers." : "There's a [/layer] without a [layer] before it." };
  }
  if (!nested && ANY_STOP.test(text)) {
    return { error: "[stop] only works inside a [layer], to cut off what's playing there." };
  }

  let tokens = [];
  const outer = []; // token lists around the open [repeat]s
  let voiceId = startVoiceId;
  // The [volume] in effect
  let level = startLevel;
  let openCues = [];
  let current = { voiceId, text: "" };
  let stopped = false;

  // Cues that get closed somewhere are "wrapping" cues
  const closed = new Set([
    ...[...text.matchAll(/\[\s*\/\s*([^\[\]]{1,40})\]/g)].map((m) => cueKey({ name: m[1] })),
    ...[...text.matchAll(/<\/\s*([a-z][\w -]{0,30})>/gi)].map((m) => cueKey(angleCue(m[1]))),
  ]);

  const flush = () => {
    const t = current.text.replace(/\s+/g, " ").trim();
    if (t) {
      const last = tokens[tokens.length - 1];
      if (
        last?.text !== undefined &&
        last.voiceId === current.voiceId &&
        last.volume === level &&
        cueTag(last.cues) === cueTag(openCues)
      ) {
        last.text += ` ${t}`;
      } else {
        tokens.push({ voiceId: current.voiceId, text: t, cues: [...openCues], volume: level });
      }
    }
    current = { voiceId, text: "" };
  };
  const split = () => {
    if (tokens.length && tokens[tokens.length - 1].text !== undefined) tokens.push({ split: true });
  };

  for (const piece of text.split(/(\[[^\[\]]{1,40}\]|<\/?\s*[a-z][\w -]{0,30}>)/i)) {
    const pause = piece.match(PAUSE_TAG);
    const angleClose = piece.match(/^<\/\s*(.+)>$/);
    const angleOpen = !angleClose && piece.match(/^<\s*(.+)>$/);
    const bracketClose = !pause && piece.match(/^\[\s*\/\s*(.+)\]$/);
    const close = angleClose
      ? angleCue(angleClose[1])
      : bracketClose && { name: bracketClose[1].trim(), angle: false };
    const tag = !pause && !close && !angleOpen && piece.match(/^\[(.+)\]$/);
    const open = angleOpen
      ? angleCue(angleOpen[1])
      : tag && { name: tag[1].trim(), angle: false };
    const voice = tag
      ? VOICE_ID_RE.test(tag[1].trim())
        ? { id: tag[1].trim().toLowerCase() }
        : findVoice(guildId, tag[1])
      : null;
    // Soundboard sounds by exact name (case-insensitive): [fart]; a voice wins
    const sound = tag && !voice ? findSoundByName(guildId, tag[1]) : null;

    // Only closing cues may follow [stop]: the layer is over at that point
    if (stopped) {
      if (!piece.trim() || close) continue;
      return { error: "[stop] ends the layer, so it has to be the last thing in its track." };
    }
    if (tag && STOP_TAG.test(piece)) {
      flush();
      if (outer.length) return { error: "[stop] can't be inside a [repeat]." };
      tokens.push({ stop: true });
      stopped = true;
      continue;
    }

    const volumeTag = tag && piece.match(VOLUME_TAG);
    if (volumeTag) {
      flush();
      const value = Number(volumeTag[1].replace(",", ".")) / (volumeTag[2] ? 100 : 1);
      if (!(value >= 0 && value <= 1)) return { error: "Volume goes from 0 to 1 (or 0% to 100%), like [volume 0.3]." };
      level = Math.round(value * 1000) / 1000;
      continue;
    }
    if (close && !close.angle && VOLUME_CLOSE.test(close.name)) {
      flush();
      level = startLevel;
      continue;
    }

    const sfx = tag && tag[1].match(SFX_TAG);
    if (sfx) {
      if (!freesound.enabled()) return { error: "Sound effects from Freesound ([sfx ...]) aren't set up on this bot." };
      flush();
      tokens.push({ sfx: sfx[1].replace(/\s+/g, " ").toLowerCase(), volume: level });
      continue;
    }

    const repeatOpen = tag && piece.match(REPEAT_OPEN);
    if (repeatOpen) {
      flush();
      const times = Number(repeatOpen[1]);
      if (!(times >= 1 && times <= MAX_REPEAT)) {
        return { error: `Repeats need a number from 1 to ${MAX_REPEAT}, like [repeat 3] ... [/repeat].` };
      }
      const body = [];
      tokens.push({ repeat: times, body });
      outer.push(tokens);
      tokens = body;
      continue;
    }
    if (REPEAT_CLOSE.test(piece)) {
      flush();
      if (!outer.length) return { error: "There's a [/repeat] without a [repeat 3] before it." };
      tokens = outer.pop();
      continue;
    }

    const layerRef = tag && tag[1].match(LAYER_REF);
    if (layerRef) {
      flush();
      let stopAt;
      const inner = layers[Number(layerRef[1])].replace(STOP_AT, (_, s) => {
        stopAt = Math.min(stopAt ?? Infinity, Number(s.replace(",", ".")));
        return " ";
      });
      if (stopAt !== undefined && !(stopAt > 0 && stopAt <= MAX_STOP_SECONDS)) {
        return { error: `[stop 20s] needs a time from 0 to ${MAX_STOP_SECONDS} seconds.` };
      }
      const tracks = inner.split(LAYER_SEP).filter((t) => t.trim());
      // One track is fine when it gets cut off: [layer] [long song] [stop 20s] [/layer]
      if (tracks.length < (stopAt === undefined ? 2 : 1)) {
        return { error: "A [layer] needs at least two tracks split by [+]." };
      }
      // Each track starts at the volume in effect here and changes only its own
      const parsed = tracks.map((t) => parseVoiceTags(t, voiceId, { guildId, nested: true, volume: level }));
      const failed = parsed.find((p) => p.error);
      if (failed) return failed;
      tokens.push(stopAt === undefined ? { layer: parsed } : { layer: parsed, stopAt });
      continue;
    }

    if (pause) {
      flush();
      const seconds = Number(pause[1].replace(",", "."));
      const last = tokens[tokens.length - 1];
      if (last?.split) {
        // A pause already splits the request; replace the silent boundary
        tokens[tokens.length - 1] = { pause: seconds };
      } else if (last?.pause !== undefined) last.pause += seconds;
      else tokens.push({ pause: seconds });
    } else if (close) {
      flush();
      if (openCues.some((c) => cueKey(c) === cueKey(close))) {
        openCues = openCues.filter((c) => cueKey(c) !== cueKey(close));
        // Scoped tags end in-request; a [x] direction needs a new request to stop
        if (!close.angle) split();
      } else if (angleClose) {
        current.text += piece; // unmatched </x>: leave it for Fish
      }
    } else if (voice) {
      flush();
      voiceId = voice.id;
      current = { voiceId, text: "" };
    } else if (sound) {
      flush();
      tokens.push({ sound, volume: level });
    } else if (open && openCues.some((c) => cueKey(c) === cueKey(open))) {
      // Already open: it's re-applied automatically, ignore the repeat
    } else if (open && closed.has(cueKey(open))) {
      flush();
      if (!open.angle) split();
      openCues = [...openCues, open];
    } else {
      current.text += piece;
    }
  }
  flush();
  while (outer.length) tokens = outer.pop();

  // Trailing pauses/splits are pointless (trailing sounds are kept)
  const isGap = (t) => t.pause !== undefined || t.split;
  while (tokens.length && isGap(tokens[tokens.length - 1])) tokens.pop();
  while (tokens.length && tokens[0].split) tokens.shift();

  // The limits apply to the whole message as typed, layers and repeats included
  const typed = leafTokens(tokens);
  // In a track, a pause before [stop] is enough: [layer] [song] [+] [5s] [stop] [/layer]
  const hasStop = typed.some((t) => t.stop);
  if (!typed.some((t) => t.text !== undefined || t.sound || t.sfx || (hasStop && t.pause !== undefined))) {
    return { error: hasStop ? "Put something before [stop], like [5s] [stop]." : "There's nothing to say." };
  }
  const spoken = typed.reduce((n, t) => n + (t.text !== undefined ? spokenText(t.text).length : 0), 0);
  if (spoken > MAX_SPOKEN_LENGTH) {
    return { error: `Too much text: ${spoken} characters are spoken, the max is ${MAX_SPOKEN_LENGTH}. Tags don't count.` };
  }

  const pauses = typed.filter((t) => t.pause !== undefined);
  if (pauses.some((t) => t.pause > MAX_PAUSE_SECONDS)) {
    return { error: `Pauses can be at most ${MAX_PAUSE_SECONDS} seconds.` };
  }

  const grouped = groupParts(tokens);
  // Checked before writing them out: nested repeats multiply
  if (playedCount(grouped) > MAX_PLAYED_PARTS) {
    return { error: `That's too much repeating: max ${MAX_PLAYED_PARTS} lines, sounds and pauses in total.` };
  }
  const parts = expandRepeats(grouped);
  while (parts.length && parts[parts.length - 1].pause !== undefined) parts.pop();

  // Identical lines are generated once, so only different ones count
  const requests = leafParts(parts).filter((p) => p.text !== undefined);
  if (new Set(requests.map((p) => JSON.stringify([p.voiceArg, p.text]))).size > MAX_PIECES) {
    return { error: `Too many pieces: max ${MAX_PIECES} lines/pauses/voice switches per message.` };
  }

  return { parts, transcript: formatTranscript(grouped, guildId), tokens };
}

/**
 * Credit line for the Freesound sounds a message used, once it's been made
 * (their licences ask for it). "" if it used none.
 */
function sfxCredits(parts) {
  const used = [
    ...new Map(
      leafParts(parts)
        .filter((p) => p.sfx)
        .map((p) => freesound.known(p.sfx))
        .filter(Boolean)
        .map((s) => [s.id, s]),
    ).values(),
  ];
  if (!used.length) return "";
  return `\n-# 🔊 From [Freesound](<https://freesound.org>): ${used.map(freesound.creditLink).join(" · ")}`;
}

/**
 * Every voice a parsed message speaks in, including [voice] switches, layers
 * and multi-speaker lines. "" stands for Fish's default voice.
 * @returns {string[]}
 */
function voicesUsed(parts) {
  const ids = leafParts(parts)
    .filter((p) => p.text !== undefined)
    .flatMap((p) => [].concat(p.voiceArg ?? ""));
  return [...new Set(ids.map((id) => id || ""))];
}

/**
 * Render a user's entrance/leave template ({name} etc.) and turn it into one mp3,
 * with the same tags as /tts say. The user's /tts voice is the starting voice.
 * @returns {Promise<string>} Path to the mp3 file
 */
async function generateScriptAudio(template, member, guildId) {
  const parsed = parseVoiceTags(renderTemplate(template, member), getUserVoice(guildId, member.user.id), { guildId });
  if (parsed.error) throw new Error(parsed.error);
  // {name} can expand the text past the typed limit
  return generateSequence(parsed.parts, { maxLength: MAX_SCRIPT_LENGTH + 100 });
}

module.exports = {
  parseVoiceTags,
  voicesUsed,
  sfxCredits,
  generateScriptAudio,
  MAX_SCRIPT_LENGTH,
  MAX_SPOKEN_LENGTH,
  spokenText,
};
