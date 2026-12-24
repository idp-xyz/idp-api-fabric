// The little Markdown of the help articles: "##" and "###" headings (with an
// optional {#id}), paragraphs, "-" and "1." lists, ">" notes, and inline
// **bold**, `code`, [text](#view), [text](help:article/section), [[word]] and
// 「words of the page」. Anything else is shown as it is written. Elements are
// built one by one; nothing is read as HTML.
import { node } from "./workbench.js";

export const bodyOf = source => source.replace(/^---\n[\s\S]*?\n---\n/, "");

export function parseBlocks(body) {
  const blocks = [];
  let open = null; // the paragraph, list or note that a next line may join
  for (const raw of body.split("\n")) {
    const line = raw.trim();
    if (!line) {
      open = null;
      continue;
    }
    const heading = /^(##|###)\s+(.*?)(?:\s+\{#([a-z0-9-]+)\})?$/.exec(line);
    if (heading) {
      blocks.push({ type: "heading", level: heading[1].length, text: heading[2], id: heading[3] || heading[2] });
      open = null;
      continue;
    }
    const item = /^(?:(-)|\d+\.)\s+(.*)$/.exec(line);
    const note = /^>\s?(.*)$/.exec(line);
    if (item) {
      const ordered = !item[1];
      if (open?.type !== "list" || open.ordered !== ordered) blocks.push(open = { type: "list", ordered, items: [] });
      open.items.push(item[2]);
    } else if (note) {
      if (open?.type === "note") open.text += note[1];
      else blocks.push(open = { type: "note", text: note[1] });
    } else if (open?.type === "list") open.items[open.items.length - 1] += line;
    else if (open) open.text += line;
    else blocks.push(open = { type: "p", text: line });
  }
  return blocks;
}

// closing finds the 」 of the 「 at start; words of the page may hold 「」.
function closing(text, start) {
  let depth = 0;
  for (let at = start; at < text.length; at++) {
    if (text[at] === "「") depth++;
    else if (text[at] === "」" && !--depth) return at;
  }
  return -1;
}

const marks = /`([^`]+)`|\*\*(.+?)\*\*|\[\[([^\]]+)\]\]|\[([^\]]+)\]\(([^)\s]+)\)|「/g;
// Only a page of the portal or another article is linked to.
export const linkable = href => /^#[a-z][a-z-]*(\/[\w-]+)*$/.test(href) || /^help:[a-z0-9-]+(\/[a-z0-9-]+)?$/.test(href);

export function inline(text) {
  const parts = [];
  const plain = words => {
    if (!words) return;
    if (parts.at(-1)?.type === "text") parts.at(-1).text += words;
    else parts.push({ type: "text", text: words });
  };
  const found = new RegExp(marks);
  let from = 0;
  let match;
  while ((match = found.exec(text))) {
    const [all, code, strong, word, label, href] = match;
    let end = match.index + all.length;
    let part;
    if (code) part = { type: "code", text: code };
    else if (strong) part = { type: "strong", parts: inline(strong) };
    else if (word) part = { type: "term", word };
    else if (label) part = linkable(href) ? { type: "link", href, parts: inline(label) } : null;
    else {
      const close = closing(text, match.index);
      if (close < 0) continue;
      end = close + 1;
      part = { type: "ui", text: text.slice(match.index + 1, close) };
    }
    if (!part) continue;
    plain(text.slice(from, match.index));
    parts.push(part);
    from = found.lastIndex = end;
  }
  plain(text.slice(from));
  return parts;
}

// render builds the blocks of an article. link(href) makes the empty anchor of
// a link and term(word) the element of a word of the glossary.
export function render(blocks, { link, term }) {
  const text = source => inline(source).map(piece);
  function piece(part) {
    if (part.type === "text") return document.createTextNode(part.text);
    if (part.type === "code") return node("code", part.text);
    if (part.type === "ui") return node("span", part.text, "ui-words");
    if (part.type === "term") return term(part.word);
    const element = part.type === "strong" ? node("strong") : link(part.href);
    element.append(...part.parts.map(piece));
    return element;
  }
  return blocks.map(block => {
    if (block.type === "list") {
      const list = node(block.ordered ? "ol" : "ul");
      list.append(...block.items.map(item => {
        const entry = node("li");
        entry.append(...text(item));
        return entry;
      }));
      return list;
    }
    const element = block.type === "heading" ? node("h" + (block.level + 1)) : node("p", "", block.type === "note" ? "help-note" : "");
    element.append(...text(block.text));
    if (block.type === "heading") {
      element.dataset.section = block.id;
      element.tabIndex = -1;
    }
    return element;
  });
}
