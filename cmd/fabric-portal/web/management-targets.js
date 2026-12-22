import { targetName } from "./board-model.js";
import { api, button, card, confirmChange, facts, field, fill, list, node, productPath, segment, timestamp } from "./workbench.js";
import { readDetails } from "./evidence.js";
import { liveStatus, selectControl, setStatus, settingsForm, textControl } from "./management-fields.js";

const audiences = { internal: "内部", partner: "伙伴", public: "公开" };
const environments = { sandbox: "沙箱", production: "生产" };
const scopeLabel = item => audiences[item.audience] + " / " + environments[item.environment];
const docsControl = (value = "") => textControl(2048, { type: "url", value, required: false });

export function publicationSettings({ product, productName, signal }) {
  const base = productPath(product);
  const audiencePath = base + "/audience-configs";
  const targetPath = base + "/publication-targets";
  const refresh = button("刷新", "small secondary", "refresh");
  const configCard = card("受众配置", { level: "h2", iconName: "asset", actions: [refresh] });
  const targetCard = card("发布目标", { level: "h2", iconName: "publish" });
  const element = node("div", "", "management-section");
  element.append(configCard, targetCard);
  const configStatus = liveStatus();
  const configs = node("ul", "", "settings-records");
  const targets = node("ul", "", "settings-records");
  const audience = selectControl(audiences);
  const environment = selectControl(environments);
  const docs = docsControl();
  const addConfig = settingsForm("添加受众", [
    field("受众", audience, "settings-audience"), field("环境", environment, "settings-environment"),
    field("文档入口（可选）", docs, "settings-docs-url"),
  ], signal, async () => {
    const data = { audience: audience.value, environment: environment.value };
    if (docs.value.trim()) data.docs_url = docs.value.trim();
    const registered = await api(audiencePath, { data, signal });
    if (!signal.aborted) {
      addConfig.reset();
      await load();
    }
    return "已添加 " + scopeLabel(registered) + "。";
  });
  configCard.append(addConfig, configStatus, configs);

  const binding = node("select");
  binding.required = true;
  const key = textControl(63, { pattern: "[a-z0-9][a-z0-9\\-]{0,62}" });
  const addTarget = settingsForm("登记发布目标", [
    field("受众配置", binding, "settings-target-audience"), field("门户键", key, "settings-portal-key"),
  ], signal, async () => {
    const answer = await api(targetPath, {
      data: { audience_config_id: binding.value, portal_key: key.value }, signal, withStatus: true,
    });
    if (!signal.aborted) {
      key.value = "";
      await load();
    }
    return answer.status === 201 ? "已登记 " + answer.body.portal_key + "。" : "此发布目标已登记。";
  });
  addTarget.hidden = true;
  const targetStatus = liveStatus();
  targetCard.append(addTarget, targetStatus, targets);

  let pending;
  function renderConfig(item) {
    const entry = node("li", "", "settings-record");
    const name = scopeLabel(item);
    const path = audiencePath + "/" + segment(item.audience_config_id);
    const line = node("div", "", "settings-record-title");
    line.append(node("strong", name), node("span", item.docs_url || "文档入口待设置", "muted"));
    const edit = readDetails("编辑文档入口", current => api(path, { signal: current, withStatus: true }), (currentConfig, current) => {
      const url = docsControl(currentConfig.body.docs_url);
      return settingsForm("保存入口", [field("文档入口（可选）", url, "audience-edit-" + item.audience_config_id)], current, async () => {
        const data = url.value.trim() ? { docs_url: url.value.trim() } : {};
        await api(path, { method: "PUT", data, ifMatch: currentConfig.etag, signal: current });
        if (!current.aborted) {
          await load();
          setStatus(configStatus, "已更新 " + name + " 的文档入口。");
        }
        return "已保存。";
      });
    }, signal);
    const remove = button("停用", "small secondary");
    remove.setAttribute("aria-label", "停用 " + name);
    remove.onclick = async () => {
      remove.disabled = true;
      try {
        if (!(await confirmChange("停用受众配置", [["产品", productName], ["受众与环境", name]], "确认停用", signal,
          "此配置下的发布目标将停止提供契约。"))) return;
        await api(path, { method: "DELETE", signal });
        if (!signal.aborted) {
          await load();
          setStatus(configStatus, "已停用 " + name + "。");
          refresh.focus({ preventScroll: true });
        }
      } catch (error) {
        if (!signal.aborted) setStatus(configStatus, error.message, true);
      } finally {
        if (!signal.aborted) remove.disabled = false;
      }
    };
    entry.append(line, remove, edit);
    return entry;
  }

  // A target whose audience configuration is no longer listed serves nothing.
  function renderTarget(item, configList) {
    const entry = node("li", "", "settings-record");
    const label = node("div", "", "settings-record-title");
    label.append(node("strong", targetName(item)), node("span", scopeLabel(item) + (configList.some(config => config.audience_config_id === item.audience_config_id)
      ? "" : "，受众已停用"), "muted"));
    const detail = readDetails("查看目标", current => api(targetPath + "/" + segment(item.publication_target_id), { signal: current }),
      target => facts([
        ["门户键", target.portal_key], ["受众与环境", scopeLabel(target)], ["目标 ID", target.publication_target_id],
        ["受众配置 ID", target.audience_config_id], ["阻断代数", String(target.block_generation)], ["登记时间", timestamp(target.created_at)],
      ], "facts compact"), signal);
    entry.append(label, detail);
    return entry;
  }

  async function load() {
    pending?.abort();
    pending = new AbortController();
    const current = AbortSignal.any([pending.signal, signal]);
    refresh.disabled = true;
    setStatus(configStatus, "正在读取受众与目标…");
    try {
      const [configList, targetList] = await Promise.all([list(audiencePath, current), list(targetPath, current)]);
      if (current.aborted) return;
      const selected = binding.value;
      fill(binding, configList, "audience_config_id", scopeLabel, "请选择受众配置");
      if (configList.some(config => config.audience_config_id === selected)) binding.value = selected;
      addTarget.hidden = !configList.length;
      configs.replaceChildren(...configList.map(renderConfig));
      targets.replaceChildren(...targetList.map(item => renderTarget(item, configList)));
      setStatus(configStatus, configList.length ? "" : "还没有受众配置。");
      setStatus(targetStatus, targetList.length ? "" : configList.length ? "还没有发布目标。" : "添加受众配置后可登记发布目标。");
    } catch (error) {
      if (!current.aborted) setStatus(configStatus, error.message, true);
    } finally {
      if (!current.aborted) refresh.disabled = false;
    }
  }

  refresh.onclick = load;
  return { element, load };
}
