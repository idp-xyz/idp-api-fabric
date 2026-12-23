// 「API 信息」: what an API is called, who answers for it and where it stands
// in its life, in the panel. Whoever maintains its workspace, and the product
// owner, change it here, deprecate it, retire it, restore it, or remove a
// registration made by mistake.
import { permissions } from "./access.js";
import { contactControl, responsibleField } from "./asset-fields.js";
import {
  announcementDraft, changeBody, descriptionBody, endedWords, goneReplacement, lifecycleWords, movesFrom, removable, replacements, retired, today,
} from "./asset-model.js";
import { assetDestinations, destinationName, isIngress, liveAt, placementOf, versionOf } from "./board-model.js";
import { formField, keyInvalid, keyPattern, selectControl, textControl } from "./management-fields.js";
import { person } from "./person.js";
import { announce } from "./usage.js";
import { api, assetPath, badge, button, facts, loading, methodTag, node, productPath, timeText } from "./workbench.js";

const gatewayStays = "网关路由 Fabric 撤不了，要先让网关管理员撤掉；文档都撤下以后，在下线时确认。";
const gatewayWarning = "Fabric 撤不了网关路由，请先让网关管理员撤掉；没有撤掉就确认，调用方仍然能调到它";
const routesStayAway = "恢复不会带回网关路由：恢复后请发布人在发布板点开网关那一格，选「重新下发」。";

// Who to ask about an API: whoever answers for it and how to reach them, or
// nothing where neither is said.
export function contactLine(asset) {
  if (!asset.responsible && !asset.contact) return null;
  const line = node("p", "", "asset-contact");
  if (asset.responsible) line.append("负责人 ", person(asset.responsible), ...asset.contact ? [" · "] : []);
  else line.append("联系方式 ");
  line.append(asset.contact || "");
  return line;
}

// What is said of a lifecycle change that the server accepted. Telling the
// users of the API is offered in the panel, see tellUsers.
function lifecycleChanged(context, asset) {
  const words = { DEPRECATED: "已弃用 ", RETIRED: "已下线 " }[asset.lifecycle];
  context.toast(words ? words + asset.display_name : asset.display_name + " 现在是" + lifecycleWords[asset.lifecycle]);
}

export function openAssetInfo(context, productID, assetID) {
  const handle = context.openPanel({ title: "API 信息", key: "asset:" + assetID });
  const path = assetPath(productID, assetID);
  const self = context.identity.principal;
  let asset;
  let routesGone = false; // just restored, and its gateway routes did not come back
  let untold = false; // just deprecated or retired, and nobody was told yet

  const item = () => context.board.asset(productID, assetID);
  // Every API of the product on the board, the retired ones with them.
  const others = () => {
    const found = context.board.product(productID);
    return found ? [...found.items, ...found.retired] : [];
  };
  const nameOf = id => context.board.asset(productID, id)?.asset.display_name || "";
  const rights = () => permissions(context.caller(productID), asset.workspace_id);
  const edits = () => rights().owner || rights().maintainer;

  async function read() {
    const wait = loading("正在读取…");
    wait.setAttribute("role", "status");
    handle.body.replaceChildren(wait);
    handle.foot.replaceChildren();
    context.board.ensure();
    try {
      asset = await api(path, { signal: handle.signal });
    } catch (error) {
      if (!handle.signal.aborted) wait.replaceWith(node("p", error.message, "notice error"));
      return false;
    }
    return !handle.signal.aborted;
  }

  const focus = name => handle.body.querySelector("[data-f=\"" + name + "\"]")?.focus();

  function act(label, className, name, run) {
    const control = button(label, className);
    control.dataset.f = name;
    control.onclick = run;
    return control;
  }

  // The information as it stands, and what can be done about it.
  function view(focused) {
    handle.setTitle(asset.display_name, "API 信息");
    const detail = asset.lifecycle_detail || {};
    const stage = badge(asset.lifecycle, lifecycleWords[asset.lifecycle]);
    const rows = [
      ["名称", asset.display_name], ["领域键", asset.domain_key],
      ["负责人", asset.responsible ? person(asset.responsible) : "未指定"],
      ["联系方式", asset.contact || "未填写"], ["生命周期", stage],
    ];
    if (detail.reason) rows.push(["原因", detail.reason]);
    if (detail.sunset_date) rows.push(["计划下线", detail.sunset_date]);
    if (detail.replacement_api_asset_id) rows.push(["替代 API", replacementLink(detail.replacement_api_asset_id)]);
    if (detail.changed_at) rows.push(["生命周期改动", by(detail.changed_by, detail.changed_at)]);
    rows.push(["登记", by(asset.created_by, asset.created_at)], ["资产键", node("code", asset.asset_key)]);
    handle.body.replaceChildren(facts(rows, "facts compact"));
    if (detail.gateway_routes_removed) {
      const line = node("p", "", "mut");
      line.append("网关路由由 ", person(detail.changed_by), " 在 ", timeText(detail.changed_at), " 确认已撤掉。");
      handle.body.append(line);
    }
    if (routesGone || detail.gateway_routes_removed && edits()) handle.body.append(node("p", routesStayAway, "notice"));
    if (!edits()) return;
    if (untold && endedWords(asset)) handle.body.append(tellUsers());

    const edit = act("编辑信息", "small", "asset-edit", editing);
    const steps = node("div", "", "asset-steps");
    steps.append(...movesFrom(asset.lifecycle).map(move => act(move.label, "small", "asset-to-" + move.to,
      () => move.to === "DEPRECATED" ? deprecating() : change(move.to, {}, steps, "asset-to-" + move.to))));
    if (!retired(asset)) steps.append(act("下线…", "small", "asset-retire", retiring));
    const status = node("p", "", "status-line");
    status.setAttribute("role", "status");
    steps.append(status);
    handle.body.append(edit, node("h3", "生命周期"), steps);
    if (removable(asset)) {
      handle.body.append(node("h3", "登记错了"), node("p", "还没有导入过任何契约的 API 可以删除登记。", "mut"),
        act("删除登记", "small danger", "asset-remove", remove));
    }
    if (focused) focus(focused);
  }

  function tellUsers() {
    const box = node("div", "", "notice asset-tell");
    const successor = asset.lifecycle_detail?.replacement_api_asset_id;
    const live = successor && context.board.asset(productID, successor)?.asset;
    box.append(node("p", "使用方还不知道。发一条公告，内容已经写好，可以再改；接入了的使用方会收到并要确认。"),
      act("发公告", "small go", "asset-tell", () => announce({ ...asset, product_id: productID }, announcementDraft(asset, live && !retired(live) ? live.display_name : ""))));
    return box;
  }

  function by(who, at) {
    const line = node("span");
    line.append(person(who), " · ", timeText(at));
    return line;
  }

  function replacementLink(id) {
    const link = node("a", nameOf(id) || "查看替代 API");
    link.href = "#contract/" + productID + "/" + id;
    const gone = goneReplacement(context.board.asset(productID, id)?.asset);
    if (!gone) return link;
    const words = node("span");
    words.append(gone[0], link, gone[1]);
    return words;
  }

  // A form in the panel: what it sends, and what it says when refused.
  function form(title, fields, { submit, send, danger = false, note = "" }) {
    const element = node("form", "", "form asset-form");
    element.noValidate = true;
    const status = node("p", "", "status-line");
    status.setAttribute("role", "status");
    const go = node("button", submit, danger ? "primary danger" : "primary");
    go.type = "submit";
    const cancel = act("取消", "secondary", "asset-cancel", () => view("asset-edit"));
    const row = node("div", "", "form-actions");
    row.append(go, cancel);
    element.append(node("h3", title), ...note ? [node("p", note, "mut")] : [], ...fields, row, status);
    element.onsubmit = async event => {
      event.preventDefault();
      if (!element.reportValidity()) return;
      go.disabled = true;
      status.textContent = "";
      status.classList.remove("publication-error");
      try {
        await send();
      } catch (error) {
        if (handle.signal.aborted) return;
        status.textContent = error.message;
        status.classList.add("publication-error");
        if (error.status === 412) {
          status.append(" ", act("重新读取", "small", "asset-reread", start));
        }
      } finally {
        go.disabled = false;
      }
    };
    handle.body.replaceChildren(element);
    element.querySelector("input, select, textarea")?.focus();
    return element;
  }

  const write = (data, method, suffix = "") =>
    api(path + suffix, { method, data, ifMatch: "\"" + asset.version + "\"", signal: handle.signal });

  async function saved(next) {
    asset = next;
    await context.board.refresh(productID);
    // The answer to a write carries no overview; what was imported is read.
    if (!handle.signal.aborted && await read()) view("asset-edit");
  }

  function editing() {
    const name = textControl(120, { value: asset.display_name });
    const domain = textControl(63, { value: asset.domain_key, pattern: keyPattern });
    domain.title = keyInvalid;
    const responsible = responsibleField({
      self, owner: rights().owner, product: productID, workspace: asset.workspace_id, current: asset.responsible,
      prefix: "asset-responsible", signal: handle.signal,
    });
    const contact = contactControl(asset.contact);
    form("编辑信息", [
      formField("名称", name, "asset-edit-name"), formField("领域键", domain, "asset-edit-domain"),
      ...responsible.fields, formField("联系方式", contact, "asset-edit-contact", { note: "选填，最多 200 字。" }),
    ], {
      submit: "保存",
      async send() {
        const next = await write(descriptionBody({
          name: name.value, domain: domain.value, responsible: responsible.value(), contact: contact.value,
        }), "PATCH");
        context.toast("已保存");
        await saved(next);
      },
    });
  }

  function reasonControl() {
    const control = node("textarea");
    control.required = true;
    control.maxLength = 500;
    control.rows = 3;
    return control;
  }

  function replacementControl(current) {
    const control = selectControl(Object.fromEntries(replacements(others(), asset).map(other =>
      [other.api_asset_id, other.display_name + "（" + other.asset_key + (retired(other) ? "，已下线" : "") + "）"])), "不指定");
    control.required = false;
    // What is named stays chosen though the board has not read it.
    if (current && ![...control.options].some(option => option.value === current)) control.add(new Option("现在指定的 API", current));
    control.value = current || "";
    return control;
  }

  async function sendChange(to, said) {
    const before = asset;
    const next = await write(changeBody(to, said), "POST", "/lifecycle");
    untold = next.version !== before.version && Boolean(endedWords(next));
    routesGone = Boolean(before.lifecycle_detail?.gateway_routes_removed) && !retired(next);
    if (next.version === before.version) context.toast("没有改动");
    else if (next.lifecycle === before.lifecycle) context.toast("已更新弃用说明");
    else lifecycleChanged(context, next);
    await saved(next);
  }

  // A move that asks for nothing more is sent from its button.
  async function change(to, said, steps, name) {
    const status = steps.querySelector(".status-line");
    steps.querySelectorAll("button").forEach(control => { control.disabled = true; });
    try {
      await sendChange(to, said);
    } catch (error) {
      if (handle.signal.aborted) return;
      steps.querySelectorAll("button").forEach(control => { control.disabled = false; });
      status.textContent = error.message;
      status.classList.add("publication-error");
      focus(name);
    }
  }

  function deprecating() {
    const detail = asset.lifecycle_detail || {};
    const reason = reasonControl();
    reason.value = detail.reason || "";
    const sunset = textControl(10, { type: "date", required: false });
    // A date that was said before may have passed and may stay.
    sunset.min = detail.sunset_date && detail.sunset_date < today() ? detail.sunset_date : today();
    const replacement = replacementControl(detail.replacement_api_asset_id);
    const again = asset.lifecycle === "DEPRECATED";
    sunset.value = detail.sunset_date || "";
    form(again ? "修改弃用说明" : "弃用", [
      formField("原因", reason, "asset-reason", { note: "读契约的人会看到。" }),
      formField("计划下线日期", sunset, "asset-sunset", { note: "选填，不早于今天。" }),
      formField("替代 API", replacement, "asset-replacement", { note: "选填。" }),
    ], {
      submit: again ? "保存" : "弃用",
      note: again ? "" : "弃用后照常可用，发布板、关系图和切换列表上标「已弃用」，契约页顶部说明原因。",
      send: () => sendChange("DEPRECATED", { reason: reason.value, sunset: sunset.value, replacement: replacement.value }),
    });
  }

  // Where a release of the API is in effect: as the board has it, or as the
  // server said when it refused.
  function inEffect() {
    const found = item();
    const destinations = context.board.product(productID)?.destinations || [];
    if (!found?.placements) return [];
    return assetDestinations(destinations, found.asset).map(dest => ({ dest, placement: placementOf(found, dest) }))
      .filter(place => liveAt(place.dest, place.placement))
      .map(place => ({ ...place, version: versionOf(found, place.placement.active_release_id || place.placement.ingress.in_effect_release_id,
        place.placement) }));
  }

  function stillInEffect(places) {
    handle.setTitle(asset.display_name, "下线");
    const items = node("ul", "", "asset-places");
    const destinations = context.board.product(productID)?.destinations || [];
    for (const { dest, placement, version } of places) {
      const gateway = dest.kind === "GATEWAY_ROUTE";
      const name = destinationName(dest, destinations);
      const row = node("li");
      const words = node("span");
      words.append(node("b", name), " " + version);
      row.append(words);
      if (gateway) row.append(node("span", "需要网关管理员撤掉", "mut"));
      else if (placement?.visibility === "WITHDRAWN") {
        // Asked for, and the gateway has not been read to have done it.
        const see = act("看进度", "small", "asset-withdraw-" + dest.target_id, () => context.actions.openSlot(productID, assetID, dest));
        see.setAttribute("aria-label", "看撤下进度：" + name);
        row.append(node("span", "撤下还没有被网关确认", "mut"), see);
      } else if (rights().publisher) {
        const withdraw = act("去撤下", "small", "asset-withdraw-" + dest.target_id,
          () => context.actions.openSlot(productID, assetID, dest));
        withdraw.setAttribute("aria-label", "去撤下：" + name);
        row.append(withdraw);
      } else row.append(node("span", "需要发布人撤下", "mut"));
      items.append(row);
    }
    const back = act("返回", "secondary", "asset-cancel", () => view("asset-retire"));
    handle.body.replaceChildren(node("h3", "还在这些地方生效"), node("p", "全部撤下以后才能下线。撤下后回到「API 信息」继续。", "mut"), items,
      ...places.some(place => isIngress(place.dest)) ? [node("p", "入口要由发布人撤下：撤下后这个应用的地址会全部变成 404。", "notice")] : [],
      ...places.some(place => place.dest.kind === "GATEWAY_ROUTE") ? [node("p", gatewayStays, "notice")] : [], back);
    back.focus();
  }

  // The routes still registered for the gateway, and the confirmation that
  // they are gone there, without which the API is not retired.
  function gatewayConfirmation(places) {
    const fields = node("div", "", "asset-gateway");
    const destinations = context.board.product(productID)?.destinations || [];
    for (const { dest, version } of places) {
      const list = node("ul", "", "asset-routes");
      list.append(node("li", "正在读取路由…", "mut"));
      const title = node("p");
      title.append(node("b", destinationName(dest, destinations)), " " + version);
      fields.append(title, list);
      api(productPath(productID) + "/gateway-route-targets/" + encodeURIComponent(dest.target_id), { signal: handle.signal })
        .then(target => list.replaceChildren(...target.configuration.routes.map(route => {
          const row = node("li");
          row.append(methodTag(route.method), node("code", route.logical_path));
          return row;
        })), error => {
          if (!handle.signal.aborted) list.replaceChildren(node("li", "读不到路由表。" + error.message, "bad"));
        });
    }
    const box = node("input");
    box.type = "checkbox";
    box.required = true;
    box.id = "asset-gateway-removed";
    box.dataset.f = box.id;
    box.setAttribute("aria-describedby", "asset-gateway-warning");
    const label = node("label", "", "asset-check");
    label.append(box, "网关上的这些路由已经撤掉");
    const warning = node("p", gatewayWarning, "notice");
    warning.id = "asset-gateway-warning";
    fields.append(label, warning);
    return { fields, box };
  }

  function retiring() {
    const places = inEffect();
    if (places.some(place => place.dest.kind !== "GATEWAY_ROUTE")) return stillInEffect(places);
    handle.setTitle(asset.display_name, "下线");
    const detail = asset.lifecycle_detail || {};
    const reason = reasonControl();
    reason.value = detail.reason || "";
    const replacement = replacementControl(detail.replacement_api_asset_id);
    const gateway = places.length ? gatewayConfirmation(places) : null;
    const element = form("下线", [
      formField("原因", reason, "asset-reason"),
      formField("替代 API", replacement, "asset-replacement", { note: "选填。" }),
      ...gateway ? [gateway.fields] : [],
    ], {
      submit: "下线…", danger: true,
      note: "下线后不能再导入、检查和发布，发布板和各处列表默认不再显示；历史都保留，以后可以恢复。",
      async send() {
        const sure = await context.confirm("下线 " + asset.display_name, [["API", asset.display_name], ["资产键", asset.asset_key]], "下线", "下线后不能再导入、检查和发布，默认从发布板隐藏。历史保留，可以恢复。", { danger: true });
        if (!sure || handle.signal.aborted) return;
        try {
          await sendChange("RETIRED", {
            reason: reason.value, sunset: detail.sunset_date, replacement: replacement.value, gatewayRemoved: Boolean(gateway?.box.checked),
          });
        } catch (error) {
          if (!error.activeDestinations || handle.signal.aborted) throw error;
          // Something went into effect since the board was read.
          await context.board.refresh(productID);
          if (handle.signal.aborted) return;
          if (error.activeDestinations.every(place => place.kind === "GATEWAY_ROUTE") && inEffect().length) return retiring();
          const destinations = context.board.product(productID)?.destinations || [];
          stillInEffect(error.activeDestinations.map(place => ({
            dest: destinations.find(dest => dest.target_id === place.target_id &&
              (dest.kind !== "GATEWAY_ROUTE" || dest.api_asset_id === assetID)) || place,
            version: item() ? versionOf(item(), place.release_id) : "",
          })));
        }
      },
    });
    if (gateway) {
      const go = element.querySelector("button[type=submit]");
      go.disabled = true;
      gateway.box.onchange = () => { go.disabled = !gateway.box.checked; };
    }
  }

  async function remove() {
    const sure = await context.confirm("删除登记", [["API", asset.display_name], ["资产键", asset.asset_key]], "删除登记", "这条登记会被删掉，资产键可以重新使用；审计记录保留。", { danger: true });
    if (!sure || handle.signal.aborted) return;
    try {
      await write(undefined, "DELETE");
    } catch (error) {
      if (handle.signal.aborted) return;
      view();
      handle.body.append(node("p", error.message, "notice error"));
      focus("asset-remove");
      return;
    }
    const name = asset.display_name;
    handle.close({ focus: false });
    // The contract page of what is gone has nothing left to show. It is left
    // at once, or reading the board again would bring its address back.
    if (location.hash.includes(assetID)) context.navigate("board", { replace: true });
    await context.board.refresh(productID);
    context.toast("已删除登记：" + name);
  }

  async function start() {
    if (await read()) view();
  }
  start();
}
