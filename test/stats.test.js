const test = require("node:test");
const assert = require("node:assert/strict");
const os = require("node:os");
const fs = require("node:fs");
const path = require("node:path");

// A fresh database in memory, data files in a temp folder
process.env.DB_PATH = ":memory:";
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "bot-stats-"));
process.env.TIMEZONE = "Europe/Copenhagen";

const db = require("../utils/db");
const time = require("../utils/time");
const activity = require("../utils/activity");
const stats = require("../utils/stats");
const scheduler = require("../utils/scheduler");
const { updateSettings } = require("../utils/guildSettings");
const { voicesUsed } = require("../utils/ttsScript");

const G = "guild1";
const HOUR = 60 * 60 * 1000;
const channel = (id, afk = null) => ({ id, guild: { afkChannelId: afk } });

test("time zones: wall clock, midnight and DST", () => {
  // 2026-07-01 12:00 UTC is 14:00 in Copenhagen (summer time)
  const summer = Date.UTC(2026, 6, 1, 12, 0);
  assert.equal(time.localParts(summer, "Europe/Copenhagen").time, "14:00");
  assert.equal(time.localParts(summer, "Europe/Copenhagen").weekday, "wed");
  // Midnight Copenhagen = 22:00 UTC the day before in summer, 23:00 in winter
  assert.equal(time.zonedTime("Europe/Copenhagen", 2026, 7, 1), Date.UTC(2026, 5, 30, 22));
  assert.equal(time.zonedTime("Europe/Copenhagen", 2026, 1, 1), Date.UTC(2025, 11, 31, 23));
  assert.equal(time.startOfDay(summer, "Europe/Copenhagen"), Date.UTC(2026, 5, 30, 22));
  assert.deepEqual(time.yearRange(2026, "UTC"), [Date.UTC(2026, 0, 1), Date.UTC(2027, 0, 1)]);
  assert.equal(time.nextDate("2026-12-31"), "2027-01-01");
  assert.equal(time.formatDuration(90 * 60_000), "1h 30m");
  assert.equal(time.formatDuration(5 * 60_000), "5m");
  assert.ok(time.isValidTimeZone("Europe/Copenhagen"));
  assert.ok(!time.isValidTimeZone("Mars/Olympus"));
});

test("voice sessions: join, move, AFK, leave", () => {
  const t0 = Date.UTC(2026, 11, 1, 18);
  activity.voiceMoved(G, "alice", null, channel("c1"), t0);
  activity.voiceMoved(G, "alice", channel("c1"), channel("c2"), t0 + HOUR);
  // The AFK channel doesn't count
  activity.voiceMoved(G, "alice", channel("c2"), channel("afk", "afk"), t0 + 3 * HOUR);
  activity.voiceMoved(G, "alice", channel("afk", "afk"), null, t0 + 5 * HOUR);
  activity.voiceMoved(G, "bob", null, channel("c1"), t0);
  activity.voiceMoved(G, "bob", channel("c1"), null, t0 + 30 * 60_000);

  const s = stats.serverStats(G, t0, t0 + 24 * HOUR);
  assert.deepEqual(
    s.topVoiceTime.map((r) => [r.userId, r.ms]),
    [
      ["alice", 3 * HOUR],
      ["bob", 30 * 60_000],
    ],
  );
  // Cut to the range
  assert.equal(stats.serverStats(G, t0 + 2 * HOUR, t0 + 24 * HOUR).voiceMs, HOUR);
});

test("voice in use: overlapping people count once, short breaks don't split", () => {
  const g = "guild-activity";
  const t0 = Date.UTC(2026, 11, 5, 18);
  const min = 60_000;
  const stay = (user, ch, a, b) => {
    activity.voiceMoved(g, user, null, channel(ch), t0 + a * min);
    activity.voiceMoved(g, user, channel(ch), null, t0 + b * min);
  };
  stay("u1", "c1", 0, 60);
  stay("u2", "c2", 30, 90); // another channel at the same time
  stay("u1", "c1", 93, 100); // back after 3 minutes: same session
  stay("u3", "c1", 200, 210); // a new session
  const a = stats.voiceActivity(g, t0 - HOUR, t0 + 5 * HOUR);
  assert.equal(a.activeMs, 107 * min);
  assert.equal(a.sessions, 2);
  assert.deepEqual(a.longest, { start: t0, ms: 100 * min });
  // Combined is everyone's time added up
  assert.equal(stats.serverStats(g, t0 - HOUR, t0 + 5 * HOUR).voiceMs, (60 + 60 + 7 + 10) * min);
});

test("plays: top sounds, players, ranks, replays", () => {
  const fart = { id: 1, name: "fart" };
  const bruh = { id: 2, name: "bruh" };
  for (let i = 0; i < 3; i++) activity.logPlay({ guildId: G, userId: "alice", kind: "sound", sound: fart });
  activity.logPlay({ guildId: G, userId: "bob", kind: "sound", sound: bruh });
  // Entrances don't count as soundboard plays
  activity.logPlay({ guildId: G, userId: "bob", kind: "entrance", sound: bruh });
  activity.logPlay({ guildId: G, userId: "bob", kind: "entrance", sound: bruh });
  // A message that starts in v1 and switches to v2 counts for both
  const tts = activity.logPlay({ guildId: G, userId: "alice", kind: "tts", voiceId: "v1", text: "hello", voices: ["v1", "v2"] });
  activity.logPlay({ guildId: G, userId: "alice", kind: "tts", voiceId: "v1", text: "[v2] hi", voices: ["v2"] });
  activity.logPlay({ guildId: G, userId: "bob", kind: "replay", voiceId: "v1", text: "hello", sourceId: tts });
  activity.logPlay({ guildId: "other", userId: "alice", kind: "sound", sound: fart });

  const now = Date.now();
  const s = stats.serverStats(G, 0, now + 1);
  assert.deepEqual(s.topSounds.map((r) => [r.name, r.n]), [["fart", 3], ["bruh", 1]]);
  assert.deepEqual(s.topPlayers.map((r) => [r.userId, r.n]), [["alice", 3], ["bob", 1]]);
  assert.equal(s.counts.entrance, 2);
  assert.equal(s.counts.replay, 1);

  const alice = stats.userStats(G, "alice", 0, now + 1);
  assert.equal(alice.counts.sound, 3);
  assert.equal(alice.soundRank, 1);
  assert.equal(alice.replayedByOthers, 1);
  assert.deepEqual(alice.topVoices.map((r) => [r.voiceId, r.n]), [["v2", 2], ["v1", 1]]);
  assert.equal(stats.userStats(G, "bob", 0, now + 1).soundRank, 2);

  assert.equal(activity.getPlay(tts).text, "hello");
});

test("wrapped: a year in the server's time zone", () => {
  const w = stats.userWrapped(G, "alice", 2026);
  assert.equal(w.timezone, "Europe/Copenhagen");
  assert.equal(w.voiceMs, 3 * HOUR);
  assert.equal(w.longest.ms, 2 * HOUR);
  assert.equal(w.topChannel.channelId, "c2");
  assert.equal(w.topWeekday.weekday, "tue"); // 1 Dec 2026
  assert.equal(w.usualHour, 19); // 18:00 UTC = 19:00 in Copenhagen

  const server = stats.serverWrapped(G, 2026);
  assert.equal(server.people, 2);
  assert.equal(server.busiestDay.date, "2026-12-01");
  assert.equal(stats.serverWrapped(G, 2025).voiceMs, 0);
});

test("voices used in a message, and old messages filled in", () => {
  const parts = [
    { text: "a", voiceArg: "x" },
    { pause: 1 },
    { layer: [[{ text: "b", voiceArg: ["y", "x"] }], [{ sound: "/s.ogg" }]] },
    { text: "c" },
  ];
  assert.deepEqual(voicesUsed(parts), ["x", "y", ""]);

  const g = "guild-backfill";
  const id = activity.logPlay({ guildId: g, userId: "u", kind: "tts", voiceId: "v9", text: "hello" });
  activity.backfillPlayVoices();
  assert.deepEqual(db.prepare("SELECT voice_id FROM play_voices WHERE play_id = ?").all(id), [{ voice_id: "v9" }]);
  // Only once
  activity.logPlay({ guildId: g, userId: "u", kind: "tts", voiceId: "v8", text: "again" });
  activity.backfillPlayVoices();
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM play_voices WHERE guild_id = ?").get(g).n, 1);
});

test("wrapped years: fully tracked years, from December", () => {
  // guild1's log starts on 1 Dec 2026, so 2026 never gets a Wrapped
  assert.deepEqual(stats.wrappedYears(G, Date.UTC(2026, 11, 20)), []);
  assert.deepEqual(stats.wrappedYears(G, Date.UTC(2027, 10, 30)), []);
  assert.deepEqual(stats.wrappedYears(G, Date.UTC(2027, 11, 1, 12)), [2027]);
  assert.deepEqual(stats.wrappedYears(G, Date.UTC(2029, 0, 5)), [2027, 2028]);
  assert.deepEqual(stats.firstWrappedRelease(G), { year: 2027, month: 12 });
  assert.equal(stats.latestWrappedYear(Date.UTC(2026, 11, 20)), null);
  assert.equal(stats.latestWrappedYear(Date.UTC(2027, 11, 2)), 2027);

  // A log that starts in January still covers its year
  activity.voiceMoved("guild-jan", "u", null, channel("c"), Date.UTC(2028, 0, 20));
  assert.deepEqual(stats.wrappedYears("guild-jan", Date.UTC(2028, 11, 3)), [2028]);
  // Nothing tracked: nothing to show
  assert.deepEqual(stats.wrappedYears("nobody"), []);
});

test("reconcile after a restart", () => {
  const g = "guild2";
  activity.voiceMoved(g, "carol", null, channel("v1"), Date.now() - HOUR);
  activity.voiceMoved(g, "dave", null, channel("v1"), Date.now() - HOUR);
  db.setKv("activity_heartbeat", String(Date.now() - 10 * 60_000));
  // carol is still there; dave left while the bot was down; erin joined meanwhile
  const states = new Map([
    ["carol", { id: "carol", channelId: "v1", channel: channel("v1"), member: { user: { bot: false } } }],
    ["erin", { id: "erin", channelId: "v1", channel: channel("v1"), member: { user: { bot: false } } }],
  ]);
  const client = { guilds: { cache: new Map([[g, { id: g, voiceStates: { cache: states } }]]) } };
  activity.reconcileSessions(client);
  const open = db.prepare("SELECT user_id FROM voice_sessions WHERE guild_id = ? AND left_at IS NULL ORDER BY user_id").all(g);
  assert.deepEqual(open.map((r) => r.user_id), ["carol", "erin"]);
  const dave = db.prepare("SELECT joined_at, left_at FROM voice_sessions WHERE user_id = 'dave'").get();
  assert.ok(Math.abs(dave.left_at - dave.joined_at - 50 * 60_000) < 5_000);
});

test("scheduler: times, days, next run", () => {
  assert.equal(scheduler.parseTime("7:30"), "07:30");
  assert.equal(scheduler.parseTime("17.05"), "17:05");
  assert.equal(scheduler.parseTime("1930"), "19:30");
  assert.equal(scheduler.parseTime("9"), "09:00");
  assert.equal(scheduler.parseTime("24:00"), null);
  assert.equal(scheduler.parseTime("noon"), null);

  updateSettings("g3", { timezone: "UTC" });
  // Wednesday 2026-12-16 10:00 UTC
  const now = Date.UTC(2026, 11, 16, 10);
  const weekdays = { guildId: "g3", time: "09:00", days: "weekdays", lastRun: null };
  assert.equal(scheduler.nextRun(weekdays, now), Date.UTC(2026, 11, 17, 9));
  const friday = { ...weekdays, days: "fri" };
  assert.equal(scheduler.nextRun(friday, now), Date.UTC(2026, 11, 18, 9));
  const weekend = { ...weekdays, days: "weekends", time: "12:00" };
  assert.equal(scheduler.nextRun(weekend, now), Date.UTC(2026, 11, 19, 12));
  assert.ok(scheduler.playsOn(weekdays, { weekday: "mon", date: "x" }));
  assert.ok(!scheduler.playsOn(weekdays, { weekday: "sun", date: "x" }));

  // "once": today if the time is still to come, else tomorrow
  db.prepare("INSERT INTO sounds (id, guild_id, name, file, created_at) VALUES (99, 'g3', 's', 'f', 0)").run();
  const later = scheduler.addSchedule({ guildId: "g3", createdBy: "u", soundId: 99, time: "11:00", days: "once" }, now);
  assert.equal(later.onceDate, "2026-12-16");
  const earlier = scheduler.addSchedule({ guildId: "g3", createdBy: "u", soundId: 99, time: "08:00", days: "once" }, now);
  assert.equal(earlier.onceDate, "2026-12-17");
  assert.equal(scheduler.nextRun(earlier, now), Date.UTC(2026, 11, 17, 8));

  // A run at 11:00 removes the one-off without a client to play on
  scheduler.tick({ guilds: { cache: new Map() } }, Date.UTC(2026, 11, 16, 11, 0, 5));
  assert.deepEqual(scheduler.listSchedules("g3").map((s) => s.time), ["08:00"]);
  // Deleting the sound removes its schedules
  db.prepare("DELETE FROM sounds WHERE id = 99").run();
  assert.equal(scheduler.listSchedules("g3").length, 0);
});
