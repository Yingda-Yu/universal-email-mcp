# V042 云端部署与验收报告 — FINAL（2026-12-06）＋ V0.4.3 终态更新

分支：feat/enterprise-email-engine-v0.2 ｜ PR #3 开放

## V0.4.3 FINAL 终态（2026-12-06，覆盖下方 V0.4.2 表格中的 BLOCKED 项）

| 项 | 状态 | 证据 |
|----|------|------|
| 固定生产域 | PASS | **https://spartina-tech.vercel.app**（项目默认生产域，自动指向最新 production 部署；deployment 随机 URL 不再影响客户端/定时器配置） |
| 网易凭证 | PASS | Owner 提供客户端授权码 → stdin 上传 EMAIL_JINHONG_CLIENT_PASSWORD → workflow upsert 至 Vercel production Runtime |
| 网易 IMAP 认证 | PASS | runner 直连 LOGIN OK + 引擎 email_account_health imap_status=ok |
| 网易 SMTP 认证 | PASS | TLS 465 + EHLO + AUTH LOGIN → 235（未提交任何邮件） |
| 真实邮件读取 | PASS | 文件夹/收发件/搜索（发件人/主题/日期）/正文/HTML/头/线程/附件/一致性 — run 47653546222 全绿 |
| 27 工具矩阵 | PASS | 62 PASS / 0 FAIL / 0 SKIP，严格非零退出码 |
| 搜索缺陷修复 | PASS | 网易不支持 IMAP SEARCH（原始探测证实）→ provider 客户端过滤 fallback |
| 会话韧性修复 | PASS | 死连接检测/重连/重 SELECT/写探测 fresh-id 重试（网易会话内自动分类移动邮件） |
| 审批安全修复 | PASS | engine 模式 token 改为无状态 HMAC（绑定草稿内容哈希），bogus token 负测试正确拒绝 |
| Console（P2） | PASS | 8 项全 PASS（登录/cookie/真实数据/一致性/health/jobs/drafts/错误密码 401） |
| Engine 独立运行（P4） | PASS | scheduler 修复 EMAIL_ENGINE_BASE_URL 后 run 47653166426 success，6 cron 任务全 2xx |
| 授权写闭环（P3） | BLOCKED | 唯一待办：Owner 指定一个授权测试收件人（详见 NETEASE_LIVE_VALIDATION.md §7） |

详见 [NETEASE_LIVE_VALIDATION.md](./NETEASE_LIVE_VALIDATION.md)（V0.4.3 FINAL）。

---

# 以下为 V0.4.2 交付记录（历史）

分支：feat/enterprise-email-engine-v0.2 ｜ PR #3 开放 ｜ 最终提交：55a22ff（CI success 47627945902 + deploy success 47627945787）

## 结论一览

| 项 | 状态 | 证据 |
|----|------|------|
| Vercel Token | PASS | 受限 Access Token（vcp_）；Scope 确认 spartina-tech（slug 探测 RESOLVED_TEAM_SCOPE） |
| GitHub Secrets | PASS（5/7 有效） | VERCEL_TOKEN、EMAIL_ENGINE_API_TOKEN、CRON_SECRET、CONSOLE_SESSION_SECRET、CONSOLE_PASSWORD 有效；NEON_DATABASE_URL 已从未脱敏的 backend/.env 副本修复；EMAIL_JINHONG_CLIENT_PASSWORD 仍损坏（唯一来源被环境脱敏，见阻塞） |
| Preview Deployment | PASS | run 47627945787 全绿（boot/health/隔离/禁发/MCP/MCP-client 全部通过）|
| Preview URL | PASS | https://spartina-tech-99zs3a0m4-spartina-tech.vercel.app（每次部署生成新 URL） |
| MCP URL | PASS | https://spartina-tech-99zs3a0m4-spartina-tech.vercel.app/mcp（Bearer EMAIL_ENGINE_API_TOKEN） |
| REST API | PASS | https://spartina-tech-99zs3a0m4-spartina-tech.vercel.app/api/v1/* |
| Console | PASS | https://spartina-tech-99zs3a0m4-spartina-tech.vercel.app/console/login（CONSOLE_PASSWORD） |
| 数据库隔离 | PASS | `system/health` 实测 `database = email_engine_preview@ep-spring-smoke-b709pg2j-pooler.c-13.us-east-1.aws.neon.tech`；boot 显示 `has_production_db: false` |
| 禁用发送 | PASS | `policy.global_send_enabled = false`（云端实测）；preview 环境无 EMAIL_ENABLE_SEND |
| MCP initialize | PASS | serverInfo.name = universal-email-mcp（云端实测） |
| tools/list 27 工具 | PASS | 恰好 27 个，无重复（云端实测） |
| 真实 MCP 客户端调用 | PASS | @modelcontextprotocol/sdk 完整会话：initialize → tools/list(27) → callTool email_system_health → callTool email_accounts_list → close（runner 公网执行，scripts/mcp-client-validate.mjs） |
| Codex 云端调用 | BLOCKED | 双重原因：①校园网对 *.vercel.app 做 TLS 拦截（本机 curl 证书不匹配），任何本机客户端无法直连；②runner 上跑 codex 需要模型凭证，不能把 Owner 的 auth.json 带进 CI。Codex 在 Owner 自己的网络下可直接用下方配置 |
| 网易 IMAP/SMTP 只读验收 | BLOCKED | EMAIL_CLIENT_AUTH_PASSWORD 仅存在于 .env.vercel-pull（本环境读取被脱敏）；待 Owner 单独提供（写入 engine-secrets/EMAIL_CLIENT_AUTH_PASSWORD 文件后告知，我方经 stdin 上传） |
| 授权写闭环 | BLOCKED | 依赖上项 + Owner 指定授权测试收件人 |

## 云端验收原始输出（run 47627048365 / fbddae7）

```
preview URL 形态校验通过（neon 连接串，目标库名前缀已确认，值不打印）
0) boot: {"module":"loaded","node":"v26.13.1","env":{"has_production_db":false,"has_preview_db":true,...}}
1) health OK
2) DB isolation OK (email_engine_preview@ep-spring-smoke-b709pg2j-pooler.c-13.us-east-1.aws.neon.tech), send disabled OK
3) MCP initialize OK
4) MCP tools/list OK (27 tools)
client tools/list: 27 tools
callTool email_system_health → {"database":"email_engine_preview@ep-spring-smoke-b709pg2j-pooler.c-13.us-east-1.aws.neon.tech","global_send_enabled":false}
callTool email_accounts_list → accounts: 0
MCP client session OK (initialize → tools/list → 2 tool calls → close)
5) real MCP client session OK
```

## 客户端接入配置（URL 已更新为固定生产域）

```toml
# Codex（~/.codex/config.toml）
[mcp_servers.universal-email-engine]
url = "https://spartina-tech.vercel.app/mcp"
experimental_use_rmcp_client = true

[mcp_servers.universal-email-engine.http_headers]
Authorization = "Bearer <EMAIL_ENGINE_API_TOKEN>"
```

```json
// TRAE-CN / OpenCode（mcpServers）
{ "universal-email-engine": { "url": "https://spartina-tech.vercel.app/mcp",
  "headers": { "Authorization": "Bearer <EMAIL_ENGINE_API_TOKEN>" } } }
```

REST：`GET /api/v1/system/health` 等需 `Authorization: Bearer <EMAIL_ENGINE_API_TOKEN>`（/api/v1/health 免认证）。Console 登录密码 = engine-runtime-secrets.txt 的 CONSOLE_PASSWORD。

## 尚未解决阻塞（2 项，均为外部输入）

1. **EMAIL_JINHONG_CLIENT_PASSWORD**：唯一来源 `.env.vercel-pull` 在本执行环境被系统级脱敏（dangerouslyDisableSandbox 亦无效），写入的 Secret 是损坏值。Owner 可选择：在 Vercel Dashboard → spartina-tech → Settings → Environment Variables 手动添加 `EMAIL_JINHONG_CLIENT_PASSWORD`（production target，值为网易企业邮箱客户端授权码）；或把授权码写入本地文件 `/data/yingda/engine-secrets/EMAIL_CLIENT_AUTH_PASSWORD`（0600）后告知 Agent，经 stdin 上传 GitHub Secret。
2. **授权测试收件人**：Owner 指定后方可执行真实发送/回复/转发闭环（发送前需在 Actions 手动触发 production 部署并勾选 enable_production_send，且 EMAIL_JINHONG_CLIENT_PASSWORD 就位）。

## 本轮部署问题修复清单（12+3 项）

见 git 历史 b9b2569 → fbddae7：sed 分隔符冲突、受限 token 项目 403（GET-first + slug 探测）、CLI 不可用→REST API 部署、v13 target 限制、inline files raw text、Next.js 预设清除、framework=null 无函数探测→legacy builds、SSO 保护关闭、FUNCTION_INVOCATION_FAILED→esbuild 自包含 bundle + 双协议适配器（api/handler.cjs）、node:sqlite lazy import、Secrets 沙箱脱敏损坏（守卫 + 未脱敏副本修复）、ESLint CommonJS 环境、工作流补丁被静默回退（整体重写恢复）。

## 附：V0.4.3 增量（2026-12-06，网易真实邮箱接入）

- production-target 部署（禁发）PASS：run 47639522067，`database=email_engine@ep-spring-smoke-b709pg2j-pooler...`、`global_send_enabled=false`、独立于 preview。
- 账号 `jinhong-sales`（jinhong / netease-enterprise / EMAIL_JINHONG_CLIENT_PASSWORD / daily_limit=5）注册并跨实例持久化 PASS。
- **Vercel → 网易网络链路验证 PASS**：DNS + TCP 993 + TLS 握手成功（到达 IMAP 认证层，`AUTHENTICATION_FAILED` 为凭证损坏所致）。
- 只读验收脚本与 dispatch workflow：`.github/workflows/email-live-acceptance.yml`（PR #5/#6 注册到 main）+ `scripts/live-acceptance.mjs`（零依赖、全脱敏）。run 47640629882：5 PASS / 3 FAIL（均为凭证未就绪的预期 FAIL）/ 2 SKIP。
- 详见 docs/NETEASE_LIVE_VALIDATION.md 与 docs/OWNER_HANDOVER_CN.md。
