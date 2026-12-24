// The help articles against the portal they describe, the renderer and the
// search. Run by TestPortalHelp, or:
// node --test cmd/fabric-portal/testdata/help_test.mjs
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { bodyOf, inline, linkable, parseBlocks } from "../web/help-markdown.js";
import { groupsOf, pageArticle, pageGroup, search } from "../web/help-model.js";
import { helpFor, noHelp } from "../web/workbench.js";

const web = new URL("../web/", import.meta.url);
const read = name => readFileSync(new URL(name, web), "utf8");
const code = readdirSync(web).filter(name => name.endsWith(".js") || name === "index.html").map(read).join("\n");
// The index the server makes, from TestPortalHelp; without it only the sources
// are checked.
const index = process.env.HELP_INDEX && JSON.parse(readFileSync(process.env.HELP_INDEX, "utf8")).articles;
const articles = new Map(readdirSync(new URL("help/", web)).map(name => [name.slice(0, -3), read("help/" + name)]));
// The ids of the views in the rail, from where each is defined.
const views = [...code.matchAll(/^export const \w+ = \{\n\s*id: "([a-z]+)", label:/gm)].map(match => match[1]);

// Words of the two-step publication of ADR-0015 §2, written in another branch
// at the same time as the articles. Empty this list once that page is in.
const notYet = new Set(["发布应用", "网关上新开放", "还没有接上", "会发布", "不发布", "登记并看变化", "导入并看变化", "接着做"]);

const parts = source => {
  const found = [];
  const walk = list => list.forEach(part => {
    found.push(part);
    if (part.parts) walk(part.parts);
  });
  for (const block of parseBlocks(bodyOf(source))) {
    for (const text of block.items || [block.text]) walk(inline(text));
  }
  return found;
};

const sections = id => parseBlocks(bodyOf(articles.get(id))).filter(block => block.type === "heading").map(block => block.id);

function reaches(ref) {
  const [id, section] = ref.split("/");
  return articles.has(id) && (!section || sections(id).includes(section));
}

test("every view has its article, under the group of the pages", () => {
  assert.equal(views.length, 7, views.join());
  for (const view of views) {
    const source = articles.get("page-" + view);
    assert.ok(source, view);
    assert.match(source, new RegExp("^pages: " + view + "$", "m"));
    assert.ok(source.includes("group: " + pageGroup + "\n"), view);
  }
});

test("every link, word of the glossary and section of the settings is there", () => {
  const words = new Set(sections("glossary"));
  for (const [id, source] of articles) {
    for (const part of parts(source)) {
      if (part.type === "term") assert.ok(words.has(part.word), id + ": [[" + part.word + "]]");
      if (part.type !== "link") continue;
      if (part.href.startsWith("help:")) assert.ok(reaches(part.href.slice(5)), id + ": " + part.href);
      else assert.ok([...views, "help"].includes(part.href.slice(1).split("/")[0]), id + ": " + part.href);
    }
    // A link the renderer would not make is a link written wrong.
    assert.doesNotMatch(bodyOf(source).replace(/`[^`]*`/g, ""), /(?<!\[)\[[^\[\]]+\]\([^)]*\)(?<!\((#[a-z]+(\/[\w-]+)*|help:[a-z0-9-]+(\/[a-z0-9-]+)?)\))/, id);
  }
  const pages = [...read("settings-view.js").matchAll(/\{ id: "([a-z]+)", label:/g)].map(match => match[1]);
  assert.ok(pages.length > 5);
  for (const page of pages) assert.ok(sections("page-settings").includes(page), page);
  for (const word of code.matchAll(/\bterm\("([^"]+)"/g)) assert.ok(words.has(word[1]), "term " + word[1]);
});

test("words in 「」 stand on the page", () => {
  const missing = [];
  const used = new Set();
  for (const [id, source] of articles) {
    for (const part of parts(source)) {
      if (part.type !== "ui") continue;
      // "…" stands for what the page fills in.
      const pieces = part.text.split(/ ?[N…] ?/).filter(Boolean);
      if (notYet.has(part.text)) used.add(part.text);
      else if (!pieces.every(piece => code.includes(piece))) missing.push(id + "「" + part.text + "」");
    }
  }
  assert.deepEqual(missing, []);
  assert.deepEqual([...notYet].filter(words => !used.has(words)), [], "not used any more");
});

test("the shortcuts article names every key of the window", () => {
  const listed = read("app.js").match(/const keys = \[([\s\S]*?)\n\];/)[1];
  for (const [, key] of listed.matchAll(/\["([^"]+)", "/g)) assert.ok(articles.get("shortcuts").includes("`" + key), key);
});

test("every refusal has a place in the help, or says why it needs none", () => {
  const block = (file, from, to) => {
    const source = read(file);
    const start = source.indexOf(from);
    assert.ok(start >= 0, from);
    return source.slice(start, source.indexOf(to, start));
  };
  const keys = text => [...text.matchAll(/^\s+([A-Z][A-Z_]+):/gm)].map(match => match[1]);
  const codes = [
    ...keys(block("workbench.js", "const messages = {", "\n  };")),
    ...keys(block("publish.js", "export function refusalWords", "\n  };")),
  ];
  assert.ok(codes.length > 80);
  assert.deepEqual(codes.filter(one => !Object.hasOwn(helpFor, one) && !noHelp.has(one)), []);
  assert.deepEqual(codes.filter(one => Object.hasOwn(helpFor, one) && noHelp.has(one)), []);
  for (const [one, ref] of Object.entries(helpFor)) assert.ok(reaches(ref), one + " → " + ref);
  // The states that are not codes of the API.
  for (const state of ["rule", "gateway", "paused", "undecided", "queued", "start"]) assert.ok(helpFor[state], state);
  for (const [, state] of code.matchAll(/howTo\("([a-z]+)"/g)) assert.ok(helpFor[state], state);
});

test("the renderer reads what the articles use", () => {
  assert.deepEqual(parseBlocks("## 甲 {#a}\n\n一段\n接着\n\n- 一\n  续\n- 二\n\n1. 先\n\n> 注意\n> 再说\n\n### 乙"), [
    { type: "heading", level: 2, text: "甲", id: "a" },
    { type: "p", text: "一段接着" },
    { type: "list", ordered: false, items: ["一续", "二"] },
    { type: "list", ordered: true, items: ["先"] },
    { type: "note", text: "注意再说" },
    { type: "heading", level: 3, text: "乙", id: "乙" },
  ]);
  assert.deepEqual(inline("点「去「网关入口」恢复」**重要 `x`**[看](help:a/b)[[代次]]"), [
    { type: "text", text: "点" },
    { type: "ui", text: "去「网关入口」恢复" },
    { type: "strong", parts: [{ type: "text", text: "重要 " }, { type: "code", text: "x" }] },
    { type: "link", href: "help:a/b", parts: [{ type: "text", text: "看" }] },
    { type: "term", word: "代次" },
  ]);
  assert.equal(bodyOf("---\ntitle: x\n---\n正文"), "正文");
});

test("bad input stays text and links only lead inside the portal", () => {
  for (const text of ["半个「引号", "**没关", "`没关", "[没有地址]", "<img src=x onerror=alert(1)>", "[[", ""]) {
    assert.deepEqual(inline(text), text ? [{ type: "text", text }] : [], text);
  }
  for (const href of ["javascript:alert(1)", "https://example.test/", "//example.test", "data:text/html,x", "#\"onclick"]) {
    assert.equal(linkable(href), false, href);
    assert.ok(inline("[x](" + href + ")").every(part => part.type !== "link"), href);
  }
  assert.ok(linkable("#settings/audit") && linkable("help:start/roles"));
  assert.deepEqual(parseBlocks("\n \n"), []);
});

test("a search finds Chinese in titles, keywords and text, and shows the sentence", { skip: !index }, () => {
  assert.equal(search(index, "  ").length, 0);
  assert.equal(search(index, "没有这样的词语").length, 0);
  assert.equal(search(index, "回滚")[0].article.id, "rollback");
  assert.equal(search(index, "退回")[0].article.id, "rollback");
  const hit = search(index, "手写路由 同意")[0];
  assert.ok(hit.sentence.includes("同意") || hit.sentence.includes("手写路由"), hit.sentence);
  const undecided = search(index, "刷新状态")[0];
  assert.deepEqual([undecided.article.id, undecided.section], ["publish-failed", "undecided"]);
  assert.equal(search(index, "OPENAPI")[0].article.keywords.includes("openapi"), true);
  assert.equal(groupsOf(index)[0][0], "从这里开始");
  for (const view of views) assert.equal(pageArticle(index, view)?.id, "page-" + view);
});
