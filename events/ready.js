const { Events } = require("discord.js");
const { autoJoin } = require("./voiceStateUpdate");
const { getSettings } = require("../utils/guildSettings");
const { restoreRatingPolls } = require("../commands/movienight/movieNight");
const { loadOwners } = require("../utils/owners");
const { startPresence } = require("../utils/presence");
const { reconcileSessions, startHeartbeat } = require("../utils/activity");
const { startScheduler } = require("../utils/scheduler");
const { startCommandSync } = require("../utils/commandSync");

module.exports = (client, commands) => {
  client.once(Events.ClientReady, (readyClient) => {
    console.log(`Ready! Logged in as ${readyClient.user.tag} in ${readyClient.guilds.cache.size} servers`);

    // Voice time: carry on with the people who are still in voice
    try {
      reconcileSessions(readyClient);
    } catch (error) {
      console.error("Error restoring voice sessions:", error);
    }
    startHeartbeat();
    startPresence(readyClient);

    // Servers with auto-join on: join a voice channel where people already are
    for (const guild of readyClient.guilds.cache.values()) {
      if (!getSettings(guild.id).autoJoin) continue;
      const voiceState = guild.voiceStates.cache.find((s) => s.channel && !s.member?.user.bot);
      if (voiceState) autoJoin(voiceState.channel);
    }

    // Rating polls that were running when the bot stopped
    restoreRatingPolls(readyClient);

    // Who may use /settings on every server
    loadOwners(readyClient);

    // Scheduled sounds
    startScheduler(readyClient);

    // Commands that only show up once they're available (/wrapped)
    startCommandSync(readyClient, commands);
  });
};
