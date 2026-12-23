import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { addressRuns, jsonFault, lineRuns, tokens } from "../web/code-model.js";

const languages = ["json", "shell", "go", "typescript", "yaml", "http"];

// Every call also checks that the runs join back to the source.
function cut(source, language) {
  const runs = tokens(source, language);
  assert.equal(runs.map(([, text]) => text).join(""), source);
  runs.forEach(([, text], i) => {
    assert.ok(text !== "");
    assert.ok(i === 0 || runs[i - 1][0] !== runs[i][0], "neighbours of one kind are one run");
  });
  return runs;
}
const of = (source, language, kind) => cut(source, language).filter(([k]) => k === kind).map(([, text]) => text);

// The three samples as reference/samples.go writes them.
const curl = "# Add the credentials this operation requires; see the security schemes in the source bundle.\ncurl --globoff --request POST \"$API_BASE_URL\"'/v1/orders/{orderId}?lang={lang}' \\\n  --header 'Authorization: Bearer '\"$API_ACCESS_TOKEN\" \\\n  --header 'Idempotency-Key: {Idempotency-Key}' \\\n  --header 'Content-Type: application/json' \\\n  --data '{\n  \"note\": \"it'\\''s <ok> 中文\",\n  \"count\": 2,\n  \"paid\": false\n}'";
const goCode = "package main\n\nimport (\n\t\"fmt\"\n\t\"io\"\n\t\"net/http\"\n\t\"os\"\n\t\"strings\"\n)\n\nfunc main() {\n\t// Add the credentials this operation requires; see the security schemes in the source bundle.\n\tbody := strings.NewReader(`{\n  \"note\": \"it's <ok> 中文\",\n  \"count\": 2,\n  \"paid\": false\n}`)\n\trequest, err := http.NewRequest(\"POST\", os.Getenv(\"API_BASE_URL\")+\"/v1/orders/{orderId}?lang={lang}\", body)\n\tif err != nil {\n\t\tpanic(err)\n\t}\n\trequest.Header.Set(\"Authorization\", \"Bearer \"+os.Getenv(\"API_ACCESS_TOKEN\"))\n\trequest.Header.Set(\"Idempotency-Key\", \"{Idempotency-Key}\")\n\trequest.Header.Set(\"Content-Type\", \"application/json\")\n\tresponse, err := http.DefaultClient.Do(request)\n\tif err != nil {\n\t\tpanic(err)\n\t}\n\tdefer response.Body.Close()\n\tdata, err := io.ReadAll(response.Body)\n\tif err != nil {\n\t\tpanic(err)\n\t}\n\tfmt.Println(response.Status)\n\tfmt.Println(string(data))\n}\n";
const script = "// Add the credentials this operation requires; see the security schemes in the source bundle.\nconst response = await fetch(process.env.API_BASE_URL + \"/v1/orders/{orderId}?lang={lang}\", {\n  method: \"POST\",\n  headers: {\n    \"Authorization\": \"Bearer \" + process.env.API_ACCESS_TOKEN,\n    \"Idempotency-Key\": \"{Idempotency-Key}\",\n    \"Content-Type\": \"application/json\",\n  },\n  body: JSON.stringify({\n    \"note\": \"it's <ok> 中文\",\n    \"count\": 2,\n    \"paid\": false\n  }),\n});\nconsole.log(response.status, await response.text());\n";

// The developer portal colours the same languages in Go, and reads these too.
test("the cases shared with the developer portal", () => {
  for (const { name, language, source, runs } of JSON.parse(readFileSync(new URL("code_cases.json", import.meta.url)))) {
    assert.deepEqual(cut(source, language), runs, name);
  }
});

test("a curl sample", () => {
  assert.deepEqual(of(curl, "shell", "note"), [curl.split("\n")[0]]);
  assert.deepEqual(of(curl, "shell", "name"), ["curl", "$API_BASE_URL", "$API_ACCESS_TOKEN"]);
  assert.deepEqual(of(curl, "shell", "flag"), ["--globoff", "--request", "--header", "--header", "--header", "--data"]);
  const strings = of(curl, "shell", "string");
  assert.ok(strings.includes("'Idempotency-Key: {Idempotency-Key}'"));
  // The quoted body, with its escaped quote, is one string across lines.
  assert.equal(strings.at(-1), curl.slice(curl.indexOf("'{\n")));
});

test("a Go sample", () => {
  assert.deepEqual(of(goCode, "go", "note"), [goCode.split("\n").find((line) => line.startsWith("\t//")).slice(1)]);
  for (const name of ["main", "NewReader", "NewRequest", "Getenv", "Set", "Println"]) assert.ok(of(goCode, "go", "name").includes(name), name);
  for (const word of ["package", "import", "func", "if", "nil", "defer"]) assert.ok(of(goCode, "go", "word").includes(word), word);
  assert.ok(of(goCode, "go", "string").some((text) => text.startsWith("`{\n") && text.endsWith("}`")));
  assert.deepEqual(of(goCode, "go", "key"), []);
});

test("a TypeScript sample", () => {
  assert.deepEqual(of(script, "typescript", "key"),
    ["method", "headers", '"Authorization"', '"Idempotency-Key"', '"Content-Type"', "body", '"note"', '"count"', '"paid"']);
  assert.deepEqual(of(script, "typescript", "name"), ["fetch", "stringify", "log", "text"]);
  assert.deepEqual(of(script, "typescript", "number"), ["2"]);
  assert.deepEqual(of(script, "typescript", "word"), ["const", "await", "false", "await"]);
  assert.deepEqual(of('a ? "b" : "c"; case "d": x', "typescript", "key"), []);
  assert.deepEqual(of("type T = { a?: string; 'b': number }", "typescript", "key"), ["a", "'b'"]);
  assert.deepEqual(of("`one\n\\` two` /* three\n */ x", "typescript", "string"), ["`one\n\\` two`"]);
});

test("JSON", () => {
  const source = '{"a\\"b" :\r\n "c\\": d", "n": [-1.5e3, 0, true, null], "中": "😀"}';
  assert.deepEqual(of(source, "json", "key"), ['"a\\"b"', '"n"', '"中"']);
  assert.deepEqual(of(source, "json", "string"), ['"c\\": d"', '"😀"']);
  assert.deepEqual(of(source, "json", "number"), ["-1.5e3", "0"]);
  assert.deepEqual(of(source, "json", "word"), ["true", "null"]);
});

test("broken input", () => {
  assert.deepEqual(of('{"a": "b\n"c": 1', "json", "string"), ['"b']);
  assert.deepEqual(of('{"a": "b\n"c": 1', "json", "key"), ['"a"', '"c"']);
  assert.deepEqual(of('"ends in \\', "json", "string"), ['"ends in \\']);
  assert.deepEqual(of("x := `a\nb", "go", "string"), ["`a\nb"]);
  assert.deepEqual(of("x := \"a\ny()", "go", "string"), ['"a']);
  assert.deepEqual(of("echo 'a\nb", "shell", "string"), ["'a\nb"]);
  assert.deepEqual(of('echo "a\nb $X', "shell", "string"), ['"a\nb ']);
  assert.deepEqual(of("/* a\nb", "go", "note"), ["/* a\nb"]);
  assert.deepEqual(of("a: \"b\nc: d", "yaml", "key"), ["a", "c"]);
});

test("shell", () => {
  const source = "# c\nif true; then curl -X GET https://a.test/x#y --max-time=30 | jq .a; fi\nA=1 echo ${B} $1";
  assert.deepEqual(of(source, "shell", "note"), ["# c"]);
  assert.deepEqual(of(source, "shell", "flag"), ["-X", "--max-time"]);
  assert.deepEqual(of(source, "shell", "name"), ["true", "curl", "jq", "${B}", "$1"]);
  assert.deepEqual(of(source, "shell", "number"), ["30", "1"]);
});

test("YAML", () => {
  const source = [
    "openapi: 3.0.3 # version",
    "servers:",
    "  - url: https://a.test/b#c",
    '    "x y": \'it\'\'s: # not\'',
    "  - plain text: with 2 words",
    "description: |",
    "  a: # neither a key nor a comment",
    "",
    "    1",
    "flow: {a: 1, \"b\":true, c: [x, null, -2]}",
    "list:",
    "  - >- # folded",
    "    d: e",
    "  - key: |2",
    "      f: g",
    "    after: false",
    "long: \"first",
    "  second\"",
  ].join("\n");
  assert.deepEqual(of(source, "yaml", "key"),
    ["openapi", "servers", "url", '"x y"', "plain text", "description", "flow", "a", '"b"', "c", "list", "key", "after", "long"]);
  assert.deepEqual(of(source, "yaml", "note"), ["# version", "# folded"]);
  assert.deepEqual(of(source, "yaml", "string"),
    ["'it''s: # not'", "  a: # neither a key nor a comment\n\n    1", "    d: e", "      f: g", '"first\n  second"']);
  assert.deepEqual(of(source, "yaml", "number"), ["1", "-2"]);
  assert.deepEqual(of(source, "yaml", "word"), ["true", "null", "false"]);
  assert.deepEqual(of("a: |\r\n  b: c\r\nd: 1\r\n", "yaml", "key"), ["a", "d"]);
});

test("headers as lines of name and value", () => {
  const source = "Accept: application/json\r\n// X-Off: 1\r\n  X-Count :  12 \nX-Flag: true\nLink: <https://a.test/x>; rel=next\nno colon here\nX-Empty:\n\n";
  assert.deepEqual(of(source, "http", "key"), ["Accept", "X-Count ", "Link", "no colon here", "X-Empty", "X-Flag"].sort((a, b) => source.indexOf(a) - source.indexOf(b)));
  assert.deepEqual(of(source, "http", "note"), ["// X-Off: 1"]);
  assert.deepEqual(of(source, "http", "string"), ["application/json", "<https://a.test/x>; rel=next"]);
  assert.deepEqual(of(source, "http", "number"), ["12"]);
  assert.deepEqual(of(source, "http", "word"), ["true"]);
});

test("runs line by line", () => {
  const source = "a: |\n  b\n  c\n\nd: 1\n";
  const lines = lineRuns(source, "yaml");
  assert.equal(lines.length, 6);
  assert.equal(lines.map((runs) => runs.map(([, text]) => text).join("")).join("\n"), source);
  assert.deepEqual(lines[2], [["string", "  c"]]);
  assert.deepEqual(lines[3], []);
});

test("where JSON stops being JSON", () => {
  const at = (source) => {
    const fault = jsonFault(source);
    return fault && fault.line + ":" + fault.column + " " + fault.wants;
  };
  assert.equal(at('{"a": [1, -2.5e3, "x\\u00e9\\n", true, null, {}, []]}\n'), null);
  assert.equal(at('{\n  "a": 1,\n}'), "3:1 双引号括起来的名字");
  assert.equal(at('{\n  "a": 1\n  "b": 2\n}'), "3:3 逗号或 }");
  assert.equal(at('{\n  "a": abc\n}'), "2:8 一个值");
  assert.equal(at('{\n  "a" 1\n}'), "2:7 冒号");
  assert.equal(at('{\n  "a": [1, 2\n}'), "3:1 逗号或 ]");
  assert.equal(at('{\n  "a": 1\n\n'), "2:9 逗号或 }");
  assert.equal(at("{} {}"), "1:4 ");
  assert.equal(at("{'a': 1}"), "1:2 双引号括起来的名字或 }");
  assert.equal(at('["open'), "1:2 一个值或 ]");
});

test("jsonFault and JSON.parse agree on what is JSON", () => {
  const parts = ["{", "}", "[", "]", ",", ":", '"a"', '"\\n"', '"\\x"', "1", "-0", "01", "1.", "2e+1", "true", "nul", " ", "\n", '"', "\u00a0"];
  let seed = 11;
  let valid = 0;
  const pick = (size) => (seed = (seed * 48271) % 2147483647) % size;
  for (let round = 0; round < 60000; round++) {
    const source = Array.from({ length: 1 + pick(7) }, () => parts[pick(parts.length)]).join("");
    let parses = true;
    try { JSON.parse(source); } catch { parses = false; }
    if (parses) valid++;
    assert.equal(jsonFault(source) === null, parses, JSON.stringify(source));
  }
  assert.ok(valid > 1000, String(valid));
});

test("a long broken body is read once", () => {
  const started = performance.now();
  assert.equal(jsonFault('["' + "x\\n".repeat(300000) + '", ' + "[".repeat(300000)).wants, "一个值或 ]");
  assert.ok(performance.now() - started < 1000);
});

test("an address in parts", () => {
  const runs = (address, path) => {
    const cut = addressRuns(address, path);
    assert.equal(cut.map(([, text]) => text).join(""), address);
    return cut.filter(([kind]) => kind).map(([kind, text]) => kind + " " + text);
  };
  assert.deepEqual(runs("https://a.test/base/v1/orders/A%2F1/items/{itemId}?lang=zh&flag", "/v1/orders/{orderId}/items/{itemId}"),
    ["number A%2F1", "need {itemId}", "mut ?", "key lang", "mut =", "string zh", "mut &", "key flag"]);
  assert.deepEqual(runs("https://a.test/v1/files/7.json", "/v1/files/{id}.json"), ["number 7"]);
  assert.deepEqual(runs("https://a.test/v1/files/%7Bid%7D", "/v1/files/{id}"), ["need %7Bid%7D"]);
  assert.deepEqual(runs("https://a.test/elsewhere?a=b=c", "/v1/files/{id}"), ["mut ?", "key a", "mut =", "string b=c"]);
});

test("an unknown language is one run", () => {
  assert.deepEqual(tokens('{"a": 1}', "text"), [["", '{"a": 1}']]);
  assert.deepEqual(tokens("x", "constructor"), [["", "x"]]);
});

test("any mix of pieces joins back to the source", () => {
  const pieces = ['"', "'", "`", "\\", "\n", "\r\n", " ", "\t", "#", "//", "/*", "*/", ":", ": ", "- ", "|", ">", "{", "}", "[", "]", ",",
    "$", "${", "(", ")", "=", ";", "&", "?", "-", "--x", "1", "1.5e", "0x", "true", "if", "key", "中", "é", "😀", "\ud800", "\udc00", "\u0000", "\u2028"];
  let seed = 20261222;
  const random = (n) => { seed = (seed * 48271) % 2147483647; return seed % n; };
  for (let round = 0; round < 3000; round++) {
    const source = Array.from({ length: random(60) }, () => pieces[random(pieces.length)]).join("");
    for (const language of languages) cut(source, language);
  }
});

// This much takes tens of milliseconds; a quadratic rule would take many seconds.
test("the worst input stays linear", () => {
  const size = 1 << 18;
  const units = ['"', "\\", " ", "a", "'", "`", '"\\', "- ", "[", "{,", "|", "|\n", "a: |\n", "$", '"$', "-", "1", "a ", '"a" ', "/*", ": ", "\n", ' "\n', " #", "a:"];
  for (const language of languages) {
    for (const unit of units) {
      const source = unit.repeat(Math.ceil(size / unit.length)).slice(0, size);
      const started = performance.now();
      const runs = tokens(source, language);
      const took = performance.now() - started;
      assert.ok(took < 1500, `${language} ${JSON.stringify(unit)} took ${took.toFixed(0)} ms`);
      assert.equal(runs.reduce((n, [, text]) => n + text.length, 0), size);
    }
  }
});
