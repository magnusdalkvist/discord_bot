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
const { recordPlay } = require("../../utils/activity");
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
  .addSubcommand((sub) => sub.setName("favorites").setDescription("Show your favourite sounds"))
  .addSubcommand((sub) =>
    sub
      .setName("favorite")
      .setDescription("Add a sound to your favourites, or remove it")
      .addStringOption((opt) =>
        opt.setName("sound").setDescription("The sound").setRequired(true).setAutocomplete(true),
      ),
  )
  .addSubcommand((sub) => sub.setName("random").setDescription("Play a random sound"))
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

const TITLES = {
  play: "# Soundboard",
  fav: "# Your favourites",
  entrance: "# Select Entrance Sound",
  tts: "# TTS soundboard",
};
const EMPTY = {
  play: "No sounds yet. Add one with `/soundboard upload`.",
  fav: "No favourites yet. Add some with `/soundboard favorite`.",
  entrance: "No sounds yet. Add one with `/soundboard upload`.",
  tts: "Nothing saved yet. Use `/tts say` with `save_as` to save a clip here.",
};

const soundsFor = (guildId, mode, userId) =>
  mode === "fav"
    ? sounds.listFavorites(guildId, userId)
    : sounds.listSounds(guildId, mode === "tts" ? "tts" : "sound");

/**
 * A page of sound buttons.
 * @param {"play"|"fav"|"entrance"|"tts"} mode - fav: the favourites of `userId`; tts: saved TTS clips
 */
function renderPage(guildId, mode, page = 1, userId = null) {
  const all = soundsFor(guildId, mode, userId);
  const totalPages = Math.max(1, Math.ceil(all.length / PER_PAGE));
  page = Math.max(1, Math.min(Number(page) || 1, totalPages));
  const onPage = all.slice((page - 1) * PER_PAGE, page * PER_PAGE);

  const container = new ContainerBuilder().addTextDisplayComponents(
    new TextDisplayBuilder({ content: TITLES[mode] }),
  );
  if (onPage.length === 0) {
    container.addTextDisplayComponents(new TextDisplayBuilder({ content: EMPTY[mode] }));
  } else {
    container.addSeparatorComponents(new SeparatorBuilder({ spacing: SeparatorSpacingSize.Small, divider: false }));
    for (let row = 0; row < ROWS; row++) {
      const buttons = onPage.slice(row * COLUMNS, (row + 1) * COLUMNS).map((sound) =>
        new ButtonBuilder()
          .setCustomId(`sb:${mode === "entrance" ? "entrance" : "play"}:${sound.id}`)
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
  if (mode !== "entrance") {
    pagination.addComponents(
      new ButtonBuilder()
        .setCustomId(`sb:random:${mode}`)
        .setEmoji("🎲")
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(all.length === 0),
    );
  }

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

/**
 * Play a sound in the member's voice channel and log it.
 * @returns {string|null} what went wrong, for the user, or null
 */
function playFor(interaction, sound) {
  const voiceChannel = interaction.member?.voice?.channel;
  if (!voiceChannel) return "You need to be in a voice channel to play sounds!";
  try {
    playSound(voiceChannel, sound.file, true);
  } catch (error) {
    if (error instanceof VoiceError) return error.message;
    throw error;
  }
  recordPlay(
    { guildId: interaction.guildId, userId: interaction.user.id, kind: "sound", sound },
    { label: sound.name, seconds: sound.duration },
  );
  return null;
}

const pickRandom = (list) => list[Math.floor(Math.random() * list.length)];
const MODES = ["play", "fav", "entrance", "tts"];

// Buttons: sb:play:<id>, sb:entrance:<id>, sb:random:<mode>, sb:page:<mode>:<page>:<which>
async function handleButton(interaction, [action, arg, page]) {
  const guildId = interaction.guildId;
  if (action === "page") {
    const mode = MODES.includes(arg) ? arg : "play";
    return interaction.update(renderPage(guildId, mode, page, interaction.user.id));
  }

  // An old soundboard message keeps working after the role is removed, so check again
  if (!(await requireFeature(interaction, "soundboard"))) return;

  if (action === "random") {
    const sound = pickRandom(soundsFor(guildId, ["fav", "tts"].includes(arg) ? arg : "play", interaction.user.id));
    if (!sound) return interaction.reply(ephemeral("There are no sounds to pick from."));
    const problem = playFor(interaction, sound);
    // The name shows in the bot's status; the panel stays as it is
    return problem ? interaction.reply(ephemeral(problem)) : interaction.deferUpdate();
  }

  const sound = sounds.getSound(guildId, arg);
  if (!sound) return interaction.reply(ephemeral("That sound was deleted."));

  if (action === "play") {
    const problem = playFor(interaction, sound);
    // Nothing on the message changes
    return problem ? interaction.reply(ephemeral(problem)) : interaction.deferUpdate();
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
  // /tts soundboard shows the TTS board with the same buttons
  renderPage,
  async autocomplete(interaction) {
    const { guildId, user, member } = interaction;
    const query = interaction.options.getFocused();
    if (interaction.options.getSubcommand() === "favorite") {
      // Favourites first, marked with a star
      const favs = new Set(sounds.listFavorites(guildId, user.id).map((s) => s.id));
      const choices = sounds
        .suggestSounds(guildId, query, () => true)
        .map((c) => ({ ...c, fav: favs.has(Number(c.value)) }))
        .sort((a, b) => b.fav - a.fav)
        .map(({ name, value, fav }) => ({ name: fav ? `⭐ ${name}` : name, value }));
      return interaction.respond(choices);
    }
    const mayDeleteAll = canManage(member);
    await interaction.respond(
      sounds.suggestSounds(guildId, query, (s) => mayDeleteAll || s.uploadedBy === user.id),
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
      case "favorites":
        return interaction.reply(renderPage(interaction.guildId, "fav", 1, interaction.user.id));
      case "favorite": {
        const sound = sounds.getSound(interaction.guildId, interaction.options.getString("sound"));
        if (!sound) return interaction.reply(ephemeral("That sound doesn't exist. Pick one from the list."));
        const added = sounds.toggleFavorite(interaction.guildId, interaction.user.id, sound.id);
        return interaction.reply(
          ephemeral(
            added
              ? `⭐ Added **${sound.name}** to your favourites. See them with \`/soundboard favorites\`.`
              : `Removed **${sound.name}** from your favourites.`,
          ),
        );
      }
      case "random": {
        const sound = pickRandom(sounds.listSounds(interaction.guildId));
        if (!sound) return interaction.reply(ephemeral("No sounds yet. Add one with `/soundboard upload`."));
        const problem = playFor(interaction, sound);
        return interaction.reply(ephemeral(problem ?? `🎲 Playing **${sound.name}**`));
      }
      case "entrance":
        return interaction.reply(renderPage(interaction.guildId, "entrance", 1));
      case "delete":
        return handleDelete(interaction);
    }
  },
};
