import { badge, button, facts, howTo, methodTag, node, statuses, timestamp } from "./workbench.js";

const categories = {
  SECURITY_MANDATORY: "安全", INTEGRITY_MANDATORY: "完整性", CONTRACT_COMPATIBILITY: "兼容性", QUALITY: "质量",
};
const severities = { BLOCK: "阻断", WARN: "警告" };

// What each rule of a check asks for, said for whoever reads the result and
// did not write the rule: its name, what it means, and what to do about a
// contract that does not pass it. The server describes its rules in English,
// for those who maintain them; a rule that is not listed here is shown by
// that description. unknown and notRun say why such a rule has no result,
// where that differs from the other rules. outside is said of the rules no
// check runs, because what they are about does not exist yet when a revision
// is checked: where each is enforced instead, as F04 §11.4 has it. Since
// management API 0.42.0 the server marks them outside_check as well.
const ruleTexts = {
  "F04-GOV-001": {
    name: "规范版本受支持",
    meaning: "只检查 OpenAPI 3.1（3.1.0、3.1.1、3.1.2）的 HTTP 契约和 AsyncAPI 3.1.0 的事件契约，入口文件要声明其中的版本。",
    fix: "把入口文件里的版本改成 openapi: 3.1.0、3.1.1 或 3.1.2（事件契约为 asyncapi: 3.1.0），其余写法按该版本调整后重新导入。",
  },
  "F04-GOV-002": {
    name: "契约写明 API 的名称和版本",
    meaning: "入口文件的 info 里要有不为空的 title 和 version。",
    fix: "补上 info.title 和 info.version 后重新导入。",
  },
  "F04-GOV-003": {
    name: "每个接口都有固定的标识",
    meaning: "每个接口要有 operationId。不同草稿和版本之间靠它认出同一个接口，所以定下后不要改。",
    fix: "给下面列出的接口补上 operationId 后重新导入。",
  },
  "F04-GOV-004": {
    name: "契约里没有凭据",
    meaning: "契约发布后全文可见，注释和示例也在内，所以不能出现令牌、密钥或密码。",
    fix: "删掉下面各行里的凭据后重新导入；需要举例时，用以 DESIGN_EXAMPLE 开头的占位符代替。如果是真实凭据，还应作废并更换它。",
  },
  "F04-GOV-005": {
    name: "引用不指向契约之外",
    meaning: "$ref 只能指向这次一起导入的文件，不能指向网址、绝对路径、上级目录或没有提交的文件。",
    fix: "把被引用的内容放进这次导入的文件里，并把 $ref 改成指向它。",
  },
  "F04-GOV-006": {
    name: "每个接口都要求认证",
    meaning: "每个接口都要声明调用方需要的认证方式：写在接口上，或在整份契约上统一写一次。声明为“无需认证”不算。",
    fix: "给下面列出的接口声明认证方式后重新导入。接口确实不需要认证时（如健康检查），这份契约通不过这条规则，可以把这些接口移出契约。",
  },
  "F04-GOV-007": {
    name: "错误响应使用标准错误格式",
    meaning: "4xx、5xx 和 default 响应应提供 application/problem+json（RFC 9457）格式的响应体。",
    fix: "把下面列出的错误响应改成 application/problem+json 后重新导入。",
  },
  "F04-GOV-008": {
    name: "接口标识不重复",
    meaning: "一个 operationId 只能属于一个接口。",
    fix: "给下面列出的接口换一个没有用过的 operationId 后重新导入。",
  },
  "F04-GOV-009": {
    name: "文件格式正确，读法唯一",
    meaning: "每个文件是一份合法的 YAML 或 JSON 文档，没有重复的键、不是字符串的键、YAML 别名或自定义标签。",
    fix: "按下面列出的位置修正文件后重新导入。",
  },
  "F04-GOV-010": {
    name: "契约里没有内网地址",
    meaning: "契约可能对外发布，不能出现内网主机的地址，例如 localhost、私有网段的 IP，或以 .internal、.local 结尾的域名。",
    fix: "删掉下面各行里的内网地址，或换成对外可用的地址，然后重新导入。",
  },
  "F04-GOV-011": {
    name: "契约符合官方规范",
    meaning: "契约按官方的 OpenAPI 3.1（事件契约为 AsyncAPI 3.1.0）结构定义校验。",
    fix: "按下面列出的位置改成规范允许的写法后重新导入。",
  },
  "F04-GOV-012": {
    name: "引用完整，数量在限额内",
    meaning: "契约里的 $ref 都能在导入的文件中找到，没有无法结束的循环，数量不超过导入限额。",
    fix: "检查 $ref 指向的位置是否存在、有没有不经过任何字段或数组元素就绕回自己的引用；引用太多时把契约拆小。",
  },
  "F04-GOV-013": {
    name: "与基线兼容",
    meaning: "与选作基线的草稿或版本对比，看有没有会让现有调用方出错的变化。",
    fix: "把下面列出的变化改回兼容的写法后重新导入；确实要做不兼容的变更时，发布时填写理由豁免。",
    unknown: "对比结果是“有风险”或“无法判断”，需要人来确认：看「兼容性比较」里列出的变化，可以接受的话，发布时填写理由豁免。",
    notRun: "运行检查时没有选兼容性对比基线，所以没有执行。",
  },
  "F04-GOV-014": {
    name: "来源、草稿和版本的摘要一致",
    outside: "不在检查中执行：生成版本时绑定草稿的摘要，读出制品时重新核对。",
  },
  "F04-GOV-015": {
    name: "发布范围、并发更新和访问阻断已核对",
    outside: "不在检查中执行：每次发布时核对发布目标、资产和槽位代数，读取时检查访问阻断。",
  },
  "F04-GOV-016": {
    name: "版本所依据的检查、策略和豁免相符",
    outside: "不在检查中执行：生成版本时核对所依据的检查、现行策略和豁免。",
  },
  "F04-GOV-017": {
    name: "示例和说明展示前经过 HTML 清理",
    outside: "不在检查中执行：由门户保证，展示契约里的文字时不把它当作 HTML。",
  },
  "F04-GOV-018": {
    name: "检查发现记有工具版本和输入摘要",
    outside: "不在检查中执行：每次检查都记下所用工具的版本和输入摘要，由检查记录本身满足。",
  },
  "F04-GOV-019": {
    name: "产品规则没有放松全局强制要求",
    outside: "目前不适用：现在只有全局规则，没有产品自己的规则。",
  },
  "F04-GOV-020": {
    name: "不支持的规范和无法解析的内容不会发布",
    outside: "不在检查中执行：导入时只接受受支持的规范，规范版本或格式判断不了的契约不能生成版本。",
  },
  "F04-GOV-025": {
    name: "评审人是独立的授权人员",
    outside: "不再适用：发布流程已经不设评审人。",
  },
  "F04-GOV-026": {
    name: "私有 API 不出现在公开门户的搜索和索引里",
    outside: "目前不适用：还没有公开门户和搜索。",
  },
  "F04-GOV-027": {
    name: "外部系统不可用时不把它的数据当作最新",
    outside: "不在检查中执行：发布后，交付和边缘传播的状态读不到时如实显示为未知。",
  },
  // The rules of an external provider API (ADR-0009 §2).
  "F04-GOV-029": {
    name: "接口标识是网关能路由的格式",
    meaning: "外部提供方 API 的 operationId 会成为网关路由的一部分，只能用 3 到 128 个小写字母、数字、_、. 和 -，以字母开头。",
    fix: "把下面列出的 operationId 改成这个格式后重新导入。operationId 定下后不要再改。",
  },
  "F04-GOV-030": {
    name: "路径都在提供方的网关入口下",
    meaning: "IDP 工作负载经出站网关调用提供方，每条路径都要以 /providers/{提供方}/ 开头，提供方是登记资产时填的那个。",
    fix: "把下面列出的路径移到 /providers/{提供方}/ 下后重新导入。",
  },
  "F04-GOV-031": {
    name: "写明提供方的认证方式",
    meaning: "契约顶层要有 x-idp-provider-auth，说明网关带什么凭据调用提供方：auth_scheme 是网关的五种方式之一，只用登记的五个键，不写凭据本身。",
    fix: "按下面列出的问题修正 x-idp-provider-auth 后重新导入。",
  },
  "F04-GOV-032": {
    name: "契约里没有网关拒收的敏感值",
    meaning: "password、client_secret、api_key、access_token、authorization 等九个键，在任何文件的任何位置都不能带值；它们作为 Schema 的属性名出现没有关系。",
    fix: "删掉下面各处的值后重新导入。如果是真实凭据，还应作废并更换它。",
  },
  // The rules of an API of IDP that an ingress publishes (ADR-0010 §6).
  "F04-GOV-033": {
    name: "每个路径网关都能开放",
    meaning: "入口网关按契约里的路径开放接口。契约至少要有一个接口，至多 1000 个路径；每段只用字母、数字和 . _ ~ -，不以点开头；参数要占一整段；每个路径至少有一个网关支持的方法（GET、HEAD、OPTIONS、POST、PUT、PATCH、DELETE）。",
    fix: "按下面列出的问题改契约后重新导入；路径超过 1000 个时把 API 拆开。",
  },
  "F04-GOV-034": {
    name: "形状相同的路径不共用方法",
    meaning: "只有参数名不同的两个路径匹配同样的请求，它们不能有同一个方法。",
    fix: "下面列出的接口和另一个重复，删掉一个或合并两个路径后重新导入。",
  },
  "F04-GOV-035": {
    name: "不声明网关专用的请求头",
    meaning: "x-idp- 开头的请求头由网关按调用方的令牌填写，调用方传来的值会被替换。",
    fix: "把下面接口里这样的请求头改名或删掉后重新导入。",
  },
};

// ruleText is what the page says of a rule: at least a name.
export function ruleText(rule) {
  return ruleTexts[rule.rule_id] || { name: rule.description || rule.rule_id };
}

const credentialKinds = {
  "bearer token": "Bearer 令牌", "secret assigned to a name": "写在名称后面的密钥", "private key": "私钥",
  "JSON Web Token": "JWT", "AWS access key": "AWS 访问密钥", "GitHub token": "GitHub 令牌", "GitLab token": "GitLab 令牌",
  "Slack token": "Slack 令牌", "password in a URL": "URL 里的密码",
};

// The sentences the evaluators write into findings, and the same in Chinese.
// A sentence that is not among them is shown as it came.
const findingTexts = [
  [/^the contract has no operation under paths,/, () => "契约的 paths 下没有任何接口。"],
  [/^the contract has more than (\d+) paths,/, m => "契约的路径超过 " + m[1] + " 个。"],
  [/^the ingress cannot publish the path (".*");/, m => "网关开放不了路径 " + m[1] + "。"],
  [/^(\S+) (".*") matches the same requests as an earlier path with that method;/,
    m => m[1] + " " + m[2] + " 和前面另一个路径匹配同样的请求。"],
  [/^(\S+) (".*") declares a request header whose name begins with x-idp-;/,
    m => m[1] + " " + m[2] + " 声明了 x-idp- 开头的请求头。"],
  [/^the entrypoint does not declare (OpenAPI|AsyncAPI) ([\d.]+),/, m => "入口文件没有声明 " + m[1] + " " + m[2] + "。"],
  [/^the entrypoint has no info object;/, () => "入口文件没有 info。"],
  [/^info\.(title|version) is missing or is not a text;/, m => "info." + m[1] + " 没有填写，或者不是文本。"],
  [/^the operation has no operationId;/, () => "这个接口没有 operationId。"],
  [/^operations is not a map from the identifier of an operation to the operation$/, () => "operations 应是从操作标识到操作的映射。"],
  [/^the operationId is already used by the operation at line (\d+) of (.+); an operationId names one operation$/,
    m => "这个 operationId 已经被 " + m[2] + " 第 " + m[1] + " 行的接口用了。"],
  [/^no security requirement applies to the operation;/, () => "这个接口没有要求任何认证。"],
  [/^the operation states no security and is offered on no server;/, () => "这个操作没有声明认证，也没有指定服务器。"],
  [/^the operation states no security, and neither does the server at line (\d+) of (.+) it is offered on;/,
    m => "这个操作没有声明认证，它所在的服务器（" + m[2] + " 第 " + m[1] + " 行）也没有。"],
  [/^the error response does not offer application\/problem\+json/, () => "这个错误响应没有提供 application/problem+json。"],
  [/^the reference leads outside the files of the source:/, () => "这个引用指向了这次导入的文件之外。"],
  [/^the file is named as JSON and is not valid JSON$/, () => "文件名是 JSON，内容却不是合法的 JSON。"],
  [/^the file is not one well-formed YAML or JSON document$/, () => "文件不是一份格式正确的 YAML 或 JSON 文档。"],
  [/^the file holds more than one document;/, () => "文件里有多份文档，一个文件只能有一份。"],
  [/^the entrypoint is not a mapping;/, () => "入口文件的最外层不是键值结构。"],
  [/^the document uses a YAML alias;/, () => "这里用了 YAML 别名，请在用到的地方直接写出内容。"],
  [/^the document uses a YAML tag that plain JSON has no value for$/, () => "这里用了 JSON 无法表示的 YAML 标签。"],
  [/^a key of a mapping is not a string;/, () => "这里有不是字符串的键，请给它加上引号，例如 '200'。"],
  [/^a key is repeated in a mapping,/, () => "同一个键写了两次，其中一个值会被丢掉。"],
  [/^the line holds what has the form of a credential \((.+)\); remove it/,
    m => "这一行有形似凭据的内容（" + m[1].split(", ").map(kind => credentialKinds[kind] || kind).join("、") + "）。"],
  [/^the line holds a URL of a host inside a private network/, () => "这一行有内网主机的地址。"],
  [/^the entrypoint has a value that cannot be validated as JSON$/, () => "入口文件里有无法校验的值。"],
  [/^the value does not satisfy the official (OpenAPI 3\.1|AsyncAPI 3\.1\.0) schema$/, m => "这里的写法不符合官方 " + m[1] + " 规范。"],
  [/^the recorded reference closure could not be verified within the import bounds$/, () => "契约的引用没能在导入限额内核对完整。"],
  [/^the change is backward-incompatible \((\w+)\)$/, m => "这处变化不向后兼容（" + m[1] + "）。"],
  // The rules of an external provider API.
  [/^the operationId ("[^"]*") is not one the egress gateway routes;/,
    m => "operationId " + m[1] + " 不是网关能路由的格式：用 3 到 128 个小写字母、数字、_、. 和 -，以字母开头。"],
  [/^the path ("[^"]*") is not under (\S+), where IDP workloads/,
    m => "路径 " + m[1] + " 不在 " + m[2] + " 下，IDP 工作负载经出站网关在那里调用提供方。"],
  [/^the document does not say how the provider is called;/, () => "契约没有说明怎样调用提供方：在顶层写 x-idp-provider-auth 和它的 auth_scheme。"],
  [/^x-idp-provider-auth is a mapping of the registered keys$/, () => "x-idp-provider-auth 应是由登记的键组成的映射。"],
  [/^x-idp-provider-auth holds only ([^;]+); ("[^"]*") is none of them/,
    m => "x-idp-provider-auth 只能有 " + m[1].split(", ").join("、") + "；" + m[2] + " 不在其中，凭据也不能写进契约。"],
  [/^auth_scheme is one of the credential schemes of the gateway: (.+)$/, m => "auth_scheme 应是网关的凭据方式之一：" + m[1].split(", ").join("、") + "。"],
  [/^credential_in is header or query$/, () => "credential_in 只能是 header 或 query。"],
  [/^credential_in names where the credential goes;/, () => "写了 credential_in，还要用 credential_name 写明凭据放在哪个名字下。"],
  [/^scheme_prefix is a text$/, () => "scheme_prefix 应是文本。"],
  [/^oauth2_scopes is a list of scope names$/, () => "oauth2_scopes 应是 scope 名称的列表。"],
  [/^the key ("[^"]*") carries a value; the egress gateway refuses it/,
    m => "键 " + m[1] + " 带着值。出站网关拒收这样的契约：契约只描述凭据，不能包含凭据。"],
];

function findingText(message) {
  for (const [shape, say] of findingTexts) {
    const match = shape.exec(message);
    if (match) return say(match);
  }
  return message;
}

const methods = new Set(["get", "put", "post", "delete", "options", "head", "patch", "trace"]);
const unescaped = segment => segment.replaceAll("~1", "/").replaceAll("~0", "~");

// findingView is one finding of a rule: the operation it is about, by its
// method, path and name, where the place the finding points at is in one;
// then what was found; then the file and line, for whoever edits the
// contract. Elsewhere in the document the place is the pointer as it came.
// names resolves to the names of the revision's operations by "GET /path".
function findingView(finding, names) {
  const found = node("p", "", "finding");
  const [, section, path, method, ...rest] = (finding.pointer || "").split("/");
  if (section === "paths" && methods.has(method)) {
    const address = unescaped(path);
    const name = node("strong");
    const place = node("span", "", "finding-place");
    place.append(methodTag(method.toUpperCase()), node("code", address), name);
    names?.then(known => {
      name.textContent = known.get(method.toUpperCase() + " " + address) || "";
    }, () => {});
    if (rest[0] === "responses" && rest[1]) place.append(node("span", "的 " + unescaped(rest[1]) + " 响应"));
    found.append(place);
  } else if (section === "paths" && path && method === undefined) found.append(node("code", unescaped(path), "finding-place"));
  else if (finding.pointer) found.append(node("code", finding.pointer, "digest"));
  found.append(node("span", findingText(finding.message)));
  const source = finding.path + (finding.line ? " 第 " + finding.line + " 行" : "");
  if (source) found.append(node("span", source, "finding-source"));
  return found;
}

// Findings beyond these are folded away where the page offers to show them.
const foldedAbove = 5;
const unfoldedAtOnce = 20;

// ruleEntry is a rule of a check as the page lists it: its result, its name
// and, in small print, the identifier the registry gives it. A rule that did
// not pass also says what it asks for and what to do, and lists what was
// found, no more than limit of it; more says where the rest is, or, with
// unfold, the rest is shown a part at a time.
export function ruleEntry(rule, findings, { names, traits = [], limit = Infinity, more = "", unfold = false } = {}) {
  const text = ruleText(rule);
  const entry = node("li");
  entry.dataset.state = rule.status;
  const line = node("div", "", "rule-line");
  const marks = node("span", "", "rule-traits");
  marks.append(node("span", rule.rule_id, "rule"), traits.length ? " · " + traits.join(" · ") : "");
  line.append(badge(rule.status), node("strong", text.name, "rule-name"), marks);
  entry.append(line);
  const explain = (lead, words) => {
    const item = node("p", "", "rule-description");
    if (lead) item.append(node("strong", lead));
    item.append(words);
    entry.append(item);
  };
  if (rule.status === "NOT_RUN" && (text.notRun || text.outside)) explain("", text.notRun || text.outside);
  if (!["FAIL", "WARN", "UNKNOWN"].includes(rule.status)) return entry;
  if (text.meaning) explain("", text.meaning);
  if (rule.status === "UNKNOWN") {
    explain("为什么没有结论：", text.unknown ||
      "契约里有检查读不明白的地方，通常是文件格式或引用有问题。先处理其他没有通过的规则，重新导入后再检查。");
  } else if (text.fix) explain("怎么处理：", text.fix);
  if (rule.status !== "WARN") entry.append(howTo("rule", "发布被挡住时看这里"));
  if (rule.status === "WARN") explain("", "这是警告，不妨碍生成版本。");
  for (const finding of findings.slice(0, limit)) entry.append(findingView(finding, names));
  if (findings.length <= limit) return entry;
  if (!unfold) {
    explain("", "还有 " + (findings.length - limit) + " 处。" + more);
    return entry;
  }
  let shown = limit;
  const rest = button("", "small ghost findings-more");
  const words = node("span");
  rest.append(words);
  const say = () => {
    const left = findings.length - shown;
    words.textContent = "再显示 " + Math.min(left, unfoldedAtOnce) + " 处（还有 " + left + " 处）";
  };
  rest.onclick = () => {
    const added = findings.slice(shown, shown + unfoldedAtOnce).map(finding => findingView(finding, names));
    shown += added.length;
    rest.before(...added);
    // The focus moves on to what was brought.
    added[0].tabIndex = -1;
    added[0].focus({ preventScroll: true });
    if (shown >= findings.length) rest.remove();
    else say();
  };
  say();
  entry.append(rest);
  return entry;
}

// checkReading is what the page says a check came to. Since management API
// 0.42.0 Fabric leaves the ten rules of the baseline that are enforced
// elsewhere (F04 §11.4, outside_check) out of a check's status, and a check
// whose own rules passed is PASS. UNKNOWN still stands for two things that
// differ to whoever reads it: a rule that could not be judged, which stands
// in the way of a release, and a rule of the check that was not run, such as
// the comparison of a check without a baseline; a check made before 0.42.0
// is UNKNOWN for the ten rules as well. The summary of the check tells the
// two apart: where no rule failed and none is without a conclusion, the
// reading says so, and says of the rules that warn that they do. Without a
// summary the reading is the status. It says that a check passed only where
// Fabric does.
export function checkReading(run) {
  const { status, summary } = run;
  if (status !== "UNKNOWN" || !summary) return { state: status, label: statuses[status] || status };
  if (summary.unknown > 0) return { state: "UNKNOWN", label: summary.unknown + " 条没有结论" };
  return summary.warn > 0 ? { state: "WARN", label: "部分规则没执行，有警告" } : { state: "PASS", label: "部分规则没执行，其余通过" };
}

// checkBadge names what a check came to, as checkReading reads it.
export function checkBadge(run) {
  const { state, label } = checkReading(run);
  return badge(state, label);
}

// conclusionNote says what a check evaluated and what it did not. Of a check
// that passed or warned, it names the rules enforced outside the check, and
// that the check passing says nothing of them. Of a check Fabric concluded
// UNKNOWN, it says what was evaluated and what was not, and whether that
// stands in the way of a release. A rule that blocks and was not run does,
// unless it is one of those enforced outside a check. A check made before
// management API 0.42.0 marks no rule outside_check: it was made under a
// policy that is no longer current, and no release rests on it.
function conclusionNote(check) {
  const { status, summary } = check.check_run;
  const notRun = check.outcomes.filter(rule => rule.status === "NOT_RUN");
  if (status === "PASS" || status === "WARN") {
    if (!notRun.length) return null;
    return node("p", "另有 " + notRun.length + " 条规则不在检查中执行：它们在生成版本、发布等环节把关，或者现在不适用，" +
      "各条的说明见下面。检查“" + statuses[status] + "”只说明契约文档的规则，不代表生成版本、发布或渲染也已通过。", "check-note");
  }
  if (status !== "UNKNOWN") return null;
  const results = [summary.pass + " 条通过"];
  if (summary.warn) results.push(summary.warn + " 条警告");
  if (summary.unknown) results.push(summary.unknown + " 条没能得出结论");
  let text = "这次检查执行了 " + (summary.pass + summary.warn + summary.unknown) + " 条规则：" + results.join("，") + "，没有失败。";
  const before = !check.outcomes.some(rule => rule.outside_check);
  const elsewhere = notRun.filter(rule => rule.outside_check || ruleText(rule).outside || ruleText(rule).notRun);
  const missing = notRun.filter(rule => !elsewhere.includes(rule) && rule.severity === "BLOCK");
  if (notRun.length) {
    text += "另有 " + notRun.length + " 条规则没有在检查中执行" +
      (elsewhere.length === notRun.length ? "：它们在生成版本、发布等环节把关，或者这次不适用，各条的说明见下面。" : "。");
  }
  text += "检查负责的规则只要有一条没有执行或没有结论，Fabric 就把整次检查记为“未知”，而不是“通过”。";
  if (before) text += "这次检查是在管理 API 0.42.0 之前完成的，那时在检查之外执行的规则也算在内；所依据的策略已经不是现行的，生成版本前要重新运行检查。";
  else if (summary.unknown) text += "没有结论的规则要先处理，见下面标为“未知”的规则。";
  else if (missing.length) text += "其中 " + missing.length + " 条本应在检查中执行，生成版本会因此被拒绝。";
  else text += "这不妨碍生成版本。";
  return node("p", text, "check-note");
}

// blockers splits the rules that stand between a check and a release as the
// release gate does: every rule that failed or could not be judged, whatever
// its severity, since a rule that warns can still be UNKNOWN. The waivable
// ones are waived by name; any other one refuses the release.
export function blockers(check) {
  const open = check.outcomes.filter(rule => rule.status === "FAIL" || rule.status === "UNKNOWN");
  return { waivable: open.filter(rule => rule.waivable), unwaivable: open.filter(rule => !rule.waivable) };
}

// waivableNow are the rules whose reasons can be asked for before a contract is
// published: those the latest check found, where it compared with the revision
// the publication compares with and no rule stops it for good. Every other
// time only the check of the publication itself says what is open.
export function waivableNow(check, baseline = "") {
  const { waivable, unwaivable } = blockers(check);
  const compared = check.check_run.compatibility?.baseline.revision_id || "";
  return unwaivable.length || compared !== (baseline || "") ? [] : waivable;
}

// checkDetail shows one recorded check: what it ran on and with, then each
// rule's result and findings, grouped by the kind of rule. names resolves to
// the names of the operations of the revision that was checked.
export function checkDetail(check, names) {
  const run = check.check_run;
  const { summary } = run;
  const box = node("div", "", "check-detail");
  const counts = node("span", "", "tally");
  for (const [state, label, count] of [
    ["PASS", "通过", summary.pass], ["WARN", "警告", summary.warn], ["FAIL", "失败", summary.fail],
    ["UNKNOWN", "未知", summary.unknown], ["NOT_RUN", "未执行", summary.not_run], ["FINDINGS", "发现", summary.finding_count],
  ]) {
    const item = node("span", label + " " + count, "tally-item");
    item.dataset.state = count ? state : "NONE";
    counts.append(item);
  }
  box.append(facts([
    ["结论", checkBadge(run)],
    ["完成时间", timestamp(run.completed_at)],
    ["策略", run.policy_set_id],
    ["工具", run.tool_manifest.map(tool => tool.name + " " + tool.version).join("，")],
    ["规则结论", counts],
    ["策略摘要", node("code", run.policy_digest, "digest")],
    ["输入摘要", node("code", run.input_digest, "digest")],
  ], "facts compact"));
  const note = conclusionNote(check);
  if (note) box.append(note);

  const groups = new Map();
  for (const rule of check.outcomes) groups.set(rule.category, [...(groups.get(rule.category) || []), rule]);
  for (const [category, rules] of groups) {
    box.append(node("h4", (categories[category] || category) + "（" + rules.length + "）", "check-group"));
    const list = node("ul", "", "rules");
    for (const rule of rules) {
      const traits = [severities[rule.severity] || rule.severity, rule.waivable ? "可豁免" : "不可豁免"];
      if (rule.finding_count) traits.push(rule.finding_count + " 项发现");
      if (rule.tool) traits.push(rule.tool.name + " " + rule.tool.version);
      list.append(ruleEntry(rule, check.findings.filter(item => item.rule_id === rule.rule_id), { names, traits, limit: foldedAbove, unfold: true }));
    }
    box.append(list);
  }
  return box;
}
