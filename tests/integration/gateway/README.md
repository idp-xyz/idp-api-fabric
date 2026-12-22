# Fabric 与 IDP Gateway 的 P0 回环

`p0.py` 是 ADR-0009 P0 的验证脚本。网关一侧用网关仓库自己的 `tests/integration/fabric/run.py` 起真实的 `gateway-fabric`、`gateway-authz`、承运商替身和 agentgateway 1.7.0 的池，前提与网关那份 README 相同：锁定的 agentgateway 二进制、锁定镜像、空闲的 27721–27735 端口。Fabric 一侧把这个网关路由目标登记进 Fabric，由 Fabric 的 API 和 Worker 完成发布，取代套件里的替身客户端。它不是验收通过。

前提：

- 一个运行中的 `fabric-api`，连着已迁移、已授权的库，信任开发签发器；
- `FABRIC_BIN` 目录下有本分支构建的 `fabric-devidp` 和 `fabric-worker`；
- 一个产品，`FABRIC_OWNER`（默认 `alice`）是它的负责人；它的一个 Workspace 里，`FABRIC_PUBLISHER`（默认 `dana`）同时是维护人、作者和发布人。

```bash
FABRIC_BIN=/path/to/bin FABRIC_API=http://127.0.0.1:18080 FABRIC_ISSUER=http://127.0.0.1:19450 \
IDP_FABRIC_POSTGRES_DSN='postgres://fabric_app:…@127.0.0.1:55450/fabric_ui?sslmode=disable' \
GATEWAY_REPO=../idp-gateway \
uv run --no-project --with cryptography --with pyjwt --with pyyaml python -I tests/integration/gateway/p0.py <product_id> <workspace_id>
```

P0-21–P0-30 对应 [ADR-0011](../../../decisions/ADR-0011.md)：用 `POST …/publish` 一次请求发布下一版；`REDELIVER` 同一个 Release；再让路由表里一条的逻辑路径偏离网关目录，重新下发时只有它被拒，改回后 `RESUBMIT` 只送它。发布和下发期间，脚本对四条路由各约每 50ms 经池调用一次，任何非 200 都判失败，并打印请求数、按状态分的失败数和单条路由两次 200 之间的最长间隔。设置了 `P1_WANB_TOKEN_FILE` 时这一段不跑，以免反复调用承运商。

脚本只做一处改动：`/etc/hosts` 里回环上游名按小写取用，因为 DNS 名不分大小写，而网关脚本的正则只认小写。结果见 `cmd/fabric-worker/README.md` 的“P0 本地联调记录”。

**P1。** 设置 `P1_WANB_TOKEN_FILE` 指向一个只有属主能读（0600）的 JSON 文件 `{"account": "…", "token": "…"}`，内容是万邦沙箱的开发者账户和令牌。设置后：

- 池调用网关目录里真实的万邦沙箱（`api-sbx.wanbexpress.com:80`，沙箱明文例外），不再用替身；
- `gateway-authz` 改用这份凭证；
- 原来的 P0-11 换成 P1-01：经池调用万邦的 `whoami`，要求得到 200。

令牌不写进仓库，也不打印；脚本结束后，套件的临时目录随之删除。
