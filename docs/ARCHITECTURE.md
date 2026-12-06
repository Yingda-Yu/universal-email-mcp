# ARCHITECTURE.md — Universal Email Engine v0.2.0

## 1. 设计目标

把 v0.1.0 的"被动 MCP 工具集"升级为**独立于 IDE / Agent 会话 / MCP 客户端的企业邮件基础设施**：24/7 常驻、持久化队列、主动收件、异常恢复、可审计授权、统一 REST + MCP 双通道。

## 2. 总体结构

```
                 ┌────────────────────────────────────────────┐
   MCP stdio     │            Engine Daemon (dist/engine.js)  │      REST / Console
   (TRAE/Codex/  │  ┌──────────┐ ┌─────────┐ ┌─────────────┐  │   (127.0.0.1:8787 或远程+Token)
    OpenCode)    │  │ Worker   │ │ Sync    │ │ Reports     │  │  ┌──────────────────────┐
        │        │  │ (发送)    │ │ (收件)   │ │ (30min+日报)│  │  │ http/server.ts       │
        │        │  └────┬─────┘ └────┬────┘ └──────┬──────┘  │  │  REST API            │
        ▼        │       ▼            ▼             ▼         │  │  Admin Console (9页)  │
┌────────────┐   │  ┌─────────────────────────────────────┐   │  │  /mcp Streamable HTTP│
│ tools/     │   │  │        SQLite (WAL, engine.db)      │   │  └──────────────────────┘
│ 9 v0.1 工具 │◄─┼──│  accounts / grants / jobs / messages│───┼──┘
│ 15 引擎工具 │   │  │  pending_items / events / heartbeats│   │
└────────────┘   │  └─────────────────────────────────────┘   │
                 └───────────────┬────────────────────────────┘
                                 ▼
              providers: imap-smtp (imapflow+nodemailer+mailparser) / mock / gmail* / graph*
```

核心原则：**MCP 进程与引擎进程是平等的两个客户端**，共享同一 SQLite（WAL，busy_timeout）。Agent 退出只影响 stdio 会话，引擎不受影响；引擎重启后从数据库恢复队列。

## 3. 关键模块（源码索引）

| 模块 | 职责 |
| --- | --- |
| [src/engine/db.ts](../src/engine/db.ts) | SQLite（node:sqlite，零原生依赖）、WAL、schema v1 |
| [src/engine/registry.ts](../src/engine/registry.ts) | Account Registry：多账号/多项目、健康状态、每日限额、凭证仅存 `credential_ref`（环境变量名） |
| [src/engine/grants.ts](../src/engine/grants.ts) | 可撤销长期任务授权：项目/账号/邮件类型/收件人范围/日上限/有效期/暂停撤销 |
| [src/engine/jobs.ts](../src/engine/jobs.ts) | 持久化任务队列：QUEUED/APPROVED/SENDING/SENT/FAILED/DEFERRED/CANCELLED/UNKNOWN；幂等键唯一 |
| [src/engine/worker.ts](../src/engine/worker.ts) | 唯一发送执行者：指数退避（30s×2^n，上限1h）；**SMTP 结果不确定 → UNKNOWN，绝不自动重发**；崩溃恢复将卡在 SENDING 的任务标记 UNKNOWN |
| [src/engine/sync.ts](../src/engine/sync.ts) | 增量收件：游标分页、dedupe_hash 去重、线程关联、退信/自动回复识别、待办生成、退订抑制 |
| [src/engine/classifier.ts](../src/engine/classifier.ts) | 客户回复 11 类确定性规则分类（中/英/西语），高风险话题标记 requiresHuman |
| [src/engine/reports.ts](../src/engine/reports.ts) | 30 分钟进度报告、每日汇总、告警文件、RUNTIME_24H_REPORT 持续刷新 |
| [src/http/server.ts](../src/http/server.ts) | REST API + Bearer 认证 + 管理后台 + /mcp Streamable HTTP + openapi.json |
| [src/tools/engine-tools.ts](../src/tools/engine-tools.ts) | 15 个引擎 MCP 工具（stdio 与 /mcp 共用） |

## 4. 发送授权链（三层，缺一不可）

```
job → [1] 全局 EMAIL_ENABLE_SEND + 账号 send.enabled
    → [2] 人工一次性审批令牌（approve CLI，绑定草稿内容哈希，SHA-256 入账本）
          或 [2'] 有效期内的 auto_send grant（范围/日上限/撤销）
    → [3] 引擎 Worker 执行（速率限制 + 收件人白名单 + 每日配额 + 退订抑制）
```

- 模型/Agent 无法凭"声称已批准"获得发送能力：令牌只能由人类在独立终端 mint，引擎只存令牌哈希。
- grant 无法绕过 [1] 与 [3]，只能缩小范围。
- UNKNOWN 任务（结果不确定）必须人工核对邮箱后处理，引擎绝不自动重发 → **同一任务不会重复发送**。

## 5. 数据流示例（一次受控发送）

1. `POST /api/v1/jobs`（或 MCP `email_job_create`）→ QUEUED（幂等键去重）。
2. Worker 认领：grant 校验（类型/收件人/日上限）→ APPROVED → SENDING。
3. provider.send() → SMTP 接受 → SENT，`provider_message_id` 落库；outbound 消息写入 messages（Sent Mail 展示）。
4. 失败：可重试 → DEFERRED + 指数退避；永久 → FAILED + 告警；结果不确定 → UNKNOWN + 告警。
5. 每 30 分钟：进度报告文件 + 事件/告警落盘；每日汇总；RUNTIME_24H_REPORT 持续刷新。

## 6. 安全边界

- 凭证：仅存在于环境变量（`credential_ref` 引用），内存中解析；不入库、不入日志、不入 Git、不回传工具结果。
- 邮件内容为不可信外部输入：HTML 保守清理，工具结果始终带 untrusted 提示。
- 远程访问：非回环绑定强制要求 `EMAIL_ENGINE_API_TOKEN`；变更类操作（POST/DELETE）即使在回环也要求 Token。
- 多项目隔离：所有查询按 `project_id` 过滤；console/API 不跨项目泄漏。

## 7. v0.2 已知限制

- 本服务器网络封锁邮件端口 → 真实 SMTP/IMAP 未在本机验证（见 NETEASE_LIVE_VALIDATION.md）。
- 自动回复仅模板化低风险内容（确认/目录链接），价格、合同、交期一律转人工草稿。
- 会话还原为尽力而为；不支持附件发送、OAuth、IDLE、远程草稿箱。
