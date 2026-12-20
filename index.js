const fs = require("node:fs");
const path = require("node:path");
const { Client, Events, GatewayIntentBits } = require("discord.js");
const { token } = require("./config");
const db = require("./utils/db");
const { loadCommands } = require("./utils/loadCommands");
const { importLegacyData } = require("./utils/legacyImport");
const { disconnectAll } = require("./utils/voiceManager");
const { touchHeartbeat, backfillPlayVoices } = require("./utils/activity");

if (!token) {
  console.error("ERROR: the bot token is missing. Copy example.env to .env and set TOKEN.");
  process.exit(1);
}

// Log instead of crashing on a stray error (one bad interaction shouldn't take the bot down)
process.on("uncaughtException", (error) => console.error("Uncaught exception:", error));
process.on("unhandledRejection", (reason) => console.error("Unhandled rejection:", reason));

// None of these are privileged intents, so nothing has to be enabled in the developer portal
const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates, GatewayIntentBits.GuildScheduledEvents],
});
client.on(Events.Error, (error) => console.error("Discord client error:", error));
client.on(Events.Warn, (warning) => console.warn("Discord client warning:", warning));

// Your own additions: if local/index.js exists (git ignores local/), its
// start(client) runs at startup and may return { stop() } for shutdown.
function startLocal() {
  const file = path.join(__dirname, "local", "index.js");
  if (!fs.existsSync(file)) return null;
  console.log("Starting local additions (local/index.js)");
  return require(file).start(client) ?? null;
}

async function main() {
  // Data from older versions of the bot (files, .env roles), once
  await importLegacyData();
  try {
    backfillPlayVoices();
  } catch (error) {
    console.error("Error working out the voices of earlier TTS messages:", error);
  }

  const commands = loadCommands();
  require("./events/interactionCreate")(client, commands);
  require("./events/voiceStateUpdate")(client);
  require("./events/scheduledEvents")(client);
  require("./events/ready")(client, commands);

  const local = startLocal();

  // Docker stops containers with SIGTERM: leave voice and close the database cleanly
  let stopping = false;
  const shutdown = async (signal) => {
    if (stopping) return;
    stopping = true;
    console.log(`${signal} received, shutting down`);
    disconnectAll();
    try {
      touchHeartbeat();
    } catch {
      // The database may already be closed
    }
    await Promise.resolve(local?.stop?.()).catch(() => {});
    await Promise.resolve(client.destroy()).catch(() => {});
    db.close();
    process.exit(0);
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));

  await client.login(token);
}

main().catch((error) => {
  console.error("Failed to start:", error);
  process.exit(1);
});
