// The button that picks a range of time: presets, a calendar of one or two
// months and four boxes to type in, in a popover.
import {
  addDays, addMonths, checkRange, dayKey, fieldsOf, isDay, monthGrid, presets, rangeLabel, weekday, zoneLabel,
} from "./date-model.js";
import { popover } from "./popover.js";
import { button, node } from "./workbench.js";

const narrow = matchMedia("(max-width: 40rem)");
const fullDay = new Intl.DateTimeFormat("zh-CN", { dateStyle: "full", timeZone: "UTC" });
const boxes = [["fromDay", "开始日期", "如 2026-12-01", 10], ["fromTime", "开始时间", "00:00", 5],
  ["toDay", "结束日期", "如 2026-12-07", 10], ["toTime", "结束时间", "23:59", 5]];
let next = 0;

// dateRange returns { element, set(range), value() }. change is called when
// the reader applies, picks a preset or clears.
export function dateRange({ id = "range-" + ++next, label = "时间", change }) {
  let range = null;
  let fields = fieldsOf(null);
  let view = dayKey(new Date()).slice(0, 7); // the month on the left
  let cursor = dayKey(new Date()); // the day the arrow keys are on
  let hover = "";

  const element = node("div", "", "date-range");
  const trigger = button("", "date-trigger", "calendar");
  const shown = node("span");
  trigger.append(shown);
  trigger.dataset.f = id;
  const clear = button("", "ib", "close");
  clear.setAttribute("aria-label", "清除时间区间");
  clear.title = "清除时间区间";
  clear.dataset.f = id + "-clear";
  const pop = popover(trigger, { label: "选择时间区间", className: "date-pop", opening });

  const list = node("div", "", "date-presets");
  list.setAttribute("role", "group");
  list.setAttribute("aria-label", "快捷选择");
  const presetButtons = presets.map(([key, words]) => {
    const control = button(words);
    control.onclick = () => commit(key ? { preset: key } : null);
    list.append(control);
    return [key, control];
  });

  const months = node("div", "", "date-months");
  const inputs = {};
  const notes = {};
  const typed = node("div", "", "date-fields");
  for (const [name, words, example, length] of boxes) {
    const input = node("input");
    input.id = id + "-" + name;
    input.maxLength = length;
    input.placeholder = example;
    input.autocomplete = "off";
    input.spellcheck = false;
    const note = node("small", "", "field-error");
    note.id = input.id + "-note";
    input.setAttribute("aria-describedby", note.id);
    const caption = node("label", words);
    caption.htmlFor = input.id;
    const field = node("div", "", "date-field");
    field.append(caption, input, note);
    typed.append(field);
    inputs[name] = input;
    notes[name] = note;
    input.oninput = () => {
      fields[name] = input.value;
      const day = input.value.trim();
      if (name.endsWith("Day") && isDay(day)) reveal(day);
      judge(false);
      drawMonths();
    };
    // What is wrong is said when the box is left, not while it is typed in.
    input.onchange = () => judge(true);
    input.onkeydown = event => {
      if (event.key === "Enter" && !event.isComposing) {
        event.preventDefault();
        apply();
      }
    };
  }

  const zone = node("p", "按本机时区（" + zoneLabel() + "），起止两端都包含在内。", "hint");
  const wrong = node("p", "", "field-error");
  wrong.id = id + "-wrong";
  wrong.setAttribute("role", "alert");
  const cancel = button("取消");
  cancel.onclick = () => pop.close();
  const done = button("应用", "primary");
  done.setAttribute("aria-describedby", wrong.id);
  done.onclick = apply;
  const actions = node("div", "", "date-actions");
  actions.append(cancel, done);
  const main = node("div", "", "date-main");
  main.append(months, typed, wrong, zone, actions);
  pop.element.append(list, main);
  element.append(trigger, clear, pop.element);

  function paint() {
    shown.textContent = rangeLabel(range);
    trigger.setAttribute("aria-label", label + "：" + rangeLabel(range));
    element.classList.toggle("set", Boolean(range));
    clear.hidden = !range;
  }

  function commit(value) {
    range = value;
    paint();
    pop.close();
    change?.(range);
  }

  clear.onclick = () => {
    trigger.focus();
    commit(null);
  };

  function opening() {
    fields = fieldsOf(range);
    hover = "";
    cursor = fields.fromDay || dayKey(new Date());
    // The month the range ends in stands on the right.
    const last = (fields.toDay || cursor).slice(0, 7);
    view = !narrow.matches && cursor.slice(0, 7) === last ? addMonths(cursor, -1).slice(0, 7) : cursor.slice(0, 7);
    for (const [name, input] of Object.entries(inputs)) input.value = fields[name];
    for (const [key, control] of presetButtons) {
      const on = key === (range ? range.preset : "");
      control.setAttribute("aria-pressed", String(on));
      control.toggleAttribute("data-first", on);
    }
    if (range && !range.preset) presetButtons[0][1].toggleAttribute("data-first", true);
    judge(true);
    drawMonths();
  }

  // judge marks what is wrong; say: also in words beside the boxes.
  function judge(say) {
    const { errors = {}, range: picked } = checkRange(fields);
    for (const [name, input] of Object.entries(inputs)) {
      const words = errors[name] || "";
      if (say || !words) {
        notes[name].textContent = words;
        if (words) input.setAttribute("aria-invalid", "true");
        else input.removeAttribute("aria-invalid");
      }
    }
    const blocked = Boolean(Object.keys(errors).length);
    wrong.textContent = errors.order || (blocked && say ? "改正后才能应用。" : "");
    done.setAttribute("aria-disabled", String(blocked));
    return { blocked, picked };
  }

  function apply() {
    const { blocked, picked } = judge(true);
    if (!blocked) commit(picked);
  }

  const count = () => narrow.matches ? 1 : 2;

  // reveal brings the month of a day into the view.
  function reveal(day) {
    const month = day.slice(0, 7);
    const last = addMonths(view + "-01", count() - 1).slice(0, 7);
    if (month < view) view = month;
    else if (month > last) view = addMonths(day, 1 - count()).slice(0, 7);
  }

  // The first press names the start, the second the end; a press before the
  // start names a new start.
  function pick(day) {
    if (!fields.fromDay || fields.toDay || day < fields.fromDay) {
      fields.fromDay = day;
      fields.toDay = "";
    } else fields.toDay = day;
    hover = "";
    cursor = day;
    inputs.fromDay.value = fields.fromDay;
    inputs.toDay.value = fields.toDay;
    judge(true);
    drawMonths(true);
  }

  function marks() {
    const from = isDay(fields.fromDay) ? fields.fromDay : "";
    const to = isDay(fields.toDay) ? fields.toDay : from && hover >= from ? hover : from;
    for (const cell of months.querySelectorAll("td[data-day]")) {
      const day = cell.dataset.day;
      const end = day === from || day === fields.toDay;
      const inside = Boolean(from) && day >= from && day <= to;
      cell.classList.toggle("from", inside && day === from);
      cell.classList.toggle("to", inside && day === to);
      cell.classList.toggle("in", inside);
      cell.setAttribute("aria-selected", String(end || inside && Boolean(fields.toDay)));
    }
  }

  function arrow(name, words, step) {
    const control = button("", "ib " + (step < 0 ? "prev" : "next"), name);
    control.setAttribute("aria-label", words);
    control.dataset.f = id + "-" + (step < 0 ? "prev" : "next");
    control.onclick = () => {
      view = addMonths(view + "-01", step).slice(0, 7);
      cursor = addMonths(cursor, step);
      drawMonths();
    };
    return control;
  }

  // The year and the month of a heading are chosen from, to go far at once.
  function heading(month, offset) {
    const [year, number] = month.split("-").map(Number);
    const title = node("div", "", "date-title");
    const select = (name, words, from, to, value) => {
      const box = node("select");
      box.setAttribute("aria-label", words);
      box.dataset.f = id + "-" + name + "-" + offset;
      for (let item = from; item <= to; item++) box.add(new Option(item + (name === "year" ? " 年" : " 月"), item));
      box.value = value;
      box.onchange = () => {
        const chosen = { year, month: number, [name]: Number(box.value) };
        const wanted = chosen.year + "-" + String(chosen.month).padStart(2, "0");
        view = addMonths(wanted + "-01", -offset).slice(0, 7);
        cursor = wanted + "-01";
        drawMonths();
      };
      return box;
    };
    const now = new Date().getFullYear();
    title.append(select("year", "年份", Math.min(year, now - 10), Math.max(year, now + 1), year),
      select("month", "月份", 1, 12, number));
    return title;
  }

  // drawMonths draws the calendar again, keeping the focus; follow moves it to
  // the day of the cursor.
  function drawMonths(follow = false) {
    const active = months.contains(document.activeElement) ? document.activeElement.dataset.f : "";
    const today = dayKey(new Date());
    const visible = Array.from({ length: count() }, (_, i) => addMonths(view + "-01", i).slice(0, 7));
    if (!visible.includes(cursor.slice(0, 7))) cursor = visible[0] + cursor.slice(7, 8) + "01";
    months.replaceChildren(...visible.map((month, offset) => {
      const box = node("div", "", "date-month");
      const head = node("div", "", "date-head");
      head.append(offset ? node("span") : arrow("prev", "上个月", -1), heading(month, offset),
        offset === visible.length - 1 ? arrow("open", "下个月", 1) : node("span"));
      const grid = node("table", "", "date-grid");
      grid.setAttribute("role", "grid");
      grid.setAttribute("aria-label", month.replace("-", " 年 ") + " 月");
      const names = node("tr");
      for (const name of "一二三四五六日") {
        const cell = node("th", name);
        cell.scope = "col";
        cell.abbr = "星期" + name;
        names.append(cell);
      }
      const thead = node("thead");
      thead.append(names);
      const body = node("tbody");
      for (const week of monthGrid(month)) {
        const row = node("tr");
        for (const day of week) {
          const cell = node("td");
          if (day) {
            cell.dataset.day = day;
            const control = button(String(Number(day.slice(8))));
            control.dataset.f = id + "-" + day;
            control.tabIndex = day === cursor ? 0 : -1;
            control.setAttribute("aria-label", fullDay.format(new Date(day + "T00:00:00Z")));
            if (day === today) control.setAttribute("aria-current", "date");
            control.onclick = () => pick(day);
            control.onpointerenter = () => {
              hover = day;
              marks();
            };
            control.onfocus = () => {
              hover = cursor = day;
              for (const other of months.querySelectorAll("td button")) other.tabIndex = other === control ? 0 : -1;
              marks();
            };
            cell.append(control);
          }
          row.append(cell);
        }
        body.append(row);
      }
      grid.append(thead, body);
      box.append(head, grid);
      return box;
    }));
    marks();
    const wanted = follow ? id + "-" + cursor : active;
    if (wanted) months.querySelector("[data-f=\"" + wanted + "\"]")?.focus({ preventScroll: true });
    pop.place();
  }

  months.addEventListener("pointerleave", () => {
    hover = "";
    marks();
  });
  months.addEventListener("keydown", event => {
    if (!event.target.closest("td")) return;
    const moves = {
      ArrowLeft: () => addDays(cursor, -1), ArrowRight: () => addDays(cursor, 1),
      ArrowUp: () => addDays(cursor, -7), ArrowDown: () => addDays(cursor, 7),
      Home: () => addDays(cursor, -weekday(cursor)), End: () => addDays(cursor, 6 - weekday(cursor)),
      PageUp: () => addMonths(cursor, event.shiftKey ? -12 : -1), PageDown: () => addMonths(cursor, event.shiftKey ? 12 : 1),
    };
    if (!Object.hasOwn(moves, event.key)) return;
    event.preventDefault();
    cursor = moves[event.key]();
    reveal(cursor);
    drawMonths(true);
  });
  narrow.addEventListener("change", () => {
    if (pop.element.matches(":popover-open")) drawMonths();
  });

  paint();
  return {
    element,
    set(value) {
      range = value;
      paint();
    },
    value: () => range,
  };
}
