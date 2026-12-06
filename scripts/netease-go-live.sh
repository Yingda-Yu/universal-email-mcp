#!/bin/bash
# netease-go-live.sh — P0-04/P0-05 一键切换真实网易账号（端口放行后执行）
#
# 用法:
#   bash scripts/netease-go-live.sh [凭证文件]
#   凭证文件默认 /data/yingda/jinhong/backend/.env.vercel-pull
#   （须包含 EMAIL_ADDRESS 与 EMAIL_CLIENT_AUTH_PASSWORD 两个键）
#
# 安全:
#   - 凭证只写入 ~/.universal-email-mcp/engine.env（0600），不打印、不入 Git。
#   - accounts.json 以 passwordEnv 引用环境变量名，不存明文。
set -euo pipefail

CREDS="${1:-/data/yingda/jinhong/backend/.env.vercel-pull}"
DIR="$HOME/.universal-email-mcp"
ACCOUNT_ID="jinhong-sales"
EMAIL_EXPECTED="jinhong.sales@spartina.tech"

[ -f "$CREDS" ] || { echo "ERROR: 凭证文件不存在: $CREDS"; exit 1; }

# 1) 解析凭证键（值不回显）
EMAIL_ADDR=$(grep -E '^EMAIL_ADDRESS=' "$CREDS" | head -1 | cut -d= -f2- | tr -d '"'"'"'')
PASSWORD=$(grep -E '^EMAIL_CLIENT_AUTH_PASSWORD=' "$CREDS" | head -1 | cut -d= -f2- | tr -d '"'"'"'')
[ -n "$EMAIL_ADDR" ] && [ -n "$PASSWORD" ] || { echo "ERROR: 凭证文件缺少 EMAIL_ADDRESS/EMAIL_CLIENT_AUTH_PASSWORD"; exit 1; }
if [ "$EMAIL_ADDR" != "$EMAIL_EXPECTED" ]; then
  echo "WARN: 凭证文件账号非 $EMAIL_EXPECTED，仍按文件值注册（label 随实际账号）"
fi

# 2) 注入 engine.env（幂等；0600）
touch "$DIR/engine.env"; chmod 600 "$DIR/engine.env"
if grep -q '^EMAIL_JINHONG_CLIENT_PASSWORD=' "$DIR/engine.env"; then
  sed -i 's/^EMAIL_JINHONG_CLIENT_PASSWORD=.*/EMAIL_JINHONG_CLIENT_PASSWORD=__PLACEHOLDER__/' "$DIR/engine.env"
fi
# 用 python 写入避免值进 shell 历史/进程列表
CREDS_FILE="$CREDS" DIR="$DIR" python3 - <<'PY'
import os, re
creds, d = os.environ['CREDS_FILE'], os.environ['DIR']
def getval(path, key):
    for line in open(path):
        if line.startswith(key + '='):
            return line.split('=', 1)[1].strip().strip('"\'')
pw = getval(creds, 'EMAIL_CLIENT_AUTH_PASSWORD')
env_path = os.path.join(d, 'engine.env')
lines = open(env_path).read().splitlines()
lines = [l for l in lines if not l.startswith('EMAIL_JINHONG_CLIENT_PASSWORD=')]
lines.append('EMAIL_JINHONG_CLIENT_PASSWORD=' + pw)
open(env_path, 'w').write('\n'.join(lines) + '\n')
os.chmod(env_path, 0o600)
print('engine.env updated (credential value not shown)')
PY

# 3) 写 accounts.json（仅真实账号；备份旧配置）
cp "$DIR/accounts.json" "$DIR/accounts.json.bak-$(date +%Y%m%d%H%M)" 2>/dev/null || true
EMAIL_ADDR="$EMAIL_ADDR" python3 - <<'PY'
import json, os
email = os.environ['EMAIL_ADDR']
cfg = {"version": 1, "accounts": [{
  "id": "jinhong-sales",
  "label": "锦宏销售（网易企业邮箱）",
  "email": email,
  "provider": "imap-smtp",
  "preset": "netease-enterprise",
  "username": email,
  "passwordEnv": "EMAIL_JINHONG_CLIENT_PASSWORD",
  "project": "jinhong",
  "send": {"enabled": True}
}]}
p = os.path.expanduser('~/.universal-email-mcp/accounts.json')
open(p, 'w').write(json.dumps(cfg, ensure_ascii=False, indent=2) + '\n')
os.chmod(p, 0o600)
print('accounts.json -> real account only (mock demo removed)')
PY

# 4) 重启引擎并等待健康
systemctl --user restart universal-email-engine
for i in $(seq 1 15); do
  sleep 1
  curl -sf http://127.0.0.1:8787/api/v1/health >/dev/null 2>&1 && break
done
curl -sf http://127.0.0.1:8787/api/v1/health >/dev/null || { echo "ERROR: 引擎未恢复健康"; journalctl --user -u universal-email-engine -n 20 --no-pager; exit 1; }
echo "engine healthy"

# 5) 账号健康探测（真实 SMTP/IMAP 登录）
T=$(grep '^EMAIL_ENGINE_API_TOKEN=' "$DIR/engine.env" | cut -d= -f2)
echo "--- account health (live SMTP/IMAP) ---"
curl -s -H "Authorization: Bearer $T" "http://127.0.0.1:8787/api/v1/accounts/$ACCOUNT_ID/health" | head -40

# 6) 触发收件箱同步（真实 IMAP）
echo "--- inbox sync ---"
curl -s -X POST -H "Authorization: Bearer $T" "http://127.0.0.1:8787/api/v1/inbox/sync" | head -30

echo "DONE. 控制台: https://192.168.51.18/console/overview?token=<TOKEN>"
