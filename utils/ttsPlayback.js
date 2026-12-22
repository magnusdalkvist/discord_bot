const fs = require("node:fs");
const path = require("node:path");
const { ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags } = require("discord.js");
const { playSound, VoiceError } = require("./voiceManager");
const { generateSequence, checkCooldown, CACHE_DIR } = require("./tts");
const { SfxError } = require("./freesound");
const { parseVoiceTags, voicesUsed, MAX_SCRIPT_LENGTH } = require("./ttsScript");
const { lookupVoiceId, resolveVoiceInput, getUserVoice, voiceName } = require("./ttsVoices");
const { recordPlay, getPlay } = require("./activity");
const { requireFeature } = require("./featureRoles");

// Shared by /tts say and its Replay button.

const ephemeral = (content) => ({ content, flags: MessageFlags.Ephemeral });

/**
 * Resolve the voice option and any [voice id] tags in the text (validated on Fish).
 * Replies with an error and returns null if something is wrong.
 * @returns {Promise<string|undefined|null>} starting voice id (undefined = server default)
 */
async function resolveVoices(interaction, voiceInput, rawText) {
  const guildId = interaction.guildId;
  let startVoice;
  try {
    if (voiceInput) {
      const voice = await resolveVoiceInput(guildId, voiceInput);
      if (!voice) {
        await interaction.reply(
          ephemeral(`Unknown voice "${voiceInput}". Pick one from the list or paste a Fish voice id.`),
        );
        return null;
      }
      startVoice = voice.id;
    } else {
      startVoice = getUserVoice(guildId, interaction.user.id);
      // Fetches the title of a custom voice so the transcript can show it
      if (startVoice) await lookupVoiceId(guildId, startVoice).catch(() => null);
    }

    const inlineIds = [...rawText.matchAll(/\[\s*([0-9a-f]{32})\s*\]/gi)].map((m) => m[1]);
    for (const id of new Set(inlineIds)) {
      if (!(await lookupVoiceId(guildId, id))) {
        await interaction.reply(ephemeral(`Fish doesn't know the voice id \`${id}\`.`));
        return null;
      }
    }
  } catch (error) {
    console.error("Voice lookup error:", error);
    await interaction.reply(ephemeral("Couldn't look up that voice on Fish right now. Try again."));
    return null;
  }
  return startVoice;
}

/** What to tell the person when making the audio failed */
function generationProblem(error) {
  // A Freesound problem says what's wrong ([sfx] found nothing, limit used up, ...)
  if (error instanceof SfxError) return `⚠️ ${error.message}`;
  console.error("TTS generation error:", error);
  return "Couldn't generate speech right now. Try again later.";
}

/**
 * Generate + play in the member's voice channel. The interaction must be deferred.
 * @returns {Promise<string|null>} the audio file on success (errors are reported via editReply)
 */
async function generateAndPlay(interaction, voiceChannel, parts, opts) {
  let audioPath;
  try {
    audioPath = await generateSequence(parts, opts);
  } catch (error) {
    await interaction.editReply(generationProblem(error));
    return null;
  }

  try {
    playSound(voiceChannel, audioPath, true);
  } catch (error) {
    if (!(error instanceof VoiceError)) console.error("TTS playback error:", error);
    await interaction.editReply(
      error instanceof VoiceError ? error.message : "Generated the speech but couldn't play it.",
    );
    return null;
  }
  return audioPath;
}

/**
 * Log a TTS message that was just played. Its id goes on the Replay button.
 * @returns {number|null}
 */
function recordTts(interaction, { kind = "tts", startVoice, text, audioPath, sourceId, parts }) {
  return recordPlay(
    {
      guildId: interaction.guildId,
      userId: interaction.user.id,
      kind,
      voiceId: startVoice,
      text,
      audioFile: audioPath && path.basename(audioPath),
      sourceId,
      // Only a new message counts towards voice stats, not its replays
      voices: kind === "tts" && parts ? voicesUsed(parts) : [],
    },
    { label: voiceName(startVoice, interaction.guildId) },
  );
}

/** The row with the Replay button for a logged TTS message (none if logging failed) */
const replayRow = (playId) =>
  playId
    ? [
        new ActionRowBuilder().addComponents(
          new ButtonBuilder()
            .setCustomId(`ttsreplay:${playId}`)
            .setLabel("Replay")
            .setEmoji("🔁")
            .setStyle(ButtonStyle.Secondary),
        ),
      ]
    : [];

// Button ttsreplay:<playId>: play the same message again, in the voice channel
// of whoever clicks. The clip is usually still cached; if not it's made again
// (which counts towards the TTS cooldown).
async function handleReplay(interaction, [playId]) {
  if (!(await requireFeature(interaction, "tts"))) return;
  const play = getPlay(playId);
  if (!play?.text || play.guildId !== interaction.guildId) {
    return interaction.reply(ephemeral("This message can't be replayed anymore."));
  }
  const voiceChannel = interaction.member?.voice?.channel;
  if (!voiceChannel) return interaction.reply(ephemeral("You need to be in a voice channel to replay it."));

  // The original, not a replay of a replay
  const sourceId = play.kind === "replay" && play.sourceId ? play.sourceId : play.id;
  let file = play.audioFile && path.join(CACHE_DIR, path.basename(play.audioFile));
  if (!file || !fs.existsSync(file)) {
    const parsed = parseVoiceTags(play.text, play.voiceId ?? undefined, { guildId: interaction.guildId });
    if (parsed.error) return interaction.reply(ephemeral(`Can't replay it anymore: ${parsed.error}`));
    const wait = checkCooldown(interaction.user.id);
    if (wait > 0) return interaction.reply(ephemeral(`Slow down! You can use TTS again in ${wait}s.`));
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    file = await generateAndPlay(interaction, voiceChannel, parsed.parts, { maxLength: MAX_SCRIPT_LENGTH + 100 });
    if (!file) return;
    recordTts(interaction, { kind: "replay", startVoice: play.voiceId, text: play.text, audioPath: file, sourceId });
    return interaction.deleteReply().catch(() => {});
  }

  try {
    playSound(voiceChannel, file, true);
  } catch (error) {
    if (error instanceof VoiceError) return interaction.reply(ephemeral(error.message));
    throw error;
  }
  recordTts(interaction, { kind: "replay", startVoice: play.voiceId, text: play.text, audioPath: file, sourceId });
  return interaction.deferUpdate();
}

module.exports = { resolveVoices, generateAndPlay, generationProblem, recordTts, replayRow, handleReplay };
