// A publication under way, from the click until the gateway was read to hold
// every route or not. It has no page of its own: whoever shows it subscribes,
// and it goes on when nobody does. The retry key stays with the request, so
// that asking again after a lost answer changes nothing twice; the gateway is
// read every second for half a minute and then every five, and not at all
// while the page is not looked at.
import { blockWords, servedByHand, unreadableVersion } from "./board-model.js";
import { closuresOf } from "./ingress-model.js";
import { inEffect, outcomeUnknown, refusalWords, retryKey, routeProgress, setProgress, stillMoving, undecidedNext } from "./publish.js";

// The one step of an ingress: its routes are put in place together.
function setStep(gateway, latest, run, progress, served) {
  const withdrawal = run.data.action === "WITHDRAW";
  const count = latest?.operation_count ?? gateway.count;
  const title = withdrawal ? "撤下" + gateway.name + "：这个应用开放的接口全部关掉"
    : "更新" + gateway.name + "：" + (count ? count + " 个接口" : "全部接口") + "一次换完";
  return {
    kind: "route", title, state: progress?.state || "waiting", label: progress?.label || "等待",
    reason: progress?.state === "failed" ? progress.reason + served : "", said: progress?.said || "",
  };
}

// stillServed says what callers get after a set that did not take.
function stillServed(slot, run) {
  const before = slot.in_effect_release_id;
  if (before) {
    const version = run.versionOf(before);
    return "外面用的还是" + (version === unreadableVersion ? "原来的版本" : " " + version) + "，没有变化。";
  }
  return servedByHand(slot) ? "外面用的还是网关上手写的路由，没有变化。" : "外面和之前一样，没有变化。";
}

const stopsAtCheck = ["RELEASE_BLOCKED", "WAIVER_REQUIRED", "RELEASE_CHECK_INCOMPLETE"];

export function createRunner({
  api, delay = (work, wait) => setTimeout(work, wait), cancel = timer => clearTimeout(timer),
  now = () => performance.now(), hidden = () => document.hidden, newKey,
  // blocked says what blocks stand in the way of a run, one line a place, in
  // the words the board refuses with.
  blocked = async () => [],
}) {
  const pending = new Map();
  const runs = new Set();
  const listeners = new Set();
  const changed = run => {
    run.watchers.forEach(listener => listener(run));
    listeners.forEach(listener => listener(run));
  };

  // send sends one request under a key kept for as long as the request is the
  // same.
  async function send(path, data) {
    const kept = retryKey(pending.get(path), path, data, newKey);
    pending.set(path, kept);
    try {
      const answer = await api(path, { data, idempotencyKey: kept.key });
      pending.delete(path);
      return answer;
    } catch (error) {
      if (!outcomeUnknown(error) && error.status !== 401) pending.delete(path);
      throw error;
    }
  }

  function step(run, id, value) {
    const found = run.steps.find(item => item.id === id);
    if (found) Object.assign(found, value);
    else run.steps.push({ id, ...value });
  }

  function set(run, state, title, text = "") {
    run.state = state;
    run.title = title;
    run.text = text;
    changed(run);
    if (state !== "sending" && state !== "watching") run.settle(state);
  }

  function routeSteps(run, gateway, routes, progress) {
    if (gateway.kind === "ingress") return step(run, gateway.target_id + "/set", setStep(gateway, undefined, run));
    routes.forEach((route, index) => {
      const item = progress?.[index];
      const named = gateway.names?.get(route.method + " " + route.operation_id);
      const old = route.in_effect_release_id && run.versionOf(route.in_effect_release_id);
      const serving = item?.state === "failed"
        ? old ? "现在还在用" + (old === unreadableVersion ? "原来" : "版本 " + old + " ") + "的内容。" : "它现在在网关上还没有生效过。"
        : "";
      step(run, gateway.target_id + "/" + route.line, {
        kind: "route", title: gateway.name + "：" + (named?.summary || route.operation_id), method: route.method,
        sub: named?.path || gateway.paths?.get(route.line) || route.operation_id,
        state: item?.state || "waiting", label: item?.label || "等待",
        reason: item?.reason ? item.reason + serving : "", said: item?.said || "",
      });
    });
  }

  // The names of the routes may be read after the steps were drawn, and where
  // the answer is lost nothing else would draw them again.
  function nameSteps(run) {
    for (const gateway of run.gateways.filter(one => one.kind !== "ingress")) {
      gateway.names?.ready?.then(() => {
        for (const route of gateway.routes) {
          const found = run.steps.find(item => item.id === gateway.target_id + "/" + route.line);
          const named = gateway.names.get(route.method + " " + route.operation_id);
          if (!found || !named) continue;
          found.title = gateway.name + "：" + (named.summary || route.operation_id);
          found.sub = named.path || found.sub;
        }
        changed(run);
      });
    }
  }

  function create(fields) {
    const run = {
      steps: [], watchers: new Set(), state: "sending", title: "", text: "", versionOf: id => id, started: now(),
      ...fields,
    };
    run.settled = new Promise(resolve => { run.settle = resolve; });
    run.subscribe = listener => {
      run.watchers.add(listener);
      return () => run.watchers.delete(listener);
    };
    run.busy = () => ["sending", "watching"].includes(run.state);
    run.stop = () => {
      cancel(run.timer);
      run.ended = true;
      runs.delete(run);
      changed(run);
    };
    // A later run of the same asset and destination takes the place of this one.
    for (const other of runs) {
      if (!other.busy() && other.targets.some(a => run.targets.some(b => a === b)) && other.assetID === run.assetID) runs.delete(other);
    }
    runs.add(run);
    return run;
  }

  // publish sends publishContract or publishRelease and follows the routes.
  // spec: {productID, assetID, name, path, data, version, targets (target ids),
  // gateways: [{target_id, name, path, routes, names, paths}], portal, checks}
  function publish(spec) {
    const run = create(spec);
    const words = "版本 " + run.version;
    const first = (state, label) => {
      if (run.checks) {
        step(run, "check", { title: "检查契约", state, label });
        step(run, "version", { title: "生成版本 " + run.data.version, state, label });
      }
      if (run.portal) step(run, "portal", { title: "更新文档门户", state, label });
    };
    run.again = async () => {
      run.settled = new Promise(resolve => { run.settle = resolve; });
      first("running", "进行中");
      for (const gateway of run.gateways) routeSteps(run, gateway, gateway.routes);
      nameSteps(run);
      set(run, "sending", "正在发布" + words, "正在等服务器答复。可以关掉这里，发布会继续。");
      let result;
      try {
        result = await send(run.path, run.data);
      } catch (error) {
        run.error = error;
        if (error.status === 401) {
          first("waiting", "未确认");
          set(run, "unknown", "登录已失效", "重新登录后点「查看结果」。还不知道上一次请求有没有成功。");
        } else if (outcomeUnknown(error)) {
          first("waiting", "未确认");
          set(run, "unknown", "还不知道有没有成功", "没有收到服务器的答复。点「查看结果」会原样再问一次，不会重复发布。");
        } else if (error.status === 412) {
          nothingDone(run);
          set(run, "stale", "在你之前有人改过发布内容", "已经重新读取。请核对现状后再点一次。");
        } else {
          await refused(run, error);
        }
        return run.state;
      }
      run.release = result.release;
      run.version = result.release.version;
      const before = run.versionOf;
      run.versionOf = id => id === result.release.release_id ? result.release.version : before(id);
      if (run.checks) {
        step(run, "check", { title: "检查契约", state: "done", label: "通过" });
        step(run, "version", { title: "生成版本 " + run.version, state: "done", label: "完成" });
      }
      if (run.portal) step(run, "portal", { title: "更新文档门户", state: "done", label: "完成" });
      if (!run.gateways.length) {
        set(run, "done", "版本 " + run.version + " 已生效", "");
        return run.state;
      }
      run.releaseID = result.release.release_id;
      run.operations = new Set(result.destinations.filter(item => item.kind !== "PORTAL").map(item => item.operation.operation_id));
      watch(run);
      return run.state;
    };
    run.again();
    return run;
  }

  // nothingDone marks the steps of a publication that changed nothing. The
  // route lines say nothing more once nothing was sent.
  function nothingDone(run) {
    const skip = (id, title) => step(run, id, { title, state: "skipped", label: "没有做" });
    if (run.checks) {
      if (run.refusal?.stopped) step(run, "check", { title: "检查契约", state: "failed", label: "没有通过" });
      else run.steps = run.steps.filter(item => item.id !== "check");
      skip("version", "生成版本 " + run.data.version);
    }
    if (run.portal) skip("portal", "更新文档门户");
    run.steps = run.steps.filter(item => item.kind !== "route");
  }

  // refusal is refusalWords, with a block named where it stands: the server
  // answers the same code for every kind of block.
  async function refusal(run, code, version = "") {
    const words = refusalWords(code, { version });
    const lines = code === "PUBLICATION_BLOCKED" ? await blocked(run).catch(() => []) : [];
    return lines.length ? { ...words, title: "有去向现在不接受发布", text: lines.join("。") + "。" } : words;
  }

  async function refused(run, error) {
    const words = await refusal(run, error.code, run.data.version || run.version);
    run.refusal = { ...words, code: error.code, stopped: stopsAtCheck.includes(error.code), checkRunID: error.checkRunID, message: error.message,
      problems: error.problems || [], problemCount: error.problemCount || 0 };
    nothingDone(run);
    set(run, "refused", words.title, words.text + "网关和文档门户都没有任何变化。");
  }

  // operate sends one operation on a slot: REDELIVER is then followed route by
  // route, WITHDRAW and RESTORE are done once answered.
  // spec: {productID, assetID, name, targets, path (of the slot), data,
  // version, releaseID, gateways, label}
  function operate(spec) {
    const run = create({ gateways: [], ...spec });
    const operations = run.path + "/operations";
    run.again = async () => {
      run.settled = new Promise(resolve => { run.settle = resolve; });
      step(run, "request", { title: "提交" + run.label, state: "running", label: "进行中" });
      for (const gateway of run.gateways) routeSteps(run, gateway, gateway.routes);
      nameSteps(run);
      set(run, "sending", "正在" + run.label, "正在等服务器答复。");
      let answer;
      try {
        answer = await send(operations, run.data);
      } catch (error) {
        run.error = error;
        if (outcomeUnknown(error) || error.status === 401) {
          step(run, "request", { title: "提交" + run.label, state: "waiting", label: "未确认" });
          set(run, "unknown", "还不知道有没有成功", "没有收到服务器的答复。点「查看结果」会原样再问一次，不会重复提交。");
        } else if (error.status === 412) {
          step(run, "request", { title: "提交" + run.label, state: "skipped", label: "没有做" });
          run.steps = run.steps.filter(item => item.kind !== "route");
          set(run, "stale", "在你之前有人改过发布内容", "已经重新读取。请核对现状后再点一次。");
        } else {
          step(run, "request", { title: "提交" + run.label, state: "failed", label: "没有提交" });
          run.steps = run.steps.filter(item => item.kind !== "route");
          const words = await refusal(run, error.code);
          run.refusal = { ...words, code: error.code, message: error.message, problems: error.problems || [],
            problemCount: error.problemCount || 0 };
          set(run, "refused", words.known ? words.title : "服务器没有接受", words.known ? words.text : error.message);
        }
        return run.state;
      }
      step(run, "request", { title: "提交" + run.label, state: "done", label: "完成" });
      if (!run.gateways.length) {
        set(run, "done", run.label + "已完成");
        return run.state;
      }
      // Routes a resubmission leaves alone keep the operation that sent them.
      const kept = run.data.action === "RESUBMIT" ? run.gateways.flatMap(gateway => gateway.routes || [])
        .filter(route => inEffect(route.latest_submission, run.releaseID)).map(route => route.latest_submission.operation_id) : [];
      run.operations = new Set([answer.operation_id, ...kept]);
      watch(run);
      return run.state;
    };
    run.again();
    return run;
  }

  const movingTitle = run => run.data.action === "WITHDRAW" ? "正在撤下"
    : (run.label === "重新下发" ? "正在重新下发版本 " : run.gateways.some(one => one.kind === "ingress") ? "正在换上版本 "
      : "正在发布版本 ") + run.version;

  // watch reads the gateway slots until no route is moving.
  function watch(run) {
    cancel(run.timer);
    run.state = "watching";
    let due = 0;
    let watched = true;
    const since = now();
    const next = () => {
      if (!run.ended) run.timer = delay(tick, 250);
    };
    const tick = async () => {
      if (run.ended || run.state !== "watching") return;
      if (hidden()) {
        watched = false;
        due = 0;
        return next();
      }
      if (now() < due) return next();
      let slots;
      try {
        slots = await Promise.all(run.gateways.map(gateway => api(gateway.path, {})));
      } catch (error) {
        due = now() + (now() - since < 30000 ? 1000 : 5000);
        if (!outcomeUnknown(error)) {
          set(run, "unreadable", "读不到网关的进度", "已经提交成功，网关会继续处理。" + error.message);
          return;
        }
        set(run, "watching", "暂时读不到网关的进度", "已经提交成功，离开页面也没关系。这里会继续尝试。");
        return next();
      }
      if (run.ended) return;
      due = now() + (now() - since < 30000 ? 1000 : 5000);
      if (!read(run, slots, watched)) next();
    };
    set(run, "watching", movingTitle(run), "已经提交，网关会继续处理。");
    tick();
  }

  // readSet is read for the one set of an ingress.
  function readSet(run, slot, watched) {
    const [gateway] = run.gateways;
    const withdrawal = run.data.action === "WITHDRAW";
    const latest = slot.latest_submission;
    const progress = setProgress(latest, run.operations, run.releaseID, Boolean(slot.paused));
    step(run, gateway.target_id + "/set", setStep(gateway, progress.state === "replaced" ? undefined : latest, run, progress, ""));
    gateway.slot = slot;
    run.problems = [];
    run.problemCount = 0;
    if (progress.state === "replaced" || !withdrawal && slot.active_release_id !== run.releaseID) {
      set(run, "replaced", "之后又有人改了网关上的内容", "这里不再跟踪这一次，以发布板上现在的情况为准。");
      return true;
    }
    if (progress.state === "undecided") {
      set(run, "undecided", "网关还没有定论", undecidedNext + (slot.paused ? "定下来之前，这个入口暂停发布。" : "") +
        (run.portal ? "文档门户已经更新到版本 " + run.version + "。" : ""));
      return true;
    }
    if (stillMoving(progress)) {
      set(run, "watching", movingTitle(run), "已经提交，可以关掉这里，网关会继续处理。通常不到半分钟。" + (run.portal ? "文档门户已经更新。" : ""));
      return false;
    }
    const took = watched ? "用时约 " + Math.max(1, Math.round((now() - run.started) / 1000)) + " 秒。" : "";
    if (progress.state === "done") {
      if (withdrawal) set(run, "done", "已撤下", "这个应用的地址现在全部是 404，直到重新发布。" + took);
      else {
        set(run, "done", run.label === "重新下发" ? "网关已重新生成版本 " + run.version : "版本 " + run.version + " 已生效",
          latest.operation_count + " 个接口一次换完。" + took);
      }
      return true;
    }
    run.problems = latest?.problems || [];
    run.problemCount = latest?.problem_count || 0;
    run.halted = Boolean(slot.paused) || slot.blocked && !withdrawal;
    run.closures = closuresOf(run.problems);
    // The same set would be refused again for routes nobody agreed to.
    run.retryable = run.halted || run.closures.length ? 0 : 1;
    // A set the gateway refused is refused again until what it names is put
    // right.
    run.refusedSet = latest?.status === "REJECTED";
    const halt = slot.paused ? "网关发布已暂停，需要产品负责人核对并恢复。" : run.halted ? blockWords("GATEWAY_INGRESS").refusal + "。" : "";
    set(run, "failed", withdrawal ? "没有撤下" : "网关没有换上版本 " + run.version,
      stillServed(slot, run) + (run.portal ? "文档门户已经更新到版本 " + run.version + "。" : "") + halt);
    return true;
  }

  // read says whether nothing is left to wait for.
  function read(run, slots, watched) {
    if (run.gateways[0].kind === "ingress") return readSet(run, slots[0], watched);
    let done = 0;
    let failed = 0;
    let moving = 0;
    let replaced = false;
    let halt = "";
    slots.forEach((slot, index) => {
      const gateway = run.gateways[index];
      const halted = Boolean(slot.paused);
      const progress = slot.routes.map(route => routeProgress(route, run.operations, run.releaseID, halted));
      routeSteps(run, gateway, slot.routes, progress);
      gateway.slot = slot;
      done += progress.filter(item => item.state === "done").length;
      failed += progress.filter(item => item.state === "failed").length;
      moving += progress.filter(stillMoving).length;
      replaced ||= slot.active_release_id !== run.releaseID || progress.some(item => item.state === "replaced");
      if (slot.blocked) halt = blockWords("GATEWAY_ROUTE").refusal + "。";
      else if (slot.paused) halt = "网关发布已暂停，需要产品负责人核对并恢复。";
    });
    run.done = done;
    run.total = done + failed + moving;
    const redelivery = run.label === "重新下发";
    if (replaced) {
      set(run, "replaced", "之后又有人改了网关上的内容", "这里不再跟踪这一次，以发布板上现在的情况为准。");
      return true;
    }
    if (moving) {
      set(run, "watching", (redelivery ? "正在重新下发版本 " : "正在发布版本 ") + run.version,
        "已经提交，可以关掉这里，网关会继续处理。通常不到半分钟。" + (run.portal ? "文档门户已经更新。" : ""));
      return false;
    }
    const took = watched ? "用时约 " + Math.max(1, Math.round((now() - run.started) / 1000)) + " 秒。" : "";
    if (!failed) {
      set(run, "done", redelivery ? "网关已重新生成版本 " + run.version : "版本 " + run.version + " 已生效",
        done + " 条路由全部" + (redelivery ? "重新生效。" : "生效。") + took);
      return true;
    }
    run.halted = Boolean(halt);
    run.retryable = halt ? 0 : run.gateways.reduce((sum, gateway) =>
      sum + gateway.slot.routes.filter(route => !inEffect(route.latest_submission, run.releaseID)).length, 0) || failed;
    set(run, "failed", done + " 条路由已更新，" + failed + " 条没有",
      (run.portal ? "文档门户已经更新到版本 " + run.version + "。" : "") + (halt || "原因和现状见下面各条。"));
    return true;
  }

  // retryData is the operation that tries a gateway again, or nothing where
  // all of it took.
  function retryData(run, gateway) {
    const expected_generation = gateway.slot.generation;
    if (gateway.kind === "ingress") {
      if (run.data.action === "WITHDRAW") return { action: "WITHDRAW", expected_generation, reason: run.data.reason };
      // What was agreed to close goes with the set again: until the first one
      // takes effect the gateway still asks.
      const agreed = run.data.acknowledged_closures ||
        run.data.destinations?.find(item => item.target_id === gateway.target_id)?.acknowledged_closures;
      return { action: "RESUBMIT", expected_generation, reason: "重试没有换上的路由", ...agreed ? { acknowledged_closures: agreed } : {} };
    }
    const count = gateway.slot.routes.filter(route => !inEffect(route.latest_submission, run.releaseID)).length;
    return count ? { action: "RESUBMIT", expected_generation, reason: "重试 " + count + " 条没有生效的路由" } : null;
  }

  // retry hands the routes not in effect to the gateway again (RESUBMIT).
  async function retry(run) {
    run.settled = new Promise(resolve => { run.settle = resolve; });
    set(run, "sending", run.gateways[0].kind === "ingress" ? "正在重试" : "正在重试没生效的路由");
    for (const gateway of run.gateways) {
      const data = retryData(run, gateway);
      if (!data) continue;
      try {
        const operation = await send(gateway.path + "/operations", data);
        run.operations.add(operation.operation_id);
      } catch (error) {
        if (outcomeUnknown(error)) {
          run.refusedSet = false;
          set(run, "failed", "还不知道重试有没有提交成功", "再点一次「重试」会原样再问一次，不会重复提交。");
        } else if (error.status === 412) {
          run.retryable = 0;
          set(run, "stale", "在你之前有人改过网关上的内容", "请核对现状。");
        } else {
          const words = await refusal(run, error.code);
          run.retryable = 0;
          set(run, "failed", "没有重试：" + words.title, words.text);
        }
        return run.state;
      }
    }
    run.started = now();
    watch(run);
    return run.state;
  }

  return {
    publish, operate, retry, watch,
    all: () => [...runs],
    // The run of an asset on a destination, if there is one.
    at: (assetID, targetID) => [...runs].findLast(run => run.assetID === assetID && run.targets.includes(targetID)),
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
