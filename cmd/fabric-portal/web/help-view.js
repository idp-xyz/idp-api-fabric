// The help: the view at #help, and the drawer that shows an article beside
// whatever page is open. Read when help is first asked for.
import { bodyOf, parseBlocks, render } from "./help-markdown.js";
import { groupsOf, pageArticle, relatedTo, search } from "./help-model.js";
import { term } from "./popover.js";
import { button, helpIndex, node } from "./workbench.js";

const style = document.createElement("link");
style.rel = "stylesheet";
style.href = "/help.css";
document.head.append(style);

const texts = new Map();
function read(id) {
  if (!texts.has(id)) {
    texts.set(id, fetch("/help/" + encodeURIComponent(id) + ".md").then(response => {
      if (!response.ok) throw new Error("这篇帮助没有读到，请稍后再试。");
      return response.text();
    }).catch(error => {
      texts.delete(id);
      throw error;
    }));
  }
  return texts.get(id);
}

const routeOf = href => href.startsWith("help:") ? "#help/" + href.slice(5) : href;

// articleBody is an article as elements. to(anchor, href) says what a link in
// it does.
async function articleBody(id, to) {
  return render(parseBlocks(bodyOf(await read(id))), {
    link(href) {
      const anchor = node("a");
      anchor.href = routeOf(href);
      to?.(anchor, href);
      return anchor;
    },
    term: word => term(word),
  });
}

const sectionIn = (box, id) => id && box.querySelector("[data-section=\"" + CSS.escape(id) + "\"]");

function toSection(box, id) {
  const heading = sectionIn(box, id);
  if (!heading) return false;
  heading.scrollIntoView({ block: "start" });
  heading.focus({ preventScroll: true });
  return true;
}

// --- the view ----------------------------------------------------------------

export function helpPage(context) {
  const element = node("div", "", "help-view");
  const top = node("div", "", "top");
  const input = node("input");
  input.type = "search";
  input.placeholder = "搜帮助：想做什么，或报错里的词";
  input.setAttribute("aria-label", "搜帮助");
  input.autocomplete = "off";
  input.dataset.f = "help-search";
  top.append(node("h1", "帮助"), input);
  const count = node("p", "", "visually-hidden");
  count.setAttribute("role", "status");
  const content = node("div", "", "help-content");
  element.append(top, count, content);
  let articles;
  let at = { id: "", section: "" };
  let turn = 0;

  const linkTo = (words, route, className = "") => {
    const anchor = node("a", words, className);
    anchor.href = "#help" + (route ? "/" + route : "");
    return anchor;
  };

  function cards(found) {
    const list = node("ul", "", "help-cards");
    list.append(...found.map(({ article, section, sentence }) => {
      const item = node("li");
      const anchor = linkTo("", article.id + (section ? "/" + encodeURIComponent(section) : ""));
      anchor.append(node("strong", article.title), node("span", sentence || article.summary));
      anchor.onclick = () => { input.value = ""; };
      item.append(anchor);
      return item;
    }));
    return list;
  }

  function contents(current) {
    const nav = node("nav", "", "help-toc");
    nav.setAttribute("aria-label", "帮助目录");
    const box = node("details");
    // Folded away where it stands above the article.
    box.open = element.clientWidth > 56 * parseFloat(getComputedStyle(document.documentElement).fontSize);
    box.append(node("summary", "目录"), linkTo("全部", "", "help-all"));
    for (const [group, items] of groupsOf(articles)) {
      const list = node("ul");
      list.append(...items.map(article => {
        const item = node("li");
        const anchor = linkTo(article.title, article.id);
        if (article === current) anchor.setAttribute("aria-current", "page");
        item.append(anchor);
        return item;
      }));
      box.append(node("h2", group), list);
    }
    nav.append(box);
    return nav;
  }

  async function draw() {
    const mine = ++turn;
    const query = input.value.trim();
    if (query) {
      const found = search(articles, query);
      count.textContent = found.length ? "找到 " + found.length + " 篇" : "没有找到";
      content.replaceChildren(found.length ? cards(found)
        : node("p", "没有找到。换个词试试，或清空搜索看全部任务。", "empty"));
      return;
    }
    count.textContent = "";
    const current = articles.find(item => item.id === at.id);
    if (!current) {
      const parts = at.id ? [node("p", "没有这篇帮助，下面是全部。", "notice")] : [];
      for (const [group, items] of groupsOf(articles)) {
        parts.push(node("h2", group), cards(items.map(article => ({ article }))));
      }
      content.replaceChildren(...parts);
      return;
    }
    const page = node("article", "", "help-article");
    const title = node("h2", current.title);
    title.tabIndex = -1;
    page.append(title, node("p", current.summary, "help-summary"));
    const layout = node("div", "", "help-layout");
    layout.append(contents(current), page);
    try {
      page.append(...await articleBody(current.id));
    } catch (error) {
      page.append(node("p", error.message, "notice error"));
    }
    if (mine !== turn) return;
    content.replaceChildren(layout);
    if (!toSection(page, at.section)) {
      document.getElementById("main").scrollTop = 0;
      if (document.activeElement !== input) title.focus({ preventScroll: true });
    }
  }

  const load = () => helpIndex().then(index => {
    articles = index.articles;
    return draw();
  }, error => {
    const retry = button("重试", "", "refresh");
    retry.onclick = load;
    content.replaceChildren(node("p", error.message, "notice error"), retry);
  });

  input.oninput = () => articles && draw();

  return {
    element,
    start([id = "", section = ""]) {
      // The drawer would only repeat what the view shows.
      drawer?.close({ focus: false });
      if (at.id !== id || at.section !== section) input.value = "";
      at = { id, section };
      load();
    },
    stop() {},
    keydown(event) {
      if (event.key !== "/") return false;
      event.preventDefault();
      input.focus();
      return true;
    },
  };
}

// --- the drawer ----------------------------------------------------------------

let drawer;

// A drawer of its own rather than the side panel: whatever is open in the
// panel, such as a half-filled publication, stays where it is.
function makeDrawer(context) {
  const box = node("aside", "", "helpside");
  box.id = "helpside";
  box.popover = "manual";
  const title = node("h2", "");
  title.id = "helpside-title";
  title.tabIndex = -1;
  box.setAttribute("aria-labelledby", title.id);
  const back = button("", "ib", "back");
  back.setAttribute("aria-label", "返回上一篇");
  const full = node("a", "在帮助里打开", "helpside-full");
  const leave = button("", "ib", "close");
  leave.setAttribute("aria-label", "关掉帮助");
  const head = node("header");
  head.append(back, title, leave);
  const body = node("div", "", "helpside-body help-article");
  box.append(head, body, full);
  document.body.append(box);

  const cover = matchMedia("(max-width: 40rem)");
  let opener;
  let shown = [];
  let turn = 0;

  const isOpen = () => box.matches(":popover-open");

  // Where the drawer covers the whole page, what is behind it takes no focus.
  function sync() {
    const covering = isOpen() && cover.matches;
    document.getElementById("main").inert = covering || context.panel.isOpen && cover.matches;
    document.getElementById("side").inert = covering;
  }
  cover.addEventListener("change", sync);

  function close({ focus = true } = {}) {
    if (!isOpen()) return;
    turn++;
    box.hidePopover();
    sync();
    if (!focus) return;
    const { element, key } = opener || {};
    const target = element?.isConnected && element.offsetParent ? element
      : key && document.querySelector("[data-f=\"" + CSS.escape(key) + "\"]");
    (target || document.getElementById("main")).focus({ preventScroll: true });
  }

  const links = (anchor, href) => {
    if (href.startsWith("help:")) {
      anchor.onclick = event => {
        if (event.ctrlKey || event.metaKey || event.shiftKey) return;
        event.preventDefault();
        show(href.slice(5));
      };
    } else if (context.panel.isOpen) {
      // Leaving the page would close the panel and lose what is filled in.
      anchor.target = "_blank";
      anchor.title = "在新标签页打开";
    }
  };

  async function show(ref, { keep = true, view = "" } = {}) {
    const mine = ++turn;
    const [id, section = ""] = ref.split("/");
    if (keep) shown.push(ref);
    back.hidden = shown.length < 2;
    full.href = "#help/" + ref;
    let parts;
    let heading = "帮助";
    try {
      const { articles } = await helpIndex();
      const current = articles.find(item => item.id === id) || pageArticle(articles, view);
      if (!current) throw new Error("没有这篇帮助。");
      heading = current.title;
      full.href = "#help/" + ref;
      parts = [node("p", current.summary, "help-summary"), ...await articleBody(current.id, links)];
      const related = view ? relatedTo(articles, view) : [];
      if (related.length) {
        const list = node("ul");
        list.append(...related.map(article => {
          const item = node("li");
          const anchor = node("a", article.title);
          anchor.href = "#help/" + article.id;
          links(anchor, "help:" + article.id);
          item.append(anchor);
          return item;
        }));
        parts.push(node("h3", "想做这些事"), list);
      }
      const all = node("a", "全部帮助");
      all.href = "#help";
      links(all, "#help");
      const last = node("p");
      last.append(all);
      parts.push(last);
    } catch (error) {
      parts = [node("p", error.message, "notice error")];
    }
    if (mine !== turn) return;
    title.textContent = heading;
    body.replaceChildren(...parts);
    body.scrollTop = 0;
    if (!toSection(body, section)) title.focus({ preventScroll: true });
  }

  back.onclick = () => {
    shown.pop();
    show(shown.at(-1), { keep: false });
  };
  leave.onclick = () => close();
  full.onclick = event => {
    if (context.panel.isOpen) {
      full.target = "_blank";
      return;
    }
    full.removeAttribute("target");
    if (!event.ctrlKey && !event.metaKey) close();
  };

  // Before the keys of the page, which would close the side panel. What floats
  // above the drawer closes itself first.
  addEventListener("keydown", event => {
    if (event.key !== "Escape" || !isOpen()) return;
    if (document.querySelector("dialog[open], #menu:not([hidden]), .pop:popover-open")) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    close();
  }, true);

  return {
    close,
    isOpen,
    // ref is "article" or "article/section"; without one the article of view.
    open(ref, from, view = "") {
      if (!isOpen()) shown = [];
      if (from && !box.contains(from)) {
        // A word of the glossary leads here from a popover that will be gone.
        const at = from.closest(".term-box")?.querySelector(".term") || from;
        opener = { element: at, key: at.dataset.f || "" };
      }
      box.showPopover();
      sync();
      show(ref || "-", { view });
    },
    get view() { return box.dataset.view || ""; },
    set view(value) { box.dataset.view = value; },
  };
}

export function showHelp(context, { ref = "", from, view = "", section = "" }) {
  drawer ||= makeDrawer(context);
  if (view) {
    // The button of a page closes what it opened.
    if (drawer.isOpen() && drawer.view === view) return drawer.close();
    return helpIndex().then(({ articles }) => pageArticle(articles, view)?.id || "", () => "").then(id => {
      drawer.open(id && section ? id + "/" + section : id, from, view);
      drawer.view = view;
    });
  }
  drawer.view = "";
  drawer.open(ref, from);
}
