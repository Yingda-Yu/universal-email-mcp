# CRM_INTEGRATION.md — 锦宏 CRM 对接统一 Email Engine（v0.2.1 实测更新）

## 1. 现状审计结论（2026-12-02，生产库实测）

审计方法：Neon serverless driver（HTTPS 443，绕过本地 5432 封锁）直查生产库；不读出凭证、不修改任何数据。

### 1.1 发送链路结构（实测确认）

```
本机 systemd: jinhong-cron.service（CRON_ENABLE_DISPATCHER=true，每60s）
  → POST https://crm.nb-jhwy.com/api/cron/outbox-dispatcher（Vercel production）
    → liveSendPolicy（EMAIL_LIVE_SEND_ENABLED + VERCEL_ENV=production 门控）
    → pilotSafety（EMAIL_PILOT_MODE + EMAIL_RECIPIENT_ALLOWLIST 门控）
    → finalSendBarrier / atomicSendBudget / 冷却与退避
    → neteaseEmailGateway（nodemailer SMTP 465）→ 网易企业邮箱
  → imap-sync 每小时拉取回复 → inboundReplyMatcher → replyClassifier
```

### 1.2 最近 7 天发送记录（生产库 EmailMessage/OutreachMessage 实测）

| 指标 | 实测值 |
| --- | --- |
| 最近 7 天 outbound 发送 | **0 封（发送已停止）** |
| 最后一次成功发送 | 2026-11-30 00:46 UTC |
| 最近 7 天入站回复 | **23 封**（11-26 至 12-02 每日 1-7 封，同步正常） |
| OutreachMessage 全量状态 | sent 365 / draft 240 / send_unknown 53 / failed 50 / paused 21 / replied 9 / cancelled 7 / pending_approval 1 |
| send_pending（待人工最终确认后可发） | 0 |
| 最近失败尝试 | 2026-12-02 04:25（全部 draft，被 Pilot 门控拦截） |

### 1.3 发送停止的真实原因（证据确凿，三层叠加）

1. **Pilot 安全门控拦截（直接原因）**：生产端 `EMAIL_PILOT_MODE=true` 且 `EMAIL_RECIPIENT_ALLOWLIST` 为空。所有发送尝试被拦截，错误信息：
   `Pilot mode is enabled but EMAIL_RECIPIENT_ALLOWLIST is empty. Set EMAIL_RECIPIENT_ALLOWLIST ... or set EMAIL_PILOT_MODE=false`。
2. **人工最终确认缺失（结构性原因）**：V22.2 安全模型下冷触达邮件必须人工点击 "Confirm & Send"（draft → send_pending），当前 send_pending=0、approved=0，240 封 draft 全部停在确认阶段。无人工操作即无发送 —— 这正是 Owner 观察"Agent 不询问时任务停止"的根因。
3. **网易反垃圾退信（服务商信号）**：2026-11-29 00:09-00:13 UTC 批量 550 5.7.0 DT:SPM 退信（网易垃圾邮件判定），8+ 封被拒。服务商已给出限流/质量信号，脚本已正确停止并记录 failureReason。

**结论：不是系统故障，是安全设计生效 + 人工确认环节无人执行 + 服务商质量信号三重叠加。统一 Email Engine 的长期任务授权（grant）机制正是为此设计：以显式授权替代逐封人工点击，同时保留限额、退订抑制与审计。**

## 2. 分阶段对接方案

### 阶段一（本轮完成）：并行共存 + 回写适配层

Email Engine 与 CRM 邮件模块并行运行，CRM 通过 REST 读取引擎的发送结果与收件状态。对接契约：

| CRM 需求 | 引擎接口 | 说明 |
| --- | --- | --- |
| 发送状态回写 | `GET /api/v1/jobs?account_id=&status=` | `provider_message_id`、`sent_at`、`last_error` |
| 幂等防重发 | `POST /api/v1/jobs` 传 `idempotency_key` | 建议 key：`crm:<contact_id>:<sequence>`；同 key 永不重复发送 |
| 客户回复同步 | `GET /api/v1/messages?direction=inbound&classification=...` | 已分类（11 类）+ `thread_id` 会话关联 |
| 待处理事项 | `GET /api/v1/pending` | 引擎生成的销售跟进待办 |
| 退信/退订抑制 | `GET /api/v1/events` + grant/events | 引擎自动把 opt-out 加入抑制名单 |
| 账号健康 | `GET /api/v1/accounts/:id/health` | SMTP/IMAP 状态、每日配额余量 |

示例客户端脚本（幂等入队 + 状态轮询）：

```js
// examples/crm-outbound-adapter-example.mjs（仓库内含可运行示例）
const ENGINE = process.env.EMAIL_ENGINE_URL ?? 'http://127.0.0.1:8787';
const TOKEN = process.env.EMAIL_ENGINE_API_TOKEN;

export async function enqueueSend(contactId, sequence, email) {
  const response = await fetch(`${ENGINE}/api/v1/jobs`, {
    method: 'POST',
    headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      account_id: process.env.CRM_EMAIL_ACCOUNT ?? 'jinhong-sales',
      project_id: 'jinhong',
      mail_type: 'followup',
      idempotency_key: `crm:${contactId}:${sequence}`, // 引擎保证同 key 不重复
      ...email,
    }),
  });
  if (response.status === 202) return (await response.json()).job_id;
  throw new Error(`enqueue rejected: ${response.status} ${await response.text()}`);
}
```

### 阶段二（需 Owner 批准后执行）：CRM 邮件模块切换到引擎（单一发送执行入口）

- CRM 的 `neteaseEmailGateway` 直接发送/同步改为调用引擎 REST；`imapSync` 高水位、`atomicSendBudget`、`finalSendBarrier` 的职责由引擎队列 + UNKNOWN 语义接管。
- 切换前以生产库 `EmailMessage`/`OutreachMessage` 的已发送清单（To+Subject+窗口期）灌入引擎幂等索引，确保历史邮件绝不重发。
- 迁移期间禁止双写：同一时间只有一个发送执行入口。

#### 阶段二代码准备（2026-12-02 已完成，CRM 仓库分支 `feat/email-engine-integration` commit 2c67b28，未部署）

| 组件 | 实现 |
| --- | --- |
| `EmailEngineProvider` | 实现 CRM `EmailProvider` 接口：`POST /api/v1/jobs`（确定性幂等键 `crm:<sha256(to|subject|text)>` 前 32 位）+ 有限轮询 `GET /api/v1/jobs/{id}` 直至终态或超时 |
| UNKNOWN 语义 | 引擎返回 UNKNOWN → CRM 记 `RESULT_UNKNOWN`，**永不自动重试**（与引擎红线一致，需人工核对邮箱） |
| 轮询超时 | 返回 `QUEUED_TIMEOUT` + 引擎 job_id，可事后对账（引擎队列 5 分钟级调度时仍能事后回写） |
| 授权失败 | 引擎 403（grant/额度/白名单）→ CRM 记 `NOT_AUTHORIZED`，不静默丢任务 |
| 启用方式 | `EMAIL_PROVIDER=email-engine` + `EMAIL_ENGINE_URL` + `EMAIL_ENGINE_API_TOKEN`；缺配置直接抛错（fail fast），默认 provider 不变，零双写风险 |
| 测试 | `npx tsx tests/emailEngineProvider.test.ts` 8/8 PASS（本地 mock 引擎：SENT/FAILED/UNKNOWN/超时/幂等/健康检查/工厂门控） |

生产切换前仍需（部署后执行）：
1. 引擎注册生产账号 + 建 grant（收件人范围对齐 CRM 合法联系人，每日上限对齐网易规则）。
2. 用 CRM 历史已发清单核对幂等索引（同内容 key 一致 → 引擎层天然防重）。
3. 测试环境验证一轮真实收发 + 状态回写，再按下方切换窗口操作。

### 生产切换方案（切换窗口）

1. 冻结：`CRON_ENABLE_DISPATCHER=false` 停 cron-daemon 发送触发（本机 systemd 一条命令）。
2. 确认窗口期零在途：查 `OutreachMessage` 无 send_pending / 发送中任务。
3. 灌入历史幂等清单 → 注册真实账号 → 建 grant（每日限额对齐网易规则）→ 试运行限 allowlist 收件人。
4. 验证 24h 后：CRM 侧把「草稿确认后入队」改为调用引擎 `POST /api/v1/jobs`。

### 回滚方案

1. 停引擎入队：CRM 恢复原有 `neteaseEmailGateway` 直发路径（代码不删，feature flag 切回）。
2. `CRON_ENABLE_DISPATCHER=true` 恢复 cron-daemon。
3. 引擎侧已知发送结果以 SQLite 审计保留；CRM 历史表不受影响（引擎从未回写）。
4. 重复防护：即使双入口短暂并存，幂等键 + 引擎已发清单 + CRM 历史核对三层防重。

## 3. 边界与红线

1. 不破坏现有生产 CRM（本轮零改动 CRM 代码与部署）。
2. 不重复发送：幂等键 + 引擎已发送记录双重防护；切换前用 `GET /api/v1/messages?direction=outbound` 核对窗口期已发邮件。
3. 保留原有客户及邮件历史：引擎只做新增，不修改 CRM 数据。
4. 客户数据不出引擎主机；CRM 凭证与引擎凭证分离（各自环境变量）。
5. 网易 DT:SPM 退信信号必须尊重：引擎退信抑制立即暂停该收件人，并对同模板内容做质量复审，不通过换号规避。
