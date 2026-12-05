import { ConfigService } from '../../../config/config.service';
import { DatabaseProvider } from '../../../extend/database.provider';
import {
  HARD_MAX_SQL_ROWS,
  resolveSqlToolOptions,
} from '../internal/load-tools-config';
import type { BuiltinToolDeps, ToolDefinition } from '../tool.interface';

interface SqlQueryInput {
  sql: string;
  params?: Array<string | number | boolean | null>;
  maxRows?: number;
}

export interface SqlValidationOptions {
  allowedTables?: string[];
  deniedTables?: string[];
}

export interface SqlValidationResult {
  valid: boolean;
  normalizedSql?: string;
  tables?: string[];
  reason?: string;
}

const ALLOWED_LEADING_KEYWORDS = new Set([
  'SELECT',
  'WITH',
  'SHOW',
  'DESCRIBE',
  'DESC',
  'EXPLAIN',
]);

const FORBIDDEN_KEYWORDS = new Set([
  'INSERT',
  'UPDATE',
  'DELETE',
  'DROP',
  'ALTER',
  'CREATE',
  'TRUNCATE',
  'REPLACE',
  'MERGE',
  'GRANT',
  'REVOKE',
  'CALL',
  'EXEC',
  'EXECUTE',
  'LOAD',
  'OUTFILE',
  'DUMPFILE',
  'LOCK',
  'UNLOCK',
  'SET',
  'FLUSH',
  'RESET',
  'PURGE',
  'HANDLER',
  'PREPARE',
  'DEALLOCATE',
  'DO',
  'RENAME',
  'COMMIT',
  'ROLLBACK',
  'SAVEPOINT',
  'BEGIN',
  'START',
  'INTO',
  'SLEEP',
  'BENCHMARK',
  'PG_SLEEP',
  'WAITFOR',
  'COPY',
  'VACUUM',
  'CLUSTER',
  'REINDEX',
  'REFRESH',
  'LISTEN',
  'NOTIFY',
  'UNLISTEN',
  'DISCARD',
  'PRAGMA',
  'ATTACH',
  'DETACH',
  'IMPORT',
  'KILL',
  'SHUTDOWN',
  'INSTALL',
  'UNINSTALL',
]);

/**
 * 禁止在只读 SQL 中调用的副作用、锁控制、服务端管理、文件 I/O、网络外连与动态执行函数（大写归一化）。
 */
const FORBIDDEN_FUNCTIONS = new Set([
  // MySQL 锁控制、同步阻塞、文件 I/O、UDF 与性能管理副作用函数
  'GET_LOCK',
  'RELEASE_LOCK',
  'RELEASE_ALL_LOCKS',
  'IS_FREE_LOCK',
  'IS_USED_LOCK',
  'SERVICE_GET_WRITE_LOCKS',
  'SERVICE_GET_READ_LOCKS',
  'SERVICE_RELEASE_LOCKS',
  'WAIT_FOR_EXECUTED_GTID_SET',
  'WAIT_UNTIL_SQL_THREAD_AFTER_GTIDS',
  'MASTER_POS_WAIT',
  'SOURCE_POS_WAIT',
  'BINLOG_GTID_POS',
  'LOAD_FILE',
  'SLEEP',
  'BENCHMARK',
  'SYS_EXEC',
  'SYS_EVAL',
  'SYS_SET',
  'SYS_GET',
  'LIB_MYSQLUDF_SYS_INFO',
  'PS_TRUNCATE_ALL_TABLES',
  'MYSQL_KILL',
  'FLUSH_REWRITE_RULES',

  // PostgreSQL 进程控制、配置修改、日志/备份/复制管理与延迟函数
  'PG_TERMINATE_BACKEND',
  'PG_CANCEL_BACKEND',
  'PG_RELOAD_CONF',
  'PG_ROTATE_LOGFILE',
  'PG_STAT_RESET',
  'PG_STAT_RESET_SHARED',
  'PG_STAT_RESET_SINGLE_TABLE_COUNTERS',
  'PG_STAT_RESET_SINGLE_FUNCTION_COUNTERS',
  'PG_STAT_RESET_SLRU',
  'PG_STAT_RESET_REPLICATION_SLOT',
  'PG_STAT_CLEAR_SNAPSHOT',
  'PG_STAT_FORCE_NEXT_FLUSH',
  'SET_CONFIG',
  'PG_SLEEP',
  'PG_SLEEP_FOR',
  'PG_SLEEP_UNTIL',
  'PG_CREATE_RESTORE_POINT',
  'PG_SWITCH_WAL',
  'PG_SWITCH_XLOG',
  'PG_START_BACKUP',
  'PG_STOP_BACKUP',
  'PG_BACKUP_START',
  'PG_BACKUP_STOP',
  'PG_PROMOTE',
  'PG_WAL_REPLAY_PAUSE',
  'PG_WAL_REPLAY_RESUME',
  'PG_XLOG_REPLAY_PAUSE',
  'PG_XLOG_REPLAY_RESUME',
  'PG_LOG_BACKEND_MEMORY_CONTEXTS',
  'PG_LOG_STANDBY_SNAPSHOT',
  'PG_NOTIFY',
  'PG_IMPORT_SYSTEM_COLLATIONS',
  'PG_CREATE_LOGICAL_REPLICATION_SLOT',
  'PG_CREATE_PHYSICAL_REPLICATION_SLOT',
  'PG_COPY_LOGICAL_REPLICATION_SLOT',
  'PG_COPY_PHYSICAL_REPLICATION_SLOT',
  'PG_DROP_REPLICATION_SLOT',
  'PG_LOGICAL_SLOT_GET_CHANGES',
  'PG_LOGICAL_SLOT_GET_BINARY_CHANGES',
  'PG_LOGICAL_SLOT_PEEK_CHANGES',
  'PG_LOGICAL_SLOT_PEEK_BINARY_CHANGES',
  'PG_LOGICAL_EMIT_MESSAGE',
  'PG_REPLICATION_ORIGIN_CREATE',
  'PG_REPLICATION_ORIGIN_DROP',
  'PG_REPLICATION_ORIGIN_ADVANCE',
  'PG_REPLICATION_ORIGIN_SESSION_SETUP',
  'PG_REPLICATION_ORIGIN_SESSION_RESET',
  'PG_REPLICATION_ORIGIN_XACT_SETUP',
  'PG_REPLICATION_ORIGIN_XACT_RESET',
  'PG_REPLICATION_SLOT_ADVANCE',
  'PG_SYNC_REPLICATION_SLOTS',

  // PostgreSQL 服务端文件系统读取/遍历/写入函数
  'PG_READ_FILE',
  'PG_READ_BINARY_FILE',
  'PG_LS_DIR',
  'PG_LS_LOGDIR',
  'PG_LS_WALDIR',
  'PG_LS_TMPDIR',
  'PG_LS_ARCHIVE_STATUSDIR',
  'PG_LS_LOGICALMAPDIR',
  'PG_LS_LOGICALSNAPDIR',
  'PG_LS_REPLSLOTDIR',
  'PG_STAT_FILE',

  // PostgreSQL 大对象 (Large Object) 读写与导入导出函数
  'LO_IMPORT',
  'LO_EXPORT',
  'LO_CREATE',
  'LO_CREAT',
  'LO_OPEN',
  'LO_WRITE',
  'LO_PUT',
  'LO_UNLINK',
  'LO_TRUNCATE',
  'LO_TRUNCATE64',
  'LO_FROM_BYTEA',
  'LO_GET',
  'LOREAD',
  'LOWRITE',
  'LO_LSEEK',
  'LO_LSEEK64',
  'LO_CLOSE',

  // PostgreSQL 动态 SQL / 跨库外连 / 序列状态变更 / 索引维护函数
  'DBLINK',
  'DBLINK_EXEC',
  'QUERY_TO_XML',
  'QUERY_TO_XMLSCHEMA',
  'QUERY_TO_XML_AND_XMLSCHEMA',
  'CURSOR_TO_XML',
  'CURSOR_TO_XMLSCHEMA',
  'TABLE_TO_XML',
  'TABLE_TO_XMLSCHEMA',
  'TABLE_TO_XML_AND_XMLSCHEMA',
  'DATABASE_TO_XML',
  'DATABASE_TO_XMLSCHEMA',
  'DATABASE_TO_XML_AND_XMLSCHEMA',
  'SCHEMA_TO_XML',
  'SCHEMA_TO_XMLSCHEMA',
  'SCHEMA_TO_XML_AND_XMLSCHEMA',
  'NEXTVAL',
  'SETVAL',
  'BRIN_SUMMARIZE_NEW_VALUES',
  'BRIN_SUMMARIZE_RANGE',
  'BRIN_DESUMMARIZE_RANGE',
  'GIN_CLEAN_PENDING_LIST',

  // SQLite / SQL Server 副作用扩展与外部数据源函数
  'LOAD_EXTENSION',
  'WRITEFILE',
  'READFILE',
  'EDIT',
  'SP_OACREATE',
  'SP_OAMETHOD',
  'SP_CONFIGURE',
  'OPENROWSET',
  'OPENDATASOURCE',
  'OPENQUERY',
]);

const FORBIDDEN_FUNCTION_PREFIXES = [
  'PG_ADVISORY_',
  'PG_TRY_ADVISORY_',
  'PG_FILE_',
  'DBLINK_',
  'GROUP_REPLICATION_',
  'ASYNCHRONOUS_CONNECTION_FAILOVER_',
  'AUDIT_LOG_',
  'KEYRING_',
  'MYSQL_FIREWALL_',
  'FIREWALL_',
  'PS_SETUP_',
  'CLONE_',
  'COMPONENT_',
  'XP_',
];

const FORBIDDEN_FUNCTION_SCHEMAS = new Set([
  'UTL_HTTP',
  'UTL_FILE',
  'UTL_TCP',
  'UTL_INADDR',
  'UTL_SMTP',
  'DBMS_LOCK',
  'DBMS_SCHEDULER',
  'DBMS_PIPE',
  'DBMS_SQL',
  'DBMS_XMLQUERY',
  'DBMS_ADVISOR',
  'DBMS_LDAP',
  'DBMS_CRYPTO',
  'SYS',
]);

function isForbiddenSqlFunction(fnUpper: string): boolean {
  if (FORBIDDEN_FUNCTIONS.has(fnUpper)) {
    return true;
  }
  return FORBIDDEN_FUNCTION_PREFIXES.some(prefix => fnUpper.startsWith(prefix));
}

const TABLE_CLAUSE_TERMINATORS = new Set([
  'WHERE',
  'GROUP',
  'HAVING',
  'ORDER',
  'LIMIT',
  'OFFSET',
  'UNION',
  'INTERSECT',
  'EXCEPT',
  'JOIN',
  'INNER',
  'LEFT',
  'RIGHT',
  'FULL',
  'CROSS',
  'NATURAL',
  'STRAIGHT_JOIN',
  'ON',
  'USING',
  'WINDOW',
  'FETCH',
  'FOR',
]);

interface SqlToken {
  type: 'word' | 'quoted_ident' | 'symbol';
  value: string;
  upper: string;
}

function unquoteIdentifier(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('`') && trimmed.endsWith('`'))
    || (trimmed.startsWith('"') && trimmed.endsWith('"'))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function tokenizeSql(sql: string): { tokens?: SqlToken[]; error?: string } {
  const tokens: SqlToken[] = [];
  let index = 0;

  while (index < sql.length) {
    const ch = sql[index];
    const next = sql[index + 1];

    if (/\s/.test(ch)) {
      index++;
      continue;
    }

    // 禁止注释以防绕过只读检查
    if ((ch === '-' && next === '-') || ch === '#' || (ch === '/' && next === '*')) {
      return { error: 'SQL comments are not allowed in read-only sql-query' };
    }

    // 单引号字符串字面量：整体跳过（保留内容安全隔离）
    if (ch === '\'') {
      index++;
      let closed = false;
      while (index < sql.length) {
        if (sql[index] === '\\' && index + 1 < sql.length) {
          index += 2;
          continue;
        }
        if (sql[index] === '\'') {
          if (sql[index + 1] === '\'') {
            index += 2;
            continue;
          }
          index++;
          closed = true;
          break;
        }
        index++;
      }
      if (!closed) {
        return { error: 'Unterminated string literal in SQL query' };
      }
      tokens.push({ type: 'symbol', value: '\'\'', upper: '\'\'' });
      continue;
    }

    // 反引号或双引号标识符
    if (ch === '`' || ch === '"') {
      const quote = ch;
      let end = index + 1;
      let closed = false;
      let value = '';
      while (end < sql.length) {
        if (sql[end] === quote) {
          if (sql[end + 1] === quote) {
            value += quote;
            end += 2;
            continue;
          }
          closed = true;
          end++;
          break;
        }
        value += sql[end];
        end++;
      }
      if (!closed) {
        return { error: 'Unterminated quoted identifier in SQL query' };
      }
      tokens.push({ type: 'quoted_ident', value, upper: value.toUpperCase() });
      index = end;
      continue;
    }

    if (/[A-Za-z_]/.test(ch)) {
      let end = index + 1;
      while (end < sql.length && /[A-Za-z0-9_$]/.test(sql[end])) {
        end++;
      }
      const value = sql.slice(index, end);
      tokens.push({ type: 'word', value, upper: value.toUpperCase() });
      index = end;
      continue;
    }

    tokens.push({ type: 'symbol', value: ch, upper: ch });
    index++;
  }

  return { tokens };
}

function readTableIdentifier(tokens: SqlToken[], start: number): { table: string; nextIndex: number } | null {
  const first = tokens[start];
  if (!first || (first.type !== 'word' && first.type !== 'quoted_ident')) {
    return null;
  }
  if (first.type === 'word' && TABLE_CLAUSE_TERMINATORS.has(first.upper)) {
    return null;
  }
  let table = unquoteIdentifier(first.value);
  let nextIndex = start + 1;
  if (tokens[nextIndex]?.value === '.' && tokens[nextIndex + 1]
    && (tokens[nextIndex + 1].type === 'word' || tokens[nextIndex + 1].type === 'quoted_ident')) {
    table = `${table}.${unquoteIdentifier(tokens[nextIndex + 1].value)}`;
    nextIndex += 2;
  }
  return { table: table.toLowerCase(), nextIndex };
}

function extractCteNames(tokens: SqlToken[]): Set<string> {
  const cteNames = new Set<string>();
  if (tokens[0]?.upper !== 'WITH') {
    return cteNames;
  }

  let index = 1;
  if (tokens[index]?.upper === 'RECURSIVE') {
    index++;
  }

  while (index < tokens.length) {
    const nameTok = tokens[index];
    if (!nameTok || (nameTok.type !== 'word' && nameTok.type !== 'quoted_ident')) {
      break;
    }
    cteNames.add(unquoteIdentifier(nameTok.value).toLowerCase());
    index++;

    // 可选列清单: cte(a, b)
    if (tokens[index]?.value === '(') {
      let depth = 1;
      index++;
      while (index < tokens.length && depth > 0) {
        if (tokens[index].value === '(') depth++;
        else if (tokens[index].value === ')') depth--;
        index++;
      }
    }

    if (tokens[index]?.upper !== 'AS') {
      break;
    }
    index++;

    // 可选 MATERIALIZED / NOT MATERIALIZED
    if (tokens[index]?.upper === 'NOT' && tokens[index + 1]?.upper === 'MATERIALIZED') {
      index += 2;
    } else if (tokens[index]?.upper === 'MATERIALIZED') {
      index++;
    }

    if (tokens[index]?.value !== '(') {
      break;
    }
    let depth = 1;
    index++;
    while (index < tokens.length && depth > 0) {
      if (tokens[index].value === '(') depth++;
      else if (tokens[index].value === ')') depth--;
      index++;
    }

    if (tokens[index]?.value === ',') {
      index++;
      continue;
    }
    break;
  }

  return cteNames;
}

function extractReferencedTables(tokens: SqlToken[]): string[] {
  const cteNames = extractCteNames(tokens);
  const tables = new Set<string>();

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.type !== 'word') continue;

    if (tok.upper === 'FROM' || tok.upper === 'JOIN' || tok.upper === 'STRAIGHT_JOIN') {
      let cursor = i + 1;
      while (cursor < tokens.length) {
        if (tokens[cursor]?.value === '(') {
          break;
        }
        const parsed = readTableIdentifier(tokens, cursor);
        if (!parsed) {
          break;
        }
        const bare = parsed.table.includes('.') ? parsed.table.split('.').at(-1)! : parsed.table;
        if (!cteNames.has(parsed.table) && !cteNames.has(bare)) {
          tables.add(parsed.table);
        }
        cursor = parsed.nextIndex;

        // 跳过表别名（可选 AS alias 或裸 alias）
        if (tokens[cursor]?.upper === 'AS' && tokens[cursor + 1]) {
          cursor += 2;
        } else if (
          tokens[cursor]
          && (tokens[cursor].type === 'word' || tokens[cursor].type === 'quoted_ident')
          && !TABLE_CLAUSE_TERMINATORS.has(tokens[cursor].upper)
        ) {
          cursor++;
        }

        // 支持 FROM t1, t2 逗号连接
        if (tok.upper === 'FROM' && tokens[cursor]?.value === ',') {
          cursor++;
          continue;
        }
        break;
      }
    }
  }

  return [...tables];
}

function matchesTableList(table: string, list: string[]): boolean {
  const normalized = table.toLowerCase();
  const bare = normalized.includes('.') ? normalized.split('.').at(-1)! : normalized;
  return list.includes(normalized) || list.includes(bare);
}

/**
 * 校验只读 SQL 语句安全性与表级访问控制。
 */
export function validateReadOnlySql(
  rawSql: string,
  options: SqlValidationOptions = {},
): SqlValidationResult {
  if (typeof rawSql !== 'string' || !rawSql.trim()) {
    return { valid: false, reason: 'SQL query must be a non-empty string' };
  }

  const trimmed = rawSql.trim();
  const tokenized = tokenizeSql(trimmed);
  if (tokenized.error || !tokenized.tokens?.length) {
    return { valid: false, reason: tokenized.error ?? 'SQL query is empty' };
  }

  const tokens = tokenized.tokens;

  // 允许且仅允许末尾单个分号，禁止多语句拼接
  let effectiveTokens = tokens;
  if (tokens.at(-1)?.value === ';') {
    effectiveTokens = tokens.slice(0, -1);
  }
  if (effectiveTokens.some(token => token.value === ';')) {
    return { valid: false, reason: 'Multiple SQL statements are not allowed' };
  }
  if (effectiveTokens.length === 0) {
    return { valid: false, reason: 'SQL query is empty' };
  }

  const first = effectiveTokens[0];
  if (first.type !== 'word' || !ALLOWED_LEADING_KEYWORDS.has(first.upper)) {
    return {
      valid: false,
      reason: `Only read-only statements (${[...ALLOWED_LEADING_KEYWORDS].join(', ')}) are allowed`,
    };
  }

  for (let i = 0; i < effectiveTokens.length; i++) {
    const token = effectiveTokens[i];
    if (token.type === 'word' && FORBIDDEN_KEYWORDS.has(token.upper)) {
      return {
        valid: false,
        reason: `Forbidden SQL keyword "${token.upper}" is not allowed in read-only sql-query`,
      };
    }
    if (token.type === 'symbol' && token.value === ':' && effectiveTokens[i + 1]?.value === '=') {
      return {
        valid: false,
        reason: 'Variable assignment operator ":=" is not allowed in read-only sql-query',
      };
    }
    if (token.type === 'word' && token.upper === 'FOR') {
      const nextUpper = effectiveTokens[i + 1]?.upper;
      const next2Upper = effectiveTokens[i + 2]?.upper;
      const next3Upper = effectiveTokens[i + 3]?.upper;
      if (nextUpper === 'UPDATE' || nextUpper === 'SHARE') {
        return {
          valid: false,
          reason: `Row locking clause "FOR ${nextUpper}" is not allowed in read-only sql-query`,
        };
      }
      if (nextUpper === 'KEY' && next2Upper === 'SHARE') {
        return {
          valid: false,
          reason: 'Row locking clause "FOR KEY SHARE" is not allowed in read-only sql-query',
        };
      }
      if (nextUpper === 'NO' && next2Upper === 'KEY' && next3Upper === 'UPDATE') {
        return {
          valid: false,
          reason: 'Row locking clause "FOR NO KEY UPDATE" is not allowed in read-only sql-query',
        };
      }
    }
    if (
      (token.type === 'word' || token.type === 'quoted_ident')
      && effectiveTokens[i + 1]?.type === 'symbol'
      && effectiveTokens[i + 1]?.value === '('
    ) {
      const fnUpper = unquoteIdentifier(token.value).toUpperCase();
      if (isForbiddenSqlFunction(fnUpper)) {
        return {
          valid: false,
          reason: `Forbidden SQL function "${fnUpper}" is not allowed in read-only sql-query`,
        };
      }
      if (
        i >= 2
        && effectiveTokens[i - 1]?.type === 'symbol'
        && effectiveTokens[i - 1]?.value === '.'
        && (effectiveTokens[i - 2]?.type === 'word' || effectiveTokens[i - 2]?.type === 'quoted_ident')
      ) {
        const schemaUpper = unquoteIdentifier(effectiveTokens[i - 2].value).toUpperCase();
        if (FORBIDDEN_FUNCTION_SCHEMAS.has(schemaUpper)) {
          return {
            valid: false,
            reason: `Forbidden SQL routine "${schemaUpper}.${fnUpper}" is not allowed in read-only sql-query`,
          };
        }
      }
    }
  }

  const tables = extractReferencedTables(effectiveTokens);
  const deniedTables = (options.deniedTables ?? []).map(t => t.toLowerCase());
  const allowedTables = (options.allowedTables ?? []).map(t => t.toLowerCase());

  if (deniedTables.length > 0) {
    for (const table of tables) {
      if (matchesTableList(table, deniedTables)) {
        return { valid: false, reason: `Access to table "${table}" is denied` };
      }
    }
  }

  if (allowedTables.length > 0) {
    for (const table of tables) {
      if (!matchesTableList(table, allowedTables)) {
        return { valid: false, reason: `Table "${table}" is not in ai.tools.sql.allowedTables` };
      }
    }
  }

  const normalizedSql = trimmed.replace(/;\s*$/, '');
  return { valid: true, normalizedSql, tables };
}

function unwrapQueryRows(result: unknown): unknown[] {
  if (Array.isArray(result)) {
    // mysql2 via knex.raw 返回 [rows, fields]
    if (result.length >= 1 && Array.isArray(result[0])) {
      return result[0] as unknown[];
    }
    return result;
  }
  if (result && typeof result === 'object' && Array.isArray((result as { rows?: unknown }).rows)) {
    return (result as { rows: unknown[] }).rows;
  }
  return [];
}

function createSqlAbortError(reason?: unknown): Error {
  if (reason instanceof Error) {
    return reason;
  }
  const err = new Error(typeof reason === 'string' && reason ? reason : 'SQL query aborted');
  err.name = 'AbortError';
  return err;
}

/**
 * 在默认 Knex 路径中将超时与 AbortSignal 真正下推到底层数据库：
 * - MySQL/mysql2：设置会话级 max_execution_time + Knex timeout(cancel) + abort 时触发 KILL QUERY <connection_id>；
 * - PostgreSQL：设置事务级 SET LOCAL statement_timeout + Knex timeout(cancel) + abort 时触发 pg_cancel_backend(pid)；
 * - 其他/轻量 Knex 实例：尽量应用 query.timeout(ms, { cancel: true }) 与 query.cancel()。
 */
async function executeKnexQueryWithCancellation(
  knexInstance: NonNullable<DatabaseProvider['knex']>,
  sql: string,
  params: unknown[],
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<unknown> {
  if (signal?.aborted) {
    throw createSqlAbortError(signal.reason);
  }

  const dialect = String(
    (knexInstance as unknown as { client?: { dialect?: string; driverName?: string } })?.client?.dialect
    ?? (knexInstance as unknown as { client?: { driverName?: string } })?.client?.driverName
    ?? '',
  ).toLowerCase();
  const isMysql = dialect === 'mysql' || dialect === 'mysql2';
  const isPostgres = dialect === 'pg' || dialect === 'postgres' || dialect === 'postgresql';
  const hasTransaction = typeof knexInstance.transaction === 'function';

  const applyBuilderTimeoutAndSignal = <T extends PromiseLike<unknown>>(
    builder: T & { timeout?: (ms: number, opts?: { cancel?: boolean }) => T; cancel?: () => void },
  ): { promise: Promise<unknown>; dispose: () => void } => {
    if (timeoutMs > 0 && typeof builder?.timeout === 'function') {
      builder.timeout(timeoutMs, { cancel: true });
    }
    const onCancel = () => {
      if (typeof builder?.cancel === 'function') {
        try {
          builder.cancel();
        } catch {}
      }
    };
    if (signal) {
      signal.addEventListener('abort', onCancel, { once: true });
    }
    return {
      promise: Promise.resolve(builder),
      dispose: () => {
        if (signal) {
          signal.removeEventListener('abort', onCancel);
        }
      },
    };
  };

  if (hasTransaction && (isMysql || isPostgres)) {
    return knexInstance.transaction(async (trx) => {
      let backendId: number | undefined;
      if (isMysql) {
        try {
          const idRes = await trx.raw('SELECT CONNECTION_ID() AS id');
          const idRows = unwrapQueryRows(idRes);
          const candidate = Number((idRows[0] as { id?: unknown } | undefined)?.id);
          if (Number.isSafeInteger(candidate) && candidate > 0) {
            backendId = candidate;
          }
        } catch {}
        if (timeoutMs > 0) {
          await trx.raw('SET SESSION max_execution_time = ?', [timeoutMs]).catch(() => undefined);
        }
      } else if (isPostgres) {
        try {
          const pidRes = await trx.raw('SELECT pg_backend_pid() AS pid');
          const pidRows = unwrapQueryRows(pidRes);
          const candidate = Number((pidRows[0] as { pid?: unknown } | undefined)?.pid);
          if (Number.isSafeInteger(candidate) && candidate > 0) {
            backendId = candidate;
          }
        } catch {}
        if (timeoutMs > 0) {
          await trx.raw('SET LOCAL statement_timeout = ?', [timeoutMs]).catch(() => undefined);
        }
      }

      const onAbortKill = () => {
        if (backendId === undefined) return;
        if (isMysql) {
          void Promise.resolve(knexInstance.raw('KILL QUERY ?', [backendId])).catch(() => undefined);
        } else if (isPostgres) {
          void Promise.resolve(knexInstance.raw('SELECT pg_cancel_backend(?)', [backendId])).catch(() => undefined);
        }
      };

      if (signal?.aborted) {
        throw createSqlAbortError(signal.reason);
      }
      signal?.addEventListener('abort', onAbortKill, { once: true });

      const queryBuilder = trx.raw(sql, params as any[]) as unknown as PromiseLike<unknown> & {
        timeout?: (ms: number, opts?: { cancel?: boolean }) => any;
        cancel?: () => void;
      };
      const { promise, dispose } = applyBuilderTimeoutAndSignal(queryBuilder);
      try {
        return await promise;
      } finally {
        dispose();
        signal?.removeEventListener('abort', onAbortKill);
        if (isMysql && timeoutMs > 0) {
          await trx.raw('SET SESSION max_execution_time = 0').catch(() => undefined);
        }
      }
    });
  }

  const queryBuilder = knexInstance.raw(sql, params as any[]) as unknown as PromiseLike<unknown> & {
    timeout?: (ms: number, opts?: { cancel?: boolean }) => any;
    cancel?: () => void;
  };
  const { promise, dispose } = applyBuilderTimeoutAndSignal(queryBuilder);
  try {
    return await promise;
  } finally {
    dispose();
  }
}

/**
 * 框架内置工具：受控只读 SQL 查询工具 (sql-query)
 *
 * 【安全防线】
 * 1. 默认关闭，需在配置中显式设置 ai.tools.sql.enabled: true；
 * 2. 严格只读 SQL 词法校验，拦截多语句、注释绕过及所有写/DDL/管理/锁/延时关键字；
 * 3. 支持 allowedTables 白名单与 deniedTables 黑名单（自动识别并排除 CTE 别名）；
 * 4. 强制行数截断（默认 100，硬上限 1000），配合 ExecutorService 超时与输出截断双重兜底。
 */
export default function createSqlQueryTool(deps: BuiltinToolDeps): ToolDefinition {
  const getConfig = (): ConfigService | undefined => {
    try {
      return deps.moduleRef.get(ConfigService, { strict: false });
    } catch {
      return undefined;
    }
  };

  const initialOptions = resolveSqlToolOptions(getConfig());

  return {
    name: 'sql-query',
    ...(initialOptions.approval ? { approval: initialOptions.approval } : {}),
    timeoutMs: initialOptions.timeoutMs,
    description: '执行受控只读 SQL 查询（仅允许单条 SELECT/WITH/SHOW/DESCRIBE/EXPLAIN，受表权限与行数上限保护）。',
    inputSchema: {
      type: 'object',
      required: ['sql'],
      additionalProperties: false,
      properties: {
        sql: { type: 'string', minLength: 1, description: '单条只读 SQL 语句（支持 ? 占位符）' },
        params: {
          type: 'array',
          items: { type: ['string', 'number', 'boolean', 'null'] },
          description: '可选参数化查询绑定值',
        },
        maxRows: {
          type: 'integer',
          minimum: 1,
          maximum: HARD_MAX_SQL_ROWS,
          description: '可选最大返回行数（不会超过服务端 ai.tools.sql.maxRows 上限）',
        },
      },
    },
    source: 'builtin',
    sideEffect: false,
    retryable: true,
    async execute(rawInput: unknown, ctx?: Record<string, unknown>): Promise<unknown> {
      const options = resolveSqlToolOptions(getConfig());
      if (!options.enabled) {
        throw new Error('SQL tool is disabled: set ai.tools.sql.enabled = true to enable read-only queries');
      }

      const input = rawInput as SqlQueryInput;
      const validation = validateReadOnlySql(input.sql, {
        allowedTables: options.allowedTables,
        deniedTables: options.deniedTables,
      });
      if (!validation.valid || !validation.normalizedSql) {
        throw new Error(validation.reason ?? 'Invalid read-only SQL query');
      }

      const params = Array.isArray(input.params) ? input.params : [];
      const effectiveMaxRows = Math.min(
        typeof input.maxRows === 'number' && Number.isSafeInteger(input.maxRows) && input.maxRows > 0
          ? input.maxRows
          : options.maxRows,
        options.maxRows,
        HARD_MAX_SQL_ROWS,
      );
      const signal = ctx?.signal instanceof AbortSignal ? ctx.signal : undefined;
      const effectiveTimeoutMs = typeof ctx?.timeoutMs === 'number' && Number.isFinite(ctx.timeoutMs) && ctx.timeoutMs > 0
        ? Math.floor(ctx.timeoutMs)
        : options.timeoutMs;

      let rows: unknown[];
      if (options.executor) {
        const raw = await options.executor(validation.normalizedSql, params, signal);
        rows = unwrapQueryRows(raw);
      } else {
        let dbProvider: DatabaseProvider | undefined;
        try {
          dbProvider = deps.moduleRef.get(DatabaseProvider, { strict: false });
        } catch {
          dbProvider = undefined;
        }
        if (!dbProvider?.knex) {
          throw new Error('Database connection is not configured (db or ai.tools.sql.executor is required)');
        }
        const raw = await executeKnexQueryWithCancellation(
          dbProvider.knex,
          validation.normalizedSql,
          params,
          effectiveTimeoutMs,
          signal,
        );
        rows = unwrapQueryRows(raw);
      }

      const truncated = rows.length > effectiveMaxRows;
      const sliced = truncated ? rows.slice(0, effectiveMaxRows) : rows;
      return {
        rows: sliced,
        rowCount: sliced.length,
        truncated,
      };
    },
  };
}
