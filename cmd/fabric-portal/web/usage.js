// Who uses which API and how they are told of changes: the place in the rail,
// the number beside it, the commands of the search, and the way in for other
// modules. The pages and the forms are loaded when first asked for.
import { decidesIn, publishesIn } from "./usage-model.js";
import { button, node, productPath } from "./workbench.js";

let context;
const counts = { waiting: 0, unread: 0 };
const listeners = new Set();
let ticket = 0;

const parts = () => import("./usage-parts.js");
const failed = () => context.toast("这一页没有加载出来，刷新页面再试。");

async function count() {
  const mine = ++ticket;
  const total = path => context.api(path, { signal: context.signal }).then(answer => answer.total, () => 0);
  const products = context.products().filter(product => decidesIn(context.caller(product.product_id)));
  const [unread, ...waiting] = await Promise.all([
    total("/v1/caller/announcements?page_size=1"),
    ...products.map(product => total(productPath(product.product_id) + "/access-requests?page_size=1")),
  ]);
  if (mine !== ticket) return;
  counts.unread = unread;
  counts.waiting = waiting.reduce((sum, one) => sum + one, 0);
  context.renderRail();
}

// usageChanged is called after anything about consumers, access or
// announcements was changed, here or elsewhere.
export function usageChanged() {
  count();
  listeners.forEach(listener => listener());
}

export function onUsage(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

// registerConsumer, requestAccess and announce open their forms. asset is an
// API as the server says it (product_id, api_asset_id, display_name); without
// one the form asks which.
export const registerConsumer = () => parts().then(module => module.consumerPanel(context), failed);
export const requestAccess = asset => parts().then(module => module.requestPanel(context, { asset }), failed);
export const announce = (asset, draft = {}) => parts().then(module => module.publishPanel(context, { asset, draft }), failed);

function setup(given) {
  context = given;
  context.palette.register(() => {
    const callers = context.products().map(product => context.caller(product.product_id));
    const command = (title, keywords, run) => ({ title, hint: "命令", icon: "link", keywords, run, extra: true });
    return [
      command("登记使用方", "consumer register shiyongfang", () => registerConsumer()),
      ...callers.length ? [command("申请接入", "access request jieru shenqing", () => requestAccess())] : [],
      ...callers.some(caller => publishesIn(caller)) ? [command("发公告", "announcement gonggao", () => announce())] : [],
    ];
  });
  context.onProducts(count);
  count();
}

function create() {
  const element = node("div", "", "usage-view");
  let page;
  let loading;
  let shown = false;

  function load() {
    loading ||= import("./usage-page.js").then(({ usagePage }) => {
      page = usagePage(context, element);
      if (shown) page.start();
    }, () => {
      loading = undefined;
      const retry = button("重试", "", "refresh");
      retry.onclick = load;
      element.replaceChildren(node("p", "这一页没有加载出来。", "notice error"), retry);
    });
  }

  return {
    element,
    start() {
      shown = true;
      if (page) page.start();
      else load();
    },
    stop() {
      shown = false;
      page?.stop();
    },
  };
}

export const usageView = {
  id: "access", label: "接入", icon: "link", key: "6", place: "main",
  // Also for who has no role in any product: it may hold a consumer somebody
  // else registered, and can register one.
  available: () => true,
  badge: () => counts.waiting + counts.unread,
  setup,
  create,
};
