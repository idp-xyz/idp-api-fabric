// Importing a contract from the board: files picked or dropped on a row go to
// that API, files dropped on the blank zone register a new one. The files are
// read and checked as on the asset page (imports.js), and a draft that was
// imported is checked at once by an author.
import { baselineRevision, draftCheckWords, draftOf } from "./board-model.js";
import { assetForm, entryOf, importForm, pickedFiles, readSources, sendSources, sourceFaults } from "./imports.js";
import { api, assetPath, button, field, fill, list, loading, node, productPath, revisionPath, segment } from "./workbench.js";

export const hasFiles = event => [...event.dataTransfer?.types || []].includes("Files");

const fileOf = entry => new Promise((resolve, reject) => entry.file(resolve, reject));
const readEntries = reader => new Promise((resolve, reject) => reader.readEntries(resolve, reject));

async function walk(entry, path, found) {
  // Far more than an import takes is not read through.
  if (found.length > 200 || entry.name.startsWith(".")) return;
  if (entry.isFile) {
    found.push({ path, file: await fileOf(entry) });
    return;
  }
  const reader = entry.createReader();
  for (;;) {
    const children = await readEntries(reader);
    if (!children.length) return;
    for (const child of children) await walk(child, path ? path + "/" + child.name : child.name, found);
  }
}

// droppedFiles reads what was dropped: files, or folders whose files keep
// their paths. A single folder is taken as the root of the import. name is
// what the whole was called.
export async function droppedFiles(transfer) {
  // The entries have to be taken before anything is awaited.
  const entries = [...transfer.items || []].map(item => item.webkitGetAsEntry?.()).filter(Boolean);
  if (!entries.length) {
    const files = pickedFiles(transfer.files, false);
    return { files, name: files[0]?.path || "" };
  }
  const files = [];
  const alone = entries.length === 1 && entries[0].isDirectory;
  for (const entry of entries) await walk(entry, alone ? "" : entry.name, files);
  return { files, name: entries[0].name };
}

export function importer(context, find, { onChange }) {
  const checking = new Set();

  async function check(productID, assetID, revisionID) {
    const row = find(productID, assetID);
    if (!row) return "";
    checking.add(assetID);
    onChange();
    try {
      const baseline = baselineRevision(row.item, row.destinations, revisionID);
      const answer = await api(revisionPath(productID, assetID, revisionID) + "/check-runs" +
        (baseline ? "?baseline_revision_id=" + segment(baseline) : ""), { post: true });
      await context.board.refresh(productID);
      return draftCheckWords(answer.check_run);
    } finally {
      checking.delete(assetID);
      onChange();
    }
  }

  // imported says what became of an import, and checks it where the caller is
  // an author.
  async function imported(productID, assetID, revision, created) {
    await context.board.refresh(productID);
    const row = find(productID, assetID);
    const name = row?.item.asset.display_name || "";
    const words = name + " 的草稿 " + revision.revision_sequence + (created ? " 已导入" : " 早就导入过了");
    context.toast(words);
    if (!row?.permissions.author) return;
    let result;
    try {
      result = await check(productID, assetID, revision.revision_id);
    } catch (error) {
      context.toast(words + "，检查没有跑成：" + error.message);
      return;
    }
    const draft = row && draftOf(find(productID, assetID)?.item || row.item);
    context.toast(words + "，" + result, draft ? "看草稿" : "", () => context.openDraft(productID, assetID));
  }

  // importInPanel shows the import form, for files that need a choice or have
  // something wrong with them.
  function importInPanel(row, files, refusal) {
    const productID = row.ps.product.product_id;
    const assetID = row.item.asset.api_asset_id;
    const handle = context.openPanel({ title: "导入契约", subtitle: row.item.asset.display_name, key: "import:" + assetID });
    const form = importForm({
      path: assetPath(productID, assetID) + "/revisions", kind: row.item.asset.api_kind, signal: handle.signal,
      onImported: (revision, created) => {
        handle.close();
        imported(productID, assetID, revision, created);
      },
    });
    handle.body.append(form);
    if (files?.length) form.preload(files, refusal);
  }

  async function importTo(productID, assetID, dropped) {
    const row = find(productID, assetID);
    if (!row) return;
    if (!row.permissions.author) return context.toast("导入 " + row.item.asset.display_name + " 的契约需要作者角色");
    if (!dropped) return importInPanel(row);
    let read;
    try {
      read = await readSources(dropped.files);
    } catch (error) {
      return context.toast("读取文件失败：" + error.message);
    }
    const entry = entryOf(read.files, row.item.asset.api_kind);
    if (!read.files.length || sourceFaults(read.files).length || !entry.sure) return importInPanel(row, dropped.files);
    context.announce("正在导入");
    try {
      const { revision, created } = await sendSources(assetPath(productID, assetID) + "/revisions", read.files, entry.path);
      await imported(productID, assetID, revision, created);
    } catch (error) {
      // The form keeps the files, to try again, and says why.
      importInPanel(row, dropped.files, error.message);
      context.toast("没有导入，原因见右侧面板。");
    }
  }

  const maintained = () => context.products().flatMap(product => (context.caller(product.product_id)?.workspaces || [])
    .filter(workspace => workspace.roles.includes("workspace_maintainer"))
    .map(workspace => ({ product, workspaceID: workspace.workspace_id })));

  async function registerNew(dropped) {
    const places = maintained();
    if (!places.length) return context.toast("登记新的 API 需要工作区维护人角色");
    const handle = context.openPanel({ title: "登记新的 API", subtitle: dropped ? "登记后导入「" + dropped.name + "」" : "", key: "register" });
    const wait = loading("正在读取工作区…");
    wait.setAttribute("role", "status");
    handle.body.append(wait);
    let workspaces;
    try {
      const lists = await Promise.all([...new Set(places.map(place => place.product.product_id))]
        .map(id => list(productPath(id) + "/workspaces", handle.signal)));
      workspaces = lists.flat();
    } catch (error) {
      if (!handle.signal.aborted) wait.replaceWith(node("p", error.message, "notice error"));
      return;
    }
    if (handle.signal.aborted) return;
    const options = places.map((place, index) => ({
      ...place, id: String(index),
      label: place.product.display_name + " / " + (workspaces.find(item => item.workspace_id === place.workspaceID)?.display_name || "工作区"),
    }));
    const select = node("select");
    fill(select, options, "id", item => item.label);
    const holder = node("div");
    const stem = (dropped?.name || "").replace(/\.(ya?ml|json)$/i, "").replace(/\.openapi|\.asyncapi/i, "");
    const suggested = /^(openapi|asyncapi)?$/i.test(stem) ? {} : {
      name: stem, key: stem.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^[^a-z]+|-+$/g, "").slice(0, 63),
    };
    function form() {
      const place = options[Number(select.value)];
      holder.replaceChildren(assetForm({
        product: place.product.product_id, workspace: place.workspaceID, signal: handle.signal, suggested,
        self: context.identity.principal, owner: context.roles(place.product.product_id, place.workspaceID).owner,
        onRegistered: async asset => {
          const productID = place.product.product_id;
          await context.board.refresh(productID);
          handle.close({ focus: false });
          context.toast("已登记 " + asset.display_name);
          if (dropped) importTo(productID, asset.api_asset_id, dropped);
        },
      }));
    }
    select.onchange = form;
    wait.replaceWith(field("登记到", select, "register-workspace"), holder);
    form();
  }

  // chooseImport asks which API files dropped beside the rows are for.
  function chooseImport(dropped, rows) {
    const own = rows.filter(row => row.permissions.author);
    const publishing = Boolean(dropped) && context.canPublishApp();
    if (!own.length && !maintained().length && !publishing) return context.toast("导入契约需要作者角色");
    const handle = context.openPanel({ title: "这是哪个 API 的契约？", subtitle: dropped ? "「" + dropped.name + "」" : "", key: "choose" });
    const listing = node("ul", "", "choose");
    for (const row of own) {
      const control = button(row.item.asset.display_name, "wide", "contract");
      control.onclick = () => {
        handle.close({ focus: false });
        importTo(row.ps.product.product_id, row.item.asset.api_asset_id, dropped);
      };
      const item = node("li");
      item.append(control);
      listing.append(item);
    }
    if (publishing) {
      const publish = button("发布成应用", "go wide", "publish");
      publish.onclick = () => {
        handle.close({ focus: false });
        context.publishApp(dropped);
      };
      handle.body.append(publish, node("p", "或者只导入到已经登记的 API：", "mut"));
    }
    handle.body.append(listing);
    if (maintained().length) {
      const fresh = button("登记成新的 API", publishing ? "wide" : "go wide", "plus");
      fresh.onclick = () => registerNew(dropped);
      handle.foot.append(fresh);
    }
  }

  return { importTo, registerNew, chooseImport, check, checking: id => checking.has(id) };
}
