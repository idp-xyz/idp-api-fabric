import { api, assetPath, badge, button, facts, field, fill, loading, node, revisionPath, segment, timestamp } from "./workbench.js";
import { checkBadge } from "./checks.js";
import { shortTime } from "./contract-model.js";

async function readInto(contents, read, render, signal) {
  const pending = loading("正在读取…");
  pending.setAttribute("role", "status");
  contents.replaceChildren(pending);
  try {
    const result = await read(signal);
    if (!signal.aborted) contents.replaceChildren(render(result, signal));
  } catch (error) {
    if (!signal.aborted) contents.replaceChildren(node("p", error.message, "notice error"));
  }
}

// timeText is a time as a list or a table says it, the whole of it in its title.
export function timeText(value) {
  const time = node("time", shortTime(value));
  time.dateTime = value;
  time.title = timestamp(value);
  return time;
}

export function readDetails(label, read, render, signal) {
  const details = node("details", "", "record-details");
  const contents = node("div", "", "record-contents");
  details.append(node("summary", label), contents);
  let request;
  details.addEventListener("toggle", () => {
    request?.abort();
    if (!details.open || signal.aborted) return;
    request = new AbortController();
    const current = AbortSignal.any([request.signal, signal]);
    readInto(contents, read, render, current);
  });
  return details;
}

export function saveFile(content, filename) {
  const url = URL.createObjectURL(content);
  const link = node("a");
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function artifactDownload(label, path, filename, signal) {
  const component = node("div", "", "artifact-download");
  const download = button(label, "small secondary");
  const status = node("p", "", "status-line");
  status.setAttribute("role", "status");
  download.onclick = async () => {
    download.disabled = true;
    status.className = "status-line";
    status.textContent = "正在读取制品…";
    try {
      const content = await api(path, { signal, artifact: true });
      if (!signal.aborted) {
        saveFile(content, filename);
        status.textContent = "已开始下载。";
      }
    } catch (error) {
      if (!signal.aborted) {
        status.classList.add("publication-error");
        status.textContent = error.message;
      }
    } finally {
      if (!signal.aborted) download.disabled = false;
    }
  };
  component.append(download, status);
  return component;
}

export function sourceFiles(source, id = "revision-source-file") {
  const content = node("div", "", "source-files");
  const file = node("select");
  fill(file, source.files, "path", item => item.path);
  file.value = source.entrypoint;
  const download = button("下载当前文件", "secondary small");
  const controls = node("div", "", "control-row");
  controls.append(field("源文件", file, id), download);
  const digest = node("code", "", "digest muted");
  const preview = node("pre", "", "source-preview");
  preview.tabIndex = 0;
  preview.setAttribute("aria-label", "契约原文");
  content.append(controls, digest, preview);

  function selectFile() {
    const selected = source.files.find(item => item.path === file.value);
    if (!selected) return;
    const bytes = Uint8Array.from(atob(selected.content_base64), character => character.charCodeAt(0));
    preview.textContent = new TextDecoder("utf-8").decode(bytes);
    digest.textContent = selected.digest;
    download.onclick = () => saveFile(new Blob([bytes], { type: "application/octet-stream" }), selected.path.split("/").at(-1));
  }
  file.onchange = selectFile;
  selectFile();
  return content;
}

// readsEvidence tells whether the roles a caller holds in a workspace let it
// read contract sources, release evidence and past reviews.
export const readsEvidence = (roles, owner) => owner ||
  ["internal_author", "internal_publisher", "workspace_maintainer", "internal_reviewer"].some(role => roles.includes(role));

const principal = who => who.subject + " · " + who.issuer;
const sha = string => node("code", string, "digest");

export function releaseEvidence(product, asset, release, canReadEvidence, signal) {
  const path = assetPath(product, asset.api_asset_id) + "/releases/" + segment(release.release_id);
  return readDetails("版本详情", current => api(path, { signal: current }), (record, current) => {
    const content = node("div", "", "evidence-grid");
    content.append(facts([
      ["版本 ID", sha(record.release_id)], ["版本", record.version], ["生成人", principal(record.prepared_by)],
      ["制品格式", record.artifact_format], ["制品摘要", sha(record.artifact_digest)], ["生成时间", timestamp(record.prepared_at)],
    ], "facts compact"));
    if (canReadEvidence) {
      content.append(
        artifactDownload("下载版本制品", path + "/artifact", asset.asset_key + "-" + record.version + ".json", current),
        readDetails("查看来源与检查", request => api(path + "/provenance", { signal: request }), evidence => {
          const { revision, check, approval } = evidence;
          const detail = node("div", "", "evidence-grid");
          detail.append(facts([
            ["依据草稿", "草稿 " + revision.revision_sequence], ["入口文件", sha(revision.entrypoint)],
            ["源文件摘要", sha(revision.source_digest)], ["引用闭包摘要", sha(revision.ref_closure_digest)],
            ["来源", revision.git_origin ? revision.git_origin.repository + " @ " + revision.git_origin.commit : "上传"],
            ["检查 ID", sha(check.check_run_id)], ["检查结论", checkBadge(check)], ["检查时间", timestamp(check.completed_at)],
            ["策略", check.policy_set_id], ["策略摘要", sha(check.policy_digest)],
            ["检查工具", check.tool_manifest.map(tool => tool.name + " " + tool.version).join("，")],
            ["豁免", evidence.release.waivers.map(item => item.rule_id + " · " + item.reason).join("；") || "无"],
          ], "facts compact"));
          if (approval) detail.append(reviewDetails(product, { ...approval, api_asset_id: asset.api_asset_id, revision_id: revision.revision_id }, current));
          return detail;
        }, current),
      );
    }
    return content;
  }, signal);
}

export function reviewDetails(product, review, signal) {
  const path = revisionPath(product, review.api_asset_id, review.revision_id) + "/reviews/" + segment(review.review_id);
  return readDetails("查看历史评审", current => api(path, { signal: current }), item => {
    const fields = [
      ["状态", badge(item.status)], ["提交人", principal(item.requested_by)], ["提交时间", timestamp(item.requested_at)],
      ["检查 ID", sha(item.check_run_id)], ["输入摘要", sha(item.input_digest)], ["说明", item.note],
      ["范围", item.scope.map(scope => scope.audience + " / " + scope.environment).join("，")],
    ];
    if (item.conclusion) {
      const result = item.conclusion;
      fields.push(["处理人", principal(result.concluded_by)], ["处理时间", timestamp(result.concluded_at)],
        ["处理理由", result.reason], ["有效期", result.valid_until ? timestamp(result.valid_until) : null],
        ["豁免", (result.waivers || []).map(item => item.rule_id + " · " + item.reason).join("；") || "无"]);
    }
    return facts(fields, "facts compact");
  }, signal);
}
