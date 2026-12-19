const { Events, ActivityType } = require("discord.js");
const { autoJoin } = require("./voiceStateUpdate");
const { getSettings } = require("../utils/guildSettings");
const { restoreRatingPolls } = require("../commands/movienight/movieNight");
const { loadOwners } = require("../utils/owners");

module.exports = (client) => {
  client.once(Events.ClientReady, (readyClient) => {
    console.log(`Ready! Logged in as ${readyClient.user.tag} in ${readyClient.guilds.cache.size} servers`);
    readyClient.user.setPresence({ activities: [{ name: "Soundboard", type: ActivityType.Playing }] });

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
  });
};
