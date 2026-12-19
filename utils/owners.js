const { Team } = require("discord.js");
const { botOwnerIds } = require("../config");

// The bot's owners may change /settings on every server. They're whoever owns
// the application in the developer portal (or its team's members), plus
// BOT_OWNER_IDS from .env.
const owners = new Set(botOwnerIds);

/** Look up the application's owner(s); call once the client is ready */
async function loadOwners(client) {
  try {
    const { owner } = await client.application.fetch();
    if (owner instanceof Team) for (const id of owner.members.keys()) owners.add(id);
    else if (owner) owners.add(owner.id);
  } catch (error) {
    console.error("Couldn't look up the application's owner:", error.message);
  }
  console.log(`Bot owners (may use /settings everywhere): ${owners.size}`);
}

const isBotOwner = (userId) => owners.has(userId);

module.exports = { loadOwners, isBotOwner };
