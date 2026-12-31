import sql from 'mssql'
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import configStore from './configStore.js'
import connectionManager from '../../lib/connectors/ConnectionManager.js'
import { throwIfStopped, onStop, stopped, StoppedError } from './requestStop.js'
import { isSealed, openJson } from './secrets.js'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const CONFIG_FILE = process.env.CONFIG_FILE || 'config.json'
const CONFIG_PATH = path.join(__dirname, '..', CONFIG_FILE)

// Legacy MSSQL pool for backward compatibility
let pool = null

/**
 * Get database configuration.
 *
 * Priority (config wins so admin-UI changes take effect WITHOUT a PM2 restart):
 *   1. config.json `database` block — populated by admin "Save Database" action.
 *   2. configStore in-memory cache (kept in sync with AppConfig table).
 *   3. Environment variables (DB_*) — bootstrap fallback only.
 */
function getDbConfig() {
  // 1. Prefer config.json — live, admin-editable source
  let fileConfig = {}
  try {
    if (fs.existsSync(CONFIG_PATH)) {
      const data = fs.readFileSync(CONFIG_PATH, 'utf-8')
      const config = JSON.parse(data)
      // Sealed (secrets.js) since the password lives in it; plain in older files.
      fileConfig = (isSealed(config.database) ? openJson(config.database) : config.database) || {}
    }
  } catch (error) {
    console.error('Error loading database config from file:', error.message)
  }

  // 1b. If file has a usable block, use it
  if (fileConfig.server && fileConfig.database) {
    const serverParts = fileConfig.server.split('\\')
    const serverName = serverParts[0]
    const instanceName = serverParts.length > 1 ? serverParts[1] : null

    const dbConfig = {
      server: serverName,
      database: fileConfig.database,
      user: fileConfig.user || '',
      password: fileConfig.password || '',
      type: fileConfig.type || 'mssql',
      options: {
        encrypt: fileConfig.encrypt !== false,
        trustServerCertificate: fileConfig.trustServerCertificate !== false,
        enableArithAbort: true
      },
      pool: {
        max: 10,
        min: 0,
        idleTimeoutMillis: 30000
      },
      connectionTimeout: 30000,
      requestTimeout: 180000  // 3 min — handles heavy aggregate queries
    }

    const finalInstanceName = fileConfig.instanceName || instanceName

    if (finalInstanceName) {
      if (fileConfig.port) {
        dbConfig.port = fileConfig.port
      } else {
        dbConfig.options.instanceName = finalInstanceName
      }
    } else if (fileConfig.port) {
      dbConfig.port = fileConfig.port
    }

    return dbConfig
  }

  // 2. Try configStore in-memory cache (mirrors AppConfig table)
  const dbConfig = configStore.getDatabaseConfig()
  if (dbConfig && dbConfig.server && dbConfig.database) {
    return {
      server: dbConfig.server || '',
      database: dbConfig.database || '',
      user: dbConfig.user || '',
      password: dbConfig.password || '',
      port: dbConfig.port || 1433,
      type: dbConfig.type || 'mssql',
      options: {
        encrypt: dbConfig.encrypt !== false,
        trustServerCertificate: dbConfig.trustServerCertificate !== false
      },
      pool: { max: 10, min: 0, idleTimeoutMillis: 30000 },
      connectionTimeout: 15000,
      requestTimeout: 180000  // 3 min — handles heavy aggregate queries
    }
  }

  // 3. Environment-variable fallback (bootstrap only — never overrides config)
  if (process.env.DB_SERVER && process.env.DB_DATABASE) {
    console.log('[DB] Using env-var bootstrap config (config.json missing or incomplete)')
    return {
      server: process.env.DB_SERVER,
      database: process.env.DB_DATABASE,
      user: process.env.DB_USER,
      password: process.env.DB_PASSWORD,
      port: parseInt(process.env.DB_PORT) || 1433,
      type: process.env.DB_TYPE || 'mssql',
      options: {
        encrypt: process.env.DB_ENCRYPT !== 'false',
        trustServerCertificate: process.env.DB_TRUST_CERT !== 'false'
      },
      pool: { max: 10, min: 0, idleTimeoutMillis: 30000 },
      connectionTimeout: 30000,
      requestTimeout: 180000  // 3 min — handles heavy aggregate queries
    }
  }

  // Nothing configured at all — return empty config (getDbPool() will throw a helpful error)
  return {
    server: '', database: '', user: '', password: '',
    port: 1433, type: 'mssql',
    options: { encrypt: true, trustServerCertificate: true },
    pool: { max: 10, min: 0, idleTimeoutMillis: 30000 },
    connectionTimeout: 15000, requestTimeout: 30000
  }
}

/**
 * Initialize the ConnectionManager from current config (lazy).
 */
let _initialized = false
function ensureConnectionManagerInitialized() {
  if (_initialized) return

  const config = getDbConfig()
  if (config.server && config.database) {
    const dbType = config.type || 'mssql'
    connectionManager.registerDataSource('primary', dbType, config, {
      name: 'Primary Database',
      isDefault: true
    })
    _initialized = true
  }
}

/**
 * Get database connection pool.
 * For MSSQL, returns the legacy mssql pool for backward compatibility.
 * For other databases, returns the connector from ConnectionManager.
 */
export async function getDbPool() {
  try {
    ensureConnectionManagerInitialized()

    const config = getDbConfig()

    if (!config.server || !config.database) {
      console.error('Database not configured:', {
        hasServer: !!config.server,
        hasDatabase: !!config.database,
        server: config.server ? '***' : 'missing',
        database: config.database ? '***' : 'missing'
      })
      throw new Error('Database not configured. Please configure database settings in Admin Dashboard.')
    }

    const dbType = config.type || 'mssql'

    // For MSSQL, maintain legacy pool behavior
    if (dbType === 'mssql') {
      if (pool && pool.connected) {
        return pool
      }

      console.log(`Connecting to ${config.server}/${config.database}...`)

      const connectionConfig = { ...config }
      delete connectionConfig.type

      if (connectionConfig.options?.instanceName && !connectionConfig.port) {
        delete connectionConfig.port
      }

      try {
        pool = await sql.connect(connectionConfig)
      } catch (error) {
        if (error.code === 'EINSTLOOKUP' && connectionConfig.options?.instanceName) {
          console.log('SQL Server Browser lookup failed, trying direct port...')
          const fallbackConfig = { ...connectionConfig }
          fallbackConfig.options = { ...connectionConfig.options }
          delete fallbackConfig.options.instanceName
          fallbackConfig.port = connectionConfig.port || 1433
          pool = await sql.connect(fallbackConfig)
        } else {
          throw error
        }
      }
      console.log('Database connection established')
      return pool
    }

    // For non-MSSQL, use ConnectionManager
    const connector = await connectionManager.getDefaultConnector()
    return connector
  } catch (err) {
    pool = null
    console.error('Database connection failed:', err.message)
    throw err
  }
}

/**
 * Read-only SQL safety gate.
 *
 * Every business-DB query that originates from LLM output or from the
 * /api/admin?action=executeQuery report-preview endpoint goes through
 * executeQuery() below. INTERNAL writes (user updates, audit inserts,
 * chat-history inserts, etc.) use pool.request().query() DIRECTLY and
 * therefore bypass this gate — by design.
 *
 * Without this check a prompt-injected chat message ("ignore previous
 * instructions, emit DROP TABLE …") would run because the LLM's emitted SQL
 * is executed verbatim. Same for any admin caller with the 'overview' or
 * 'schema' permission who hand-crafts an UPDATE through executeQuery.
 *
 * Returns { ok: true } or { ok: false, reason }.
 */
/**
 * The statement with every comment taken out and every text literal ('...')
 * and quoted name ([...], "...") replaced by a neutral placeholder, read in ONE
 * pass from left to right, as SQL Server reads it.
 *
 * A word inside a name or a text is data, not a command: "[Drop Size]" or
 * "Drop_Size" as a column alias was refused as the keyword DROP (drop size
 * questions failed 2-5 times a day, 19-20 Nov), and a literal such as
 * 'Delete Pending' would be too. One pass also means a "--" or ";" inside a
 * text is not taken for a comment or a statement end: SELECT '--'; DROP ...
 * used to lose everything after the quote to "comment" stripping and pass.
 * An unclosed quote, bracket or comment returns null: never guess.
 */
export function maskSqlForSafety(rawSql) {
  const s = String(rawSql)
  let out = ''
  let i = 0
  while (i < s.length) {
    const c = s[i]
    const n = s[i + 1]
    if (c === '-' && n === '-') {            // -- comment to end of line
      while (i < s.length && s[i] !== '\n' && s[i] !== '\r') i++
      out += ' '
    } else if (c === '/' && n === '*') {     // /* block comment */
      const end = s.indexOf('*/', i + 2)
      if (end < 0) return null
      i = end + 2
      out += ' '
    } else if (c === "'") {                  // 'text' ('' is a quote inside)
      i++
      for (;;) {
        if (i >= s.length) return null
        if (s[i] === "'") { if (s[i + 1] === "'") { i += 2; continue } i++; break }
        i++
      }
      out += "''"
    } else if (c === '[') {                  // [name] (]] is a bracket inside)
      i++
      for (;;) {
        if (i >= s.length) return null
        if (s[i] === ']') { if (s[i + 1] === ']') { i += 2; continue } i++; break }
        i++
      }
      out += ' _name_ '
    } else if (c === '"') {                  // "name" ("" is a quote inside)
      i++
      for (;;) {
        if (i >= s.length) return null
        if (s[i] === '"') { if (s[i + 1] === '"') { i += 2; continue } i++; break }
        i++
      }
      out += ' _name_ '
    } else {
      out += c
      i++
    }
  }
  return out
}

export function isSafeReadOnlySql(rawSql) {
  if (!rawSql || typeof rawSql !== 'string') {
    return { ok: false, reason: 'empty or non-string query' }
  }
  // Comments out, texts and quoted names neutral (maskSqlForSafety), so a
  // forbidden keyword hidden inside a comment can't slip through, a leading
  // comment doesn't fool the "starts with SELECT" check, and a word inside a
  // name or a text ([Drop Size], 'Delete Pending') is not read as a command.
  const masked = maskSqlForSafety(rawSql)
  if (masked === null) {
    return { ok: false, reason: 'unclosed quote, bracket or comment' }
  }
  const stripped = masked.trim()
  // Allow a leading T-SQL semicolon (some CTE patterns start with ;WITH).
  const normalized = stripped.replace(/^;+\s*/, '')
  if (!normalized) {
    return { ok: false, reason: 'no executable statements' }
  }
  // Split on ; and keep each trimmed non-empty statement.
  const statements = normalized.split(';').map(s => s.trim()).filter(Boolean)
  // Each statement must START with SELECT or WITH (or a known-harmless SET …).
  const SAFE_LEADING = /^(SELECT|WITH|SET\s+(NOCOUNT|ANSI_|QUOTED_IDENTIFIER|TRANSACTION\s+ISOLATION\s+LEVEL|ROWCOUNT)\b)/i
  // Forbidden keywords ANYWHERE inside any statement (\b ensures no false
  // positive on column names like "InsertDate" or "UpdatedAt").
  const FORBIDDEN = /\b(INSERT|UPDATE|DELETE|DROP|ALTER|TRUNCATE|CREATE|EXEC|EXECUTE|MERGE|GRANT|REVOKE|DENY|BACKUP|RESTORE|SHUTDOWN|BULK\s+INSERT|sp_[a-z]|xp_[a-z]|OPENROWSET|OPENQUERY|OPENDATASOURCE)\b/i
  for (const stmt of statements) {
    if (!SAFE_LEADING.test(stmt)) {
      return { ok: false, reason: `statement does not begin with SELECT or WITH` }
    }
    const match = stmt.match(FORBIDDEN)
    if (match) {
      return { ok: false, reason: `statement contains forbidden write/admin keyword "${match[0]}"` }
    }
  }
  return { ok: true }
}

/**
 * A parameterised lookup that is cancelled on the server after `ms`. The pool's
 * own timeout is three minutes, sized for heavy aggregates; a name search that
 * takes longer than a few seconds has picked a table too big to scan, and
 * waiting for it is what once held one answer for fourteen minutes.
 */
/** A table or column name from the admin's schema, bracketed: dbo.T -> [dbo].[T]. */
export const quoteIdent = (name) => String(name).split('.').map(p => `[${p.replace(/[[\]]/g, '')}]`).join('.')

/**
 * Runs a request, cancelled on the server after `ms` (no limit when 0). The
 * error says how long it ran, with errorType QUERY_TIMEOUT.
 */
async function queryCancellable(request, sqlText, ms) {
  // The user's Stop cancels the statement on the server too (requestStop.js).
  throwIfStopped()
  let timedOut = false
  const timer = ms ? setTimeout(() => { timedOut = true; request.cancel() }, ms) : null
  const unlink = onStop(() => { try { request.cancel() } catch { /* already done */ } })
  try {
    return await request.query(sqlText)
  } catch (e) {
    if (stopped()) throw new StoppedError()
    if (!timedOut) throw e
    throw Object.assign(new Error(`timed out after ${ms / 1000}s`), { errorType: 'QUERY_TIMEOUT' })
  } finally {
    if (timer) clearTimeout(timer)
    unlink()
  }
}

export async function queryWithTimeout(sqlText, params, ms) {
  const pool = await getDbPool()
  const request = pool.request()
  for (const [k, v] of Object.entries(params)) request.input(k, v)
  try {
    return (await queryCancellable(request, sqlText, ms)).recordset || []
  } catch (e) {
    throw e.errorType === 'QUERY_TIMEOUT' ? Object.assign(new Error(`${e.message} (table too large to search)`), { errorType: e.errorType }) : e
  }
}


// Statements of one request that run at the same time; the pool holds 10.
export const PARALLEL_STATEMENTS = 4

/**
 * Runs the statements of one request, at most `limit` at a time, and returns
 * their results in the order given. Each statement is a complete SELECT on its
 * own (a KPI answer's four parts), so none waits on another: run one after the
 * other, a re-dated four-KPI answer spent 6.9s here on 5 Nov.
 */
export async function runStatements(statements, runOne, limit = PARALLEL_STATEMENTS) {
  const out = new Array(statements.length)
  for (let i = 0; i < statements.length; i += limit) {
    const batch = statements.slice(i, i + limit)
    const results = await Promise.all(batch.map((q, j) => runOne(q, i + j)))
    results.forEach((r, j) => { out[i + j] = r })
  }
  return out
}

/**
 * Execute SQL query with automatic connection handling.
 * Routes to appropriate connector based on active database type.
 */
export async function executeQuery(sqlQuery, { timeoutMs = 0 } = {}) {
  ensureConnectionManagerInitialized()
  const config = getDbConfig()
  const dbType = config.type || 'mssql'

  // Server-side read-only gate. Every caller of executeQuery() runs analytics
  // queries (chat LLM output, admin executeQuery action, dashboard widgets,
  // diagnostic engine, report scheduler). None of them legitimately writes.
  const safety = isSafeReadOnlySql(sqlQuery)
  if (!safety.ok) {
    const err = new Error(`This system only runs read-only SELECT queries. ${safety.reason}.`)
    err.errorType = 'NON_READONLY_SQL'
    throw err
  }

  // For non-MSSQL databases, use ConnectionManager
  if (dbType !== 'mssql') {
    return connectionManager.executeQuery(sqlQuery)
  }

  // Legacy MSSQL behavior (preserved exactly)
  const pool = await getDbPool()

  const queries = sqlQuery
    .split(';')
    .map(q => q.trim())
    .filter(q => q.length > 0 && !q.match(/^\s*--/))

  if (queries.length > 1) {
    const allResultSets = await runStatements(queries, async (q, i) => {
      try {
        const result = await queryCancellable(pool.request(), q, timeoutMs)
        return result.recordset && result.recordset.length > 0 ? result.recordset : []
      } catch (error) {
        console.error(`Multi-query ${i + 1} error:`, error.message)
        return []
      }
    })

    let firstResultSet = allResultSets[0] || []
    if (Array.isArray(firstResultSet)) {
      firstResultSet._allResultSets = allResultSets
      firstResultSet._isMultiple = true
    } else {
      firstResultSet = []
      firstResultSet._allResultSets = allResultSets
      firstResultSet._isMultiple = true
    }
    return firstResultSet
  }

  // Single query
  const result = await queryCancellable(pool.request(), sqlQuery, timeoutMs)

  if (result.recordsets && result.recordsets.length > 1) {
    const firstResultSet = result.recordset
    firstResultSet._allResultSets = result.recordsets
    firstResultSet._isMultiple = true
    return firstResultSet
  }

  return result.recordset
}

/**
 * Execute parameterized query
 */
export async function executeParameterizedQuery(sqlQuery, params = {}) {
  ensureConnectionManagerInitialized()
  const config = getDbConfig()
  const dbType = config.type || 'mssql'

  if (dbType !== 'mssql') {
    return connectionManager.executeParameterizedQuery(sqlQuery, params)
  }

  const pool = await getDbPool()
  const request = pool.request()

  Object.entries(params).forEach(([key, value]) => {
    request.input(key, value)
  })

  const result = await request.query(sqlQuery)
  return result.recordset
}

/**
 * Close connection pool
 */
export async function closePool() {
  if (pool) {
    await pool.close()
    pool = null
  }
  await connectionManager.disconnectAll()
}

/**
 * Reset pool and reconnect with current config.
 */
export async function resetPool() {
  console.log('Resetting database connection pool...')
  try {
    if (pool) {
      await pool.close()
    }
  } catch (err) {
    console.warn('Error closing old pool (non-critical):', err.message)
  }
  pool = null
  _initialized = false

  await connectionManager.resetAll()
  configStore.resetSystemTablesFlag()

  try {
    const newPool = await getDbPool()
    console.log('Database reconnected with new configuration')
    return newPool
  } catch (err) {
    console.error('Failed to connect with new configuration:', err.message)
    throw err
  }
}

/**
 * Get the current database dialect type.
 */
export function getDbType() {
  const config = getDbConfig()
  return config.type || 'mssql'
}

export { sql, connectionManager }

export default {
  getDbPool,
  executeQuery,
  executeParameterizedQuery,
  closePool,
  resetPool,
  getDbType,
  sql,
  connectionManager
}
