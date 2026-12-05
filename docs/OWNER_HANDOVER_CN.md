# OWNER_HANDOVER_CN.md — Owner 交接说明（v0.2.0）

> 交付时间：2026-12-02｜分支：feat/enterprise-email-engine-v0.2｜服务已在运行

## 1. 现在就能用的东西

| 能力 | 入口 | 状态 |
| --- | --- | --- |
| 常驻邮件引擎（24/7，不随 Agent/IDE 退出停止） | systemd 用户服务 `universal-email-engine` | ✅ 已运行（systemctl --user status） |
| 统一 REST API | `http://127.0.0.1:8787/api/v1/...`（Token 在 `~/.universal-email-mcp/engine.env`） | ✅ |
| 管理后台（真实数据，非 mock 页面） | `http://127.0.0.1:8787/console/overview` | ✅ |
| MCP（stdio + 远程 Streamable HTTP `/mcp`） | 24 个工具 | ✅（配置见 MCP_CLIENT_SETUP.md） |
| 持久化任务队列（幂等/重试/崩溃恢复/UNKNOWN 防重发） | Jobs 页 | ✅ 已验证：Agent 退出不受影响、重启后任务恢复发送 |
| 客户回复 11 类自动分类 + 待办 + 退订抑制 | Reply Intelligence 页 | ✅（mock 域验证） |
| 主动汇报：30 分钟进度 / 每日汇总 / 告警文件 | `~/.universal-email-mcp/reports/` | ✅ 已生成中 |
| 24 小时稳定性报告 | `reports/RUNTIME_24H_REPORT.md`（每30分钟自动刷新，满24h即验收证据） | ⏳ 运行中，2026-12-03 20:58 后即满 24h |

当前运行的两个账号（demo-a/demo-b）为 **mock 域演示账号**，用于在网易验证完成前证明全链路（入队→授权→发送→Message-ID→状态→报告）真实可用；它们不是生产账号，也不产生真实外发。

## 2. 唯一的 P0 阻塞：本服务器网络封锁邮件端口

实测（命令与结果见 NETEASE_LIVE_VALIDATION.md §3）：本机对 `smtphz.qiye.163.com:465`、`imaphz.qiye.163.com:993` 及所有邮件端口直连/代理均被出站防火墙拒绝（对照组 443 正常）。**这是网络层问题，不是代码或凭证问题。**

凭证已就绪：网易客户端授权密码已在本地 `/data/yingda/jinhong/backend/.env.vercel-pull`（未读出、未入库、未入 Git）。

**需要 Owner 三选一：**
- (a) 为本服务器出站放行 `smtphz.qiye.163.com:465` 与 `imaphz.qiye.163.com:993`；
- (b) 提供一台有邮件出站权限的主机/容器（我出 Docker Compose，`deploy/` 已就绪）；
- (c) 批准在云端（Vercel/Railway，CRM 发信已证明可用）部署引擎独立服务。

放行后 24 小时内即可完成真实收发闭环并回填验证表。

## 3. 你最关心的三个问题

1. **"不问 Agent 就没人发信"解决了吗？** 是。发送由引擎 Worker 执行（独立进程 + systemd 自启），Agent 只负责创建任务/查看状态。引擎不会被对话会话的结束而停止。
2. **会不会重复发信？** 不会。幂等键唯一约束 + 人工审批令牌一次性消费 + SMTP 结果不确定时标记 UNKNOWN 并禁止自动重发（宁可 UNKNOWN 等人工核对，也不盲目重试）。
3. **谁在盯着失败？** 告警事件落库 + reports/alerts/ 告警文件 + 进度/日报；SMTP 认证失败、账号限额、Worker 停止、同步失败都会出现在 Overview 页和报告里，绝不静默。

## 4. 常用操作

```bash
# 查看引擎状态
systemctl --user status universal-email-engine
curl -s -H "Authorization: Bearer $(grep EMAIL_ENGINE_API_TOKEN ~/.universal-email-mcp/engine.env | cut -d= -f2)" \
  http://127.0.0.1:8787/api/v1/system/health

# 看今天发了多少、发给谁、Message-ID
# → 管理后台 Sent Mail 页 / Jobs 页（均为数据库真实记录）

# 暂停某账号（立即生效）
curl -X POST -H "Authorization: Bearer $T" -H 'content-type: application/json' \
  -d '{"status":"disabled"}' http://127.0.0.1:8787/api/v1/accounts/demo-a/status

# 撤销某个自动发送授权
curl -X POST -H "Authorization: Bearer $T" -H 'content-type: application/json' \
  -d '{"status":"revoked","reason":"owner decision"}' http://127.0.0.1:8787/api/v1/grants/<grant_id>/status

# 立即生成一份进度报告
curl -X POST -H "Authorization: Bearer $T" http://127.0.0.1:8787/api/v1/reports/progress
```

## 5. 交付物索引

| 文档 | 内容 |
| --- | --- |
| docs/CURRENT_STATE_AUDIT.md | P0 审计：为什么过去任务跑不起来（根因） |
| docs/ARCHITECTURE.md | 架构与安全边界 |
| docs/NETEASE_LIVE_VALIDATION.md | 网易验证现状 + 阻塞证据 + 放行后步骤 |
| docs/DEPLOYMENT.md | systemd / Docker 部署与环境变量总表 |
| docs/MCP_CLIENT_SETUP.md | TRAE-CN / Codex / OpenCode 配置示例 |
| docs/CRM_INTEGRATION.md | 锦宏 CRM 对接契约与红线 |
| docs/RUNTIME_24H_REPORT.md 路径 | `~/.universal-email-mcp/reports/RUNTIME_24H_REPORT.md`（自动生成） |

## 6. 未完成事项（诚实清单）

- 网易真实收发闭环：BLOCKED（网络，待 Owner 三选一）→ 验证表 TODO_VERIFY。
- 两独立账号隔离验证：已完成 mock 域验证（demo-a@jinhong-demo / demo-b@operations-demo，REST 与控制台可查）；真实域名隔离需在网易验证后进行。
- 24h 稳定性报告：服务 2026-12-02 20:58 启动，报告文件自动累积，满 24h 即为 RUNTIME_24H 证据。
- CRM 阶段二切换（CRM 邮件模块改为调用引擎）：需 Owner 批准，本轮未动 CRM 生产代码。
- 自动回复的 AI 意图增强（可选 EMAIL_AI_ENDPOINT）：本轮为确定性规则分类，未接外部 AI API，无编造意图。
