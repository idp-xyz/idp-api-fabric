// How the portal writes times, and ranges of them, without a page.
//
// A range is null (all time), { preset: "7d" }
// or { since, until } as local "2026-12-01T00:00", either of which may be
// empty. Both ends are included for the reader; resolveRange gives the
// half-open [since, before) that is asked of the server.
//
// Days are stepped on the calendar, never by 24 hours: a day of daylight
// saving has 23 or 25.

export const presets = [
  ["1h", "最近 1 小时"], ["today", "今天"], ["yesterday", "昨天"], ["7d", "近 7 天"], ["30d", "近 30 天"],
  ["month", "本月"], ["lastmonth", "上月"], ["", "全部时间"],
];

const two = value => String(value).padStart(2, "0");
const dayPattern = /^(\d{4})-(\d{2})-(\d{2})$/;
const timePattern = /^([01]\d|2[0-3]):([0-5]\d)$/;

// dayKey is the local calendar day of an instant, "2026-12-01".
export const dayKey = date => date.getFullYear() + "-" + two(date.getMonth() + 1) + "-" + two(date.getDate());

// The day alone of a time, "12-20", with the year when it is not this one.
export function dateText(value, now = new Date()) {
  const at = new Date(value);
  return at.getFullYear() === now.getFullYear() ? dayKey(at).slice(5) : dayKey(at);
}

const minuteText = at => two(at.getHours()) + ":" + two(at.getMinutes());

// clockText is "13:00:11", for a row under a heading that says the day.
export const clockText = value => minuteText(new Date(value)) + ":" + two(new Date(value).getSeconds());

// shortTime is "12-20 10:41", as lists say it.
export const shortTime = (value, now = new Date()) => dateText(value, now) + " " + minuteText(new Date(value));

// fullTime is "2026-12-20 10:41:07", where there is room for all of it.
export const fullTime = value => dayKey(new Date(value)) + " " + clockText(value);

// agoText says how long ago something of the last day was, else when.
export function agoText(value, now = new Date()) {
  const minutes = Math.floor((now - new Date(value)) / 60000);
  if (minutes >= 24 * 60 || minutes < -1) return shortTime(value, now);
  if (minutes < 1) return "刚刚";
  return minutes < 60 ? minutes + " 分钟前" : Math.floor(minutes / 60) + " 小时前";
}

const weekdays = "日一二三四五六";

// dayHeading is the day the rows under it are of: "11 月 23 日 星期一", and
// for the last two days what everybody calls them before it.
export function dayHeading(value, now = new Date()) {
  const at = new Date(value);
  const called = { [dayKey(now)]: "今天 ", [addDays(dayKey(now), -1)]: "昨天 " }[dayKey(at)] || "";
  return called + (at.getFullYear() === now.getFullYear() ? "" : at.getFullYear() + " 年 ") +
    (at.getMonth() + 1) + " 月 " + at.getDate() + " 日 星期" + weekdays[at.getDay()];
}

// A day as an instant of UTC, where every day has 24 hours.
const utc = key => new Date(key + "T00:00:00Z");
const utcKey = date => date.toISOString().slice(0, 10);

export function isDay(text) {
  return dayPattern.test(text) && text >= "1000" && !Number.isNaN(utc(text).getTime()) && utcKey(utc(text)) === text;
}

const isTime = text => timePattern.test(text);

export function addDays(key, count) {
  const date = utc(key);
  date.setUTCDate(date.getUTCDate() + count);
  return utcKey(date);
}

// addMonths keeps the day of the month, or takes the last one of a shorter
// month.
export function addMonths(key, count) {
  const [year, month, day] = key.split("-").map(Number);
  const last = new Date(Date.UTC(year, month - 1 + count + 1, 0));
  last.setUTCDate(Math.min(day, last.getUTCDate()));
  return utcKey(last);
}

// weekday counts from Monday as 0.
export const weekday = key => (utc(key).getUTCDay() + 6) % 7;

// monthGrid is the weeks of a month, "2026-12", Monday first; a day of
// another month is null.
export function monthGrid(month) {
  const first = month + "-01";
  const cells = Array(weekday(first)).fill(null);
  for (let day = first; day.startsWith(month); day = addDays(day, 1)) cells.push(day);
  while (cells.length % 7) cells.push(null);
  return Array.from({ length: cells.length / 7 }, (_, week) => cells.slice(week * 7, week * 7 + 7));
}

// The instant of a local "2026-12-01T00:00", some minutes later.
function local(text, minutes = 0) {
  const [year, month, day, hour, minute] = text.split(/[-T:]/).map(Number);
  return new Date(year, month - 1, day, hour, minute + minutes);
}

const isLocal = text => isDay(text.slice(0, 10)) && text[10] === "T" && isTime(text.slice(11));

// resolveRange is { since, before } as instants; null where the range is open.
export function resolveRange(range, now = new Date()) {
  const start = (days = 0) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + days);
  const month = (offset = 0) => new Date(now.getFullYear(), now.getMonth() + offset, 1);
  const from = since => ({ since, before: null });
  switch (range?.preset) {
    case "1h": return from(new Date(now.getTime() - 3600000));
    case "today": return from(start());
    case "yesterday": return { since: start(-1), before: start() };
    case "7d": return from(start(-6));
    case "30d": return from(start(-29));
    case "month": return from(month());
    case "lastmonth": return { since: month(-1), before: month() };
    default:
      return {
        since: range?.since ? local(range.since) : null,
        // The minute the range ends at is in it.
        before: range?.until ? local(range.until, 1) : null,
      };
  }
}

// writeRange and readRange put a range in an address: range=7d, or since= and
// until= in local time.
export function writeRange(range) {
  if (!range) return { range: "", since: "", until: "" };
  return range.preset ? { range: range.preset, since: "", until: "" }
    : { range: "", since: range.since || "", until: range.until || "" };
}

export function readRange(query) {
  if (query.range) return presets.some(([key]) => key && key === query.range) ? { preset: query.range } : null;
  const since = isLocal(query.since || "") ? query.since : "";
  const until = isLocal(query.until || "") ? query.until : "";
  if (!since && !until || since && until && since > until) return null;
  return { since, until };
}

// rangeLabel names a range on its button. The year is said when an end is not
// in the current one.
export function rangeLabel(range, now = new Date()) {
  if (!range) return "全部时间";
  if (range.preset) return presets.find(([key]) => key === range.preset)?.[1] || "全部时间";
  const year = String(now.getFullYear());
  const whole = [range.since, range.until].some(end => end && !end.startsWith(year));
  // Whole days are named by their dates alone.
  const days = (!range.since || range.since.endsWith("T00:00")) && (!range.until || range.until.endsWith("T23:59"));
  const say = end => (whole ? end.slice(0, 10) : end.slice(5, 10)) + (days ? "" : " " + end.slice(11));
  if (!range.until) return say(range.since) + " 起";
  if (!range.since) return "至 " + say(range.until);
  return say(range.since) + " 至 " + say(range.until);
}

// checkRange judges the four fields. It answers { range } or
// { errors: { field: words } } with fields fromDay, fromTime, toDay, toTime
// and order. An end with no day is open.
export function checkRange({ fromDay, fromTime, toDay, toTime }) {
  const errors = {};
  const end = (name, day, time, assumed) => {
    day = day.trim();
    time = time.trim();
    if (!day) return "";
    if (!isDay(day)) errors[name + "Day"] = "日期写成 2026-12-01 这样";
    if (time && !isTime(time)) errors[name + "Time"] = "时间写成 09:30 这样（00:00–23:59）";
    return day + "T" + (time || assumed);
  };
  const since = end("from", fromDay, fromTime, "00:00");
  const until = end("to", toDay, toTime, "23:59");
  if (!Object.keys(errors).length && since && until && since > until) errors.order = "开始时间晚于结束时间。";
  if (Object.keys(errors).length) return { errors };
  return { range: since || until ? { since, until } : null };
}

// fieldsOf fills the four fields from a range; a preset shows the days it
// covers now.
export function fieldsOf(range, now = new Date()) {
  const fields = { fromDay: "", fromTime: "00:00", toDay: "", toTime: "23:59" };
  if (!range) return fields;
  const clock = date => two(date.getHours()) + ":" + two(date.getMinutes());
  if (range.preset) {
    const { since, before } = resolveRange(range, now);
    const last = before ? new Date(before.getTime() - 60000) : now;
    return { fromDay: dayKey(since), fromTime: clock(since), toDay: dayKey(last), toTime: before ? clock(last) : "23:59" };
  }
  if (range.since) [fields.fromDay, fields.fromTime] = range.since.split("T");
  if (range.until) [fields.toDay, fields.toTime] = range.until.split("T");
  return fields;
}

// zoneLabel is the offset of this machine at an instant, "UTC+8".
export function zoneLabel(at = new Date()) {
  const offset = -at.getTimezoneOffset();
  const hours = Math.floor(Math.abs(offset) / 60);
  const minutes = Math.abs(offset) % 60;
  return "UTC" + (offset < 0 ? "−" : "+") + hours + (minutes ? ":" + two(minutes) : "");
}
