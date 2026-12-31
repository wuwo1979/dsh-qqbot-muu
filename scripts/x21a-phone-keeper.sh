#!/system/bin/sh
# 手机端独立守护：x21a-service 退出 3 秒后自动重启；Termux 启动时自动持有 wake-lock。
# 用法：sh x21a-phone-keeper.sh [运行目录]
ROOT="${1:-}"
if [ -z "$ROOT" ]; then
  if [ -n "$HOME" ] && [ -d "$HOME/muu" ]; then ROOT="$HOME/muu"; else ROOT="/data/local/tmp/muu-pair-v1"; fi
fi
# Termux 环境常只有精简 PATH；补齐平台自带 node 与 termux 工具目录。
for d in "${PREFIX:-/data/data/com.termux/files/usr}/bin" "/data/data/com.termux/files/usr/bin" "$ROOT/arm64"; do
  [ -d "$d" ] || continue
  case ":$PATH:" in *":$d:"*) ;; *) PATH="$d:$PATH" ;; esac
done
export PATH
cd "$ROOT" || exit 1
export HOME="$ROOT" TMPDIR="$ROOT" LD_LIBRARY_PATH="$ROOT/arm64${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}" OPENSSL_CONF=/dev/null
if command -v termux-wake-lock >/dev/null 2>&1; then termux-wake-lock >/dev/null 2>&1 || true; fi
while :; do
  node scripts/x21a-service.mjs >> "$ROOT/service.log" 2>&1
  sleep 3
done
