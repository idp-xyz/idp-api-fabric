# Fabric 生产备份的第一次恢复演练

2026-12-10 16:25（北京时间），按 [CR-0004](../../../../decisions/CR-0004.md) 第 4 条，用生产主机上的备份做了第一次恢复演练，**全部通过**。

演练在生产主机上用临时容器 `fabric-drill-*` 进行，放在一个不通外网的独立网络里，不碰运行中的服务，也不启动 worker。脚本是 [`deployments/compose/ops/idp-fabric-restore-drill`](../../../../deployments/compose/ops/idp-fabric-restore-drill)。

## 结果

| 检查 | 结果 |
| --- | --- |
| 备份 | `20261210-162456`，几秒前由 `idp-fabric-backup` 生成。`fabric.dump` 169747 字节，三份文件的摘要都与 `SHA256SUMS` 一致 |
| 导入 | 用部署自己的 postgres 16.14 镜像、设置和 `initdb/` 起空库，`pg_restore --single-transaction` 4 秒完成 |
| 迁移历史 | `fabric-migrate -apply` 认得 32 步迁移，补做 0 步 |
| API | 镜像 `1ea6d89a0253`（0.43.0），5 秒内 `/healthz` 回答 ok，不带令牌的请求返回 401 |
| F07 §15.1 一致性 | 缺制品的 Release、摘要不符的制品、Release 不存在的槽位、代数与最后一次操作不符的槽位、操作有缺口的槽位，都是 0 |
| 数据 | 33 张表、199 行，与运行中的库逐表一致 |
| 恢复时间 | 从开始到 API 可用 5 秒，RTO 是 1 个工作日 |

同一天还在临时容器里验证了真正恢复时要走的另一条路径：在原有实例里删库、重建、再导入。导入成功，应用角色 `fabric_app` 的权限和字符集（UTF8、C.UTF-8）都正确。这条路径的步骤写在主机上的 `/opt/idp-api-fabric/README.md`「真正需要恢复时」一节。

## 同时上线的运维

- 每日备份：每天 03:47，保留 14 天，存在 `/root/backups/idp-api-fabric/`。
- 每周异地备份：负责人电脑每周一拉一份到 D 盘，保留 8 周，不含密钥。第一份 2026-12-10 已拉取并核对摘要。
- 健康检查：每 5 分钟一次，失败时在负责人电脑上弹 Windows 通知。

细节见 [`deployments/compose/README.md`](../../../../deployments/compose/README.md)「备份、健康检查和告警」。

## 证据文件

| 文件 | 内容 |
| --- | --- |
| [drill-report.txt](drill-report.txt) | 演练脚本的完整输出，也就是主机上的 `/root/backups/idp-api-fabric/drills/20261210-162527.txt` |
| [records.json](records.json) | F08 证据记录，等级 E4 |
| [SHA256SUMS](SHA256SUMS) | 证据文件摘要，可用 `sha256sum -c SHA256SUMS` 校验 |

## 复跑

在主机上运行 `sudo idp-fabric-restore-drill`。它默认用最新的备份，报告写到 `/root/backups/idp-api-fabric/drills/`。部署变更、新增迁移、换 postgres 镜像或改备份脚本以后，都要重跑。
