// Dates in a server's time zone (IANA names like "Europe/Copenhagen"), for
// scheduled sounds, "today" in /stats and the year of /wrapped.

const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const formatters = new Map();

function isValidTimeZone(timeZone) {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return true;
  } catch {
    return false;
  }
}

function formatter(timeZone) {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      weekday: "short",
    });
    formatters.set(timeZone, f);
  }
  return f;
}

/**
 * The wall clock in a time zone.
 * @returns {{year: number, month: number, day: number, hour: number, minute: number, second: number,
 *   weekday: string, date: string, time: string}} weekday is "mon".."sun", date "YYYY-MM-DD", time "HH:MM"
 */
function localParts(ms, timeZone) {
  const parts = Object.fromEntries(formatter(timeZone).formatToParts(new Date(ms)).map((p) => [p.type, p.value]));
  const p = {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour),
    minute: Number(parts.minute),
    second: Number(parts.second),
    weekday: parts.weekday.slice(0, 3).toLowerCase(),
  };
  p.date = `${parts.year}-${parts.month}-${parts.day}`;
  p.time = `${parts.hour}:${parts.minute}`;
  return p;
}

// How far the zone is ahead of UTC at that moment, in ms
function offsetAt(ms, timeZone) {
  const p = localParts(ms, timeZone);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000;
}

/** The moment a wall-clock time happens in a time zone (month is 1-12) */
function zonedTime(timeZone, year, month, day, hour = 0, minute = 0) {
  const wall = Date.UTC(year, month - 1, day, hour, minute);
  // Twice, in case the first guess lands on the other side of a DST change
  let ms = wall - offsetAt(wall, timeZone);
  ms = wall - offsetAt(ms, timeZone);
  return ms;
}

/** Midnight at the start of the day that `ms` falls on */
function startOfDay(ms, timeZone) {
  const p = localParts(ms, timeZone);
  return zonedTime(timeZone, p.year, p.month, p.day);
}

/** [from, to) of a calendar year */
function yearRange(year, timeZone) {
  return [zonedTime(timeZone, year, 1, 1), zonedTime(timeZone, year + 1, 1, 1)];
}

/** "YYYY-MM-DD" of the day after a date */
function nextDate(date) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

/** "12h 30m", "45m", "0m" */
function formatDuration(ms) {
  const minutes = Math.floor(ms / 60_000);
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (h === 0) return `${m}m`;
  return m ? `${h.toLocaleString("en-US")}h ${m}m` : `${h.toLocaleString("en-US")}h`;
}

module.exports = {
  WEEKDAYS,
  isValidTimeZone,
  localParts,
  zonedTime,
  startOfDay,
  yearRange,
  nextDate,
  formatDuration,
};
