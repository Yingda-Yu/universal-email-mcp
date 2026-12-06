# CLOUD_RUNTIME_ARCHITECTURE.md — 云端运行时架构（v0.3.0）

> 生成：2026-12-02（Asia/Shanghai）
> 适用范围：Universal Email MCP 生产运行环境迁移至 Vercel + Neon。

## 1. 运行时形态拆分

| 运行时 | 位置 | 用途 | 状态 |
| --- | --- | --- | --- |
| 本地 daemon（systemd `universal-email-engine`） | Ubuntu 服务器 | 开发/调试/备份；保留 MCP stdio 与本地 HTTP（127.0.0.1:8787） | 保留，不再是生产 |
| **Vercel Serverless（新增）** | Vercel project `spartina-email-engine`（us-east-1/iad1） | 生产：REST API + 管理后台 + Remote MCP + cron 任务函数 | 本轮建设 |
| GitHub Actions hosted runner | public 仓库 Actions | 高频调度器（Hobby cron 只支持每日 1 次，见 VERCEL_MIGRATION.md §1.2） | 本轮建设 |

禁止事项（Vercel Serverless 约束）：
- 不使用无限循环 / `setInterval` / 后台 sleep 模拟常驻服务；所有 cron 函数执行有限批次后正常返回。
- 不依赖 Vercel 临时文件系统保存生产状态（drafts/approvals/reports 全部落库或对外部对象存储）。
- 不使用 mock 账号。

## 2. 调度链路（P0-03 + P0-05）

```
GitHub Actions (*/5 min, public repo 免费)
  └─ POST {BASE}/api/v1/cron/<task>   Authorization: Bearer $CRON_SECRET
       ├─ dispatch    邮件队列处理（有限批次，≤10 任务/次）
       ├─ sync        收件箱增量同步（每账号 ≤50 封/次）
       ├─ classify    客户回复分类（对新入库未分类消息）
       ├─ reconcile   UNKNOWN 任务/过期租约恢复（只标记，不自动重发）
       ├─ health      账号 SMTP/IMAP 健康检查
       └─ report      进度报告（服务端 30 分钟节流）
GitHub Actions (每日 UTC 12:00 = 北京 20:00)
  └─ POST /api/v1/cron/report         每日运营报告
```

- 两个 workflow：`.github/workflows/email-engine-scheduler.yml`、`email-engine-daily-report.yml`。
- 并发保护：workflow 级 `concurrency: email-engine-scheduler`；服务端函数级复用 DB 原子领取（`FOR UPDATE SKIP LOCKED`，PostgreSQL dialect）+ Worker Lease 心跳 + 过期租约回收。
- 调度遗漏检测：engine `worker_runs`/`heartbeats` 表记录每次执行；System Health 页展示最近一次与预计下一次执行时间；GitHub Actions 运行历史为第二证据源。
- 全部 cron 端点强制 Bearer 认证（CRON_SECRET），无 token 一律 401。

## 3. 任务函数（P0-03 的 7 个有限生命周期任务）

| 函数 | 端点 | 批次上限 | 退出条件 |
| --- | --- | --- | --- |
| dispatchPendingJobs | POST /api/v1/cron/dispatch | ≤10 任务 | 队列空 / 批次满 / 55s 墙钟 |
| syncInboxBatch | POST /api/v1/cron/sync | ≤50 封/账号 | 全部活跃账号轮完 / 55s |
| classifyInboundMessages | POST /api/v1/cron/classify | ≤100 条 | 无未分类消息 |
| reconcileUnknownJobs | POST /api/v1/cron/reconcile | — | 标记过期租约/超时 UNKNOWN，不做自动重发 |
| generateDailyReport | POST /api/v1/cron/report | — | 写 reports 表；progress 30 分钟节流 |
| checkAccountHealth | POST /api/v1/cron/health | ≤全部账号 | 轮完 / 55s |
| recoverExpiredLeases | POST /api/v1/cron/reconcile | — | 同上（与 reconcile 合并入口，内部两个阶段） |

墙钟预算：Hobby/Fluid compute function 最大执行 60s，全部函数按 55s 自检退出。

## 4. 存储层（P0-04）

- 生产库：Neon `email_engine`（独立 database，严禁混入 CRM `neondb` 主库）。
- Preview 库：Neon `email_engine_preview`（P0-12 隔离，PR 部署只连它）。
- 两库已于 2026-12-02 用 neondb_owner 经 HTTPS driver 创建成功。
- 驱动：`@neondatabase/serverless`（HTTPS 443，校园网与 Vercel 均可达；本服务器 TCP 5432 被上游阻断，psql 不可用）。
- 存储抽象：`EmailStore` 接口 + `createEngineDatabase()` 工厂按连接串 scheme 分派（`file:`/本地路径 → node:sqlite；`postgres:`/`neon:` → Neon PG）。SQLite 本地模式保留，行为不变。
- 关键并发语义在 PG 侧落地：任务原子领取、Worker Lease、幂等键唯一约束、发送额度原子扣减、UNKNOWN 保护（不自动重发）、项目级数据隔离。

## 5. HTTP 适配层（P0-03 / P0-07 / P0-09）

- 现有 `src/http/server.ts`（node:http）保留用于本地 daemon。
- 新增 Web 标准（Request/Response）适配：route 逻辑提取为与传输无关的处理函数，Vercel functions 与本地 server 复用同一份业务路由。
- `/mcp` Streamable HTTP：无状态模式；Vercel 侧使用 MCP SDK 的 Web-standard transport（stateless, JSON response），本地保留 node 版实现。兼容性以 P0-09 真实客户端验收为准。
- 控制台认证（P0-07）：生产环境移除 `?token=` URL 登录，改用 HttpOnly 安全会话 Cookie（签名密钥 `CONSOLE_SESSION_SECRET`）；REST/MCP 保持独立 Bearer token（`EMAIL_ENGINE_API_TOKEN`），可撤销。

## 6. 凭证与配置注入

| 变量 | 用途 | 注入方式 |
| --- | --- | --- |
| EMAIL_ENGINE_DB_URL | 生产 Neon email_engine 池化连接串 | Vercel env（encrypted） |
| EMAIL_PREVIEW_DB_URL | Preview Neon email_engine_preview 池化连接串 | Vercel env（encrypted） |
| EMAIL_ENGINE_API_TOKEN | REST/MCP Bearer | Vercel env（encrypted） |
| CRON_SECRET | cron 端点认证（与 GH Actions secrets 一致） | Vercel env + GH secret |
| CONSOLE_SESSION_SECRET | 后台会话签名 | Vercel env（encrypted） |
| EMAIL_JINHONG_ADDRESS / EMAIL_JINHONG_CLIENT_PASSWORD | 网易企业邮箱凭证（credential_ref 机制引用） | Vercel env（encrypted，仅 production+preview） |

- 凭证不进 Git、不进 URL、不进日志。
- 账号注册：生产账号通过 REST/控制台创建（存 DB 行，credential_ref 指向上述环境变量名），不用 accounts.json 文件。

## 7. 域名与部署

- 部署执行者：GitHub Actions（`.github/workflows/vercel-deploy-email-engine.yml`，workflow_dispatch）——校园网不可达 api.vercel.com，本地不做部署。
- 域名顺序：先 vercel.app 验证 → 绑定 `email.spartina.tech`（本网络可达，作为最终交付地址）。
- Preview 部署由 Vercel GitHub integration 在 PR 上触发，强制连接 email_engine_preview，并默认禁用真实发信（`EMAIL_ENABLE_SEND=false` 的 preview 目标策略）。

## 8. 数据备份（P0-14）

- Neon 免费档自带 PITR（短期时间点恢复）；业务级备份由每日报告 + 事件流留存。
- 完整导出走控制台/REST 的认证导出端点（Owner 手动/按需），产物保存在本地 Ubuntu（保留开发仓与备份职责），禁止将含邮件内容的备份推送到公开仓库。
- 本地备份不作为云端运行依赖。
