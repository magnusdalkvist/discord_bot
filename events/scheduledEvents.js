const { Events, GuildScheduledEventStatus } = require("discord.js");
const store = require("../utils/movieNightStore");
const presence = require("../utils/presence");

// Movie night events: follow their status in Discord. Only events the bot
// created (rows in movie_nights) are tracked.
module.exports = (client) => {
  client.on(Events.GuildScheduledEventUpdate, (oldEvent, newEvent) => {
    const night = store.getNight(newEvent.id);
    if (!night) return;
    // Numeric, in case the gateway sends the status as a string
    const status = Number(newEvent.status);
    const oldStatus = oldEvent ? Number(oldEvent.status) : null;
    if (status === oldStatus) return;

    if (status === GuildScheduledEventStatus.Canceled) store.deleteNight(newEvent.id);
    else if (status === GuildScheduledEventStatus.Active) store.startNight(newEvent.id);
    // Rating happens with /movienight rate
    else if (status === GuildScheduledEventStatus.Completed) store.endNight(night);
    // "Watching <movie>" in the bot's status
    presence.update();
  });

  client.on(Events.GuildScheduledEventDelete, (event) => {
    const night = store.getNight(event.id);
    // A deleted event that never ran didn't happen; one that ran stays in the history
    if (night?.status === "scheduled") store.deleteNight(event.id);
  });
};
