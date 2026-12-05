# DEPLOYMENT.md — 部署指南

三种部署方式（推荐 systemd 用户服务，当前生产即此方式）。

## A. systemd（本机当前运行方式）

```bash
# 1) 构建并安装
npm ci && npm run build

# 2) 数据目录与配置（凭证不入 Git）
mkdir -p ~/.universal-email-mcp
cat > ~/.universal-email-mcp/accounts.json <<'EOF'
{
  "version": 1,
  "accounts": [
    { "id": "jinhong-sales", "label": "锦宏销售", "email": "jinhong.sales@spartina.tech",
      "provider": "imap-smtp", "preset": "netease-enterprise",
      "username": "jinhong.sales@spartina.tech", "passwordEnv": "EMAIL_JINHONG_CLIENT_PASSWORD",
      "send": { "enabled": true } }
  ]
}
EOF
chmod 600 ~/.universal-email-mcp/accounts.json

# 3) 引擎环境文件（含 API Token；Token 自行生成）
cat > ~/.universal-email-mcp/engine.env <<'EOF'
EMAIL_MCP_CONFIG=<HOME>/.universal-email-mcp/accounts.json
EMAIL_MCP_DATA_DIR=<HOME>/.universal-email-mcp
EMAIL_ENABLE_SEND=true
EMAIL_ENGINE_HOST=127.0.0.1
EMAIL_ENGINE_PORT=8787
EMAIL_ENGINE_API_TOKEN=<openssl rand -base64 24 生成>
EMAIL_LOG_LEVEL=info
EOF
chmod 600 ~/.universal-email-mcp/engine.env

# 4) 安装用户级服务（开机自启 + 崩溃 5s 自动重启）
cp deploy/universal-email-engine.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now universal-email-engine.service
loginctl enable-linger $USER   # 确保退出登录后仍运行

# 5) 验证
curl -s http://127.0.0.1:8787/api/v1/health
systemctl --user status universal-email-engine.service
journalctl --user -u universal-email-engine -f
```

## B. Docker Compose

```bash
cd deploy
echo "EMAIL_ENGINE_API_TOKEN=<token>" > .env
npm run build  # 先在宿主机构建 dist
docker compose up -d --build
docker compose logs -f email-engine
```

`accounts.json` 以只读挂载；数据目录 `deploy/data/` 持久化 SQLite 与报告。

## C. 裸进程（不推荐，仅调试）

```bash
set -a; source ~/.universal-email-mcp/engine.env; set +a
nohup node dist/engine.js >> ~/.universal-email-mcp/engine.log 2>&1 &
```

## 运行时验证清单

| 项 | 命令 | 期望 |
| --- | --- | --- |
| 进程存活 | `systemctl --user is-active universal-email-engine` | active |
| 健康检查 | `curl -s localhost:8787/api/v1/health` | `{"status":"ok"}` |
| 引擎健康 | `curl -s -H "Authorization: Bearer $T" localhost:8787/api/v1/system/health` | workerAlive:true |
| 管理后台 | 浏览器打开 `http://127.0.0.1:8787/console/overview` | 真实数据显示 |
| 报告目录 | `ls ~/.universal-email-mcp/reports/` | progress-*.md / daily-*.md / RUNTIME_24H_REPORT.md |
| 崩溃恢复 | `systemctl --user restart universal-email-engine` 后检查未完成任务 | 队列恢复继续执行 |
| Agent 退出 | 关闭所有 IDE 后再查 | 引擎不受影响（独立进程） |

## 数据目录结构

```
~/.universal-email-mcp/
├── accounts.json        # 账号配置（0600，凭证用 passwordEnv 引用）
├── engine.env           # 引擎环境变量（0600，含 API Token）
├── engine.db            # SQLite：账号运行态/队列/消息/事件（WAL）
├── drafts/              # 本地草稿（0600，内容哈希防篡改）
├── approvals.json       # 审批账本（仅令牌哈希）
└── reports/
    ├── progress-*.md    # 每30分钟进度报告
    ├── daily-*.md       # 每日汇总（EMAIL_ENGINE_DAILY_REPORT_HOUR 点）
    ├── alerts/          # 告警文件
    └── RUNTIME_24H_REPORT.md   # 持续刷新，满24h即稳定性证据
```

## 环境变量总表（引擎新增部分）

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `EMAIL_ENGINE_DB` | `$EMAIL_MCP_DATA_DIR/engine.db` | SQLite 路径 |
| `EMAIL_ENGINE_HTTP` | `true` | 启用 REST/Console/MCP-HTTP |
| `EMAIL_ENGINE_HOST` | `127.0.0.1` | 非回环绑定必须配置 API Token |
| `EMAIL_ENGINE_PORT` | `8787` | HTTP 端口 |
| `EMAIL_ENGINE_API_TOKEN` | 无 | Bearer Token；远程访问与所有变更操作必填 |
| `EMAIL_ENGINE_WORK_INTERVAL_SECONDS` | `5` | Worker 轮询间隔 |
| `EMAIL_ENGINE_SYNC_INTERVAL_SECONDS` | `60` | 收件同步间隔 |
| `EMAIL_ENGINE_REPORT_INTERVAL_SECONDS` | `1800` | 进度报告间隔（30分钟） |
| `EMAIL_ENGINE_DAILY_REPORT_HOUR` | `20` | 每日汇总生成小时（本地时间） |
| `EMAIL_ENGINE_REPORTS_DIR` | `$EMAIL_MCP_DATA_DIR/reports` | 报告目录 |
| `EMAIL_CATALOG_URL` | 无 | 配置后目录类自动回复可附真实目录链接 |

v0.1 原有变量（EMAIL_MCP_CONFIG、EMAIL_ENABLE_SEND、EMAIL_RECIPIENT_ALLOWLIST、EMAIL_SEND_RATE_LIMIT_PER_MINUTE 等）全部继续生效，见 README。
