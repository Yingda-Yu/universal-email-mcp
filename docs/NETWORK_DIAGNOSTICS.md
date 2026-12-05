# NETWORK_DIAGNOSTICS.md — 网络阻塞独立复核报告

> 生成：2026-12-02（Asia/Shanghai）
> 结论先行：**本服务器上游网络防火墙仅放行 HTTP/HTTPS（80/443）出站，全部邮件端口及数据库端口被上游拦截（TCP RST）。本机防火墙未启用；Agent 沙箱与真实宿主机测试结果完全一致，排除沙箱因素。本机无法自行放行，不通过修改学校/第三方网络安全策略绕过。**

## 1. 复核方法

- 独立重测，不沿用 v0.2.0 旧结论。
- 双环境对比：Agent 默认沙箱环境 + `dangerouslyDisableSandbox` 真实宿主机环境。
- 工具：`getent`（DNS）、`/dev/tcp` + `timeout`（TCP 连通）、`openssl s_client`（TLS 握手）、`ufw`/`iptables`（本机防火墙）、`ip route`（路由）。
- 全程记录原始输出，未修改任何网络设备配置。

## 2. DNS 解析结果

网易企业邮箱官方服务器（/etc/resolv.conf: systemd-resolved 127.0.0.53）：

| 域名 | A 记录 (IPv4) | AAAA 记录 (IPv6) |
| --- | --- | --- |
| smtphz.qiye.163.com | 117.135.207.37, 117.135.207.38 | 2409:8c6a:b021:1400::3:4, ::3:5 (gysmtpv6.qiye.ntes53.netease.com) |
| imaphz.qiye.163.com | 117.135.207.37, 117.135.207.38 | 2409:8c6a:b021:1400::3:4, ::3:5 (gypopimapsmtpv6.qiye.ntes53.netease.com) |

DNS 解析正常，问题不在 DNS。

## 3. TCP 连通性实测（原始输出摘要）

### 3.1 Agent 沙箱环境（默认）

```
smtphz.qiye.163.com:465  → connect: Network is unreachable（/dev/tcp 先试 IPv6，本机无 v6 路由）
smtphz.qiye.163.com:587  → Network is unreachable
smtphz.qiye.163.com:994  → Network is unreachable
imaphz.qiye.163.com:993  → Network is unreachable
smtp.qq.com:465          → Network is unreachable
强制 IPv4 直连 117.135.207.37:465 → Connection refused
对照组 www.baidu.com:443 → OPEN
```

### 3.2 真实宿主机环境（dangerouslyDisableSandbox）

```
smtphz.qiye.163.com:465  (117.135.207.38) → Connection refused
smtphz.qiye.163.com:994  (117.135.207.38) → Connection refused
imaphz.qiye.163.com:993  (117.135.207.38) → Connection refused
smtp.qq.com:465          (120.241.140.18) → Connection refused
www.baidu.com:443        (223.109.82.16)  → OPEN
```

**两环境结果一致 → 非 Agent 沙箱限制，为宿主机所在网络的真实出站策略。**

### 3.3 端口封锁画像（宿主机环境）

| 端口 | 目标示例 | 结果 | 判定 |
| --- | --- | --- | --- |
| 80 | www.baidu.com:80 | OPEN | 放行 |
| 443 | www.baidu.com / api.github.com:443 | OPEN | 放行 |
| 22 | github.com:22 | Connection refused | 封锁 |
| 143 | imap.qiye.163.com:143 | Connection refused | 封锁 |
| 465 | smtphz.qiye.163.com / smtp.qq.com | Connection refused | 封锁 |
| 5432 | neon.tech (Postgres) | Connection refused | 封锁 |
| 587 | smtp.qiye.163.com:587 | Connection refused | 封锁 |
| 993 | imaphz.qiye.163.com:993 | Connection refused | 封锁 |
| 994 | smtphz.qiye.163.com:994 | Connection refused | 封锁 |

### 3.4 TLS 握手（openssl s_client）

```
$ openssl s_client -connect smtp.qiye.163.com:465 -quiet
BIO_connect: Connection refused  （TCP 未建立，未进入 TLS 阶段）
```

TCP 层即被拒，与 TLS/证书无关。

## 4. 本机防火墙与路由

| 检查项 | 结果 |
| --- | --- |
| ufw | `Status: inactive`（未启用） |
| iptables OUTPUT | 无可访问的自定义拦截规则（无 root，仅能确认本机未主动拦截出站 80/443） |
| 默认路由 | `default via 192.168.51.1 dev bond4`（bond4 网卡，内网网关 192.168.51.18） |
| IPv6 路由 | 无全局 v6 路由（仅 fe80::/64 链路本地），故 v6 目标 "Network is unreachable" |
| 代理环境变量 | 无 HTTP(S)_PROXY；v0.2.0 曾实测 privoxy(8118)/clash(7897) 代理连邮件端口亦被拒（CONNECT 不转发非 HTTP 端口） |

## 5. 判定

1. **非 DNS 问题**：解析正常。
2. **非本机防火墙问题**：ufw inactive。
3. **非 Agent 沙箱问题**：宿主机与沙箱结果一致。
4. **非网易服务端问题**：多服务商（163/QQ）多端口同被拒；Connection refused 模式（上游发 RST）符合防火墙拦截特征，而非网易侧拒绝。
5. **结论**：上游网络（服务器所在数据中心/校园网出口防火墙）实施**端口级白名单**，仅放行 80/443。此为网络管理策略，按任务要求**不通过修改安全策略绕过**。

## 6. 对部署决策的影响（指向 P0-02）

- 本服务器（GuanchaoTong 宿主机）**不能**承担邮件收发执行角色（SMTP/IMAP 出站被上游阻断）。
- 引擎可作为控制面在本机继续运行，但邮件执行面必须迁移至具备邮件出站能力的环境。
- v0.2.0 已证实：CRM 生产环境（Vercel/Railway 云端）可正常与网易 SMTP/IMAP 通信（有 2026-11-27/29 真实 Message-ID 证据）→ 云端平台邮件出站政策已间接验证。
- 选型建议见 P0-02：优先复用现有已授权云基础设施（Vercel 常驻部署形态/Railway），不新购付费资源。
