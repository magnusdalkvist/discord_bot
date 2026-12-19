// Registers the slash commands with Discord. Run it after adding or changing
// commands:  npm run deploy           (all servers; can take a minute to show up)
// With DEV_GUILD_ID set, they're registered in that one server only (instantly).
// --dry-run only checks that every command builds.
const { REST, Routes } = require("discord.js");
const { token, clientId, devGuildId } = require("./config");
const { loadCommands } = require("./utils/loadCommands");

const body = loadCommands().map((command) => command.data.toJSON());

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
  const data = await rest.put(route, { body });
  console.log(`Registered ${data.length} commands ${devGuildId ? `in server ${devGuildId}` : "globally"}.`);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
