const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { Readable } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const {
  SlashCommandBuilder,
  InteractionContextType,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  FileUploadBuilder,
  LabelBuilder,
  ContainerBuilder,
  ButtonBuilder,
  MessageFlags,
  ButtonStyle,
  ActionRowBuilder,
  TextDisplayBuilder,
  SeparatorBuilder,
  SeparatorSpacingSize,
  StringSelectMenuBuilder,
  StringSelectMenuOptionBuilder,
  PermissionFlagsBits,
} = require("discord.js");
const { requireFeature, hasPermission } = require("../../utils/featureRoles");
const { playSound, VoiceError } = require("../../utils/voiceManager");
const { setEntranceSound } = require("../../utils/entranceSounds");
const sounds = require("../../utils/sounds");
const { soundMaxMb, soundMaxSeconds } = require("../../config");

const ROWS = 3;
const COLUMNS = 3;
const PER_PAGE = ROWS * COLUMNS;
const ephemeral = (content) => ({ content, flags: MessageFlags.Ephemeral });

const data = new SlashCommandBuilder()
  .setName("soundboard")
  .setDescription("Soundboard commands")
  .setContexts(InteractionContextType.Guild)
  .addSubcommand((sub) => sub.setName("show").setDescription("Show the soundboard"))
  .addSubcommand((sub) => sub.setName("upload").setDescription("Upload a sound"))
  .addSubcommand((sub) => sub.setName("entrance").setDescription("Pick a sound to play when you join voice"))
  .addSubcommand((sub) =>
    sub
      .setName("delete")
      .setDescription("Delete a sound (your own, or any if you can manage the server)")
      .addStringOption((opt) =>
        opt.setName("sound").setDescription("The sound to delete").setRequired(true).setAutocomplete(true),
      ),
  );

const canManage = (member) => hasPermission(member, PermissionFlagsBits.ManageGuild);

/**
 * A page of sound buttons.
 * @param {"play"|"entrance"} mode
 */
function renderPage(guildId, mode, page = 1) {
  const all = sounds.listSounds(guildId);
  const totalPages = Math.max(1, Math.ceil(all.length / PER_PAGE));
  page = Math.max(1, Math.min(Number(page) || 1, totalPages));
  const onPage = all.slice((page - 1) * PER_PAGE, page * PER_PAGE);

  const container = new ContainerBuilder().addTextDisplayComponents(
    new TextDisplayBuilder({ content: mode === "play" ? "# Soundboard" : "# Select Entrance Sound" }),
  );
  if (onPage.length === 0) {
    container.addTextDisplayComponents(
      new TextDisplayBuilder({ content: "No sounds yet. Add one with `/soundboard upload`." }),
    );
  } else {
    container.addSeparatorComponents(new SeparatorBuilder({ spacing: SeparatorSpacingSize.Small, divider: false }));
    for (let row = 0; row < ROWS; row++) {
      const buttons = onPage.slice(row * COLUMNS, (row + 1) * COLUMNS).map((sound) =>
        new ButtonBuilder()
          .setCustomId(`sb:${mode}:${sound.id}`)
          .setLabel(sound.name)
          .setStyle(ButtonStyle.Secondary),
      );
      if (buttons.length) container.addActionRowComponents(new ActionRowBuilder().addComponents(buttons));
    }
  }

  // The page number button refreshes the page
  const pageButton = (target, label, suffix, disabled) =>
    new ButtonBuilder()
      .setCustomId(`sb:page:${mode}:${target}:${suffix}`)
      .setLabel(label)
      .setStyle(suffix === "now" ? ButtonStyle.Success : disabled ? ButtonStyle.Secondary : ButtonStyle.Primary)
      .setDisabled(disabled);
  const pagination = new ActionRowBuilder().addComponents(
    pageButton(page - 1, "←", "prev", page === 1),
    pageButton(page, `${page} / ${totalPages}`, "now", false),
    pageButton(page + 1, "→", "next", page === totalPages),
  );

  return { components: [container, pagination], flags: [MessageFlags.IsComponentsV2, MessageFlags.Ephemeral] };
}

function uploadModal() {
  return new ModalBuilder()
    .setCustomId("sbupload")
    .setTitle("Upload Sound")
    .setLabelComponents([
      new LabelBuilder().setLabel("Sound Name").setTextInputComponent(
        new TextInputBuilder({
          custom_id: "sound_name",
          style: TextInputStyle.Short,
          placeholder: "Enter a name for the sound",
          required: true,
          max_length: sounds.MAX_NAME_LENGTH,
        }),
      ),
      new LabelBuilder()
        .setLabel("Sound File")
        .setDescription(`Audio or video, max ${soundMaxMb} MB. Longer than ${soundMaxSeconds}s gets cut.`)
        .setFileUploadComponent(
          new FileUploadBuilder({ custom_id: "sound_file", min_values: 1, max_values: 1 }).setRequired(),
        ),
      new LabelBuilder().setLabel("Set as entrance").setStringSelectMenuComponent(
        new StringSelectMenuBuilder()
          .setCustomId("set_as_entrance")
          .setPlaceholder("Select an option")
          .addOptions([
            new StringSelectMenuOptionBuilder().setLabel("No").setValue("no").setDefault(true),
            new StringSelectMenuOptionBuilder().setLabel("Yes").setValue("yes"),
          ]),
      ),
    ]);
}

// Download an attachment to a temp file, refusing anything over the size limit
async function download(url, maxBytes) {
  const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!res.ok || !res.body) throw new Error(`Download failed (${res.status})`);
  if (Number(res.headers.get("content-length")) > maxBytes) throw new RangeError("too large");
  fs.mkdirSync(sounds.TMP_DIR, { recursive: true });
  const file = path.join(sounds.TMP_DIR, `${crypto.randomUUID()}.upload`);
  let size = 0;
  try {
    await pipeline(
      Readable.fromWeb(res.body),
      async function* limit(source) {
        for await (const chunk of source) {
          size += chunk.length;
          if (size > maxBytes) throw new RangeError("too large");
          yield chunk;
        }
      },
      fs.createWriteStream(file),
    );
  } catch (error) {
    fs.rmSync(file, { force: true });
    throw error;
  }
  return file;
}

async function handleUpload(interaction) {
  if (!(await requireFeature(interaction, "soundboard"))) return;
  const guildId = interaction.guildId;
  const name = interaction.fields.getTextInputValue("sound_name").trim();
  const attachment = [...interaction.fields.getUploadedFiles("sound_file").values()][0];
  const setAsEntrance = interaction.fields.getStringSelectValues?.("set_as_entrance")?.[0] === "yes";

  const problem = sounds.validateSoundName(guildId, name) || sounds.checkLimit(guildId);
  if (problem) return interaction.reply(ephemeral(problem));
  const maxBytes = soundMaxMb * 1024 * 1024;
  if (!attachment) return interaction.reply(ephemeral("Attach a sound file."));
  if (attachment.size > maxBytes) {
    return interaction.reply(ephemeral(`That file is too big: max ${soundMaxMb} MB.`));
  }

  // Converting can take longer than Discord's 3 seconds
  await interaction.deferReply();
  let file;
  try {
    file = await download(attachment.url, maxBytes);
  } catch (error) {
    if (error instanceof RangeError) return interaction.editReply(`That file is too big: max ${soundMaxMb} MB.`);
    console.error("Error downloading sound:", error);
    return interaction.editReply("Couldn't download the file. Try again.");
  }

  let result;
  try {
    result = await sounds.addSoundFromAudio(guildId, name, file, { uploadedBy: interaction.user.id });
  } catch (error) {
    if (error.code === "SQLITE_CONSTRAINT_UNIQUE") {
      return interaction.editReply(`There's already a sound called "${name}".`);
    }
    console.error("Error converting sound:", error.message);
    return interaction.editReply("Couldn't read that file. Upload an audio or video file.");
  } finally {
    fs.rmSync(file, { force: true });
  }

  let message = `Uploaded sound: "${result.sound.name}"`;
  if (result.trimmed) message += ` (cut to ${soundMaxSeconds}s)`;
  if (setAsEntrance) {
    setEntranceSound(guildId, interaction.user.id, result.sound.id);
    message += " and set it as your entrance sound!";
  }
  await interaction.editReply(message);
}

async function handleDelete(interaction) {
  const sound = sounds.getSound(interaction.guildId, interaction.options.getString("sound"));
  if (!sound) return interaction.reply(ephemeral("That sound doesn't exist. Pick one from the list."));
  if (sound.uploadedBy !== interaction.user.id && !canManage(interaction.member)) {
    return interaction.reply(ephemeral("You can only delete sounds you uploaded."));
  }
  sounds.deleteSound(interaction.guildId, sound.id);
  await interaction.reply(ephemeral(`🗑️ Deleted "${sound.name}".`));
}

// Buttons: sb:play:<id>, sb:entrance:<id>, sb:page:<mode>:<page>:<which>
async function handleButton(interaction, [action, arg, page]) {
  const guildId = interaction.guildId;
  if (action === "page") {
    return interaction.update(renderPage(guildId, arg === "entrance" ? "entrance" : "play", page));
  }

  // An old soundboard message keeps working after the role is removed, so check again
  if (!(await requireFeature(interaction, "soundboard"))) return;
  const sound = sounds.getSound(guildId, arg);
  if (!sound) return interaction.reply(ephemeral("That sound was deleted."));

  if (action === "play") {
    const voiceChannel = interaction.member?.voice?.channel;
    if (!voiceChannel) return interaction.reply(ephemeral("You need to be in a voice channel to play sounds!"));
    try {
      playSound(voiceChannel, sound.file, true);
    } catch (error) {
      if (error instanceof VoiceError) return interaction.reply(ephemeral(error.message));
      throw error;
    }
    // Nothing on the message changes
    return interaction.deferUpdate();
  }

  if (action === "entrance") {
    setEntranceSound(guildId, interaction.user.id, sound.id);
    return interaction.update({
      components: [new TextDisplayBuilder({ content: `✅ Entrance sound set to: **${sound.name}**` })],
    });
  }
}

module.exports = {
  data,
  async autocomplete(interaction) {
    const { guildId, user, member } = interaction;
    const mayDeleteAll = canManage(member);
    await interaction.respond(
      sounds.suggestSounds(guildId, interaction.options.getFocused(), (s) => mayDeleteAll || s.uploadedBy === user.id),
    );
  },
  components: { sb: handleButton },
  modals: { sbupload: handleUpload },
  async execute(interaction) {
    if (!(await requireFeature(interaction, "soundboard"))) return;
    switch (interaction.options.getSubcommand()) {
      case "upload":
        if (sounds.checkLimit(interaction.guildId)) return interaction.reply(ephemeral(sounds.checkLimit(interaction.guildId)));
        return interaction.showModal(uploadModal());
      case "show":
        return interaction.reply(renderPage(interaction.guildId, "play", 1));
      case "entrance":
        return interaction.reply(renderPage(interaction.guildId, "entrance", 1));
      case "delete":
        return handleDelete(interaction);
    }
  },
};
