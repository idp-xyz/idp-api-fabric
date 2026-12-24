// What can be done from the board, by drag, keyboard, menu, button or
// palette: every way ends in the same few panels. It also says, by toast,
// what became of a publication whose panel is closed.
import { permittedOn, retired } from "./asset-model.js";
import {
  behind, blockedBy, blockWords, canTake, canTakeDown, itemDestinations, destinationName, draftOf, isGateway, isIngress, placementOf, publishable,
  releaseName, sandboxRelease, servedRelease, slotState, servesAsset, versionOf,
} from "./board-model.js";
import { detailPanels } from "./board-panels.js";
import { importer } from "./import-drop.js";
import { planPanels } from "./plan-panel.js";
import { node } from "./workbench.js";

export function boardActions(context) {
  const changed = new Set();
  const onChange = () => changed.forEach(listener => listener());

  function find(productID, assetID) {
    const ps = context.board.product(productID);
    const item = context.board.asset(productID, assetID);
    if (!item) return null;
    return { ps, item, destinations: ps.destinations, permissions: permittedOn(context.roles(productID, item.asset.workspace_id), item.asset) };
  }

  const plans = planPanels(context, find);
  const importing = importer(context, find, { onChange });
  const panels = detailPanels(context, find, { plans, importing });
  // What opens about one API also turns the board to its row.
  const revealing = open => (productID, assetID, ...rest) => {
    context.reveal?.(productID, assetID);
    return open(productID, assetID, ...rest);
  };
  const openDraft = revealing(panels.openDraft);
  const openSlot = revealing(panels.openSlot);
  const openPlan = revealing(plans.openPlan);
  context.openDraft = openDraft;

  const running = (assetID, dest) => Boolean(context.runs.at(assetID, dest.target_id)?.busy());

  // The destinations something held can go to now.
  const targets = (row, held) => itemDestinations(row.destinations, row.item).filter(publishable)
    .map(dest => ({ dest, answer: canTake(row.item, held, dest, row.permissions, row.destinations, running(row.item.asset.api_asset_id, dest)) }));

  const newestDraft = row => {
    const draft = draftOf(row.item);
    return draft && row.permissions.author ? draft : null;
  };

  // publishFrom publishes what there is to publish of an API: its draft,
  // else what the sandbox has that production has not, else its newest version.
  function publishFrom(productID, assetID) {
    context.reveal?.(productID, assetID);
    const row = find(productID, assetID);
    if (!row) return;
    if (!row.permissions.publisher) return context.toast("发布需要发布人角色");
    const draft = newestDraft(row);
    const sandbox = sandboxRelease(row.item, row.destinations);
    const held = draft ? { assetID, draft: draft.revisionID } : {
      assetID, releaseID: behind(row.item, row.destinations) ? sandbox.active_release_id : row.item.releases?.[0]?.release_id,
    };
    if (!held.draft && !held.releaseID) return context.toast(row.item.asset.display_name + " 还没有可以发布的内容，先导入契约");
    const open = targets(row, held).filter(entry => entry.answer.ok);
    const best = !held.draft && behind(row.item, row.destinations) && open.find(entry => entry.dest.environment === "production") || open[0];
    if (!best) {
      const why = targets(row, held).find(entry => !entry.answer.ok)?.answer.text;
      return context.toast(row.item.asset.display_name + " 现在没有可以发布到的地方" + (why ? "：" + why : ""));
    }
    plans.openPlan(productID, assetID, held, best.dest);
  }

  const contractItem = (productID, assetID) => ({
    label: "看契约和改动", icon: "contract", run: () => context.navigate("contract/" + productID + "/" + assetID),
  });

  // versionMenu is the click equivalent of dragging a version.
  function versionMenu(productID, assetID, releaseID, anchor, releases) {
    const row = find(productID, assetID);
    if (!row) return;
    const item = releases ? { ...row.item, releases } : row.item;
    const answers = targets({ ...row, item }, { assetID, releaseID });
    // A destination a block keeps the version from stays in the menu with the
    // words of the block; one that only has nothing to do is left out.
    const barred = entry => !entry.answer.ok && [blockWords(entry.dest.kind).refusal, blockWords(entry.dest.kind).releaseRefusal].includes(entry.answer.text);
    const items = answers.filter(entry => entry.answer.ok || row.permissions.publisher && barred(entry)).map(entry => ({
      label: entry.answer.ok ? entry.answer.text : destinationName(entry.dest, row.destinations) + "：" + entry.answer.text,
      icon: entry.answer.ok ? entry.answer.back ? "history" : "publish" : "stop", disabled: !entry.answer.ok,
      run: () => plans.openPlan(productID, assetID, { assetID, releaseID }, entry.dest),
    }));
    if (!items.length && row.permissions.publisher) {
      // With nowhere to go the menu says why, a place that serves it already last.
      const why = (answers.find(entry => entry.answer.text && entry.answer.text !== "已经是这个版本") || answers[0])?.answer.text;
      items.push({ label: "现在没有可以发的地方" + (why ? "：" + why : ""), icon: "stop", disabled: true, run() {} });
    }
    items.push(contractItem(productID, assetID));
    context.menu(items, { anchor, title: releaseName(item, releaseID) });
  }

  function slotMenu(productID, assetID, dest, at) {
    const row = find(productID, assetID);
    if (!row) return;
    const placement = placementOf(row.item, dest);
    const items = [];
    const releaseID = placement?.active_release_id;
    if (releaseID && row.permissions.publisher) {
      for (const entry of targets(row, { assetID, releaseID })) {
        if (!entry.answer.ok || entry.dest === dest) continue;
        items.push({ label: "把 " + versionOf(row.item, releaseID, placement) + " 发到" + destinationName(entry.dest, row.destinations),
          icon: "publish", run: () => plans.openPlan(productID, assetID, { assetID, releaseID }, entry.dest) });
      }
      // The panel of an ingress offers it only where the set in place took.
      if (isGateway(dest) && servedRelease(placement) && !blockedBy(row.item, dest, releaseID) &&
        (!isIngress(dest) || slotState(placement).state === "live")) {
        items.push({ label: "重新下发", icon: "refresh", run: () => panels.openSlot(productID, assetID, dest, { redeliver: true }) });
      }
      if ((dest.kind === "PORTAL" || isIngress(dest) && canTakeDown(placement)) && placement.visibility === "ACTIVE") {
        items.push({ label: "撤下", icon: "stop", run: () => panels.openSlot(productID, assetID, dest, { mode: "撤下" }) });
      }
    }
    if ((dest.kind === "PORTAL" || isIngress(dest)) && placement?.visibility === "WITHDRAWN" && !placement.blocked && !dest.disabled &&
      row.permissions.publisher) {
      items.push({ label: "恢复", icon: "history", run: () => panels.openSlot(productID, assetID, dest, { mode: "恢复" }) });
    }
    items.push({ label: "查看这里", icon: "open", run: () => panels.openSlot(productID, assetID, dest) }, contractItem(productID, assetID));
    context.menu(items, { ...at, title: destinationName(dest, row.destinations) });
  }

  function rowMenu(productID, assetID, at) {
    const row = find(productID, assetID);
    if (!row) return;
    const { item, permissions, destinations } = row;
    const items = [];
    const draft = draftOf(item);
    if (draft) items.push({ label: "看草稿 " + draft.sequence, icon: "file", run: () => panels.openDraft(productID, assetID) });
    if (permissions.publisher) {
      items.push({ label: draft && permissions.author ? "发布草稿 " + draft.sequence : "发布", icon: "publish",
        run: () => publishFrom(productID, assetID) });
      const sandbox = sandboxRelease(item, destinations);
      if (sandbox && behind(item, destinations)) {
        const releaseID = sandbox.active_release_id;
        const production = targets(row, { assetID, releaseID }).find(entry => entry.answer.ok && entry.dest.environment === "production");
        if (production) {
          items.push({ label: "把沙箱的 " + versionOf(item, releaseID, sandbox) + " 升到生产", icon: "right",
            run: () => plans.openPlan(productID, assetID, { assetID, releaseID }, production.dest) });
        }
      }
    }
    if (permissions.author) items.push({ label: "导入契约", icon: "import", run: () => importing.importTo(productID, assetID) });
    items.push(contractItem(productID, assetID),
      { label: retired(item.asset) ? "API 信息和恢复" : "API 信息", icon: "asset", run: () => context.assetInfo(productID, assetID) },
      { label: "看它的动态", icon: "activity", run: () => context.navigate("activity/" + productID + "/" + assetID) });
    context.menu(items, { ...at, title: item.asset.display_name });
  }

  const rowsNow = () => context.board.state().flatMap(ps => ps.items.map(item => find(ps.product.product_id, item.asset.api_asset_id)));

  // Files picked with the button go where the caller says.
  const picker = node("input");
  picker.type = "file";
  picker.multiple = true;
  picker.accept = ".yaml,.yml,.json";
  picker.hidden = true;
  picker.id = "board-files";
  picker.onchange = () => {
    const files = [...picker.files].map(file => ({ path: file.name, file }));
    picker.value = "";
    if (files.length) importing.chooseImport({ files, name: files[0].path }, rowsNow());
  };
  document.body.append(picker);

  const destOf = (row, element) => row.destinations.find(dest => dest.kind === element.dataset.kind &&
    dest.target_id === element.dataset.target && (dest.kind === "PORTAL" || servesAsset(dest, element.dataset.asset)));

  const dragKind = {
    source(element) {
      const { asset, product, release, draft } = element.dataset;
      return asset && (release || draft) ? { productID: product, assetID: asset, releaseID: release, draft } : null;
    },
    check(held, target) {
      if (!target.dataset.kind) return null;
      if (target.dataset.asset !== held.assetID) return { ok: false, text: "" };
      const row = find(held.productID, held.assetID);
      const dest = row && destOf(row, target);
      return dest ? canTake(row.item, held, dest, row.permissions, row.destinations, running(held.assetID, dest)) : null;
    },
    drop(held, target) {
      const row = find(held.productID, held.assetID);
      const dest = row && destOf(row, target);
      if (dest) plans.openPlan(held.productID, held.assetID, held, dest);
    },
  };

  // What became of a run is said once per state, unless its panel is open.
  const told = new WeakMap();
  context.runs.subscribe(run => {
    if (run.busy() || run.ended || told.get(run) === run.state) return;
    told.set(run, run.state);
    const watching = context.panel.key === plans.runKey(run) || Boolean(run.shown?.());
    const see = () => plans.openRun(run);
    context.announce(run.name + "：" + run.title);
    if (run.batch) return;
    if (run.state === "done") {
      context.board.refresh(run.productID).then(() => run.stop());
      const words = run.label ? run.name + " " + run.label + "已完成" : run.name + " " + run.version + " 已在" + run.where + "生效";
      const undo = run.undo;
      context.toast(words, undo ? "退回 " + undo.version : "",
        () => plans.openPlan(run.productID, run.assetID, { assetID: run.assetID, releaseID: undo.releaseID }, undo.dest));
      return;
    }
    if (["failed", "stale", "replaced", "undecided"].includes(run.state)) context.board.refresh(run.productID);
    if (!watching) context.toast(run.name + "：" + run.title, run.state === "unknown" ? "查看结果" : "查看", see);
  });

  // publishEntry offers the destinations of any version or draft, also one
  // the board does not show. releases are all of the asset's.
  function publishEntry(productID, assetID, held, releases, anchor) {
    const row = find(productID, assetID);
    if (!row) return context.toast("这个 API 不在发布板上，不能从这里发布");
    const item = { ...row.item, releases };
    const items = targets({ ...row, item }, { assetID, ...held }).map(({ dest, answer }) => ({
      label: answer.ok ? answer.text : destinationName(dest, row.destinations) + "：" + (answer.text || "现在不能发"),
      icon: answer.ok ? answer.back ? "history" : "publish" : "stop", disabled: !answer.ok,
      run: () => plans.openPlan(productID, assetID, held, dest),
    }));
    if (!items.length) return context.toast(item.asset.display_name + " 还没有可以发布到的地方");
    context.menu(items, { anchor, title: "发布到" });
  }

  // The contract view publishes, imports and registers without leaving.
  Object.assign(context, {
    publishEntry, publishHere: publishFrom, importContract: importing.importTo, registerNew: () => importing.registerNew(),
  });

  return {
    ...panels, ...plans, openDraft, openSlot, openPlan, publishFrom, versionMenu, slotMenu, rowMenu, dragKind,
    openVersions: (productID, assetID) => panels.openVersions(productID, assetID,
      (releaseID, anchor, releases) => versionMenu(productID, assetID, releaseID, anchor, releases)),
    importTo: importing.importTo,
    registerNew: importing.registerNew,
    chooseImport: dropped => importing.chooseImport(dropped, rowsNow()),
    pickFiles: () => picker.click(),
    checking: importing.checking,
    onChange(listener) {
      changed.add(listener);
      return () => changed.delete(listener);
    },
  };
}
