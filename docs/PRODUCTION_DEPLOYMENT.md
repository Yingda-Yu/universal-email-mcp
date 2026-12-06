# PRODUCTION_DEPLOYMENT.md — 生产部署操作手册（P0-02 / P0-12）

> 更新：2026-12-02（Asia/Shanghai）。
> 当前状态：**代码与部署流水线全部就绪，等待 Owner 添加仓库 Secrets 后一键部署。**
> 校园网无法访问 api.vercel.com / *.vercel.app，因此部署在 GitHub Actions 云端 runner 上执行（本机不做 vercel 命令）。

## 1. 前置条件（已完成项 / 待 Owner 项）

| 项 | 状态 |
| --- | --- |
| Neon 独立数据库 `email_engine` + `email_engine_preview` | ✅ 已创建（2026-12-02，与 CRM 同 Neon project、独立 database，跨库隔离） |
| 真实 Neon 全链路验证（DDL/领取/发送/幂等/报告/恢复） | ✅ PASS（见 POSTGRES_MIGRATION.md §5） |
| Serverless runtime + cron 端点 + console 会话认证 | ✅ 本地 195/195 测试 + handler 冒烟 16/16 + console 动作冒烟 10/10 |
| GitHub Actions 部署 workflow | ✅ `.github/workflows/vercel-deploy-email-engine.yml`（已修复 link/build/smoke） |
| 高频调度 workflow | ✅ `email-engine-scheduler.yml`（secrets 配置后自动生效，缺失时安全跳过） |
| **仓库 Secrets（6 个）** | ⏳ **待 Owner 在 GitHub 网页添加**（本 Agent 的 token 无 secrets 写权限） |
| **Actions 启用状态** | ⏳ 新 push 未触发 PR CI、无法 workflow_dispatch（403），请 Owner 检查仓库 Settings → Actions 是否被停用 |

## 2. Owner 操作步骤（一次性，约 10 分钟）

### 2.1 添加仓库 Secrets

GitHub 仓库 → Settings → Secrets and variables → Actions → New repository secret，逐个添加：

| Secret 名 | 值 | 来源/建议 |
| --- | --- | --- |
| `VERCEL_TOKEN` | Vercel 个人账户 token | Vercel → Settings → Tokens（scope 需可见 `spartina-email-engine` 将创建的位置；Owner 名下） |
| `NEON_DATABASE_URL` | Neon 池化连接串（`...pooler.../neondb?...`） | Neon 控制台；workflow 会自动派生 `email_engine` / `email_engine_preview` 双库地址 |
| `CRON_SECRET` | 任意强随机串（如 `openssl rand -hex 24`） | cron 端点认证，与调度 workflow 共用 |
| `EMAIL_ENGINE_API_TOKEN` | 任意强随机串 | REST/MCP Bearer 令牌，发给 TRAE-CN/Codex/OpenCode 用，可随时更换撤销 |
| `CONSOLE_SESSION_SECRET` | 任意强随机串（≥32 字符） | 管理后台会话签名 |
| `CONSOLE_PASSWORD` | Owner 自定的后台登录密码 | 生产后台登录（query token 已移除，仅此密码） |
| `EMAIL_JINHONG_CLIENT_PASSWORD` | 网易企业邮箱客户端授权密码 | 与 CRM 现用凭证同源（复用现有授权码，不新开） |

> 注意：`CONSOLE_PASSWORD` 不在 deploy workflow 的 preflight 清单里，但 console 需要（缺省时后台返回 503 提示）。请一并添加。

### 2.2 触发部署

Actions → **vercel-deploy-email-engine** → Run workflow（分支选 `feat/enterprise-email-engine-v0.2`，或合并 PR #3 后选 main）→ `attach_domain` 勾选（默认 true，自动绑定 `email.spartina.tech`）。

workflow 自动完成：preflight → 派生双库 URL → 创建 Vercel project `spartina-email-engine` → 注入环境变量 → link/pull/build/deploy（us-east-1/iad1）→ 绑定域名 → 无认证 smoke。

### 2.3 部署后配置（一次性）

1. **DNS**：workflow 绑定域名后，按 Vercel 返回的记录在 spartina.tech DNS 处加 CNAME（`cname.vercel-dns.com`）。域名生效前可直接用 `https://spartina-email-engine.vercel.app`（实际以 workflow summary 输出的 PROD_URL 为准）。
2. **调度 Secrets**：追加两个仓库 secret → `EMAIL_ENGINE_BASE_URL`（生产地址）+ 已有的 `CRON_SECRET`。之后 `email-engine-scheduler` 每 5 分钟自动触发全部 cron 任务。
3. **注册生产账号**：浏览器打开 `<PROD_URL>/console` → 用 `CONSOLE_PASSWORD` 登录 → Accounts 页表单创建：
   - 账号 ID：`jinhong-sales`（小写字母/数字/中划线/下划线）
   - 项目：`jinhong`；邮箱：`jinhong.sales@spartina.tech`
   - 预设：`netease-enterprise`；凭证引用：`EMAIL_JINHONG_CLIENT_PASSWORD`
   - 每日限额：先 50（后续按网易实际规则调整）
   - 保存后点「验证」→ 真实 IMAP 连接检查回写状态。
4. **启用发送**：`EMAIL_ENABLE_SEND` 默认策略见 SendPolicy；确认 System Health 页全局发送开关与收件人白名单状态后，创建授权 grant（REST `POST /api/v1/grants`：项目/账号/收件人范围/每日上限/生效期，可随时 paused/revoked）。

## 3. 隔离保证（P0-12）

| 环境 | 数据库 | 网易凭证 | 发送 |
| --- | --- | --- | --- |
| Production | `email_engine`（Vercel env `EMAIL_ENGINE_DB_URL`，仅 production target） | `EMAIL_JINHONG_CLIENT_PASSWORD` 仅注入 production | 按 policy/grant 控制 |
| Preview（PR 部署） | `email_engine_preview`（`EMAIL_PREVIEW_DB_URL`，仅 preview target） | 不注入 | 空库 + 无凭证，天然无法真实发信 |

mock/demo 账号被云端入口拒绝（`provider=mock` → 403），不会被导入生产库。

## 4. 验收清单（部署后立即执行）

| 检查 | 命令/操作 | 预期 |
| --- | --- | --- |
| 存活 | `curl https://<PROD_URL>/api/v1/health` | `{"status":"ok"}` |
| REST 认证 | `curl -H "Authorization: Bearer $EMAIL_ENGINE_API_TOKEN" .../api/v1/system/health` | 200 JSON |
| 未授权拒绝 | 无 token 调 `/api/v1/accounts` | 401 |
| console | 浏览器登录 | Overview 显示真实 PG 数据 |
| cron 认证 | 无 token POST `/api/v1/cron/dispatch` | 401 |
| scheduler | 手动 dispatch `email-engine-scheduler` workflow | 6 个任务全部 ✅ |
| Remote MCP | MCP 客户端连 `<PROD_URL>/mcp`（Bearer） | tools/list 返回 15 个工具 |
| 网易真实验证 | console 创建账号 → 验证 → 发送测试任务 → 测试邮箱收信 → 回复同步 | P0-06 全 14 项（详见 NETEASE_LIVE_VALIDATION.md，部署后填写） |

## 5. 回滚

- 应用层：Vercel Dashboard → Deployments → 上一个生产部署 → Promote / Rollback。
- 配置层：换回任意 token（Vercel env 更新即撤销旧凭证）。
- 数据层：Neon PITR 恢复 `email_engine`；preview 库可随时重建。
- CRM：本仓库从未直接改动 CRM 生产部署；CRM 侧接入在独立分支 `feat/email-engine-integration`（未合并、未部署），恢复原状 = 不合并该分支。

## 6. 部署后计时（P0-13）

24/72 小时无人值守验收计时从 **真实生产部署完成 + 真实邮箱账号连接验证通过** 的时刻开始（记录在 RUNTIME_24H_REPORT.md / RUNTIME_72H_REPORT.md）。本地 mock 运行时长不计入。
