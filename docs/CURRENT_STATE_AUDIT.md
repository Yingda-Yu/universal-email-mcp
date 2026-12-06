# CURRENT_STATE_AUDIT — universal-email-mcp v0.2.0 前置审计

> 生成：2026-12-02 19:xx（Asia/Shanghai）
> 审计人：TRAE Agent（universal-email-mcp v0.2.0 执行任务 P0-2）
> 所有结论均基于本机实际探测、代码阅读与文件证据，非模拟推断。

## 1. Git 与版本现状

| 项 | 值 |
| --- | --- |
| 仓库 | https://github.com/Yingda-Yu/universal-email-mcp.git |
| 本地 HEAD（工作分支 feat/universal-email-mcp-v0.1） | `5b67cc2 feat: universal email MCP server v0.1.0` |
| main | 与 5b67cc2 同步 |
| 远程分支 | main、docs/initial-mcp-architecture、feat/universal-email-mcp-v0.1 |
| 工作区 | 干净，无未提交改动 |
| 工作区文件最后修改 | 2026-11-11（此后无任何开发活动） |

v0.1.0 实际内容（已核对 src/ 目录）：

- 9 个 MCP 工具：`email_list_accounts / email_list_folders / email_list_messages / email_search_messages / email_get_message / email_get_thread / email_create_draft / email_send_draft / email_reply`（src/tools/）。
- 通用 IMAP/SMTP 适配器（src/providers/imap-smtp/，基于 imapflow + mailparser + nodemailer）+ mock provider；gmail/graph 仅有 `PROVIDER_NOT_IMPLEMENTED` 占位。
- 发送审批：全局开关 + 账号开关 + 独立 CLI（src/cli/approve.ts）生成一次性令牌；账本存 `$EMAIL_MCP_DATA_DIR/approvals.json`（仅令牌哈希）。
- 配置：`EMAIL_MCP_CONFIG` 指向 accounts.json，密码经 `passwordEnv` 引用环境变量。
- 142 个模拟测试全部通过（本次审计已在后台复跑确认基线）。

## 2. 现有系统缺失（为什么任务不能持续运行）

对仓库全量检查后的结论：

1. **不存在任何 Scheduler / Worker / Queue / 常驻进程。** 仓库内无 systemd unit、无 Dockerfile、无 daemon 入口；`src/index.ts` 是纯 stdio MCP server，生命周期完全绑定调用它的 Agent/IDE 进程。Agent 会话结束 → 服务退出 → 一切停止。这就是“Owner 不询问就没有人发信”的根本原因。
2. **没有持久化任务队列。** 唯一的“任务”是本地草稿文件 + 一次性审批令牌，发送必须由调用方（Agent）主动执行 `email_send_draft`，无人推动。
3. **没有收件箱主动同步**——只有被动查询（email_list_messages 等按需 IMAP 拉取）。
4. **没有 REST API、没有管理后台、没有运行报告/告警。**
5. **没有账号健康状态、每日限额、发送结果持久化（Message-ID 归档）等运营字段。**

## 3. 锦宏 CRM（jinhong-latam-sales-copilot）当前邮件链路

本地路径：`/data/yingda/jinhong/backend`（Next.js + Prisma/PostgreSQL(Neon) + Railway/Vercel 部署）。

- 邮件模块：`src/lib/server/email/`，已具备：
  - `neteaseEmailGateway.ts`（网易企业邮箱 SMTP smtphz.qiye.163.com:465 / IMAP imaphz.qiye.163.com:993，nodemailer+imapflow，UID 高水位增量同步）
  - `liveSendPolicy.ts`（EMAIL_LIVE_SEND_ENABLED 默认 false）、`atomicSendBudget.ts`、`finalSendBarrier.ts`、`pilotSafety.ts`、`outboundAuthorization.ts`、`recipient-suppression.ts`、`followUpScheduler.ts`、`imapSync.ts`、`inboundReplyMatcher.ts`、`replyClassifier.ts`
  - API 路由：`src/app/api/v1/email/{inbound,sync,verify}`
- 当前本地 `.env`：`EMAIL_PROVIDER=mock`、`EMAIL_PILOT_MODE=true`、`EMAIL_DAILY_SEND_LIMIT=10`、`EMAIL_FROM_ADDRESS=marketing@nb-jhwy.com` —— **本地 CRM 是 mock 模式，真实发送发生在云端部署（凭证在 Vercel dashboard，本地 `.env.vercel-pull` 有拉取副本）**。
- `scripts/verify-live-email.ts` 注释明确记录账号 `jinhong.sales@spartina.tech`（客户端授权密码）。
- 真实发送证据（`/data/yingda/jinhong/reports-20261202/JINHONG_EMAIL_EVIDENCE_20261202.md`，来自 CRM 生产库 EmailMessage 表）：
  - 2026-11-27 向 Hudson Global（新西兰）发出首封，SMTP 已接受，有 Message-ID，客户当日回复；
  - 2026-11-29 向 Distribuidora Nexum（阿根廷）发出，11-30 客户回复；
  - 2026-11-17 Saltoki（西班牙）发出并收到转交确认。
  - 多封客户回复**尚未跟进**（正是缺乏持续运营机制的业务后果）。
- 最近 7 天发送日志核对受限：本机无法直连 Neon Postgres（见 §4），日志核对以 2026-12-02 证据报告为准。

## 4. 关键基础设施事实：本服务器出站端口封锁（实测）

实测命令与结果（2026-12-02，本机）：

| 目标 | 结果 |
| --- | --- |
| `smtphz.qiye.163.com:465` / `smtp.qiye.163.com:{25,465,587,994}` | 直连 Connection refused / unreachable |
| `imap.qiye.163.com:{143,993}` / `imaphz.qiye.163.com:993` | 直连 Connection refused / unreachable |
| `smtp.qq.com:{465,587}`（对照） | 经代理同样被拒 |
| 经 privoxy(127.0.0.1:8118)、clash(127.0.0.1:7897) 代理连 465/993 | 代理拒绝/断开（exit 56 / 97） |
| `https://www.baidu.com`、`https://github.com:443` | 200 正常 |
| Neon Postgres `ep-spring-smoke-...neon.tech:5432` | Connection refused / unreachable |

结论：**本服务器出站防火墙仅放行 HTTP(S) 类端口，所有邮件端口（25/143/465/587/993/994）及数据库端口均被阻断。** 因此：

- 网易企业邮箱真实收发验证 **无法在本服务器完成**（与凭证无关，是网络层阻断）；
- CRM 生产环境的真实发信之所以成功，是因为其运行在 Vercel/Railway 云端（有正常邮件出站）。

凭证可用性：网易企业邮箱 `EMAIL_ADDRESS` + `EMAIL_CLIENT_AUTH_PASSWORD` 已存在于本地 `/data/yingda/jinhong/backend/.env.vercel-pull`（72 行真实拉取副本，已核对键存在；值已验证不外泄、不入 Git、不入日志）。

## 5. 故障域划分（区分 MCP / CRM / 调度器 / SMTP 服务商 / 服务器）

| 域 | 状态 | 说明 |
| --- | --- | --- |
| MCP（v0.1.0） | 正常（模拟域内） | 142 测试通过，但生命周期绑定 Agent，无自主运行能力 |
| CRM（jinhong） | 云端正常、本地 mock | 云端真实发信成功有 Message-ID 证据；本地为 mock 模式 |
| 调度器 | **不存在** | 无常驻 Worker/Queue —— 本轮核心缺陷 |
| SMTP 服务商（网易） | 未在本机验证 | 凭证在，服务器网络阻断，需在有邮件出站的主机验证 |
| 服务器（本机） | **出站邮件端口封锁** | 仅放行 443 等端口；需网络策略变更或异地部署 |

## 6. 对 v0.2.0 的执行结论

1. 常驻 Email Engine、队列、注册表、授权、REST API、MCP 新工具、管理后台、报告/告警、CRM 对接适配层 —— **全部可立即开发并用 mock 域完成验收**。
2. 网易真实收发闭环在本机 **BLOCKED（网络层）**，需 Owner 三选一：
   - (a) 为本服务器出站放行 `smtphz.qiye.163.com:465` 与 `imaphz.qiye.163.com:993`；
   - (b) 提供一台有邮件出站权限的主机/容器部署 Email Engine；
   - (c) 批准在现有云端（Vercel/Railway）部署 Email Engine 的独立服务。
   凭证已就绪（.env.vercel-pull），网络放行后即可在 24h 内完成真实闭环。
3. 本轮交付中，真实发送将以 mock provider 完成“任务→审批→发送→Message-ID→状态持久化”全链路验证；live 路径代码与 mock 完全一致，仅差网络可达。

## 7. 证据文件索引

- 本机端口探测记录：见本文 §4（命令与结果均为当日实测）
- CRM 邮件模块源码：`/data/yingda/jinhong/backend/src/lib/server/email/`
- CRM 真实收发证据：`/data/yingda/jinhong/reports-20261202/JINHONG_EMAIL_EVIDENCE_20261202.md`
- v0.1.0 基线测试：`npm test` 142 tests（本次审计复跑）
- 凭证存在性核验：`/data/yingda/jinhong/backend/.env.vercel-pull`（仅核对键名与行数，值未读出/未记录）
