# 单机部署：管理 API 与工程门户

这一套 Compose 文件把 Fabric 的内部一侧装在一台主机上：管理 API、工程门户，以及门户前面的登录代理。登录走组织的 OIDC 签发方，Fabric 自己不存密码。

```
浏览器 → 主机的 TLS 反代 → login → portal → api → postgres
```

它不包括：

- `fabric-worker`。没有配置 Outbox 接收端和网关时它只是待命，这里没有起。接网关（ADR-0009）时再加，那时还要工作负载证书。
- 开发者门户（`fabric-developer-portal`）和合作方入口。
- 数据库备份和监控。数据在 `pgdata` 卷里，备份要另外安排。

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

## 日常

```sh
docker compose ps                         # migrate 是 Exited (0)，其余 running
docker compose logs --since 10m api login
curl http://127.0.0.1:<API_PORT>/version  # 运行着的版本和提交
```

- **升级**：构建新镜像，改 `.env` 的 `FABRIC_IMAGE`，`docker compose up -d`。迁移先跑，失败时 API 不会换成新的。
- **调试台**：`.env` 的 `PORTAL_DEBUG_TARGETS` 填 JSON 数组（见 `cmd/fabric-portal/README.md`），再 `docker compose up -d portal`。
- **换客户端密钥**：改 `secrets/login.env` 的 `OIDC_CLIENT_SECRET`，再 `docker compose up -d --force-recreate login`。
- **退出登录**：`<PUBLIC_URL>/oauth2/sign_out` 只结束门户的会话，签发方那边的登录还在。

## 知道的

- 没有备份。
- `api`、`portal` 的镜像里没有 shell，容器没有自带的健康检查；API 用回环口的 `/healthz` 查。
- 签发方的访问令牌寿命短于 `SESSION_REFRESH` 时，页面会间歇得到 401，把 `SESSION_REFRESH` 调短。
- 浏览器会话最长七天（oauth2-proxy 的默认值）；刷新令牌失效更早时，以它为准。
