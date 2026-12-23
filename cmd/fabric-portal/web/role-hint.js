// One line for whoever may not import, check or publish here: who does it.
// Only an owner of the product reads the members of a workspace.
import { person } from "./person.js";
import { list, node, workspacePath } from "./workbench.js";

const named = 5;

// whoDoes is the line in pieces: words, and principals to be named among them.
// Empty where the caller may do it all. members is null where they are not
// read. draft says that the line is about one draft, which only an author who
// publishes can put out.
export function whoDoes(permissions, members, { draft = false } = {}) {
  const asked = [
    !permissions.publisher && { what: "发布", role: "发布人", id: "internal_publisher" },
    !permissions.author && { what: draft && permissions.publisher ? "导入、运行检查和发布草稿" : "导入和运行检查", role: "契约作者", id: "internal_author" },
  ].filter(Boolean);
  if (!asked.length) return [];
  if (!members) {
    return [asked.map(({ what, role }) => what + "要由" + role + "来做").join("，") + "。请找这个 API 所属工作区的负责人。"];
  }
  const pieces = asked.flatMap(({ what, role, id }, at) => {
    const holders = members.filter(item => item.role === id).map(item => item.member);
    const words = [(at ? "；" : "") + what + "要由" + role + "来做"];
    if (!holders.length) return [...words, "（这个工作区还没有" + role + "）"];
    words.push("：", ...holders.slice(0, named).flatMap((who, index) => index ? ["、", who] : [who]));
    if (holders.length > named) words.push(" 等 " + holders.length + " 人");
    return words;
  });
  return [...pieces, "。"];
}

// members are those of the workspace where the caller has read them.
export function roleHint(productID, workspaceID, permissions, { signal, draft, members } = {}) {
  if (permissions.publisher && permissions.author) return null;
  const line = node("p", "", "hint role-hint");
  const say = members => {
    const pieces = whoDoes(permissions, members, { draft });
    const among = (members || []).map(item => item.member);
    line.replaceChildren(...pieces.map(piece => typeof piece === "string" ? piece : person(piece, among)));
  };
  say(members || null);
  if (permissions.owner && !members) list(workspacePath(productID, workspaceID) + "/memberships", signal).then(say, () => {});
  return line;
}
