// Source is untrusted and may be a megabyte of anything, so every rule either
// consumes what it looks at or looks only at a part no other rule will look at.

const space = /\s/;
const numberText = /^[-+]?(?:\d[\d_]*(?:\.\d*)?(?:[eE][-+]?\d+)?|0x[\da-fA-F]+|\.\d+)$/;

// A rule emits what it matches at i and returns where it stopped, or i.
function match(regex, kind = "") {
  return (source, i, add, state) => {
    regex.lastIndex = i;
    if (!regex.test(source)) return i;
    const end = regex.lastIndex;
    add(typeof kind === "function" ? kind(source.slice(i, end), source, end, state, i) : kind, i, end);
    return end;
  };
}

function follows(regex, source, at) {
  regex.lastIndex = at;
  return regex.test(source);
}

function lineEnd(source, from) {
  const at = source.indexOf("\n", from);
  return at < 0 ? source.length : at;
}

// Where the quote opened at i closes, one past it. Without a closing quote the
// string runs to the end of its line, or of the text when it may span lines.
function quoteEnd(source, i, escapes, multiline) {
  const quote = source[i];
  for (let at = i + 1; at < source.length; at++) {
    const c = source[at];
    if (c === quote) return at + 1;
    if (c === "\n" && !multiline) return at;
    if (escapes && c === "\\" && (multiline || source[at + 1] !== "\n")) at++;
  }
  return source.length;
}

function quoted(quotes, { escapes = true, multiline = false, kind = () => "string" } = {}) {
  return (source, i, add, state) => {
    if (!quotes.includes(source[i])) return i;
    const end = quoteEnd(source, i, escapes, multiline);
    add(kind(source, end, state), i, end);
    return end;
  };
}

const number = match(/-?(?:0[xX][\da-fA-F_]+|\d[\d_]*(?:\.\d+)?(?:[eE][+-]?\d+)?)/y, "number");
const blanks = match(/\s+/y);
const identifier = /[\p{L}_$][\p{L}\p{N}_$]*/uy;

const keyColon = /\s*:/y;
const json = [
  blanks,
  quoted('"', { kind: (source, end) => follows(keyColon, source, end) ? "key" : "string" }),
  number,
  match(identifier, (text) => ["true", "false", "null"].includes(text) ? "word" : ""),
];

const lineComment = match(/\/\/[^\n]*/y, "note");
function blockComment(source, i, add) {
  if (!source.startsWith("/*", i)) return i;
  const close = source.indexOf("*/", i + 2);
  const end = close < 0 ? source.length : close + 2;
  add("note", i, end);
  return end;
}

const call = /[ \t]*\(/y;
const goWords = new Set(("break case chan const continue default defer else fallthrough for func go goto if import interface " +
  "map package range return select struct switch type var true false nil iota").split(" "));
const go = [
  blanks,
  lineComment,
  blockComment,
  quoted("\"'"),
  quoted("`", { escapes: false, multiline: true }),
  number,
  match(identifier, (text, source, end) => goWords.has(text) ? "word" : follows(call, source, end) ? "name" : ""),
];

// An object key is what a colon follows right after "{", "," or ";"; that
// leaves out the branches of "?:" and "case".
const memberColon = /\s*\??:/y;
const isMember = (source, end, state) => "{,;".includes(state.last) && follows(memberColon, source, end);
const scriptWords = new Set(("abstract any as async await boolean break case catch class const continue debugger declare default delete do " +
  "else enum export extends false finally for from function if implements import in instanceof interface let new null number of " +
  "private protected public readonly return static string super switch this throw true try type typeof undefined unknown var void while yield").split(" "));
const typescript = [
  blanks,
  lineComment,
  blockComment,
  quoted("\"'", { kind: (source, end, state) => isMember(source, end, state) ? "key" : "string" }),
  quoted("`", { multiline: true }),
  number,
  match(identifier, (text, source, end, state) => isMember(source, end, state) ? "key"
    : scriptWords.has(text) ? "word" : follows(call, source, end) ? "name" : ""),
];

const shellWords = new Set("case do done elif else esac export fi for if in then until while".split(" "));
const variable = /\$(?:\{[^}\s"'$]*\}?|[A-Za-z_]\w*|[0-9@#?*!$-])/y;
const flag = match(/--?[A-Za-z][\w-]*/y, "flag");
const atWordStart = (source, i) => i === 0 || " \t\r\n;|&(".includes(source[i - 1]);

// A variable is marked inside double quotes too, which splits the string.
function doubleQuoted(source, i, add, state) {
  if (source[i] !== '"') return i;
  state.command = false;
  let from = i, at = i + 1;
  while (at < source.length && source[at] !== '"') {
    if (source[at] === "\\") {
      at += 2;
    } else if (follows(variable, source, at)) {
      const end = variable.lastIndex;
      add("string", from, at);
      add("name", at, end);
      from = at = end;
    } else {
      at++;
    }
  }
  const end = Math.min(at + 1, source.length);
  add("string", from, end);
  return end;
}

const argument = (rule) => (source, i, add, state) => {
  const end = rule(source, i, add, state);
  if (end > i) state.command = false;
  return end;
};

const shell = [
  match(/[ \t\r]+/y),
  match(/[\n;|&(]+/y, (text, source, end, state) => { state.command = true; return ""; }),
  (source, i, add) => {
    if (source[i] !== "#" || !atWordStart(source, i)) return i;
    const end = lineEnd(source, i);
    add("note", i, end);
    return end;
  },
  // An escaped quote sits between two quoted halves of one string; an escaped
  // newline continues the command.
  match(/\\(?:\r\n|[\s\S])?/uy, (text) => text[1] === "'" || text[1] === '"' ? "string" : ""),
  argument(quoted("'", { escapes: false, multiline: true })),
  doubleQuoted,
  argument(match(variable, "name")),
  argument((source, i, add) => atWordStart(source, i) ? flag(source, i, add) : i),
  match(/[^\s'"$\\|;&()<>=]+/y, (text, source, end, state) => {
    const first = state.command;
    state.command = false;
    if (shellWords.has(text)) { state.command = first || text === "then" || text === "do" || text === "else"; return "word"; }
    if (first && source[end] !== "=") return "name";
    return numberText.test(text) ? "number" : "";
  }),
];

// One past the plain scalar that starts at i: it ends at a comment, at a colon
// that makes it a key and, inside brackets, at flow punctuation.
function plainEnd(source, i, flow) {
  let end = i;
  for (let at = i; at < source.length; at++) {
    const c = source[at];
    if (c === "\n" || (c === "#" && (source[at - 1] === " " || source[at - 1] === "\t"))) break;
    if (flow && ",[]{}".includes(c)) break;
    if (c === ":") {
      const next = source[at + 1];
      if (next === undefined || space.test(next) || (flow && ",[]{}".includes(next))) break;
    }
    if (!space.test(c)) end = at + 1;
  }
  return end;
}

const yamlColon = /[ \t]*:/y;
const scalarKind = (text) => /^(?:true|True|TRUE|false|False|FALSE|null|Null|NULL|~)$/.test(text) ? "word"
  : numberText.test(text) ? "number" : "";

function plainScalar(source, i, add, state) {
  const end = plainEnd(source, i, state.flow > 0);
  if (end === i) return i;
  add(follows(yamlColon, source, end) ? "key" : scalarKind(source.slice(i, end)), i, end);
  return end;
}

const linePrefix = /[ \t]*(?:-[ \t]+)*/y;
function indentOf(source, lineStart) {
  linePrefix.lastIndex = lineStart;
  linePrefix.test(source);
  return linePrefix.lastIndex - lineStart;
}

const spaces = /[ \t]*/y;
function leading(source, lineStart) {
  spaces.lastIndex = lineStart;
  spaces.test(source);
  return spaces.lastIndex - lineStart;
}

// A quoted scalar may continue on lines indented further than the one it opens
// on; anything else means the quote was never closed.
function yamlQuoted(source, i, add) {
  const quote = source[i];
  if (quote !== '"' && quote !== "'") return i;
  let end = -1, indent = -1;
  for (let at = i + 1; at < source.length; at++) {
    const c = source[at];
    if (c === quote) {
      if (quote === "'" && source[at + 1] === "'") { at++; continue; }
      end = at + 1;
      break;
    }
    if (c === "\\" && quote === '"' && source[at + 1] !== "\n") { at++; continue; }
    if (c !== "\n") continue;
    if (indent < 0) indent = leading(source, source.lastIndexOf("\n", i) + 1);
    const width = leading(source, at + 1);
    const first = source[at + 1 + width];
    if (width <= indent && first !== "\n" && first !== "\r") break;
  }
  if (end < 0) end = lineEnd(source, i);
  add(follows(yamlColon, source, end) ? "key" : "string", i, end);
  return end;
}

const blockHeader = /[|>][0-9+-]*(?=[ \t\r]*(?:\n|$)|[ \t]+#)/y;
function blockScalar(source, i, add) {
  if (!follows(blockHeader, source, i)) return i;
  const header = blockHeader.lastIndex;
  add("", i, header);
  const lineStart = source.lastIndexOf("\n", i) + 1;
  let parent = indentOf(source, lineStart);
  // "- |" belongs to the dash, not to the column the indicator is in.
  if (lineStart + parent === i) parent = source.lastIndexOf("-", i) - lineStart;
  if (parent < 0) parent = leading(source, lineStart) - 1;
  const rest = lineEnd(source, header);
  let first = -1, last = -1;
  for (let start = rest + 1; start < source.length;) {
    const end = lineEnd(source, start);
    const width = leading(source, start);
    const blank = start + width >= end || source[start + width] === "\r";
    if (!blank) {
      if (width <= parent) break;
      if (first < 0) first = start;
      last = end;
    }
    start = end + 1;
  }
  if (first < 0) return header;
  if (header < rest) {
    // What is left of the header line can only be a comment.
    const hash = source.indexOf("#", header);
    const note = hash >= 0 && hash < rest ? hash : rest;
    add("", header, note);
    add("note", note, rest);
  }
  add("", rest, first);
  add("string", first, last);
  return last;
}

const yaml = [
  blanks,
  (source, i, add) => {
    if (source[i] !== "#" || (i > 0 && !space.test(source[i - 1]))) return i;
    const end = lineEnd(source, i);
    add("note", i, end);
    return end;
  },
  yamlQuoted,
  blockScalar,
  match(/[[{]/y, (text, source, end, state) => { state.flow++; return ""; }),
  match(/[\]}]/y, (text, source, end, state) => { state.flow = Math.max(0, state.flow - 1); return ""; }),
  match(/[,:]|[-?](?=\s|$)/y),
  match(/[&*!][^\s,[\]{}]*/y),
  plainScalar,
];

// valueKind tells what one value typed or sent as text reads as.
export const valueKind = text => /^(?:true|false|null)$/.test(text) ? "word"
  : /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(text) ? "number" : "string";

// Headers as a bulk edit and an answer write them: a line "name: value" each,
// and a line begun with "//" is left out of the request.
function headerLine(source, i, add) {
  const end = lineEnd(source, i);
  const line = source.slice(i, end).trimEnd();
  const colon = line.indexOf(":");
  if (line.startsWith("//")) add("note", i, i + line.length);
  else if (colon < 0) add("key", i, i + line.length);
  else {
    const value = line.slice(colon + 1).trimStart();
    add("key", i, i + colon);
    add("", i + colon, i + line.length - value.length);
    add(valueKind(value), i + line.length - value.length, i + line.length);
  }
  add("", i + line.length, end);
  return end;
}
const http = [blanks, headerLine];

const languages = { json, shell, go, typescript, yaml, http };

// tokens cuts source into runs: [kind, text] pairs in order, whose texts joined
// are source, exactly.
export function tokens(source, language) {
  const rules = Object.hasOwn(languages, language) ? languages[language] : null;
  if (!rules) return [["", source]];
  const runs = [];
  const state = { last: "", kind: "", command: true, flow: 0 };
  const add = (kind, from, to) => {
    if (to <= from) return;
    state.kind = kind;
    const previous = runs[runs.length - 1];
    if (previous && previous[0] === kind) previous[2] = to;
    else runs.push([kind, from, to]);
  };
  for (let i = 0; i < source.length;) {
    let end = i;
    for (const rule of rules) {
      end = rule(source, i, add, state);
      if (end > i) break;
    }
    if (end === i) add("", i, ++end);
    if (state.kind !== "note" && !space.test(source[end - 1])) state.last = source[end - 1];
    i = end;
  }
  return runs.map(([kind, from, to]) => [kind, source.slice(from, to)]);
}

// lineRuns are the tokens of source line by line, without the line breaks.
export function lineRuns(source, language) {
  const lines = [[]];
  for (const [kind, text] of tokens(source, language)) {
    text.split("\n").forEach((piece, index) => {
      if (index) lines.push([]);
      if (piece) lines[lines.length - 1].push([kind, piece]);
    });
  }
  return lines;
}

const jsonPart = new RegExp(/([{}[\],:])/.source + /|("[^"\\\u0000-\u001f]*(?:\\(?:["\\/bfnrt]|u[\da-fA-F]{4})[^"\\\u0000-\u001f]*)*")/.source +
  /|(?:-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)(?![\w.+-])/.source, "y");
const jsonBlank = /[ \t\r\n]*/y;
const jsonWants = {
  value: "一个值", item: "一个值或 ]", key: "双引号括起来的名字", name: "双引号括起来的名字或 }", colon: "冒号",
  "{": "逗号或 }", "[": "逗号或 ]", end: "",
};

// jsonFault says where source stops reading as JSON and what should stand
// there, "" for nothing more, or is null where it is JSON. Browsers word this each in their own way
// and leave the place out of their commonest message.
export function jsonFault(source) {
  const open = [];
  let wants = "value";
  let at = 0;
  const after = () => { wants = open.at(-1) || "end"; };
  for (;;) {
    jsonBlank.lastIndex = at;
    jsonBlank.test(source);
    at = jsonBlank.lastIndex;
    if (at === source.length && wants === "end") return null;
    jsonPart.lastIndex = at;
    const found = jsonPart.exec(source);
    if (!found) break;
    const [, mark, text] = found;
    if (wants === "value" || wants === "item") {
      if (mark === "{" || mark === "[") {
        open.push(mark);
        wants = mark === "{" ? "name" : "item";
      } else if (mark === "]" && wants === "item") {
        open.pop();
        after();
      } else if (mark) break;
      else after();
    } else if (wants === "key" || wants === "name") {
      if (text) wants = "colon";
      else if (mark === "}" && wants === "name") {
        open.pop();
        after();
      } else break;
    } else if (wants === "colon") {
      if (mark !== ":") break;
      wants = "value";
    } else if (mark === "," && wants !== "end") wants = wants === "{" ? "key" : "value";
    else if (mark === (wants === "{" ? "}" : "]") && wants !== "end") {
      open.pop();
      after();
    } else break;
    at = jsonPart.lastIndex;
  }
  // What is missing at the end is missing after the last thing written.
  if (at === source.length) at = source.trimEnd().length;
  const lines = source.slice(0, at).split("\n");
  return { line: lines.length, column: lines.at(-1).length + 1, wants: jsonWants[wants] };
}

// faultWords says in words what jsonFault found.
export const faultWords = ({ line, column, wants }) =>
  "第 " + line + " 行第 " + column + (wants ? " 个字处应该是" + wants + "。" : " 个字起是多余的内容。");

// addressRuns cuts the address of a request into [kind, text] runs whose texts
// joined are the address. path is the operation's, whose variables are
// "number" once filled and "need" while they still read "{name}".
export function addressRuns(address, path) {
  const runs = [];
  const add = (kind, text) => { if (text) runs.push([kind, text]); };
  const at = address.indexOf("?");
  const route = at < 0 ? address : address.slice(0, at);
  const literal = part => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const found = new RegExp(path.split(/\{[^{}]*\}/).map(literal).join("([^/]*)") + "$", "d").exec(route);
  let done = 0;
  for (const [from, to] of found?.indices.slice(1) || []) {
    add("", route.slice(done, from));
    const value = route.slice(from, to);
    add(/^(?:\{|%7B)/i.test(value) ? "need" : "number", value);
    done = to;
  }
  add("", route.slice(done));
  if (at < 0) return runs;
  add("mut", "?");
  address.slice(at + 1).split("&").forEach((pair, index) => {
    if (index) add("mut", "&");
    const equals = pair.indexOf("=");
    add("key", equals < 0 ? pair : pair.slice(0, equals));
    if (equals < 0) return;
    add("mut", "=");
    add("string", pair.slice(equals + 1));
  });
  return runs;
}
