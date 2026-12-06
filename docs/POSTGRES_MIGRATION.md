# POSTGRES_MIGRATION.md — SQLite → Neon PostgreSQL（P0-04）

> 生成：2026-12-02（Asia/Shanghai）。迁移状态：**代码完成 + 真实 Neon 验证通过**。

## 1. 目标

- 生产环境使用 Neon PostgreSQL 持久化引擎全部状态；**独立 database**，严禁混入锦宏 CRM 生产库。
- 本地 SQLite 模式完整保留（默认行为不变），同一套业务代码通过 `EmailStore` 接口运行在两种存储上。

## 2. 数据库布局（2026-12-02 已创建）

| Database | 用途 | 连接来源 |
| --- | --- | --- |
| `email_engine` | 生产（Vercel production env `EMAIL_ENGINE_DB_URL`） | Neon project `ep-spring-smoke-b709pg2j`（与 CRM 同 project，独立 database，跨库不可查询） |
| `email_engine_preview` | Preview / PR 部署（`EMAIL_PREVIEW_DB_URL`） | 同上 |
| `neondb` | CRM 生产库 | **禁止 Email Engine 使用** |
| `email_engine_test_20261202` | 权限验证用临时库 | 已删除 |

创建方式：`neondb_owner` 经 HTTPS driver（`@neondatabase/serverless`）执行 `CREATE DATABASE`。本服务器 TCP 5432 被校园网阻断，psql 不可用；Neon HTTPS（443）稳定可达。

## 3. 实现架构

- **`src/engine/db.ts`**：`EmailStore` 接口（`run/get/all/transaction` 全 async）；SQLite 实现保持原行为（WAL、IMMEDIATE 事务），SCHEMA_VERSION=2。
- **`src/engine/pg.ts`**：`PgEngineDatabase`
  - 单语句走 Neon HTTP driver（`sql.query(text, params)`），`?` 占位符按序转 `$n`；
  - 事务走 WebSocket `Client` 手动 BEGIN/COMMIT/ROLLBACK，**事务期间 run/get/all 路由到事务连接**（保证 claimNext 的原子性）；
  - 幂等 DDL：17 张表（accounts/grants/jobs/messages/pending_items/events/heartbeats/engine_runs/projects/threads/drafts/suppressions/quota_usage/sync_cursors/reports/engine_meta）+ 索引 + 唯一约束。
- **`src/engine/store-factory.ts`**：`createEngineDatabase()` 按 URL scheme 分派（`postgres://`/`postgresql://` → PG；否则 SQLite 文件）。
- **行锁原子领取**：`claimNext` 在 PG 下 `SELECT ... LIMIT 1 FOR UPDATE`，并发 serverless 实例不会重复领取同一任务；SQLite 靠单写者 IMMEDIATE 事务。
- **`scripts/sqlite-to-postgres.mjs`**：本地 SQLite → PG 迁移脚本（分批 INSERT、幂等、`setval` 校准序列、不打印连接串）。

## 4. 关键并发与安全语义（P0-04 要求项）

| 要求 | 实现 |
| --- | --- |
| 原子任务领取 | `claimNext` 事务 + `FOR UPDATE`（PG）/ IMMEDIATE 事务（SQLite） |
| Worker Lease | `heartbeat_at` + `recoverStaleSending(5min)` 重置过期 SENDING 租约 |
| 幂等键 | `jobs.idempotency_key UNIQUE`；重复创建返回原任务，不产生重复发送 |
| 发送额度 | 账号级 `daily_limit/sent_today` 原子递增 + `quota_usage` 表 |
| UNKNOWN 保护 | SMTP 结果不确定 → `UNKNOWN`，**永不自动重发**，人工核对邮箱 |
| 项目级隔离 | 所有表带 `project_id`；API/console 按项目过滤 |
| 模拟账号防护 | 云端入口拒绝 `provider='mock'` 的账号创建（`EMAIL_ALLOW_MOCK_ACCOUNTS=true` 仅用于临时库调试） |

## 5. 真实 Neon 验证（2026-12-02，`email_engine_preview` 实测）

| 项 | 结果 |
| --- | --- |
| DDL 初始化 + schema_version | PASS |
| 账号 upsert / 授权 grant / 任务创建 | PASS |
| 原子领取 → 发送 → `SENT`（含 provider_message_id） | PASS |
| 幂等键重复创建（返回原任务，不重复入队） | PASS |
| report 表持久化（progress 节流 + daily） | PASS |
| reconcile（过期租约 0，UNKNOWN 0，无自动重发） | PASS |
| health 任务 + 事务内查询 | PASS |
| 测试数据清理 | PASS |

网络注意：Neon HTTP 查询偶发 `fetch failed`（校园网不稳定）；生产环境（Vercel us-east-1 ↔ Neon 同区）不受影响，调用方已有重试。

## 6. 迁移与回滚

- 生产库为全新库，**不导入任何本地演示数据**；生产账号（jinhong.sales@spartina.tech 等）由 Owner 经后台/REST 创建。
- 如需迁移本地引擎历史数据：`node scripts/sqlite-to-postgres.mjs <sqlite-path> <postgres-url>`（输出仅含表名与行数，无凭证/邮件内容打印）。
- 回滚：Vercel env 将 `EMAIL_ENGINE_DB_URL` 指回 SQLite 路径即回到本地模式（引擎代码双存储兼容）。
