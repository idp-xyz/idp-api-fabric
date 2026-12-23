// What the contract view opens in the side panel about one draft or version:
// its checks, running one and preparing a release on one by hand, its reviews
// of before, and where it came from. And, at the foot of the view, the
// identifiers, digests and the publication panels of before.
import { checkBadge, checkDetail } from "./checks.js";
import { readDetails, releaseEvidence, reviewDetails } from "./evidence.js";
import { gatewayPanel } from "./gateway.js";
import { publicationPanel } from "./publication.js";
import { releaseForm } from "./releases.js";
import { person } from "./person.js";
import {
  api, assetPath, badge, button, facts, field, fill, list, loading, node, revisionPath, segment, statuses, timestamp, timeText, workspacePath,
} from "./workbench.js";

const sources = { UPLOAD: "上传", GIT: "Git" };
const specification = item => (item.specification === "ASYNCAPI" ? "AsyncAPI " : "OpenAPI ") + item.spec_version;
const code = text => node("code", text, "digest");
const short = digest => digest.length > 19 ? digest.slice(0, 19) + "…" : digest;

// idText, where given, shows an identifier cut short with a button that copies
// it.
function revisionFacts(revision, id = code) {
  const origin = revision.git_origin;
  return facts([
    ["草稿", "草稿 " + revision.revision_sequence], ["状态", badge(revision.status)],
    ["来源", origin ? "Git " + origin.repository + " @ " + origin.commit + (origin.ref ? " (" + origin.ref + ")" : "")
      : sources[revision.source_kind] || revision.source_kind],
    ["规范版本", specification(revision)], ["导入人", person(revision.imported_by)], ["导入时间", timestamp(revision.created_at)],
    ["草稿 ID", id(revision.revision_id)],
    ["入口文件", code(revision.entrypoint)], ["源文件摘要", id(revision.source_digest)], ["引用闭包摘要", id(revision.ref_closure_digest)],
  ], "facts compact");
}

// pagedList shows a long list a part at a time under a pager, which is loaded
// when there is something to page. row draws one item.
function pagedList({ id, label, noun, size, className, row }) {
  const element = node("div", "", "paged");
  const rows = node("ul", "", className);
  element.append(rows);
  let items = [];
  let page = 0;
  let pages;
  function draw() {
    const last = Math.max(0, Math.ceil(items.length / size) - 1);
    page = Math.min(page, last);
    rows.replaceChildren(...items.slice(page * size, (page + 1) * size).map(row));
    pages?.draw({ index: page, size, sizes: [size], noun, total: items.length });
  }
  return {
    element,
    async show(next) {
      items = next;
      draw();
      if (items.length <= size || pages) return;
      const { pager } = await import("./pager.js");
      if (pages) return;
      pages = pager({
        id, label, resize: () => {}, to: index => {
          page = index;
          draw();
        },
      });
      element.append(pages.element);
      draw();
    },
    redraw: draw,
  };
}

// openChecks lists the checks of a revision, the newest first. An author runs
// another, against the baseline chosen; a publisher prepares a release on one.
// page is {context, productID, productName, asset, revisions, permissions,
// names, changed}.
export function openChecks(page, revisionID, title) {
  const { context, productID, asset, permissions } = page;
  const handle = context.openPanel({ title: "检查", subtitle: asset.display_name + "，" + title, key: "checks:" + revisionID });
  const { signal } = handle;
  const revision = page.revisions.find(item => item.revision_id === revisionID);
  const sequenceOf = id => page.revisions.find(item => item.revision_id === id)?.revision_sequence;
  const path = revisionPath(productID, asset.api_asset_id, revisionID);
  const base = assetPath(productID, asset.api_asset_id);
  const names = page.names(revisionID);
  const listing = node("div");
  const detail = node("div");
  detail.setAttribute("aria-live", "polite");
  const reviews = node("div");
  let checks = [];
  let preparation = null;

  let chosen; // the check whose detail is on show

  async function open(item) {
    chosen = item.check_run_id;
    records.redraw();
    detail.replaceChildren(loading("正在读取检查…"));
    try {
      const result = await api(path + "/check-runs/" + segment(item.check_run_id), { signal });
      if (!signal.aborted && chosen === item.check_run_id) detail.replaceChildren(checkDetail(result, names));
    } catch (error) {
      if (!signal.aborted) detail.replaceChildren(node("p", error.message, "notice error"));
    }
  }

  const records = pagedList({
    id: "checks-page", label: "检查记录", noun: "次", size: 5, className: "check-list",
    row: item => {
      const line = node("li");
      const text = node("div");
      const completed = node("p", "", "mut");
      completed.append(person(item.requested_by, checks.map(one => one.requested_by)), " 运行，", timeText(item.completed_at));
      text.append(checkBadge(item), completed, node("p",
        (item.compatibility ? "对比草稿 " + (sequenceOf(item.compatibility.baseline.revision_id) ?? "?") : "未对比") +
        "，策略 " + short(item.policy_digest), "mut"));
      const view = button("查看", "small toggle");
      view.dataset.f = "check-" + item.check_run_id;
      view.setAttribute("aria-pressed", String(item.check_run_id === chosen));
      view.setAttribute("aria-label", "查看 " + timestamp(item.completed_at) + " 的检查");
      view.onclick = () => {
        open(item);
        listing.querySelector("[data-f=\"check-" + item.check_run_id + "\"]")?.focus({ preventScroll: true });
      };
      line.append(text, view);
      return line;
    },
  });

  function show(items, opened) {
    checks = items.toSorted((a, b) => Date.parse(b.completed_at) - Date.parse(a.completed_at));
    listing.replaceChildren(checks.length ? records.element : node("p", "还没有检查过。", "mut"));
    chosen = opened?.check_run.check_run_id;
    records.show(checks);
    if (opened) detail.replaceChildren(checkDetail(opened, names));
    else if (checks.length) open(checks[0]);
    preparation?.setChecks(checks, opened?.check_run.check_run_id);
  }

  if (permissions.author && revision) {
    const baseline = node("select");
    fill(baseline, page.revisions.filter(item => item.revision_id !== revisionID).toReversed(), "revision_id",
      item => "草稿 " + item.revision_sequence + " · " + (statuses[item.status] || item.status), "不对比");
    baseline.disabled = false;
    const run = button("运行检查", "primary", "check");
    const status = node("p", "", "status-line");
    status.setAttribute("role", "status");
    run.onclick = async () => {
      run.disabled = true;
      status.textContent = "正在运行检查…";
      try {
        const { status: answered, body } = await api(path + "/check-runs" +
          (baseline.value ? "?baseline_revision_id=" + segment(baseline.value) : ""), { post: true, signal, withStatus: true });
        const listed = await list(path + "/check-runs", signal).catch(() => null);
        if (signal.aborted) return;
        show(listed || [...checks.filter(item => item.check_run_id !== body.check_run.check_run_id), body.check_run], body);
        status.textContent = answered === 201 ? "检查已记录。" : "相同输入、基线、策略和工具的检查已有记录。";
        page.changed();
      } catch (error) {
        if (!signal.aborted) status.textContent = error.message;
      } finally {
        // A disabled control loses the focus; give it back.
        if (!signal.aborted) {
          run.disabled = false;
          if (document.activeElement === document.body) run.focus();
        }
      }
    };
    handle.body.append(field("兼容性对比基线（可选）", baseline, "check-baseline"), run, status);
  }
  handle.body.append(node("h3", "检查记录"), listing, detail);

  if (permissions.publisher && revision) {
    const manual = node("details", "", "technical");
    preparation = releaseForm({
      productName: page.productName, asset, revision, path, releasePath: base + "/releases", sequenceOf, signal, names,
      onPrepared: () => page.changed(),
    });
    manual.append(node("summary", "手动生成版本（只生成，不发布）"), preparation.element);
    handle.body.append(manual);
  }
  handle.body.append(reviews);

  listing.append(loading("正在读取检查…"));
  list(path + "/check-runs", signal).then(items => show(items), error => {
    if (!signal.aborted) listing.replaceChildren(node("p", error.message, "notice error"));
  });
  list(path + "/reviews", signal).then(items => {
    if (!items.length) return;
    const box = node("section", "", "sec");
    const listed = pagedList({
      id: "reviews-page", label: "历史评审", noun: "条", size: 5, className: "check-list",
      row: item => {
        const line = node("li");
        const text = node("div");
        text.append(badge(item.status), " ", person(item.requested_by, items.map(one => one.requested_by)), "，", timeText(item.requested_at),
          reviewDetails(productID, item, signal));
        line.append(text);
        return line;
      },
    });
    listed.show(items);
    box.append(node("h3", "历史评审"), listed.element);
    reviews.append(box);
  }, error => {
    if (!signal.aborted) reviews.append(node("p", "读不到历史评审。" + error.message, "mut"));
  });
}

// openOrigin says where a draft or a version came from.
export function openOrigin(page, entry) {
  const { context, productID, asset, evidence } = page;
  const handle = context.openPanel({ title: "出处", subtitle: asset.display_name + "，" + entry.label, key: "origin:" + entry.key });
  const revision = page.revisions.find(item => item.revision_id === entry.revisionID);
  if (entry.release) {
    if (entry.release.review_id) handle.body.append(node("p", "放行记录在旧审批里。", "mut"));
    else if (entry.release.waivers?.length) {
      const waivers = node("section", "", "sec");
      waivers.append(node("h3", "放行的规则"),
        ...entry.release.waivers.map(item => node("p", item.rule_id + " · " + item.reason)));
      handle.body.append(waivers);
    }
    const record = releaseEvidence(productID, asset, entry.release, evidence, handle.signal);
    handle.body.append(record);
    record.open = true;
  }
  if (revision) {
    const box = node("section", "", "sec");
    box.append(node("h3", "依据的契约"), revisionFacts(revision));
    handle.body.append(box);
  }
}

// technical is the foot of the view: what most readers never need. The
// publication panels of before are built when first opened.
export function technical(page, entry, signal) {
  const { context, productID, asset, permissions, evidence } = page;
  const details = node("details", "", "card asset-technical");
  details.append(node("summary", "技术详情"));
  let built = false;
  details.addEventListener("toggle", async () => {
    if (!details.open || built) return;
    built = true;
    // Without it the identifiers are shown whole.
    const id = await import("./table.js").then(module => module.idText, () => code);
    const revision = entry && page.revisions.find(item => item.revision_id === entry.revisionID);
    const body = node("div", "", "technical-body");
    body.append(facts([
      ["资产 ID", id(asset.api_asset_id)], ["资产键", code(asset.asset_key)], ["领域", asset.domain_key],
      ["类型", asset.api_kind === "HTTP" ? "HTTP" : "事件"], ["生命周期", asset.lifecycle],
      ["来源", asset.origin === "EXTERNAL_PROVIDER" ? "外部提供方 " + asset.provider_id : "IDP 自有"],
      ["登记时间", asset.created_at ? timestamp(asset.created_at) : null], ["工作区 ID", id(asset.workspace_id)],
    ], "facts compact"));
    if (revision) {
      body.append(node("h3", "正在查看的契约"), revisionFacts(revision, id));
      if (evidence) {
        const checks = button("检查与手动生成版本", "", "check");
        checks.dataset.f = "tech-checks";
        checks.onclick = () => openChecks(page, revision.revision_id, entry.label);
        body.append(checks);
      }
    }

    // Activate, withdraw and restore one target at a time, and the gateway
    // route by route.
    const targets = node("details", "", "record-details");
    targets.append(node("summary", "发布目标和网关路由（逐个操作）"));
    let opened = false;
    targets.addEventListener("toggle", () => {
      if (!targets.open || opened) return;
      opened = true;
      // A change made here shows on the rest of the view once the board is read.
      const seen = new Map();
      const slots = id => snapshot => {
        let moved = false;
        for (const slot of snapshot.slots) {
          const key = id(slot);
          const now = slot.generation + " " + slot.visibility;
          if (seen.has(key) && seen.get(key) !== now) moved = true;
          seen.set(key, now);
        }
        if (moved) context.board.refresh(productID);
      };
      const describe = item => item.version + (page.revisions.some(one => one.revision_id === item.revision_id)
        ? " · 草稿 " + page.revisions.find(one => one.revision_id === item.revision_id).revision_sequence : "");
      targets.append(publicationPanel({
        product: productID, productName: page.productName, asset, releases: page.releases, publisher: permissions.publisher, signal,
        removed: context.board.product(productID)?.removed || [], describe, onSlotsChanged: slots(slot => slot.publication_target_id),
      }).element);
      if (asset.origin === "EXTERNAL_PROVIDER") {
        targets.append(gatewayPanel({
          product: productID, productName: page.productName, asset, releases: page.releases, publisher: permissions.publisher,
          owner: permissions.owner, signal, describe, onSlotsChanged: slots(slot => slot.gateway_route_target_id),
        }).element);
      }
    });
    body.append(targets);

    if (evidence) {
      body.append(readDetails("工作区历史评审", current => list(workspacePath(productID, asset.workspace_id) + "/reviews", current),
        (items, current) => {
          if (!items.length) return node("p", "此工作区没有历史评审。", "mut");
          const listed = pagedList({
            id: "workspace-reviews-page", label: "工作区历史评审", noun: "条", size: 10, className: "check-list",
            row: item => {
              const line = node("li");
              const text = node("div");
              const at = node("p", "", "mut");
              at.append(timeText(item.submitted_at || item.requested_at));
              text.append(badge(item.status), at,
                id(item.api_asset_id), reviewDetails(productID, item, current));
              line.append(text);
              return line;
            },
          });
          listed.show(items);
          return listed.element;
        }, signal));
    }
    details.append(body);
  });
  return details;
}
