// The permission view: its place in the rail and in the search. The page is
// loaded when it is first shown.
import { button, node } from "./workbench.js";

function setup(context) {
  context.palette.register(() => context.products().map(product => ({
    title: "权限：" + product.display_name, hint: "视图", icon: "people", keywords: "members roles quanxian chengyuan " + product.product_key,
    extra: true, run: () => context.navigate("people/" + product.product_id),
  })));
}

function create(context) {
  const element = node("div", "", "people-view");
  let page;
  let loading;
  let params;
  let shown = false;

  function load() {
    loading ||= import("./people-page.js").then(({ peoplePage }) => {
      page = peoplePage(context, element);
      if (shown) page.start(params);
    }, () => {
      loading = undefined;
      const retry = button("重试", "", "refresh");
      retry.onclick = load;
      element.replaceChildren(node("p", "这一页没有加载出来。", "notice error"), retry);
    });
  }

  return {
    element,
    start(next) {
      params = next;
      shown = true;
      if (page) page.start(next);
      else load();
    },
    stop() {
      shown = false;
      page?.stop();
    },
    keydown: event => page?.keydown(event),
  };
}

export const peopleView = {
  id: "people", label: "权限", icon: "people", key: "5", place: "main",
  available: context => context.products().length > 0,
  setup,
  create,
};
