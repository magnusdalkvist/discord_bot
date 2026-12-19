const { Events, MessageFlags } = require("discord.js");

// Routes every interaction: commands by name, buttons/selects/modals by the
// prefix of their customId ("prefix:arg:arg"), as registered by the commands.

const reply = async (interaction, content) => {
  const message = { content, flags: MessageFlags.Ephemeral };
  if (interaction.deferred || interaction.replied) await interaction.followUp(message).catch(() => {});
  else await interaction.reply(message).catch(() => {});
};

module.exports = (client, commands) => {
  const byName = new Map();
  const components = new Map();
  const modals = new Map();
  for (const command of commands) {
    byName.set(command.data.name, command);
    for (const [prefix, handler] of Object.entries(command.components || {})) components.set(prefix, handler);
    for (const [prefix, handler] of Object.entries(command.modals || {})) modals.set(prefix, handler);
  }

  client.on(Events.InteractionCreate, async (interaction) => {
    // The bot only works in servers
    if (!interaction.inGuild()) {
      if (interaction.isRepliable()) await reply(interaction, "I only work in servers.");
      return;
    }

    if (interaction.isAutocomplete()) {
      try {
        await byName.get(interaction.commandName)?.autocomplete?.(interaction);
      } catch (error) {
        console.error(`Autocomplete error for /${interaction.commandName}:`, error);
      }
      return;
    }

    let handler;
    let args = [];
    let label;
    if (interaction.isCommand()) {
      const command = byName.get(interaction.commandName);
      handler = command && ((i) => command.execute(i));
      label = `/${interaction.commandName}`;
    } else if (interaction.isMessageComponent() || interaction.isModalSubmit()) {
      const [prefix, ...rest] = interaction.customId.split(":");
      handler = (interaction.isModalSubmit() ? modals : components).get(prefix);
      args = rest;
      label = interaction.customId;
      if (!handler) {
        // Buttons on messages from before an update
        await reply(interaction, "This message is outdated. Run the command again.");
        return;
      }
    }
    if (!handler) return;

    try {
      await handler(interaction, args);
    } catch (error) {
      console.error(`Error handling ${label}:`, error);
      await reply(interaction, "Something went wrong. Try again.");
    }
  });
};
