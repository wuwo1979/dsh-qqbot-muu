#!/bin/sh
# Termux 副机本地启动安装：生成 start.sh 与 Termux:Boot 自启项，并尝试启用 wake-lock。
# 用法：sh scripts/x21a-install-local.sh [运行目录] [ha-arbiter.json]
#   运行目录默认 $HOME/muu；若给第二个参数，会安装为 standby/ha-arbiter.json（权限 600）。
set -eu
ROOT="${1:-$HOME/muu}"
ARBITER_SRC="${2:-}"
cd "$ROOT"
mkdir -p standby scripts "$HOME/.termux/boot"
# 检测 Termux 自带 sh 路径，保证 Termux:Boot 环境无需外部 PATH。
SH_BIN="/data/data/com.termux/files/usr/bin/sh"
[ -x "$SH_BIN" ] || SH_BIN="/bin/sh"
cat > "$ROOT/start.sh" <<EOF
#!/bin/sh
exec sh "$ROOT/scripts/x21a-phone-keeper.sh" "$ROOT"
EOF
chmod 700 "$ROOT/start.sh"
chmod 700 "$ROOT/scripts/x21a-phone-keeper.sh" 2>/dev/null || true
if [ -n "$ARBITER_SRC" ]; then
  cp "$ARBITER_SRC" "$ROOT/standby/ha-arbiter.json"
  chmod 600 "$ROOT/standby/ha-arbiter.json"
fi
BOOT="$HOME/.termux/boot/90-x21a-start.sh"
cat > "$BOOT" <<EOF
#!$SH_BIN
termux-wake-lock >/dev/null 2>&1 || true
if ! pidof -s x21a-phone-keeper.sh >/dev/null 2>&1 && ! pgrep -f x21a-phone-keeper.sh >/dev/null 2>&1; then
  nohup sh "$ROOT/start.sh" >/dev/null 2>&1 &
fi
EOF
chmod 700 "$BOOT"
if command -v termux-wake-lock >/dev/null 2>&1; then termux-wake-lock >/dev/null 2>&1 || true; fi
echo "已安装副机启动项：$ROOT/start.sh，开机自启：$BOOT"
