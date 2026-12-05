# VERCEL_MIGRATION.md — Vercel 云迁移（v0.3.0）

> 生成：2026-12-02（Asia/Shanghai）
> Owner 决策：生产环境迁移至 Owner 个人 Vercel 账户（Hobby 计划，复用现有资源，不新增付费）。
> Ubuntu 服务器仅保留开发/测试/Git/备份/调试职责。

## 1. P0-01 云端资源核验结果（2026-12-02 实测）

### 1.1 授权状态

| 资源 | 状态 | 证据 |
| --- | --- | --- |
| Vercel 账户 | **已授权但 token 过期** | `~/.local/share/com.vercel.cli/auth.json`（username: yingda-yu；token expiresAt=2026-11-10，API 验证 invalidToken:true） |
| Vercel Scope | jinhong 项目团队 `team_rIeXjdcLQam7O8oBPCoPM27g`（project: `prj_GZFcYgt7DI0uEY8nFUNDZn3Wpp1U`，即 crm.nb-jhwy.com） | `.vercel/project.json` |
| Vercel 套餐 | **Hobby**（jinhong 工作流注释实证："Vercel Hobby collapses the */15 vercel.json cron to once per day"） | outbox-dispatcher-cron.yml |
| Neon 账户 | 已授权（经 CRM `.env` 的 `DATABASE_URL`/`DIRECT_URL`，neondb_owner 角色） | 生产库直查成功（Neon serverless driver 走 HTTPS 443） |
| Neon `CREATE DATABASE` 权限 | **已实测可用** | 在现有 project 成功创建/删除 `email_engine_test_20261202`（幂等清理完毕） |
| GitHub | 已授权（gh CLI，Yingda-Yu）；universal-email-mcp 为 **public 仓库** | `gh auth status`、`gh repo view` |
| spartina.tech 域名 | Vercel DNS 托管（forge.spartina.tech → Vercel anycast） | DNS 解析记录 |
| CRM 生产部署 | Vercel production（VERCEL_ENV=production 门控） | liveSendPolicy.ts |

### 1.2 Vercel Hobby 能力核验（P0-01 必答项）

| 能力 | 核验结果 | 对架构的影响 |
| --- | --- | --- |
| Cron Jobs 最小间隔 | **Hobby = 每日 1 次**（官方限制 + jinhong 工作流实证） | 高频调度（1-5 分钟队列处理、5 分钟收件同步）**不能**用 Vercel 原生 cron → 改用 GitHub Actions hosted runner schedule（public 仓库免费无限额度，schedule 最小 5 分钟）触发经认证的 HTTP 端点 |
| Function 最大执行时长 | Hobby/Fluid compute = 60s | 所有 serverless 任务函数按"有限批次 + 正常退出"设计（单次 IMAP 同步批次 ≤ 50 封、发送批次 ≤ 5 封，实测远低于 60s） |
| SMTP 465 出站 | **已证实可用** | CRM 生产（Vercel）2026-11-17~11-29 真实发信有 Message-ID（neteaseEmailGateway → SMTP 465） |
| IMAP 993 出站 | 已间接证实 | CRM imap-sync cron 端点在 Vercel production 每小时运行（7 天拉回 23 封真实回复） |
| 数据库连接 | Neon（同区 us-east-1）→ 低延迟 | 引擎用**独立 Neon database**（`email_engine`），不混入 CRM 库；`CREATE DATABASE` 权限已实测 |
| 额度 | Hobby 免费额度（serverless 执行量以 Owner dashboard 为准，部署后记录实测消耗） | 见 PRODUCTION_DEPLOYMENT.md 资源消耗章节 |

### 1.3 本网络（校园网）出站限制对迁移的影响（实测）

| 目标 | 结果 |
| --- | --- |
| `vercel.com` | 200 通 |
| `api.vercel.com`（76.76.21.21） | **被上游丢弃**（超时；DNS 正常解析） |
| `*.vercel.app` | **被上游 DNS 污染**（解析到 108.160.163.106 = Dropbox IP 段）+ 连接被丢 |
| `crm.nb-jhwy.com`（Vercel 托管自定义域名） | 401 通 |
| `github.com` / `api.github.com` | 200 通 |
| `api.vercel.com` 一次偶发成功 | 首轮测试曾返回真实 JSON（invalidToken），后续持续超时 —— 上游过滤不稳定，**不可依赖** |

**结论（三条硬约束）：**
1. 本服务器**不能**执行 `vercel deploy` / Vercel 管理 API —— 部署与管理走 **GitHub Actions**（云端 runner）或 Owner 网页；生产域名必须用 **email.spartina.tech**（vercel.app 域名在本网络不可达，Owner 校园网内浏览器同样受影响）。
2. 本服务器**可以**访问生产站点 `email.spartina.tech`（自定义域名与 crm.nb-jhwy.com 同类）→ 本机可做验收测试与 MCP 客户端真实验证。
3. 本服务器可以经 Neon HTTPS driver（443）访问生产数据库 → 迁移脚本、数据校验可在本机执行。

### 1.4 需要 Owner 提供的最少信息（阻塞项）

| # | 项 | 用途 | 获取方式 |
| --- | --- | --- | --- |
| 1 | **VERCEL_TOKEN**（scope: jinhong 团队） | GitHub Actions 中创建 project / 设置 env / 绑定域名（runner 云端访问 api.vercel.com 不受校园网限制） | vercel.com → Account Settings → Tokens → Create（一次性，之后全部自动化） |
| 2 | 无 | （其余全部可自动化：Neon 建库已验证权限、GitHub 已授权、域名绑定经 API 完成） | — |

在 Owner 提供 token 之前，先行完成全部代码改造（P0-03/04/05/07/09），使部署成为"一键 Actions workflow"。

## 2. P0-02 独立 Vercel Project 规划

- Project 名称：`spartina-email-engine`（关联现有 GitHub 仓库 Yingda-Yu/universal-email-mcp，不新建仓库、不触碰 jinhong project）。
- 区域：**us-east-1**（与 Neon 数据库 `ep-spring-smoke-b709pg2j` 同区，DB 延迟最低；网易 SMTP 延迟 us-east-1→中国约 200-300ms，已被 CRM 生产两年链路接受）。
- 域名：先 `spartina-email-engine.vercel.app`（vercel.app 仅 Owner 外网可用）→ 验证后绑 `email.spartina.tech`（正式交付地址，本网络可达）。
- 数据库：`email_engine`（production）+ `email_engine_preview`（preview 隔离，P0-12）—— 同 Neon project 独立 database，跨库不可查询，满足"不混入 CRM 生产数据库"。

## 3. 迁移进度

| 阶段 | 状态 |
| --- | --- |
| P0-01 资源核验 | 完成（本文档） |
| Neon 独立数据库创建 | **完成**（`email_engine` + `email_engine_preview`，2026-12-02 经 HTTPS driver 实测创建；psql/TCP 5432 在本网络不可达） |
| P0-05 调度 workflow | **完成**（scheduler 每 5 分钟 + 每日报告 + 一键部署 workflow 已落盘，待 Owner 提供 VERCEL_TOKEN/CRON_SECRET 等 secrets 后启用） |
| P0-04 存储层 async 化 + Neon PG 实现 | 进行中 |
| P0-03 Serverless 运行时（7 个有限生命周期任务函数） | 待 P0-04 完成 |
| P0-06 网易云端真实验证 | 待部署 |
| P0-07 管理后台（真实 PG 数据 + 会话认证） | 待部署 |
| P0-09 REST/MCP 远程验收 | 待部署 |
| P0-10 CRM 对接 | 方案已定（见 CRM_INTEGRATION.md），待云端就绪 |

架构设计详见 [CLOUD_RUNTIME_ARCHITECTURE.md](CLOUD_RUNTIME_ARCHITECTURE.md)。
