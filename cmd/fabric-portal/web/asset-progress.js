import { icon, node } from "./workbench.js";
import { checkReading } from "./checks.js";

function milestone(label, iconName, destination) {
  const item = node("li", "", "asset-step-item");
  const control = node(destination ? "a" : "span", "", "asset-step");
  const marker = node("span", "", "asset-step-marker");
  marker.setAttribute("aria-hidden", "true");
  marker.append(icon(iconName, "asset-step-icon"), icon("tick", "asset-step-tick"));
  const name = node("span", label, "asset-step-name");
  const status = node("span", "", "asset-step-status");
  name.id = "progress-name-" + iconName;
  status.id = "progress-status-" + iconName;
  if (destination) {
    destination.tabIndex = -1;
    if (!destination.hasAttribute("aria-labelledby")) destination.setAttribute("aria-label", label);
    control.href = "#" + destination.id;
    control.setAttribute("aria-labelledby", name.id);
    control.setAttribute("aria-describedby", status.id);
    control.onclick = event => {
      event.preventDefault();
      destination.focus({ preventScroll: true });
      destination.scrollIntoView({ block: "start" });
    };
  }
  control.append(marker, name, status);
  item.append(control);
  return { item, control, status };
}

// The step of the check is done when no rule of the latest check failed or
// is without a conclusion, as the check is read (checkReading): the rules a
// check does not run do not hold the step back.
function checkStatus(revision, revisionError, checkRead, prepared) {
  const latest = checkRead?.value?.[0];
  if (latest) {
    const reading = checkReading(latest);
    const accepted = reading.state === "PASS" || reading.state === "WARN";
    return {
      text: reading.label,
      done: accepted || prepared.length > 0,
      tone: { FAIL: "danger", WARN: "warn", UNKNOWN: "warn" }[reading.state],
    };
  }
  // A visible Release is evidence of a recorded check, even for someone
  // who cannot read the check itself.
  if (prepared.some(item => item.check_run_id)) return { text: "已记录", done: true };
  if (revisionError || checkRead?.error) return { text: "状态未确认" };
  return { text: revision && !checkRead ? "读取中" : "待检查" };
}

// An external provider API is also published as routes on the egress
// gateway (gatewayRead): its slot counts once all its routes are active.
function publicationStatus(prepared, publicationRead, gatewayRead, releaseError) {
  if (!prepared.length) return { text: releaseError ? "状态未确认" : "待发布" };
  const ids = new Set(prepared.map(item => item.release_id));
  const slots = publicationRead?.slots || [];
  const active = slots.filter(slot => slot.visibility === "ACTIVE" && ids.has(slot.active_release_id));
  if (active.some(slot => !slot.blocked)) return { text: "已发布", done: true };
  const routed = (gatewayRead?.slots || []).filter(slot => ids.has(slot.active_release_id));
  if (routed.some(slot => slot.route_summary === "ALL_ACTIVE" && !slot.blocked)) return { text: "路由已生效", done: true };
  if (active.length) return { text: "访问受阻", tone: "warn" };
  if (routed.some(slot => slot.paused || slot.route_summary === "NEEDS_ATTENTION")) return { text: "路由需处理", tone: "warn" };
  if (routed.some(slot => slot.route_summary === "IN_PROGRESS")) return { text: "路由生效中" };
  if (slots.some(slot => ids.has(slot.withdrawnReleaseId))) return { text: "已撤销", tone: "warn" };
  if (!publicationRead) return { text: "读取中" };
  return { text: publicationRead.listed ? "待发布" : "状态未确认" };
}

// The progress follows the selected revision. Publication counts when
// one visible, unblocked slot serves a Release of that revision, or the
// routes of one on the gateway are all active.
export function assetProgress({ revisionStage, checkStage, releaseStage, publicationStage }) {
  const element = node("nav", "", "asset-steps");
  element.setAttribute("aria-label", "资产工作流程");
  const list = node("ol", "", "asset-step-list");
  list.setAttribute("role", "list");
  const steps = [
    milestone("修订", "revision", revisionStage),
    milestone("检查", "check", checkStage),
    milestone("Release", "release", releaseStage),
    milestone("发布", "publish", publicationStage),
  ];
  list.append(...steps.map(step => step.item));
  element.append(list);
  return {
    element,
    update({ revision, revisionError, checkRead, releases, releaseError, publicationRead, gatewayRead }) {
      const prepared = releases.filter(item => item.status === "READY" && (!revision || item.revision_id === revision.revision_id));
      const states = [
        { text: revision ? "已导入 #" + revision.revision_sequence : revisionError ? "状态未确认" : "待导入", done: Boolean(revision) },
        checkStatus(revision, revisionError, checkRead, prepared),
        { text: prepared.length ? "已准备" : releaseError ? "状态未确认" : "待准备", done: prepared.length > 0 },
        publicationStatus(prepared, publicationRead, gatewayRead, releaseError),
      ];
      const next = states.findIndex(state => !state.done);
      const completed = next === -1 ? states.length : next;
      steps.forEach(({ item, control, status }, index) => {
        const state = states[index];
        const current = index === next;
        item.dataset.state = state.done ? "complete" : current ? "current" : "pending";
        item.dataset.tone = state.tone || "";
        if (current) control.setAttribute("aria-current", "step");
        else control.removeAttribute("aria-current");
        item.dataset.connection = index + 1 < completed ? "complete" : index + 1 === completed ? "next" : "";
        if (status.textContent !== state.text) status.textContent = state.text;
      });
    },
  };
}
