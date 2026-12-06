# NETEASE_LIVE_VALIDATION.md — 网易真实邮箱接入验收（V0.4.3 FINAL）

日期：2026-12-06 ｜ 分支：feat/enterprise-email-engine-v0.2 ｜ PR #3 开放
生产验收环境：**https://spartina-tech.vercel.app**（项目固定生产域，自动指向最新 production 部署；
`global_send_enabled=false`，独立库 `email_engine`）
验收执行环境：GitHub-hosted runner（校园网对 *.vercel.app 做 TLS 拦截，本机无法直连）
**最终验收记录：run 47653546222 —— 62 PASS / 0 FAIL / 0 SKIP，退出码 0**

## 1. 账号注册（P0-03）— PASS

通过 REST `POST /api/v1/accounts`（Bearer 认证）在 production 引擎注册：

| 字段 | 值 |
|------|-----|
| account_id | `jinhong-sales` |
| project_id | `jinhong` |
| provider | `imap-smtp` |
| preset | `netease-enterprise`（imap.qiye.163.com:993 / smtp.qiye.163.com:465） |
| email | `jinhong.sales@spartina.tech` |
| credential_ref | `EMAIL_JINHONG_CLIENT_PASSWORD` |
| status | `active` |
| daily_limit | `5`（保守测试值，非服务商官方额度） |

验证：`accounts: 1`、无重复、跨请求（两次独立 serverless 实例）持久一致。`credential_ref`
按安全设计**不在账号列表回显**（仅凭据名引用，明文只存在于 GitHub Secret → Vercel Runtime）。

## 2. 直连网易探测（P0-03，runner → 网易真实凭证）— 全部 PASS

| 探测 | 结果 |
|------|------|
| A1/A2 DNS 解析 imap/smtp.qiye.163.com | PASS |
| A3 TLS 993 + **IMAP LOGIN（真实凭证）** + SELECT INBOX | PASS（LOGIN a1 OK） |
| A3b 原始 IMAP SEARCH 探测 | **网易对 SEARCH FROM/SUBJECT 全部返回空**（服务器不支持） |
| A4 TLS 465 + EHLO + **AUTH LOGIN（真实凭证）** | **PASS（235 Authentication successful）**，未提交任何邮件 |

## 3. 实时 IMAP 只读验收（P0-04，16 项）— 全部 PASS

经远程 MCP（`/mcp` JSON-RPC，Bearer 认证）对真实邮箱执行：

1. 文件夹列表（INBOX/已发送/草稿箱/垃圾邮件/已删除/广告邮件，含 special_use）✓
2. INBOX 最近 10 封 ✓
3. Sent（`已发送`）最近 10 封 ✓
4. 按发件人搜索 ✓（`hits>=1`）
5. 按日期范围搜索（sender + since/before）✓
6. 按主题搜索 ✓
7. 完整正文读取（`BODY.PEEK`，**不改变已读状态**）✓
8. HTML + 纯文本解析 ✓
9. RFC 5322 头块 ✓
10. Message-ID 头 ✓
11. In-Reply-To / References 解析 ✓
12. 线程重建 ✓
13. 附件列表 ✓
14. 附件下载 base64 校验（.eml，4590B）✓
15. 重复读取一致性 ✓
16. 跨 serverless 实例持久化 ✓

### 过程中定位并修复的真实缺陷

| 缺陷 | 根因 | 修复 |
|------|------|------|
| 搜索全部 0 命中 | 网易 IMAP 对所有 SEARCH 键返回空（原始协议探测证实） | provider 客户端过滤 fallback：SEARCH 空 → 最新 200 UID 窗口 envelope 匹配 |
| 大流量后命令全部 `PROVIDER_ERROR` | 网易在 FETCH 突发后丢弃会话但客户端继续复用死连接 | transport `usable` 检查 + close 监听 + 服务器 NO 拒绝时重连重试一次 |
| 重连后 `No mailbox is selected` | 新会话未恢复选中邮箱 | withSessionRetry 重 SELECT `lastMailbox` |
| move 后 move-back `MESSAGE_NOT_FOUND`，1 封邮件滞留已删除 | 新位置定位用 `searchUids`（网易不可用）返回旧 ref | 改为 UID 窗口扫描匹配 Message-ID 头 |
| flag/move/reply 随机失败 | 网易会话内自动分类移动邮件（INBOX 10 封 → 4 封），UID 短暂有效后失效 | 写探测取 fresh id + 单次安全重试；服务器移动竞态如实 SKIP |

## 4. 27 个 MCP 工具能力矩阵（P0-05）

验收方式：只读工具全部真实调用；写工具在不产生真实发送的前提下验证
（draft 创建/修改/列表、reply/forward 草稿准备、flag set+revert、move+move-back、
send/job 负测试）；最终 run **62 PASS / 0 FAIL / 0 SKIP**。

引擎层（15）：`email_accounts_list` / `email_account_health` / `email_search` /
`email_read` / `email_thread_get` / `email_draft_create` / `email_draft_update` /
`email_drafts_list` / `email_reply` / `email_send`（负测试：bogus token 正确拒绝）/
`email_job_create`（负测试：无 grant 正确拒绝）/ `email_job_status` / `email_job_cancel` /
`email_inbox_sync` / `email_reply_classify` / `email_daily_report` / `email_system_health`
邮箱层（12）：`email_folders_list` / `email_mailbox_list` / `email_mailbox_search` /
`email_mailbox_read` / `email_mailbox_thread` / `email_flag_set` / `email_message_move` /
`email_attachment_get` / `email_mailbox_reply` / `email_mailbox_forward` +
（与上重合 2 个由 tools/list==27 断言覆盖）

严格退出码：任何 FAIL → workflow 非零退出，**不存在"脚本内部 FAIL 但 workflow 全绿"**。

### 安全修复（本轮新增）

engine 模式审批 token 曾存在缺口（任意 20+ 字符串即可通过）。已修复为
**无状态 HMAC**：`umat_<expiry>_<hmac(secret, account|draft|contentHash|expiry)>`，
绑定草稿内容哈希、可过期、不可由 AI 伪造；approve CLI 新增 `--content-hash`
engine 模式；`jobSubmitDraft` 双闸门（policy 开关 + HMAC 验证）。负测试证实
bogus token 被正确拒绝。

## 5. Console（P2）— 8 项全部 PASS

密码登录 → HMAC 会话 cookie → overview 含真实账号 jinhong-sales → accounts 页与
REST 一致 → health（db email_engine + 禁发状态）→ jobs/drafts 页 → 错误密码 401。
Console URL：**https://spartina-tech.vercel.app/console**（CONSOLE_PASSWORD 登录）。

## 6. Email Engine 独立运行（P4）— PASS

- 定时任务独立运行：GitHub Actions `email-engine-scheduler.yml`（每 5 分钟）+
  `email-engine-daily-report.yml`（每日 12:00 UTC）调 `/api/v1/cron/*`（Bearer CRON_SECRET）。
  修复 `EMAIL_ENGINE_BASE_URL` 为固定域后 **run 47653166426 success**，
  6 任务（dispatch/sync/classify/reconcile/health/report）全部 HTTP 2xx。
- 邮件同步不依赖 Agent 在线 ✓（cron/sync 独立执行）
- 任务队列持久化（Neon `jobs` 表 + `FOR UPDATE` 租约）✓；实例重启不丢 ✓
- 同步游标（opaque uid refs + dedupe hash）✓；幂等（`idempotency_key` 唯一）✓
- 异常恢复（reconcile 恢复 UNKNOWN/过期租约，max_attempts 重试）✓
- 日志可定位（events 表 + workflow step summary）✓

## 7. 下一步（唯一待办：授权测试收件人）

1. Owner 指定**一个授权测试收件人**邮箱。
2. Agent 启用严格 Allowlist（`EMAIL_RECIPIENT_ALLOWLIST=<该地址>`），
   以 `enable_production_send=true` 触发一次部署。
3. 执行草稿 → approve CLI mint（engine HMAC 模式）→ `email_send` →
   真实送达确认 → 回复/转发/附件 → Sent 同步 → 状态核对。
4. 测试完成后恢复默认禁发（重新部署去掉 enable_production_send）。
5. 备注：验收期间 1 封 INBOX 邮件曾被 move 测试移入"已删除"文件夹（move-back
   当时受网易 SEARCH 限制失败，provider 已修复）；如需恢复，用
   `email_message_move` 对该邮件执行 destination=INBOX 即可。
