#!/bin/sh
# codex-tokentools — 用户命令行管理工具
# 优先级：环境变量 > install-meta.env > 默认端口
# start / status / web 均严格校验 /api/health 返回的 app === "codex-tokentools" 身份；stop 校验进程 cmdline 身份
set -eu

XDG_DATA_HOME="${XDG_DATA_HOME:-$HOME/.local/share}"
XDG_CONFIG_HOME="${XDG_CONFIG_HOME:-$HOME/.config}"
INSTALL_DIR="${CODEX_TOKENTOOLS_INSTALL_DIR:-$XDG_DATA_HOME/codex-tokentools}"
CONFIG_DIR="${CODEX_TOKENTOOLS_DIR:-$XDG_CONFIG_HOME/codex-tokentools}"
META_FILE="$CONFIG_DIR/install-meta.env"
PID_FILE="$CONFIG_DIR/daemon.pid"

ENV_HTTP_PORT="${CODEX_TOKENTOOLS_HTTP_PORT:-}"
ENV_CDP_PORT="${CODEX_TOKENTOOLS_CDP_PORT:-}"
ENV_NODE_BIN="${CODEX_TOKENTOOLS_NODE:-}"

HTTP_PORT="19231"
CDP_PORT="19229"
NODE_BIN=""

if [ -f "$META_FILE" ]; then
  # shellcheck disable=SC1090
  . "$META_FILE"
fi

[ -n "$ENV_HTTP_PORT" ] && HTTP_PORT="$ENV_HTTP_PORT"
[ -n "$ENV_CDP_PORT" ] && CDP_PORT="$ENV_CDP_PORT"
[ -n "$ENV_NODE_BIN" ] && NODE_BIN="$ENV_NODE_BIN"

if [ -z "$NODE_BIN" ] || [ ! -x "$NODE_BIN" ]; then
  NODE_BIN="$(command -v node 2>/dev/null || true)"
fi

# 严格校验本机端口响应确实为 codex-tokentools 服务（而非碰巧占用该端口的其他程序）
check_our_health() {
  if [ -z "$NODE_BIN" ]; then
    return 1
  fi
  "$NODE_BIN" -e '
    const http = require("node:http");
    const port = Number(process.argv[1]);
    const req = http.get({ host: "127.0.0.1", port, path: "/api/health", headers: { Host: "127.0.0.1:" + port }, timeout: 1000 }, (res) => {
      let raw = "";
      res.setEncoding("utf8");
      res.on("data", (c) => raw += c);
      res.on("end", () => {
        try {
          const j = JSON.parse(raw);
          if (res.statusCode === 200 && j && j.ok === true && j.app === "codex-tokentools") {
            process.stdout.write(raw);
            process.exit(0);
          }
        } catch {}
        process.exit(2);
      });
    });
    req.on("error", () => process.exit(1));
    req.on("timeout", () => { req.destroy(); process.exit(1); });
  ' "$HTTP_PORT" 2>/dev/null
}

cmd="${1:-status}"
shift 2>/dev/null || true

case "$cmd" in
  launch)
    exec "$HOME/.local/bin/codex-tokentools-launch" "$@"
    ;;
  start)
    if [ $# -gt 0 ]; then
      echo "错误：start 不接受额外参数: $*" >&2
      exit 2
    fi
    if [ -z "$NODE_BIN" ]; then
      echo "错误：未找到 node（需要 Node.js >= 20.11）。" >&2
      exit 1
    fi
    if HEALTH_OUT="$(check_our_health)"; then
      echo "codex-tokentoolsd 已在运行 (http://127.0.0.1:$HTTP_PORT)"
      printf '%s\n' "$HEALTH_OUT"
      exit 0
    fi
    CODEX_TOKENTOOLS_CDP_PORT="$CDP_PORT" \
    CODEX_TOKENTOOLS_HTTP_PORT="$HTTP_PORT" \
    CODEX_TOKENTOOLS_DIR="$CONFIG_DIR" \
      nohup "$NODE_BIN" "$INSTALL_DIR/bin/codex-tokentoolsd.mjs" --quiet >/dev/null 2>&1 &

    i=0
    while [ "$i" -lt 25 ]; do
      if HEALTH_OUT="$(check_our_health)"; then
        echo "codex-tokentoolsd 启动成功（Web 面板：http://127.0.0.1:$HTTP_PORT）"
        printf '%s\n' "$HEALTH_OUT"
        exit 0
      fi
      sleep 0.2
      i=$((i + 1))
    done

    echo "[错误] codex-tokentoolsd 未能在 5 秒内通过就绪校验（端口 $HTTP_PORT 可能被其他程序占用）。" >&2
    if [ -f "$CONFIG_DIR/daemon.log" ]; then
      tail -n 10 "$CONFIG_DIR/daemon.log" >&2 || true
    fi
    exit 1
    ;;
  stop)
    if [ $# -gt 0 ]; then
      echo "错误：stop 不接受额外参数: $*" >&2
      exit 2
    fi
    if [ -n "$NODE_BIN" ] && [ -f "$INSTALL_DIR/lib/desktop-entry.mjs" ]; then
      STOP_JSON="$("$NODE_BIN" "$INSTALL_DIR/lib/desktop-entry.mjs" stop-daemon "$PID_FILE")"
      case "$STOP_JSON" in
        *'"stopped"'*) echo "已安全停止 codex-tokentoolsd: $STOP_JSON" ;;
        *'"timeout"'*)
          echo "警告：守护进程未在 3 秒内退出: $STOP_JSON" >&2
          exit 1
          ;;
        *) echo "守护进程未在运行。" ;;
      esac
    else
      echo "守护进程未在运行。"
    fi
    ;;
  status)
    if [ $# -gt 0 ]; then
      echo "错误：status 不接受额外参数: $*" >&2
      exit 2
    fi
    if HEALTH_OUT="$(check_our_health)"; then
      printf '%s\n' "$HEALTH_OUT"
    else
      rc=$?
      if [ "$rc" -eq 2 ]; then
        echo "错误：端口 127.0.0.1:$HTTP_PORT 已被其他非 codex-tokentools 服务占用！" >&2
      else
        echo "codex-tokentoolsd 未运行（配置端口 127.0.0.1:$HTTP_PORT）。可执行: codex-tokentools start 或 codex-tokentools launch"
      fi
      exit 1
    fi
    ;;
  web)
    if ! check_our_health >/dev/null 2>&1; then
      "$0" start >/dev/null
    fi
    url="http://127.0.0.1:$HTTP_PORT"
    echo "正在打开 $url"
    if command -v xdg-open >/dev/null 2>&1; then
      xdg-open "$url" >/dev/null 2>&1 &
    fi
    ;;
  uninstall)
    exec sh "$INSTALL_DIR/uninstall.sh" "$@"
    ;;
  -h|--help|help)
    cat <<EOF
codex-tokentools — Codex Desktop Linux 零侵入遥测与额度面板

用法:
  codex-tokentools launch [args...]   以 CDP 增强模式启动 Codex Desktop
  codex-tokentools start              单独启动常驻后台服务并验证就绪
  codex-tokentools stop               校验进程身份后安全停止后台守护进程
  codex-tokentools status             校验并查看守护进程、CDP 与 SQLite 诊断状态
  codex-tokentools web                确保后台就绪并在浏览器打开独立面板 (http://127.0.0.1:$HTTP_PORT)
  codex-tokentools uninstall [opts]   卸载并安全恢复原始 Codex 启动入口（支持 --keep-settings）
EOF
    ;;
  *)
    echo "未知子命令: $cmd（执行 codex-tokentools --help 查看用法）" >&2
    exit 2
    ;;
esac
