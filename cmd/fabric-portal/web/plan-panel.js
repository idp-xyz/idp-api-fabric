// Publishing from the panel: what would change and where it would go, then
// the run, route by route. The panel only shows a run; closing it leaves the
// run going (publish-run.js). A batch is one run after another.
import {
  batchKinds, batchPlan, destinationName, inSandbox, isGateway, isIngress, isOlder, maxDestinations, placementOf,
  nothingServed, planDestinations, reasonRequired, restores, servedByHand, servedRelease, suggestFor, versionOf,
} from "./board-model.js";
import { blockers, ruleEntry, ruleText, waivableNow } from "./checks.js";
import { pooled } from "./pool.js";
import { closuresOf, previewVerdict } from "./ingress-model.js";
import { destinationBodies, publishBody, versionCheck, undecided } from "./publish.js";
import { changesSection, compareRevisions, operationNames, readReleases, section } from "./reads.js";
import { api, assetPath, button, field, howTo, icon, list, loading, methodTag, node, revisionPath, segment, slotRequest } from "./workbench.js";
import { pathCode } from "./ui.js";

// What the label of the reason says, by why one is required.
const reasonLabels = {
  "": "说明（选填，会写进发布记录）",
  back: "说明（必填，退回旧版本要写明原因）",
  incompatible: "说明（必填，这次改动可能影响现有调用方，要写明原因）",
  asked: "说明（必填，这次发布要写明原因）",
  restore: "说明（必填，这个版本以前在这里用过，再换回去要写明原因）",
  again: "说明（必填，重新提交要写明原因）",
};

// The preview of an ingress is read by what only a plan that goes there needs.
let changesModule;
const loadChanges = () => changesModule ||= import("./ingress-changes.js").catch(error => {
  changesModule = undefined;
  throw error;
});

// nowWords is what a destination gives callers now. An ingress may still give
// the version before the one its slot points at, or the routes written by hand.
function nowWords(item, placement) {
  if (placement && isIngress(placement)) {
    const { in_effect_release_id: taken, serving, latest_submission: latest } = placement.ingress || {};
    if (undecided(latest)) return "还不知道";
    if (taken) return versionOf(item, taken);
    if (servedByHand(placement.ingress || {})) return "手写的路由";
    // Something took effect there and was not read since.
    if (placement.ingress && !serving) return "还没读到";
    return nothingServed(placement);
  }
  return servedRelease(placement) ? versionOf(item, servedRelease(placement), placement) : nothingServed(placement);
}

export function planPanels(context, find) {
  // A plan and a run are shown in the panel, or in what a view gives for it.
  const openIn = (host, options) => (host || context.openPanel)(options);
  const runKey = run => "run:" + run.assetID + ":" + run.targets.join(",");
  const running = assetID => dest => Boolean(context.runs.at(assetID, dest.target_id)?.busy());
  let batch;

  // --- sending ---------------------------------------------------------------

  function gatewaysOf(row, dests, revisionID, count) {
    const productID = row.ps.product.product_id;
    const assetID = row.item.asset.api_asset_id;
    const names = dests.some(dest => dest.kind === "GATEWAY_ROUTE") && operationNames(productID, assetID, revisionID);
    return dests.filter(isGateway).map(dest => ({
      target_id: dest.target_id, name: destinationName(dest, row.destinations), path: slotRequest(productID, dest, assetID),
      ...isIngress(dest) ? { kind: "ingress", count } : { names, routes: placementOf(row.item, dest)?.routes || [] },
    }));
  }

  // send starts the publication of one asset to the destinations chosen: a
  // draft through publishContract, a version through publishRelease.
  function send(row, held, dests, { version, reason = "", waivers = [], closures = [], count, releases = [], revisionID }) {
    const productID = row.ps.product.product_id;
    const assetID = row.item.asset.api_asset_id;
    const destinations = dests.map(dest => ({ kind: dest.kind, targetID: dest.target_id, generation: placementOf(row.item, dest).generation,
      ...isIngress(dest) ? { closures } : {} }));
    const served = dests.map(dest => ({ dest, releaseID: servedRelease(placementOf(row.item, dest)) }))
      .find(item => item.releaseID && item.releaseID !== held.releaseID);
    const path = held.draft ? assetPath(productID, assetID) + "/publish"
      : assetPath(productID, assetID) + "/releases/" + segment(held.releaseID) + "/publish";
    const data = held.draft ? publishBody({ revisionID, version, reason, waivers, destinations }) : {
      ...reason.trim() ? { reason: reason.trim() } : {},
      destinations: destinationBodies(destinations),
    };
    const known = new Map(releases.map(item => [item.release_id, item.version]));
    return context.runs.publish({
      productID, assetID, name: row.item.asset.display_name, path, data, version,
      versionOf: id => known.get(id) || versionOf(row.item, id), releaseID: held.releaseID,
      targets: dests.map(dest => dest.target_id), gateways: gatewaysOf(row, dests, revisionID, count),
      portal: dests.some(dest => dest.kind === "PORTAL"), checks: Boolean(held.draft),
      where: dests.map(dest => destinationName(dest, row.destinations)).join("和"),
      undo: served && { dest: served.dest, releaseID: served.releaseID, version: known.get(served.releaseID) || versionOf(row.item, served.releaseID) },
    });
  }

  // sendAgain hands the release an ingress points at over again, with the
  // routes written by hand now agreed to.
  function sendAgain(row, held, dest, { version, reason, closures, count, revisionID }) {
    const placement = placementOf(row.item, dest);
    return context.runs.operate({
      productID: row.ps.product.product_id, assetID: row.item.asset.api_asset_id, name: row.item.asset.display_name,
      where: destinationName(dest, row.destinations), path: slotRequest(row.ps.product.product_id, dest, row.item.asset.api_asset_id),
      data: { action: "RESUBMIT", expected_generation: placement.generation, reason: reason.trim(),
        ...closures.length ? { acknowledged_closures: closures } : {} },
      label: "重新提交", version, releaseID: held.releaseID, targets: [dest.target_id], versionOf: id => versionOf(row.item, id),
      gateways: gatewaysOf(row, [dest], revisionID, count),
    });
  }

  // --- the plan --------------------------------------------------------------

  async function openPlan(productID, assetID, held, aimed, { note = "", values = {}, host } = {}) {
    let row = find(productID, assetID);
    if (!row) return;
    const name = destinationName(aimed, row.destinations);
    const handle = openIn(host, { title: "发布到" + name, subtitle: row.item.asset.display_name, key: "plan:" + assetID });
    const { signal } = handle;
    const wait = loading("正在读取现在的发布情况…");
    wait.setAttribute("role", "status");
    handle.body.append(wait);
    let releases;
    let check;
    try {
      await context.board.refresh(productID);
      const state = context.board.product(productID);
      if (state?.status === "error") throw new Error(state.error);
      row = find(productID, assetID);
      if (!row) throw new Error("这个 API 已经不在发布板上了。");
      releases = await readReleases(productID, assetID, signal);
      if (held.draft) {
        const path = revisionPath(productID, assetID, held.draft);
        // What the latest check of the draft found, where it can be read.
        const runs = await list(path + "/check-runs", signal).catch(() => []);
        const latest = runs.toSorted((a, b) => Date.parse(b.completed_at) - Date.parse(a.completed_at))[0];
        if (latest) check = await api(path + "/check-runs/" + segment(latest.check_run_id), { signal }).catch(() => null);
      }
    } catch (error) {
      if (signal.aborted) return;
      const again = button("再读一次", "", "refresh");
      again.onclick = () => openPlan(productID, assetID, held, aimed, { note, values, host });
      handle.body.replaceChildren(node("p", "没有读到发布需要的内容。" + error.message, "notice error"), again);
      return;
    }
    if (signal.aborted) return;
    const { item, destinations } = row;
    const release = releases.find(entry => entry.release_id === held.releaseID);
    if (!held.draft && !release) {
      handle.body.replaceChildren(node("p", "这个版本读不到了，请刷新发布板。", "notice error"));
      return;
    }
    const revisionID = held.draft || release.revision_id;
    const placement = placementOf(item, aimed);
    const served = servedRelease(placement);
    // The routes written by hand that a refusal named are asked about.
    const refused = values.refused || closuresOf(placement?.ingress?.latest_submission?.problems);
    const sections = new Map(); // ingress target → its changes
    let changesFailed = false;
    const back = !held.draft && Boolean(served) && isOlder({ ...item, releases }, held.releaseID, placement);
    const from = served ? placement.revision_id || releases.find(entry => entry.release_id === served)?.revision_id : "";
    const comparison = !from ? null : from === revisionID ? Promise.resolve(null) : compareRevisions(productID, assetID, from, revisionID, signal);
    comparison?.catch(() => {});

    const form = node("form", "", "plan");
    form.noValidate = true;
    handle.setTitle((back ? "退回到" : "发布到") + name);

    // Now and after.
    const move = node("div", "", "move");
    const now = node("div");
    now.append(node("p", "现在"), node("span", nowWords({ ...item, releases }, placement), "mono"));
    const after = node("div");
    after.append(node("p", held.draft ? "新版本" : "之后"));
    const versionInput = node("input");
    const versionNote = node("small", "", "field-note");
    let suggested = "";
    if (held.draft) {
      versionInput.id = "plan-version";
      versionInput.className = "mono";
      versionInput.maxLength = 64;
      versionInput.autocomplete = "off";
      versionInput.spellcheck = false;
      versionInput.value = values.version || "";
      versionInput.setAttribute("aria-label", "版本号");
      versionNote.id = "plan-version-note";
      versionInput.setAttribute("aria-describedby", versionNote.id);
      after.append(versionInput);
    } else after.append(node("strong", release.version, "mono"));
    move.append(now, icon("right"), after);
    if (note) {
      const said = node("p", note, "notice");
      said.setAttribute("role", "status");
      form.append(said);
    }
    form.append(move);
    if (held.draft) form.append(versionNote);
    // What changes for callers comes first where an ingress is among them.
    const forCallers = node("div", "", "for-callers");
    form.append(forCallers);

    // What the latest check of the draft found.
    let waivers = null;
    if (check) {
      const { waivable, unwaivable } = blockers(check);
      const open = [...unwaivable, ...waivable];
      const asked = values.recheck ? [] : waivableNow(check, from === revisionID ? "" : from);
      if (asked.length) {
        // The reasons are given here, so that the publication is not refused
        // first only to ask for them.
        waivers = waiverFields(asked, ruleEntries(check, productID, assetID, revisionID), values.waivers);
        const rules = node("ul", "", "rules");
        rules.append(...waivers.items);
        const box = node("section", "", "sec blockers");
        box.append(node("h3", "检查没有通过的规则"),
          node("p", "写明为什么可以放行，就能发布；或者改契约后重新导入。理由会随这个版本一起记录下来。", "mut"), rules);
        form.append(box);
      } else if (open.length) {
        const warn = node("div", "", "warn");
        warn.append(node("strong", "上次检查没有通过的规则"));
        const names = node("ul");
        names.append(...open.map(rule => node("li", ruleText(rule).name)));
        warn.append(names, node("p", unwaivable.length
          ? "有不能豁免的规则，发布会被拒绝，需要改契约后重新导入。"
          : "发布时会重新检查；仍然不通过的，可以逐条写明为什么放行。"));
        form.append(warn);
      } else {
        const passed = ["PASS", "WARN"].includes(check.check_run.status) ? "上次检查通过" : "上次检查有规则没执行，已执行的都通过";
        form.append(node("p", passed + "。发布时会按现行规则再检查一次。", "mut"));
      }
    } else if (held.draft) form.append(node("p", "发布时先检查契约，没通过就停下，什么都不改。", "mut"));

    form.append(changesSection(comparison, { back, ...placement.visibility === "WITHDRAWN" ? { none: "这里的内容已经撤下，没有可以对比的。" } : {} }));

    // Where.
    const choices = planDestinations({ ...item, releases }, destinations, held, aimed, running(assetID));
    const where = node("fieldset", "", "sec");
    where.append(node("legend", "发到哪里"));
    const boxes = choices.map(choice => {
      const label = node("label", "", "check-row");
      const input = node("input");
      input.type = "checkbox";
      input.checked = values.targets ? values.targets.includes(choice.dest.target_id) && !choice.disabled : choice.checked;
      input.disabled = choice.disabled;
      const text = node("span", destinationName(choice.dest, destinations));
      const serves = nowWords({ ...item, releases }, choice.placement);
      const byHand = isIngress(choice.dest) && servedByHand(choice.placement?.ingress || {});
      text.append(node("small", choice.why || (byHand ? "现在是" + serves : choice.served ? "现在是 " + serves : serves)));
      label.append(input, text);
      where.append(label);
      return { ...choice, input };
    });
    const whereError = node("p", "", "field-error");
    whereError.id = "plan-where-error";
    where.append(whereError);
    form.append(where);

    const caution = node("div");
    const reason = node("input");
    reason.id = "plan-reason";
    reason.maxLength = 500;
    reason.autocomplete = "off";
    reason.value = values.reason || "";
    reason.placeholder = back ? "例如：新版本有问题" : "例如：新增查询包裹接口";
    const reasonError = node("small", "", "field-note field-error");
    reasonError.id = "plan-reason-error";
    reason.setAttribute("aria-describedby", reasonError.id);
    const reasonBox = field(reasonLabels[""], reason, reason.id);
    const reasonLabel = reasonBox.querySelector("label");
    reasonBox.append(reasonError);
    form.append(caution, reasonBox);
    let compared = null;
    // The destinations that served this version before, read in the background
    // as they are chosen. A history that cannot be read is left to the server.
    const history = new Map();
    const lookBack = dest => {
      history.set(dest.target_id, false);
      servedBefore(productID, assetID, item, dest, held.releaseID, signal).then(found => {
        if (signal.aborted || !found) return;
        history.set(dest.target_id, true);
        refresh();
      }, () => {});
    };
    const again = () => boxes.some(box => box.again && box.input.checked);
    const needsReason = () => again() ? "again" : reasonRequired({ ...item, releases }, held, selected(), compared, values.required,
      selected().some(dest => history.get(dest.target_id)));
    const clearReasonError = () => {
      reason.removeAttribute("aria-invalid");
      reasonError.textContent = "";
    };

    const submit = node("button", "", "go wide");
    submit.type = "submit";
    const stopped = node("p", "", "field-error foot-why");
    stopped.id = "plan-stopped";
    stopped.setAttribute("role", "status");
    submit.setAttribute("aria-describedby", stopped.id);
    handle.foot.append(stopped, submit);
    form.id = "plan-form";
    submit.setAttribute("form", form.id);

    const selected = () => boxes.filter(box => box.input.checked).map(box => box.dest);
    const ingressOf = dests => dests.find(isIngress);

    // showChanges puts under the versions what changes for the callers of the
    // ingress chosen, read while the rest is filled in.
    function showChanges(dest) {
      const section = dest && sections.get(dest.target_id);
      const shown = section ? section.element : null;
      if (forCallers.firstChild !== shown) forCallers.replaceChildren(...shown ? [shown] : []);
      if (!dest || sections.has(dest.target_id)) return;
      if (changesFailed) return forCallers.replaceChildren(node("p", "对调用方的变化没有加载出来。仍然可以提交，由服务端判断。", "notice"));
      sections.set(dest.target_id, null);
      loadChanges().then(module => {
        if (signal.aborted) return;
        sections.set(dest.target_id, module.ingressChanges({
          productID, assetID, dest, name: destinationName(dest, destinations), signal, agreed: values.closures, refused,
          request: held.draft ? { revision_id: revisionID } : { release_id: held.releaseID },
          changed: () => queueMicrotask(refresh),
        }));
        refresh();
      }, () => {
        sections.delete(dest.target_id);
        changesFailed = true;
        if (!signal.aborted) refresh();
      });
    }

    function showVersion(forced = "") {
      if (!held.draft) return;
      const value = versionInput.value.trim();
      const result = versionCheck(value, releases, revisionID, suggested);
      const error = forced || (value ? result.error : "");
      versionNote.textContent = error || result.note || "版本号，例如 1.0.0。";
      versionNote.classList.toggle("field-error", Boolean(error));
      versionInput.setAttribute("aria-invalid", String(Boolean(error)));
    }

    function refresh() {
      const to = selected();
      if (!held.draft) for (const dest of to) if (!history.has(dest.target_id)) lookBack(dest);
      // Only the label and the states change, so that what was typed and the
      // focus stay.
      const why = needsReason();
      if (reasonLabel.textContent !== reasonLabels[why]) reasonLabel.textContent = reasonLabels[why];
      if (why) reason.setAttribute("aria-required", "true");
      else {
        reason.removeAttribute("aria-required");
        clearReasonError();
      }
      for (const box of boxes) box.input.disabled = box.disabled || !box.input.checked && to.length >= maxDestinations;
      const production = to.some(dest => dest.environment === "production");
      const untried = held.draft || !inSandbox({ ...item, releases }, destinations, held.releaseID);
      const warnings = [];
      if (production && !back && untried) {
        const warn = node("div", "", "warn");
        warn.append(node("strong", "这个版本没有在沙箱生效过"), node("p", "可以直接发到生产，但没人在沙箱试过它。"));
        warnings.push(warn);
      }
      const hasGateway = choices.some(choice => isGateway(choice.dest) && !choice.disabled);
      if (to.length && hasGateway && !to.some(isGateway)) {
        warnings.push(node("p", "没有选网关，请求不会有变化。", "notice"));
      }
      if (to.some(dest => dest.kind === "GATEWAY_ROUTE" && servedRelease(placementOf(item, dest)))) {
        warnings.push(node("p", "某条路由没有更新成功时，它继续用现在的内容。", "mut"));
      }
      if (ingressOf(to)) warnings.push(node("p", "入口一次换完；换不上时，外面用的还是现在的。", "mut"));
      caution.replaceChildren(...warnings);
      showChanges(ingressOf(to));
      const barring = ingressOf(to) && sections.get(ingressOf(to).target_id)?.why() || "";
      if (stopped.textContent !== barring) stopped.textContent = barring;
      const shown = held.draft ? versionInput.value.trim() : release.version;
      submit.textContent = !to.length ? "先选择发到哪里" : again() ? "同意并重新提交" : (back ? "退回到 " : "发布 ") + shown;
      submit.disabled = !to.length || Boolean(barring);
      if (to.length) whereError.textContent = "";
    }

    for (const box of boxes) box.input.onchange = refresh;
    reason.oninput = clearReasonError;
    versionInput.oninput = () => {
      showVersion();
      refresh();
    };
    form.onsubmit = event => {
      event.preventDefault();
      const to = selected();
      if (!to.length || submit.disabled) return;
      const version = held.draft ? versionInput.value.trim() : release.version;
      if (held.draft) {
        const result = versionCheck(version, releases, revisionID, suggested);
        if (result.error) {
          showVersion(result.error);
          versionInput.focus();
          return;
        }
      }
      const waived = waivers?.take();
      if (waivers && !waived) return;
      if (needsReason() && !reason.value.trim()) {
        reasonError.textContent = "请写一句原因。";
        reason.setAttribute("aria-invalid", "true");
        reason.focus();
        return;
      }
      const changes = ingressOf(to) && sections.get(ingressOf(to).target_id);
      const chosen = { version, reason: reason.value, waivers: waived || undefined, targets: to.map(dest => dest.target_id), required: values.required,
        closures: changes?.closures() || [], count: changes?.operationCount(), refused: values.refused };
      const run = again() ? sendAgain(row, held, to[0], { ...chosen, revisionID }) : send(row, held, to, { ...chosen, releases, revisionID });
      run.plan = { productID, assetID, held, aimed, to, values: chosen, releases, revisionID };
      openRun(run, { host });
    };
    handle.body.replaceChildren(form);
    refresh();
    // Back from a refusal for want of a reason: that is what there is to do.
    if (values.required) reason.focus();

    // The comparison may show that a reason is needed. One that cannot be read
    // is not guessed at.
    if (!held.draft) {
      comparison?.then(result => {
        if (signal.aborted || !result) return;
        compared = { revisionID: from, classification: result.classification };
        refresh();
      }, () => {});
    }

    if (held.draft) {
      // The suggestion follows how the contract compares; a version typed
      // meanwhile stays.
      const suggest = result => {
        if (signal.aborted) return;
        suggested = suggestFor(releases, result);
        if (!versionInput.value) versionInput.value = suggested;
        showVersion();
        refresh();
      };
      if (comparison) comparison.then(suggest, () => suggest(null));
      else suggest(null);
    }
  }

  // --- the run ---------------------------------------------------------------

  const titles = { done: "发布完成", undecided: "网关还没有定论", failed: "有路由没生效", unknown: "结果未确认", refused: "没有发布", stale: "内容已经变了" };
  // The set of an ingress goes in whole or not at all, and may be taken away.
  function titleOf(run) {
    if (run.gateways?.[0]?.kind !== "ingress") return titles[run.state] || "正在发布";
    const withdrawal = run.data.action === "WITHDRAW";
    if (run.state === "done") return withdrawal ? "撤下完成" : titles.done;
    if (run.state === "failed") return withdrawal ? "没有撤下" : "入口没有换上";
    return titles[run.state] || (withdrawal ? "正在撤下" : "正在发布");
  }

  function openRun(run, { back, host } = {}) {
    const handle = openIn(host, {
      title: titleOf(run), subtitle: run.name + (run.where ? "，" + run.where : ""), key: runKey(run),
      onClose: () => {
        leave();
        if (["refused", "stale"].includes(run.state)) run.stop();
      },
    });
    if (host) {
      run.shown = () => !handle.signal.aborted;
      handle.running(run);
    }
    const banner = node("div", "", "banner");
    banner.setAttribute("role", "status");
    const headline = node("strong");
    const words = node("p");
    banner.append(headline, words);
    const steps = node("ol", "", "steps");
    const after = node("div", "", "after");
    handle.body.append(banner, steps, after);
    const opened = new Set();
    let shownState = "";

    function step(entry) {
      const item = node("li");
      item.dataset.state = entry.state;
      const mark = node("span", "", "step-mark");
      mark.setAttribute("aria-hidden", "true");
      if (entry.state !== "running") mark.append(icon({ done: "done", failed: "alert", skipped: "close" }[entry.state] || "pending"));
      const text = node("div");
      text.append(node("span", entry.title, "step-title"));
      if (entry.sub) {
        const line = node("span", "", "step-sub");
        if (entry.method) line.append(methodTag(entry.method));
        line.append(pathCode(entry.sub));
        text.append(line);
      }
      if (entry.reason) text.append(node("span", entry.reason, "step-reason"));
      if (entry.said) {
        const detail = node("details");
        detail.open = opened.has(entry.id);
        detail.ontoggle = () => detail.open ? opened.add(entry.id) : opened.delete(entry.id);
        detail.append(node("summary", "技术详情"), node("p", "网关返回：" + entry.said));
        text.append(detail);
      }
      item.append(mark, text, node("span", entry.label, "step-state"));
      return item;
    }

    function actions() {
      const items = [];
      const add = (label, className, act, key) => {
        const control = button(label, className);
        control.dataset.f = "run-" + key;
        control.onclick = act;
        items.push(control);
      };
      const done = () => add("完成", "go wide", () => handle.close(), "done");
      if (run.busy()) add("先去做别的", "wide", () => handle.close(), "later");
      else if (run.state === "unknown") {
        add("查看结果", "go wide", () => run.again(), "again");
        add("关闭", "", () => handle.close(), "close");
      } else if (run.state === "undecided") {
        add("完成", "go wide", () => handle.close(), "done");
        add("刷新状态", "wide", () => context.runs.watch(run), "reread");
      } else if (run.state === "failed") {
        const ingress = run.gateways[0]?.kind === "ingress";
        // Where a retry cures nothing it stands below what closes the panel.
        const vain = ingress && run.refusedSet;
        const retry = () => add(ingress ? "重试" : "重试这 " + run.retryable + " 条", vain ? "wide" : "go wide",
          () => context.runs.retry(run), "retry");
        if (run.closures?.length) add("去勾选要关掉的路由", "go wide", () => agree(run, run.closures, host), "agree");
        if (run.retryable && !vain) retry();
        if (run.halted) add("刷新状态", "wide", () => context.runs.watch(run), "reread");
        add("完成", vain && run.retryable ? "go wide" : "", () => handle.close(), "done");
        if (run.retryable && vain) retry();
      } else if (run.state === "refused" || run.state === "stale") {
        const asked = run.refusal?.code === "PUBLISH_REASON_REQUIRED";
        // A batch sends no reason and keeps no plan; asked for one, this run
        // is finished by itself.
        const plan = run.plan || (asked || run.refusal?.code === "INGRESS_CLOSES_HANDWRITTEN_ROUTES") && run.reasonPlan;
        if (plan) {
          const closing = run.refusal?.code === "INGRESS_CLOSES_HANDWRITTEN_ROUTES";
          // A reason for a rule that passes by now is refused: the next
          // publication is checked first and asks for what is still open.
          const recheck = run.refusal?.code === "REQUEST_UNPROCESSABLE" && Boolean(plan.values.waivers?.length);
          add(closing ? "去勾选要关掉的路由" : "返回修改", "go wide", () => {
            run.stop();
            openPlan(plan.productID, plan.assetID, plan.held, plan.aimed, {
              host,
              note: run.state === "stale" ? "在你之前有人改过发布内容。已经重新读取，你填的内容还在。请核对现状后再点一次。"
                : recheck ? "检查结果可能已经变了。再点一次会先重新检查，还需要写理由时会再问。" : "",
              values: asked ? { ...plan.values, required: true }
                : closing ? { ...plan.values, refused: closuresOf(run.refusal.problems) }
                  : recheck ? { ...plan.values, waivers: undefined, recheck } : plan.values,
            });
          }, "back");
        }
        add("关闭", "", () => handle.close(), "close");
      } else done();
      if (back) add("回到批量", "", back, "batch");
      return items;
    }

    function draw() {
      const focused = handle.body.contains(document.activeElement) || handle.foot.contains(document.activeElement)
        ? document.activeElement.dataset.f : null;
      handle.setTitle(run.gateways[0]?.kind === "ingress" ? titleOf(run) : titles[run.state] || (run.label ? "正在" + run.label : "正在发布"));
      if (run.label && run.state === "done") handle.setTitle(run.label + "完成");
      banner.dataset.state = run.state;
      if (headline.textContent !== run.title) headline.textContent = run.title;
      if (words.textContent !== run.text) words.textContent = run.text;
      words.hidden = !run.text;
      steps.replaceChildren(...run.steps.map(step));
      handle.foot.replaceChildren(...actions());
      if (focused !== null) {
        const again = handle.foot.querySelector("[data-f=\"" + focused + "\"]") || handle.foot.querySelector("button");
        again?.focus({ preventScroll: true });
      }
      if (shownState !== run.state) {
        shownState = run.state;
        if (run.state === "refused") showRefusal();
        else {
          after.replaceChildren();
          if (run.state === "failed" && run.problems?.length) showProblems(run.problems, run.problemCount);
          const how = { failed: "gateway", undecided: "undecided", unknown: "queued" }[run.state];
          if (how) after.append(howTo(how));
        }
      }
    }

    // The list of an ingress stands above what else is said.
    function showProblems(problems, count) {
      loadChanges().then(module => {
        if (handle.signal.aborted || !["failed", "refused"].includes(run.state)) return;
        after.prepend(module.problemList(problems, count));
      }, () => {});
    }

    async function showRefusal() {
      const detail = node("details", "", "technical");
      detail.append(node("summary", "技术详情"), node("p", run.refusal.message || ""));
      after.replaceChildren(detail);
      const how = howTo(run.refusal.code);
      if (how) after.append(how);
      if (run.refusal.problems?.length) showProblems(run.refusal.problems, run.refusal.problemCount);
      const plan = run.plan;
      if (!run.refusal.stopped || !run.refusal.checkRunID || !plan) return;
      const wait = loading("正在读取检查结果…");
      after.prepend(wait);
      let check;
      try {
        check = await api(revisionPath(plan.productID, plan.assetID, plan.revisionID) + "/check-runs/" + segment(run.refusal.checkRunID),
          { signal: handle.signal });
      } catch (failure) {
        if (!handle.signal.aborted) wait.replaceWith(node("p", "没有读到检查结果。" + failure.message, "notice error"));
        return;
      }
      if (handle.signal.aborted) return;
      const waiver = waiverForm(run, check, host);
      wait.replaceWith(waiver);
      // The waiver's own button is then the thing to do.
      if (waiver.querySelector("input, textarea")) handle.foot.querySelector('[data-f="run-back"]')?.classList.remove("go");
    }

    const leave = run.subscribe(draw);
    handle.signal.addEventListener("abort", leave, { once: true });
    draw();
  }

  // agree goes back to the plan of the release an ingress refused.
  function agree(run, refused, host) {
    const row = find(run.productID, run.assetID);
    const dest = row?.destinations.find(item => isIngress(item) && item.target_id === run.gateways[0].target_id);
    if (!dest) return;
    run.stop();
    const sent = run.data.destinations?.find(item => item.kind === "GATEWAY_INGRESS") || run.data;
    openPlan(run.productID, run.assetID, { assetID: run.assetID, releaseID: run.releaseID }, dest,
      { values: { refused, closures: sent.acknowledged_closures }, host });
  }

  // ruleEntries gives the entry of a rule with what the check found.
  function ruleEntries(check, productID, assetID, revisionID) {
    const names = operationNames(productID, assetID, revisionID);
    const known = Promise.resolve(names.ready).then(() => ({ get: key => names.get(key)?.summary }));
    return rule => ruleEntry(rule, check.findings.filter(item => item.rule_id === rule.rule_id), { names: known, limit: 5 });
  }

  // waiverFields shows each rule with a field for why it may stand. take gives
  // the waivers, or nothing where a reason is missing, which it then asks for.
  function waiverFields(rules, entry, given = []) {
    const reasons = [];
    const items = rules.map(rule => {
      const item = entry(rule);
      const input = node("input");
      input.maxLength = 1000;
      input.autocomplete = "off";
      input.value = given.find(waiver => waiver.rule_id === rule.rule_id)?.reason || "";
      input.setAttribute("aria-required", "true");
      const error = node("small", "", "field-note field-error");
      error.id = "waiver-" + rule.rule_id + "-error";
      input.setAttribute("aria-describedby", error.id);
      input.oninput = () => {
        input.removeAttribute("aria-invalid");
        error.textContent = "";
      };
      const box = field("放行「" + ruleText(rule).name + "」的理由", input, "waiver-" + rule.rule_id);
      box.append(error);
      item.append(box);
      reasons.push({ rule, input, error });
      return item;
    });
    function take() {
      let first;
      for (const item of reasons) {
        if (item.input.value.trim()) continue;
        item.error.textContent = "请写一句理由。";
        item.input.setAttribute("aria-invalid", "true");
        first ||= item.input;
      }
      if (!first) return reasons.map(({ rule, input }) => ({ rule_id: rule.rule_id, reason: input.value.trim() }));
      first.focus();
    }
    return { items, take };
  }

  // waiverForm lists what stopped a publication; where every such rule can be
  // waived, it takes a reason for each and publishes again.
  function waiverForm(run, check, host) {
    const plan = run.plan;
    const { waivable, unwaivable } = blockers(check);
    const form = node("form", "", "blockers");
    form.noValidate = true;
    const rules = node("ul", "", "rules");
    const entry = ruleEntries(check, plan.productID, plan.assetID, plan.revisionID);
    const fields = unwaivable.length ? null : waiverFields(waivable, entry, plan.values.waivers);
    for (const rule of unwaivable) {
      const item = entry(rule);
      item.append(node("p", "这一条不能豁免，只能改契约。", "rule-description"));
      rules.append(item);
    }
    rules.append(...fields ? fields.items : waivable.map(entry));
    form.append(rules);
    if (!fields?.items.length) return form;
    const go = node("button", "带着理由发布", "go");
    go.type = "submit";
    form.append(node("p", "理由会随这个版本一起记录下来。", "mut"), go);
    form.onsubmit = event => {
      event.preventDefault();
      const waivers = fields.take();
      if (!waivers) return;
      const row = find(plan.productID, plan.assetID);
      if (!row) return;
      const values = { ...plan.values, waivers };
      run.stop();
      const next = send(row, plan.held, plan.to, { ...values, releases: plan.releases, revisionID: plan.revisionID });
      next.plan = { ...plan, values };
      openRun(next, { host });
    };
    return form;
  }

  // servedBefore reads a slot's history to say whether putting the release
  // there again is a restoration, which takes a reason.
  function servedBefore(productID, assetID, item, dest, releaseID, signal) {
    const path = slotRequest(productID, dest, assetID) + "/operations";
    return restores(async (after, size) => (await api(path + "?after_generation=" + after + "&page_size=" + size, { signal })).items,
      placementOf(item, dest), releaseID);
  }

  // promotionReason says whether the server would ask why this release goes to
  // production. A batch has nowhere to write it, so such an API is left out.
  // What cannot be read is left to the server.
  async function promotionReason(productID, assetID, entry, releases, revisionID, signal) {
    const item = { ...entry.row.item, releases };
    let compared = null;
    let restored = false;
    for (const dest of entry.dests) {
      const placement = placementOf(item, dest);
      const served = servedRelease(placement);
      const from = served ? placement.revision_id || releases.find(release => release.release_id === served)?.revision_id : "";
      if (from && from !== revisionID && (!compared || compared.classification === "COMPATIBLE")) {
        const found = await compareRevisions(productID, assetID, from, revisionID, signal).catch(() => null);
        if (found) {
          compared = { revisionID: from, classification: found.classification };
        }
      }
      restored ||= await servedBefore(productID, assetID, item, dest, entry.held.releaseID, signal).catch(() => false);
    }
    return reasonRequired(item, entry.held, entry.dests, compared, false, restored);
  }

  // ingressWhy says why a batch cannot send to the ingress of an entry: it
  // has problems, or closes routes nobody can agree to here. A preview that
  // cannot be read is left to the server.
  async function ingressWhy(productID, assetID, entry, request, signal) {
    const dest = entry.dests.find(isIngress);
    if (!dest) return "";
    const preview = await api(slotRequest(productID, dest, assetID) + "/preview", { data: request, signal }).catch(() => null);
    const verdict = preview && previewVerdict(preview);
    if (verdict?.count) return "发到入口有 " + verdict.count + " 个问题，请单独发布";
    return verdict?.closures.length ? "会关掉网关上手写的路由，请单独发布并逐条同意" : "";
  }

  // --- a batch ---------------------------------------------------------------

  async function openBatch(kind, rows) {
    if (batch?.running) return showBatch();
    const handle = context.openPanel({ title: batchKinds[kind], subtitle: rows.length + " 个 API", key: "batch" });
    const wait = loading("正在读取现在的发布情况…");
    wait.setAttribute("role", "status");
    handle.body.append(wait);
    const ids = rows.map(row => [row.ps.product.product_id, row.item.asset.api_asset_id]);
    await context.board.refresh();
    if (handle.signal.aborted) return;
    const fresh = ids.map(([productID, assetID]) => find(productID, assetID)).filter(Boolean);
    const plan = batchPlan(kind, fresh.map(row => ({ ...row, running: running(row.item.asset.api_asset_id) })));
    const take = await pooled(plan.take, async entry => {
      const row = fresh.find(candidate => candidate.item === entry.item);
      const productID = row.ps.product.product_id;
      const assetID = row.item.asset.api_asset_id;
      try {
        const releases = await readReleases(productID, assetID, handle.signal);
        if (!entry.held.draft) {
          const release = releases.find(item => item.release_id === entry.held.releaseID);
          const why = release && await promotionReason(productID, assetID, { ...entry, row }, releases, release.revision_id, handle.signal);
          return { ...entry, row, releases, revisionID: release?.revision_id, version: release?.version || entry.version,
            why: why ? "这次发布要写明原因，请单独发布"
              : await ingressWhy(productID, assetID, entry, { release_id: entry.held.releaseID }, handle.signal) };
        }
        const placement = placementOf(row.item, entry.dests[0]);
        let comparison = null;
        if (placement.revision_id && placement.revision_id !== entry.revisionID && servedRelease(placement)) {
          comparison = await compareRevisions(productID, assetID, placement.revision_id, entry.revisionID, handle.signal).catch(() => null);
        }
        const version = suggestFor(releases, comparison);
        const why = version ? await ingressWhy(productID, assetID, entry, { revision_id: entry.revisionID }, handle.signal)
          : "版本号要手动填，请单独发布";
        return { ...entry, row, releases, version, why };
      } catch (error) {
        return { ...entry, row, why: "没有读到它的版本：" + error.message };
      }
    });
    if (handle.signal.aborted) return;
    batch = {
      kind, running: false, started: false, stopping: false,
      items: take.filter(entry => !entry.why),
      skip: [...plan.skip, ...take.filter(entry => entry.why).map(entry => ({ name: entry.item.asset.display_name, why: entry.why }))],
    };
    showBatch(handle);
  }

  const outcomes = {
    done: "已生效", undecided: "网关还没有定论", failed: "有路由没生效", refused: "没有发布", unknown: "结果未确认", stale: "有人先改过，没有发布",
    unreadable: "已提交，读不到进度", replaced: "之后又被改过", sending: "正在发布", watching: "正在生效",
  };

  const outcomeOf = run => run.state === "failed" && run.gateways?.[0]?.kind === "ingress" ? "入口没有换上" : outcomes[run.state];

  function showBatch(existing) {
    const handle = existing || context.openPanel({ title: batchKinds[batch.kind], subtitle: batch.items.length + " 个 API", key: "batch" });
    const current = batch;
    function draw() {
      if (handle.signal.aborted) return;
      const list = node("ul", "", "batch");
      for (const entry of current.items) {
        const item = node("li");
        const text = node("div");
        text.append(node("strong", entry.item.asset.display_name),
          node("p", (entry.held.draft ? "生成 " : "") + entry.version + "，发到" +
            entry.dests.map(dest => destinationName(dest, entry.row.destinations)).join("和"), "mut"));
        for (const { dest, why } of entry.unsent) {
          text.append(node("p", "不发到" + destinationName(dest, entry.row.destinations) + "：" + why, "mut"));
        }
        const state = entry.run?.state;
        if (state) text.append(node("p", outcomeOf(entry.run) + (state === "refused" ? "：" + entry.run.title : ""), state === "done" ? "ok" :
          ["failed", "refused", "unknown", "stale"].includes(state) ? "bad" : "mut"));
        else if (current.started) text.append(node("p", current.running ? "等待" : "没有做", "mut"));
        item.append(text);
        if (entry.run) {
          const see = button(state === "unknown" ? "查看结果" : "查看", "small");
          see.dataset.f = "batch-" + entry.item.asset.api_asset_id;
          see.setAttribute("aria-label", see.textContent + " " + entry.item.asset.display_name);
          see.onclick = () => openRun(entry.run, { back: () => showBatch() });
          item.append(see);
        }
        list.append(item);
      }
      const parts = current.items.length ? [node("p", "一个接一个发布，一个出错不影响其他的。", "mut"), list] : [];
      if (current.skip.length) {
        const left = node("ul", "", "skipped");
        left.append(...current.skip.map(item => node("li", item.name + "：" + item.why)));
        parts.push(section("不包括", left));
      }
      const focused = handle.foot.contains(document.activeElement);
      handle.body.replaceChildren(...parts);
      let control;
      if (!current.started) {
        control = button(current.items.length ? "发布 " + current.items.length + " 个" : "没有可以发布的", "go wide");
        control.disabled = !current.items.length;
        control.onclick = run;
      } else if (current.running) {
        control = button(current.stopping ? "当前这个做完就停" : "停止后面的", "wide");
        control.disabled = current.stopping;
        control.onclick = () => {
          current.stopping = true;
          draw();
        };
      } else {
        control = button("完成", "go wide");
        control.onclick = () => handle.close();
      }
      handle.foot.replaceChildren(control);
      if (focused) control.focus();
    }
    current.draw = draw;
    draw();
  }

  async function run() {
    const current = batch;
    current.started = true;
    current.running = true;
    for (const entry of current.items) {
      if (current.stopping) break;
      // Read again, so that each goes from the generations of now.
      await context.board.refresh(entry.row.ps.product.product_id);
      const row = find(entry.row.ps.product.product_id, entry.item.asset.api_asset_id);
      if (!row || entry.dests.some(dest => !placementOf(row.item, dest) || running(entry.item.asset.api_asset_id)(dest))) continue;
      entry.run = send(row, entry.held, entry.dests, { version: entry.version, releases: entry.releases, revisionID: entry.revisionID });
      entry.run.batch = true;
      if (!entry.held.draft) {
        entry.run.reasonPlan = {
          productID: row.ps.product.product_id, assetID: row.item.asset.api_asset_id, held: entry.held, aimed: entry.dests[0],
          values: { targets: entry.dests.map(dest => dest.target_id) },
        };
      }
      const stop = entry.run.subscribe(() => current.draw());
      current.draw();
      await entry.run.settled;
      stop();
      current.draw();
    }
    current.running = false;
    current.draw();
    context.board.refresh();
    const done = current.items.filter(entry => entry.run?.state === "done").length;
    const rest = current.items.length - done;
    context.toast(batchKinds[current.kind] + "：" + done + " 个已生效" + (rest ? "，" + rest + " 个要看一下" : ""), "查看", () => showBatch());
  }

  return { openPlan, openRun, openBatch, send, runKey };
}
