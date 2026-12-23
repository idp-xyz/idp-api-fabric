// The "更新记录" of one API: its announcements and published versions in one
// line of time, and beside it what the chosen one says. Also the announcements
// still in force, for the top of the API's page.
import { environmentName } from "./board-model.js";
import { changeWords } from "./compare.js";
import { placeNodes } from "./contract-fields.js";
import { dayKey, fullTime, shortTime } from "./date-model.js";
import { person } from "./person.js";
import { dataTable } from "./table.js";
import { announce } from "./usage.js";
import { announcementText, releaseSummary, timeline } from "./usage-model.js";
import {
  acknowledgeButtons, announcementLink, announcementPath, kindTag, ownerCell, stacked, withdrawPanel,
} from "./usage-parts.js";
import { api, assetPath, badge, button, copyButton, loading, node, page, timeText } from "./workbench.js";

const audienceWords = { internal: "内部门户", partner: "合作方门户", public: "公开门户" };

async function announcements(path, signal, current = false) {
  const items = [];
  let token;
  let mayPublish = false;
  do {
    const answer = await page(path + "/announcements" + (current ? "?current=true" : ""), 100, token, signal);
    items.push(...answer.items);
    mayPublish = answer.may_publish;
    token = answer.next_page_token;
  } while (token);
  return { items, mayPublish };
}

export function banner(context, asset, open) {
  const element = node("div", "", "current-announcements");
  let request;
  async function load() {
    request?.abort();
    request = new AbortController();
    const signal = AbortSignal.any([request.signal, context.signal]);
    try {
      const { items } = await announcements(assetPath(asset.product_id, asset.api_asset_id), signal, true);
      if (signal.aborted) return;
      const focused = element.contains(document.activeElement) ? document.activeElement.dataset.f : "";
      // Those still to confirm first; beyond two the rest is in the history.
      const shown = [...items].sort((a, b) => Boolean(b.awaiting.length) - Boolean(a.awaiting.length))
        .slice(0, items.length > 3 ? 2 : 3);
      element.replaceChildren(...shown.map(item => {
        const box = node("div", "", "current-announcement " + item.kind.toLowerCase());
        const words = node("p");
        words.append(kindTag(item.kind), " ", node("strong", item.title),
          item.effective_on ? node("span", " · " + item.effective_on + " 生效", "mut") : "");
        const read = button("看全文", "small");
        read.setAttribute("aria-label", "看全文：" + item.title);
        read.dataset.f = "banner-" + item.announcement_id;
        read.onclick = () => open("n." + item.announcement_id);
        box.append(words, read, acknowledgeButtons(context, item));
        return box;
      }));
      if (items.length > shown.length) {
        const rest = button("另有 " + (items.length - shown.length) + " 条有效公告", "small ghost current-more");
        rest.dataset.f = "banner-more";
        rest.onclick = () => open("n." + items.find(item => !shown.includes(item)).announcement_id);
        element.append(rest);
      }
      if (focused) element.querySelector("[data-f=\"" + CSS.escape(focused) + "\"]")?.focus({ preventScroll: true });
    } catch { /* the history tab says what could not be read */ }
  }
  return { element, reload: load, first: load() };
}

export function historyTab(context, asset, { selected, onSelect, openVersion }) {
  const element = node("div", "", "api-history");
  const path = assetPath(asset.product_id, asset.api_asset_id);
  const head = node("div", "", "tab-head");
  const publish = button("发公告", "go", "plus");
  publish.dataset.f = "history-announce";
  publish.hidden = true;
  publish.onclick = () => announce(asset);
  head.append(node("p", "公告和发布过文档的版本，按时间从新到旧。", "mut"), publish);
  const notices = node("div");
  const grid = node("div", "", "history");
  const line = node("ol", "", "history-list");
  line.setAttribute("aria-label", "公告和版本");
  const older = button("更早的版本", "small");
  older.dataset.f = "history-older";
  const aside = node("div", "", "history-line");
  aside.append(line, older);
  const detail = node("article", "", "history-detail");
  detail.tabIndex = -1;
  grid.append(aside, detail);
  element.append(head, notices, grid);
  notices.append(loading("正在读取…"));
  grid.hidden = true;

  let news = [];
  let releases = [];
  let next = "";
  let mayPublish = false;
  let chosen = selected || "";
  let request;
  let drawn = "";
  const changelog = (token, signal) => api(path + "/changelog?page_size=20" + (token ? "&page_token=" + encodeURIComponent(token) : ""), { signal });

  const items = () => timeline(news, releases, Boolean(next));
  const found = () => !chosen || items().some(item => item.key === chosen);

  // readTo reads older versions until done says so, at most ten pages.
  async function readTo(done, signal) {
    for (let pages = 0; next && !done() && pages < 10; pages++) {
      const more = await changelog(next, signal);
      if (signal.aborted) return;
      releases.push(...more.items);
      next = more.next_page_token || "";
    }
  }

  function entry(item) {
    const row = node("li");
    const control = node("button", "", "history-item");
    control.type = "button";
    control.dataset.f = "history-" + item.key;
    if (item.key === chosen) control.setAttribute("aria-current", "true");
    const top = node("span", "", "history-top");
    if (item.release) {
      top.append(node("span", "版本", "kind kind-version"), node("strong", item.release.version));
      if (item.release.publications.some(one => one.current)) top.append(badge("ACTIVE", "生效中"));
      if (item.release.blocked) top.append(badge("BLOCKED", "已阻断"));
      control.append(top, node("span", releaseSummary(item.release), "history-words"));
    } else {
      const { announcement } = item;
      top.append(kindTag(announcement.kind), node("strong", announcement.title));
      if (announcement.withdrawn_at) top.append(badge("WITHDRAWN", "已撤回"));
      else if (announcement.awaiting.length) top.append(badge("IN_REVIEW", "待确认"));
      control.append(top);
      control.classList.toggle("withdrawn", Boolean(announcement.withdrawn_at));
    }
    control.append(node("small", shortTime(item.at)));
    control.onclick = () => {
      chosen = item.key;
      onSelect(chosen);
      draw();
      // Narrow, what was chosen is read above the list.
      if (getComputedStyle(grid).gridTemplateColumns.split(" ").length === 1) detail.scrollIntoView({ block: "start" });
      detail.focus({ preventScroll: true });
    };
    row.append(control);
    return row;
  }

  function versionDetail(release) {
    const { changes } = release;
    const title = node("h2", "版本 " + release.version);
    const see = button("查看这个版本的字段", "small", "open");
    see.dataset.f = "history-see";
    see.onclick = () => openVersion(release.release_id) || context.toast("这个版本现在读不到契约。");
    const where = node("ul", "", "publications");
    for (const one of release.publications) {
      const row = node("li");
      const words = node("p");
      words.append((one.action === "RESTORE" ? "恢复到" : "发布到") + audienceWords[one.audience] + " · " + environmentName(one.environment),
        one.current ? " " : "", one.current ? badge("ACTIVE", "生效中") : "");
      const meta = node("p", "", "mut");
      meta.append(timeText(one.at, fullTime(one.at)), one.reason ? " · 发布说明：" + one.reason : "");
      row.append(words, meta);
      where.append(row);
    }
    const parts = [title, see, where, node("h3", changes.compared_version ? "和版本 " + changes.compared_version + " 相比" : "改动")];
    if (changes.status !== "COMPARED") {
      parts.push(node("p", changes.status === "FIRST" ? "这是第一个发布的版本，没有可以对比的。"
        : "这个版本或它前一个版本的访问已阻断，不提供改动。", "mut"));
      return parts;
    }
    parts.push(node("p", releaseSummary(release), "history-count"));
    const rows = node("ul", "", "changes-list");
    for (const change of changes.items) {
      const words = changeWords(change);
      const row = node("li");
      const text = node("div");
      text.append(node("p", words.text));
      if (words.where) {
        const place = node("p", "", "mut where");
        place.append(...placeNodes(words.where));
        text.append(place);
      }
      row.append(node("span", words.tag, "tag " + words.tone), text);
      rows.append(row);
    }
    if (changes.items.length) parts.push(rows);
    if (changes.truncated) parts.push(node("p", "改动太多，这里只列出一部分。", "hint"));
    return parts;
  }

  // Who has and has not confirmed, for those who announce.
  function recipients(announcement) {
    const box = node("div", "", "recipients-box");
    const table = dataTable({
      id: "announcement-recipients", caption: "使用方确认情况", stack: "40rem", page: { sizes: [25, 50, 100] },
      rowId: item => item.consumer.consumer_id, empty: { text: "现在没有需要确认的使用方。" },
      columns: [
        { id: "consumer", header: "使用方", className: "fit", rowHeader: true, card: "lead", cell: item => item.consumer.name },
        { id: "environments", header: "环境", className: "fit", cell: item => item.environments.map(environmentName).join("、") || "—" },
        { id: "state", header: "确认", className: "fit", card: "head", sort: "number", value: item => item.acknowledged_at ? 1 : 0,
          cell: item => item.acknowledged_at
            ? stacked(badge("APPROVED", "已确认"), node("small", shortTime(item.acknowledged_at) + " · " + personText(item)))
            : badge("IN_REVIEW", "未确认") },
        { id: "owner", header: "负责人 · 联系方式", className: "words rest", cell: item => ownerCell(item.consumer) },
      ],
    });
    const count = node("p", "", "mut");
    box.append(node("h3", "确认情况"), count, table.element);
    async function load() {
      table.loading(true);
      try {
        const rows = [];
        let token;
        do {
          const answer = await page(announcementPath(announcement) + "/acknowledgements", 100, token, context.signal);
          rows.push(...answer.items);
          token = answer.next_page_token;
        } while (token);
        count.textContent = "已确认 " + rows.filter(row => row.acknowledged_at).length + "，共 " + rows.length + " 个使用方。";
        table.setRows(rows);
      } catch (error) {
        table.error(error.message, load);
      }
    }
    load();
    return box;
  }

  const personText = item => item.acknowledged_by ? person(item.acknowledged_by).textContent : "";

  function newsDetail(announcement) {
    const title = node("h2");
    title.append(kindTag(announcement.kind), " ", announcement.title);
    const meta = node("p", "", "mut");
    meta.append(person(announcement.published_by), " 发布于 ", timeText(announcement.published_at, fullTime(announcement.published_at)),
      announcement.effective_on ? " · " + announcement.effective_on + " 生效" : "");
    const parts = [title, meta];
    if (announcement.withdrawn_at) {
      parts.push(node("p", "已撤回（" + dayKey(new Date(announcement.withdrawn_at)) + "）：" + announcement.withdrawal_reason, "notice"));
    }
    parts.push(node("p", announcement.body, "prose"));
    if (announcement.awaiting.length) parts.push(acknowledgeButtons(context, announcement));
    const tools = node("div", "", "row-actions");
    const link = announcementLink(asset.product_id, asset.api_asset_id, announcement.announcement_id);
    const text = announcementText(announcement, asset.display_name, link);
    const source = node("pre", text, "paste");
    source.hidden = true;
    const copy = copyButton("复制文字", () => text, source);
    copy.addEventListener("click", () => setTimeout(() => {
      if (copy.textContent.includes("手动")) source.hidden = false;
    }, 100));
    tools.append(copy);
    if (mayPublish && !announcement.withdrawn_at) {
      const withdraw = button("撤回公告", "small red");
      withdraw.dataset.f = "history-withdraw";
      withdraw.onclick = () => withdrawPanel(context, announcement);
      tools.append(withdraw);
    }
    parts.push(tools, source);
    if (mayPublish) parts.push(recipients(announcement));
    return parts;
  }

  function draw() {
    const shown = items();
    if (!shown.some(item => item.key === chosen)) chosen = shown[0]?.key || "";
    const focused = element.contains(document.activeElement) ? document.activeElement.dataset.f : "";
    line.replaceChildren(...shown.map(entry));
    older.hidden = !next;
    const item = shown.find(one => one.key === chosen);
    // What was read into the detail stays until it says something else.
    const says = JSON.stringify([item, mayPublish]);
    if (says !== drawn) {
      drawn = says;
      detail.replaceChildren(...item ? item.release ? versionDetail(item.release) : newsDetail(item.announcement) : []);
    }
    detail.setAttribute("aria-label", item ? item.release ? "版本 " + item.release.version : "公告：" + item.announcement.title : "");
    grid.hidden = !shown.length;
    publish.hidden = !mayPublish;
    if (focused) element.querySelector("[data-f=\"" + CSS.escape(focused) + "\"]")?.focus({ preventScroll: true });
  }

  async function load() {
    request?.abort();
    request = new AbortController();
    const signal = AbortSignal.any([request.signal, context.signal]);
    const settle = promise => promise.then(value => ({ value }), error => ({ error }));
    const [told, first] = await Promise.all([settle(announcements(path, signal)), settle(changelog("", signal))]);
    if (signal.aborted) return;
    news = told.value?.items || [];
    mayPublish = told.value?.mayPublish || false;
    const before = releases.length;
    releases = first.value?.items || [];
    next = first.value?.next_page_token || "";
    // What was read before is read again, and as far as what is chosen.
    try {
      await readTo(() => releases.length >= before && found(), signal);
    } catch { /* the rest is still behind "更早的版本" */ }
    if (signal.aborted) return;
    drawn = "";
    draw();
    const faults = [told.error && "读不到公告。" + told.error.message, first.error && "读不到版本记录。" + first.error.message].filter(Boolean);
    notices.replaceChildren(...faults.map(text => node("p", text, "notice error")));
    if (faults.length) {
      const again = button("再读一次", "", "refresh");
      again.onclick = load;
      notices.append(again);
    } else if (!items().length) {
      notices.append(node("p", mayPublish ? "还没有公告，也没有版本发布过文档。要通知使用方时点「发公告」。" : "还没有公告，也没有版本发布过文档。", "mut"));
    }
  }

  older.onclick = async () => {
    older.disabled = true;
    try {
      const more = await changelog(next, context.signal);
      releases.push(...more.items);
      next = more.next_page_token || "";
      draw();
    } catch (error) {
      context.toast("没有读到：" + error.message);
    }
    older.disabled = false;
  };

  load();
  return {
    element,
    reload: load,
    select(key) {
      if (!key || key === chosen) return;
      chosen = key;
      if (found()) draw();
      else load();
    },
  };
}

