// Publishing an application in two steps (ADR-0015): choose the application
// and give its contract, then read what changes and publish. The second step
// is the plan and the run of the board (plan-panel.js), shown in this view.
// What the page decides is in publish-app-model.js.
import { readsProduct } from "./access.js";
import { baselineRevision, isIngress, placementOf, versionOf } from "./board-model.js";
import { pagedList } from "./board-panels.js";
import { consoleLinks } from "./console-link.js";
import { replaceRoute } from "./filters.js";
import { droppedFiles, hasFiles } from "./import-drop.js";
import { entryOf, pickedFiles, readSources, sourceFaults } from "./imports.js";
import { ingressName } from "./ingress-model.js";
import { registerPanel } from "./ingress-setup.js";
import {
  applicationsOf, choose, countWords, guess, mismatch, nameFrom, operationKey, readingWords, rightsFor, runSteps,
  stateWords, stepsOf, stepsWords, whyWords,
} from "./publish-app-model.js";
import { readReleases } from "./reads.js";
import { roleHint } from "./role-hint.js";
import { pathCode } from "./ui.js";
import { api, button, copyButton, facts, icon, list, loading, methodTag, node, switcher } from "./workbench.js";

const searched = 6; // applications that need no search box
const maxDocument = 1536 << 10; // what the portal's server takes
const chosenBefore = "fabric-publish-app:"; // what was taken out or put back last time, by application

function styles() {
  if (document.querySelector("link[href=\"/publish-app.css\"]")) return;
  const link = node("link");
  link.rel = "stylesheet";
  link.href = "/publish-app.css";
  document.head.append(link);
}

// The choices of the last import of an application are taken up again, so that
// an interface left closed on purpose is not opened by the next file. of is
// the application they are for.
const nothingChosen = { of: "", leave_out: [], keep: [] };
function recall(of) {
  try {
    const { leave_out, keep } = JSON.parse(localStorage.getItem(chosenBefore + of));
    if (Array.isArray(leave_out) && Array.isArray(keep)) return { of, leave_out, keep, recalled: true };
  } catch {
    // Nothing kept, or nothing that can be read.
  }
  return { ...nothingChosen, of };
}
function keepChoices({ of, leave_out, keep }) {
  try {
    localStorage.setItem(chosenBefore + of, JSON.stringify({ leave_out, keep }));
  } catch {
    // The choices are then made again.
  }
}

const base64 = text => {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (let start = 0; start < bytes.length; start += 0x8000) binary += String.fromCharCode(...bytes.subarray(start, start + 0x8000));
  return btoa(binary);
};

// prepareContract asks the portal what of a document would be published. The
// reason a file is refused with is said as it is.
async function prepareContract(body, signal) {
  const response = await fetch("/portal/prepare-contract", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal,
  });
  const answer = await response.json().catch(() => null);
  if (response.ok && answer) return answer;
  throw new Error(answer?.detail || (answer?.error_code === "PREPARE_BUSY" ? "正在整理的文件太多，过一会儿再放一次。"
    : response.status === 413 ? "文件太大，超过 1.5 MB。" : "这份文件没有整理成（" + response.status + "），请刷新页面再试。"));
}

export function publishApp(context, element) {
  styles();
  element.classList.add("publish-app");
  // Kept while other views are on show.
  const state = {
    targets: [], failed: [], entries: [], loaded: false,
    entryID: "", assetID: "", picked: false, guessed: "",
    file: null, choices: nothingChosen, prepared: null, fault: "", preparing: false, show: "all",
    name: "", named: false,
    step: 1, running: false, progress: [], made: null, run: null,
  };
  let visible = false;
  let loader;
  let preparer;
  let sequence = 0;
  let host; // what the second step is shown in

  // --- what is read ------------------------------------------------------------

  const products = () => context.products().filter(item => readsProduct(context.caller(item.product_id)) ||
    context.roles(item.product_id).owner);
  const productName = id => context.products().find(item => item.product_id === id)?.display_name || "";

  async function load() {
    loader?.abort();
    loader = new AbortController();
    const signal = AbortSignal.any([loader.signal, context.signal]);
    const targets = [];
    const failed = [];
    await Promise.all(products().map(async product => {
      const id = product.product_id;
      try {
        const found = await list("/v1/products/" + encodeURIComponent(id) + "/ingress-targets", signal);
        if (!found.length) return;
        targets.push(...found);
        await context.board.refresh(id);
      } catch (error) {
        if (error.status !== 403 && error.status !== 404) failed.push(product.display_name + "：" + error.message);
      }
    }));
    if (signal.aborted) return;
    targets.sort((a, b) => productName(a.product_id).localeCompare(productName(b.product_id), "zh-CN") ||
      a.environment.localeCompare(b.environment));
    Object.assign(state, { targets, failed, loaded: true });
    describe();
  }

  const itemOf = entry => entry.assetID ? context.board.asset(entry.productID, entry.assetID) : undefined;
  const destOf = entry => context.board.product(entry.productID)?.destinations
    .find(dest => isIngress(dest) && dest.target_id === entry.target.ingress_target_id);

  function servedWords(entry) {
    const item = itemOf(entry);
    const dest = destOf(entry);
    const placement = item && dest && placementOf(item, dest);
    const taken = placement?.ingress?.in_effect_release_id;
    if (!taken) return item ? "还没有发布过" : "";
    const count = placement.ingress.in_effect_operation_count;
    return "版本 " + versionOf(item, taken, placement) + (count === undefined ? "" : "，" + count + " 个接口");
  }

  // describe adds to the applications what the board and the roles say of them.
  function describe() {
    state.entries = applicationsOf(state.targets).map(entry => {
      const item = itemOf(entry);
      const owner = context.roles(entry.productID).owner;
      const held = item ? context.roles(entry.productID, item.asset.workspace_id) : {};
      return { ...entry, owner, name: item?.asset.display_name || "", barred: rightsFor(entry, { owner, author: held.author }),
        hasRoles: Boolean(held.maintainer && held.author && held.publisher) };
    });
    const open = state.entries.filter(entry => !entry.barred);
    if (!state.entries.some(entry => entry.id === state.entryID)) {
      state.entryID = "";
      state.assetID = "";
    }
    if (!state.entryID && open.length === 1) state.entryID = open[0].id;
    drawApps();
    prepare();
  }

  // The application chosen, with the API of the cell it was reached from.
  function chosen() {
    const entry = state.entries.find(item => item.id === state.entryID);
    return entry && entry.state === "unbound" && state.assetID ? { ...entry, assetID: state.assetID } : entry;
  }

  // Only an owner can change the registration, so anybody else goes by it.
  const scopeOf = entry => entry.owner ? entry.scope
    : entry.target.backends.find(backend => backend.backend_key === entry.key) || entry.scope;

  // --- the page ----------------------------------------------------------------

  const top = node("div", "", "top");
  const title = node("h1", "发布应用");
  title.tabIndex = -1;
  const trail = node("ol", "", "pa-trail");
  trail.setAttribute("aria-label", "步骤");
  const crumbs = ["选应用和契约", "看变化，发布"].map((words, index) => {
    const item = node("li");
    item.append(node("b", String(index + 1)), node("span", words));
    trail.append(item);
    return item;
  });
  top.append(title, trail);

  const first = node("div", "", "pa-first");
  const second = node("div", "", "pa-second");

  // Applications.
  const appsBox = node("section", "", "pa-box pa-apps");
  const appsHead = node("h2", "应用");
  appsHead.id = "pa-apps-title";
  appsBox.setAttribute("aria-labelledby", appsHead.id);
  const appsSearch = node("input");
  appsSearch.type = "search";
  appsSearch.placeholder = "查找应用";
  appsSearch.setAttribute("aria-label", "查找应用");
  appsSearch.dataset.f = "pa-search";
  const appsList = node("div", "", "pa-choices");
  appsList.setAttribute("role", "radiogroup");
  appsList.setAttribute("aria-labelledby", appsHead.id);
  const appsNotes = node("div", "", "pa-notes");
  appsBox.append(appsHead, appsSearch, appsList, appsNotes);
  appsSearch.oninput = () => drawApps();

  // The contract.
  const fileBox = node("section", "", "pa-box pa-contract");
  const fileHead = node("h2", "契约");
  fileHead.id = "pa-contract-title";
  fileBox.setAttribute("aria-labelledby", fileHead.id);
  const picker = node("input");
  picker.type = "file";
  picker.multiple = true;
  picker.accept = ".yaml,.yml,.json";
  picker.hidden = true;
  picker.id = "pa-file";
  const zone = node("div", "", "pa-zone");
  const zoneWords = node("p");
  const pick = button("选择文件", "", "file");
  pick.dataset.f = "pa-pick";
  pick.onclick = () => picker.click();
  zone.append(zoneWords, pick, picker);
  const fileSaid = node("div", "", "pa-said");
  const count = node("p", "", "pa-count");
  count.setAttribute("role", "status");
  const shows = [["all", "全部"], ["yes", "会发布"], ["no", "不发布"]].map(([value, label]) => ({ value, label }));
  const filters = switcher("筛选接口", shows, option => {
    state.show = option.value;
    drawOperations();
  }, "seg");
  const operations = pagedList({
    label: "接口", placeholder: "按路径、方法或名称找", size: matchMedia("(max-width: 62rem)").matches ? 8 : 20,
    words: item => item.method + " " + item.path + " " + item.summary, render: operationRow,
  });
  operations.element.classList.add("interfaces", "pa-operations");
  fileBox.append(fileHead, zone, fileSaid, count, filters.group, operations.element);
  filters.select(shows[0]);
  picker.onchange = () => {
    const files = pickedFiles(picker.files, false);
    picker.value = "";
    take({ files, name: files[0]?.path || "" });
  };

  // What is done about it.
  const goBox = node("section", "", "pa-box pa-go");
  const goHead = node("h2", "下一步");
  goHead.id = "pa-go-title";
  goBox.setAttribute("aria-labelledby", goHead.id);
  const nameInput = node("input");
  nameInput.id = "pa-name";
  nameInput.maxLength = 120;
  nameInput.autocomplete = "off";
  nameInput.dataset.f = "pa-name";
  const nameBox = node("div", "", "field");
  const nameLabel = node("label", "名称");
  nameLabel.htmlFor = nameInput.id;
  const nameNote = node("small", "给人看的名字，按契约标题填好了，可以改。", "field-note");
  nameNote.id = "pa-name-note";
  nameInput.setAttribute("aria-describedby", nameNote.id);
  nameBox.append(nameLabel, nameInput, nameNote);
  nameInput.oninput = () => {
    state.name = nameInput.value;
    state.named = true;
    drawGo();
  };
  const plan = node("p", "", "pa-plan");
  const submit = node("button", "", "go wide");
  submit.type = "button";
  submit.dataset.f = "pa-submit";
  const why = node("p", "", "pa-why");
  why.id = "pa-why";
  why.setAttribute("role", "status");
  submit.setAttribute("aria-describedby", why.id);
  const progress = node("ol", "", "steps");
  progress.setAttribute("aria-label", "进度");
  const said = node("p", "", "visually-hidden");
  said.setAttribute("role", "status");
  goBox.append(goHead, nameBox, plan, submit, why, progress, said);
  submit.onclick = () => go();

  first.append(appsBox, fileBox, goBox);

  // The second step.
  const planArea = node("section", "", "pa-box pa-planbox");
  const result = node("div", "", "pa-result");
  const stage = node("div", "", "pa-stage");
  planArea.append(result, stage);
  const aside = node("aside", "", "pa-box pa-summary");
  aside.setAttribute("aria-label", "这次发布的是");
  second.append(planArea, aside);

  const none = node("div", "", "pa-empty");
  element.replaceChildren(top, none, first, second);

  function drawStep() {
    crumbs.forEach((item, index) => {
      if (index + 1 === state.step) item.setAttribute("aria-current", "step");
      else item.removeAttribute("aria-current");
    });
    const empty = state.loaded && !state.entries.length;
    none.hidden = state.loaded && !empty;
    first.hidden = state.step !== 1 || !state.loaded || empty;
    second.hidden = state.step !== 2;
    if (!state.loaded) {
      const wait = loading("正在读取应用…");
      wait.setAttribute("role", "status");
      none.replaceChildren(wait);
    } else if (empty) drawEmpty();
  }

  function excerptLink(productID, words) {
    const link = node("a", words);
    link.href = "#settings/ingress/" + encodeURIComponent(productID);
    return link;
  }

  function failedNotes() {
    return state.failed.map(words => {
      const line = node("p", "没有读到网关入口。" + words, "notice error");
      const again = button("再读一次", "small", "refresh");
      again.onclick = load;
      line.append(" ", again);
      return line;
    });
  }

  function drawEmpty() {
    const owned = products().filter(item => context.roles(item.product_id).owner);
    const parts = failedNotes();
    if (!parts.length) {
      parts.push(node("p", owned.length ? "还没有登记网关入口。向网关负责人要这个入口的摘录，登记以后应用会列在这里。"
        : "还没有可以发布的应用。请产品负责人先在「设置」的「网关入口」里登记网关入口。", "empty"));
      for (const product of owned) {
        const register = button("给「" + product.display_name + "」登记网关入口", "go", "plus");
        register.dataset.f = "pa-register-" + product.product_id;
        register.onclick = () => registerPanel(context, { productID: product.product_id, done: () => load() });
        parts.push(register);
      }
    }
    none.replaceChildren(...parts);
  }

  // --- step 1 ------------------------------------------------------------------

  function drawApps() {
    drawStep();
    const focused = appsList.contains(document.activeElement) ? document.activeElement.dataset.f : "";
    const several = new Set(state.targets.map(target => target.environment)).size > 1;
    const manyProducts = new Set(state.targets.map(target => target.product_id)).size > 1;
    appsSearch.hidden = state.entries.length <= searched;
    const wanted = appsSearch.hidden ? "" : appsSearch.value.trim().toLowerCase();
    const found = state.entries.filter(entry => [entry.key, entry.name, entry.address].join(" ").toLowerCase().includes(wanted));
    const groups = ["new", "unbound", "bound"].map(kind => {
      const among = found.filter(entry => entry.state === kind);
      if (!among.length) return null;
      const group = node("div", "", "pa-group");
      group.append(node("h3", stateWords[kind]));
      group.append(...among.map(entry => choice(entry, { several, manyProducts })));
      return group;
    }).filter(Boolean);
    appsList.replaceChildren(...groups.length ? groups : [node("p", "没有符合的应用。", "mut")]);
    if (focused) appsList.querySelector("[data-f=\"" + CSS.escape(focused) + "\"]")?.focus({ preventScroll: true });

    const notes = failedNotes();
    for (const target of state.targets) {
      const words = readingWords(target);
      if (words) notes.push(node("p", words, "notice"));
    }
    for (const productID of new Set(state.targets.map(target => target.product_id))) {
      if (!context.roles(productID).owner) continue;
      const line = node("p", "", "mut");
      line.append(excerptLink(productID, "应用不在列表里？贴网关给的摘录"));
      if (manyProducts) line.append("（" + productName(productID) + "）");
      notes.push(line);
    }
    appsNotes.replaceChildren(...notes);
  }

  function choice(entry, { several, manyProducts }) {
    const radio = node("input");
    radio.type = "radio";
    radio.name = "pa-app";
    radio.checked = entry.id === state.entryID;
    radio.disabled = Boolean(entry.barred) || state.running;
    radio.dataset.f = "pa-app-" + entry.id;
    radio.onchange = () => {
      Object.assign(state, { entryID: entry.id, assetID: "", picked: true, guessed: "", progress: [] });
      remember();
      drawApps();
      prepare();
    };
    const text = node("span");
    const head = node("strong", entry.name || entry.key);
    if (entry.name) head.append(" ", node("span", entry.key, "mono mut"));
    text.append(head, node("span", entry.address || entry.scope.public_hostname, "pa-address"));
    const where = [manyProducts && productName(entry.productID), several && ingressName(entry.target),
      entry.state === "bound" && servedWords(entry), entry.closed && "网关现在没有开放它"].filter(Boolean).join(" · ");
    if (where) text.append(node("span", where, "mut"));
    if (entry.barred) text.append(node("span", entry.barred, "pa-barred"));
    const label = node("label", "", "choice");
    label.append(radio, text);
    return label;
  }

  // --- the file ----------------------------------------------------------------

  async function take({ files, name }) {
    if (!files.length || state.running) return;
    const contracts = files.filter(item => /\.(ya?ml|json)$/i.test(item.path));
    let file;
    let fault = "";
    try {
      if (!contracts.length) fault = "只能放 YAML 或 JSON 文件。";
      else if (contracts.length === 1) {
        const [only] = contracts;
        if (only.file.size > maxDocument) fault = "文件超过 1.5 MB。";
        else {
          const text = new TextDecoder("utf-8", { fatal: true }).decode(await only.file.arrayBuffer());
          file = { name: only.path, content: text };
        }
      } else {
        const read = await readSources(contracts);
        const faults = sourceFaults(read.files);
        if (faults.length) fault = faults.join(" ");
        else file = { name, parts: read.files, entry: entryOf(read.files, "HTTP").path };
      }
    } catch (error) {
      fault = error instanceof TypeError ? "文件不是 UTF-8 文本。" : "读取文件失败：" + error.message;
    }
    if (state.step === 2) back();
    Object.assign(state, { file: file || null, fault, prepared: null, progress: [], choices: nothingChosen });
    said.textContent = "";
    if (!state.named) state.name = "";
    await prepare();
  }

  // prepare asks what would be published of the file, to the application chosen
  // or, while none is, of all of it. A file is guessed by all of it.
  async function prepare() {
    const ticket = ++sequence;
    preparer?.abort();
    preparer = new AbortController();
    const file = state.file;
    if (!file || file.parts) {
      state.preparing = false;
      return drawFile();
    }
    state.preparing = true;
    drawFile();
    const ask = entry => prepareContract({
      path: /\.ya?ml$/i.test(file.name) ? "contract.yaml" : "contract.json", content: file.content,
      path_prefixes: entry ? scopeOf(entry).path_prefixes : ["/"], methods: entry ? scopeOf(entry).methods : [],
      leave_out: entry ? state.choices.leave_out : [], keep: entry ? state.choices.keep : [],
    }, preparer.signal);
    try {
      if (!state.picked && state.loaded && state.guessed !== file.name + file.content.length) {
        const all = await ask(null);
        const found = guess(state.entries.filter(entry => !entry.barred),
          { title: all.title, filename: file.name, paths: all.operations.map(item => item.path) });
        if (ticket !== sequence) return;
        state.guessed = file.name + file.content.length;
        file.why = found?.why || "";
        if (found) {
          state.entryID = found.entry.id;
          remember();
          drawApps();
        }
      }
      const entry = chosen();
      if (entry && state.choices.of !== entry.id) state.choices = recall(entry.id);
      const prepared = await ask(entry);
      if (ticket !== sequence) return;
      Object.assign(state, { prepared, fault: "" });
      if (!state.named) state.name = nameFrom(prepared.title, chosen()?.key || "");
    } catch (error) {
      if (ticket !== sequence || error.name === "AbortError") return;
      Object.assign(state, { prepared: null, fault: error.message });
    }
    state.preparing = false;
    drawFile();
  }

  function operationRow(item) {
    const line = node("li", "", item.published ? "" : "out");
    const box = node("input");
    box.type = "checkbox";
    box.checked = item.published;
    box.disabled = item.why === "OUTSIDE_PATHS" || item.why === "OUTSIDE_METHODS" || state.running || !chosen();
    box.dataset.f = "pa-op-" + operationKey(item);
    box.setAttribute("aria-label", "发布 " + operationKey(item));
    box.onchange = () => {
      state.choices = { of: state.choices.of, ...choose(state.choices, item, box.checked) };
      state.progress = [];
      prepare();
    };
    const label = node("label", "", "pa-operation");
    const text = node("span", "", "pa-what");
    text.append(pathCode(item.path));
    if (item.summary) text.append(node("span", item.summary, "mut"));
    label.append(box, methodTag(item.method), text);
    if (!item.published && chosen()) label.append(node("span", whyWords[item.why] || "不发布", "pa-reason"));
    line.append(label);
    return line;
  }

  function drawOperations() {
    const all = state.prepared?.operations || [];
    const focused = operations.element.contains(document.activeElement) ? document.activeElement.dataset.f : "";
    operations.draw(all.filter(item => state.show === "all" || item.published === (state.show === "yes")));
    if (focused) operations.element.querySelector("[data-f=\"" + CSS.escape(focused) + "\"]")?.focus({ preventScroll: true });
  }

  function drawFile() {
    const { file, prepared } = state;
    const entry = chosen();
    zoneWords.textContent = file ? "" : "把应用生成的 OpenAPI 文件拖进来（JSON 或 YAML）";
    zone.classList.toggle("has", Boolean(file));
    if (file) {
      zoneWords.append(node("strong", file.name, "mono"));
      if (prepared) zoneWords.append(node("span", [prepared.title, prepared.version].filter(Boolean).join(" · "), "mut"));
    }
    pick.querySelector("span").textContent = file ? "换文件" : "选择文件";
    const parts = [];
    if (state.fault) {
      const line = node("p", state.fault, "notice error");
      line.setAttribute("role", "alert");
      parts.push(line);
    }
    if (state.preparing && !prepared) parts.push(loading("正在读文件…"));
    if (file?.parts) parts.push(node("p", file.parts.length + " 个文件组成的契约不整理，原样导入。入口文件是 " + file.entry + "。", "notice"));
    if (file?.why && entry && !state.picked) parts.push(node("p", "按文件认出应用是 " + entry.key + "：" + file.why + "。不对就在左边改。", "notice ok"));
    if (file && !file.parts && !entry && prepared) parts.push(node("p", "选一个应用，就能看到哪些接口会发布。", "notice"));
    if (entry && prepared) {
      const before = state.choices.recalled ? prepared.operations.filter(item => item.why === "CHOSEN").length : 0;
      if (before) parts.push(node("p", "上次你选了不发布的 " + before + " 个接口，这次也没有选上。要发布就在下面勾上。", "notice"));
      const wrong = mismatch(entry, prepared.operations);
      if (wrong) parts.push(node("p", wrong, "warn"));
      if (prepared.warnings.length) {
        const detail = node("details", "", "warn");
        detail.append(node("summary", "有 " + prepared.warnings.length + " 处内网地址，发布时检查不会通过"),
          ...prepared.warnings.slice(0, 20).map(words => node("p", words, "mono")));
        parts.push(detail);
      }
    }
    fileSaid.replaceChildren(...parts);
    const listed = Boolean(prepared);
    count.hidden = filters.group.hidden = operations.element.hidden = !listed;
    const words = !listed ? "" : entry ? countWords(prepared.operations) : "读到 " + prepared.operations.length + " 个接口";
    if (count.textContent !== words) count.textContent = words;
    filters.group.hidden ||= !entry;
    drawOperations();
    drawGo();
  }

  // --- what is done about it ---------------------------------------------------

  function barred() {
    const entry = chosen();
    if (!entry) {
      return state.entries.every(item => item.barred) ? "没有你能发布的应用，看左边各应用下面的说明。" : "先选一个应用。";
    }
    if (entry.barred) return entry.barred;
    if (!state.file) return state.fault ? "换一个能读的文件。" : "再放入契约文件。";
    if (state.file.parts) return "";
    if (state.preparing) return "正在读文件…";
    if (!state.prepared) return "换一个能读的文件。";
    if (!state.prepared.content) return "这份文件里没有要发布的接口。";
    return needsName(entry) && !state.name.trim() ? "写一个名称。" : "";
  }

  const needsName = entry => entry.state !== "bound" && !entry.assetID;

  function drawGo() {
    const entry = chosen();
    nameBox.hidden = !entry || !needsName(entry) || !state.file;
    if (nameInput.value !== state.name) nameInput.value = state.name;
    nameInput.disabled = state.running;
    plan.textContent = entry && !entry.barred ? stepsWords(entry, { owner: entry.owner }) : "选好应用、放入契约以后，这里会说明要做什么。";
    if (entry?.needsUpdate && !entry.owner) plan.textContent += "网关那边的登记有变化，要产品负责人更新；这次按已登记的范围走。";
    const reason = barred();
    const failed = state.progress.some(step => step.state === "failed");
    submit.textContent = state.running ? "正在做…" : failed ? "接着做" : entry?.state === "bound" ? "导入并看变化" : "登记并看变化";
    submit.disabled = state.running || Boolean(reason);
    why.textContent = state.running ? "" : reason;
    progress.replaceChildren(...state.progress.map(stepItem));
  }

  function stepItem(step) {
    const item = node("li");
    item.dataset.state = step.state;
    const sign = node("span", "", "step-mark");
    sign.setAttribute("aria-hidden", "true");
    if (step.state !== "running") sign.append(icon({ done: "done", failed: "alert" }[step.state] || "pending"));
    const text = node("div");
    text.append(node("span", step.title, "step-title"));
    if (step.note) text.append(node("span", step.note, step.state === "failed" ? "step-reason" : "step-sub"));
    if (step.next) text.append(node("span", step.next, "step-sub"));
    item.append(sign, text, node("span", { running: "进行中", done: "完成", failed: "没做成" }[step.state] || "等待", "step-state"));
    return item;
  }

  async function go() {
    const entry = chosen();
    if (!entry || barred()) return;
    const { file, prepared } = state;
    const files = file.parts
      ? file.parts.map(item => ({ path: item.path, content_base64: base64(item.text) }))
      : [{ path: "openapi.json", content_base64: base64(prepared.content) }];
    state.running = true;
    state.progress = stepsOf(entry, { owner: entry.owner }).map(step => ({ ...step, state: "waiting" }));
    drawApps();
    drawFile();
    const made = await runSteps({
      api: (path, options = {}) => api(path, { ...options, signal: context.signal }),
      list: path => list(path, context.signal),
      entry, owner: entry.owner, principal: context.identity.principal, name: state.name.trim() || entry.key,
      upload: { entrypoint: file.parts ? file.entry : "openapi.json", files },
      description: entry.target.gateway_reading?.description,
      async baseline(assetID, revisionID) {
        await context.board.refresh(entry.productID);
        const item = context.board.asset(entry.productID, assetID);
        const destinations = context.board.product(entry.productID)?.destinations || [];
        return item ? baselineRevision(item, destinations, revisionID) : "";
      },
    }, (step, to, note, next) => {
      Object.assign(state.progress.find(item => item.id === step.id), { state: to, note, next });
      said.textContent = step.title + (to === "running" ? "…" : to === "done" ? "：完成" : "：没做成。" + note);
      drawGo();
    });
    state.running = false;
    if (!made) {
      // What was done stays: the applications and the roles are read again.
      await context.reload().catch(() => {});
      await load();
      drawFile();
      submit.focus({ preventScroll: true });
      return progress.querySelector("[data-state=failed]")?.scrollIntoView({ block: "nearest" });
    }
    if (!file.parts) keepChoices(state.choices);
    await context.reload().catch(error => context.toast(error.message));
    state.made = { ...made, productID: entry.productID, targetID: entry.target.ingress_target_id, key: entry.key,
      address: entry.address, fileName: file.name, published: file.parts ? undefined : prepared.operations.filter(item => item.published).length };
    state.progress = [];
    await load();
    if (!visible) return context.toast("契约已导入，回到「发布应用」看变化。", "去看", () => context.navigate("publish-app"));
    review();
  }

  // --- step 2 --------------------------------------------------------------------

  // endStage gives up what the second step shows.
  function endStage() {
    const closing = host;
    host = undefined;
    closing?.controller.abort();
    closing?.onClose?.();
    stage.replaceChildren();
  }

  // show makes the place a plan or a run is shown in, as the panel does.
  function show({ title: words, subtitle = "", onClose }) {
    endStage();
    const controller = new AbortController();
    const heading = node("h2", words);
    heading.tabIndex = -1;
    const sub = node("p", subtitle, "mut");
    const head = node("header");
    head.append(node("p", "第 2 步 · 看变化，发布", "pa-eyebrow"), heading, sub);
    const body = node("div", "", "panel-body");
    const foot = node("div", "", "panel-foot");
    stage.replaceChildren(head, body, foot);
    host = { controller, onClose };
    unchanged.hidden = false;
    heading.focus({ preventScroll: true });
    const mine = host;
    return {
      body, foot, signal: controller.signal,
      setTitle(text, about = sub.textContent) {
        heading.textContent = text;
        sub.textContent = about;
      },
      focusTitle: () => heading.focus({ preventScroll: true }),
      running(run) {
        state.run = run;
        const stop = run.subscribe(() => outcome(run));
        controller.signal.addEventListener("abort", stop, { once: true });
        outcome(run);
      },
      // Done with: the board shows where it stands.
      close() {
        if (host !== mine) return;
        endStage();
        reset();
        context.navigate("board");
      },
    };
  }

  function reset() {
    Object.assign(state, { step: 1, made: null, run: null, file: null, prepared: null, fault: "", progress: [],
      entryID: "", assetID: "", picked: false, guessed: "", name: "", named: false, choices: nothingChosen });
  }

  function address(made) {
    const line = node("span", "", "address");
    if (!made.address) return node("span", "没有填对外地址", "mut");
    const code = node("code", made.address);
    const copy = copyButton("复制", () => made.address, code);
    copy.setAttribute("aria-label", "复制地址");
    line.append(code, copy);
    return line;
  }

  const unchanged = node("p", "确认发布之前，网关上什么都没有变。", "mut");

  function outcome(run) {
    // What the run says of the gateway is what holds from here on.
    unchanged.hidden = !["refused", "stale"].includes(run.state);
    const done = run.state === "done";
    if (done === Boolean(result.childElementCount)) return;
    summary(done);
    if (!done) return result.replaceChildren();
    const { made } = state;
    const box = node("div", "", "pa-done");
    box.append(node("strong", "对外地址"), address(made),
      consoleLinks(made.assetID, context.board.product(made.productID)?.destinations || [], "在操作台查看"));
    result.append(box);
  }

  // Once published, the address stands with the result.
  function summary(published = false) {
    const { made } = state;
    const item = context.board.asset(made.productID, made.assetID);
    const change = button("换文件", "", "back");
    change.dataset.f = "pa-back";
    change.onclick = () => {
      back();
      pick.focus();
    };
    aside.replaceChildren(facts([
      ["应用", (item?.asset.display_name || made.key) + "（" + made.key + "）"],
      ...published ? [] : [["对外地址", address(made)]],
      ["契约文件", made.fileName],
      ...made.published === undefined ? [] : [[published ? "发布的接口" : "会发布的接口", made.published + " 个"]],
    ], "facts compact"), unchanged, change);
  }

  // back returns to the first step with the application and the file as they
  // were.
  function back() {
    endStage();
    result.replaceChildren();
    Object.assign(state, { step: 1, run: null, entryID: state.made ? state.made.targetID + "/" + state.made.key : state.entryID,
      picked: true, made: null });
    drawApps();
    prepare();
    remember();
  }

  async function review() {
    const { made } = state;
    state.step = 2;
    drawStep();
    result.replaceChildren();
    summary();
    const handle = show({ title: "看变化", subtitle: "" });
    const wait = loading("正在读取现在的发布情况…");
    wait.setAttribute("role", "status");
    handle.body.append(wait);
    const fail = words => {
      const again = button("再读一次", "", "refresh");
      again.onclick = async () => {
        await context.board.refresh(made.productID);
        review();
      };
      handle.body.replaceChildren(node("p", words, "notice error"), again);
    };
    let releases;
    try {
      releases = await readReleases(made.productID, made.assetID, handle.signal);
    } catch (error) {
      if (!handle.signal.aborted) fail("没有读到版本。" + error.message);
      return;
    }
    if (handle.signal.aborted) return;
    const item = context.board.asset(made.productID, made.assetID);
    const ps = context.board.product(made.productID);
    const dest = ps?.destinations.find(entry => isIngress(entry) && entry.target_id === made.targetID);
    if (!item || !dest) return fail("发布板上还没有读到这个应用。" + (ps?.error || ""));
    const release = releases.find(entry => entry.revision_id === made.revisionID);
    const permissions = context.roles(made.productID, item.asset.workspace_id);
    if (!permissions.publisher || !release && !permissions.author) {
      handle.setTitle("契约已经导入");
      handle.body.replaceChildren(node("p", release ? "这份契约已经是版本 " + release.version + "。" : "草稿已经导入。", "notice"),
        roleHint(made.productID, item.asset.workspace_id, permissions, { signal: handle.signal, draft: !release }) || "");
      return;
    }
    const placement = placementOf(item, dest);
    if (release && placement?.ingress?.in_effect_release_id === release.release_id && placement.active_release_id === release.release_id) {
      handle.setTitle("没有要发布的");
      handle.body.replaceChildren(node("p", "这份契约和现在生效的版本 " + release.version + " 一样，网关上不用改。换一份文件再来。", "notice ok"));
      return;
    }
    const held = release ? { assetID: made.assetID, releaseID: release.release_id } : { assetID: made.assetID, draft: made.revisionID };
    context.actions.openPlan(made.productID, made.assetID, held, dest, { host: show });
  }

  // --- the view -------------------------------------------------------------------

  function remember() {
    if (!visible) return;
    const entry = state.entries.find(item => item.id === state.entryID);
    replaceRoute(["publish-app", ...entry ? [entry.target.ingress_target_id, entry.key, ...state.assetID ? [state.assetID] : []] : []], {});
  }

  let leaving;
  element.addEventListener("dragover", event => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    element.classList.add("filing");
    clearTimeout(leaving);
    leaving = setTimeout(() => element.classList.remove("filing"), 400);
  });
  element.addEventListener("drop", event => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    element.classList.remove("filing");
    droppedFiles(event.dataTransfer).then(take, error => context.toast("没有读到拖进来的文件：" + error.message));
  });

  return {
    start([targetID, key, assetID]) {
      const arriving = !visible;
      visible = true;
      const id = targetID && key ? targetID + "/" + key : "";
      if (id && id !== state.entryID) {
        if (state.step === 2) {
          endStage();
          reset();
        }
        Object.assign(state, { entryID: id, assetID: assetID || "", picked: true, progress: [] });
      }
      const dropped = context.publishFiles;
      context.publishFiles = undefined;
      if (!arriving && !dropped) return;
      drawStep();
      // What led here is gone from the page: the keyboard starts at the top.
      if (document.activeElement === document.body) title.focus({ preventScroll: true });
      // A publication still under way is shown again.
      if (state.step === 2 && !dropped) {
        if (state.run && !state.run.ended) context.actions.openRun(state.run, { host: show });
        else review();
        return;
      }
      load().then(() => remember());
      if (dropped) take(dropped);
    },
    stop() {
      visible = false;
      loader?.abort();
      endStage();
    },
  };
}
