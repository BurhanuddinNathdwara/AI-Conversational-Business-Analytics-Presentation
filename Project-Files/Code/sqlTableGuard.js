/**
 * Schema-as-allowlist guard.
 *
 * The configured schema is the AI's whole picture of the database, but nothing
 * used to HOLD it to that picture: a table name written into a hand-edited prompt
 * rule, or simply remembered from the conversation, produced SQL that ran happily
 * against any object the login could reach. Removing a table from the Schema tab
 * therefore stopped describing it without stopping its use.
 *
 * This module closes that gap: it pulls the real table references out of a
 * generated statement so the caller can reject anything the schema does not list.
 *
 * DESIGN BIAS — under-report rather than over-report. A missed reference costs a
 * query that should have been blocked; a WRONG reference blocks a query that was
 * perfectly valid, which is far worse for a user mid-conversation. So anything
 * ambiguous is treated as "not a table reference": derived tables, table-valued
 * functions, CTE names, temp tables and table variables are all skipped.
 */

/**
 * Remove comments and string literals so their contents can never be mistaken for
 * SQL. Replaced with spaces (not deleted) to preserve token boundaries, so
 * `FROM/*x*\/T` cannot fuse into one identifier.
 */
export function stripCommentsAndStrings(sql) {
  const src = String(sql || '')
  let out = ''
  let i = 0

  while (i < src.length) {
    const ch = src[i]
    const next = src[i + 1]

    // Line comment
    if (ch === '-' && next === '-') {
      while (i < src.length && src[i] !== '\n') { out += ' '; i++ }
      continue
    }
    // Block comment (SQL Server allows nesting)
    if (ch === '/' && next === '*') {
      let depth = 1
      out += '  '; i += 2
      while (i < src.length && depth > 0) {
        if (src[i] === '/' && src[i + 1] === '*') { depth++; out += '  '; i += 2; continue }
        if (src[i] === '*' && src[i + 1] === '/') { depth--; out += '  '; i += 2; continue }
        out += src[i] === '\n' ? '\n' : ' '
        i++
      }
      continue
    }
    // String literal — '' is an escaped quote, not a terminator
    if (ch === "'") {
      out += ' '; i++
      while (i < src.length) {
        if (src[i] === "'" && src[i + 1] === "'") { out += '  '; i += 2; continue }
        if (src[i] === "'") { out += ' '; i++; break }
        out += src[i] === '\n' ? '\n' : ' '
        i++
      }
      continue
    }

    out += ch
    i++
  }

  return out
}

/**
 * Names introduced by WITH ... AS (...). They look exactly like table references
 * downstream, so without collecting them every CTE would be reported as an
 * unknown table — the single most likely way a guard like this breaks real
 * queries, since the model writes CTEs constantly.
 *
 * Matches `WITH x AS (`, `, y AS (` and the column-list form `, z (a, b) AS (`.
 */
export function collectCteNames(cleanSql) {
  const names = new Set()
  // identifier (bare or [bracketed]), optional (col, col) list, then AS (
  const re = /(?:\bWITH\b|,)\s*(\[[^\]]+\]|[A-Za-z_#@][\w$#@]*)\s*(?:\([^()]*\)\s*)?AS\s*\(/gi
  let m
  while ((m = re.exec(cleanSql)) !== null) {
    names.add(unquoteIdentifier(m[1]).toUpperCase())
  }
  return names
}

function unquoteIdentifier(raw) {
  const s = String(raw || '').trim()
  if (s.startsWith('[') && s.endsWith(']')) return s.slice(1, -1)
  if (s.startsWith('"') && s.endsWith('"')) return s.slice(1, -1)
  return s
}

/**
 * The object name from a possibly multi-part reference:
 *   V_X            -> V_X
 *   dbo.V_X        -> V_X
 *   [db].[dbo].[V_X] -> V_X
 *   db..V_X        -> V_X
 */
function lastPart(parts) {
  const named = parts.filter(p => p !== '')
  return named.length ? named[named.length - 1] : ''
}

/**
 * Parse a table reference starting at `pos`. Returns null when what follows is
 * not a plain table name — a derived table `(`, a table-valued function `f(`, a
 * temp table, a table variable, or a keyword.
 */
function parseTableRef(sql, pos) {
  const re = /\s*((?:\[[^\]]*\]|"[^"]*"|[A-Za-z_#@][\w$#@]*)?(?:\s*\.\s*(?:\[[^\]]*\]|"[^"]*"|[A-Za-z_#@][\w$#@]*)?)*)/y
  re.lastIndex = pos
  const m = re.exec(sql)
  if (!m || !m[1] || !m[1].trim()) return null

  const rawRef = m[1].trim()
  const end = re.lastIndex

  // An identifier immediately followed by "(" is a table-valued function call
  // (STRING_SPLIT, OPENJSON, a user TVF). Not a table.
  if (/^\s*\(/.test(sql.slice(end))) return null

  const parts = rawRef.split('.').map(p => unquoteIdentifier(p.trim()))
  const name = lastPart(parts)
  if (!name) return null

  // #temp / ##global / @tablevar are session objects, never schema tables.
  if (/^[#@]/.test(name)) return null

  return { name: name.toUpperCase(), end }
}

const AFTER_REF_STOP = new Set([
  'ON', 'WHERE', 'GROUP', 'ORDER', 'HAVING', 'UNION', 'EXCEPT', 'INTERSECT',
  'JOIN', 'INNER', 'LEFT', 'RIGHT', 'FULL', 'CROSS', 'OUTER', 'APPLY',
  'WITH', 'OPTION', 'FOR', 'PIVOT', 'UNPIVOT', 'GO', 'SELECT', 'INTO',
])

/**
 * Pull every schema-table reference out of a statement.
 *
 * @param {string} sql
 * @returns {{tables: string[], ctes: string[]}} UPPERCASED object names
 */
export function extractTableReferences(sql) {
  const clean = stripCommentsAndStrings(sql)
  const ctes = collectCteNames(clean)
  const found = new Set()

  // FROM / the JOIN family / APPLY are the only places a base table can appear in
  // the read-only SELECTs this system runs.
  const kw = /\b(FROM|JOIN|APPLY)\b/gi
  let m
  while ((m = kw.exec(clean)) !== null) {
    let pos = m.index + m[0].length
    const isFrom = m[1].toUpperCase() === 'FROM'

    // Old-style comma joins: FROM A a, B b, C
    for (;;) {
      const ref = parseTableRef(clean, pos)
      if (!ref) break
      if (!ctes.has(ref.name)) found.add(ref.name)
      pos = ref.end

      if (!isFrom) break   // only FROM takes a comma-separated list

      // Skip an optional alias (with or without AS) before looking for a comma.
      const tail = /\s*(?:AS\s+)?(\[[^\]]*\]|"[^"]*"|[A-Za-z_][\w$]*)?\s*/y
      tail.lastIndex = pos
      const t = tail.exec(clean)
      if (t) {
        const alias = (t[1] || '').trim()
        // A stop keyword is not an alias — do not consume it.
        if (!alias || !AFTER_REF_STOP.has(unquoteIdentifier(alias).toUpperCase())) {
          pos = tail.lastIndex
        }
      }
      if (clean[pos] !== ',') break
      pos++
    }
  }

  return { tables: [...found], ctes: [...ctes] }
}

/**
 * The table names generated SQL is allowed to use.
 *
 * A table switched OFF with includeInPrompt is NOT allowed. The toggle reads
 * "Excluded from AI prompt", so SQL that uses it contradicts what the admin
 * asked for — and that happens easily, because a table dropped from the schema
 * SECTION is often still named in the sqlGeneration template's hand-written
 * rules, which is exactly where the model picks it up again.
 *
 * Role hiding and the per-question domain trim are deliberately NOT applied:
 * the first has its own distinct outcome (ACCESS_DENIED) and the second is a
 * token optimisation with its own fallbacks, not a permission.
 *
 * @param {Array} schemaTables - schema.tables
 * @returns {string[]} allowed names
 */
export function getAllowedTableNames(schemaTables) {
  return (Array.isArray(schemaTables) ? schemaTables : [])
    .filter(t => t?.includeInPrompt !== false)
    .map(t => String(t?.name || '').trim())
    .filter(Boolean)
}

/**
 * Which referenced tables are NOT in the allowlist.
 *
 * This reports facts and leaves policy to the caller. In particular it does NOT
 * treat an empty allowlist as "allow everything": an empty list can mean the
 * schema is unconfigured (where standing down is right) OR that every table has
 * been switched off (where allowing everything would invert the admin's intent).
 * Only the caller can tell those apart, so only the caller decides — see
 * assertTablesAreConfigured, which stands down when the schema holds no tables
 * at all and enforces otherwise.
 *
 * @param {string} sql
 * @param {string[]} allowedNames
 * @returns {{disallowed: string[], referenced: string[]}}
 */
export function findDisallowedTables(sql, allowedNames) {
  const allowed = new Set(
    (Array.isArray(allowedNames) ? allowedNames : [])
      .map(n => String(n || '').trim().toUpperCase())
      .filter(Boolean)
  )

  const { tables } = extractTableReferences(sql)
  return {
    referenced: tables,
    disallowed: tables.filter(t => !allowed.has(t))
  }
}

/**
 * Whole-identifier, case-insensitive containment test.
 *
 * Needed so a restricted column called `MARGIN` is not matched inside
 * `MARGIN_PCT`, and `COST` is not matched inside `COST_PRICE` — a substring hit
 * would block a query that never touched the restricted column.
 *
 * legacyKnowledgeAdopt.js carries its own copy for prompt text. Kept separate on
 * purpose: this module is deliberately dependency-free so the SQL parsing can be
 * tested on plain strings, with no config or prompt machinery pulled in.
 */
function mentionsIdentifier(haystack, name) {
  if (!haystack || !name) return false
  const hay = String(haystack).toLowerCase()
  const needle = String(name).toLowerCase()
  let idx = hay.indexOf(needle)
  while (idx !== -1) {
    const before = idx === 0 ? '' : hay[idx - 1]
    const after = idx + needle.length >= hay.length ? '' : hay[idx + needle.length]
    if (!_isIdentChar(before) && !_isIdentChar(after)) return true
    idx = hay.indexOf(needle, idx + 1)
  }
  return false
}

function _isIdentChar(ch) {
  return !!ch && /[A-Za-z0-9_]/.test(ch)
}

/**
 * Does the statement select whole rows — `SELECT *`, `SELECT TOP 10 *`,
 * `SELECT DISTINCT *`, `a.*`?
 *
 * This matters because a star pulls EVERY column, including ones the admin
 * switched off or hid from the role, without ever naming them. Name-based
 * checking cannot see that.
 *
 * Matched narrowly, by the forms a star-select actually takes, so the
 * multiplication operator (`qty * price`) is never mistaken for one — and
 * `COUNT(*)` is excluded too, since it exposes no column values.
 */
export function selectsWholeRows(sql) {
  const clean = stripCommentsAndStrings(sql)
  // A star directly after SELECT (optionally past DISTINCT / TOP n [PERCENT]).
  const afterSelect = /\bSELECT\s+(?:DISTINCT\s+)?(?:TOP\s*\(?\s*\d+\s*\)?\s*(?:PERCENT\s+)?)?\*/i
  // Qualified star: alias.* / [alias].*
  const qualified = /(?:\]|\b[A-Za-z_]\w*)\s*\.\s*\*/
  return afterSelect.test(clean) || qualified.test(clean)
}

/**
 * Columns the statement is not allowed to touch.
 *
 * Column checking is far more ambiguous than table checking — unqualified names,
 * aliases, expression aliases, CTE output names — so this is deliberately
 * name-based and conservative rather than a resolver:
 *
 *   • only columns of tables the statement actually references are considered;
 *   • a name that ANY referenced table allows is never flagged, so a restricted
 *     `AMOUNT` on one table cannot block a legitimate `AMOUNT` on another;
 *   • the name must appear as a WHOLE identifier, outside strings and comments.
 *
 * The cost of that bias is a missed catch; the cost of the opposite is blocking
 * a valid query mid-conversation, which is worse.
 *
 * `rules` comes from schemaConfig.buildColumnRules() so this module stays free of
 * config and stays testable on plain objects.
 *
 * @param {string} sql
 * @param {Object} rules - { TABLE_UPPER: { allowed: string[], restricted: [{name, reason}] } }
 * @returns {{disabled: Array, hidden: Array, starExposes: Array}}
 */
export function findDisallowedColumns(sql, rules) {
  const map = (rules && typeof rules === 'object') ? rules : {}
  const { tables: referenced } = extractTableReferences(sql)
  if (referenced.length === 0) return { disabled: [], hidden: [], starExposes: [] }

  // Every column name any referenced table permits. A name in here is never
  // flagged, however it is restricted elsewhere.
  const allowedAnywhere = new Set()
  for (const t of referenced) {
    for (const c of (map[t]?.allowed || [])) allowedAnywhere.add(String(c).toUpperCase())
  }

  const clean = stripCommentsAndStrings(sql)
  const disabled = []
  const hidden = []
  const starExposes = []

  for (const t of referenced) {
    const restricted = map[t]?.restricted || []
    if (restricted.length === 0) continue

    // A star on a table that has ANY restricted column exposes it without naming
    // it, so the name scan below would never see it.
    if (selectsWholeRows(sql)) starExposes.push(t)

    for (const { name, reason } of restricted) {
      const upper = String(name || '').toUpperCase()
      if (!upper || allowedAnywhere.has(upper)) continue
      if (!mentionsIdentifier(clean, name)) continue
      ;(reason === 'hidden' ? hidden : disabled).push({ table: t, column: name })
    }
  }

  return { disabled, hidden, starExposes: [...new Set(starExposes)] }
}

export default {
  stripCommentsAndStrings,
  collectCteNames,
  extractTableReferences,
  getAllowedTableNames,
  findDisallowedTables,
  selectsWholeRows,
  findDisallowedColumns,
}
