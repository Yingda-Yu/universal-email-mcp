# V0.4.0 验收报告 — Universal Email MCP

日期：2026-12-04 · 分支 `feat/enterprise-email-engine-v0.2` · HEAD `eb6c255` · PR #3
测试：242 通过（20 文件）· typecheck/lint/build 全绿

## 逐项验收（任务书 10 问）

### 1. Remote MCP 一共能调用多少个真实工具？
**PASS — 27 个**（15 个引擎工具 + 12 个新增实时邮箱工具）。
- 证据：MCP 协议级测试（真实 Client.listTools）断言无重复名且每工具显式 `account_id`（`test/unit/register-all.test.ts`）。
- 注册层：`src/tools/register-all.ts`，同时接入 daemon `/mcp` 与 serverless `/mcp`（stdio 经典工具集保留，无重复注册）。

### 2. 哪些工具操作真实邮箱，哪些操作本地缓存？
**PASS — 明确分层**：
- **真实邮箱（provider 直连）**：`email_folders_list`、`email_mailbox_list`、`email_mailbox_search`、`email_mailbox_read`（含 HTML/完整头）、`email_mailbox_thread`、`email_flag_set`、`email_message_move`、`email_attachment_get`、`email_mailbox_reply`、`email_mailbox_forward`、`email_send`、`email_job_*`（经 provider 执行）。
- **引擎本地状态**：`email_accounts_list`、`email_account_health`（IMAP 可达性探测真实）、`email_search`、`email_read`、`email_thread_get`、`email_inbox_sync`、`email_draft_create`、`email_reply`、`email_reply_classify`、`email_daily_report`、`email_system_health`、`email_draft_update`、`email_drafts_list`。
- Console 同步库页面已标注“同步副本”，实时页直连 provider，不冒充实时状态。

### 3. 是否能够直接读取网易企业邮箱？
**BLOCKED（代码就绪，环境受阻）**。
- imap-smtp provider 全接口已实现并通过 mock 验收（folders/list/search/read/thread/flags/move/attachments）。
- 本机（校园网）`smtp.qiye.163.com:465` / `imap.qiye.163.com:993` TCP 出站 network unreachable（实测）。
- 云端验证阻塞项见第 10 条（Actions secrets 未配置）。

### 4. 是否能够远程发送测试邮件？
**本地全链路 PASS；真实网易发送 BLOCKED**。
- codex 真实客户端经 MCP：草稿 → 人工 approve CLI 一次性令牌 → `email_send` → worker → job `SENT`，`provider_message_id=<mock-1-1796382799943@universal-email-mcp.invalid>`（job_c207b00f…）。
- 过程中发现并修复真实 bug：`jobs.create` 未写 `draft_id` 列，导致所有草稿发送失败（“A message must contain text or HTML content”）；含回归测试。
- 真实网易发送：BLOCKED（同第 3 条）。

### 5. 是否能够回复及转发？
**回复 PASS（真实客户端完整 8 步）；转发 PASS（单测：Fwd: 主题、引用正文、include_attachments 抓取原附件）**。真实网易侧 BLOCKED（同上）。

### 6. 是否能够处理附件？
**PASS（工具链完整）**：列出元数据（read 返回）、按 index/content_id 下载（10MB 上限）、转发携带、OutgoingMessage/Draft 附件校验（≤10 个、单个 10MB、总 25MB）、nodemailer multipart。真实网易侧 BLOCKED（同上）。

### 7. 是否能够标记、移动和归档？
**PASS（provider 层 + MCP 层）**：mark_read/unread/star/unstar（返回变更后完整 flag 状态供复核）；move 到 archive/trash/任意路径（special-use 解析 + 回退，移动后源邮箱复核 `verified` 语义）。测试含“标记后 unread_only 列表复核为空”。真实网易侧 BLOCKED（同上）。

### 8. 草稿及审批是否已经持久化到 Neon？
**实现+单测 PASS；生产 Neon 连通验证 BLOCKED**。
- `DbDraftStore`（payload 整体持久化、update 乐观并发 WHERE content_hash）与 `DbApprovalService`（事务内 `used_at IS NULL` 原子消费，防重放）已实现并接入 serverless 运行时；`/tmp/email-engine` 依赖已移除。
- 跨实例测试：实例 A 创建草稿 → 实例 B 读取并修改（content_hash 变化、旧审批令牌失效）→ 实例 C 列表可见（`test/unit/db-stores.test.ts`、`register-all.test.ts` cross-instance 用例）。
- 生产 Neon 实库连通验证：BLOCKED（校园网 TCP 5432 阻断 + secrets 未配置，见第 10 条）。

### 9. 是否完成真实 Agent 客户端调用？
**PASS — Codex CLI 0.163（真实 MCP 客户端，Streamable HTTP + Bearer）**：
1) `email_accounts_list` 列出账号 ✅ 2) 选择账号 ✅ 3) `email_mailbox_search` 搜索测试邮件 ✅ 4) `email_mailbox_read` 阅读 ✅ 5) `email_mailbox_reply` 创建回复草稿 ✅ 6) 人工 approve 授权后 `email_send` 发送 ✅ 7) `email_job_status` 查询 SENT ✅ 8) `email_mailbox_thread` 复核引用链 ✅（线程按 References 重建，顺序正确）。
- 已知限制：mock provider 的 send 不回写 Sent 文件夹（真实 IMAP 由服务商服务端保存，P0-05 真实验收时需核对 Sent 同步）。

### 10. Vercel 调试部署是否真实可访问？
**BLOCKED — Owner 侧一步配置**。
- 已完成：4 个 workflow 已注册到 main（PR #4，仅 workflow 文件，未合并引擎代码）；CI 全绿；`vercel-deploy-email-engine.yml` 支持 PR 自动部署 **Preview**（独立 `email_engine_preview` 测试库、无 `EMAIL_ENABLE_SEND` → 默认禁真实发送）+ `workflow_dispatch` 生产部署；7 个 secret 预检已内置。
- 阻塞原因：仓库 **Actions Secrets 全部未配置**（deploy run 47273290748 preflight 实证：7/7 missing）；`gh secret set` 返回 403（TRAE 集成 token 无 secrets 写权限）；本地无 VERCEL_TOKEN（过期）且校园网阻断 api.vercel.com。
- **Owner 解锁步骤**（约 5 分钟）：
  1. 生成 Vercel token（vercel.com/account/settings/tokens）→ `echo <token> > /data/yingda/engine-secrets/VERCEL_TOKEN`
  2. 用有 repo admin 权限的 PAT 执行：`GH_TOKEN=ghp_xxx bash /data/yingda/engine-secrets/set-actions-secrets.sh`（脚本自动从本地凭证读取 Neon URL / 网易密码并生成 CRON/API/Console 密钥，不打印明文；运行时密钥存 `/data/yingda/engine-secrets/engine-runtime-secrets.txt`）
  3. 之后任意 PR push 自动部署 Preview；Actions 页手动 Run workflow 部署生产。

## 提交清单（本轮）
- `b81e298` P0-01 统一注册层 + 12 个实时邮箱工具 + 附件全链路
- `270d503` lint 修复（CI 转绿）
- `0bb6e3a` deploy workflow Preview 步骤
- PR #4（main）workflow 注册（含 ci.yml hashFiles 守卫）
- `4c82221` jobs.draft_id 修复 + 回归测试（真实客户端发现的 bug）
- `eb6c255` Console 实时邮箱页 + 草稿列表/创建（P0-07）

## 结论
Remote MCP 已成为完整、无重复、可被真实 Agent 远程操作的企业邮箱服务（27 工具，账号级显式路由，本地 mock 全链路验收通过）。剩余外部依赖唯一：Owner 配置 GitHub Actions Secrets 后，云端 Preview/生产部署与真实网易验收（P0-05）即可在同一链路上执行。
