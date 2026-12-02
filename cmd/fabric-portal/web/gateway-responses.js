// The status codes the IDP egress gateway answers an IDP workload itself
// (ADR-0009), as idp-gateway 2d86c43 and its deployment do. They are the
// gateway's and the same for every external provider API, so no provider
// contract declares them: the portal adds them to the documentation and the
// debug console of such an API. A provider's own answer passes the gateway
// with its status, so a code here may also be the provider's.
//
// reached says whether the request got to the provider.
export const gatewayResponses = [
  { code: "401", meaning: "调用方的令牌缺失或无效：过期、签发方或受众不符、签名不对。", reached: "否" },
  { code: "403", meaning: "网关不允许这次调用：调用方没有获准使用这个提供方、账户或接口，或账户已撤销、接口已封禁。", reached: "否" },
  { code: "404", meaning: "网关上没有对应的路由：路径或方法不在已发布的路由表里，或路由还没有发布。", reached: "否" },
  { code: "413", meaning: "请求体超过网关前置代理的上限（部署环境为 1 MiB）。", reached: "否" },
  { code: "429", meaning: "超过这个账户的调用配额，按 Retry-After 稍后重试。", reached: "否" },
  { code: "502", meaning: "网关前置代理连不上网关，例如网关正在重启。", reached: "否" },
  { code: "503", meaning: "网关暂时无法处理：授权服务不可用、取不到提供方凭据，或连不上提供方。", reached: "通常没有；连接中途断开时可能已到达" },
  { code: "504", meaning: "提供方没有在网关为这条路由设定的时限内回应。", reached: "可能已执行，重试前先确认" },
];

export const gatewayResponse = status => gatewayResponses.find(item => item.code === String(status));

// The gateway's authorization service answers a refusal with JSON that names
// its reason; reasonOf finds it in a body, if there is one.
export function reasonOf(text) {
  try {
    const body = JSON.parse(text);
    return typeof body?.reason_code === "string" ? body.reason_code : "";
  } catch {
    return "";
  }
}
