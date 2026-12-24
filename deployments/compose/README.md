# 单机部署：管理 API 与工程门户

这一套 Compose 文件把 Fabric 的内部一侧装在一台主机上：管理 API、工程门户，以及门户前面的登录代理。登录走组织的 OIDC 签发方，Fabric 自己不存密码。

```
浏览器 → 主机的 TLS 反代 → login → portal → api → postgres
```

它不包括：

- 默认不起 `fabric-worker`。它只在接出站网关时需要，用 Compose 的 `gateway` 配置开启，见下面「接出站网关」。
- 开发者门户（`fabric-developer-portal`）和合作方入口。
- 备份和健康检查。它们不在 Compose 里，由 `ops/` 下的脚本在主机上运行，见下面「备份、健康检查和告警」。

## 组成

| 服务 | 镜像 | 做什么 |
|---|---|---|
| `postgres` | PostgreSQL 16.14 | 数据。`fabric` 拥有 Schema，只有迁移用它；进程用 `fabric_app` 连接，它不是超级用户，受行级安全约束 |
| `migrate` | Fabric 镜像 | 每次启动先执行 `fabric-migrate -apply -grant-to fabric_app`，成功后 API 才起 |
| `api` | Fabric 镜像 | 管理 API。另在回环口发布，供健康检查 |
| `portal` | Fabric 镜像 | 工程门户，只在 Compose 网络里 |
| `sessions` | Redis 7 | 登录代理的会话，不落盘，重启后所有人重新登录 |
| `login` | oauth2-proxy 7.15.6 | 登录代理，对外的唯一入口 |

Fabric 镜像由 `build-image.sh` 在有模块访问权限的机器上构建（模块依赖一个私有模块，镜像里的构建取不到），里面只有四个静态二进制和 CA 证书。

## 登录是怎样接上的

- API 只接受一个签发方签发、受众是自己的 RS256 访问令牌，按签发方和 `sub` 认人（F05 §4.2）。令牌里的组织和角色它不看，权限在 Fabric 里另外授予。
- 门户没有登录页。`login` 把浏览器带到签发方登录，把会话的访问令牌以 `Authorization: Bearer` 附在交给门户的每个请求上，门户原样转给 API。
- 登录请求带 `audience=<OIDC_AUDIENCE>`，访问令牌才是发给 Fabric 的。签发方上登记的客户端要允许这个受众。
- 会话的令牌每 `SESSION_REFRESH` 用刷新令牌换一次，要短于访问令牌的有效期。

在签发方登记的客户端：

| 项目 | 值 |
|---|---|
| 类型 | 机密客户端，授权码加刷新令牌，`client_secret_basic` |
| 重定向 URI | `<PUBLIC_URL>/oauth2/callback` |
| Scope | `openid profile email offline_access` |
| 受众 | `OIDC_AUDIENCE` 的值 |

## 安装

1. **构建镜像。** 在检出要部署的提交、工作区干净的机器上运行，它打印镜像名：

   ```sh
   deployments/compose/build-image.sh
   docker save idp-api-fabric:<提交> | gzip > fabric-image.tar.gz    # 主机拉不到时，拷过去再 docker load
   ```

2. **放文件。** 把本目录拷到主机上的一个目录，例如 `/opt/idp-api-fabric/`。
3. **写设置。** `cp .env.example .env`，填镜像名、`PUBLIC_URL`、签发方、受众、客户端 ID 和两个回环端口。
4. **写密钥。** 把签发方给的客户端密钥存成只有自己能读的文件，然后：

   ```sh
   ./init-secrets.sh /path/to/client-secret
   ```

   它生成数据库口令和 Cookie 密钥，写进 `secrets/`。已有的文件不会改，重复运行没有影响。
5. **起服务。** `docker compose up -d`，然后 `curl http://127.0.0.1:<API_PORT>/healthz` 应答 `{"status":"ok"}`。
6. **接入口。** 照 `nginx-site.example` 给主机的 nginx 加一个站点，证书先签好，反代到 `127.0.0.1:<LOGIN_PORT>`。
7. **定平台管理员。** 平台管理员来自部署配置（CR-0002）。把他们在签发方的 `sub` 写进 `.env` 的 `PLATFORM_ADMIN_SUBJECTS`，再 `docker compose up -d api`。不知道 `sub` 时先登录一次，门户左下角「当前身份」显示的就是。

## 接出站网关

外部提供方 API 的路由由 Fabric 经各出站池的 `gateway-fabric` 发布时（ADR-0009），要起 `fabric-worker`。它以 mTLS 连到 `gateway-fabric`，只信各池服务端证书的 CA。

1. **网络。** `.env` 的 `NETWORK_SUBNET` 定下部署网络的子网，第一个地址是网桥地址。同一台主机上的 `gateway-fabric` 监听在这个地址上，只有这个网络和主机够得着。告诉网关这个地址。改子网时，`docker compose up -d` 会重建网络和接在上面的容器，几秒钟不可用。
2. **证书。** 以 root 运行 `./gateway-csr.sh`。它在 `secrets/gateway/` 生成 Worker 的私钥和证书请求 `client.csr`，身份默认是 `spiffe://idp.xyz/fabric/publisher`：网关只签 `idp.xyz` 信任域的身份（网关 ADR-0030 决策 3）。私钥不离开这台主机；把请求交给网关签。签回的证书存为 `secrets/gateway/client.pem`，每个池服务端证书的 CA 存为 `secrets/gateway/<gateway_key>-ca.pem`，再执行 `chown 65532:65532` 和 `chmod 400`：Worker 以这个用户运行。
3. **目标。** 在门户里给资产登记网关路由目标，抄录网关给的 pool-base 和代次。登记后把目标的 `fabric-target:…` 交给网关，`gateway-fabric` 带着它启动。
4. **开启。** `.env` 里设 `COMPOSE_PROFILES=gateway` 和 `GATEWAYS`（键是目标的 `gateway_key`，值见 `cmd/fabric-worker/README.md`），再 `docker compose up -d`。`docker compose logs worker` 里应有 `fabric-worker started gateway delivery`。

Worker 每次新建连接都重读证书文件，换证书不必重启。

登记了入站网关目标时，Worker 还每 30 秒读一次各入口网关的摘录（`GET /v1/ingress-target`，ADR-0015）。读到的只作显示，不改登记；读不到不影响发布。

## 日常

```sh
docker compose ps                         # migrate 是 Exited (0)，其余 running
docker compose logs --since 10m api login
curl http://127.0.0.1:<API_PORT>/version  # 运行着的版本和提交
```

- **升级**：构建新镜像，改 `.env` 的 `FABRIC_IMAGE`，`docker compose up -d`。迁移先跑，失败时 API 不会换成新的。
- **调试台**：`.env` 的 `PORTAL_DEBUG_TARGETS` 填 JSON 数组（见 `cmd/fabric-portal/README.md`），再 `docker compose up -d portal`。
- **看调用情况**：`.env` 的 `PORTAL_CONSOLE_LINKS` 填 JSON 数组，把网关池或 API 对到网关操作台的地址（格式见 `cmd/fabric-portal/README.md`，可以留空），再 `docker compose up -d portal`。操作台要另外登录。
- **换客户端密钥**：改 `secrets/login.env` 的 `OIDC_CLIENT_SECRET`，再 `docker compose up -d --force-recreate login`。
- **退出登录**：`<PUBLIC_URL>/oauth2/sign_out` 只结束门户的会话，签发方那边的登录还在。

## 备份、健康检查和告警

按 CR-0004 第 4 条：RPO 24 小时，RTO 1 个工作日，数据库每天备份、保留 14 天，每周另存一份到主机以外。脚本在 `ops/`，以 root 装到主机上：

```
sudo install -m 0755 ops/idp-fabric-backup ops/idp-fabric-health ops/idp-fabric-restore-drill /usr/local/sbin/
sudo install -m 0644 ops/idp-fabric-ops.cron /etc/cron.d/idp-fabric-ops
```

| 脚本 | 什么时候跑 | 做什么 |
|---|---|---|
| `idp-fabric-backup` | 每天 03:47 | 导出数据库 `fabric`，连同设置（`config.tar.gz`）和 `secrets/`（`secrets.tar.gz`）存到 `/root/backups/idp-api-fabric/<时间>/`，导出后检查能否读回，保留 14 天。Release 制品也在库里，没有别的数据要备份 |
| `idp-fabric-health` | 每 5 分钟 | 检查容器、数据库、`/healthz`、经 TLS 反代的站点和证书、最近一次备份是否超过 26 小时、磁盘是否超过 85%，结果写到 `/var/lib/idp-fabric-ops/health.json`。状态变化写进日志；`/etc/idp-fabric-ops/alert.env` 写了 `ALERT_WEBHOOK_URL`（企业微信或钉钉群机器人）时也推送到那里 |
| `idp-fabric-restore-drill` | 手动 | 用临时容器 `fabric-drill-*` 在不通外网的独立网络里恢复一份备份，跑迁移、起 API，核对 F07 §15.1 的一致性并逐表比对行数，结束后删除临时容器。不碰运行中的服务，也不启动 worker |

`ops/workstation/` 装在负责人的 Windows 电脑上（`install-tasks.ps1`），注册两个计划任务：

- 每 10 分钟读一次 `health.json`。检查失败、检查超过 15 分钟没跑、连续两次连不上主机、电脑上最新的异地备份超过 8 天时，弹 Windows 通知。
- 每周一 10:00 用 `fabric-pull.sh` 把最新一份备份的 `fabric.dump` 和 `config.tar.gz` 拉到电脑上，保留 8 周。不拉密钥：它们可以重新生成。

电脑关机时收不到通知，这符合 CR-0004「尽力而为」的 SLO。第一次恢复演练的记录在 `tests/acceptance/evidence/restore-drill-prod-20261210t082527z/`。

## 知道的

- `api`、`portal` 的镜像里没有 shell，容器没有自带的健康检查；API 用回环口的 `/healthz` 查。
- 签发方的访问令牌寿命短于 `SESSION_REFRESH` 时，页面会间歇得到 401，把 `SESSION_REFRESH` 调短。
- 浏览器会话最长七天（oauth2-proxy 的默认值）；刷新令牌失效更早时，以它为准。
