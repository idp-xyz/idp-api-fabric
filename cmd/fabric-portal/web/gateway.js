import { targetName } from "./board-model.js";
import { blockWords } from "./board-model.js";
import { timeText } from "./evidence.js";
import { api, badge, button, card, confirmChange, facts, field, fill, icon, list, loading, node, productPath, segment } from "./workbench.js";

// Fabric's words for how far a route was handed to the gateway.
const submitted = {
  PENDING: "未提交", SUBMITTED: "已提交", REJECTED: "网关拒收", UNSENT_SUPERSEDED: "未提交即被取代", STOPPED: "停住",
};
const summaries = {
  NOT_PUBLISHED: "未发布", ALL_ACTIVE: "全部生效", IN_PROGRESS: "进行中", NEEDS_ATTENTION: "需要处理",
};
const pauses = {
  GENERATION_CONFLICT: "网关的代次与 Fabric 记的不同",
  GENERATION_UNCERTAIN: "网关正在对账一条路由，代次未定",
  IDENTITY_REJECTED: "网关不认 Fabric 的身份",
};
// The gateway's states of a route in the reader's words; its own word stands
// under them, and alone where it is one not listed here.
const gatewayStates = {
  DRAFT: "草稿", VALIDATED: "已校验", APPROVED: "已批准", STAGED: "已暂存", APPLYING: "应用中", OBSERVING: "观察中", ACTIVE: "已生效",
  REJECTED: "已拒绝", CANCELED: "已取消", FAILED: "失败", PARTIAL: "部分完成", UNKNOWN: "未知", SUPERSEDED: "已被替换",
  WITHDRAW_REQUESTED: "撤回中", REVOKING: "撤销中", REVOKED: "已撤销",
};
const actions = { ACTIVATE: "发布", RESTORE: "恢复", RESUBMIT: "重提", REDELIVER: "重新下发" };
// The actions that hand over the release the slot points at name none.
const keepsRelease = action => action === "RESUBMIT" || action === "REDELIVER";
// inEffect says that a route is in effect with the release, by the rule the
// API skips it by (ADR-0011 §6): its latest submission is of that release and
// was read ACTIVE with equal, non-empty digests.
const inEffect = (latest, releaseID) => Boolean(latest && latest.release_id === releaseID && latest.gateway_state === "ACTIVE" &&
  latest.desired_digest && latest.desired_digest === latest.observed_digest);
const short = digest => digest ? digest.replace(/^sha256:/, "").slice(0, 12) : "—";
// The table is not on the first screen, which reads this module for the form
// of a pool-base: it is loaded with the first route table.
let tables;
const loadTables = () => tables ||= import("./table.js").catch(error => {
  tables = undefined;
  throw error;
});

// routeTable lists the routes of one slot as the gateway was last read to hold
// them.
function routeTable({ dataTable, idText }, { caption, versionOf }) {
  const columns = [
    { id: "operation", header: "操作", card: "head", rowHeader: true, cell: route => {
      const box = node("div", "", "dt-stacked");
      box.append(node("strong", route.method + " " + route.operation_id), node("small", "第 " + route.line + " 行"));
      return box;
    } },
    { id: "intent", header: "意图", cell: route => idText(route.intent_id) },
    { id: "submission", header: "提交", cell: ({ latest_submission: latest }) => {
      if (!latest) return "—";
      const box = node("div", "", "dt-stacked");
      box.append(badge(latest.status, submitted[latest.status] || latest.status));
      if (latest.last_error) box.append(node("small", latest.last_error));
      return box;
    } },
    { id: "gateway", header: "网关状态", cell: ({ latest_submission: latest }) => {
      const state = latest?.gateway_state;
      if (!state) return "—";
      const box = node("div", "", "dt-stacked");
      box.title = state;
      box.append(badge(state, gatewayStates[state] || state), ...gatewayStates[state] ? [node("small", state)] : []);
      return box;
    } },
    { id: "digest", header: "摘要是否一致", cell: ({ latest_submission: latest }) => {
      if (!latest?.desired_digest) return "—";
      const same = latest.desired_digest === latest.observed_digest;
      const box = node("div", "", "dt-stacked");
      const digests = node("small", short(latest.desired_digest) + (same ? " = " : " ≠ ") + short(latest.observed_digest));
      digests.title = "应有 " + latest.desired_digest + "，读到 " + (latest.observed_digest || "无");
      box.append(same ? node("span", "一致", "mut") : badge("FAIL", "不一致"), digests);
      return box;
    } },
    { id: "read", header: "读取时间", cell: ({ latest_submission: latest }) => latest?.read_at ? timeText(latest.read_at) : "—" },
    { id: "release", header: "生效版本", cell: route => route.in_effect_release_id ? versionOf(route.in_effect_release_id) : "—" },
  ];
  return dataTable({
    id: "contract-routes", caption, columns, rowId: route => route.line, stack: "56rem",
    page: { size: 25, noun: "条" }, empty: { text: "没有路由。" },
  });
}

// routesFromPoolBase reads what a gateway route target copies from the
// read-only catalog (pool-base) of its gateway-fabric process: the pool, the
// provider, the credential binding, the upstream and the routes.
function routesFromPoolBase(text) {
  const base = JSON.parse(text);
  const routes = base?.routes;
  if (!base?.pool?.name || !base?.provider?.provider_id || !Array.isArray(routes) || routes.length === 0) {
    throw new Error("这不是网关的 pool-base：需要 pool、provider 和 routes。");
  }
  return {
    pool: base.pool.name, environment: base.pool.environment, provider: base.provider.provider_id,
    configuration: {
      credential_binding_ref: base.provider.credential_binding_ref, upstream_hostname: base.provider.upstream_host,
      upstream_port: base.provider.upstream_port, upstream_tls: routes[0].upstream_tls,
      routes: routes.map(route => ({
        operation_id: route.operation_id, method: route.method, intent_id: route.intent_id, logical_path: route.logical_path,
        authz_profile: route.authz_profile, policy_bundle_ref: route.policy_bundle_ref,
      })),
    },
  };
}

// poolBaseForm reads the pool-base an owner pastes and submits what a target
// takes of it: to register a target for the asset, or to replace the
// configuration of one on the version read.
export function poolBaseForm({ title, existing, submit, signal, environment: preset = "sandbox" }) {
  const box = node("form", "", "form gateway-form");
  const text = node("textarea");
  text.rows = 8;
  text.required = true;
  text.spellcheck = false;
  text.placeholder = "粘贴网关提供的 pool-base JSON";
  const key = node("input");
  key.required = true;
  key.pattern = "[a-z0-9][a-z0-9\\-]{0,62}";
  key.placeholder = "如 egress-test-wanb";
  key.title = "部署配置里网关端点的名字";
  const generation = node("input");
  generation.type = "number";
  generation.min = "0";
  generation.value = "0";
  const environment = node("select");
  environment.add(new Option("沙箱 sandbox", "sandbox"));
  environment.add(new Option("生产 production", "production"));
  environment.value = preset;
  const fields = node("div", "", "form operation-form");
  const textField = field("pool-base", text, "gateway-pool-base");
  textField.classList.add("wide");
  fields.append(textField);
  if (!existing) {
    fields.append(field("网关端点", key, "gateway-key"), field("Fabric 环境", environment, "gateway-environment"),
      field("网关确认的代次", generation, "gateway-generation"));
  }
  const preview = node("div");
  const status = node("p", "", "status-line");
  status.setAttribute("role", "status");
  const send = node("button", title, "primary");
  send.type = "submit";
  box.append(fields, node("p", existing
    ? "路由按意图保留行号，新路由排在最后；路由不能删除，网关没有撤回。"
    : "池、提供方、凭证绑定、上游和路由表都抄自 pool-base，网关逐项核对。端点地址、证书名和 CA 只在 Worker 的部署配置里。", "hint"),
  preview, send, status);
  let parsed = null;
  text.oninput = () => {
    preview.replaceChildren();
    parsed = null;
    if (!text.value.trim()) return;
    try {
      parsed = routesFromPoolBase(text.value);
      preview.append(facts([
        ["池", parsed.pool + " / " + parsed.environment], ["提供方", parsed.provider],
        ["凭证绑定", parsed.configuration.credential_binding_ref],
        ["上游", parsed.configuration.upstream_hostname + ":" + parsed.configuration.upstream_port + " · " + parsed.configuration.upstream_tls],
        ["路由", parsed.configuration.routes.map(route => route.method + " " + route.operation_id).join("，")],
      ], "facts compact"));
      status.textContent = "";
    } catch (error) {
      status.textContent = error instanceof SyntaxError ? "不是合法的 JSON。" : error.message;
    }
  };
  box.onsubmit = async event => {
    event.preventDefault();
    if (!parsed) {
      status.textContent = "请先粘贴网关的 pool-base。";
      return;
    }
    send.disabled = true;
    status.textContent = "正在提交…";
    try {
      await submit(parsed, { key: key.value, environment: environment.value, generation: Number(generation.value) });
      if (!signal.aborted) status.textContent = "";
    } catch (error) {
      if (!signal.aborted) status.textContent = error.message;
    } finally {
      if (!signal.aborted) send.disabled = false;
    }
  };
  return box;
}

// gatewayPanel shows the gateway route targets of an external provider API:
// for each, the slot, what Fabric decided the pool serves, and each route
// as the gateway was last read to hold it. A publisher activates, restores,
// resubmits or redelivers a release there; the product owner registers the target,
// replaces its configuration and resumes it when it is paused. A gateway
// route target is never withdrawn: the gateway cannot withdraw a route.
// onSlotsChanged hears the slots read so far, as the publication panel's.
export function gatewayPanel({
  product, productName, asset, releases: known, publisher, owner, signal, describe = item => item.version,
  onSlotsChanged = () => {},
}) {
  const root = productPath(product);
  const element = node("section", "", "publication gateway-routes");
  const heading = node("h3", "", "section-title");
  heading.append(icon("publish"), node("span", "网关路由"));
  heading.id = "gateway-title";
  element.setAttribute("aria-labelledby", heading.id);
  const message = loading("正在读取网关路由目标…");
  message.setAttribute("role", "status");
  const boxes = node("div", "", "targets");
  element.append(heading, message, boxes);
  let releases = known || [];
  const refills = [];
  const slotsByTarget = new Map();
  let slotsListed = false;
  let targetsRead = [];
  const reportSlots = () => onSlotsChanged({ slots: [...slotsByTarget.values()], listed: slotsListed, targets: targetsRead });
  const versionOf = id => releases.find(item => item.release_id === id)?.version || id;

  function targetPanel(target) {
    const suffix = "-" + target.gateway_route_target_id;
    const targetPath = root + "/gateway-route-targets/" + segment(target.gateway_route_target_id);
    const slotPath = targetPath + "/assets/" + segment(asset.api_asset_id);
    const refresh = button("刷新", "small ghost", "refresh");
    const box = card(targetName(target), { level: "h4", className: "publication-target", actions: [refresh] });
    const status = node("p", "", "status-line");
    status.setAttribute("role", "status");
    const about = node("div");
    const routes = node("div");
    let table;
    const action = node("select");
    const redelivery = node("p", "把当前 Release 的全部路由重新交给网关", "hint wide");
    redelivery.id = "gateway-redelivery" + suffix;
    const release = node("select");
    const reason = node("input");
    reason.maxLength = 500;
    const apply = node("button", "执行", "primary");
    apply.type = "submit";
    const releaseField = field("Release", release, "gateway-release" + suffix);
    const reasonField = field("理由", reason, "gateway-reason" + suffix);
    reasonField.classList.add("wide");
    const operationForm = node("form", "", "form operation-form");
    operationForm.append(field("操作", action, "gateway-action" + suffix), releaseField, reasonField, redelivery, apply);
    operationForm.hidden = !publisher;
    const ownerTools = node("div");
    box.append(status, about, routes, operationForm, node("p",
      "网关路由目标不能撤回：网关没有撤回路由的接口。访问阻断只让 Fabric 不再提交，不停止网关上的流量；要停流量，找网关的撤销和封禁。", "hint"), ownerTools);
    let slot = null;
    let working = false;
    let pending;

    function note(text, error = false) {
      status.textContent = text;
      status.classList.toggle("publication-error", error);
    }

    // A resubmission is offered only when a route is not in effect, as the API
    // answers 409 when it would have nothing to queue.
    function offerActions() {
      const selected = action.value;
      const resubmittable = Boolean(slot?.active_release_id) &&
        slot.routes.some(route => !inEffect(route.latest_submission, slot.active_release_id));
      const offered = Object.entries(actions).filter(([value]) => value !== "RESUBMIT" || resubmittable);
      action.replaceChildren(...offered.map(([value, label]) => new Option(label, value)));
      action.value = offered.some(([value]) => value === selected) ? selected : offered[0][0];
    }

    // The lines the API queues for a change.
    function routesSent(change) {
      if (change.action === "ACTIVATE" || change.action === "REDELIVER") return slot.routes.length;
      const releaseID = change.release_id || slot.active_release_id;
      return slot.routes.filter(route => !inEffect(route.latest_submission, releaseID)).length;
    }

    function sync() {
      const keeping = keepsRelease(action.value);
      releaseField.hidden = keeping;
      redelivery.hidden = action.value !== "REDELIVER";
      if (redelivery.hidden) action.removeAttribute("aria-describedby");
      else action.setAttribute("aria-describedby", redelivery.id);
      reason.required = action.value !== "ACTIVATE";
      release.disabled = working || keeping || releases.length === 0;
      const chosen = keeping ? Boolean(slot?.active_release_id) : release.value && release.value !== slot?.active_release_id;
      apply.disabled = working || !slot || Boolean(slot.paused) || !chosen;
      refresh.disabled = working;
    }

    function show() {
      offerActions();
      about.replaceChildren(facts([
        ["汇总", badge(slot.route_summary, summaries[slot.route_summary] || slot.route_summary)],
        ["当前 Release", slot.active_release_id ? versionOf(slot.active_release_id) : "无"],
        ["槽位代数", String(slot.generation)],
        ["Fabric 记的池代次", String(target.gateway_generation)],
        ["暂停", slot.paused ? badge("PAUSED", pauses[slot.paused] || slot.paused) : "否"],
        ["提交阻断", slot.blocked ? badge("BLOCKED", blockWords("GATEWAY_ROUTE").state) : "无"],
        ["目标引用", node("code", target.gateway_target_ref)],
      ], "facts compact"));
      table.setRows(slot.routes);
      ownerTools.replaceChildren();
      if (!owner) return;
      if (slot.paused) {
        const generation = node("input");
        generation.type = "number";
        generation.min = "0";
        generation.required = true;
        const why = node("input");
        why.required = true;
        why.maxLength = 500;
        const resume = node("button", "恢复目标", "secondary");
        resume.type = "submit";
        const form = node("form", "", "form operation-form");
        form.append(field("网关确认的代次", generation, "gateway-resume-generation" + suffix), field("理由", why, "gateway-resume-reason" + suffix), resume);
        form.onsubmit = event => {
          event.preventDefault();
          run(async () => {
            target = await api(targetPath + "/resumption", { signal, data: { gateway_generation: Number(generation.value), reason: why.value.trim() } });
            await read();
            note("已按代次 " + target.gateway_generation + " 恢复目标。");
          });
        };
        ownerTools.append(node("h5", "恢复目标"), node("p", "向网关负责人核实池当前的代次后填写；之后 Worker 按这个代次重新生成被拒的那一条。", "hint"), form);
      }
      const details = node("details");
      details.append(node("summary", "更新路由表（配置版本 " + target.configuration_version + "）"), poolBaseForm({
        title: "更新配置", existing: target, signal,
        submit: async parsed => {
          target = await api(targetPath + "/configuration", {
            signal, method: "PUT", data: { expected_configuration_version: target.configuration_version, configuration: parsed.configuration },
          });
          await read();
          note("配置已更新为版本 " + target.configuration_version + "。被拒收的路由可以重提。");
        },
      }));
      ownerTools.append(details);
    }

    async function read() {
      const [answered, loaded] = await Promise.all([api(slotPath, { signal }), loadTables()]);
      if (!table) {
        table = routeTable(loaded, { caption: targetName(target) + "的路由", versionOf });
        routes.replaceChildren(table.element);
      }
      slot = answered;
      slotsByTarget.set(target.gateway_route_target_id, slot);
      reportSlots();
      show();
      sync();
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

    operationForm.onsubmit = event => {
      event.preventDefault();
      if (apply.disabled) return;
      run(async () => {
        const change = { action: action.value, expected_generation: slot.generation };
        if (!keepsRelease(change.action)) change.release_id = release.value;
        if (reason.value.trim()) change.reason = reason.value.trim();
        if (change.action !== "ACTIVATE" && !change.reason) {
          note("请填写恢复、重提或重新下发的理由。", true);
          return;
        }
        const verb = actions[change.action];
        if (!(await confirmChange("确认" + verb, [
          ["产品", productName], ["网关路由目标", targetName(target)], ["API 资产", asset.display_name],
          ["Release", versionOf(change.release_id || slot.active_release_id)], ["预期槽位代数", String(change.expected_generation)],
          ["路由", routesSent(change) + " 条，由 Worker 逐条提交给网关"],
        ], "确认" + verb, signal))) return;
        const path = slotPath + "/operations";
        const request = path + JSON.stringify(change);
        if (pending?.request !== request) pending = { request, key: crypto.randomUUID() };
        try {
          await api(path, { signal, data: change, idempotencyKey: pending.key });
        } catch (error) {
          if (error.status !== 412) throw error;
          pending = undefined;
          await read();
          note("槽位已被更新，已刷新当前代数。请核对后重新提交。", true);
          return;
        }
        pending = undefined;
        reason.value = "";
        await read();
        note(verb + "已记录，路由已排队，Worker 会逐条提交。点刷新查看网关的状态。");
      });
    };
    refresh.onclick = () => run(async () => {
      target = await api(targetPath, { signal });
      releases = await list(root + "/assets/" + segment(asset.api_asset_id) + "/releases", signal);
      fill(release, [...releases].reverse(), "release_id", describe, "请选择 Release");
      await read();
      note("");
    });
    action.onchange = sync;
    release.onchange = sync;
    offerActions();
    const refill = () => {
      const chosen = release.value;
      fill(release, [...releases].reverse(), "release_id", describe, "请选择 Release");
      if (releases.some(item => item.release_id === chosen)) release.value = chosen;
      table?.refresh();
      sync();
    };
    refills.push(refill);
    refill();
    run(read);
    return box;
  }

  async function start() {
    try {
      const targets = (await list(root + "/gateway-route-targets", signal)).filter(item => item.api_asset_id === asset.api_asset_id);
      if (!known) releases = await list(root + "/assets/" + segment(asset.api_asset_id) + "/releases", signal);
      if (signal.aborted) return;
      targetsRead = targets;
      for (const target of targets) boxes.append(targetPanel(target));
      slotsListed = true;
      reportSlots();
      message.className = "empty";
      message.textContent = targets.length ? "" : "这个外部提供方 API 还没有网关路由目标。";
      if (owner && targets.length === 0) {
        const details = node("details");
        details.append(node("summary", "登记网关路由目标"), poolBaseForm({
          title: "登记", signal,
          submit: async (parsed, given) => {
            if (parsed.provider !== asset.provider_id) throw new Error("pool-base 的提供方是 " + parsed.provider + "，资产的是 " + asset.provider_id + "。");
            const target = await api(root + "/gateway-route-targets", {
              signal, data: {
                api_asset_id: asset.api_asset_id, gateway_key: given.key, gateway_pool: parsed.pool, gateway_environment: parsed.environment,
                environment: given.environment, provider_id: parsed.provider, gateway_generation: given.generation, configuration: parsed.configuration,
              },
            });
            details.remove();
            message.textContent = "";
            targetsRead = [...targetsRead, target];
            boxes.append(targetPanel(target));
          },
        }));
        element.append(details);
      }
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
      for (const refill of refills) refill();
    },
  };
}
