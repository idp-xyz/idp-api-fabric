import { targetName } from "./board-model.js";
import { historyReached, historyWindow, pageOf } from "./contract-model.js";
import { shortTime } from "./date-model.js";
import { api, assetPath, badge, button, card, confirmChange, facts, field, fill, icon, list, loading, node, productPath, segment, statuses, timeText } from "./workbench.js";
import { artifactDownload } from "./evidence.js";
import { person } from "./person.js";

const actions = { ACTIVATE: "发布", WITHDRAW: "撤下", RESTORE: "恢复" };
const visibility = { EMPTY: "尚未发布", ACTIVE: "已生效", WITHDRAWN: "已撤下" };
// A search by time reads back no further than this many operations.
const searched = 500;

// historyView is the operations of one slot, the newest first, a page at a
// time: show(generation) lists those up to it. Newer ones belong to the next
// refresh, not to later pages.
function historyView({ path, name, id, versionOf, signal }) {
  const element = node("div", "", "history");
  element.hidden = true;
  const head = node("div", "", "history-head");
  const scope = node("p", "", "hint");
  scope.setAttribute("role", "status");
  let generation = 0;
  let range = null;
  let between = { since: null, before: null };
  let page = 0;
  let size = 10;
  let found = []; // what a search by time kept
  let actors = []; // of the operations on show
  let ticket = 0;
  let parts;

  const load = () => parts ||= Promise.all([
    import("./table.js"), import("./pager.js"), import("./date-range.js"), import("./date-model.js"),
  ]).then(([{ dataTable, idText }, { pager }, { dateRange }, { resolveRange }]) => {
    const version = op => {
      const release = op.release_id || op.previous_release_id;
      if (!release) return "—";
      const label = versionOf(release);
      return label === release ? idText(release) : label;
    };
    const table = dataTable({
      id: "contract-history", caption: name + "的发布历史", rowId: op => op.generation, stack: "40rem",
      empty: () => ({ text: range ? "这段时间没有发布操作。" : "没有发布操作。" }),
      columns: [
        { id: "time", header: "时间", card: "head", className: "dt-nowrap", cell: op => timeText(op.occurred_at) },
        { id: "action", header: "操作", card: "head", className: "dt-nowrap", cell: op => {
          const box = node("span", "", "history-action");
          box.append(actions[op.action] || op.action, node("small", " #" + op.generation, "mut"));
          return box;
        } },
        { id: "version", header: "版本", cell: version },
        { id: "by", header: "操作人", cell: op => person(op.performed_by, actors) },
        { id: "reason", header: "理由", className: "history-reason", cell: op => op.reason || "—" },
      ],
    });
    const dates = dateRange({ id: id + "-range", label: "操作时间", change: value => {
      range = value;
      between = resolveRange(value);
      back = undefined;
      page = 0;
      read();
    } });
    const pages = pager({
      id: id + "-page", label: "发布历史",
      to: index => {
        page = index;
        read();
      },
      resize: next => {
        page = Math.floor(page * size / next);
        size = next;
        read();
      },
    });
    head.append(node("h5", "发布历史"), dates.element);
    const list = node("div", "", "history-list");
    list.append(table.element, pages.element);
    element.append(head, scope, list);
    return { table, pages };
  });

  const operations = async (after, count) => (await api(path + "/operations?after_generation=" + after + "&page_size=" + count, { signal })).items;

  // search reads back from the newest until the start of the range.
  async function search(end) {
    let items = [];
    let start = end;
    while (!historyReached(items, start, between.since, searched, end)) {
      const after = Math.max(0, start - Math.min(100, searched - (end - start)));
      items = [...await operations(after, start - after), ...items];
      start = after;
    }
    return { items, start };
  }

  let back; // what a search read, kept while its pages are turned

  async function read() {
    const mine = ++ticket;
    const end = generation;
    const current = () => mine === ticket && !signal.aborted;
    const { table, pages } = await load();
    if (!current()) return;
    table.loading(true);
    try {
      let shown;
      let total = end;
      let words = "";
      if (range) {
        back ||= await search(end);
        if (!current()) return;
        const { items, start } = back;
        found = items.filter(op => (!between.since || new Date(op.occurred_at) >= between.since) &&
          (!between.before || new Date(op.occurred_at) < between.before)).reverse();
        const slice = pageOf(found, page, size);
        page = slice.index;
        shown = slice.items;
        total = found.length;
        const reached = between.since && items.length && new Date(items[0].occurred_at) < between.since;
        if (start > 0 && !reached) {
          words = "只查了最近 " + (end - start) + " 次操作（最早到 " + shortTime(items[0].occurred_at) + "），更早的不在结果里。";
        }
      } else {
        const asked = historyWindow(end, page, size);
        shown = (await operations(asked.after, asked.size)).toReversed();
        if (!current()) return;
      }
      scope.textContent = words;
      actors = shown.map(op => op.performed_by);
      table.setRows(shown);
      pages.draw({ index: page, size, sizes: [10, 25, 50], noun: "次", total });
    } catch (error) {
      if (current()) table.error("读不到发布历史。" + error.message, read);
    }
  }

  return {
    element,
    show(next) {
      generation = next;
      back = undefined;
      page = 0;
      element.hidden = !next;
      ticket++;
      if (next) read();
    },
    // Version names may have been read since the rows were drawn.
    refresh() {
      parts?.then(({ table }) => table.refresh());
    },
  };
}

// publicationPanel shows where one API asset stands on each internal
// publication target of its product and lets a publisher activate, withdraw
// or restore its releases there. Slots on other targets are only listed.
// Without the asset's releases it reads them itself.
export function publicationPanel({
  product, productName, asset, releases: known, publisher, signal, removed = [], describe = item => item.version,
  onSlotsChanged = () => {}, onReleasesRefreshed = () => {},
}) {
  const root = productPath(product);
  const releasePath = assetPath(product, asset.api_asset_id) + "/releases";
  const element = node("section", "", "publication");
  const heading = node("h3", "", "section-title");
  heading.append(icon("publish"), node("span", "发布"));
  heading.id = "publication-title";
  element.setAttribute("aria-labelledby", heading.id);
  const message = loading("");
  message.setAttribute("role", "status");
  const targetBoxes = node("div", "", "targets");
  const others = node("div");
  element.append(heading, message, targetBoxes, others);

  let releases = known || [];
  const panels = [];
  const slotsByTarget = new Map();
  let slotsListed = false;
  let targetsRead = [];

  function reportSlots() {
    onSlotsChanged({ slots: [...slotsByTarget.values()], listed: slotsListed, targets: targetsRead });
  }

  function remember(slot) {
    slotsByTarget.set(slot.publication_target_id, slot);
    reportSlots();
  }

  function versionOf(id) {
    return releases.find(item => item.release_id === id)?.version || id;
  }

  async function relist() {
    releases = await list(releasePath, signal);
    if (signal.aborted) return;
    onReleasesRefreshed(releases);
    for (const panel of panels) panel.refill();
  }

  function targetPanel(target) {
    const suffix = "-" + target.publication_target_id;
    const refresh = button("刷新", "small ghost", "refresh");
    const box = card(targetName(target), { level: "h4", className: "publication-target", actions: [refresh] });
    const status = node("p", "", "status-line");
    status.setAttribute("role", "status");
    const action = node("select");
    for (const [value, label] of Object.entries(actions)) action.add(new Option(label, value));
    const release = node("select");
    const reason = node("input");
    reason.maxLength = 500;
    const apply = node("button", "执行发布操作", "primary");
    // The audience was removed: the server still takes a withdrawal only.
    const gone = removed.includes(target.publication_target_id);
    if (gone) {
      for (const option of [...action.options]) if (option.value !== "WITHDRAW") option.remove();
    }
    apply.type = "submit";
    const slotDetails = node("div");
    const slotPath = root + "/publication-targets/" + segment(target.publication_target_id) +
      "/assets/" + segment(asset.api_asset_id);
    const download = artifactDownload("下载当前发布制品", slotPath + "/artifact", asset.asset_key + "-" + target.portal_key + ".json", signal);
    download.hidden = true;
    const history = historyView({ path: slotPath, name: targetName(target), id: "history" + suffix, versionOf, signal });
    const releaseField = field("版本", release, "publication-release" + suffix);
    const reasonField = field("操作理由", reason, "publication-reason" + suffix);
    reasonField.classList.add("wide");
    const operationForm = node("form", "", "form operation-form");
    operationForm.append(field("操作", action, "publication-action" + suffix), releaseField, reasonField, apply);
    operationForm.hidden = !publisher;
    box.append(status, ...gone ? [node("p", "受众已停用：发不到这里，发布过的内容没人能打开。", "hint")] : [],
      slotDetails, download, operationForm, history.element);

    let working = false;
    let slot = null;
    let pending;

    function note(text, error = false) {
      status.textContent = text;
      status.classList.toggle("publication-error", error);
    }

    function sync() {
      const withdrawing = action.value === "WITHDRAW";
      refresh.disabled = working;
      action.disabled = working || !slot;
      reason.disabled = working || !slot;
      reason.required = action.value !== "ACTIVATE";
      releaseField.hidden = withdrawing;
      release.disabled = working || withdrawing || !slot || releases.length === 0;
      release.required = !withdrawing;
      const selectable = withdrawing ? slot?.active_release_id : release.value && release.value !== slot?.active_release_id;
      apply.disabled = working || !slot || !Number.isSafeInteger(slot.generation) || !selectable;
    }

    async function run(task) {
      if (working || signal.aborted) return;
      working = true;
      sync();
      try {
        await task();
      } catch (error) {
        if (!signal.aborted) note(error.message, true);
      } finally {
        working = false;
        if (!signal.aborted) sync();
      }
    }

    function refill(chosen = release.value) {
      fill(release, [...releases].reverse(), "release_id", describe, "请选择版本");
      if (releases.some(item => item.release_id === chosen)) release.value = chosen;
      history.refresh();
      sync();
    }

    function showSlot() {
      slotDetails.replaceChildren();
      download.hidden = gone || slot?.visibility !== "ACTIVE" || slot.blocked;
      if (!slot) return;
      slotDetails.append(facts([
        ["槽位状态", gone && slot.visibility === "ACTIVE" ? "受众已停用"
          : badge(slot.visibility, visibility[slot.visibility] || slot.visibility)],
        ["槽位代数", String(slot.generation)],
        ["当前版本", slot.active_release_id ? versionOf(slot.active_release_id) : "无"],
        ["访问阻断", slot.blocked ? badge("BLOCKED", "已阻断") : "无"],
        ["边缘传播", badge(slot.delivery_status)],
      ], "facts compact"));
    }

    async function readSlot() {
      slot = null;
      showSlot();
      history.show(0);
      const current = await api(slotPath, { signal });
      if (signal.aborted) return;
      remember(current);
      if (current.active_release_id && !releases.some(item => item.release_id === current.active_release_id)) await relist();
      if (signal.aborted) return;
      slot = current;
      showSlot();
      if (!Number.isSafeInteger(slot.generation) || slot.generation === 0) return;
      history.show(slot.generation);
      if (current.visibility !== "WITHDRAWN") return;
      // What was on the slot is said by the operation that withdrew it.
      const { items } = await api(slotPath + "/operations?after_generation=" + (current.generation - 1) + "&page_size=1", { signal });
      const withdrawal = items.find(op => op.generation === current.generation && op.action === "WITHDRAW");
      if (withdrawal && !signal.aborted) remember({ ...current, withdrawnReleaseId: withdrawal.previous_release_id });
    }

    // A refresh also rereads the releases, which may have been prepared
    // since the asset was opened.
    function read(fresh = false) {
      return run(async () => {
        note("正在读取槽位…");
        if (fresh) await relist();
        await readSlot();
        note("");
      });
    }

    operationForm.onsubmit = event => {
      event.preventDefault();
      if (operationForm.hidden || apply.disabled) return;
      run(async () => {
        const change = { action: action.value, expected_generation: slot.generation };
        if (change.action !== "WITHDRAW") change.release_id = release.value;
        if (reason.value.trim()) change.reason = reason.value.trim();
        if (change.action !== "ACTIVATE" && !change.reason) {
          note("请填写撤下或恢复的理由。", true);
          return;
        }
        const chosenRelease = releases.find(item => item.release_id === (change.release_id || slot.active_release_id));
        const verb = actions[change.action];
        const values = [
          ["产品", productName],
          ["发布目标", targetName(target)],
          ["API 资产", asset.display_name],
          ["资产 ID", asset.api_asset_id],
          ["版本", chosenRelease?.version || change.release_id || slot.active_release_id],
          ["预期槽位代数", String(change.expected_generation)],
        ];
        if (chosenRelease?.artifact_digest) values.push(["制品摘要", chosenRelease.artifact_digest]);
        if (!(await confirmChange("确认" + verb, values, "确认" + verb, signal))) return;
        const path = slotPath + "/operations";
        const request = path + JSON.stringify(change);
        if (pending?.request !== request) pending = { request, key: crypto.randomUUID() };
        note("正在记录发布操作…");
        let committed;
        try {
          committed = await api(path, { signal, data: change, idempotencyKey: pending.key });
        } catch (error) {
          if (error.status !== 412) throw error;
          pending = undefined;
          await readSlot();
          note("槽位已被更新，已刷新当前代数。请核对后重新提交。", true);
          return;
        }
        pending = undefined;
        reason.value = "";
        const result = actions[committed.action] + "已记录，槽位代数 " + committed.generation + "。";
        try {
          await readSlot();
        } catch (error) {
          if (!signal.aborted) note(result + "刷新发布状态失败。 " + error.message, true);
          return;
        }
        note(result);
      });
    };

    refresh.onclick = () => read(true);
    for (const control of [action, release]) control.onchange = sync;
    refill();
    return { element: box, read, refill };
  }

  function listOthers(slots, targets) {
    const rows = node("ul", "", "slot-list");
    for (const slot of slots) {
      const target = targets.find(item => item.publication_target_id === slot.publication_target_id);
      if (!target || target.audience === "internal") continue;
      const entry = node("li");
      entry.append(node("strong", targetName(target)), node("small", [
        visibility[slot.visibility] || slot.visibility,
        "代数 " + slot.generation,
        "当前版本 " + (slot.active_release_id ? versionOf(slot.active_release_id) : "无"),
        slot.blocked ? "已阻断" : "",
        "边缘传播" + (statuses[slot.delivery_status] || slot.delivery_status),
      ].filter(Boolean).join(" · "), "muted"));
      rows.append(entry);
    }
    if (!rows.childElementCount) return;
    const box = card("其他发布目标", { level: "h4", className: "other-targets" });
    box.append(rows);
    others.replaceChildren(box);
  }

  async function start() {
    message.textContent = "正在读取发布目标…";
    try {
      const [targets, slots] = await Promise.all([
        list(root + "/publication-targets", signal),
        list(assetPath(product, asset.api_asset_id) + "/publications", signal).catch(() => null),
        known ? null : relist().catch(() => {}),
      ]);
      if (signal.aborted) return;
      slotsListed = slots !== null;
      for (const slot of slots || []) slotsByTarget.set(slot.publication_target_id, slot);
      const internal = targets.filter(item => item.audience === "internal");
      targetsRead = internal;
      reportSlots();
      for (const target of internal) {
        const panel = targetPanel(target);
        panels.push(panel);
        targetBoxes.append(panel.element);
        panel.read();
      }
      listOthers(slots || [], targets);
      message.className = "empty";
      message.textContent = internal.length ? "" : "此产品尚未登记内部发布目标。";
    } catch (error) {
      if (!signal.aborted) {
        onSlotsChanged({ slots: [...slotsByTarget.values()], listed: slotsListed, targets: targetsRead, failed: true });
        message.className = "notice";
        message.textContent = error.message;
      }
    }
  }

  start();
  return {
    element,
    setReleases(items) {
      releases = items;
      for (const panel of panels) panel.refill();
    },
  };
}
