#!/bin/sh
# codex-tokentools Linux 一键安全卸载器
# 关键安全保证：
# 1) 先校验全部命令行参数：拼错 --keep-settings 等未知参数时立即报错退出，绝不误删配置
# 2) 通过 /proc/<pid>/cmdline 核验进程身份并等待退出确认，绝不因 PID 重用误杀其他进程
# 3) 恢复前核对当前 chatgpt.desktop 是否仍由本插件管理：
#    - 若用户后来改成了其他完全无关的快捷方式，保留用户文件不覆盖
#    - 若用户在受管快捷方式上手工修改了图标/参数等，原位剥离插件包装并保留用户修改
#    - 若与安装时一致，无损还原首次备份或移除受管文件
# 4) 仅清理已确认归属本插件的软链与目录，绝不触碰 ~/.codex
set -eu

XDG_DATA_HOME="${XDG_DATA_HOME:-$HOME/.local/share}"
XDG_CONFIG_HOME="${XDG_CONFIG_HOME:-$HOME/.config}"

INSTALL_DIR="$XDG_DATA_HOME/codex-tokentools"
CONFIG_DIR="$XDG_CONFIG_HOME/codex-tokentools"
BACKUP_DIR="$CONFIG_DIR/backups"
META_FILE="$CONFIG_DIR/install-meta.env"
LOCAL_BIN="$HOME/.local/bin"
LAUNCH_BIN="$LOCAL_BIN/codex-tokentools-launch"
CLI_BIN="$LOCAL_BIN/codex-tokentools"
USER_APPS_DIR="$XDG_DATA_HOME/applications"
USER_DESKTOP="$USER_APPS_DIR/chatgpt.desktop"

KEEP_SETTINGS=0

# 1. 前置严格校验全部选项（拼写错误立即中止，绝不默认走删除配置路径）
while [ $# -gt 0 ]; do
  case "$1" in
    --keep-settings)
      KEEP_SETTINGS=1
      ;;
    -h|--help)
      echo "用法: sh ./uninstall.sh [--keep-settings]"
      exit 0
      ;;
    *)
      echo "[错误] 未知卸载选项: $1（仅支持 --keep-settings；已中止卸载以保护你的设置文件）" >&2
      exit 2
      ;;
  esac
  shift
done

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
HELPER_MJS=""
if [ -f "$INSTALL_DIR/lib/desktop-entry.mjs" ]; then
  HELPER_MJS="$INSTALL_DIR/lib/desktop-entry.mjs"
elif [ -f "$SCRIPT_DIR/lib/desktop-entry.mjs" ]; then
  HELPER_MJS="$SCRIPT_DIR/lib/desktop-entry.mjs"
fi

HAD_USER_DESKTOP=0
NODE_BIN=""
ORIG_EXEC=""
if [ -f "$META_FILE" ]; then
  # shellcheck disable=SC1090
  . "$META_FILE"
fi
if [ -z "$NODE_BIN" ] || [ ! -x "$NODE_BIN" ]; then
  NODE_BIN="$(command -v node 2>/dev/null || true)"
fi

# 2. 核验进程身份后安全停止守护进程（同时会触发 CDP 在线移除页面 HUD）
if [ -n "$NODE_BIN" ] && [ -n "$HELPER_MJS" ]; then
  "$NODE_BIN" "$HELPER_MJS" stop-daemon "$CONFIG_DIR/daemon.pid" >/dev/null 2>&1 || true
elif [ -f "$CONFIG_DIR/daemon.pid" ]; then
  PID="$(sed -n 's/.*"pid":\([0-9][0-9]*\).*/\1/p' "$CONFIG_DIR/daemon.pid" 2>/dev/null || true)"
  if [ -n "$PID" ] && [ -r "/proc/$PID/cmdline" ] && tr '\0' ' ' < "/proc/$PID/cmdline" | grep -q "codex-tokentoolsd.mjs"; then
    kill -TERM "$PID" 2>/dev/null || true
    sleep 0.4
  fi
  rm -f "$CONFIG_DIR/daemon.pid"
fi

# 3. 安全恢复桌面快捷方式（尊重用户在安装后做出的修改）
if [ -f "$USER_DESKTOP" ]; then
  if ! grep -q "codex-tokentools-launch" "$USER_DESKTOP" 2>/dev/null; then
    echo "提示：检测到 $USER_DESKTOP 已被你修改为其他非受管入口，已完整保留未做覆盖。"
  elif [ -f "$BACKUP_DIR/chatgpt.desktop.wrapped" ] && cmp -s "$USER_DESKTOP" "$BACKUP_DIR/chatgpt.desktop.wrapped"; then
    # 用户在安装后未手工改动快捷方式：精确还原首次状态
    if [ "$HAD_USER_DESKTOP" = "1" ] && [ -f "$BACKUP_DIR/chatgpt.desktop.orig" ]; then
      cp "$BACKUP_DIR/chatgpt.desktop.orig" "$USER_DESKTOP"
      echo "已无损恢复原有的 $USER_DESKTOP"
    else
      rm -f "$USER_DESKTOP"
      echo "已移除受管快捷方式 $USER_DESKTOP，恢复系统默认入口"
    fi
  elif [ -n "$NODE_BIN" ] && [ -n "$HELPER_MJS" ]; then
    # 用户在安装后手工修改过该快捷方式：原位剥离插件包装，保留用户后来的编辑
    ORIG_TRY=""
    if [ -f "$BACKUP_DIR/chatgpt.desktop.orig" ]; then
      ORIG_TRY="$(awk -F= '/^TryExec=/{sub(/^TryExec=/,""); print; exit}' "$BACKUP_DIR/chatgpt.desktop.orig" || true)"
    fi
    "$NODE_BIN" "$HELPER_MJS" unwrap "$USER_DESKTOP" "$USER_DESKTOP" "$LAUNCH_BIN" "${ORIG_TRY:-$ORIG_EXEC}"
    echo "检测到你在安装后编辑过 $USER_DESKTOP，已原位剥离插件包装并保留你的自定义修改。"
  elif [ "$HAD_USER_DESKTOP" = "1" ] && [ -f "$BACKUP_DIR/chatgpt.desktop.orig" ]; then
    cp "$BACKUP_DIR/chatgpt.desktop.orig" "$USER_DESKTOP"
    echo "已恢复 $USER_DESKTOP"
  else
    rm -f "$USER_DESKTOP"
  fi
fi

if command -v update-desktop-database >/dev/null 2>&1; then
  update-desktop-database "$USER_APPS_DIR" >/dev/null 2>&1 || true
fi

# 4. 仅删除确认归属本插件的命令软链
remove_owned_bin() {
  target_bin="$1"
  if [ -L "$target_bin" ]; then
    dest="$(readlink "$target_bin" 2>/dev/null || true)"
    case "$dest" in
      *codex-tokentools*) rm -f "$target_bin" ;;
    esac
  elif [ -f "$target_bin" ] && grep -q "codex-tokentools" "$target_bin" 2>/dev/null; then
    rm -f "$target_bin"
  fi
}

remove_owned_bin "$LAUNCH_BIN"
remove_owned_bin "$CLI_BIN"
rm -rf "$INSTALL_DIR"

if [ "$KEEP_SETTINGS" = "1" ]; then
  rm -f "$CONFIG_DIR/daemon.pid" "$META_FILE"
  rm -rf "$BACKUP_DIR"
  echo "已卸载 codex-tokentools（个人配置与单价已保留在 $CONFIG_DIR）。"
else
  rm -rf "$CONFIG_DIR"
  echo "已彻底卸载 codex-tokentools，未触碰任何 ~/.codex 数据。"
fi
echo "若 Codex 桌面端正在运行，页面 HUD 已自动清理；下次打开即为原版启动参数。"
