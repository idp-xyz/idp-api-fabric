// What the tables, the pagers, the time ranges and the audit filters decide
// without a page. Run by TestPortalPartLogic, or:
// node --test cmd/fabric-portal/testdata/parts_test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { filterCount, readFilters, requestParams, writeFilters } from "../web/audit-model.js";
import {
  addDays, addMonths, checkRange, clockText, dateText, dayHeading, dayKey, fieldsOf, fullTime, isDay, monthGrid, rangeLabel, readRange, resolveRange, writeRange,
  zoneLabel,
} from "../web/date-model.js";
import { readQuery, writeQuery } from "../web/route-model.js";
import {
  comparers, cursorPages, knownSort, pageCount, pageForSize, pageSlots, rangeText, readTableQuery, writeTableQuery,
} from "../web/table-model.js";

// Local times, so that the assertions hold in any zone.
const at = (y, m, d, h = 0, min = 0) => new Date(y, m - 1, d, h, min);
const local = date => date && [dayKey(date), date.getHours(), date.getMinutes()].join(" ");
const span = (range, now) => Object.values(resolveRange(range, now)).map(local);

test("page numbers keep to seven places around the current one", () => {
  assert.deepEqual(pageSlots(1, 1), [1]);
  assert.deepEqual(pageSlots(3, 7), [1, 2, 3, 4, 5, 6, 7]);
  assert.deepEqual(pageSlots(1, 8), [1, 2, 3, 4, 5, "…", 8]);
  assert.deepEqual(pageSlots(5, 12), [1, "…", 4, 5, 6, "…", 12]);
  assert.deepEqual(pageSlots(9, 12), [1, "…", 8, 9, 10, 11, 12]);
  for (let count = 1; count < 30; count++) {
    for (let current = 1; current <= count; current++) {
      const slots = pageSlots(current, count);
      assert.ok(slots.length <= 7 && slots.includes(current) && slots[0] === 1 && slots.at(-1) === count);
    }
  }
});

test("a pager says which of how many, and keeps the first row when the size changes", () => {
  assert.equal(rangeText(0, 25, 51, "个"), "第 1–25 个，共 51 个");
  assert.equal(rangeText(2, 25, 51, "个"), "第 51–51 个，共 51 个");
  assert.equal(rangeText(0, 25, 8, "人"), "共 8 人");
  assert.equal(pageCount(0, 25), 1);
  assert.equal(pageCount(50, 25), 2);
  assert.equal(pageForSize(2, 25, 100), 0);
  assert.equal(pageForSize(1, 100, 25), 4);
});

test("values sort as text with numbers in it, as numbers and as instants", () => {
  assert.deepEqual(["v10", "v2", "V1"].sort(comparers.text), ["V1", "v2", "v10"]);
  assert.deepEqual([10, 9, 100].sort(comparers.number), [9, 10, 100]);
  assert.deepEqual(["2026-12-01T01:00:00+08:00", "2026-11-30T16:00:00Z"].sort(comparers.time),
    ["2026-11-30T16:00:00Z", "2026-12-01T01:00:00+08:00"]);
});

test("pages read by token stay, and one further on is walked to", async () => {
  const asked = [];
  const pages = cursorPages(async (token, size) => {
    asked.push(token + "/" + size);
    const n = Number(token || 0);
    return { items: [n], next_page_token: n < 3 ? String(n + 1) : "" };
  }, 25);
  assert.deepEqual(await pages.read(2), { index: 2, items: [2], more: true });
  assert.deepEqual(await pages.read(0), { index: 0, items: [0], more: true });
  assert.deepEqual(asked, ["/25", "1/25", "2/25"]);
  assert.deepEqual(await pages.read(9), { index: 3, items: [3], more: false });
  assert.equal(asked.length, 4);
});

test("an abandoned read keeps nothing", async () => {
  const controller = new AbortController();
  let reads = 0;
  const pages = cursorPages(async () => {
    reads++;
    controller.abort();
    return { items: [], next_page_token: "" };
  }, 25);
  await assert.rejects(pages.read(0, controller.signal));
  await pages.read(0);
  assert.equal(reads, 2);
});

test("an address keeps path and filters apart", () => {
  const hash = writeQuery(["settings", "audit", "p"], { issuer: "http://a.example/x?y=1&z", page: "", size: undefined, range: "7d" });
  const parts = hash.slice(1).split("/").map(decodeURIComponent);
  assert.deepEqual(readQuery(parts), { path: ["settings", "audit", "p"], query: { issuer: "http://a.example/x?y=1&z", range: "7d" } });
});

test("sorting and paging are written only where they differ from how a table opens", () => {
  const opens = { sort: [{ id: "at", desc: true }], size: 25 };
  assert.deepEqual(writeTableQuery({ sort: [{ id: "at", desc: true }], page: 0, size: 25 }, opens), { sort: "", page: "", size: "" });
  const state = { sort: [{ id: "name", desc: false }], page: 2, size: 50 };
  const query = writeTableQuery(state, opens);
  assert.deepEqual(query, { sort: "name", page: "3", size: "50" });
  assert.deepEqual(readTableQuery(query, opens), state);
  assert.deepEqual(readTableQuery({ sort: "-n", page: "-1", size: "7" }, opens), { sort: [{ id: "n", desc: true }], page: 0, size: 25 });
});

test("a sort by a column the table does not have, or cannot sort, is dropped", () => {
  const columns = [{ id: "name", sort: "text" }, { id: "note" }, { id: "env", columns: [{ id: "at", sort: "time" }] }];
  const by = id => knownSort([{ id, desc: true }], columns);
  assert.deepEqual(by("name"), [{ id: "name", desc: true }]);
  assert.deepEqual(by("at"), [{ id: "at", desc: true }]);
  for (const id of ["nonsense", "note", "env"]) assert.deepEqual(by(id), [], id);
  assert.deepEqual(knownSort(undefined, columns), []);
});

test("days are stepped on the calendar across months, years and leap years", () => {
  assert.equal(addDays("2026-12-31", 1), "2027-01-01");
  assert.equal(addDays("2028-03-01", -1), "2028-02-29");
  assert.equal(addMonths("2026-01-31", 1), "2026-02-28");
  assert.equal(addMonths("2028-01-31", 1), "2028-02-29");
  assert.equal(addMonths("2026-12-15", 1), "2027-01-15");
  assert.equal(addMonths("2026-01-15", -13), "2024-12-15");
  assert.ok(isDay("2028-02-29"));
  for (const text of ["2026-02-29", "2026-13-01", "2026-1-1", "", "0999-01-01"]) assert.ok(!isDay(text), text);
});

test("a month is laid out in weeks from Monday", () => {
  const february = monthGrid("2027-02"); // starts on a Monday, four weeks
  assert.equal(february.length, 4);
  assert.equal(february[0][0], "2027-02-01");
  const december = monthGrid("2026-12"); // starts on a Tuesday
  assert.deepEqual(december[0].slice(0, 2), [null, "2026-12-01"]);
  assert.equal(december.flat().filter(Boolean).length, 31);
  assert.ok(december.every(week => week.length === 7));
});

test("presets are taken from now, on the local calendar", () => {
  const now = at(2027, 1, 3, 15, 30);
  assert.deepEqual(span({ preset: "today" }, now), ["2027-01-03 0 0", null]);
  assert.deepEqual(span({ preset: "yesterday" }, now), ["2027-01-02 0 0", "2027-01-03 0 0"]);
  assert.deepEqual(span({ preset: "7d" }, now), ["2026-12-28 0 0", null]);
  assert.deepEqual(span({ preset: "30d" }, now), ["2026-12-05 0 0", null]);
  assert.deepEqual(span({ preset: "month" }, now), ["2027-01-01 0 0", null]);
  assert.deepEqual(span({ preset: "lastmonth" }, now), ["2026-12-01 0 0", "2027-01-01 0 0"]);
  assert.equal(now - resolveRange({ preset: "1h" }, now).since, 3600000);
  assert.deepEqual(span(null, now), [null, null]);
});

test("the minute a range ends at is in it", () => {
  assert.deepEqual(span({ since: "2026-12-01T00:00", until: "2026-12-07T23:59" }), ["2026-12-01 0 0", "2026-12-08 0 0"]);
  assert.deepEqual(span({ since: "", until: "2028-02-28T23:59" }), [null, "2028-02-29 0 0"]);
});

test("a day of daylight saving is still one day", () => {
  // Meaningful with TZ=America/New_York, true everywhere.
  const spring = resolveRange({ preset: "yesterday" }, at(2027, 3, 15, 12));
  assert.deepEqual([local(spring.since), local(spring.before)], ["2027-03-14 0 0", "2027-03-15 0 0"]);
  assert.deepEqual(span({ preset: "7d" }, at(2026, 11, 4, 0, 30)), ["2026-10-29 0 0", null]);
  const autumn = resolveRange({ since: "2026-11-01T00:00", until: "2026-11-01T23:59" });
  assert.equal(local(autumn.before), "2026-11-02 0 0");
  if (process.env.TZ === "America/New_York") {
    assert.equal((spring.before - spring.since) / 3600000, 23);
    assert.equal((autumn.before - autumn.since) / 3600000, 25);
    assert.equal(zoneLabel(at(2026, 12, 1)), "UTC−5");
  }
  if (process.env.TZ === "Asia/Kolkata") assert.equal(zoneLabel(at(2026, 12, 1)), "UTC+5:30");
});

test("a range is kept in the address as it was chosen", () => {
  for (const range of [{ preset: "7d" }, { since: "2026-12-01T00:00", until: "" }, null]) {
    assert.deepEqual(readRange(writeRange(range)), range);
  }
  assert.equal(readRange({ range: "8d" }), null);
  assert.equal(readRange({ since: "2026-02-30T00:00", until: "soon" }), null);
  assert.equal(readRange({ since: "2026-12-02T00:00", until: "2026-12-01T00:00" }), null);
});

test("a range is named with the year only when it is another one", () => {
  const now = at(2026, 12, 22);
  assert.equal(rangeLabel(null, now), "全部时间");
  assert.equal(rangeLabel({ preset: "7d" }, now), "近 7 天");
  assert.equal(rangeLabel({ since: "2026-12-01T00:00", until: "2026-12-07T23:59" }, now), "12-01 至 12-07");
  assert.equal(rangeLabel({ since: "2026-12-01T00:00", until: "2026-12-07T12:00" }, now), "12-01 00:00 至 12-07 12:00");
  assert.equal(rangeLabel({ since: "2025-12-31T00:00", until: "2026-01-02T23:59" }, now), "2025-12-31 至 2026-01-02");
  assert.equal(rangeLabel({ since: "2026-12-01T09:00", until: "" }, now), "12-01 09:00 起");
  assert.equal(rangeLabel({ since: "", until: "2026-12-01T23:59" }, now), "至 12-01");
});

test("the four boxes make a range or say what is wrong", () => {
  const boxes = (fromDay, fromTime, toDay, toTime) => checkRange({ fromDay, fromTime, toDay, toTime });
  assert.deepEqual(boxes("2026-12-01", "", "2026-12-07", ""), { range: { since: "2026-12-01T00:00", until: "2026-12-07T23:59" } });
  assert.deepEqual(boxes("", "00:00", "", "23:59"), { range: null });
  assert.deepEqual(Object.keys(boxes("2026-2-1", "24:00", "x", "9:00").errors), ["fromDay", "fromTime", "toDay", "toTime"]);
  assert.deepEqual(Object.keys(boxes("2026-12-07", "00:00", "2026-12-01", "23:59").errors), ["order"]);
  assert.ok(boxes("2026-12-01", "10:00", "2026-12-01", "09:59").errors.order);
  assert.ok(boxes("2026-12-01", "10:00", "2026-12-01", "10:00").range);
});

test("the boxes show what a preset covers", () => {
  const now = at(2026, 12, 22, 15, 30);
  assert.deepEqual(fieldsOf({ preset: "lastmonth" }, now),
    { fromDay: "2026-11-01", fromTime: "00:00", toDay: "2026-11-30", toTime: "23:59" });
  assert.deepEqual(fieldsOf({ preset: "1h" }, now),
    { fromDay: "2026-12-22", fromTime: "14:30", toDay: "2026-12-22", toTime: "23:59" });
});

test("audit filters go to the address and, resolved, to the request", () => {
  const filters = readFilters({
    action: "release.prepare", outcome: "DENIED", actor: " alice ", issuer: "https://sso.example", range: "yesterday",
    type: "APIAsset", resource: "1C9A4E7B-52D0-4F8E-B6A1-90C3D2E4F5A6",
  });
  assert.equal(filterCount(filters), 6);
  assert.deepEqual(readFilters(writeFilters(filters)), filters);
  const params = requestParams(filters, at(2026, 12, 22, 8));
  assert.equal(params.get("actor_subject"), "alice");
  assert.equal(params.get("actor_issuer"), "https://sso.example");
  assert.equal(params.get("resource_id"), "1c9a4e7b-52d0-4f8e-b6a1-90c3d2e4f5a6");
  assert.equal(params.get("recorded_since"), at(2026, 12, 21).toISOString());
  assert.equal(params.get("recorded_before"), at(2026, 12, 22).toISOString());
  assert.equal(requestParams(readFilters({})).toString(), "");
});

test("an audit filter the server would refuse is left out", () => {
  const filters = readFilters({ action: "Release", outcome: "MAYBE", type: "a b", resource: "12", since: "soon" });
  assert.equal(filterCount(filters), 0);
  assert.equal(filterCount(readFilters({ issuer: "https://sso.example" })), 1);
});

test("days and times say the year only when it is another one", () => {
  const now = at(2026, 12, 22);
  assert.equal(dayHeading(at(2026, 11, 23), now), "11 月 23 日 星期一");
  assert.equal(dayHeading(at(2025, 12, 31), now), "2025 年 12 月 31 日 星期三");
  assert.equal(dayHeading(new Date(2026, 11, 22, 1), now), "今天 12 月 22 日 星期二");
  assert.equal(dayHeading(new Date(2026, 11, 21, 23), now), "昨天 12 月 21 日 星期一");
  assert.equal(dateText(new Date(2026, 10, 23, 13), now), "11-23");
  assert.equal(dateText(new Date(2025, 0, 2, 3), now), "2025-01-02");
  assert.equal(fullTime(new Date(2026, 0, 2, 3, 4, 5)), "2026-01-02 03:04:05");
  assert.equal(clockText(new Date(2026, 10, 23, 3, 4, 5)), "03:04:05");
});
