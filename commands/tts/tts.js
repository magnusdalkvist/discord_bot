const {
  SlashCommandBuilder,
  InteractionContextType,
  EmbedBuilder,
  MessageFlags,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ModalBuilder,
  LabelBuilder,
  TextInputBuilder,
  TextInputStyle,
  PermissionFlagsBits,
} = require("discord.js");
const { requireFeature, hasPermission } = require("../../utils/featureRoles");
const sounds = require("../../utils/sounds");
const freesound = require("../../utils/freesound");
const { cleanText, renderTemplate, checkCooldown, generateSequence } = require("../../utils/tts");
const { renderPage } = require("../soundboard/soundboard");
const {
  resolveVoices,
  generateAndPlay,
  generationProblem,
  recordTts,
  replayRow,
  handleReplay,
} = require("../../utils/ttsPlayback");
const { parseVoiceTags, generateScriptAudio, sfxCredits, MAX_SCRIPT_LENGTH } = require("../../utils/ttsScript");
const {
  setEntranceTts,
  clearEntrance,
  setLeaveTts,
  removeLeaveTts,
  getEntranceTts,
  getLeaveTts,
} = require("../../utils/entranceSounds");
const {
  getVoices,
  VOICE_ID_RE,
  addVoice,
  removeVoice,
  validateVoiceName,
  fetchFishVoice,
  resolveVoiceInput,
  suggestVoices,
  getUserVoice,
  setUserVoice,
  voiceName,
} = require("../../utils/ttsVoices");

// /tts say, entrance and leave text, including [voice] tags
const MAX_SAY_LENGTH = MAX_SCRIPT_LENGTH;

const data = new SlashCommandBuilder()
  .setName("tts")
  .setDescription("Text-to-speech in voice chat")
  .setContexts(InteractionContextType.Guild)
  .addSubcommand((sub) =>
    sub
      .setName("say")
      .setDescription("Make the bot say something in your voice channel")
      .addStringOption((opt) =>
        opt
          .setName("text")
          .setDescription("Switch voices with [name], pause with [2s]: [narrator] hey [2s] [robot] beep boop")
          .setRequired(true)
          .setMaxLength(MAX_SAY_LENGTH),
      )
      .addStringOption((opt) =>
        opt
          .setName("voice")
          .setDescription("Starting voice: pick one or paste a Fish voice id (defaults to your /tts voice)")
          .setAutocomplete(true),
      )
      .addStringOption((opt) =>
        opt
          .setName("save_as")
          .setDescription("Save it to the TTS soundboard under this name instead of playing it")
          .setMaxLength(sounds.MAX_NAME_LENGTH),
      ),
  )
  .addSubcommand((sub) =>
    sub
      .setName("voice")
      .setDescription("Pick your voice for /tts say, entrance greeting and leave message")
      .addStringOption((opt) =>
        opt
          .setName("voice")
          .setDescription("Pick one or paste a Fish voice id")
          .setRequired(true)
          .setAutocomplete(true),
      ),
  )
  .addSubcommand((sub) => sub.setName("soundboard").setDescription("Show the clips saved with /tts say save_as"))
  .addSubcommand((sub) =>
    sub
      .setName("delete")
      .setDescription("Delete a saved TTS clip (your own, or any if you can manage the server)")
      .addStringOption((opt) =>
        opt.setName("clip").setDescription("The clip to delete").setRequired(true).setAutocomplete(true),
      ),
  )
  .addSubcommand((sub) => sub.setName("voices").setDescription("List the available voices"))
  .addSubcommand((sub) =>
    sub.setName("add").setDescription("Add a Fish Audio voice to the voice list"),
  )
  .addSubcommand((sub) =>
    sub
      .setName("remove-voice")
      .setDescription("Remove a voice from the list (one you added, or any if you can manage the server)")
      .addStringOption((opt) =>
        opt.setName("voice").setDescription("The voice to remove").setRequired(true).setAutocomplete(true),
      ),
  )
  .addSubcommand((sub) =>
    sub
      .setName("entrance")
      .setDescription("Set a spoken greeting as your entrance (replaces your entrance sound)")
      .addStringOption((opt) =>
        opt
          .setName("text")
          .setDescription("{name} = your name. Same tags as /tts say: [narrator] {name} is here [1s] [fart]")
          .setRequired(true)
          .setMaxLength(MAX_SAY_LENGTH),
      )
      .addStringOption((opt) =>
        opt
          .setName("voice")
          .setDescription("Starting voice: pick one or paste a Fish voice id (defaults to your /tts voice)")
          .setAutocomplete(true),
      ),
  )
  .addSubcommand((sub) =>
    sub
      .setName("leave")
      .setDescription("Set a spoken message played when you leave voice")
      .addStringOption((opt) =>
        opt
          .setName("text")
          .setDescription("{name} = your name. Same tags as /tts say: [narrator] {name} rage quit [2s] [robot] bye")
          .setRequired(true)
          .setMaxLength(MAX_SAY_LENGTH),
      )
      .addStringOption((opt) =>
        opt
          .setName("voice")
          .setDescription("Starting voice: pick one or paste a Fish voice id (defaults to your /tts voice)")
          .setAutocomplete(true),
      ),
  )
  .addSubcommand((sub) =>
    sub
      .setName("clear")
      .setDescription("Remove your entrance or leave message")
      .addStringOption((opt) =>
        opt
          .setName("which")
          .setDescription("What to remove")
          .setRequired(true)
          .addChoices(
            { name: "Entrance (sound or greeting)", value: "entrance" },
            { name: "Leave message", value: "leave" },
          ),
      ),
  );

const ephemeral = (content) => ({ content, flags: MessageFlags.Ephemeral });
const canManage = (member) => hasPermission(member, PermissionFlagsBits.ManageGuild);

// save_as: make the clip and put it on the TTS soundboard without playing it
async function saveClip(interaction, parsed, saveAs) {
  await interaction.deferReply();
  let audioPath;
  try {
    audioPath = await generateSequence(parsed.parts, { maxLength: MAX_SAY_LENGTH + 100 });
  } catch (error) {
    await interaction.editReply(generationProblem(error));
    return;
  }

  let sound;
  try {
    sound = await sounds.addSoundFromOpus(interaction.guildId, saveAs, audioPath, {
      uploadedBy: interaction.user.id,
      board: "tts",
    });
  } catch (error) {
    if (error.code === "SQLITE_CONSTRAINT_UNIQUE") {
      await interaction.editReply(`A sound called "${saveAs}" was just added. Pick another name.`);
      return;
    }
    console.error("Error saving TTS clip:", error);
    await interaction.editReply("Made the clip but couldn't save it.");
    return;
  }

  // Same button as on the soundboard: plays it in the clicker's voice channel
  const play = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`sb:play:${sound.id}`).setLabel("Play").setEmoji("▶️").setStyle(ButtonStyle.Secondary),
  );
  await interaction.editReply({
    content: (
      `${parsed.transcript}\n💾 Saved to the TTS soundboard as **${sound.name}** (\`/tts soundboard\`)` +
      sfxCredits(parsed.parts)
    ).slice(0, 2000),
    components: [play],
    allowedMentions: { parse: [] },
  });
}

async function handleSay(interaction) {
  const saveAs = interaction.options.getString("save_as")?.trim();
  const voiceChannel = interaction.member?.voice?.channel;
  // Saving doesn't play anything, so it works outside voice too
  if (!voiceChannel && !saveAs) {
    await interaction.reply(ephemeral("You need to be in a voice channel to use TTS."));
    return;
  }

  const rawText = renderTemplate(
    cleanText(interaction.options.getString("text"), interaction.guild),
    interaction.member,
  );
  const voiceInput = interaction.options.getString("voice");

  const startVoice = await resolveVoices(interaction, voiceInput, rawText);
  if (startVoice === null) return;

  const parsed = parseVoiceTags(rawText, startVoice, { guildId: interaction.guildId });
  if (parsed.error) {
    console.warn(`/tts say rejected (${parsed.error}):`, JSON.stringify(interaction.options.getString("text")));
    await interaction.reply(ephemeral(parsed.error));
    return;
  }

  const saveProblem =
    saveAs && (sounds.validateSoundName(interaction.guildId, saveAs) || sounds.checkLimit(interaction.guildId, "tts"));
  if (saveProblem) {
    await interaction.reply(ephemeral(saveProblem));
    return;
  }

  const wait = checkCooldown(interaction.user.id);
  if (wait > 0) {
    await interaction.reply(ephemeral(`Slow down! You can use TTS again in ${wait}s.`));
    return;
  }

  if (saveAs) return saveClip(interaction, parsed, saveAs);

  await interaction.deferReply();
  const audioPath = await generateAndPlay(interaction, voiceChannel, parsed.parts, {
    maxLength: MAX_SAY_LENGTH + 100,
  });
  if (!audioPath) return;

  const playId = recordTts(interaction, { startVoice, text: rawText, audioPath, parts: parsed.parts });
  await interaction.editReply({
    content: (parsed.transcript + sfxCredits(parsed.parts)).slice(0, 2000),
    components: replayRow(playId),
    allowedMentions: { parse: [] },
  });
}

// Pre-generate a user's greeting/leave clips in their current voice
function warmUserClips(guildId, member) {
  for (const template of [getEntranceTts(guildId, member.user.id), getLeaveTts(guildId, member.user.id)]) {
    if (!template) continue;
    generateScriptAudio(template, member, guildId).catch((error) =>
      console.error("TTS pre-generation error:", error),
    );
  }
}

async function handleVoice(interaction) {
  const choice = interaction.options.getString("voice");
  let voiceId = null;
  if (choice !== "default") {
    let voice;
    try {
      voice = await resolveVoiceInput(interaction.guildId, choice);
    } catch (error) {
      console.error("Voice lookup error:", error);
      await interaction.reply(ephemeral("Couldn't look up that voice on Fish right now. Try again."));
      return;
    }
    if (!voice) {
      await interaction.reply(
        ephemeral(`Unknown voice "${choice}". Pick one from the list or paste a Fish voice id.`),
      );
      return;
    }
    voiceId = voice.id;
  }
  setUserVoice(interaction.guild.id, interaction.user.id, voiceId);

  const name = voiceId ? voiceName(voiceId, interaction.guildId) : "the server default";
  await interaction.reply(
    ephemeral(`✅ Your TTS voice is now **${name}**. It's used for /tts say, your greeting and leave message.`),
  );
  warmUserClips(interaction.guild.id, interaction.member);
}

async function handleVoices(interaction) {
  const current = voiceName(getUserVoice(interaction.guildId, interaction.user.id), interaction.guildId);
  const voices = getVoices(interaction.guildId);

  const voiceList = new EmbedBuilder()
    .setColor(0x5865f2)
    .setTitle("🎙️ TTS voices")
    .setDescription(
      `Your voice: **${current}** · change it with \`/tts voice\`\n\n` +
        (voices.map((v) => `\`${v.name}\``).join(" · ") || "No voices yet. Add one with `/tts add`.").slice(0, 3800),
    )
    .setFooter({ text: "Add more with /tts add · any Fish voice id works too: [e1768b64…]" });

  const tags = new EmbedBuilder()
    .setColor(0xeb459e)
    .setTitle("🏷️ Tags for /tts say, entrance and leave")
    .setDescription(
      "**Example**\n`[narrator] [excited] Hey guys! [2s] [robot] [sarcastic] Oh great, it's {name}. [laughing] ha ha`",
    )
    .addFields(
      {
        name: "🔀 Switch voice",
        value: "`[narrator] hey [robot] beep boop`\nUse the names from the list above. A unique first word works too.",
      },
      {
        name: "⏸️ Pauses and sounds",
        value:
          "`[2s]` exact pause (max 10s) · `[break]` `[long-break]` natural pause\n" +
          "`[fart]` plays a soundboard sound by name",
      },
      {
        name: "🎭 Emotion: put it at the start of the sentence",
        value:
          "`[happy]` `[sad]` `[angry]` `[excited]` `[sarcastic]` `[nervous]` `[confused]` " +
          "`[proud]` `[disgusted]` `[bored]` `[scared]` `[hopeful]` `[nostalgic]` `[hysterical]`\n" +
          "Stronger or weaker: `[slightly sad]` `[very excited]` `[furious]` `[terrified]`",
      },
      {
        name: "📢 Tone",
        value:
          "`[shouting]` `[screaming]` `[whispering]` `[soft tone]` `[in a hurry tone]`\n" +
          "Stress a word: `This is [emphasis] really important`",
      },
      {
        name: "😂 Sound effects: write the sound after the tag",
        value:
          "`[laughing] ha ha` `[chuckling] heh` `[sighing] sigh` `[groaning] ugh` " +
          "`[clear throat] ahem` `[gasping]` `[sobbing]` `[yawning]` `[snoring]`\n" +
          "Background: `[audience laughing]` `[crowd laughing]`",
      },
      {
        name: "✍️ Your own words",
        value:
          "Any description works: `[whispers sweetly]` `[laughing nervously]`\n" +
          "Combine up to 3: `[angry][shouting] Get out!`",
      },
      {
        name: "🤫 Change just a few words",
        value:
          "`I'm fine. <whisper>Go on without me.</whisper>`\n" +
          "Also `<emphasis>` `<soft>` `<fast>` `<slow>` `<stress>` `<forceful>`",
      },
      {
        name: "🔁 Keep a cue through pauses",
        value: "`[singing] la [2s] la [/singing]`",
      },
      {
        name: "🎚️ Play things at the same time",
        value:
          "`[layer] [clapping] clap clap [+] [moaning] ahh ahh [/layer]`\n" +
          "Any number of tracks; each can have its own voice or soundboard sound\n" +
          "`[stop]` at the end of a track cuts everything off when that track gets there: " +
          "`[layer] [long song] [+] [cartman] that's enough [stop] [/layer]`. " +
          "`[stop 20s]` cuts it off 20 seconds in",
      },
      ...(freesound.enabled()
        ? [
            {
              name: "🔊 Sound effects from Freesound",
              value:
                "`[sfx dog bark]` plays the best match from freesound.org, without adding it to the soundboard. " +
                "Find a specific one with `/sfx` and use its number: `[sfx 12345]`",
            },
          ]
        : []),
      {
        name: "🔉 Volume",
        value:
          "`[volume 0.3]` makes everything after it quieter, until `[/volume]`. " +
          "In a layer, each track has its own: `[layer] [volume 0.2] [rain] [+] hello [/layer]`",
      },
      {
        name: "🔂 Repeat",
        value:
          "`[repeat 3] [fart] [0.5s] [/repeat]`\n" +
          "Up to 20 times. What's inside only counts once towards the pause and sound limits",
      },
    )
    .setFooter({ text: "{name} = your name" });

  await interaction.reply({ embeds: [voiceList, tags], flags: MessageFlags.Ephemeral });
}

async function handleTemplate(interaction, kind) {
  let template = cleanText(interaction.options.getString("text"), interaction.guild);
  if (!template) {
    await interaction.reply(ephemeral("There's nothing to say."));
    return;
  }

  const guildId = interaction.guild.id;
  const userId = interaction.user.id;
  const voiceInput = interaction.options.getString("voice");

  const startVoice = await resolveVoices(interaction, voiceInput, template);
  if (startVoice === null) return;
  // A picked voice is pinned into the message; otherwise it follows your /tts voice
  if (voiceInput) template = `[${startVoice}] ${template}`;

  // Validate now (with your current name) so errors show up here, not on join/leave
  const parsed = parseVoiceTags(renderTemplate(template, interaction.member), startVoice, { guildId });
  if (parsed.error) {
    await interaction.reply(ephemeral(parsed.error));
    return;
  }

  if (kind === "entrance") {
    setEntranceTts(guildId, userId, template);
  } else {
    setLeaveTts(guildId, userId, template);
  }

  const label = kind === "entrance" ? "Entrance greeting" : "Leave message";
  const note = kind === "entrance" ? "\n(This replaces your entrance sound.)" : "";
  await interaction.reply(ephemeral(`✅ ${label} set:\n${parsed.transcript}${note}`.slice(0, 2000)));

  // Warm the cache so the first join/leave plays without delay
  warmUserClips(guildId, interaction.member);
}

async function handleClear(interaction) {
  const which = interaction.options.getString("which");
  const guildId = interaction.guild.id;
  const userId = interaction.user.id;

  if (which === "entrance") {
    clearEntrance(guildId, userId);
  } else {
    removeLeaveTts(guildId, userId);
  }

  await interaction.reply(
    ephemeral(which === "entrance" ? "✅ Entrance removed." : "✅ Leave message removed."),
  );
}

const ADD_VOICE_MODAL_ID = "ttsaddvoice";

async function showAddVoiceModal(interaction) {
  const modal = new ModalBuilder()
    .setCustomId(ADD_VOICE_MODAL_ID)
    .setTitle("Add a TTS voice")
    .setLabelComponents([
      new LabelBuilder()
        .setLabel("Fish voice id")
        .setDescription("The 32-character id from the voice's fish.audio URL")
        .setTextInputComponent(
          new TextInputBuilder({
            custom_id: "voice_id",
            style: TextInputStyle.Short,
            placeholder: "e.g. 12b3566bed4d40838a2b2a3f4dbcd62f",
            required: true,
            min_length: 32,
            max_length: 200,
          }),
        ),
      new LabelBuilder()
        .setLabel("Name (optional)")
        .setDescription("Used in tags like [name]. Leave empty to use the name on Fish")
        .setTextInputComponent(
          new TextInputBuilder({
            custom_id: "voice_name",
            style: TextInputStyle.Short,
            required: false,
            max_length: 40,
          }),
        ),
    ]);
  await interaction.showModal(modal);
}

async function handleAddVoiceModal(interaction) {
  // Accept a bare id or a pasted fish.audio URL
  const rawId = interaction.fields.getTextInputValue("voice_id").trim();
  const id = (rawId.match(/[0-9a-f]{32}/i)?.[0] || rawId).toLowerCase();
  let name = interaction.fields.getTextInputValue("voice_name")?.trim() || "";

  if (!VOICE_ID_RE.test(id)) {
    await interaction.reply(ephemeral("That doesn't look like a Fish voice id (32 letters/numbers)."));
    return;
  }
  const guildId = interaction.guildId;
  const existing = getVoices(guildId).find((v) => v.id === id);
  if (existing) {
    await interaction.reply(ephemeral(`That voice is already on the list as **${existing.name}**.`));
    return;
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  let fish;
  try {
    fish = await fetchFishVoice(id, 10_000);
  } catch (error) {
    console.error("Voice lookup error:", error);
    await interaction.editReply("Couldn't reach Fish to check that voice. Try again.");
    return;
  }
  if (!fish) {
    await interaction.editReply(`Fish doesn't know the voice id \`${id}\`.`);
    return;
  }

  if (!name) name = fish.title.replace(/[\[\]<>\/]/g, "").replace(/\s+/g, " ").trim().slice(0, 40);
  const problem = validateVoiceName(guildId, name);
  if (problem) {
    const hint = interaction.fields.getTextInputValue("voice_name")?.trim()
      ? ""
      : `\n(Fish calls it "${fish.title}". Run /tts add again and type a name.)`;
    await interaction.editReply(`${problem}${hint}`);
    return;
  }
  // The modal can be submitted twice in a row; re-check after the await
  if (getVoices(guildId).some((v) => v.id === id)) {
    await interaction.editReply("That voice was just added.");
    return;
  }

  try {
    addVoice(guildId, name, id, interaction.user.id);
  } catch (error) {
    console.error("Error saving voice list:", error);
    await interaction.editReply("Couldn't save the voice list.");
    return;
  }

  const tag = name.toLowerCase();
  const soundClash = Boolean(sounds.findSoundByName(guildId, name));
  await interaction.editReply(
    `✅ Added **${name}**. Use it with \`[${tag}]\` or pick it in the voice options.` +
      (soundClash ? `\n⚠️ A soundboard sound has the same name. \`[${tag}]\` now switches to this voice instead of playing the sound.` : ""),
  );
}

async function handleDeleteClip(interaction) {
  const clip = sounds.getSound(interaction.guildId, interaction.options.getString("clip"));
  if (clip?.board !== "tts") return interaction.reply(ephemeral("That clip doesn't exist. Pick one from the list."));
  if (clip.uploadedBy !== interaction.user.id && !canManage(interaction.member)) {
    return interaction.reply(ephemeral("You can only delete clips you saved."));
  }
  sounds.deleteSound(interaction.guildId, clip.id);
  await interaction.reply(ephemeral(`🗑️ Deleted "${clip.name}" from the TTS soundboard.`));
}

async function handleRemoveVoice(interaction) {
  const guildId = interaction.guildId;
  const input = interaction.options.getString("voice");
  const voice = getVoices(guildId).find((v) => v.id === input.toLowerCase()) ?? null;
  if (!voice) return interaction.reply(ephemeral("That voice isn't on the list. Pick one from the suggestions."));
  if (voice.addedBy !== interaction.user.id && !canManage(interaction.member)) {
    return interaction.reply(ephemeral("You can only remove voices you added."));
  }
  removeVoice(guildId, voice.id);
  await interaction.reply(ephemeral(`🗑️ Removed **${voice.name}** from the voice list.`));
}

module.exports = {
  data,
  async autocomplete(interaction) {
    const focused = interaction.options.getFocused(true);
    if (focused.name === "clip") {
      const mayDeleteAll = canManage(interaction.member);
      return interaction.respond(
        sounds.suggestSounds(
          interaction.guildId,
          focused.value,
          (s) => mayDeleteAll || s.uploadedBy === interaction.user.id,
          "tts",
        ),
      );
    }
    if (focused.name !== "voice") return interaction.respond([]);
    const sub = interaction.options.getSubcommand();
    if (sub === "remove-voice") {
      const mayRemoveAll = canManage(interaction.member);
      const q = focused.value.toLowerCase();
      return interaction.respond(
        getVoices(interaction.guildId)
          .filter((v) => (mayRemoveAll || v.addedBy === interaction.user.id) && v.name.toLowerCase().includes(q))
          .slice(0, 25)
          .map((v) => ({ name: v.name, value: v.id })),
      );
    }
    await interaction.respond(suggestVoices(interaction.guildId, focused.value, { includeDefault: sub === "voice" }));
  },
  components: { ttsreplay: handleReplay },
  modals: {
    async [ADD_VOICE_MODAL_ID](interaction) {
      if (!(await requireFeature(interaction, "tts"))) return;
      return handleAddVoiceModal(interaction);
    },
  },
  async execute(interaction) {
    const sub = interaction.options.getSubcommand();
    // Picking a voice, listing voices and removing your own messages stay open to all
    if (["say", "add", "entrance", "leave"].includes(sub)) {
      // Saving to the soundboard also needs the soundboard role
      const saving = sub === "say" && interaction.options.getString("save_as");
      if (!(await requireFeature(interaction, "tts", ...(saving ? ["soundboard"] : [])))) return;
    }
    // Its buttons play sounds, which takes the soundboard role
    if (sub === "soundboard" && !(await requireFeature(interaction, "soundboard"))) return;
    switch (sub) {
      case "say":
        return handleSay(interaction);
      case "voice":
        return handleVoice(interaction);
      case "soundboard":
        return interaction.reply(renderPage(interaction.guildId, "tts", 1));
      case "delete":
        return handleDeleteClip(interaction);
      case "voices":
        return handleVoices(interaction);
      case "add":
        return showAddVoiceModal(interaction);
      case "remove-voice":
        return handleRemoveVoice(interaction);
      case "entrance":
        return handleTemplate(interaction, "entrance");
      case "leave":
        return handleTemplate(interaction, "leave");
      case "clear":
        return handleClear(interaction);
    }
  },
};
