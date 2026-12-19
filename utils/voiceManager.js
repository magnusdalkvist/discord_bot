const fs = require("node:fs");
const {
  joinVoiceChannel,
  createAudioPlayer,
  createAudioResource,
  getVoiceConnection: rawGetVoiceConnection,
  getVoiceConnections,
  VoiceConnectionStatus,
  StreamType,
  entersState,
} = require("@discordjs/voice");
const { PermissionFlagsBits } = require("discord.js");

// One voice connection and ONE audio player per server. A connection can only
// play one player at a time, so a new sound replaces the one playing (the old
// stream is stopped and cleaned up instead of left paused in the background).

/** An error with a message that's fine to show to users */
class VoiceError extends Error {}

// guildId -> AudioPlayer
const players = new Map();
// guildId -> timeout
const leaveTimers = new Map();

// Returns the guild's voice connection, discarding (destroying) dead ones.
// A kicked bot leaves a Disconnected connection in the registry, which would
// otherwise make the bot think it is still connected and never rejoin.
function getVoiceConnection(guildId) {
  const connection = rawGetVoiceConnection(guildId);
  if (!connection) return undefined;
  const status = connection.state.status;
  if (status === VoiceConnectionStatus.Destroyed) return undefined;
  if (status === VoiceConnectionStatus.Disconnected) {
    connection.destroy();
    return undefined;
  }
  return connection;
}

function getPlayer(guildId) {
  let player = players.get(guildId);
  if (!player) {
    player = createAudioPlayer();
    player.on("error", (error) => console.error(`Audio player error in guild ${guildId}:`, error.message));
    players.set(guildId, player);
  }
  return player;
}

function cleanupGuild(guildId) {
  players.get(guildId)?.stop(true);
  players.delete(guildId);
  clearTimeout(leaveTimers.get(guildId));
  leaveTimers.delete(guildId);
}

function checkCanJoin(voiceChannel) {
  const me = voiceChannel.guild.members.me;
  const perms = me && voiceChannel.permissionsFor(me);
  if (!perms?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect])) {
    throw new VoiceError(`I don't have permission to join ${voiceChannel}.`);
  }
  if (!perms.has(PermissionFlagsBits.Speak)) {
    throw new VoiceError(`I don't have permission to speak in ${voiceChannel}.`);
  }
  if (!voiceChannel.joinable) throw new VoiceError(`I can't join ${voiceChannel} (is it full?).`);
}

/**
 * Join a voice channel, or move there if already connected elsewhere.
 * @param {Object} voiceChannel
 * @param {boolean} [forceSwitch] - move even if already connected to another channel
 * @returns {import("@discordjs/voice").VoiceConnection}
 * @throws {VoiceError} when the bot may not join or speak there
 */
function joinVoiceChannelForGuild(voiceChannel, forceSwitch = false) {
  const guildId = voiceChannel.guild.id;
  const existing = getVoiceConnection(guildId);

  if (existing && (existing.joinConfig.channelId === voiceChannel.id || !forceSwitch)) {
    return existing;
  }

  checkCanJoin(voiceChannel);

  // Moving keeps the connection and its player; no reconnect needed
  if (existing && existing.rejoin({ channelId: voiceChannel.id, selfDeaf: true, selfMute: false })) {
    return existing;
  }

  const connection = joinVoiceChannel({
    channelId: voiceChannel.id,
    guildId,
    adapterCreator: voiceChannel.guild.voiceAdapterCreator,
    // The bot never listens, so it doesn't need anyone's audio sent to it
    selfDeaf: true,
    selfMute: false,
  });
  connection.subscribe(getPlayer(guildId));

  connection.on("error", (error) => {
    console.error(`Voice connection error in guild ${guildId}:`, error.message);
  });

  // Disconnected (kicked, channel deleted, network drop): if it was a move to
  // another channel it reconnects within a few seconds; otherwise destroy it so
  // the bot can rejoin later.
  connection.on("stateChange", async (_old, newState) => {
    if (newState.status === VoiceConnectionStatus.Disconnected) {
      try {
        await Promise.race([
          entersState(connection, VoiceConnectionStatus.Signalling, 5_000),
          entersState(connection, VoiceConnectionStatus.Connecting, 5_000),
        ]);
      } catch {
        if (connection.state.status !== VoiceConnectionStatus.Destroyed) connection.destroy();
      }
    } else if (newState.status === VoiceConnectionStatus.Destroyed) {
      if (rawGetVoiceConnection(guildId) === undefined) cleanupGuild(guildId);
    }
  });

  return connection;
}

/**
 * Play an audio file in a voice channel, replacing whatever is playing there.
 * Ogg/Opus files are sent as they are; anything else goes through ffmpeg.
 * @param {Object} voiceChannel
 * @param {string} filePath
 * @param {boolean} [forceSwitch] - move to this channel if connected elsewhere
 * @throws {VoiceError} when the bot may not join or speak there
 */
function playSound(voiceChannel, filePath, forceSwitch = false) {
  if (!fs.existsSync(filePath)) throw new Error(`Sound file not found: ${filePath}`);

  const connection = joinVoiceChannelForGuild(voiceChannel, forceSwitch);
  const player = getPlayer(voiceChannel.guild.id);
  // A fresh connection after a kick needs the player again
  if (connection.state.subscription?.player !== player) connection.subscribe(player);

  const resource = createAudioResource(fs.createReadStream(filePath), {
    inputType: filePath.endsWith(".ogg") ? StreamType.OggOpus : StreamType.Arbitrary,
  });
  resource.playStream.on("error", (error) => {
    console.error(`Audio stream error in guild ${voiceChannel.guild.id}:`, error.message);
  });
  // Until the connection is ready the player waits (auto-paused) and then starts
  player.play(resource);
}

function isBotAlone(guild) {
  const connection = getVoiceConnection(guild.id);
  if (!connection) return false;
  const channel = guild.channels.cache.get(connection.joinConfig.channelId);
  if (!channel) return false;
  return !channel.members.some((member) => !member.user.bot);
}

/**
 * Leave the voice channel after `delay` if no humans are left in it.
 */
function leaveIfAlone(guild, delay = 2000) {
  const guildId = guild.id;
  clearTimeout(leaveTimers.get(guildId));
  const timer = setTimeout(() => {
    leaveTimers.delete(guildId);
    if (isBotAlone(guild)) getVoiceConnection(guildId)?.destroy();
  }, delay);
  leaveTimers.set(guildId, timer);
}

function isConnected(guild) {
  return getVoiceConnection(guild.id) !== undefined;
}

/** Leave every voice channel (on shutdown) */
function disconnectAll() {
  for (const connection of getVoiceConnections().values()) {
    if (connection.state.status !== VoiceConnectionStatus.Destroyed) connection.destroy();
  }
}

module.exports = {
  VoiceError,
  joinVoiceChannelForGuild,
  playSound,
  isBotAlone,
  leaveIfAlone,
  isConnected,
  getVoiceConnection,
  disconnectAll,
};
