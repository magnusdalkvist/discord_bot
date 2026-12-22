const { spawn } = require("node:child_process");
const ffmpegPath = require("ffmpeg-static");

// All audio the bot plays is stored as Ogg/Opus at 48 kHz stereo: exactly what
// Discord sends. Playing it needs no ffmpeg and no encoding, just demuxing.
const OPUS_OUTPUT = ["-c:a", "libopus", "-b:a", "96k", "-ar", "48000", "-ac", "2", "-f", "ogg"];
const SAMPLE_RATE = 48000;

/**
 * Run ffmpeg. Resolves with its stderr (where it prints durations).
 * @param {string[]} args
 */
function runFfmpeg(args) {
  return new Promise((resolve, reject) => {
    const proc = spawn(ffmpegPath, ["-hide_banner", "-nostdin", ...args], {
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    proc.stderr.on("data", (d) => {
      // Keep only the end; the info log can get long
      stderr = (stderr + d).slice(-20_000);
    });
    proc.on("error", reject);
    proc.on("close", (code) =>
      code === 0 ? resolve(stderr) : reject(new Error(`ffmpeg exited ${code}: ${stderr.slice(-500)}`)),
    );
  });
}

// Uploaded files are untrusted: only plain audio/video containers, read from the
// local file. Playlist formats (HLS, concat, ...) could otherwise make ffmpeg
// fetch URLs or read other files on the machine.
const SAFE_INPUT = [
  "-protocol_whitelist", "file",
  "-format_whitelist", "mp3,wav,ogg,mov,matroska,flac,aac,aiff,caf,asf,amr,w64,au",
];

/** The input duration ffmpeg printed, in seconds (null if unknown). */
function parseDuration(stderr) {
  const m = stderr.match(/Duration: (\d+):(\d+):(\d+(?:\.\d+)?)/);
  return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : null;
}

/** Length of one of our own audio files in seconds (copies the stream, so it doesn't decode). */
async function audioSeconds(file) {
  const seconds = parseDuration(
    await runFfmpeg(["-loglevel", "info", "-nostats", "-i", file, "-map", "0:a", "-c", "copy", "-f", "null", "-"]),
  );
  if (seconds == null) throw new Error(`Couldn't read the length of ${file}`);
  return seconds;
}

/**
 * Convert any audio (or the audio of a video) to Ogg/Opus.
 * @param {string} input
 * @param {string} output
 * @param {{maxSeconds?: number, filters?: string}} [opts]
 * @returns {Promise<{inputSeconds: number|null, seconds: number|null}>}
 */
async function toOpus(input, output, { maxSeconds, filters } = {}) {
  const args = ["-loglevel", "info", "-nostats", ...SAFE_INPUT, "-i", input, "-map", "0:a:0", "-vn"];
  if (filters) args.push("-af", filters);
  if (maxSeconds) args.push("-t", String(maxSeconds));
  args.push(...OPUS_OUTPUT, "-y", output);
  const inputSeconds = parseDuration(await runFfmpeg(args));
  const seconds = inputSeconds != null && maxSeconds ? Math.min(inputSeconds, maxSeconds) : inputSeconds;
  return { inputSeconds, seconds };
}

module.exports = { runFfmpeg, parseDuration, audioSeconds, toOpus, OPUS_OUTPUT, SAMPLE_RATE };
