import { shortTime } from "./date-model.js";
import { api, confirmChange, field, fill, loading, node, segment, statuses, timestamp } from "./workbench.js";
import { blockers, checkReading, ruleEntry, ruleText } from "./checks.js";

const versionPattern = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;
// The findings shown of a rule that keeps the form shut; the check has the rest.
const shownFindings = 5;

// releaseForm prepares a release of one revision on one of its checks. The
// rules of the check that failed or could not be judged are waived here, each
// for a reason, as the release gate asks; one that nothing waives keeps the
// form shut, and says what it asks for, where the contract falls short of it
// and what to do. Whether the check is of today's policy and tools only the
// server knows, so that refusal is shown when it comes. names resolves to the
// names of the revision's operations.
export function releaseForm({ productName, asset, revision, path, releasePath, sequenceOf, signal, onPrepared, names }) {
  const form = node("form", "", "form release-form");
  const check = node("select");
  check.required = true;
  const compared = node("p", "", "hint");
  const rules = node("div");
  const version = node("input");
  version.required = true;
  version.maxLength = 64;
  version.autocomplete = "off";
  version.spellcheck = false;
  const submit = node("button", "生成版本", "primary");
  submit.type = "submit";
  const message = node("p", "", "status-line");
  message.setAttribute("role", "status");
  form.append(field("依据的检查", check, "release-check"), compared, rules, field("版本号", version, "release-version"), submit, message);

  let checks = [];
  let detail = null;
  let reasons = [];
  let blocked = false;
  let working = false;
  let request;

  function note(text, error = false) {
    message.textContent = text;
    message.classList.toggle("publication-error", error);
  }

  function sync() {
    check.disabled = working || !checks.length;
    version.disabled = working;
    for (const { input } of reasons) input.disabled = working;
    submit.disabled = working || !detail || blocked;
  }

  // A check made under an earlier policy can read the same as a current one;
  // the start of its policy digest tells them apart.
  const label = item => checkReading(item).label + " · " + shortTime(item.completed_at) +
    " · 策略 " + item.policy_digest.slice("sha256:".length, "sha256:".length + 8) +
    (item.compatibility ? " · 对比草稿 " + (sequenceOf(item.compatibility.baseline.revision_id) ?? "?") : "");

  function showRules() {
    const { waivable, unwaivable } = blockers(detail);
    const baseline = detail.check_run.compatibility?.baseline.revision_id;
    compared.textContent = baseline ? "兼容性对比基线：草稿 " + (sequenceOf(baseline) ?? "?") + "。" :
      "此检查未做兼容性对比。替换由另一份草稿生成、已发布的版本时，须以那份草稿为基线检查。";
    blocked = unwaivable.length > 0;
    reasons = [];
    if (blocked) {
      const list = node("ul", "", "rules");
      for (const rule of unwaivable) {
        list.append(ruleEntry(rule, detail.findings.filter(item => item.rule_id === rule.rule_id), {
          names, traits: ["不可豁免"], limit: shownFindings, more: "其余的在「检查」里这次检查的详情中。",
        }));
      }
      rules.replaceChildren(node("p", "这次检查有 " + unwaivable.length +
        " 条不可豁免的规则没有通过，所以不能生成版本。请按下面的说明修改契约，重新导入并检查后再生成。", "notice error"), list);
      return;
    }
    if (!waivable.length) {
      rules.replaceChildren(node("p", "此检查没有失败或未知的规则，无需豁免。", "notice ok"));
      return;
    }
    const waivers = node("fieldset", "", "waivers");
    waivers.append(node("legend", "豁免（每条规则填写一行理由）"));
    for (const rule of waivable) {
      const input = node("input");
      input.required = true;
      input.maxLength = 1000;
      input.autocomplete = "off";
      const text = ruleText(rule);
      const box = field("「" + text.name + "」的豁免理由", input, "waiver-" + rule.rule_id);
      box.append(node("small", [rule.rule_id, statuses[rule.status], rule.finding_count ? rule.finding_count + " 项发现" : "",
        (rule.status === "UNKNOWN" && text.unknown) || text.meaning].filter(Boolean).join(" · "), "hint"));
      reasons.push({ rule, input });
      waivers.append(box);
    }
    rules.replaceChildren(waivers);
  }

  async function choose() {
    request?.abort();
    request = new AbortController();
    const current = AbortSignal.any([request.signal, signal]);
    detail = null;
    blocked = false;
    reasons = [];
    compared.textContent = "";
    rules.replaceChildren(check.value ? loading("正在读取检查…") : node("p", "请先由作者运行检查。", "empty"));
    sync();
    if (!check.value) return;
    try {
      const result = await api(path + "/check-runs/" + segment(check.value), { signal: current });
      if (current.aborted) return;
      detail = result;
      showRules();
    } catch (error) {
      if (!current.aborted) rules.replaceChildren(node("p", error.message, "notice error"));
    } finally {
      if (!current.aborted) sync();
    }
  }

  form.onsubmit = async event => {
    event.preventDefault();
    if (submit.disabled) return;
    const chosen = version.value.trim();
    if (!versionPattern.test(chosen)) {
      note("版本须以字母或数字开头，只含字母、数字和 . _ + -，最长 64 个字符。", true);
      return;
    }
    const waivers = reasons.map(({ rule, input }) => ({ rule_id: rule.rule_id, reason: input.value.trim() }));
    if (waivers.some(waiver => !waiver.reason)) {
      note("请填写所有豁免理由。", true);
      return;
    }
    note("");
    const run = detail.check_run;
    working = true;
    sync();
    try {
      const values = [
        ["产品", productName],
        ["API 资产", asset.display_name],
        ["草稿", "草稿 " + revision.revision_sequence],
        ["检查", checkReading(run).label + " · " + timestamp(run.completed_at)],
        ["版本", chosen],
        ["豁免规则", reasons.length ? reasons.map(({ rule }) => ruleText(rule).name + "（" + rule.rule_id + "）").join("，") : "无"],
      ];
      if (!(await confirmChange("确认生成版本", values, "确认生成", signal,
        "版本记录所依据的检查和豁免理由，生成后不能更改。"))) return;
      note("正在生成版本…");
      const data = { revision_id: revision.revision_id, check_run_id: run.check_run_id, version: chosen };
      if (waivers.length) data.waivers = waivers;
      const { status, body } = await api(releasePath, { signal, data, withStatus: true });
      version.value = "";
      for (const { input } of reasons) input.value = "";
      note(status === 200 ? "同一草稿、检查和豁免的版本 " + body.version + " 已有记录。" : "版本 " + body.version + " 已就绪。");
      await onPrepared(body);
    } catch (error) {
      if (!signal.aborted) note(error.message, true);
    } finally {
      working = false;
      // The disabled button lost the focus behind the dialog.
      if (!signal.aborted) {
        sync();
        if (document.activeElement === document.body) version.focus();
      }
    }
  };
  check.onchange = () => {
    note("");
    choose();
  };

  return {
    element: form,
    // setChecks lists the revision's checks newest first and chooses the
    // given one, or else the latest.
    setChecks(items, chosen) {
      checks = items;
      fill(check, checks, "check_run_id", label, checks.length ? "" : "这份草稿还没有检查");
      if (checks.some(item => item.check_run_id === chosen)) check.value = chosen;
      choose();
    },
  };
}
