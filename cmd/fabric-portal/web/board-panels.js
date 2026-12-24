// What a cell of the board opens: the destination with its routes and what
// can be done there, the draft, the versions of an API, and the setting up of
// a destination it does not have yet.
import {
  baselineRevision, blockedBy, blockWords, canTake, canTakeDown, destinationName, draftOf, external, isGateway, isIngress, itemDestinations, placementOf,
  publishable, refusedClosures, servedRelease, slotState, unreadableVersion, versionOf,
} from "./board-model.js";
import { checkBadge, checkDetail } from "./checks.js";
import { shortTime } from "./date-model.js";
import { readsEvidence, readDetails } from "./evidence.js";
import { poolBaseForm } from "./gateway.js";
import { pager } from "./pager.js";
import { person } from "./person.js";
import { inEffect, routeProgress, settlingWords, undecidedNext } from "./publish.js";
import { consoleLinks } from "./console-link.js";
import { changesSection, compareRevisions, operationNames, readReleases, section } from "./reads.js";
import { roleHint } from "./role-hint.js";
import {
  api, button, facts, field, howTo, list, loading, methodTag, node, productPath, revisionPath, segment, slotRequest, timeText,
} from "./workbench.js";
import { term } from "./popover.js";
import { announce, pathCode } from "./ui.js";

// generationFact is the generation of a slot, with what the word means.
function generationFact(value) {
  const box = node("span", String(value) + " ");
  box.append(term("代次", "是什么"));
  return box;
}

const routeWords = { done: "生效", waiting: "排队中", running: "进行中", failed: "没生效", replaced: "生效" };

const inPanel = 8;
let lists = 0;

// pagedList is a list of a panel: beyond a page's worth it has a search box
// and pages. words(item) is what the box looks in. draw(items) shows them; the
// page and what was typed stay.
export function pagedList({ label, noun = "个", placeholder, words, render }) {
  const id = "paged-" + ++lists;
  const element = node("div", "", "paged");
  const search = node("input");
  search.type = "search";
  search.placeholder = placeholder;
  search.setAttribute("aria-label", placeholder);
  search.autocomplete = "off";
  search.dataset.f = id + "-search";
  const items = node("ul", "", "versions-list");
  let all = [];
  let index = 0;
  const bar = pager({ id, label, resize() {}, to(next) {
    index = next;
    draw(all);
    announce("第 " + (index + 1) + " 页");
  } });
  search.oninput = () => {
    index = 0;
    draw(all);
  };
  element.append(search, items, bar.element);

  function draw(next) {
    all = next;
    const many = all.length > inPanel;
    search.hidden = !many;
    const text = many ? search.value.trim().toLowerCase() : "";
    const found = all.filter(item => words(item).toLowerCase().includes(text));
    index = Math.min(index, Math.max(0, Math.ceil(found.length / inPanel) - 1));
    items.replaceChildren(...found.slice(index * inPanel, (index + 1) * inPanel).map(render));
    if (!found.length) items.append(node("li", "没有符合的。", "mut"));
    bar.draw({ index, size: inPanel, sizes: [inPanel], noun, total: found.length });
    bar.element.hidden ||= !many;
  }

  return { element, draw };
}

export function detailPanels(context, find, { plans, importing }) {
  const contractButton = (productID, assetID) => {
    const control = button("看契约", "", "contract");
    control.onclick = () => context.navigate("contract/" + productID + "/" + assetID);
    return control;
  };

  // A button that opens a short form in its place: the confirmation of an
  // action that needs a reason.
  function reasoned({ label, className = "", submit, about, submitClass = "go", act }) {
    const box = node("div", "", "reasoned");
    const open = button(label, className);
    open.dataset.f = "act-" + label;
    const form = node("form", "", "warn-form");
    form.hidden = true;
    form.noValidate = true;
    const reason = node("input");
    reason.maxLength = 500;
    reason.autocomplete = "off";
    reason.id = "reason-" + label;
    const error = node("small", "", "field-note field-error");
    error.id = reason.id + "-error";
    reason.setAttribute("aria-describedby", error.id);
    const send = node("button", submit, submitClass);
    send.type = "submit";
    const cancel = button("取消");
    cancel.onclick = () => {
      form.hidden = true;
      open.hidden = false;
      open.focus();
    };
    const row = node("div", "", "acts");
    row.append(send, cancel);
    form.append(node("p", about), field("原因（必填）", reason, reason.id), error, row);
    open.onclick = () => {
      form.hidden = false;
      open.hidden = true;
      reason.focus();
    };
    form.onsubmit = async event => {
      event.preventDefault();
      if (!reason.value.trim()) {
        error.textContent = "请写一句原因。";
        reason.setAttribute("aria-invalid", "true");
        return reason.focus();
      }
      send.disabled = true;
      error.textContent = "";
      try {
        await act(reason.value.trim());
      } catch (failure) {
        error.textContent = failure.message;
      } finally {
        send.disabled = false;
      }
    };
    box.append(open, form);
    box.show = () => open.click();
    return box;
  }

  // --- a destination ---------------------------------------------------------

  function openSlot(productID, assetID, dest, { redeliver = false, mode = "" } = {}) {
    let row = find(productID, assetID);
    if (!row) return;
    const name = destinationName(dest, row.destinations);
    const handle = context.openPanel({
      title: name, subtitle: row.item.asset.display_name, key: "slot:" + assetID + ":" + dest.target_id,
      onClose: () => leave.forEach(stop => stop()),
    });
    const leave = [];
    const gateway = isGateway(dest);
    const ingress = isIngress(dest);
    const slotPath = slotRequest(productID, dest, assetID);
    // What only the panel of an ingress shows is loaded with it.
    let application;
    let applicationFailed = false;
    if (ingress) {
      import("./ingress-slot.js").then(module => {
        application = module.ingressSlot({ productID, assetID, dest, signal: handle.signal, redraw: () => draw() });
        draw();
      }, () => {
        applicationFailed = true;
        draw();
      });
    }
    let releases;
    let releaseError = "";
    let names = new Map();
    let namesOf;
    let pending = redeliver ? "重新下发" : mode;

    const editing = () => handle.body.querySelector("form.warn-form:not([hidden])");

    // reasonPlan is where a refusal of the operation that only a plan can
    // answer is taken up.
    async function operate(label, data, releaseID, version, reasonPlan) {
      const placement = placementOf(row.item, dest);
      const run = context.runs.operate({
        productID, assetID, name: row.item.asset.display_name, where: name, path: slotPath, data, label, releaseID,
        version: version || versionOf({ ...row.item, releases }, releaseID),
        targets: [dest.target_id], versionOf: id => releases?.find(item => item.release_id === id)?.version || versionOf(row.item, id),
        gateways: !gateway ? [] : [{
          target_id: dest.target_id, name, path: slotPath,
          ...ingress ? { kind: "ingress", count: placement.ingress?.latest_submission?.operation_count } : { names, routes: placement.routes || [] },
        }],
      });
      run.reasonPlan = reasonPlan;
      // A change of the portal is done with its answer; the gateway is followed.
      if (gateway) return plans.openRun(run);
      await run.settled;
      if (run.state !== "done") return plans.openRun(run);
      await context.board.refresh(productID);
      openSlot(productID, assetID, dest);
    }

    function routes(placement) {
      const list = node("ul", "", "routes");
      const halted = Boolean(placement.paused);
      for (const route of placement.routes || []) {
        const latest = route.latest_submission;
        const progress = inEffect(latest, placement.active_release_id) ? { state: "done" }
          : routeProgress(route, new Set([latest?.operation_id]), placement.active_release_id, halted);
        const operation = names.get(route.method + " " + route.operation_id);
        const item = node("li");
        const text = node("div");
        text.append(node("p", operation?.summary || route.operation_id));
        if (operation?.path) text.append(pathCode(operation.path, "mut"));
        if (progress.reason) {
          // What a route still serves is not the version in effect, so one that
          // cannot be read is not called that.
          const old = route.in_effect_release_id && versionOf({ ...row.item, releases }, route.in_effect_release_id);
          text.append(node("p", progress.reason + (old
            ? "现在还在用" + (old === unreadableVersion ? "原来" : "版本 " + old + " ") + "的内容。" : ""), "bad"));
        }
        // One that was sent and not yet answered is no longer in the queue.
        const word = progress.state === "waiting" && latest.attempts > 0 ? (latest.last_error ? "正在重试" : "已送出") : routeWords[progress.state] || progress.state;
        item.append(methodTag(route.method), text, node("span", word, progress.state === "failed" ? "bad" : "mut"));
        list.append(item);
      }
      return list;
    }

    let others;
    function takes(release) {
      return canTake({ ...row.item, releases }, { releaseID: release.release_id }, dest, row.permissions, row.destinations,
        Boolean(context.runs.at(assetID, dest.target_id)?.busy()));
    }

    function otherVersion(release) {
      const item = node("li");
      const text = node("div");
      const by = node("p", "", "mut");
      by.append(person(release.prepared_by, releases.map(one => one.prepared_by)), "，", timeText(release.prepared_at));
      text.append(node("strong", release.version, "mono"), by);
      item.append(text);
      const answer = takes(release);
      if (answer.ok) {
        const control = button(answer.back ? "退回" : "换上", "small");
        control.dataset.f = "take-" + release.release_id;
        control.setAttribute("aria-label", (answer.back ? "退回到 " : "换上 ") + release.version);
        control.onclick = () => plans.openPlan(productID, assetID, { releaseID: release.release_id }, dest);
        item.append(control);
      }
      return item;
    }

    // The versions this place does not serve.
    function otherVersions(placement) {
      const served = servedRelease(placement);
      const rest = releases?.filter(release => release.release_id !== served) || [];
      const offers = rest.some(release => takes(release).ok);
      const note = releaseError || (!releases ? "正在读取版本…"
        : rest.length ? "" : releases.length ? "只有这一个版本。" : "还没有版本。");
      if (note) return { offers, box: node("p", note, "mut") };
      others ||= pagedList({ label: "版本", placeholder: "找版本号", words: release => release.version, render: otherVersion });
      others.draw(rest);
      return { offers, box: others.element };
    }

    const blocksHere = () => (row.item.blocks || []).filter(block => block.target_id === dest.target_id);

    // What is left for the publisher once a block is lifted. A gateway route
    // target needs no withdrawal first (F05 §6.17), and nothing that was
    // cancelled is handed over by itself.
    function afterLifting(placement, block) {
      if (ingress) return "解除后这里可以照常发布。停止期间没送出的不会自动补发，要由发布人重试或发布新版本。";
      if (!gateway) {
        return placement.active_release_id && (!block.release_id || block.release_id === placement.active_release_id)
          ? "请先让发布人撤下受影响的内容；解除后由发布人单独恢复。" : "解除后这里可以照常发布。";
      }
      const release = placement.active_release_id;
      return release && (placement.routes || []).some(route => !inEffect(route.latest_submission, release))
        ? "解除后，没送到网关的路由不会自动补上，要由发布人重试或发布新版本。" : "解除后这里可以照常发布。";
    }

    // What the security roles do with a target, through the access
    // blocks (CR-0004).
    function accessControl(placement) {
      const parts = [];
      const words = blockWords(dest.kind);
      const blocksPath = productPath(productID) + "/publication-targets/" + segment(dest.target_id) + "/access-blocks";
      if (row.permissions.securityAdmin && !placement.blocked) {
        parts.push(reasoned({
          label: words.stop.label, className: "red", submit: words.stop.submit, submitClass: "red",
          about: words.stop.about(row.item.asset.display_name),
          act: async reason => {
            await api(blocksPath, { data: { api_asset_id: assetID, reason } });
            context.toast(words.stop.done(row.item.asset.display_name));
            await context.board.refresh(productID);
            openSlot(productID, assetID, dest);
          },
        }));
      }
      if (row.permissions.securityReviewer && (placement.blocked || blocksHere().length)) {
        const holder = node("div", "", "sec");
        const open = button(words.lift.label);
        open.onclick = async () => {
          const focused = document.activeElement === open;
          open.disabled = true;
          holder.append(loading("正在读取阻断记录…"));
          try {
            const found = [];
            let after = 0;
            for (;;) {
              const page = await api(blocksPath + "?page_size=100" + (after ? "&after_generation=" + after : ""), { signal: handle.signal });
              found.push(...page.items);
              if (!page.next_after_generation || page.next_after_generation <= after) break;
              after = page.next_after_generation;
            }
            const covering = found.filter(block => block.status === "BLOCK_ACTIVE" && (!block.api_asset_id || block.api_asset_id === assetID));
            holder.replaceChildren(...covering.map(block => {
              const box = node("div", "", "warn");
              const by = node("p", "", "mut");
              by.append(person(block.created_by, covering.map(one => one.created_by)), "，", timeText(block.created_at));
              box.append(node("p", words.record + (block.release_id ? "了一个版本" : block.api_asset_id ? "了这个 API" : "了整个发布目标") +
                "：" + block.reason), by, reasoned({
                label: words.lift.one, submit: words.lift.submit, about: afterLifting(placement, block),
                act: async reason => {
                  await api(blocksPath + "/" + segment(block.access_block_id) + "/clearance", { data: { reason } });
                  context.toast(words.lift.done);
                  await context.board.refresh(productID);
                  openSlot(productID, assetID, dest);
                },
              }));
              return box;
            }));
            if (!covering.length) holder.replaceChildren(node("p", "没有找到生效中的阻断记录。", "mut"));
            // The button that had focus is gone: the first thing to do with a
            // block takes it, else the panel does.
            if (focused) holder.querySelector("button")?.focus();
            if (focused && !holder.contains(document.activeElement)) handle.focusTitle();
          } catch (error) {
            open.disabled = false;
            holder.replaceChildren(open, node("p", error.message, "notice error"));
            if (focused) open.focus();
          }
        };
        holder.append(open);
        parts.push(holder);
      }
      return parts;
    }

    // What can be done with the set of routes of an application: it goes in,
    // or is taken away, as a whole.
    function ingressActions(placement, parts, acts, version) {
      const run = context.runs.at(assetID, dest.target_id);
      if (run?.busy()) {
        const see = button("看进度", "go wide");
        see.onclick = () => plans.openRun(run);
        parts.push(see);
        return;
      }
      // Nothing is sent after a set the gateway has not decided about.
      if (!row.permissions.publisher || placement.paused || slotState(placement).undecided) return;
      const releaseID = placement.active_release_id;
      const latest = placement.ingress?.latest_submission;
      const failed = slotState(placement).state === "failed";
      const expected_generation = placement.generation;
      const withdraw = (label, about) => reasoned({
        label, submit: "确认撤下", submitClass: "red", className: "red", about,
        act: reason => operate("撤下", { action: "WITHDRAW", expected_generation, reason }, releaseID, version),
      });
      if (placement.visibility === "WITHDRAWN") {
        // A withdrawal the gateway did not take is sent again.
        if (latest?.action === "WITHDRAW" && failed) {
          acts.append(withdraw("再撤一次", "上一次撤下没有成功。成功后这个应用的地址会全部变成 404，直到重新发布。"));
        } else if (!failed && !placement.blocked && !dest.disabled && slotState(placement).state === "withdrawn") acts.append(restore(placement));
        return;
      }
      if (placement.visibility !== "ACTIVE" || !releaseID) return;
      const barred = blockedBy(row.item, dest, releaseID);
      const closing = refusedClosures(placement).length;
      if (!barred && closing) {
        const agree = button("去勾选要关掉的路由", "go wide");
        agree.dataset.f = "agree";
        agree.onclick = () => plans.openPlan(productID, assetID, { assetID, releaseID }, dest);
        parts.push(agree);
      } else if (!barred && failed) {
        // Where the gateway refused the set, what is wrong comes first: the
        // same set would be refused again.
        const refused = latest?.status === "REJECTED";
        const retry = button("重试", refused ? "" : "go", "refresh");
        retry.dataset.f = "retry";
        // Where routes written by hand still serve, the server may ask which of
        // them may close; that is agreed to in a plan.
        retry.onclick = () => operate("重试", { action: "RESUBMIT", expected_generation, reason: "重试没有换上的路由" }, releaseID, version,
          { productID, assetID, held: { assetID, releaseID, closing: true }, aimed: dest, values: {} });
        if (refused) acts.append(retry);
        else parts.push(retry);
      }
      if (!barred && !failed) {
        acts.append(reasoned({
          label: "重新下发", submit: "确认重新下发", about: "契约不变。网关按它现在的设置，把全部路由重新生成一遍。",
          act: reason => operate("重新下发", { action: "REDELIVER", expected_generation, reason }, releaseID, version),
        }));
      }
      // A block does not stand in the way of taking it down. Where the gateway
      // refused the first set there is nothing to take.
      if (canTakeDown(placement)) acts.append(withdraw("撤下", "这个应用的地址会全部变成 404，直到重新发布。"));
    }

    // Restoring takes the release that was withdrawn, which the operations of
    // the slot tell.
    function restore(placement) {
      return reasoned({
        label: "恢复", submit: "确认恢复", about: "把撤下前的版本重新放出来。",
        act: async reason => {
          let releaseID = placement.active_release_id;
          if (!releaseID) {
            const { items } = await api(slotPath + "/operations?after_generation=" + Math.max(0, placement.generation - 10) + "&page_size=10");
            releaseID = items.findLast(item => item.action === "WITHDRAW")?.previous_release_id;
          }
          if (!releaseID) throw new Error("找不到撤下的是哪个版本，请从下面选一个版本换上。");
          const barred = blockedBy(row.item, dest, releaseID);
          if (barred) throw new Error(barred);
          await operate("恢复", { action: "RESTORE", release_id: releaseID, expected_generation: placement.generation, reason }, releaseID);
        },
      });
    }

    function draw() {
      if (handle.signal.aborted || editing()) return;
      row = find(productID, assetID) || row;
      const placement = placementOf(row.item, dest);
      if (!placement) {
        handle.body.replaceChildren(node("p", "当前身份读不到这里的发布状态。", "mut"));
        return;
      }
      const state = slotState(placement, { ...row.item, releases });
      const releaseID = placement.active_release_id;
      const told = releaseID ? versionOf({ ...row.item, releases }, releaseID, placement) : "";
      const version = told === unreadableVersion ? "" : told;
      const revisionID = placement.revision_id || releases?.find(item => item.release_id === releaseID)?.revision_id;
      // The names of the operations are in the contract, which not everybody
      // reads who reads the slot.
      if (dest.kind === "GATEWAY_ROUTE" && revisionID && namesOf !== revisionID && readsEvidence(row.permissions.workspace, row.permissions.owner)) {
        namesOf = revisionID;
        names = operationNames(productID, assetID, revisionID);
        setTimeout(draw, 600);
      }
      const focused = handle.body.contains(document.activeElement) ? document.activeElement.dataset.f : "";
      const now = node("div", "", "sec");
      const line = node("p", "", "now-line");
      // What an ingress serves may not be what was last sent there: it is
      // named beside the address.
      if (version && !ingress) line.append(node("strong", version, "mono"));
      line.append(node("span", state.text, state.state === "failed" ? "bad" : ""));
      if (state.state === "failed" && gateway) line.append(" ", howTo("gateway"));
      now.append(line);
      if (placement.changed_at) {
        const changed = node("p", "", "mut");
        if (placement.changed_by) changed.append(person(placement.changed_by), " ");
        changed.append("在 ", timeText(placement.changed_at), " 操作");
        now.append(changed);
      }
      const parts = [now];
      const shown = application?.(row, placement, releases);
      if (shown) parts.push(shown.about);
      if (applicationFailed) parts.push(node("p", "地址和接口清单没有加载出来，刷新页面再试。", "notice error"));
      // Over an undecided result, what is said of it below covers the pause.
      if (placement.paused && !(ingress && slotState(placement).undecided)) {
        const warn = node("div", "", "warn");
        // The pause over an undecided result ends by itself.
        const settling = ingress && placement.paused === "GENERATION_UNCERTAIN";
        warn.append(node("strong", "网关发布已暂停"), howTo("paused"), node("p", settling ? settlingWords
          : ingress ? "需要产品负责人向网关负责人核实代次后恢复。"
          : "需要产品负责人向网关负责人核实后恢复。在「看契约」的技术详情里操作。"));
        if (ingress && !settling && row.permissions.owner) {
          const go = button("去「网关入口」恢复", "small");
          go.dataset.f = "resume";
          go.onclick = () => context.navigate("settings/ingress/" + productID);
          warn.append(go);
        }
        parts.push(warn);
      }
      if (placement.disabled) {
        const warn = node("div", "", "warn");
        warn.append(node("strong", "受众已停用"), node("p", "这个文档的受众配置已经移除：发不到这里，发布过的内容没人能打开。受众配置在「设置」里。"));
        parts.push(warn);
      }
      if (ingress && slotState(placement).undecided) {
        const warn = node("div", "", "warn");
        warn.append(node("strong", "网关还没有定论"), howTo("undecided"),
          node("p", undecidedNext + (placement.paused ? "定下来之前，这个入口暂停发布。" : "")));
        parts.push(warn);
      }
      // The blocks of one release each, where the slot itself is not blocked.
      const barred = placement.blocked ? [] : blocksHere();
      if (barred.length) {
        const warn = node("div", "", "warn");
        // The security roles are told no versions.
        const named = barred.map(block => versionOf({ ...row.item, releases }, block.release_id));
        warn.append(node("strong", blockWords(dest.kind).some), node("p", (named.includes(unreadableVersion)
          ? "被阻断的版本" : "版本 " + named.join("、") + " ") + "换不上去，需要安全评审人解除。"));
        parts.push(warn);
      }
      if (placement.blocked) {
        const warn = node("div", "", "warn");
        warn.append(node("strong", blockWords(dest.kind).heading), node("p", ingress
          ? "Fabric 不再把新版本提交给网关；正在服务的流量不受影响。" + (canTakeDown(placement) ? "要停流量，由发布人在下面「撤下」。" : "")
          : gateway
          ? "Fabric 不再把这个 API 的变更提交给网关；网关上正在服务的流量不受影响。要立刻停流量，请在网关控制台撤销或封禁。"
          : !placement.active_release_id && placement.visibility !== "WITHDRAWN"
          ? "这里什么都发不进来，要等安全评审人解除阻断。" : placement.visibility === "WITHDRAWN"
          ? "等安全评审人解除阻断，之后由发布人恢复。" : "这份内容现在没人能打开。发布人先撤下它，安全评审人才能解除。"));
        parts.push(warn);
      }
      if (shown?.problems) parts.push(shown.problems);
      const acts = node("div", "", "acts");
      if (ingress) {
        ingressActions(placement, parts, acts, version);
        if (shown?.open) parts.push(shown.open);
      } else if (gateway && releaseID) {
        parts.push(section("路由", routes(placement)));
        const missing = (placement.routes || []).filter(route => !inEffect(route.latest_submission, releaseID)).length;
        const run = context.runs.at(assetID, dest.target_id);
        if (run?.busy()) {
          const see = button("看进度", "go wide");
          see.onclick = () => plans.openRun(run);
          parts.push(see);
        } else if (row.permissions.publisher && !blockedBy(row.item, dest, releaseID)) {
          if (missing) {
            const retry = button("重试这 " + missing + " 条", "go", "refresh");
            retry.dataset.f = "retry";
            retry.onclick = () => operate("重试", {
              action: "RESUBMIT", expected_generation: placement.generation, reason: "重试 " + missing + " 条没有生效的路由",
            }, releaseID, version);
            parts.push(retry);
          }
          const redo = reasoned({
            label: "重新下发", submit: "确认重新下发", about: "契约不变。网关按它现在的设置，把全部路由重新生成一遍。",
            act: reason => operate("重新下发", { action: "REDELIVER", expected_generation: placement.generation, reason }, releaseID, version),
          });
          acts.append(redo);
        }
      }
      if (!gateway && row.permissions.publisher) {
        if (placement.visibility === "ACTIVE") {
          acts.append(reasoned({
            label: "撤下", submit: "确认撤下", about: "撤下后这里不再提供这份文档。可以再恢复。",
            act: reason => operate("撤下", { action: "WITHDRAW", expected_generation: placement.generation, reason }, releaseID, version),
          }));
        } else if (placement.visibility === "WITHDRAWN" && !placement.blocked && !placement.disabled) acts.append(restore(placement));
      }
      if (publishable(dest) && !placement.disabled && row.item.releases && (row.permissions.publisher || releases?.length)) {
        const rest = otherVersions(placement);
        // Only a list that offers something is a list to change from.
        parts.push(section(rest.offers ? "换一个版本" : releaseID ? "其他版本" : "版本", rest.box));
      }
      acts.append(...accessControl(placement));
      acts.append(contractButton(productID, assetID));
      parts.push(acts);
      if (gateway) parts.push(consoleLinks(assetID, [dest]));
      const technical = node("details", "", "technical");
      technical.append(node("summary", "技术详情"), facts([
        ["发布目标 ID", node("code", dest.target_id)], ["代次", generationFact(placement.generation)],
        ["版本 ID", releaseID ? node("code", releaseID) : null],
        ...gateway ? [["网关池", dest.gateway_pool + " / " + dest.gateway_key],
          ...ingress ? [["应用", placement.ingress?.backend_key]] : [], ["汇总", placement.route_summary || null]]
          : [["门户", dest.portal_key], ["受众", dest.audience]],
      ], "facts compact"));
      technical.open = Boolean(handle.body.querySelector("details.technical")?.open);
      parts.push(technical);
      handle.body.replaceChildren(...parts);
      if (pending) {
        const action = [...acts.querySelectorAll(".reasoned")].find(item => item.firstChild.dataset.f === "act-" + pending);
        if (action) {
          pending = "";
          action.show();
          return;
        }
      }
      if (focused) handle.body.querySelector("[data-f=\"" + CSS.escape(focused) + "\"]")?.focus({ preventScroll: true });
    }

    leave.push(context.board.subscribe(draw), context.runs.subscribe(draw));
    handle.signal.addEventListener("abort", () => leave.forEach(stop => stop()), { once: true });
    draw();
    // The board says who reads releases: it gives them to nobody else.
    if (!row.item.releases) return;
    readReleases(productID, assetID, handle.signal).then(items => {
      releases = items;
      draw();
    }, error => {
      releaseError = "读不到版本列表：" + error.message;
      draw();
    });
  }

  // --- a draft ---------------------------------------------------------------

  async function openDraft(productID, assetID) {
    const row = find(productID, assetID);
    const draft = row && draftOf(row.item);
    if (!draft) return;
    const evidence = readsEvidence(row.permissions.workspace, row.permissions.owner);
    const handle = context.openPanel({
      title: "草稿 " + draft.sequence,
      subtitle: row.item.asset.display_name + (evidence ? "" : "，" + shortTime(draft.createdAt) + " 导入"), key: "draft:" + assetID,
    });
    const { signal } = handle;
    const path = revisionPath(productID, assetID, draft.revisionID);
    const baseline = baselineRevision(row.item, row.destinations, draft.revisionID);
    const checks = node("div");
    const checkSection = section("检查", checks);
    // Who imported it is for whoever reads the revision.
    if (evidence) {
      const imported = node("p", "", "mut");
      imported.append(timeText(draft.createdAt), " 导入");
      api(path, { signal }).then(revision => {
        imported.replaceChildren(person(revision.imported_by), " 在 ", timeText(revision.created_at), " 导入");
      }, () => {});
      handle.body.append(imported);
    }
    handle.body.append(checkSection, term("草稿", "什么是草稿"));

    if (evidence) {
      checks.append(loading("正在读取检查结果…"));
      list(path + "/check-runs", signal).then(async runs => {
        const latest = runs.toSorted((a, b) => Date.parse(b.completed_at) - Date.parse(a.completed_at))[0];
        if (!latest) return checks.replaceChildren(node("p", "还没有检查过。", "mut"));
        const detail = await api(path + "/check-runs/" + segment(latest.check_run_id), { signal });
        const summary = node("p");
        summary.append(checkBadge(detail.check_run), " ", person(detail.check_run.requested_by), " 在 ",
          timeText(detail.check_run.completed_at), " 运行");
        const names = operationNames(productID, assetID, draft.revisionID);
        const all = readDetails("规则和发现", () => Promise.resolve(detail),
          value => checkDetail(value, Promise.resolve({ get: key => names.get(key)?.summary })), signal);
        all.open = detail.check_run.status === "FAIL";
        checks.replaceChildren(summary, all);
      }).catch(error => {
        if (!signal.aborted) checks.replaceChildren(node("p", "没有读到检查结果。" + error.message, "notice error"));
      });
    } else checks.append(draft.check ? checkBadge(draft.check) : node("p", "还没有检查过。", "mut"));

    if (row.permissions.author) {
      const run = button("运行检查", "small", "check");
      const status = node("p", "", "status-line");
      status.setAttribute("role", "status");
      run.onclick = async () => {
        run.disabled = true;
        status.textContent = "正在检查…";
        try {
          await importing.check(productID, assetID, draft.revisionID);
          if (!signal.aborted) openDraft(productID, assetID);
        } catch (error) {
          status.textContent = error.message;
          run.disabled = false;
        }
      };
      checkSection.append(run, status);
    }

    if (evidence) {
      const comparison = baseline ? compareRevisions(productID, assetID, baseline, draft.revisionID, signal) : null;
      comparison?.catch(() => {});
      handle.body.append(changesSection(comparison));
    }
    const acts = node("div", "", "acts");
    acts.append(contractButton(productID, assetID));
    if (row.permissions.author) {
      const more = button("导入新的文件", "", "import");
      more.onclick = () => importing.importTo(productID, assetID);
      acts.append(more);
    }
    handle.body.append(acts);
    const who = roleHint(productID, row.item.asset.workspace_id, row.permissions, { signal, draft: true });
    if (who) handle.body.append(who);
    if (row.permissions.author && row.permissions.publisher) {
      const held = { assetID, draft: draft.revisionID };
      const dest = itemDestinations(row.destinations, row.item).filter(publishable)
        .find(item => canTake(row.item, held, item, row.permissions, row.destinations).ok);
      const publish = button("发布这份草稿", "go wide");
      publish.disabled = !dest;
      publish.onclick = () => plans.openPlan(productID, assetID, { draft: draft.revisionID }, dest);
      handle.foot.append(publish);
      if (!dest) handle.foot.append(node("p", "现在没有可以发布到的地方。", "mut"));
    }
  }

  // --- the versions of an API ------------------------------------------------

  async function openVersions(productID, assetID, choose) {
    const row = find(productID, assetID);
    if (!row) return;
    const handle = context.openPanel({ title: "版本", subtitle: row.item.asset.display_name, key: "versions:" + assetID });
    handle.body.append(loading("正在读取版本…"));
    try {
      const releases = await readReleases(productID, assetID, handle.signal);
      // Where the panel covers the board there is nothing to drag onto.
      const cover = matchMedia("(max-width: 40rem)");
      const version = release => {
        const item = node("li");
        const text = node("div");
        let name = node("strong", release.version, "mono");
        if (row.permissions.publisher) {
          // The version itself is what is dragged, as on the board.
          name = node("button", release.version, "chip old");
          name.type = "button";
          Object.assign(name.dataset, { product: productID, asset: assetID, release: release.release_id, f: "versions-" + release.release_id });
          if (!cover.matches) name.dataset.drag = "";
          name.setAttribute("aria-label", release.version + "。回车选去向" + (cover.matches ? "" : "，空格拿起后可放到发布板的格子上"));
          name.setAttribute("aria-haspopup", "menu");
          name.onclick = () => choose(release.release_id, name, releases);
        }
        const by = node("p", "", "mut");
        by.append(person(release.prepared_by, releases.map(one => one.prepared_by)), "，", timeText(release.prepared_at));
        text.append(name, by);
        item.append(text);
        if (row.permissions.publisher) {
          const control = button("发到…", "small");
          control.dataset.f = "send-" + release.release_id;
          control.setAttribute("aria-haspopup", "menu");
          control.setAttribute("aria-label", "把 " + release.version + " 发到…");
          control.onclick = () => choose(release.release_id, control, releases);
          item.append(control);
        }
        return item;
      };
      const versions = pagedList({ label: "版本", placeholder: "找版本号", words: release => release.version, render: version });
      versions.draw(releases);
      cover.addEventListener("change", () => versions.draw(releases), { signal: handle.signal });
      handle.body.replaceChildren(versions.element, term("版本", "什么是版本"), contractButton(productID, assetID));
    } catch (error) {
      if (!handle.signal.aborted) handle.body.replaceChildren(node("p", error.message, "notice error"));
    }
  }

  // --- a destination not there yet -------------------------------------------

  function openSetup(productID, assetID, column) {
    const row = find(productID, assetID);
    if (!row) return;
    const handle = context.openPanel({ title: "启用" + column.name, subtitle: row.item.asset.display_name, key: "setup:" + assetID });
    if (column.kind === "PORTAL") {
      const go = button("去设置里登记文档门户", "go wide");
      go.onclick = () => context.navigate("settings/management/" + productID);
      handle.body.append(node("p", "这个产品还没有登记" + column.name + "。登记受众和发布目标后，版本就能发到这里。"), go);
      return;
    }
    const asset = row.item.asset;
    if (!external(asset)) {
      const name = column.name.replace("网关", "入口");
      handle.setTitle("接上" + name);
      const wait = loading("正在读取网关入口…");
      wait.setAttribute("role", "status");
      handle.body.append(wait);
      import("./ingress-setup.js").then(module => {
        if (!handle.signal.aborted) module.connectPanel(context, handle, { productID, asset, environment: column.environment, name, wait });
      }, () => wait.replaceWith(node("p", "这一页没有加载出来，刷新页面再试。", "notice error")));
      return;
    }
    const root = productPath(productID);
    const form = poolBaseForm({
      title: "启用" + column.name, signal: handle.signal, environment: column.environment,
      submit: async (parsed, given) => {
        if (parsed.provider !== asset.provider_id) {
          throw new Error("pool-base 的提供方是 " + parsed.provider + "，资产的是 " + asset.provider_id + "。");
        }
        await api(root + "/gateway-route-targets", {
          signal: handle.signal, data: {
            api_asset_id: assetID, gateway_key: given.key, gateway_pool: parsed.pool, gateway_environment: parsed.environment,
            environment: given.environment, provider_id: parsed.provider, gateway_generation: given.generation,
            configuration: parsed.configuration,
          },
        });
        await context.board.refresh(productID);
        handle.close();
        context.toast(column.name + "可以用了，把版本拖过去发布");
      },
    });
    handle.body.append(node("p", "登记网关路由目标后，版本就能发到这里。网关会按它检查身份、签名并转给承运商。"), form);
  }

  return { openSlot, openDraft, openVersions, openSetup };
}
