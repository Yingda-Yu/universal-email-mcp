# MCP_CLIENT_SETUP.md — REST API 与 Remote MCP 接入指南（P0-09）

> 生成：2026-12-02（Asia/Shanghai）。
> 远程地址以实际部署结果为准；`email.spartina.tech` 为目标域名，绑定前先使用 Vercel 部署返回的 `*.vercel.app` 地址。

## 1. 端点与认证

| 端点 | 协议 | 认证 | 工具集 |
| --- | --- | --- | --- |
| `https://email.spartina.tech/mcp` | MCP Streamable HTTP（无状态，JSON response） | `Authorization: Bearer <EMAIL_ENGINE_API_TOKEN>` | 15 个引擎工具（email_accounts_list … email_system_health） |
| `https://email.spartina.tech/api/v1/*` | REST | 同上 Bearer Token | 同一套业务能力（见 `/openapi.json`） |
| `https://email.spartina.tech/api/v1/cron/*` | REST（仅调度器调用） | `Authorization: Bearer <CRON_SECRET>` | GitHub Actions 专用，不要给 Agent |
| stdio（本地 daemon `universal-email-mcp`） | MCP stdio | 无网络暴露 | 9 个经典工具（email_list_accounts … email_send_draft） |

- Remote MCP + REST 共 15 个引擎工具，stdio 侧保留 9 个经典工具，合计 24 个工具全部保留。
- Token 可撤销：更换 Vercel 环境变量 `EMAIL_ENGINE_API_TOKEN` 即全部失效重新签发。
- `GET /openapi.json` 公开可读（无敏感信息）；其余 REST 均需 Bearer Token。
- 无状态模式：每次调用独立，不持有会话；全部持久化在 Neon PostgreSQL。

## 2. 工具清单（Remote MCP / 15 个）

| 工具 | 用途 |
| --- | --- |
| email_accounts_list | 列出引擎账号（含状态/额度） |
| email_account_health | 单账号健康检查（真实 IMAP 连接探测） |
| email_search | 搜索已同步邮件 |
| email_read | 读取单封邮件全文 |
| email_thread_get | 读取会话线程 |
| email_draft_create | 创建草稿（落库，内容哈希防篡改） |
| email_reply | 基于已同步收件生成 Re: 回复草稿（自动 In-Reply-To/References） |
| email_send | 直发（需授权范围校验） |
| email_job_create | 创建发送任务（幂等键防重） |
| email_job_status | 查询任务状态 |
| email_job_cancel | 取消排队/重试中的任务 |
| email_inbox_sync | 立即增量同步收件箱 |
| email_reply_classify | 客户回复分类（询价/退订/退信/自动回复等） |
| email_daily_report | 立即生成进度报告与运营统计 |
| email_system_health | 引擎整体健康（心跳/队列/策略） |

stdio 侧 9 个经典工具（本地开发/调试用）：email_list_accounts、email_list_folders、email_list_messages、email_search_messages、email_get_message、email_get_thread、email_create_draft、email_reply、email_send_draft（发送需人工 approve CLI 一次性令牌）。

## 3. TRAE-CN 配置

设置 → MCP → 添加 MCP Server（或直接编辑 MCP 配置 JSON）：

```json
{
  "mcpServers": {
    "universal-email-engine": {
      "type": "streamableHttp",
      "url": "https://email.spartina.tech/mcp",
      "headers": {
        "Authorization": "Bearer <EMAIL_ENGINE_API_TOKEN>"
      }
    }
  }
}
```

本地 stdio 模式（开发机）：

```json
{
  "mcpServers": {
    "universal-email-mcp": {
      "type": "stdio",
      "command": "node",
      "args": ["/data/yingda/universal-email-mcp/dist/index.js"],
      "env": {
        "EMAIL_MCP_CONFIG": "/data/yingda/universal-email-mcp/examples/mock-accounts.json",
        "EMAIL_MCP_DATA_DIR": "/data/yingda/universal-email-mcp/.email-mcp"
      }
    }
  }
}
```

## 4. Codex 配置

`~/.codex/config.toml`（Codex ≥ 0.42 支持 Streamable HTTP MCP）：

```toml
[mcp_servers.universal-email-engine]
url = "https://email.spartina.tech/mcp"

[mcp_servers.universal-email-engine.http_headers]
Authorization = "Bearer <EMAIL_ENGINE_API_TOKEN>"
```

本地 stdio 模式：

```toml
[mcp_servers.universal-email-mcp]
command = "node"
args = ["/data/yingda/universal-email-mcp/dist/index.js"]

[mcp_servers.universal-email-mcp.env]
EMAIL_MCP_CONFIG = "/data/yingda/universal-email-mcp/examples/mock-accounts.json"
EMAIL_MCP_DATA_DIR = "/data/yingda/universal-email-mcp/.email-mcp"
```

## 5. OpenCode 配置

`~/.config/opencode/opencode.json`：

```json
{
  "mcp": {
    "universal-email-engine": {
      "type": "remote",
      "url": "https://email.spartina.tech/mcp",
      "headers": {
        "Authorization": "Bearer <EMAIL_ENGINE_API_TOKEN>"
      },
      "enabled": true
    }
  }
}
```

## 6. REST API

完整 Schema：`GET /openapi.json`（OpenAPI 3.1）。常用调用：

```bash
BASE=https://email.spartina.tech
TOKEN=<EMAIL_ENGINE_API_TOKEN>

curl -s "$BASE/api/v1/system/health" -H "Authorization: Bearer $TOKEN"
curl -s "$BASE/api/v1/accounts" -H "Authorization: Bearer $TOKEN"

# 创建发送任务（幂等键防重；需该账号存在 active 自动发送授权）
curl -s -X POST "$BASE/api/v1/jobs" \
  -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{
    "account_id": "jinhong-sales",
    "project_id": "jinhong",
    "mail_type": "followup",
    "subject": "Quick question about your sourcing plan",
    "to": ["client@example.com"],
    "text": "Hi ...",
    "idempotency_key": "jinhong-2026-12-02-client-001"
  }'

# 手动触发收件同步 / 进度报告
curl -s -X POST "$BASE/api/v1/inbox/sync" -H "Authorization: Bearer $TOKEN"
curl -s -X POST "$BASE/api/v1/reports/progress" -H "Authorization: Bearer $TOKEN"
```

安全规则（与授权机制一致）：

- 发送类端点受 active 状态的 grant 限制（收件人范围 + 每日上限），无授权返回 403。
- 结果不确定的 SMTP 任务进入 `UNKNOWN`，永不自动重发，需人工核对邮箱后处理。
- 收件人白名单、退订/退信抑制名单由引擎统一强制执行。

## 7. 验收状态

| 项 | 状态 |
| --- | --- |
| 本地 handler 冒烟：MCP tools/list、REST、cron、console | PASS（/tmp/ee-api-smoke.mjs 16/16 + console 10/10） |
| `/mcp` Streamable HTTP 兼容性（SDK 1.32.2 WebStandard transport） | 代码就绪；**真实远程客户端验收待部署后执行**（阻塞项：VERCEL_TOKEN） |
| REST Bearer 认证 | 同上，部署后用真实 Token 验收 |
| 域名 `email.spartina.tech` | 待部署后绑定，先用 `*.vercel.app` 验收 |
