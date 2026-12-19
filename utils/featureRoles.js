const { MessageFlags, PermissionFlagsBits } = require("discord.js");
const { getSettings, isBanned } = require("./guildSettings");

// Who may use TTS and the soundboard, per server (set with /settings):
// - a required role (none set = everyone), admins always may
// - feature bans, which apply to everyone including admins
const FEATURES = {
  tts: { setting: "ttsRoleId", label: "TTS" },
  soundboard: { setting: "soundboardRoleId", label: "the soundboard" },
};

const memberId = (member) => member?.user?.id ?? member?.id;

function hasRole(member, roleId) {
  const roles = member?.roles;
  if (!roles) return false;
  // A cached GuildMember has a role manager; a raw API member has an id array
  return roles.cache ? roles.cache.has(roleId) : Array.isArray(roles) && roles.includes(roleId);
}

function hasPermission(member, permission) {
  const perms = member?.permissions;
  if (!perms) return false;
  if (typeof perms.has === "function") return perms.has(permission);
  // Raw API member: permissions is a bitfield string
  try {
    return (BigInt(perms) & permission) !== 0n;
  } catch {
    return false;
  }
}

const isAdmin = (member) => hasPermission(member, PermissionFlagsBits.Administrator);

/**
 * @param {Object} member
 * @param {"tts"|"soundboard"} feature
 * @param {string} [guildId] - defaults to the member's guild
 */
function canUse(member, feature, guildId = member?.guild?.id) {
  if (!guildId) return false;
  if (isBanned(guildId, memberId(member), feature)) return false;
  const roleId = getSettings(guildId)[FEATURES[feature].setting];
  if (!roleId) return true;
  return isAdmin(member) || hasRole(member, roleId);
}

/**
 * For interactions: replies with an ephemeral "no access" message and returns
 * false if the member may not use one of the features.
 * @param {...("tts"|"soundboard")} features
 */
async function requireFeature(interaction, ...features) {
  const guildId = interaction.guildId;
  const missing = features.find((f) => !canUse(interaction.member, f, guildId));
  if (!missing) return true;
  const { setting, label } = FEATURES[missing];
  const content = isBanned(guildId, interaction.user.id, missing)
    ? `You're banned from using ${label}.`
    : `You need the <@&${getSettings(guildId)[setting]}> role to use ${label}.`;
  const reply = { content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } };
  if (interaction.deferred || interaction.replied) await interaction.followUp(reply).catch(() => {});
  else await interaction.reply(reply).catch(() => {});
  return false;
}

module.exports = { canUse, requireFeature, hasPermission };
