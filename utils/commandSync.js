const { devGuildId } = require("../config");

// Some commands only show up in Discord once they make sense, like /wrapped
// once a server has a Wrapped. Such a command has available(); the bot checks
// it at startup and every few hours, and adds or removes the command with
// Discord. deploy-commands.js uses the same check.

const CHECK_MS = 6 * 60 * 60 * 1000;

const isAvailable = (command) => !command.available || command.available();

async function syncOptionalCommands(client, commands) {
  const optional = commands.filter((c) => c.available);
  if (!optional.length) return;
  // Same place deploy-commands.js registers them
  const manager = devGuildId ? (await client.guilds.fetch(devGuildId)).commands : client.application.commands;
  const registered = await manager.fetch();
  for (const command of optional) {
    const name = command.data.name;
    const existing = registered.find((c) => c.name === name);
    if (command.available() && !existing) {
      await manager.create(command.data.toJSON());
      console.log(`Registered /${name}: it's available now`);
    } else if (!command.available() && existing) {
      await existing.delete();
      console.log(`Removed /${name}: it isn't available`);
    }
  }
}

function startCommandSync(client, commands) {
  const run = () =>
    syncOptionalCommands(client, commands).catch((error) => console.error("Error syncing optional commands:", error));
  run();
  setInterval(run, CHECK_MS).unref();
}

module.exports = { isAvailable, startCommandSync };
