const {
  SlashCommandBuilder,
  ContextMenuCommandBuilder,
  ApplicationCommandType,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  LabelBuilder,
  MessageFlags,
  PermissionFlagsBits,
  InteractionContextType,
} = require("discord.js");

const ephemeral = (content) => ({ content, flags: MessageFlags.Ephemeral });

// Open to everyone on purpose: members can rename each other through the bot,
// also people with the same role (Discord itself only lets you rename members
// below your highest role). The bot needs Manage Nicknames and a role above
// everyone it should be able to rename. Admins can limit who sees the command
// under Server Settings → Integrations.

const slashData = new SlashCommandBuilder()
  .setName("nick")
  .setDescription("Change a user's nickname")
  .setContexts(InteractionContextType.Guild)
  .addUserOption((option) =>
    option.setName("user").setDescription("The user whose nickname you want to change").setRequired(true),
  );

const menuData = new ContextMenuCommandBuilder()
  .setName("Change nickname")
  .setType(ApplicationCommandType.User)
  .setContexts(InteractionContextType.Guild);

function buildModal(userId) {
  return new ModalBuilder()
    .setCustomId(`nick:${userId}`)
    .setTitle("Change nickname")
    .setLabelComponents([
      new LabelBuilder().setLabel("New Nickname").setTextInputComponent(
        new TextInputBuilder({
          custom_id: "nickname",
          style: TextInputStyle.Short,
          placeholder: "Enter new nickname (leave empty to remove)",
          required: false,
          max_length: 32,
        }),
      ),
    ]);
}

async function handleModal(interaction, [targetUserId]) {
  const guild = interaction.guild;
  if (!guild.members.me.permissions.has(PermissionFlagsBits.ManageNicknames)) {
    return interaction.reply(ephemeral("I need the **Manage Nicknames** permission to do that."));
  }
  const target = await guild.members.fetch(targetUserId).catch(() => null);
  if (!target) return interaction.reply(ephemeral("That user isn't in this server anymore."));
  // Role hierarchy (and the server owner) decide what the bot may change
  if (target.id !== interaction.client.user.id) {
    if (target.id === guild.ownerId) {
      return interaction.reply(ephemeral("Discord doesn't let bots change the server owner's nickname."));
    }
    if (!target.manageable) {
      return interaction.reply(
        ephemeral(
          `I can't change ${target}'s nickname: their highest role is above mine. ` +
            `An admin can move my role (${guild.members.me.roles.highest}) higher in Server Settings → Roles.`,
        ),
      );
    }
  }

  const previous = target.nickname;
  const nickname = interaction.fields.getTextInputValue("nickname").trim() || null;
  try {
    await target.setNickname(nickname);
  } catch (error) {
    return interaction.reply(ephemeral(`Couldn't change the nickname: ${error.message}`));
  }
  await interaction.reply({
    content: `Changed nickname: ${previous ?? target.user.username} -> ${nickname ?? target.user.username}`,
    allowedMentions: { parse: [] },
  });
}

module.exports = [
  {
    data: slashData,
    modals: { nick: handleModal },
    async execute(interaction) {
      await interaction.showModal(buildModal(interaction.options.getUser("user").id));
    },
  },
  {
    data: menuData,
    async execute(interaction) {
      await interaction.showModal(buildModal(interaction.targetUser.id));
    },
  },
];
