/**
 * Model-facing database query tools. Reads `DATABASE_URL` from the environment
 * and exposes `db_query`, `db_tables`, `db_schema` for the agent to inspect
 * and query a relational database.
 *
 * Supported drivers (auto-detected from URL scheme):
 * - `postgres://` / `postgresql://` → `postgres` (porsager/postgres)
 * - `mysql://` → `mysql2`
 * - `sqlite://` / `file:` → `better-sqlite3`
 * - `oracle://` → `oracledb`
 * - `mssql://` / `sqlserver://` → `mssql` (tedious)
 *
 * @module @deepseek-ai/dsh-tool-db
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { PreToolDecision, ToolExecution } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { dirname } from 'node:path'
import { mkdirSync } from 'node:fs'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)

export const name = 'tool-db'
export const inject = ['tools', 'systemPrompt']

/** Plugin configuration. */
export interface Config {
  /** Block mutation statements at the tool level. */
  readOnly: boolean
  /** Per-query timeout in milliseconds. */
  queryTimeout: number
  /** Maximum rows returned per query. */
  maxRows: number
}

export const Config: z<Config> = z.object({
  readOnly: z.boolean().default(true),
  queryTimeout: z.number().default(30_000),
  maxRows: z.number().default(1000),
})

const DRIVERS = ['postgres', 'sqlite', 'mysql', 'oracle', 'mssql'] as const

type Driver = typeof DRIVERS[number]

interface QueryResult {
  rows: Record<string, unknown>[]
  fields: { name: string; type: string }[]
}

type Executor = {
  query: (sql: string, params?: unknown[], limit?: number) => Promise<QueryResult>
  listTables: () => Promise<{ name: string; type: string }[]>
  describeTable: (table: string) => Promise<{
    name: string
    type: string
    nullable: boolean
    default: string | null
    pk: boolean
  }[]>
  close: () => Promise<void> | void
}

export function apply(ctx: Context, config: Config): void {
  const { readOnly, queryTimeout: timeout, maxRows } = config
  const url = process.env.DATABASE_URL
  if (!url) {
    ctx.logger.warn('tool-db: DATABASE_URL is not set — database tools will not be available')
    return
  }

  const driver = parseDriver(url)
  if (!driver) {
    ctx.logger.warn('tool-db: unsupported DATABASE_URL scheme — database tools will not be available')
    return
  }

  const executor = createExecutor(driver, url, timeout)
  ctx.effect(() => () => { void executor.close() })

  /* Destructive-SQL guard: always deny DROP/TRUNCATE via pre-execute waterfall. */
  const DESTRUCTIVE = /\b(DROP\s+(TABLE|DATABASE|SCHEMA)|TRUNCATE)\b/i
  ctx.on('tools/pre-execute', (exec: ToolExecution, next): Promise<PreToolDecision> => {
    if (exec.name !== 'db_query') return next()
    const sql = typeof exec.arguments === 'object' && exec.arguments !== null
      ? (exec.arguments as Record<string, unknown>).sql : undefined
    if (typeof sql === 'string' && DESTRUCTIVE.test(stripSqlComments(sql))) {
      return Promise.resolve({
        kind: 'deny',
        reason: 'destructive statements (DROP/TRUNCATE) are not allowed through the agent; run them manually',
      })
    }
    return next()
  })

  ctx.systemPrompt.section({
    name: 'tool:db',
    order: 1800,
    text: [
      `Connected to a **${driver}** database (${readOnly ? 'read-only' : 'read-write'}).`,
      'Use `db_tables` to discover tables, `db_schema` to inspect columns, then `db_query` for SQL.',
      readOnly ? 'Mutation statements (INSERT/UPDATE/DELETE/DROP/TRUNCATE) are blocked by policy.' : '',
    ].filter(Boolean).join(' '),
  })

  /* db_query */
  ctx.tools.register(defineTool({
    name: 'db_query',
    description: `Execute a SQL query against the ${driver} database and return result rows.`,
    timeoutMs: timeout,
    parameters: {
      sql: { type: 'string', required: true, description: 'SQL query to execute' },
      params: {
        type: 'array',
        description: 'Positional parameters ($1, $2 for Postgres; ?, ? for MySQL/SQLite)',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          rows: { type: 'array', required: true },
          rowCount: { type: 'number', required: true },
          fields: { type: 'array', required: true },
          truncated: { type: 'boolean' },
        },
      },
      render: (_args, value) => [{
        type: 'text' as const,
        text: value.rows.length === 0
          ? '0 rows returned'
          : `${value.rowCount} row(s)${value.truncated ? ' (truncated)' : ''}\n${JSON.stringify(value.rows, null, 2)}`,
      }],
    },
    async execute(args) {
      if (!args.sql.trim()) throw new Error('sql must be a non-empty string')
      if (readOnly && isMutation(args.sql)) {
        throw new Error('database is configured as read-only; mutation statements are not allowed')
      }
      // Ask the driver for one row past the cap so truncation stays observable
      // without materializing an unbounded result set.
      const result = await executor.query(args.sql, args.params ?? undefined, maxRows + 1)
      const truncated = result.rows.length > maxRows
      const rows = truncated ? result.rows.slice(0, maxRows) : result.rows
      return {
        rows: sanitize(rows),
        rowCount: rows.length,
        fields: result.fields,
        truncated,
      }
    },
  }))

  /* db_tables */
  ctx.tools.register(defineTool({
    name: 'db_tables',
    description: 'List all tables in the connected database.',
    timeoutMs: timeout,
    parameters: {},
    output: {
      schema: { type: 'array' },
      render: (_args, value) => [{
        type: 'text' as const,
        text: value.length === 0 ? 'No tables found' : `${value.length} table(s):\n${JSON.stringify(value, null, 2)}`,
      }],
    },
    async execute() {
      return sanitize(await executor.listTables())
    },
  }))

  /* db_schema */
  ctx.tools.register(defineTool({
    name: 'db_schema',
    description: 'Show column names, types, and constraints for a database table.',
    timeoutMs: timeout,
    parameters: {
      table: { type: 'string', required: true, description: 'Table name' },
    },
    output: {
      schema: { type: 'array' },
      render: (_args, value) => [{
        type: 'text' as const,
        text: value.length === 0
          ? 'Table not found or has no columns'
          : `${value.length} column(s):\n${JSON.stringify(value, null, 2)}`,
      }],
    },
    async execute(args) {
      if (!args.table.trim()) throw new Error('table must be a non-empty string')
      return sanitize(await executor.describeTable(args.table))
    },
  }))
}

/**
 * Strip SQL block/line comments while leaving quoted literals intact, so a `--`
 * inside a string cannot swallow the statement that follows it.
 * @param sql - the model-authored statement.
 * @returns the statement with comments removed.
 */
function stripSqlComments(sql: string): string {
  let out = ''
  let at = 0
  while (at < sql.length) {
    const ch = sql.charAt(at)
    if (ch === "'" || ch === '"' || ch === '`') {
      let end = at + 1
      while (end < sql.length) {
        if (sql[end] !== ch) { end += 1; continue }
        if (sql[end + 1] === ch) { end += 2; continue }
        end += 1
        break
      }
      out += sql.slice(at, end)
      at = end
      continue
    }
    if (ch === '-' && sql[at + 1] === '-') {
      const newline = sql.indexOf('\n', at)
      at = newline === -1 ? sql.length : newline + 1
      out += '\n'
      continue
    }
    if (ch === '/' && sql[at + 1] === '*') {
      const close = sql.indexOf('*/', at + 2)
      at = close === -1 ? sql.length : close + 2
      out += ' '
      continue
    }
    out += ch
    at += 1
  }
  return out
}

/**
 * Replace quoted literal contents with empty literals so keyword checks cannot
 * fire on data values. Statement structure is untouched.
 * @param sql - comment-stripped statement.
 * @returns the statement with quoted contents blanked.
 */
function blankStringLiterals(sql: string): string {
  return sql.replace(/'(?:[^']|'')*'/g, "''").replace(/"(?:[^"]|"")*"/g, '""')
}

/** Data and schema keywords; `EXEC(UTE)` also catches procedures, which can write. */
const MUTATION_KEYWORDS = [
  'INSERT', 'UPDATE', 'DELETE', 'DROP', 'TRUNCATE', 'ALTER', 'CREATE', 'REPLACE', 'MERGE',
  'EXEC(UTE)?', 'CALL', 'GRANT', 'REVOKE', 'COPY', 'VACUUM', 'DO', 'COMMENT', 'RENAME',
  'REINDEX', 'CLUSTER', 'REFRESH', 'IMPORT', 'LOAD', 'LOCK', 'UNLOCK',
].join('|')

/** Mutation check that survives comment/CTE obfuscation and stacked statements. */
const MUTATION = new RegExp(`(?:^|;)\\s*(?:${MUTATION_KEYWORDS})\\b`, 'i')
const CTE_MUTATION = /\bWITH\b[\s\S]*\b(INSERT|UPDATE|DELETE|DROP|TRUNCATE|MERGE|REPLACE)\b/i
const SELECT_INTO = /(?:^|;)\s*(?:SELECT|WITH)\b[\s\S]*?\bINTO\b/i

function isMutation(sql: string): boolean {
  const clean = blankStringLiterals(stripSqlComments(sql))
  return MUTATION.test(clean) || CTE_MUTATION.test(clean) || SELECT_INTO.test(clean)
}

function parseDriver(url: string): Driver | undefined {
  const scheme = url.split(':')[0]?.toLowerCase()
  if (scheme === 'postgres' || scheme === 'postgresql') return 'postgres'
  if (scheme === 'mysql') return 'mysql'
  if (scheme === 'sqlite' || scheme === 'file') return 'sqlite'
  if (scheme === 'oracle') return 'oracle'
  if (scheme === 'mssql' || scheme === 'sqlserver') return 'mssql'
  return undefined
}

function createExecutor(driver: Driver, url: string, timeout: number): Executor {
  try {
    switch (driver) {
      case 'postgres': return pgExecutor(url, timeout)
      case 'sqlite': return sqliteExecutor(url)
      case 'mysql': return mysqlExecutor(url, timeout)
      case 'oracle': return oracleExecutor(url, timeout)
      case 'mssql': return mssqlExecutor(url, timeout)
    }
  } catch (err) {
    const pkg: Record<Driver, string> = {
      postgres: 'postgres', sqlite: 'better-sqlite3', mysql: 'mysql2',
      oracle: 'oracledb', mssql: 'mssql',
    }
    throw new Error(
      `tool-db: the "${driver}" driver failed to load — install it with: pnpm add ${pkg[driver]}`,
      { cause: err },
    )
  }
}

/**
 * Deep-clone through JSON to strip Proxy wrappers and non-serializable types.
 * `BIGINT` columns and Oracle `NUMBER` values reach here as BigInt, which has no
 * JSON form and would throw; the decimal string is what the model can read.
 * @param value - driver result to clone.
 * @returns the JSON-safe rows.
 */
function sanitize(value: unknown): JsonValue[] {
  return JSON.parse(JSON.stringify(value, (_key, item: unknown) =>
    typeof item === 'bigint' ? item.toString() : item)) as JsonValue[]
}

/**
 * Read a driver cell as display text.
 * Driver rows are `unknown`-valued; only scalars have a meaningful text form.
 * @param value - one cell from a driver row or column-metadata field.
 * @returns the scalar's text, or the empty string for objects and nullish values.
 */
function textOf(value: unknown): string {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'bigint' || typeof value === 'boolean') return String(value)
  return ''
}

/** Validate a table/column identifier to prevent SQL injection. */
function assertIdentifier(name: string): void {
  if (!/^[A-Za-z_][A-Za-z0-9_.]*$/.test(name)) {
    throw new Error(`invalid identifier: ${name}`)
  }
}

/** Map raw column rows to the standard ColMeta shape. */
function toColMeta(rows: Record<string, unknown>[]) {
  return rows.map(r => ({
    name: textOf(r.name),
    type: textOf(r.type),
    nullable: r.nullable === true || r.nullable === 1 || r.nullable === 'YES' || r.nullable === 'Y',
    default: r.default == null ? null : textOf(r.default).trim(),
    pk: r.pk === true || r.pk === 1,
  }))
}

/**
 * Whether a statement can be nested as a read-only subquery for row capping.
 * Stacked statements, non-SELECT forms, EXPLAIN plans, row locks, and
 * `SELECT ... INTO` keep their written form.
 * @param sql - comment-stripped statement.
 * @returns whether an outer row cap can wrap the statement.
 */
function isCappableSelect(sql: string): boolean {
  const text = sql.trim().replace(/;\s*$/, '')
  if (text.includes(';')) return false
  if (!/^(?:select|with)\b/i.test(text)) return false
  // A data-modifying CTE (`WITH ... INSERT ... RETURNING`) reads like a SELECT
  // but is not valid inside a FROM subquery.
  if (isMutation(text)) return false
  return !/\b(?:explain|into|for\s+(?:update|share))\b/i.test(text)
}

/**
 * Wrap one statement so the driver returns at most `limit` rows. The cap is a
 * binding (Postgres/MySQL/SQLite) or an internal numeric literal (Oracle/SQL
 * Server), never model text, so the wrap adds no injection surface.
 * @param driver - dialect deciding the wrap syntax.
 * @param sql - statement to run.
 * @param params - positional parameters bound to `sql`.
 * @param limit - maximum rows the driver should return.
 * @returns the rewritten statement and parameters, or undefined to run it as written.
 */
function cappedQuery(
  driver: Driver, sql: string, params: unknown[] | undefined, limit: number,
): { text: string; params: unknown[] | undefined } | undefined {
  if (!isCappableSelect(stripSqlComments(sql))) return undefined
  const body = sql.trim().replace(/;\s*$/, '')
  switch (driver) {
    case 'postgres':
      return {
        text: `SELECT * FROM (${body}) AS _dsh_q LIMIT $${String((params?.length ?? 0) + 1)}`,
        params: [...params ?? [], limit],
      }
    case 'mysql':
      // `LIMIT ?` is rejected by the server prepared-statement protocol, so the
      // internal cap is inlined; it never carries model text.
      return { text: `SELECT * FROM (${body}) AS _dsh_q LIMIT ${String(limit)}`, params }
    case 'sqlite':
      return { text: `SELECT * FROM (${body}) AS _dsh_q LIMIT ?`, params: [...params ?? [], limit] }
    case 'oracle':
      return { text: `SELECT * FROM (${body}) _dsh_q FETCH FIRST ${String(limit)} ROWS ONLY`, params }
    case 'mssql':
      return { text: `SELECT TOP (${String(limit)}) * FROM (${body}) AS _dsh_q`, params }
  }
}

function pgExecutor(url: string, timeout: number): Executor {
  const postgres = require('postgres') as (url: string, options?: unknown) => import('postgres').Sql
  // `statement_timeout` is a connection parameter, so every pooled connection
  // inherits it and a runaway query stops on the server rather than only at the
  // tool layer.
  const sql = postgres(url, { connection: { statement_timeout: timeout } })

  return {
    async query(sqlText, params, limit) {
      const capped = limit === undefined ? undefined : cappedQuery('postgres', sqlText, params, limit)
      const result = await sql.unsafe(capped?.text ?? sqlText, (capped?.params ?? params) as never[])
      return {
        rows: Array.from(result) as Record<string, unknown>[],
        fields: result.columns.map(f => ({ name: f.name, type: String(f.type) })),
      }
    },
    async listTables() {
      return Array.from(await sql.unsafe(
        `SELECT table_name AS name, table_type AS type
           FROM information_schema.tables
          WHERE table_schema = 'public'
          ORDER BY table_name`,
      )) as { name: string; type: string }[]
    },
    async describeTable(table) {
      const rows = Array.from(await sql.unsafe(
        `SELECT c.column_name AS name, c.data_type AS type,
                c.is_nullable = 'YES' AS nullable, c.column_default AS "default",
                COALESCE((SELECT true FROM information_schema.table_constraints tc
                  JOIN information_schema.key_column_usage kcu
                    ON tc.constraint_name = kcu.constraint_name
                 WHERE tc.table_name = c.table_name AND tc.constraint_type = 'PRIMARY KEY'
                   AND kcu.column_name = c.column_name), false) AS pk
           FROM information_schema.columns c
          WHERE c.table_schema = 'public' AND c.table_name = $1
          ORDER BY c.ordinal_position`,
        [table],
      )) as Record<string, unknown>[]
      return toColMeta(rows)
    },
    close: async () => { await sql.end() },
  }
}

function sqliteExecutor(url: string): Executor {
  const path = url.replace(/^sqlite:\/\//, '').replace(/^file:\/\//, '')
  // The directory must exist before `better-sqlite3` opens the file; the open is
  // synchronous, so the creation has to be too.
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })

  const Database = require('better-sqlite3') as typeof import('better-sqlite3')
  const db = new Database(path)
  db.pragma('journal_mode = WAL')

  return {
    query(sqlText, params, limit) {
      const capped = limit === undefined ? undefined : cappedQuery('sqlite', sqlText, params, limit)
      const stmt = db.prepare(capped?.text ?? sqlText)
      if (stmt.reader) {
        const rows = stmt.all(...(capped?.params ?? params ?? [])) as Record<string, unknown>[]
        const fields = rows[0] ? Object.keys(rows[0]).map(name => ({ name, type: 'TEXT' })) : []
        return Promise.resolve({ rows, fields })
      }
      stmt.run(...(params ?? []))
      return Promise.resolve({ rows: [], fields: [{ name: 'changes', type: 'INTEGER' }] })
    },
    listTables() {
      return Promise.resolve(db.prepare(
        'SELECT name, type FROM sqlite_master WHERE type = \'table\' AND name NOT LIKE \'sqlite_%\' ORDER BY name',
      ).all() as { name: string; type: string }[])
    },
    describeTable(table) {
      assertIdentifier(table)
      const cols = db.prepare(`PRAGMA table_info(${table})`).all() as {
        name: string
        type: string
        notnull: number
        dflt_value: unknown
        pk: number
      }[]
      return Promise.resolve(cols.map(c => ({
        name: c.name,
        type: sqliteAffinity(c.type),
        nullable: c.notnull === 0,
        default: c.dflt_value === null ? null : textOf(c.dflt_value),
        pk: c.pk > 0,
      })))
    },
    close: () => { db.close() },
  }
}

function sqliteAffinity(decl: string): string {
  const upper = decl.toUpperCase()
  if (upper.includes('INT')) return 'INTEGER'
  if (upper.includes('CHAR') || upper.includes('TEXT') || upper.includes('CLOB')) return 'TEXT'
  if (upper.includes('REAL') || upper.includes('FLOA') || upper.includes('DOUB')) return 'REAL'
  if (upper.includes('BOOL')) return 'INTEGER'
  return decl || 'BLOB'
}

function mysqlExecutor(url: string, timeout: number): Executor {
  const mysql = require('mysql2/promise') as { createPool: (config: unknown) => import('mysql2/promise').Pool }
  const parsed = new URL(url)
  const pool = mysql.createPool({
    host: parsed.hostname,
    port: parsed.port ? Number(parsed.port) : 3306,
    database: parsed.pathname.replace(/^\//, ''),
    user: decodeURIComponent(parsed.username),
    password: decodeURIComponent(parsed.password),
  })
  // MySQL 8 enforces the per-statement cap; older servers ignore the variable,
  // leaving the tool-level timeout as the only bound there.
  pool.on('connection', (conn) => { void conn.query(`SET SESSION max_execution_time = ${String(timeout)}`) })

  return {
    async query(sqlText, params, limit) {
      const capped = limit === undefined ? undefined : cappedQuery('mysql', sqlText, params, limit)
      const [rows, fields] = await pool.execute(capped?.text ?? sqlText, (capped?.params ?? params ?? []) as never[])
      return {
        rows: (Array.isArray(rows) ? rows : []) as Record<string, unknown>[],
        fields: Array.isArray(fields)
          ? (fields as Array<{ name: string; type: number }>).map(f => ({ name: f.name, type: String(f.type) }))
          : [],
      }
    },
    async listTables() {
      const [rows] = await pool.execute(
        `SELECT TABLE_NAME AS name, TABLE_TYPE AS type
           FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() ORDER BY TABLE_NAME`,
      )
      return rows as { name: string; type: string }[]
    },
    async describeTable(table) {
      const [rows] = await pool.execute(
        `SELECT COLUMN_NAME AS name, DATA_TYPE AS type,
                IF(IS_NULLABLE = 'YES', 1, 0) AS nullable,
                COLUMN_DEFAULT AS \`default\`,
                IF(COLUMN_KEY = 'PRI', 1, 0) AS pk
           FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?
          ORDER BY ORDINAL_POSITION`,
        [table],
      )
      return toColMeta(rows as Record<string, unknown>[])
    },
    close: async () => { await pool.end() },
  }
}

function oracleExecutor(url: string, timeout: number): Executor {
  const oracledb = require('oracledb') as typeof import('oracledb')
  const parsed = new URL(url)
  const connectString = parsed.hostname + (parsed.port ? `:${parsed.port}` : '') + parsed.pathname

  let pool: import('oracledb').Pool | undefined
  const getPool = async () => pool ??= await oracledb.createPool({
    connectionString: connectString,
    user: decodeURIComponent(parsed.username),
    password: decodeURIComponent(parsed.password),
    callTimeout: timeout,
  })

  const run = async <T>(fn: (conn: import('oracledb').Connection) => Promise<T>): Promise<T> => {
    const conn = await (await getPool()).getConnection()
    try { return await fn(conn) } finally { await conn.close() }
  }

  const exec = (conn: import('oracledb').Connection, sql: string, binds?: unknown[] | Record<string, unknown>) =>
    conn.execute(sql, binds, { outFormat: oracledb.OUT_FORMAT_OBJECT })

  return {
    async query(sqlText, params, limit) {
      const capped = limit === undefined ? undefined : cappedQuery('oracle', sqlText, params, limit)
      return run(async (conn) => {
        const result = await exec(conn, capped?.text ?? sqlText, capped?.params ?? params ?? [])
        return {
          rows: result.rows ?? [],
          fields: (result.metaData ?? []).map(m => ({ name: m.name, type: textOf(m.dbType) })),
        }
      })
    },
    async listTables() {
      return run(async (conn) => {
        const result = await exec(conn, 'SELECT table_name AS "name", \'BASE TABLE\' AS "type" FROM user_tables ORDER BY table_name')
        return (result.rows ?? []) as { name: string; type: string }[]
      })
    },
    async describeTable(table) {
      return run(async (conn) => {
        const result = await exec(conn,
          `SELECT c.column_name AS "name", c.data_type AS "type",
                  CASE WHEN c.nullable = 'Y' THEN 1 ELSE 0 END AS "nullable",
                  c.data_default AS "default",
                  CASE WHEN cc.column_name IS NOT NULL THEN 1 ELSE 0 END AS "pk"
             FROM all_tab_columns c
             LEFT JOIN (SELECT acc.table_name, acc.column_name
                 FROM all_constraints ac JOIN all_cons_columns acc
                   ON ac.constraint_name = acc.constraint_name AND ac.owner = acc.owner
                WHERE ac.constraint_type = 'P') cc
               ON cc.table_name = c.table_name AND cc.column_name = c.column_name
            WHERE c.owner = SYS_CONTEXT('USERENV', 'CURRENT_SCHEMA') AND c.table_name = :t
            ORDER BY c.column_id`,
          { t: table.toUpperCase() },
        )
        return toColMeta(result.rows ?? [])
      })
    },
    close: async () => { if (pool) await pool.close() },
  }
}

function mssqlExecutor(url: string, timeout: number): Executor {
  const { ConnectionPool } = require('mssql') as typeof import('mssql')
  const parsed = new URL(url)
  const cfg: import('mssql').config = {
    server: parsed.hostname,
    port: parsed.port ? Number(parsed.port) : 1433,
    database: parsed.pathname.replace(/^\//, ''),
    user: decodeURIComponent(parsed.username),
    password: decodeURIComponent(parsed.password),
    requestTimeout: timeout,
    options: {
      encrypt: parsed.searchParams.get('encrypt') !== 'false',
      trustServerCertificate: parsed.searchParams.get('trustServerCertificate') === 'true',
    },
  }

  let pool: import('mssql').ConnectionPool | undefined
  const getPool = async () => pool ??= await new ConnectionPool(cfg).connect()

  return {
    async query(sqlText, params, limit) {
      const capped = limit === undefined ? undefined : cappedQuery('mssql', sqlText, params, limit)
      const p = await getPool()
      const req = p.request()
      ;(params ?? []).forEach((v, i) => { req.input(`p${i}`, v) })
      const mappedSql = (params ?? []).reduce<string>((s, _, i) => s.replace(/\?/, `@p${i}`), capped?.text ?? sqlText)
      const result = await req.query(mappedSql)
      const rs = result.recordset ?? []
      const fields = Object.entries(rs.columns ?? {}).map(([name, meta]) => ({
        name, type: textOf(meta.type) || 'NVARCHAR',
      }))
      return { rows: rs, fields }
    },
    async listTables() {
      const p = await getPool()
      const result = await p.request().query(
        `SELECT TABLE_NAME AS name, TABLE_TYPE AS type
           FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_CATALOG = DB_NAME() ORDER BY TABLE_NAME`,
      )
      return (result.recordset ?? []) as { name: string; type: string }[]
    },
    async describeTable(table) {
      const p = await getPool()
      const result = await p.request().input('tableName', table).query(
        `SELECT c.COLUMN_NAME AS name, c.DATA_TYPE AS type,
                CASE WHEN c.IS_NULLABLE = 'YES' THEN 1 ELSE 0 END AS nullable,
                c.COLUMN_DEFAULT AS [default],
                CASE WHEN tc.CONSTRAINT_TYPE = 'PRIMARY KEY' THEN 1 ELSE 0 END AS pk
           FROM INFORMATION_SCHEMA.COLUMNS c
           LEFT JOIN (SELECT kcu.COLUMN_NAME, kcu.TABLE_NAME, tc.CONSTRAINT_TYPE
               FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS tc
               JOIN INFORMATION_SCHEMA.KEY_COLUMN_USAGE kcu
                 ON tc.CONSTRAINT_NAME = kcu.CONSTRAINT_NAME
              WHERE tc.CONSTRAINT_TYPE = 'PRIMARY KEY') tc
             ON tc.TABLE_NAME = c.TABLE_NAME AND tc.COLUMN_NAME = c.COLUMN_NAME
          WHERE c.TABLE_CATALOG = DB_NAME() AND c.TABLE_NAME = @tableName
          ORDER BY c.ORDINAL_POSITION`,
      )
      return toColMeta(result.recordset ?? [])
    },
    close: async () => { if (pool) await pool.close() },
  }
}
