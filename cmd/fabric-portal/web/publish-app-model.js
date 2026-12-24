// What publishing an application decides without a page (ADR-0015): which
// applications there are, which one a file is of, what the page says of them,
// and the steps done between choosing and publishing. Tested by
// testdata/publish_app_test.mjs.
import { environmentName } from "./board-model.js";
import { addressOf } from "./ingress-model.js";

// --- applications -----------------------------------------------------------

// covers is the rule the server admits paths by (testdata/prefix_cases.json).
export function covers(prefixes, path) {
  const bare = path.replace(/\/$/, "");
  return prefixes.some(prefix => prefix === "/" || bare === prefix || bare.startsWith(prefix + "/"));
}

const registration = backend => JSON.stringify([backend.backend_key, backend.public_hostname, backend.backend_service_ref,
  backend.path_prefixes, backend.methods, backend.handwritten_routes.map(route => [route.path, route.methods])]);

// applicationsOf lists the applications of the ingress targets: those
// registered, and those the gateway was read to open that are not yet. scope
// is what the gateway opens to it now.
export function applicationsOf(targets) {
  return targets.flatMap(target => {
    const read = target.gateway_reading?.description?.backends || [];
    const fresh = new Map(read.map(backend => [backend.backend_key, backend]));
    const entry = (key, registered) => {
      const now = fresh.get(key);
      return {
        id: target.ingress_target_id + "/" + key, key, target, productID: target.product_id,
        environment: target.environment, address: addressOf(target.public_base_url, key),
        scope: now || registered, assetID: registered?.api_asset_id || "",
        state: !registered ? "new" : registered.api_asset_id ? "bound" : "unbound",
        needsUpdate: Boolean(now) && (!registered || registration(now) !== registration(registered)),
        closed: Boolean(read.length) && !now,
      };
    };
    const registered = new Set(target.backends.map(backend => backend.backend_key));
    return [
      ...target.backends.map(backend => entry(backend.backend_key, backend)),
      ...read.filter(backend => !registered.has(backend.backend_key)).map(backend => entry(backend.backend_key)),
    ];
  });
}

export const stateWords = { new: "网关上新开放", unbound: "还没有接上", bound: "已接上" };

const readingFailures = {
  UNSUPPORTED: "这个网关还不支持自动读取应用",
  UNREACHABLE: "现在读不到网关",
  INVALID: "网关给的内容读不懂",
};

// readingWords says why the list of a target may be behind the gateway, or "".
export function readingWords(target) {
  const failure = target.gateway_reading?.failure;
  if (!failure) return "";
  return environmentName(target.environment) + "入口：" + (readingFailures[failure.reason] || "没有读到网关的内容") +
    "，下面是" + (target.gateway_reading.description ? "上次读到的和登记的内容。" : "登记的内容。");
}

// rightsFor says what keeps the caller from publishing an application, or "".
// Only an owner of the product sets one up; one that is connected takes an
// author of its workspace.
export function rightsFor(entry, { owner, author }) {
  if (owner) return "";
  if (entry.state !== "bound") return "接上新应用要产品负责人来做，请找这个产品的负责人。";
  return author ? "" : "导入契约要由契约作者来做，请找这个 API 所在工作区的负责人或产品负责人。";
}

// --- the file ---------------------------------------------------------------

const words = text => " " + text.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, " ").trim() + " ";

// guess picks the application a file is of, with what it goes by, or null
// where that is not plain. candidates carry name, the name of their API.
export function guess(candidates, { title = "", filename = "", paths = [] }) {
  if (!paths.length) return null;
  const stem = filename.replace(/\.(ya?ml|json)$/i, "");
  const scored = candidates.map(entry => {
    const inside = paths.filter(path => covers(entry.scope.path_prefixes, path)).length;
    const called = [entry.key, entry.name].filter(Boolean).map(words);
    const where = called.some(name => words(title).includes(name)) ? "文件标题"
      : called.some(name => words(stem).includes(name)) ? "文件名" : "";
    // A scope of everything says nothing of whose file it is.
    const narrow = !entry.scope.path_prefixes.includes("/");
    return { entry, inside, share: inside / paths.length, where, narrow };
  });
  const near = scored.filter(item => item.share >= 0.5);
  const named = near.filter(item => item.where);
  let found = named.length === 1 ? named[0] : null;
  if (!found && !named.length) {
    const matching = near.filter(item => item.narrow && item.share >= 0.9);
    if (matching.length === 1 && near.every(item => item === matching[0] || !item.narrow)) found = matching[0];
  }
  if (!found) return null;
  const share = paths.length + " 个接口里有 " + found.inside + " 个在它的开放范围内";
  return { entry: found.entry, why: (found.where ? found.where + "里有「" + found.entry.key + "」，" : "") + share };
}

// mismatch warns where most of the file lies outside what the application
// opens.
export function mismatch(entry, operations) {
  const outside = operations.filter(item => item.why === "OUTSIDE_PATHS").length;
  return outside * 2 > operations.length
    ? "这个文件和应用 " + entry.key + " 对不上：" + operations.length + " 个接口里有 " + outside + " 个在它的开放范围之外。"
    : "";
}

export const whyWords = {
  OUTSIDE_PATHS: "不在开放的路径下",
  OUTSIDE_METHODS: "这个方法没有开放",
  INTERNAL: "看起来是内部接口",
  CHOSEN: "你选了不发布",
};

export const operationKey = item => item.method + " " + item.path;

export function countWords(operations) {
  const published = operations.filter(item => item.published).length;
  return "读到 " + operations.length + " 个接口：会发布 " + published + " 个，不发布 " + (operations.length - published) + " 个";
}

// choose records that a person took an operation out or put it back. Putting
// back an internal one has to be said; any other comes back by not being left
// out.
export function choose(choices, operation, publish) {
  const key = operationKey(operation);
  const without = list => list.filter(item => operationKey(item) !== key);
  const named = { method: operation.method, path: operation.path };
  const leaveOut = without(choices.leave_out);
  const keep = without(choices.keep);
  if (!publish) leaveOut.push(named);
  else if (operation.why === "INTERNAL") keep.push(named);
  else if (choices.keep.length !== keep.length) keep.push(named);
  return { leave_out: leaveOut, keep };
}

export const nameFrom = (title, key) => (title || "").trim().slice(0, 120) || key;

// --- the steps between the two pages ----------------------------------------

const roles = ["workspace_maintainer", "internal_author", "internal_publisher"];
const segment = encodeURIComponent;
const productPath = id => "/v1/products/" + segment(id);
const targetPath = entry => productPath(entry.productID) + "/ingress-targets/" + segment(entry.target.ingress_target_id);
const keyOf = entry => entry.key.replace(/-+$/, "");

// stepsOf are the steps a publication of the entry may take, in order. What is
// there already is found when the step runs, and skipped.
export function stepsOf(entry, { owner }) {
  const fresh = entry.state !== "bound";
  // Reached from an API's own cell, the API is there and only has to be joined.
  const unregistered = fresh && !entry.assetID;
  return [
    entry.needsUpdate && owner && { id: "update", title: "更新网关入口的登记" },
    unregistered && { id: "workspace", title: "建工作区" },
    owner && !entry.hasRoles && { id: "roles", title: "给你维护人、作者、发布人三个角色" },
    unregistered && { id: "asset", title: "登记 API" },
    fresh && { id: "bind", title: "接上应用" },
    { id: "import", title: "导入契约" },
    { id: "check", title: "检查契约" },
  ].filter(Boolean);
}

export function stepsWords(entry, { owner }) {
  const made = stepsOf(entry, { owner }).filter(step => step.id !== "check").map(step => step.title);
  return "接下来替你做完：" + made.join("、") + "。做过的会跳过；在第 2 步确认发布之前，网关上什么都不变。";
}

const nextOf = error => error.status === 401 ? "重新登录后点「接着做」。"
  : error.status === 403 ? "你没有做这一步的权限，请找产品负责人。"
    : error.status === 412 || error.status === 409 ? "别人刚改过，点「接着做」重新读取。"
      : "处理好以后点「接着做」，做完的步骤不会重做。";

// Stopped is what a step says it cannot do, and what to do about it.
export class Stopped extends Error {
  constructor(message, next) {
    super(message);
    this.next = next;
  }
}

// runSteps does the steps one after another and stops at the first that fails.
// context: {api, list, entry, owner, principal, name, upload, publicBase,
// baseline(revisionID)}. heard(step, state, note, next) hears the progress.
// It answers {assetID, revisionID, created} or null.
export async function runSteps(context, heard) {
  const { api, list, entry, owner, principal, name, upload } = context;
  const product = productPath(entry.productID);
  const key = keyOf(entry);
  const made = { assetID: entry.assetID, workspaceID: "", revisionID: "" };
  const assetPath = () => product + "/assets/" + segment(made.assetID);
  const readTarget = () => api(targetPath(entry));
  const backendOf = target => target.backends.find(backend => backend.backend_key === entry.key);

  // A change made on a version somebody else moved is read and made again, once.
  async function fresh(change) {
    try {
      return await change();
    } catch (error) {
      if (error.status !== 412) throw error;
      return change();
    }
  }
  async function findAsset() {
    const assets = await list(product + "/assets");
    const found = assets.find(item => made.assetID ? item.api_asset_id === made.assetID : item.asset_key === key);
    if (!found) return null;
    if (found.origin === "EXTERNAL_PROVIDER" || found.api_kind !== "HTTP") {
      throw new Stopped("产品里已经有一个叫 " + key + " 的 API，但它不是自有的 HTTP API。", "请产品负责人处理那个 API 以后再来。");
    }
    if (found.lifecycle === "RETIRED") throw new Stopped("API " + found.display_name + " 已经下线。", "在发布板的「已下线」里恢复它以后点「接着做」。");
    made.assetID = found.api_asset_id;
    made.workspaceID = found.workspace_id;
    return found;
  }

  const does = {
    async update() {
      return fresh(async () => {
        const target = await readTarget();
        const description = target.gateway_reading?.description || context.description;
        const now = description.backends.find(backend => backend.backend_key === entry.key);
        const before = backendOf(target);
        if (!now || before && registration(before) === registration(now)) return "已经是新的";
        await api(targetPath(entry) + "/configuration", { method: "PUT", data: {
          expected_version: target.configuration_version, description,
          ...target.public_base_url ? { public_base_url: target.public_base_url } : {},
        } });
        return "";
      });
    },
    async workspace() {
      if (await findAsset()) return "这个 API 已经有工作区";
      const find = async () => (await list(product + "/workspaces")).find(item => item.workspace_key === key);
      let workspace = await find();
      let note = "已经建过";
      if (!workspace) {
        try {
          workspace = await api(product + "/workspaces", { data: { workspace_key: key, display_name: name } });
          note = "";
        } catch (error) {
          if (error.status !== 409) throw error;
          workspace = await find();
          if (!workspace) throw error;
        }
      }
      made.workspaceID = workspace.workspace_id;
      return note;
    },
    async roles() {
      if (!made.workspaceID) await findAsset();
      const path = product + "/workspaces/" + segment(made.workspaceID) + "/memberships";
      const held = new Set((await list(path)).filter(item => item.member.issuer === principal.issuer &&
        item.member.subject === principal.subject).map(item => item.role));
      const missing = roles.filter(role => !held.has(role));
      for (const role of missing) {
        try {
          await api(path, { data: { member: principal, role } });
        } catch (error) {
          if (error.code !== "MEMBERSHIP_EXISTS") throw error;
        }
      }
      return missing.length ? "" : "你已经有了";
    },
    async asset() {
      if (await findAsset()) return "已经登记过";
      try {
        const asset = await api(product + "/assets", { data: {
          workspace_id: made.workspaceID, asset_key: key, display_name: name, domain_key: key, api_kind: "HTTP",
        } });
        made.assetID = asset.api_asset_id;
      } catch (error) {
        if (error.status !== 409 || !await findAsset()) throw error;
      }
      return "";
    },
    async bind() {
      return fresh(async () => {
        const target = await readTarget();
        const backend = backendOf(target);
        if (!backend) throw new Stopped("登记的网关入口里还没有应用 " + entry.key + "。", "请产品负责人在「设置」的「网关入口」里更新摘录。");
        if (backend.api_asset_id === made.assetID) return "已经接上";
        if (backend.api_asset_id) throw new Stopped("应用 " + entry.key + " 刚被接到了另一个 API 上。", "回到应用列表重新选。");
        await api(targetPath(entry) + "/backends/" + segment(entry.key) + "/binding", { method: "PUT",
          data: { expected_version: target.configuration_version, api_asset_id: made.assetID } });
        return "";
      });
    },
    async import() {
      const { status, body } = await api(assetPath() + "/revisions", { data: upload, withStatus: true });
      made.revisionID = body.revision_id;
      made.created = status === 201;
      return made.created ? "草稿 " + body.revision_sequence : "这份契约早就导入过";
    },
    async check() {
      const path = assetPath() + "/revisions/" + segment(made.revisionID) + "/check-runs";
      if ((await list(path)).length) return "检查过了";
      const baseline = await context.baseline?.(made.assetID, made.revisionID);
      await api(path + (baseline ? "?baseline_revision_id=" + segment(baseline) : ""), { post: true });
      return "";
    },
  };

  for (const step of stepsOf(entry, { owner })) {
    heard(step, "running");
    try {
      const note = await does[step.id]();
      heard(step, "done", note);
    } catch (error) {
      heard(step, "failed", error.message, error.next || nextOf(error));
      return null;
    }
  }
  return made;
}
