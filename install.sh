#!/bin/sh
# codex-tokentools Linux 一键安装/升级器（原子切换、失败回滚、严格版本与端口校验）
# 关键安全保证：
# 1) 精确校验 Node.js >= 20.11.0 及自定义端口合法性/冲突，显式 CLI 参数始终优先于历史 install-meta.env
# 2) 检查 ~/.local/bin 同名文件归属，拒绝覆盖非本插件创建的无关程序（除非传入 --force）
# 3) 在临时 staging 目录构建并通过语法自检后整体原子替换，中途任何异常自动回滚旧版本
# 4) 仅在核验 PID 确属 codex-tokentoolsd.mjs 时才温和重启后台守护进程
set -eu

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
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
SYS_DESKTOP="/usr/share/applications/chatgpt.desktop"

EXPLICIT_CDP_PORT=""
EXPLICIT_HTTP_PORT=""
CUSTOM_CODEX_BIN=""
FORCE_OVERWRITE=0

while [ $# -gt 0 ]; do
  case "$1" in
    --codex-bin)
      [ $# -ge 2 ] || { echo "[错误] --codex-bin 缺少路径参数" >&2; exit 2; }
      shift
      CUSTOM_CODEX_BIN="$1"
      ;;
    --cdp-port)
      [ $# -ge 2 ] || { echo "[错误] --cdp-port 缺少端口参数" >&2; exit 2; }
      shift
      EXPLICIT_CDP_PORT="$1"
      ;;
    --http-port)
      [ $# -ge 2 ] || { echo "[错误] --http-port 缺少端口参数" >&2; exit 2; }
      shift
      EXPLICIT_HTTP_PORT="$1"
      ;;
    --force)
      FORCE_OVERWRITE=1
      ;;
    -h|--help)
      cat <<EOF
用法: sh ./install.sh [选项]
  --codex-bin <path>   指定自定义 Codex Desktop 可执行文件或 AppImage 路径
  --cdp-port <port>    指定本地 CDP 端口（1024-65535，默认 19229）
  --http-port <port>   指定本地 API/Web 端口（1024-65535，默认 19231）
  --force              允许覆盖 ~/.local/bin 下非本插件创建的同名命令文件
EOF
      exit 0
      ;;
    *)
      echo "[错误] 未知参数: $1（使用 --help 查看支持的选项）" >&2
      exit 2
      ;;
  esac
  shift
done

# 1. 精确校验 Node.js >= 20.11.0
NODE_BIN="$(command -v node 2>/dev/null || true)"
if [ -z "$NODE_BIN" ]; then
  echo "[错误] 未检测到 Node.js，请先安装 Node.js >= 20.11.0（推荐 >= 22.5）。" >&2
  exit 1
fi

if ! "$NODE_BIN" -e '
  const [maj, min] = process.versions.node.split(".").map(Number);
  process.exit(maj > 20 || (maj === 20 && min >= 11) ? 0 : 1);
'; then
  echo "[错误] 当前 Node.js 版本为 $($NODE_BIN -v)，至少需要 v20.11.0（推荐 >= v22.5）。" >&2
  exit 1
fi
NODE_VER="$("$NODE_BIN" -v | sed 's/^v//')"

# 2. 读取旧安装元数据（若有），并按「显式参数 > 环境变量 > 历史元数据 > 默认值」确定最终端口
OLD_CDP_PORT=""
OLD_HTTP_PORT=""
ORIG_EXEC=""
ORIG_CMD_SH=""
HAD_USER_DESKTOP=0

if [ -f "$META_FILE" ]; then
  # shellcheck disable=SC1090
  . "$META_FILE"
  OLD_CDP_PORT="${CDP_PORT:-}"
  OLD_HTTP_PORT="${HTTP_PORT:-}"
fi

FINAL_CDP_PORT="${EXPLICIT_CDP_PORT:-${CODEX_TOKENTOOLS_CDP_PORT:-${OLD_CDP_PORT:-19229}}}"
FINAL_HTTP_PORT="${EXPLICIT_HTTP_PORT:-${CODEX_TOKENTOOLS_HTTP_PORT:-${OLD_HTTP_PORT:-19231}}}"

validate_port() {
  case "$1" in
    ''|*[!0-9]*) return 1 ;;
  esac
  [ "$1" -ge 1024 ] && [ "$1" -le 65535 ]
}

if ! validate_port "$FINAL_CDP_PORT"; then
  echo "[错误] 非法 CDP 端口: $FINAL_CDP_PORT（必须为 1024-65535 之间的整数）" >&2
  exit 2
fi
if ! validate_port "$FINAL_HTTP_PORT"; then
  echo "[错误] 非法 HTTP 端口: $FINAL_HTTP_PORT（必须为 1024-65535 之间的整数）" >&2
  exit 2
fi
if [ "$FINAL_CDP_PORT" = "$FINAL_HTTP_PORT" ]; then
  echo "[错误] CDP 端口与 HTTP 端口不能相同 ($FINAL_CDP_PORT)。" >&2
  exit 2
fi

# 检查 HTTP 端口是否已被非本插件的其他本地服务占用
if ! "$NODE_BIN" -e '
  const http = require("node:http");
  const net = require("node:net");
  const port = Number(process.argv[1]);
  const probe = net.createConnection({ host: "127.0.0.1", port });
  probe.setTimeout(600);
  probe.on("error", () => process.exit(0)); // 端口空闲
  probe.on("timeout", () => { probe.destroy(); process.exit(0); });
  probe.on("connect", () => {
    probe.destroy();
    const req = http.get({ host: "127.0.0.1", port, path: "/api/health", headers: { Host: "127.0.0.1:" + port }, timeout: 800 }, (res) => {
      let b = "";
      res.on("data", (c) => b += c);
      res.on("end", () => {
        try {
          const j = JSON.parse(b);
          if (j && j.app === "codex-tokentools") process.exit(0);
        } catch {}
        process.exit(1);
      });
    });
    req.on("error", () => process.exit(1));
    req.on("timeout", () => { req.destroy(); process.exit(1); });
  });
' "$FINAL_HTTP_PORT"; then
  echo "[错误] 端口 127.0.0.1:$FINAL_HTTP_PORT 已被其他服务占用，请通过 --http-port 指定其他端口。" >&2
  exit 1
fi

# 3. 检查 ~/.local/bin 同名文件归属，防止误覆盖用户自有命令
check_bin_ownership() {
  target_link="$1"
  if [ ! -e "$target_link" ] && [ ! -L "$target_link" ]; then
    return 0
  fi
  if [ "$FORCE_OVERWRITE" = "1" ]; then
    return 0
  fi
  if [ -L "$target_link" ]; then
    link_dest="$(readlink "$target_link" 2>/dev/null || true)"
    case "$link_dest" in
      *codex-tokentools*) return 0 ;;
    esac
  elif [ -f "$target_link" ] && grep -q "codex-tokentools" "$target_link" 2>/dev/null; then
    return 0
  fi
  echo "[错误] $target_link 已存在且不属于 codex-tokentools。若确认覆盖请加 --force。" >&2
  exit 1
}

check_bin_ownership "$LAUNCH_BIN"
check_bin_ownership "$CLI_BIN"

# 4. 校验并确定原始 Codex Desktop 启动命令（完整保留 env 前缀、固定参数与 PATH 查找）
if [ -n "$CUSTOM_CODEX_BIN" ]; then
  RESOLVED_CUSTOM="$("$NODE_BIN" -e '
    import(process.argv[1]).then((m) => {
      const r = m.resolveExecutableInPath(process.argv[2]);
      if (!r) process.exit(1);
      process.stdout.write(r);
    });
  ' "$SCRIPT_DIR/lib/desktop-entry.mjs" "$CUSTOM_CODEX_BIN" 2>/dev/null || true)"
  if [ -z "$RESOLVED_CUSTOM" ]; then
    echo "[错误] 指定的 --codex-bin 不可执行或不存在: $CUSTOM_CODEX_BIN" >&2
    exit 1
  fi
  CUSTOM_CODEX_BIN="$RESOLVED_CUSTOM"
fi

SOURCE_DESKTOP=""
if [ -f "$BACKUP_DIR/chatgpt.desktop.orig" ]; then
  SOURCE_DESKTOP="$BACKUP_DIR/chatgpt.desktop.orig"
elif [ -f "$USER_DESKTOP" ] && ! grep -q "codex-tokentools-launch" "$USER_DESKTOP" 2>/dev/null; then
  SOURCE_DESKTOP="$USER_DESKTOP"
elif [ -f "$USER_DESKTOP" ]; then
  # 即使没有 .orig，也能从当前受管 desktop 无损还原出底层命令
  SOURCE_DESKTOP="$USER_DESKTOP"
elif [ -f "$SYS_DESKTOP" ]; then
  SOURCE_DESKTOP="$SYS_DESKTOP"
fi

if [ -n "$SOURCE_DESKTOP" ]; then
  PARSED_JSON="$("$NODE_BIN" "$SCRIPT_DIR/lib/desktop-entry.mjs" inspect "$SOURCE_DESKTOP" "$LAUNCH_BIN" "$CUSTOM_CODEX_BIN")"
  PARSED_BIN="$("$NODE_BIN" -e 'const j = JSON.parse(process.argv[1]); process.stdout.write(j.resolvedBin || j.execBin || "");' "$PARSED_JSON")"
  PARSED_SH="$("$NODE_BIN" -e 'const j = JSON.parse(process.argv[1]); process.stdout.write(j.origCmdShell || "");' "$PARSED_JSON")"
  EXISTING_CDP="$("$NODE_BIN" -e 'const j = JSON.parse(process.argv[1]); process.stdout.write(j.existingCdpPort ? String(j.existingCdpPort) : "");' "$PARSED_JSON")"

  if [ -n "$PARSED_BIN" ]; then
    ORIG_EXEC="$PARSED_BIN"
  fi
  if [ -n "$PARSED_SH" ]; then
    ORIG_CMD_SH="$PARSED_SH"
  fi
  # 若原启动命令已固定携带 --remote-debugging-port 且用户未显式传 --cdp-port，则自动对齐该端口
  if [ -n "$EXISTING_CDP" ] && [ -z "$EXPLICIT_CDP_PORT" ]; then
    FINAL_CDP_PORT="$EXISTING_CDP"
  fi
fi

if [ -n "$CUSTOM_CODEX_BIN" ] && [ -z "$ORIG_CMD_SH" ]; then
  ORIG_EXEC="$CUSTOM_CODEX_BIN"
  ORIG_CMD_SH="$("$NODE_BIN" "$SCRIPT_DIR/lib/desktop-entry.mjs" shell-quote "$CUSTOM_CODEX_BIN")"
fi

if [ -z "$ORIG_EXEC" ] || ! "$NODE_BIN" -e '
  import(process.argv[1]).then((m) => process.exit(m.resolveExecutableInPath(process.argv[2]) ? 0 : 1));
' "$SCRIPT_DIR/lib/desktop-entry.mjs" "$ORIG_EXEC"; then
  ORIG_EXEC=""
  for cand in "$HOME/.local/bin/chatgpt" "/usr/bin/chatgpt" "/usr/lib/chatgpt/codex-launcher" "/usr/lib/chatgpt/ChatGPT"; do
    if [ -x "$cand" ]; then
      ORIG_EXEC="$cand"
      ORIG_CMD_SH="$("$NODE_BIN" "$SCRIPT_DIR/lib/desktop-entry.mjs" shell-quote "$cand")"
      break
    fi
  done
fi

if [ -z "$ORIG_EXEC" ]; then
  echo "[错误] 未自动找到可执行的 Codex Desktop 程序。" >&2
  echo "       请使用 --codex-bin /path/to/Codex 指定路径后重试。" >&2
  exit 1
fi

# 5. 在临时 staging 目录完整准备新版本并自检，支持失败自动回滚
mkdir -p "$XDG_DATA_HOME" "$CONFIG_DIR" "$BACKUP_DIR" "$LOCAL_BIN" "$USER_APPS_DIR"
chmod 700 "$CONFIG_DIR"

STAGE_DIR="$XDG_DATA_HOME/.codex-tokentools.stage.$$"
OLD_DIR="$XDG_DATA_HOME/.codex-tokentools.old.$$"
META_BAK="$CONFIG_DIR/.install-meta.bak.$$"
SWAPPED=0

cleanup_on_failure() {
  rc=$?
  rm -rf "$STAGE_DIR" 2>/dev/null || true
  if [ "$rc" -ne 0 ]; then
    if [ "$SWAPPED" = "1" ] && [ -d "$OLD_DIR" ]; then
      rm -rf "$INSTALL_DIR" 2>/dev/null || true
      mv "$OLD_DIR" "$INSTALL_DIR" 2>/dev/null || true
      echo "[回滚] 安装中途异常，已自动恢复旧版安装目录。" >&2
    fi
    if [ -f "$META_BAK" ]; then
      mv "$META_BAK" "$META_FILE" 2>/dev/null || true
    fi
  else
    rm -f "$META_BAK" 2>/dev/null || true
  fi
  exit "$rc"
}
trap cleanup_on_failure EXIT INT TERM

mkdir -p "$STAGE_DIR/bin" "$STAGE_DIR/lib" "$STAGE_DIR/ui"
cp "$SCRIPT_DIR/package.json" "$STAGE_DIR/package.json"
cp "$SCRIPT_DIR/uninstall.sh" "$STAGE_DIR/uninstall.sh"
cp "$SCRIPT_DIR/bin/codex-tokentoolsd.mjs" "$STAGE_DIR/bin/codex-tokentoolsd.mjs"
cp "$SCRIPT_DIR/bin/codex-tokentools-launch.sh" "$STAGE_DIR/bin/codex-tokentools-launch.sh"
cp "$SCRIPT_DIR/bin/codex-tokentools.sh" "$STAGE_DIR/bin/codex-tokentools.sh"
cp "$SCRIPT_DIR/lib/"*.mjs "$STAGE_DIR/lib/"
cp "$SCRIPT_DIR/ui/"*.mjs "$STAGE_DIR/ui/"

chmod +x "$STAGE_DIR/bin/codex-tokentoolsd.mjs" \
         "$STAGE_DIR/bin/codex-tokentools-launch.sh" \
         "$STAGE_DIR/bin/codex-tokentools.sh" \
         "$STAGE_DIR/uninstall.sh"

# 切换前对临时目录执行语法完整性验证
"$NODE_BIN" --check "$STAGE_DIR/bin/codex-tokentoolsd.mjs" >/dev/null
sh -n "$STAGE_DIR/bin/codex-tokentools-launch.sh"
sh -n "$STAGE_DIR/bin/codex-tokentools.sh"
sh -n "$STAGE_DIR/uninstall.sh"

# 首次备份用户原有的非受管 chatgpt.desktop
if [ ! -f "$META_FILE" ] && [ -f "$USER_DESKTOP" ] && ! grep -q "codex-tokentools-launch" "$USER_DESKTOP" 2>/dev/null; then
  HAD_USER_DESKTOP=1
  cp "$USER_DESKTOP" "$BACKUP_DIR/chatgpt.desktop.orig"
  SOURCE_DESKTOP="$BACKUP_DIR/chatgpt.desktop.orig"
fi

# 原子切换安装目录
if [ -d "$INSTALL_DIR" ]; then
  mv "$INSTALL_DIR" "$OLD_DIR"
fi
mv "$STAGE_DIR" "$INSTALL_DIR"
SWAPPED=1

ln -sf "$INSTALL_DIR/bin/codex-tokentools-launch.sh" "$LAUNCH_BIN"
ln -sf "$INSTALL_DIR/bin/codex-tokentools.sh" "$CLI_BIN"

# 写入安装元数据（先保留旧元数据快照以支持回滚）
if [ -f "$META_FILE" ]; then
  cp "$META_FILE" "$META_BAK"
fi
"$NODE_BIN" "$INSTALL_DIR/lib/desktop-entry.mjs" write-meta \
  "$META_FILE" "$ORIG_EXEC" "$ORIG_CMD_SH" "$HAD_USER_DESKTOP" "$FINAL_CDP_PORT" "$FINAL_HTTP_PORT" "$NODE_BIN"

# 原子生成用户级 chatgpt.desktop 并记录安装时生成的快照（供卸载时对比用户是否后来做过手工修改）
if [ -n "$SOURCE_DESKTOP" ] && [ -f "$SOURCE_DESKTOP" ]; then
  "$NODE_BIN" "$INSTALL_DIR/lib/desktop-entry.mjs" rewrite "$SOURCE_DESKTOP" "$USER_DESKTOP" "$LAUNCH_BIN" "$CUSTOM_CODEX_BIN"
else
  TMP_DT="$USER_DESKTOP.tmp.$$"
  cat > "$TMP_DT" <<EOF
[Desktop Entry]
Name=ChatGPT
Comment=Codex Desktop with Codex TokenTools
Exec=$LAUNCH_BIN -- "$ORIG_EXEC" %U
TryExec=$LAUNCH_BIN
Icon=chatgpt
Type=Application
StartupNotify=true
Categories=Utility;Development;
EOF
  mv "$TMP_DT" "$USER_DESKTOP"
fi
cp "$USER_DESKTOP" "$BACKUP_DIR/chatgpt.desktop.wrapped"

rm -rf "$OLD_DIR" 2>/dev/null || true
rm -f "$META_BAK" 2>/dev/null || true
SWAPPED=0
trap - EXIT INT TERM

if command -v update-desktop-database >/dev/null 2>&1; then
  update-desktop-database "$USER_APPS_DIR" >/dev/null 2>&1 || true
fi

# 6. 若旧守护进程正在运行，校验进程身份后安全停止（不误杀其他进程，也不强关 Codex 窗口）
"$NODE_BIN" "$INSTALL_DIR/lib/desktop-entry.mjs" stop-daemon "$CONFIG_DIR/daemon.pid" >/dev/null 2>&1 || true

echo "============================================================"
echo "  codex-tokentools 安装成功！"
echo "============================================================"
echo "  安装目录 : $INSTALL_DIR"
echo "  配置目录 : $CONFIG_DIR"
echo "  原始入口 : $ORIG_EXEC（env 前缀、固定参数与附加动作已完整保留）"
echo "  Node 版本: v$NODE_VER"
echo "  本地端口 : CDP 127.0.0.1:$FINAL_CDP_PORT · Web http://127.0.0.1:$FINAL_HTTP_PORT"
echo ""
echo "  下一步："
echo "  1. 完全关闭当前 Codex 桌面端，再从应用菜单重新打开即可自动生效。"
echo "  2. 也可直接运行: $CLI_BIN launch"
echo "  3. 面板入口：最左侧图标栏「TT」/ 底栏「TokenTools」/ 快捷键 Alt+Shift+T"
echo "============================================================"
