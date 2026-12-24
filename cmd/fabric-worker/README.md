# Fabric Outbox 投递

`fabric-worker` 用与 API 相同的 PostgreSQL 应用角色连接已迁移的数据库。配置 `IDP_FABRIC_POSTGRES_DSN` 和 `IDP_FABRIC_OUTBOX_URL` 后运行 `go run ./cmd/fabric-worker`。接收地址指向控制平面内的受信服务，远程地址使用 HTTPS，本地联调可使用回环 HTTP 地址。接收端需要 Bearer 认证时，通过 `IDP_FABRIC_OUTBOX_TOKEN` 注入凭证。未配置接收地址时进程待命，已提交事件继续保存在 Outbox。

Worker 将 Fabric 各模块的集成事件以 `application/json` POST 到同一接收端。请求体使用 Bento 事件信封，包括 `source`、`id`、`type`、`scope`、`partition_key`、`occurred_at` 和 `payload`。接收端先以 `(source, id)` 持久化去重并接受事件，再返回 2xx。重复收到同一事件也应返回 2xx。

每个分区按入队顺序领取事件。接收端未确认时，Worker 从 1 秒开始退避，最长等待 5 分钟后重试。到达 12 次领取或失败上限的事件保留为 `ABANDONED`。进程退出或确认结果丢失后，另一个 Worker 可以在租约到期后重领。通过 `bento.outbox` 的状态、尝试次数和失败码可检查积压和处理结果。

`PUBLISHED` 表示接收端已确认接收事件。发布槽位的 `delivery_status` 和访问阻断的边缘传播状态仍取决于实际边缘适配与对账。

# 网关路由提交

设置 `IDP_FABRIC_GATEWAYS` 后，Worker 把网关路由目标排队的路由交给出站网关的 `gateway-fabric`，并读回状态（ADR-0009 第 6、7 条）；入站网关目标排队的整组路由交给入站网关的 `gateway-fabric`（ADR-0010）。与 Outbox 投递可以同时开，也可以只开一个，两个都不设时待命。

对每个入站网关目标，Worker 另外每 30 秒读一次 `GET /v1/ingress-target`（ADR-0015 决策 1），与投递分开跑，暂停的目标照读，最多等 5 秒、正文至多 1 MiB。记下最近一次读到的摘录和代次、最近一次失败的原因（`UNSUPPORTED`、`UNREACHABLE`、`INVALID`），只在状态变化时写一条日志。读到的内容不改登记和绑定，也不触发发布。

| 变量 | 内容 |
|---|---|
| `IDP_FABRIC_GATEWAYS` | JSON 对象，键是网关路由目标或入站网关目标登记的 `gateway_key`（两种目标合起来唯一），值是 `{"url": "https://…", "server_name": "…", "ca_file": "/…/ca.pem"}`：端点地址、端点证书上的名字、签发它的 CA。只信这个 CA，不信系统根证书 |
| `IDP_FABRIC_GATEWAY_CLIENT_CERT`、`IDP_FABRIC_GATEWAY_CLIENT_KEY` | Worker 出示的工作负载证书和私钥的文件。证书的 subjectAltName 里唯一的 URI 就是网关 `--fabric-identity` 认的那个。私钥只给 Worker 读（0600），不进数据库、日志和 API 进程 |

- **连接。** 只用 TLS 1.3，不走代理，不跟随重定向。每次新建连接都重读证书文件，换证书不必重启。提交最多等 60 秒，读状态最多等 10 秒。
- **一个目标同一时间只送一条。** Worker 以租约领取一个有到期工作的目标，租约 2 分钟，每次发送前续约。按操作排队的先后、再按路由表行号，拿第一条没结束的条目。已提交的先读到结局再送下一条。所有写入都先锁住目标的租约行并核对令牌，被别人接管的租约什么也写不进去。
- **几个目标互不拖累。** 只有排在最前的那条到了时间，目标才算有工作；几个目标同时到时间，等得最久的先做。一个池的网关没有回答时，只有它自己的路由在等。Worker 只有一个循环，对方不拒绝也不回答时，其他目标最多多等一次提交的时限（60 秒）。
- **正文。** 第一次发送前按当时的已知代次生成信封，连同摘要和代次一起写入库，提交事务，然后才发出去。此后重试一律发同一份，用同一把幂等键。所以第一次其实已被受理时，重试拿到的就是第一次的 202。

| 网关回答 | Worker 怎么做 |
|---|---|
| 202 | 记为已提交，1 秒后开始读状态 |
| 409 `publish_in_progress`、5xx、超时、连接或握手失败 | 原样重发，从 1 秒退避到 5 分钟，不设上限。第 12 次起每次都记错误日志 |
| 409 `generation_conflict` | 目标暂停（`GENERATION_CONFLICT`），清掉正文，键没有被占用。产品负责人核实代次、恢复目标后，按新代次重新生成正文 |
| 401 | 目标暂停（`IDENTITY_REJECTED`），记错误日志 |
| 422 | 记为网关拒收和原因词，不重试，接着送下一条 |
| 409 其他原因、400、404、405 | 记为停住，记错误日志，接着送下一条 |

- **读状态。** 间隔从 1 秒起、每次为距上次的两倍、最多 30 秒，每次读到的都追加一条回读记录。读到的 `release_ref` 不是这条的，说明这个意图之后又被提交，这条到此结束。读到 `ACTIVE`、`REJECTED`、`CANCELED`、`FAILED`、`SUPERSEDED`、`REVOKED` 就结束；其中只有 `ACTIVE` 让已知代次加一。读到 `UNKNOWN` 或 `PARTIAL` 时目标暂停（`GENERATION_UNCERTAIN`），每分钟读一次，等网关对账有了结局再自动解除。
- **告警。** 目标暂停、条目停住、网关拒收和重试达到 12 次都写日志，带目标、条目、行号、幂等键、HTTP 状态和原因词，供运维告警规则取用。
- **入站目标。** 一条提交是一个后端的整组路由，发给 `POST /v1/route-sets/{backend_key}`，读 `GET /v1/route-sets/{backend_key}/status`，按 `latest.idempotency_key` 对上。重发、暂停和结束的规则同上；读到终态后按回答记下后端正在服务什么和池的代次，`generation_conflict` 暂停后另读一次状态记下网关手里的代次。
- **网关不可达时。** 已生效的路由照常服务，队列积着，槽位显示最后读到的状态和读取时间。要紧急停止流量，找网关的撤销和封禁，不靠 Fabric。

## P0 本地联调记录

2026-12-01 在本机执行，网关仓库提交 `2d86c43`，agentgateway 1.7.0 取自锁定镜像 `cr.agentgateway.dev/agentgateway@sha256:60216aaf…`，二进制 SHA-256 为 `c7ef326b…`，与网关锁文件一致。网关一侧由网关自己的 `tests/integration/fabric/run.py` 起：`prepare` 和 `boot`，起真实的 `gateway-fabric`、`gateway-authz`、承运商替身和池。唯一的改动是回环上游名：本机 `/etc/hosts` 把它写成 `Jack.localdomain`，脚本只认小写，改用 `jack.localdomain`。

Fabric 一侧：从 `run.py` 生成的 pool-base 抄录网关路由目标，网关以 Fabric 的 `target_id` 启动；Fabric API 和本分支的 Worker 完成发布，取代套件里的替身客户端。脚本见 `tests/integration/gateway/p0.py`。20/20 项通过：

| 编号 | 结果 |
|---|---|
| P0-01 | 发布前经池访问 parcels 为 404 |
| P0-02 | 用另一个身份的证书，网关答 401，目标暂停为 `IDENTITY_REJECTED` |
| P0-03、P0-04 | 恢复后 Worker 逐条提交；网关写下新快照之后立即停掉池，网关读不回，这条路由读到 `UNKNOWN`，不是 `ACTIVE`，目标暂停为 `GENERATION_UNCERTAIN`（对应网关套件 FB-08） |
| P0-05、P0-06 | 重启池和 `gateway-fabric` 后，网关对账把它定为 `FAILED`；暂停自动解除，排在后面的路由生效；放弃的那条不动代次，Fabric 和网关都是 3 |
| P0-07–P0-09 | 重提那条路由后四条全部 `ACTIVE`，摘要非空且相等，汇总 `ALL_ACTIVE`；Fabric 和网关的代次都是 4 |
| P0-10 | 网关记录的 `approval_ref` 都是 `fabric-release:{Release}/check-run:{检查}` |
| P0-11 | 发布后经池访问 parcels 为 200 |
| P0-12 | 每条路由都已以这个 Release 生效时，`RESUBMIT` 答 409 `RELEASE_ALREADY_ACTIVE` |
| P0-13 | 故意把代次恢复成 1，下一个 Release 的第一条得到 409 `generation_conflict`，目标暂停为 `GENERATION_CONFLICT` |
| P0-14、P0-15 | 按网关的代次 4 恢复后，新 Release 的四条全部生效，双方代次都到 8 |
| P0-16–P0-18 | 把上游改成目录里没有的主机后发布新 Release，网关对每一条都答 422 `catalog`，Fabric 记为网关拒收；双方代次不动；池继续服务上一个 Release（对应 FB-04） |
| P0-19、P0-20 | 改回上游后重提，四条全部生效，双方代次都到 12；parcels 仍为 200 |

P0-12 是记录当时的行为。管理 API 0.44.0 起（[ADR-0011](../../decisions/ADR-0011.md)），重提看每条路由最近一次提交：每一行最近一次提交都已以这个 Release 生效时才答 409。要把已生效的路由再交给网关，用 `REDELIVER`。

同一台机器上，网关自己的套件按 ADR-0009 P0 的要求作为基线原样跑了两遍默认，加两个对照，同样只改回环上游名的大小写。结果与网关 2026-11-24 的记录一致：默认两遍都是 90/90；`--control skip-authz-reload` 5/5，`--control bad-binding` 6/6。

这不是验收通过。P1 用同一个脚本：设置 `P1_WANB_TOKEN_FILE` 指向万邦沙箱凭证的文件后，池调用目录里真实的万邦沙箱，另加一项经池调用万邦 `whoami` 的检查（`tests/integration/gateway/README.md`）。

**2026-12-22，重新下发与一次请求发布（ADR-0011「需验证」第 2 项）。** 同一脚本加了 P0-21–P0-30，网关仓库提交 `0d70f02`，agentgateway 1.7.0 同上，本机执行，连续两遍 30/30。下表的数字依次是两遍的值；耗时是路由入队到 Worker 记下最后一条结论。

| 场景 | 经池请求数 / 非 200 | 单条路由最长间隔 | 耗时 | 网关与 Fabric 的代次 |
|---|---|---|---|---|
| 一次请求发布下一版（新修订） | 968 / 0，968 / 0 | 94ms，99ms | 8.8s，8.6s | 12 → 16 |
| `REDELIVER` 同一个 Release | 968 / 0，1128 / 0 | 98ms，98ms | 8.9s，10.8s | 16 → 20 |
| 一条路由偏离目录时重新下发，再 `RESUBMIT` | 1132 / 0，1296 / 0 | 101ms，98ms | 未计 | 20 → 23 → 24 |

重新下发后四条路由都交给了网关并回到 `ACTIVE`，期望摘要与观测摘要非空且相等，网关记录的 `approval_ref` 不变；紧接着的 `RESUBMIT` 答 409 `RELEASE_ALREADY_ACTIVE`。偏离目录的那条被网关以 `catalog` 拒收，其余三条生效；改回后 `RESUBMIT` 只送了这一条。请求是本机回环上的替身承运商，每次新建连接，没有测长连接、并发压力和大路由表。

