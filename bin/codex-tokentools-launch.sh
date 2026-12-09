#!/bin/sh
# codex-tokentools-launch — 零侵入启动包装器
# - 无损合并小写 no_proxy 与大写 NO_PROXY，不丢弃用户原有代理排除项
# - 正确跨过前导 env / KEY=VAL，在真实可执行程序后插入 CDP 参数（若原命令已带 --remote-debugging-port 则自动复用该端口）
# - 桌面快捷方式 (-- ...) 与 CLI (codex-tokentools launch ...) 行为与固定参数完全一致
set -eu

XDG_DATA_HOME="${XDG_DATA_HOME:-$HOME/.local/share}"
XDG_CONFIG_HOME="${XDG_CONFIG_HOME:-$HOME/.config}"
INSTALL_DIR="${CODEX_TOKENTOOLS_INSTALL_DIR:-$XDG_DATA_HOME/codex-tokentools}"
CONFIG_DIR="${CODEX_TOKENTOOLS_DIR:-$XDG_CONFIG_HOME/codex-tokentools}"
META_FILE="$CONFIG_DIR/install-meta.env"

ENV_CDP_PORT="${CODEX_TOKENTOOLS_CDP_PORT:-}"
ENV_HTTP_PORT="${CODEX_TOKENTOOLS_HTTP_PORT:-}"
ENV_NODE_BIN="${CODEX_TOKENTOOLS_NODE:-}"

ORIG_EXEC=""
ORIG_CMD_SH=""
CDP_PORT="19229"
HTTP_PORT="19231"
NODE_BIN=""

if [ -f "$META_FILE" ]; then
  # shellcheck disable=SC1090
  . "$META_FILE"
fi

# 显式环境变量优先于 install-meta.env
[ -n "$ENV_CDP_PORT" ] && CDP_PORT="$ENV_CDP_PORT"
[ -n "$ENV_HTTP_PORT" ] && HTTP_PORT="$ENV_HTTP_PORT"
[ -n "$ENV_NODE_BIN" ] && NODE_BIN="$ENV_NODE_BIN"

if [ -z "$NODE_BIN" ] || [ ! -x "$NODE_BIN" ]; then
  NODE_BIN="$(command -v node 2>/dev/null || true)"
fi

# 合并大小写 no_proxy 与 NO_PROXY 中的所有唯一条目
merged_no_proxy="localhost,127.0.0.1,::1"
for raw_np in "${no_proxy:-}" "${NO_PROXY:-}"; do
  [ -n "$raw_np" ] || continue
  OLD_IFS="$IFS"
  IFS=','
  for np_item in $raw_np; do
    [ -n "$np_item" ] || continue
    case ",$merged_no_proxy," in
      *,"$np_item",*) ;;
      *) merged_no_proxy="$merged_no_proxy,$np_item" ;;
    esac
  done
  IFS="$OLD_IFS"
done
export no_proxy="$merged_no_proxy"
export NO_PROXY="$merged_no_proxy"

SELF_REAL="$(readlink -f "$0" 2>/dev/null || printf '%s' "$0")"

# 组装待执行的原始命令 token 列表
if [ "${1:-}" = "--" ]; then
  shift
  if [ $# -eq 0 ]; then
    echo "[codex-tokentools] 缺少目标启动命令。" >&2
    exit 2
  fi
elif [ -n "$ORIG_CMD_SH" ]; then
  eval "set -- $ORIG_CMD_SH \"\$@\""
else
  TARGET_FALLBACK="$ORIG_EXEC"
  if [ -z "$TARGET_FALLBACK" ] || [ "$(readlink -f "$TARGET_FALLBACK" 2>/dev/null || printf '%s' "$TARGET_FALLBACK")" = "$SELF_REAL" ]; then
    TARGET_FALLBACK=""
    for cand in "$HOME/.local/bin/chatgpt" "/usr/bin/chatgpt" "/usr/lib/chatgpt/codex-launcher" "/usr/lib/chatgpt/ChatGPT"; do
      if [ -x "$cand" ] && [ "$(readlink -f "$cand" 2>/dev/null || printf '%s' "$cand")" != "$SELF_REAL" ]; then
        TARGET_FALLBACK="$cand"
        break
      fi
    done
  fi
  if [ -z "$TARGET_FALLBACK" ]; then
    echo "[codex-tokentools] 未找到 Codex Desktop 可执行文件。" >&2
    exit 127
  fi
  set -- "$TARGET_FALLBACK" "$@"
fi

# 若 Node 与 desktop-entry.mjs 就绪，交由其精确跨过 env 前缀并识别已有的 --remote-debugging-port
EFFECTIVE_CDP_PORT="$CDP_PORT"
if [ -n "$NODE_BIN" ] && [ -f "$INSTALL_DIR/lib/desktop-entry.mjs" ]; then
  BUILT_LINES="$("$NODE_BIN" "$INSTALL_DIR/lib/desktop-entry.mjs" build-launch-argv "$CDP_PORT" "$0" -- "$@")"
  EFFECTIVE_CDP_PORT="$(printf '%s\n' "$BUILT_LINES" | sed -n '1p')"
  ARGV_BODY="$(printf '%s\n' "$BUILT_LINES" | sed '1d')"
  # 将按行输出的 argv 安全还原回位置参数（支持含空格参数）
  OLD_IFS="$IFS"
  IFS='
'
  # shellcheck disable=SC2086
  set -f
  set -- $ARGV_BODY
  set +f
  IFS="$OLD_IFS"
fi

if [ $# -eq 0 ]; then
  echo "[codex-tokentools] 启动参数解析为空。" >&2
  exit 2
fi

# 防止递归调用自身
FIRST_REAL="$(readlink -f "$1" 2>/dev/null || printf '%s' "$1")"
if [ "$FIRST_REAL" = "$SELF_REAL" ]; then
  echo "[codex-tokentools] 检测到递归调用包装器自身，已中止。" >&2
  exit 1
fi

# 后台启动守护进程（连接到最终实际生效的 EFFECTIVE_CDP_PORT）
if [ -n "$NODE_BIN" ] && [ -f "$INSTALL_DIR/bin/codex-tokentoolsd.mjs" ]; then
  CODEX_TOKENTOOLS_CDP_PORT="$EFFECTIVE_CDP_PORT" \
  CODEX_TOKENTOOLS_HTTP_PORT="$HTTP_PORT" \
  CODEX_TOKENTOOLS_DIR="$CONFIG_DIR" \
    nohup "$NODE_BIN" "$INSTALL_DIR/bin/codex-tokentoolsd.mjs" --watch-codex --quiet >/dev/null 2>&1 &
fi

exec "$@"
