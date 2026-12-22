# Discord Voice Bot

A self-hosted Discord bot for hanging out in voice channels:

- **Soundboard**: upload sounds and play them in voice with buttons
- **Entrance sounds**: a sound or a spoken greeting when you join voice, and a spoken message when you leave
- **Text-to-speech**: make the bot talk with any [Fish Audio](https://fish.audio) voice, with multiple voices, pauses, sound effects, repeats and layers in one message
- **Movie nights**: collect suggestions, vote with a poll, create a Discord event, and rate the movie afterwards
- **Join notifications**: get a DM when a friend joins voice
- **Stats and Wrapped**: top sounds, leaderboards, time in voice and a year in review
- **Scheduled sounds**: play a sound or a TTS message at a set time
- **Live status**: the bot's status shows the movie night that's on, or a few stats

One bot can run on any number of servers. Every server has its own sounds, voices, movie list and settings.

## Quick start

You need [Docker](https://docs.docker.com/get-docker/) (with Compose) and a Discord application.

### 1. Create the Discord application

1. Go to the [Discord Developer Portal](https://discord.com/developers/applications) and click **New Application**.
2. Under **Bot**, click **Reset Token** and copy the token. No privileged intents are needed.
3. Under **General Information**, copy the **Application ID**.
4. Invite the bot to your server with this link. Replace `YOUR_APPLICATION_ID` with your application ID:

   ```
   https://discord.com/oauth2/authorize?client_id=YOUR_APPLICATION_ID&scope=bot+applications.commands&permissions=562958680812544
   ```

   That asks for: View Channels, Send Messages, Embed Links, Read Message History, Send Polls, Connect, Speak (voice), Manage Messages (`/clear`), Manage Nicknames (`/nick`; also drag the bot's role above the members it should rename) and Manage Events (movie nights). Leave out what you won't use.

### 2. Configure

```sh
git clone <this repository> discord-bot
cd discord-bot
cp example.env .env
```

Fill in `TOKEN` and `CLIENT_ID` in `.env`. Everything else is optional, see [Configuration](#configuration).

### 3. Run

```sh
docker compose up -d --build
docker compose exec discord-bot node deploy-commands.js   # register the slash commands
```

Slash commands registered globally can take a minute to show up. Run `deploy-commands.js` again whenever commands change after an update.

Logs: `docker compose logs -f`.

### Without Docker

You need Node.js 22 or newer.

```sh
npm ci
npm run deploy
npm start
```

## Using it

### Server settings

Members with **Manage Server** can use `/settings`. So can the bot's owners on every server: whoever owns the application in the developer portal (or its team's members), plus the user IDs in `BOT_OWNER_IDS`.

| Command | What it does |
|---|---|
| `/settings show` | Show the current settings |
| `/settings role feature:<tts / soundboard> role:<role>` | Only members with this role (and admins) can use TTS or the soundboard. Leave the role empty to allow everyone (the default). |
| `/settings autojoin enabled:<true/false>` | Join voice whenever someone does, not only to play something. Off by default. |
| `/settings movie-location location:<text>` | The location shown on movie night events |
| `/settings timezone zone:<zone>` | The time zone for scheduled sounds, `/stats` and `/wrapped` (default: `TIMEZONE` in `.env`) |
| `/settings ban` / `/settings unban` | Stop someone from using TTS or the soundboard, admins included |

`/clear` only shows up for members with Manage Messages. `/settings` shows up for everyone (so the bot's owners can reach it) but only works for the people above. Server admins can change who sees a command under **Server Settings → Integrations**.

### Commands

| Command | |
|---|---|
| `/soundboard show` | Buttons for every sound; click to play it in your voice channel |
| `/soundboard upload` | Upload an audio or video file (default max 10 MB; anything over 60 s is cut) |
| `/soundboard entrance` | Pick a sound that plays when you join voice |
| `/soundboard delete` | Delete a sound you uploaded (members with Manage Server can delete any) |
| `/soundboard favorite` / `/soundboard favorites` | Star a sound (run it again to unstar it), and show a soundboard with only your favourites |
| `/soundboard random` | Play a random sound. The soundboard also has a 🎲 button. |
| `/sfx` | Search [freesound.org](https://freesound.org) and play a sound effect without adding it to the soundboard. The reply has its `[sfx 12345]` tag for TTS. Only there when `FREESOUND_API_KEY` is set. |
| `/schedule add / list / remove` | Play a sound or TTS message at a time of day: once, daily, on weekdays, on weekends or on one weekday. It plays in the voice channel with the most people, and only if someone is there. |
| `/tts say` | Say something in your voice channel. The 🔁 **Replay** button under the message plays it again in your voice channel. With `save_as` it isn't played: it's saved to the TTS soundboard instead, with a ▶️ **Play** button. |
| `/tts soundboard` | Buttons for every saved TTS clip, kept apart from the normal soundboard. Saved clips can also be used as `[name]` tags. |
| `/tts delete` | Delete a saved TTS clip (your own; members with Manage Server can delete any) |
| `/tts voice` / `/tts voices` | Pick your voice, list voices and the tags you can use |
| `/tts add` / `/tts remove-voice` | Add a Fish Audio voice to this server's list, or remove one |
| `/tts entrance` / `/tts leave` / `/tts clear` | A spoken greeting when you join (replaces your entrance sound) or a message when you leave |
| `/movienight suggest / vote / start / rate / history / top / undo` | Movie nights. `top` shows the best rated movies and who picks best. |
| `/stats server / user / unplayed` | Top sounds and leaderboards (sounds played, TTS, time in voice) for today, the last 7 or 30 days, this year or all time, someone's own stats, and the sounds nobody plays |
| `/wrapped me / server` | The year in review: time in voice, top sounds, favourite voices, busiest day, movie nights. Only shows up once there's a Wrapped (see below). |
| `/notify subscribe / unsubscribe / list` | Get a DM when someone joins voice |
| `/clear` | Delete the bot's messages in a channel |
| `/nick`, right-click → **Change nickname** | Change someone's nickname. Open to everyone, so members can rename each other even with the same role. The bot needs Manage Nicknames and a role above everyone it should rename (it can never rename the server owner). |

### Stats and status

The bot keeps a log of what it plays (sounds, TTS, entrances, leave messages and scheduled sounds, plus who started each and which voices a TTS message used) and of how long people spend in which voice channel. The AFK channel doesn't count. `/stats` and `/wrapped` are made from this log, so they only cover the time since you started running this version. Movie nights count from the start.

Wrapped is only made for a year that was tracked from (almost) the start: the log has to begin before 1 February. It comes out on 1 December. Until a server's first Wrapped is out, `/wrapped` isn't registered with Discord at all; the bot adds it by itself when the time comes. So if you start the bot in March 2027, the first Wrapped is for 2028, in December 2028.

The bot's status shows **Watching …** during a movie night and otherwise rotates through a few stats. Discord doesn't let bots show a full Rich Presence card, and a bot has one status for all its servers.

### TTS tags

`/tts voices` shows them all. In short:

```
[narrator] Hello {name}! [2s] [robot] [sarcastic] Oh great. [fart]
```

- `[voice name]` switches voice, `[2s]` is an exact pause, and `[sound name]` plays a soundboard sound.
- `[happy]`, `[whispering]`, `[laughing] ha ha` and other descriptions in brackets are emotion and tone cues for Fish.
- `[repeat 3] ... [/repeat]` repeats, and `[layer] ... [+] ... [/layer]` plays tracks at the same time.
- `[sfx dog bark]` plays the best match from [freesound.org](https://freesound.org) without adding it to the soundboard, and `[sfx 12345]` a specific Freesound sound (find one with `/sfx`). Needs `FREESOUND_API_KEY`.
- `[volume 0.3]` plays everything after it (speech and sounds) at 30%, until the next `[volume]` or `[/volume]`. In a layer each track has its own volume: `[layer] [volume 0.2] [sfx rain] [+] [narrator] It was a dark night [stop] [/layer]`.
- In a layer, `[stop]` at the end of a track cuts off all its tracks when that track gets there, and `[stop 20s]` cuts them off 20 seconds in. Handy for long background sounds: `[layer] [rain] [+] [narrator] And then it stopped. [stop] [/layer]`.

Each server starts with no voices: add them with `/tts add` and a voice ID from [fish.audio](https://fish.audio/discovery). Users without a voice get `FISH_VOICE_ID`, or Fish's default voice.

## Configuration

Settings that apply to the whole installation are in `.env` (see [`example.env`](example.env)):

| Variable | |
|---|---|
| `TOKEN`, `CLIENT_ID` | Required, from the developer portal |
| `FISH_API_KEY` | Turns on text-to-speech. TTS uses your Fish Audio credits on every server the bot is in. |
| `FISH_MODEL`, `FISH_VOICE_ID`, `TTS_BOOST_DB` | TTS model, default voice and extra loudness |
| `FREESOUND_API_KEY` | Turns on `[sfx ...]` and `/sfx` ([free key](https://freesound.org/apiv2/apply), non-commercial use only). The bot stays under Freesound's limits of 60 requests a minute and 2000 a day, and keeps every sound it has used, so playing one again costs nothing. |
| `FREESOUND_MAX_SECONDS` | Longest Freesound sound to use (default 120) |
| `TMDB_API_KEY` | Turns on movie nights ([free key](https://www.themoviedb.org/settings/api)) |
| `SOUND_MAX_SECONDS`, `SOUND_MAX_MB`, `SOUND_LIMIT_PER_GUILD` | Soundboard upload limits |
| `BOT_OWNER_IDS` | Extra users who may use `/settings` on every server (the application's owner always can) |
| `TIMEZONE` | Default time zone for scheduled sounds, `/stats` "today" and `/wrapped`'s year, e.g. `Europe/Copenhagen` (default `UTC`). Servers can pick their own with `/settings timezone`. |
| `DEV_GUILD_ID` | Register commands in one server only, so they show up instantly while developing |

## Data and backups

Everything lives in `data/`:

- `data/bot.db`: SQLite database with settings, sounds, voices, entrances, subscriptions, movie nights, schedules and the activity log
- `data/sounds/<server id>/`: soundboard audio
- `data/freesound/`: Freesound sounds the bot has used (fetched again if deleted)
- `data/tts-cache/`: generated speech. It's safe to delete and is pruned automatically at 1 GB.

To back up, copy `data/` while the bot is stopped, or use `sqlite3 data/bot.db ".backup backup.db"` plus `data/sounds/`.

All audio is stored as Ogg/Opus, the format Discord streams. Playback needs no transcoding, so a busy soundboard uses almost no CPU.

## Upgrading from the single-server version

Older versions kept sounds in `sounds/`, the voice list in `data/voices.json`, movie nights in a JSON blob, and roles in `.env` (`TTS_ROLE_ID`, `SOUNDBOARD_ROLE_ID`). On the first start, the bot imports all of it into the database for the server the old data belongs to. Steps:

1. Back up `data/` and `sounds/`.
2. Make `sounds/` visible to the container. Add `- ./sounds:/app/sounds:ro` under `volumes` in `docker-compose.override.yml`.
3. `docker compose up -d --build`, then `docker compose exec discord-bot node deploy-commands.js`.
4. Check the log for `Legacy import:` lines. If the bot can't tell which server the data belongs to, it says so. Set `LEGACY_GUILD_ID` and restart.

Auto-join stays on for that server. The role variables in `.env` are no longer used after the import; change roles with `/settings`.

## Development

```sh
npm test                           # parser, migration, stats and scheduler tests (needs the dependencies installed)
node deploy-commands.js --dry-run  # check every command builds
```

Project layout:

- `index.js`: startup and shutdown
- `events/`: Discord event handlers (interactions, voice, scheduled events, ready)
- `commands/<feature>/`: slash commands. A command can also handle its own buttons and modals; see `utils/loadCommands.js`.
- `utils/`: database (`db.js` holds the schema migrations), audio, TTS, voice connection, settings

Database changes go in a new entry at the end of `MIGRATIONS` in `utils/db.js`. Never edit one that has shipped.

Additions for only your own server can go in `local/index.js`, which git ignores. If it exists, its `start(client)` runs at startup, and it may return `{ stop() }` for shutdown.
