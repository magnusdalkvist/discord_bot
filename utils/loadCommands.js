const fs = require("node:fs");
const path = require("node:path");

/**
 * Load every command module in commands/<folder>/*.js. A file exports one
 * command or an array of them. A command has `data` (a builder) and `execute`,
 * and optionally:
 *   autocomplete(interaction)
 *   components: { prefix: (interaction, args) => ... }  buttons/selects with customId "prefix:arg:..."
 *   modals:     { prefix: (interaction, args) => ... }  modals with customId "prefix:arg:..."
 */
function loadCommands() {
  const commands = [];
  const root = path.join(__dirname, "..", "commands");
  for (const folder of fs.readdirSync(root)) {
    const dir = path.join(root, folder);
    if (!fs.statSync(dir).isDirectory()) continue;
    for (const file of fs.readdirSync(dir).filter((f) => f.endsWith(".js"))) {
      const loaded = require(path.join(dir, file));
      for (const command of Array.isArray(loaded) ? loaded : [loaded]) {
        if (command?.data && command?.execute) commands.push(command);
        else console.warn(`[WARNING] ${folder}/${file} is missing "data" or "execute".`);
      }
    }
  }
  return commands;
}

module.exports = { loadCommands };
