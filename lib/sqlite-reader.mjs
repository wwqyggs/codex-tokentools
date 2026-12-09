/**
 * 零依赖只读 SQLite 查询适配器（带可观测诊断状态）
 * - 优先使用 Node.js 22.5+ 内置 node:sqlite，失败或旧版 Node 自动降级 python3 sqlite3 只读模式
 * - 记录每个数据库文件的实际驱动、可读性与最近一次错误原因，帮助区分「无记录」与「数据源不兼容/损坏」
 */
import { existsSync } from 'node:fs';
import { basename } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

let nodeSqlitePromise = null;
async function loadNodeSqlite() {
  if (!nodeSqlitePromise) {
    nodeSqlitePromise = import('node:sqlite')
      .then((mod) => mod?.DatabaseSync || null)
      .catch(() => null);
  }
  return nodeSqlitePromise;
}

const dbDiagnostics = new Map();
let activeDriver = 'uninitialized';

function recordDiag(dbPath, patch) {
  if (!dbPath) return;
  const prev = dbDiagnostics.get(dbPath) || {
    file: basename(dbPath),
    path: dbPath,
    exists: existsSync(dbPath),
    driver: activeDriver,
    ok: null,
    lastCheckedMs: 0,
    lastOkMs: 0,
    lastError: null
  };
  dbDiagnostics.set(dbPath, {
    ...prev,
    exists: existsSync(dbPath),
    ...patch,
    lastCheckedMs: Date.now()
  });
}

/**
 * 以只读模式对本地 SQLite 文件执行 SELECT 查询并返回对象数组。
 * 同时更新诊断注册表，供设置页诊断面板和 /api/health 展示真实状态。
 */
export async function querySqliteReadOnly(dbPath, sql, params = [], { timeoutMs = 1500 } = {}) {
  if (!dbPath || !existsSync(dbPath)) {
    recordDiag(dbPath, { exists: false, ok: false, lastError: 'FILE_NOT_FOUND' });
    return [];
  }

  const DatabaseSync = await loadNodeSqlite();
  let nodeErrMsg = null;

  if (DatabaseSync) {
    let db = null;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true, timeout: Math.min(timeoutMs, 1000) });
      const stmt = db.prepare(sql);
      const rows = stmt.all(...params);
      activeDriver = 'node:sqlite';
      recordDiag(dbPath, {
        driver: 'node:sqlite',
        ok: true,
        lastOkMs: Date.now(),
        lastError: null
      });
      return Array.isArray(rows) ? rows : [];
    } catch (err) {
      nodeErrMsg = err?.message || 'NODE_SQLITE_ERROR';
    } finally {
      try { db?.close(); } catch {}
    }
  }

  // 降级路径：使用 python3 标准库 sqlite3 只读 URI 打开
  const pyCode = [
    'import json, sqlite3, sys',
    'db_path, sql, params_json = sys.argv[1], sys.argv[2], sys.argv[3]',
    'params = json.loads(params_json)',
    'con = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True, timeout=1.0)',
    'con.row_factory = sqlite3.Row',
    'cur = con.execute(sql, params)',
    'rows = [dict(r) for r in cur.fetchall()]',
    'con.close()',
    'print(json.dumps(rows, ensure_ascii=False))'
  ].join('\n');

  try {
    const { stdout } = await execFileAsync(
      'python3',
      ['-c', pyCode, dbPath, sql, JSON.stringify(params)],
      { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 }
    );
    const parsed = JSON.parse(stdout || '[]');
    activeDriver = DatabaseSync ? 'python3-sqlite3 (fallback)' : 'python3-sqlite3';
    recordDiag(dbPath, {
      driver: activeDriver,
      ok: true,
      lastOkMs: Date.now(),
      lastError: null
    });
    return Array.isArray(parsed) ? parsed : [];
  } catch (pyErr) {
    const combinedErr = [
      nodeErrMsg ? `node:sqlite: ${nodeErrMsg}` : 'node:sqlite unavailable',
      `python3: ${pyErr?.stderr?.trim() || pyErr?.message || 'PYTHON_SQLITE_ERROR'}`
    ].join('; ');
    recordDiag(dbPath, {
      driver: DatabaseSync ? 'node:sqlite+python3-failed' : 'unavailable',
      ok: false,
      lastError: combinedErr.slice(0, 260)
    });
    return [];
  }
}

/**
 * 返回当前 SQLite 驱动与各数据源的健康诊断快照。
 * 若对应数据库文件存在且尚未执行过首次查询，则执行一次轻量只读表结构校验，提前识别数据源不兼容或锁异常。
 */
export async function getSqliteDiagnostics(paths) {
  if (paths?.stateDbFile && !dbDiagnostics.has(paths.stateDbFile) && existsSync(paths.stateDbFile)) {
    await querySqliteReadOnly(paths.stateDbFile, 'SELECT id, title, updated_at, model_provider FROM threads LIMIT 1');
  }
  if (paths?.logsDbFile && !dbDiagnostics.has(paths.logsDbFile) && existsSync(paths.logsDbFile)) {
    await querySqliteReadOnly(paths.logsDbFile, 'SELECT ts, ts_nanos, target, thread_id, feedback_log_body FROM logs LIMIT 1');
  }
  const DatabaseSync = await loadNodeSqlite();
  const baseDriver = DatabaseSync ? 'node:sqlite' : (activeDriver !== 'uninitialized' ? activeDriver : 'python3-sqlite3');
  const inspectDb = (p) => {
    const d = dbDiagnostics.get(p);
    if (d) return d;
    return {
      file: basename(p),
      path: p,
      exists: existsSync(p),
      driver: baseDriver,
      ok: existsSync(p) ? null : false,
      lastCheckedMs: 0,
      lastOkMs: 0,
      lastError: existsSync(p) ? null : 'FILE_NOT_FOUND'
    };
  };
  return {
    preferredDriver: baseDriver,
    stateDb: inspectDb(paths.stateDbFile),
    logsDb: inspectDb(paths.logsDbFile)
  };
}
