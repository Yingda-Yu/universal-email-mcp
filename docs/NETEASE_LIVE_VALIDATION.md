# NETEASE_LIVE_VALIDATION.md — 网易企业邮箱真实验证记录

> 生成：2026-12-02（Asia/Shanghai）
> 结论先行：**本服务器（GuanchaoTong）出站防火墙封锁全部邮件端口，真实收发验证在本机 BLOCKED（网络层）。**
> 凭证已就绪；代码路径与 mock 完全一致；网络放行或异地部署后即可完成闭环。
> 本文不含任何凭证内容。

## 1. 目标账号

| 项 | 值 |
| --- | --- |
| 账号 | jinhong.sales@spartina.tech（网易免费企业邮箱，Coremail） |
| 凭证类型 | 客户端授权密码（CLIENT_AUTH_PASSWORD，非登录密码） |
| 凭证来源 | 已存在于本地 `/data/yingda/jinhong/backend/.env.vercel-pull`（键 `EMAIL_ADDRESS` + `EMAIL_CLIENT_AUTH_PASSWORD`，2026-12-02 核对键存在；值不读出、不入库、不入 Git、不入日志） |
| 预设服务器 | SMTP `smtphz.qiye.163.com:465`（隐式 TLS）/ IMAP `imaphz.qiye.163.com:993`（隐式 TLS），备选 `smtp.qiye.163.com`/`imap.qiye.163.com` |

## 2. 验证清单与当前状态

| # | 验证项 | 状态 | 说明 |
| --- | --- | --- | --- |
| 1 | SMTP 登录 | **BLOCKED（网络）** | TCP 连接无法建立（见 §3） |
| 2 | IMAP 登录 | **BLOCKED（网络）** | 同上 |
| 3 | 文件夹读取 | BLOCKED（网络） | 代码路径已由 mock 验证 |
| 4 | 历史邮件同步 | BLOCKED（网络） | UID 高水位逻辑已实现并测试 |
| 5 | MIME 正文解析 | 代码验证通过 | mailparser，142+27 测试覆盖 |
| 6 | 真实发送测试邮件 | **BLOCKED（网络）** | 发送门禁/审批链路已由 mock E2E 验证 |
| 7 | Message-ID 获取与保存 | 代码验证通过 | worker 持久化 `provider_message_id` |
| 8 | 回复同步 | BLOCKED（网络） | 增量同步 + 去重逻辑已由 mock 验证 |
| 9 | In-Reply-To/References 关联 | 代码验证通过 | thread 关联测试通过 |
| 10 | 退信与错误码处理 | 代码验证通过 | AUTH_FAILED/CONNECTION_FAILED/TIMEOUT/UNKNOWN 分类测试通过 |

## 3. BLOCKED 的实测证据（2026-12-02）

在本服务器上直接探测（`/dev/tcp` 与 `curl` 双重验证）：

| 目标 | 结果 |
| --- | --- |
| `smtphz.qiye.163.com:465` | Connection refused |
| `smtp.qiye.163.com:{25,465,587,994}` | Connection refused / Network unreachable |
| `imap.qiye.163.com:{143,993}`、`imaphz.qiye.163.com:993` | Connection refused / Network unreachable |
| 对照组：`smtp.qq.com:465/587` | 同样被拒 → 端口级封锁，非网易侧问题 |
| 经 privoxy(8118)/clash(7897) 代理连邮件端口 | 代理拒绝/断开（exit 56/97） |
| 对照组：`https://www.baidu.com`、`https://github.com:443` | HTTP 200 正常 |

结论：本机出站仅放行 HTTP(S) 类端口，**所有邮件端口（25/143/465/587/993/994）均被服务器出站防火墙阻断**。CRM 生产环境的真实发信之所以成功，是因为其运行在 Vercel/Railway 云端。

## 4. 网络放行后的验证步骤（预计 < 24h 可完成闭环）

1. Owner 三选一：(a) 本机放行上述两个目标端口；(b) 提供一台有邮件出站的主机部署引擎；(c) 批准在云端（Vercel/Railway）部署引擎独立服务。
2. 将凭证注入环境变量（不入 Git）：
   ```bash
   export EMAIL_JINHONG_CLIENT_PASSWORD='<已存在于 .env.vercel-pull 的客户端授权密码>'
   ```
3. 通过 REST 注册真实账号：
   ```bash
   curl -X POST http://127.0.0.1:8787/api/v1/accounts \
     -H "Authorization: Bearer $EMAIL_ENGINE_API_TOKEN" \
     -d '{"account_id":"jinhong-sales","provider":"imap-smtp","preset":"netease-enterprise",
          "email":"jinhong.sales@spartina.tech","credential_ref":"EMAIL_JINHONG_CLIENT_PASSWORD",
          "project_id":"jinhong","daily_limit":10}'
   ```
4. `GET /api/v1/accounts/jinhong-sales/health` → IMAP 状态应为 `ok`。
5. `POST /api/v1/inbox/sync` → 收件箱同步 + 分类。
6. 创建草稿 → 人工 `universal-email-mcp-approve` → `POST /api/v1/drafts/:id/submit`（带一次性令牌）→ 观察 job 变为 SENT 且有真实 Message-ID。
7. 向授权测试邮箱发送 → 回复 → 再次 sync → 验证 In-Reply-To 会话关联（填写下表）。

## 5. 真实验证结果表（待网络放行后填写）

| 项 | 结果 | Message-ID | 时间 |
| --- | --- | --- | --- |
| SMTP 登录 | TODO_VERIFY | - | - |
| IMAP 登录 | TODO_VERIFY | - | - |
| 真实发出 | TODO_VERIFY | TODO_VERIFY | TODO_VERIFY |
| 客户回复同步 | TODO_VERIFY | TODO_VERIFY | TODO_VERIFY |
| 会话关联 | TODO_VERIFY | - | - |

## 6. 服务商额度（不得以理论值充当生产许可）

- 网易免费企业邮箱账号级发信限制、单日上限、收件人授权要求等 **均需在真实环境核对网易管理后台数据后记录在此**，当前全部标记为 TODO_VERIFY。
- 引擎侧已实现账号级 `daily_limit` + 发送预算 + 退订抑制作为代码层约束，但不替代服务商许可。
