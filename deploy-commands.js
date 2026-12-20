// Registers the slash commands with Discord. Run it after adding or changing
// commands:  npm run deploy           (all servers; can take a minute to show up)
// With DEV_GUILD_ID set, they're registered in that one server only (instantly).
// --dry-run only checks that every command builds.
const { REST, Routes } = require("discord.js");
const { token, clientId, devGuildId } = require("./config");
const { loadCommands } = require("./utils/loadCommands");
const { isAvailable } = require("./utils/commandSync");

// Commands that aren't available yet (like /wrapped) are left out; the bot adds
// them itself once they are
const body = loadCommands()
  .filter(isAvailable)
  .map((command) => command.data.toJSON());

if (process.argv.includes("--dry-run")) {
  console.log(`${body.length} commands build fine: ${body.map((c) => c.name).join(", ")}`);
  process.exit(0);
}

if (!token || !clientId) {
  console.error("Set TOKEN and CLIENT_ID in .env first.");
  process.exit(1);
}

(async () => {
  const rest = new REST().setToken(token);
  const route = devGuildId
    ? Routes.applicationGuildCommands(clientId, devGuildId)
    : Routes.applicationCommands(clientId);
  // An app with Activities turned on gets an Entry Point command from Discord
  // (the Launch button in a call's Activity shelf). Registering replaces every
  // command, so keep that one
  if (!devGuildId) {
    const current = await rest.get(route);
    for (const command of current) {
      if (command.type === 4 && !body.some((c) => c.name === command.name)) {
        const { name, description, type, handler, contexts, integration_types: integrationTypes } = command;
        body.push({ name, description, type, handler, contexts, integration_types: integrationTypes });
      }
    }
  }
  const data = await rest.put(route, { body });
  console.log(`Registered ${data.length} commands ${devGuildId ? `in server ${devGuildId}` : "globally"}.`);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
