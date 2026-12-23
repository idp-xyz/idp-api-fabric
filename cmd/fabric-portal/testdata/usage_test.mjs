// Who uses an API and how they are told of changes. Run by
// TestPortalUsageLogic, or: node --test cmd/fabric-portal/testdata/usage_test.mjs
import assert from "node:assert/strict";
import test from "node:test";
import {
  announcementText, countWords, decidesIn, lastWord, needsNote, provisioningText, publishesIn, releaseSummary, timeline,
} from "../web/usage-model.js";

const grant = {
  status: "APPROVED", environment: "production", purpose: "下单", asset_name: "订单 API", product_name: "核心平台",
  consumer: { name: "MyShop", client_id: "myshop-backend" },
};

test("what is sent to the Gatekeeper administrator names the client, the API and the environment", () => {
  assert.equal(provisioningText(grant), [
    "请在 Gatekeeper 给下面的客户端开通调用：", "使用方：MyShop", "客户端号：myshop-backend", "API：订单 API（核心平台）",
    "环境：生产", "用途：下单",
  ].join("\n"));
  assert.match(provisioningText({ ...grant, consumer: { name: "a", client_id: "" } }), /客户端号：（未填）/);
});

test("the last word of a grant says what it is", () => {
  assert.equal(lastWord({ status: "REJECTED", decision_note: "不需要" }), "拒绝原因：不需要");
  assert.equal(lastWord({ status: "ENDED", decision_note: "好", end_reason: "下线了" }), "结束原因：下线了");
  assert.equal(lastWord({ status: "REQUESTED" }), "");
  assert.deepEqual(["APPROVE", "REJECT", "WITHDRAW", "END"].map(needsNote), [false, true, false, true]);
});

test("an announcement to paste says its kind, date and words", () => {
  assert.equal(announcementText({ kind: "DEPRECATION", title: "旧版停用", body: "请迁移。", effective_on: "2027-03-01" }, "订单 API", ""),
    "【弃用公告】订单 API：旧版停用\n生效日期：2027-03-01\n请迁移。");
});

test("the timeline holds back announcements older than what was read", () => {
  const releases = [{ release_id: "b", first_published_at: "2026-12-03T00:00:00Z" }];
  const announcements = [
    { announcement_id: "new", published_at: "2026-12-04T00:00:00Z" },
    { announcement_id: "old", published_at: "2026-12-01T00:00:00Z" },
  ];
  assert.deepEqual(timeline(announcements, releases, true).map(item => item.key), ["n.new", "v.b"]);
  assert.deepEqual(timeline(announcements, releases, false).map(item => item.key), ["n.new", "v.b", "n.old"]);
  assert.equal(timeline(announcements, [], true).length, 2);
});

test("a version says how it differs", () => {
  assert.equal(countWords({ breaking: 1, added: 0, other: 2 }), "不兼容 1 · 其他 2");
  assert.equal(countWords({ breaking: 0, added: 0, other: 0 }), "接口没有变化");
  assert.equal(releaseSummary({ changes: { status: "FIRST" } }), "第一个发布的版本");
  assert.equal(releaseSummary({ changes: { status: "WITHHELD" } }), "访问已阻断，不提供改动");
});

test("who decides and who announces", () => {
  const caller = { roles: [], workspaces: [{ workspace_id: "w", roles: ["internal_publisher"] }] };
  assert.equal(decidesIn(caller), false);
  assert.equal(publishesIn(caller, "w"), true);
  assert.equal(publishesIn(caller, "other"), false);
  assert.equal(decidesIn({ roles: ["product_owner"], workspaces: [] }, "w"), true);
  assert.equal(decidesIn(null), false);
});
