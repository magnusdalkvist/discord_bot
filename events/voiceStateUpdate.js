const { Events } = require("discord.js");
const {
  playSound,
  isConnected,
  leaveIfAlone,
  getVoiceConnection,
  joinVoiceChannelForGuild,
  VoiceError,
} = require("../utils/voiceManager");
const { getEntranceSound, getEntranceTts, getLeaveTts } = require("../utils/entranceSounds");
const { generateScriptAudio } = require("../utils/ttsScript");
const { canUse } = require("../utils/featureRoles");
const { getSettings } = require("../utils/guildSettings");
const { scheduleNotification, cancelPendingNotification } = require("../utils/vcNotifications");
const { getUserVoice } = require("../utils/ttsVoices");
const { recordPlay, voiceMoved } = require("../utils/activity");

// Give the joining user's client a moment to connect, so they hear the start
const ENTRANCE_DELAY_MS = 1000;

const logVoiceError = (what, member, error) => {
  if (error instanceof VoiceError) return; // missing permissions etc.: nothing to do
  console.error(`Error playing ${what} for ${member.user.tag}:`, error);
};

// A user has either a sound or a TTS greeting, never both. Null when nothing is
// set or the member may no longer use it.
// @returns {{file: Promise<string>, sound?: object, template?: string}|null}
function entranceAudio(guildId, member) {
  const sound = getEntranceSound(guildId, member.user.id);
  if (sound) return canUse(member, "soundboard", guildId) ? { file: Promise.resolve(sound.file), sound } : null;
  const template = getEntranceTts(guildId, member.user.id);
  if (template && canUse(member, "tts", guildId)) {
    return { file: generateScriptAudio(template, member, guildId), template };
  }
  return null;
}

async function playEntrance(voiceChannel, member) {
  const guildId = voiceChannel.guild.id;
  // Start resolving (and maybe generating TTS) while the bot joins
  const audio = entranceAudio(guildId, member);
  if (!audio) return;
  try {
    joinVoiceChannelForGuild(voiceChannel, true);
    const [file] = await Promise.all([audio.file, new Promise((r) => setTimeout(r, ENTRANCE_DELAY_MS))]);
    // Don't play if the user already left/moved while TTS was generating
    if (member.voice.channelId !== voiceChannel.id) return;
    playSound(voiceChannel, file, false);
    recordPlay(
      {
        guildId,
        userId: member.user.id,
        kind: "entrance",
        sound: audio.sound,
        voiceId: audio.template ? getUserVoice(guildId, member.user.id) : undefined,
        text: audio.template,
      },
      audio.sound
        ? { label: audio.sound.name, seconds: audio.sound.duration }
        : { label: `${member.displayName}'s entrance` },
    );
  } catch (error) {
    logVoiceError("entrance", member, error);
  }
}

// The user's TTS leave message, in the channel they left, if the bot is there
// and someone is still around to hear it
async function playLeaveMessage(oldChannel, member) {
  const guildId = oldChannel.guild.id;
  const template = getLeaveTts(guildId, member.user.id);
  if (!template || !canUse(member, "tts", guildId)) return;
  const inChannel = () => getVoiceConnection(guildId)?.joinConfig.channelId === oldChannel.id;
  if (!inChannel() || !oldChannel.members.some((m) => !m.user.bot)) return;

  try {
    const file = await generateScriptAudio(template, member, guildId);
    // The bot may have left or moved while generating
    if (!inChannel()) return;
    playSound(oldChannel, file, false);
    recordPlay(
      { guildId, userId: member.user.id, kind: "leave", voiceId: getUserVoice(guildId, member.user.id), text: template },
      { label: `${member.displayName} leaving` },
    );
  } catch (error) {
    logVoiceError("leave message", member, error);
  }
}

function autoJoin(channel) {
  if (isConnected(channel.guild) || !getSettings(channel.guild.id).autoJoin) return;
  try {
    joinVoiceChannelForGuild(channel, false);
  } catch (error) {
    if (!(error instanceof VoiceError)) console.error("Error auto-joining voice channel:", error);
  }
}

module.exports = (client) => {
  client.on(Events.VoiceStateUpdate, (oldState, newState) => {
    const member = newState.member;
    if (!member || member.user.bot) return;
    const guild = newState.guild;
    const oldChannel = oldState.channel;
    const newChannel = newState.channel;

    // Time in voice for /stats and /wrapped
    try {
      voiceMoved(guild.id, member.user.id, oldChannel, newChannel);
    } catch (error) {
      console.error("Error logging voice time:", error);
    }

    if (!oldChannel && newChannel) {
      autoJoin(newChannel);
      playEntrance(newChannel, member);
      // VC join notification (with grace period & cooldown)
      scheduleNotification({
        guildId: guild.id,
        targetUserId: member.user.id,
        voiceChannel: newChannel,
        guild,
        targetDisplayName: member.displayName,
      });
    } else if (oldChannel && newChannel && oldChannel.id !== newChannel.id) {
      leaveIfAlone(guild, 2000);
      playEntrance(newChannel, member);
      // Moving between channels isn't a new "join"
      cancelPendingNotification(guild.id, member.user.id);
    } else if (oldChannel && !newChannel) {
      playLeaveMessage(oldChannel, member);
      leaveIfAlone(guild, 2000);
      cancelPendingNotification(guild.id, member.user.id);
    }
  });
};

module.exports.autoJoin = autoJoin;
