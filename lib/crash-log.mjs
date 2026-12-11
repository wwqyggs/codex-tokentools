/**
 * 致命异常同步留痕（评审 P0-1 的修正版）。
 *
 * 只监听 uncaughtExceptionMonitor：事件触发时同步写入一行完整堆栈，然后**保留 Node 的默认行为**——
 * 未捕获异常与未处理的 Promise rejection 仍以非零状态退出进程。出错后的任务可能已经中断，
 * 继续运行只会让健康检查假报正常，因此不注册会吞掉退出的 uncaughtException / unhandledRejection 处理器。
 *
 * 可恢复的错误（CDP 探测、rollout 读取、SSE 广播、额度查询等）必须在各自的调用点 catch；
 * 由启动包装器在下一次启动 Codex 时重新拉起守护进程。
 */
import { appendFileSync } from 'node:fs';

export function installCrashMonitor(logFile) {
  const onFault = (err, origin) => {
    const line = `[${new Date().toISOString()}] [ERROR] ${origin}: ${err?.stack || err}\n`;
    try { appendFileSync(logFile, line, { encoding: 'utf8', mode: 0o600 }); } catch {}
  };
  process.on('uncaughtExceptionMonitor', onFault);
  return function disposeCrashMonitor() {
    process.off('uncaughtExceptionMonitor', onFault);
  };
}
