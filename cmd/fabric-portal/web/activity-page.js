// What happened across the products the caller sees, newest first and grouped
// by day, in a table. Each product is read page by page from
// listProductActivity and the pages are merged; all the filters are the
// server's.
import { readsProduct } from "./access.js";
import {
  activityFeed, activityKinds, activityParts, activityWords, canGoBack, fallbackPlace, filterCount, peopleOf, personKey,
  readFilters, requestParams, writeFilters,
} from "./activity-model.js";
import { blockedBy, destinationName, placementOf, publishable, servedRelease } from "./board-model.js";
import { clockText, dayHeading, dayKey } from "./date-model.js";
import { dateRange } from "./date-range.js";
import { filterBar, filterField, nameBox, onText, replaceRoute } from "./filters.js";
import { findPerson, fullName, personName } from "./person-model.js";
import { pooled } from "./pool.js";
import { readReleases } from "./reads.js";
import { readQuery } from "./route-model.js";
import { readTableQuery } from "./table-model.js";
import { dataTable } from "./table.js";
import { api, button, icon, list, node, productPath, segment, timeText, workspacePath } from "./workbench.js";

const sizes = [25, 50, 100];
const otherPerson = "*";

export function activityPage(context, element) {
  let product = "";
  let asset = "";
  let filters = readFilters({});
  let size = 50;
  let feed; // of one search
  let request; // of the search: aborted by the next one
  let turn; // of the page being read
  let wanted = 0; // the page asked for last
  let members; // Promise of the principals the owned products know
  let leave = [];
  let seen = []; // principals of the entries read so far

  // --- the controls ---------------------------------------------------------

  const top = node("div", "", "top");
  const productSelect = node("select");
  productSelect.setAttribute("aria-label", "产品");
  productSelect.dataset.f = "activity-product";
  top.append(node("h1", "动态"), productSelect);

  const range = dateRange({ id: "activity-range", label: "时间", change: value => apply({ range: value }) });

  let owners = new Map(); // asset id → product id
  const apiBox = nameBox({ id: "activity-asset", what: "API", announce: context.announce, choose: id => {
    if (id === asset) return;
    asset = id;
    // An API is read in its own product.
    if (id) product = owners.get(id) || product;
    search();
  } });

  const kind = node("select");
  kind.dataset.f = "activity-kind";
  kind.add(new Option("全部", ""));
  for (const [value, words] of Object.entries(activityKinds)) kind.add(new Option(words, value));
  kind.onchange = () => apply({ kind: kind.value });

  const person = node("select");
  person.dataset.f = "activity-person";
  const subject = node("input");
  subject.maxLength = 255;
  subject.placeholder = "短编号或「我」";
  subject.autocomplete = "off";
  subject.spellcheck = false;
  subject.setAttribute("aria-label", "操作人主体");
  subject.dataset.f = "activity-subject";
  const setSubject = onText(subject, value => {
    const who = findPerson(value, everyone());
    if (!who) return apply({ by: value, issuer: "" });
    // The box gives way to the choice, which then names them.
    person.focus();
    apply({ by: who.subject, issuer: who.issuer });
  });
  person.onchange = () => {
    subject.hidden = person.value !== otherPerson;
    if (person.value === otherPerson) return subject.focus();
    const [issuer = "", by = ""] = person.value.split("\n");
    apply({ by, issuer });
  };
  const personBox = node("div", "", "filter-pair");
  personBox.append(filterField("操作人", person), subject);

  const refresh = button("", "ib", "refresh");
  refresh.setAttribute("aria-label", "刷新动态");
  refresh.title = "刷新";
  refresh.dataset.f = "activity-refresh";
  refresh.onclick = () => {
    members = undefined;
    search();
  };

  const notices = node("div", "", "view-notices");

  // --- the table ------------------------------------------------------------

  const boardItem = item => {
    const state = context.board.product(item.product.product_id);
    const entry = state?.items.find(value => value.asset.api_asset_id === item.api_asset_id);
    return entry && { state, entry };
  };

  const destinationOf = (item, found) => item.destination && found?.state.destinations.find(value =>
    value.target_id === item.destination.target_id && (value.kind === "PORTAL" || value.api_asset_id === item.api_asset_id));

  const whereWords = (item, found) => {
    const dest = destinationOf(item, found);
    return dest ? destinationName(dest, found.state.destinations) : item.destination ? fallbackPlace(item.destination) : "";
  };

  // A cell with nothing in it: the card of a narrow screen leaves it out.
  const nothing = title => {
    const mark = node("span", "—", "mut act-none");
    if (title) mark.title = title;
    return mark;
  };

  async function goBack(item, control) {
    control.disabled = true;
    const { signal } = request;
    try {
      const releases = await readReleases(item.product.product_id, item.api_asset_id, signal);
      const before = releases.find(release => release.version === item.previous_version);
      const dest = destinationOf(item, boardItem(item));
      if (!before || !dest) return context.toast("读不到版本 " + item.previous_version + "，请到发布板操作。");
      context.actions.openPlan(item.product.product_id, item.api_asset_id, { assetID: item.api_asset_id, releaseID: before.release_id }, dest);
    } catch (error) {
      if (!signal.aborted) context.toast(error.message);
    } finally {
      control.disabled = false;
    }
  }

  // Going back is offered where the list holds all that is newer: a filter of
  // the person or an end in the past would hide a later change.
  const complete = () => !filters.by && !filters.range?.until && !["yesterday", "lastmonth"].includes(filters.range?.preset);

  function actions(item) {
    const found = boardItem(item);
    const dest = destinationOf(item, found);
    if (!dest) return "";
    const box = node("div", "", "act-buttons");
    const name = item.asset_name + " " + activityWords(item).text + "，" + destinationName(dest, found.state.destinations);
    if (publishable(dest) && complete()) {
      const placement = placementOf(found.entry, dest);
      const roles = context.roles(item.product.product_id, item.workspace_id);
      const before = found.entry.releases?.find(release => release.version === item.previous_version)?.release_id;
      if (roles.publisher && !blockedBy(found.entry, dest, before) && canGoBack(item, feed.placed(), servedRelease(placement))) {
        const back = button("退回到此前的 " + item.previous_version, "small");
        back.dataset.f = "activity-back-" + item.activity_id;
        back.setAttribute("aria-label", "退回到此前的 " + item.previous_version + "：" + name);
        back.onclick = () => goBack(item, back);
        box.append(back);
      }
    }
    const look = button("", "ib", "board");
    look.title = "查看这个去向现在的状态";
    look.setAttribute("aria-label", "查看：" + name);
    look.dataset.f = "activity-look-" + item.activity_id;
    look.onclick = () => context.actions.openSlot(item.product.product_id, item.api_asset_id, dest);
    box.append(look);
    return box;
  }

  function nameButton(item) {
    const name = button(item.asset_name, "row-link");
    name.title = "看 " + item.asset_name + " 的契约";
    name.dataset.f = "activity-name-" + item.activity_id;
    name.onclick = () => context.navigate("contract/" + item.product.product_id + "/" + item.api_asset_id);
    return name;
  }

  function marked(words, content) {
    const box = node("div", "", "act-event-line");
    const mark = node("span", "", "event-mark" + (words.bad ? " bad" : ""));
    mark.append(icon(words.icon));
    box.append(mark, content);
    return box;
  }

  function eventCell(item) {
    const words = activityWords(item);
    const text = node("p");
    text.title = item.asset_name + " " + words.text;
    text.append(nameButton(item), " ", node("span", words.text));
    return marked(words, text);
  }

  // The counts of a check are on the board, for the latest check of an API.
  function partsOf(item) {
    const latest = boardItem(item)?.entry.asset.overview?.latest_check;
    return activityParts(item, latest && latest.check_run_id === item.check_run_id ? latest.summary : null);
  }

  // Wide, the sentence is taken apart into columns.
  let wide = false;
  let oneProduct = false;
  const showColumns = () => table.setState({
    hidden: [...wide ? ["event"] : ["name", "did", "ref", "note"], ...oneProduct ? ["product"] : []],
  });

  const table = dataTable({
    id: "activity", caption: "动态", mode: "server", noun: "条", page: { size, sizes }, rowId: item => item.activity_id,
    stack: "40rem",
    empty: () => filterCount(filters, asset)
      ? { text: "没有符合条件的记录。", action: { label: "清除筛选", run: clear } }
      : filters.range
        ? { text: "近 30 天没有记录。", action: { label: "看全部时间", run: () => apply({ range: null }) } }
        : { text: "还没有任何记录。" },
    group: item => ({ key: dayKey(new Date(item.occurred_at)), label: dayHeading(item.occurred_at) }),
    onChange: (state, what) => {
      if (what === "size") {
        size = state.size;
        writeAddress();
      }
      show(state.page);
    },
    columns: [
      // The rows are grouped by day, so a row says the time alone.
      { id: "at", header: "时间", className: "dt-nowrap act-at", card: "head", cell: item =>
        timeText(item.occurred_at, clockText(item.occurred_at)) },
      { id: "event", header: "事件", card: "lead", className: "act-event", cell: eventCell },
      { id: "name", header: "API", cell: nameButton },
      { id: "did", header: "做了什么", cell: item => marked(activityWords(item), node("span", partsOf(item).did)) },
      { id: "ref", header: "版本或草稿", cell: item => partsOf(item).ref || nothing() },
      { id: "where", header: "去向", className: "act-where", cell: item => whereWords(item, boardItem(item)) || nothing() },
      { id: "who", header: "操作人", className: "act-who", cell: item => {
        const who = item.performed_by;
        if (!who) return nothing("路由出错没有操作人");
        const control = button(personName(who, undefined, everyone()), "row-link");
        control.title = "只看此人的记录（" + fullName(who) + "）";
        control.dataset.f = "activity-who-" + item.activity_id;
        control.onclick = () => {
          apply({ by: who.subject, issuer: who.issuer });
          person.focus();
        };
        return control;
      } },
      { id: "product", header: "产品", className: "act-product", cell: item => item.product.display_name },
      { id: "acts", header: "操作", className: "act-acts", card: "head", cell: actions },
      { id: "note", header: "说明", className: "act-note", cell: item => partsOf(item).note },
    ],
  });

  new ResizeObserver(([entry]) => {
    const next = entry.contentRect.width >= 100 * parseFloat(getComputedStyle(document.documentElement).fontSize);
    if (next === wide) return;
    wide = next;
    showColumns();
  }).observe(table.element);

  const bar = filterBar({
    label: "筛选动态",
    filters: [range.element, filterField("API", apiBox.input, "act-api"), filterField("类型", kind), personBox],
    tools: [refresh],
    clear,
  });
  const note = node("p", "路由出错没有操作人，按操作人筛选时不会出现。", "hint");
  element.replaceChildren(top, bar.element, apiBox.options, notices, note, table.element);

  // --- what the controls show -------------------------------------------------

  function fillSelect(control, options, value) {
    const same = control.options.length === options.length &&
      options.every(([id, label], index) => control.options[index].value === id && control.options[index].text === label);
    if (!same) control.replaceChildren(...options.map(([id, label]) => new Option(label, id)));
    control.value = value;
  }

  function fillApis() {
    const entries = context.board.state().filter(state => !product || state.product.product_id === product)
      .flatMap(state => state.items.map(item => ({
        id: item.asset.api_asset_id, name: item.asset.display_name, key: item.asset.asset_key, product: state.product.product_id,
      })));
    owners = new Map(entries.map(entry => [entry.id, entry.product]));
    apiBox.offer(entries);
    // What is being typed stays.
    if (document.activeElement === apiBox.input && apiBox.input.value.trim() !== "") return;
    apiBox.set(asset, feed?.placed().find(item => item.api_asset_id === asset)?.asset_name || "所选 API");
  }

  let known = []; // principals the owned products know
  const everyone = () => [context.identity.principal, ...known, ...seen, ...context.board.state()
    .flatMap(state => state.items.flatMap(item => (item.placements || []).map(entry => entry.changed_by)))];

  function fillPeople() {
    const chosen = filters.by && filters.issuer ? { issuer: filters.issuer, subject: filters.by } : null;
    const people = peopleOf([...everyone().slice(1), chosen], context.identity.principal);
    const typed = Boolean(filters.by) && !filters.issuer;
    // "其他人…" stays chosen while its box is still empty.
    const value = chosen ? personKey(chosen) : typed || !filters.by && person.value === otherPerson ? otherPerson : "";
    fillSelect(person, [["", "所有人"], ...people, [otherPerson, "其他人…"]], value);
    subject.hidden = value !== otherPerson;
    if (document.activeElement !== subject) setSubject(typed ? filters.by : "");
  }

  function sync() {
    const products = context.products();
    fillSelect(productSelect, [["", "全部产品"], ...products.map(item => [item.product_id, item.display_name])], product);
    productSelect.hidden = products.length < 2;
    // One product says nothing on every row.
    oneProduct = Boolean(product) || products.length < 2;
    showColumns();
    range.set(filters.range);
    kind.value = filters.kind;
    fillApis();
    fillPeople();
    note.hidden = !filters.by;
    bar.update(filterCount(filters, asset));
  }

  // Whom an owner knows of a product: those with a role in it and the members
  // of its workspaces. What cannot be read is left out, and asked again with
  // the next search.
  async function readMembers() {
    let failed = false;
    const owned = context.products().filter(item => context.roles(item.product_id).owner);
    const found = await pooled(owned, async item => {
      const quietly = promise => promise.catch(() => {
        failed = true;
        return [];
      });
      const [roles, workspaces] = await Promise.all([
        quietly(list(productPath(item.product_id) + "/role-assignments", context.signal)),
        quietly(list(productPath(item.product_id) + "/workspaces", context.signal)),
      ]);
      const memberships = await pooled(workspaces, workspace =>
        quietly(list(workspacePath(item.product_id, workspace.workspace_id) + "/memberships", context.signal)));
      return [...roles.map(entry => entry.principal), ...memberships.flat().map(entry => entry.member)];
    });
    if (failed) members = undefined;
    return found.flat();
  }

  function drawNotices() {
    const said = [];
    const sources = feed.sources();
    for (const { source, error, read } of sources.filter(value => value.error)) {
      const line = node("p", "", "notice error");
      const retry = button("再读一次", "small", "refresh");
      retry.dataset.f = "activity-retry-" + source.product_id;
      retry.onclick = () => {
        feed.retry();
        show(wanted);
      };
      line.append(node("span", source.display_name + (read ? " 更早的记录没有读到。" : " 的动态没有读到，下面不含它。") + error), retry);
      said.push(line);
    }
    const denied = sources.filter(value => value.denied || !readsProduct(context.caller(value.source.product_id)))
      .map(value => value.source.display_name);
    if (denied.length) said.push(node("p", denied.join("、") + "：当前身份看不到这里的动态。", "notice"));
    const audited = context.products().filter(item => context.roles(item.product_id).auditor);
    if (audited.length) {
      const line = node("p", "", "notice audit-links");
      line.append(node("span", "你是审计员，完整的操作记录在设置里："), ...audited.map(item => {
        const link = node("a", item.display_name + " 的审计记录");
        link.href = "#settings/audit/" + segment(item.product_id);
        return link;
      }));
      said.push(line);
    }
    notices.replaceChildren(...said);
    // Nothing could be read: an empty table would say that nothing happened.
    table.element.hidden = sources.every(value => value.denied || value.error && !value.read);
  }

  // --- reading ----------------------------------------------------------------

  function writeAddress() {
    replaceRoute(["activity", product, product && asset].filter(Boolean),
      { ...writeFilters(filters), size: size === 50 ? "" : String(size) });
  }

  function apply(change) {
    const next = { ...filters, ...change };
    if (JSON.stringify(next) === JSON.stringify(filters)) return;
    filters = next;
    search();
  }

  function clear() {
    asset = "";
    apiBox.set("");
    person.value = "";
    filters = readFilters({});
    search();
  }

  // search reads anew: page tokens belong to the filters they were issued for,
  // and a relative range of time is taken from now.
  function search() {
    request?.abort();
    request = new AbortController();
    const params = requestParams(filters, asset);
    // Activity is read by those who read the board. Nothing is asked for the
    // products where the caller's roles already say no.
    const products = context.products().filter(item => !product || item.product_id === product);
    const readable = products.filter(item => readsProduct(context.caller(item.product_id)));
    const made = activityFeed(readable, async (source, token, signal) => {
      const query = new URLSearchParams(params);
      query.set("page_size", String(Math.max(50, size)));
      if (token) query.set("page_token", token);
      const page = await api(productPath(source.product_id) + "/activity?" + query, { signal });
      return { ...page, items: page.items.map(item => ({ ...item, product: source })) };
    });
    // Those not asked are said to be unreadable too.
    const unread = products.filter(item => !readable.includes(item)).map(source => ({ source, error: "", read: false, denied: true }));
    feed = { ...made, sources: () => [...made.sources(), ...unread] };
    seen = [];
    table.setState({ page: 0 });
    sync();
    writeAddress();
    notices.replaceChildren();
    table.element.hidden = false;
    show(0);
    const current = request.signal;
    members ||= readMembers();
    members.then(found => {
      known = found;
      if (!current.aborted) fillPeople();
    });
  }

  async function show(index) {
    wanted = index;
    turn?.abort();
    turn = new AbortController();
    const signal = AbortSignal.any([turn.signal, request.signal, context.signal]);
    table.loading(true);
    let result;
    try {
      result = await feed.page(index, size, signal);
    } catch (error) {
      if (!signal.aborted) table.error(error.message, () => show(index));
      return;
    }
    if (signal.aborted) return;
    seen = feed.placed().map(item => item.performed_by).filter(Boolean);
    table.setRows(result.items);
    table.setPage(result);
    fillPeople();
    drawNotices();
    if (document.activeElement === document.body) document.getElementById("main").focus({ preventScroll: true });
    context.announce(result.items.length ? "本页 " + result.items.length + " 条记录" : "没有记录");
  }

  productSelect.onchange = () => {
    product = productSelect.value;
    asset = "";
    apiBox.set("");
    search();
  };

  return {
    start(params) {
      const { path: [productID = "", assetID = ""], query } = readQuery(params);
      product = context.products().some(item => item.product_id === productID) ? productID : "";
      asset = product ? assetID : "";
      filters = readFilters(query);
      size = readTableQuery(query, { size: 50 }, sizes).size;
      person.value = "";
      apiBox.set("");
      table.setState({ size });
      if (!leave.length) {
        leave = [context.board.subscribe(() => {
          if (context.drag.active) return;
          fillApis();
          fillPeople();
          table.refresh();
        })];
      }
      context.board.ensure();
      search();
    },
    stop() {
      request?.abort();
      leave.forEach(value => value());
      leave = [];
    },
  };
}
