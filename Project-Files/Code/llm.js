import llmProvider from './llmProvider.js'
import promptLoader from './promptLoader.js'
import schemaConfig from './schemaConfig.js'
import configStore from './configStore.js'
import { buildQueryPeriodBlock } from './dateResolver.js'
import { getFiscalYearStartMonthForRole, fiscalYearsFor } from './fiscalYear.js'
import { humanizeDateKeyRange, inheritanceEnabled, questionMentionsTime, hasUnparseableDateFilter } from './contextInheritance.js'
import { resolveQuestionDates, buildPinnedCheck } from './datePins.js'
import { ruleOn } from './ruleSwitches.js'
import { checkEntityFidelity, entityGuardEnabled, checkFunctionWordFilter } from './entityFilterGuard.js'
import { anchorApplies, buildAnchor, buildAnchorBlock, anchorEnabled, gatedAnchorFacts, checkScopeCarry } from './followupAnchor.js'
import { RagPipeline } from './rag/index.js'
import { getDiagnosticFormattingPrompt } from './diagnosticPrompts.js'
import { isFeatureEnabled } from './license/license.js'
import { executeQuery } from './db.js'
import { optimizePeriodFormatting } from './sqlPeriodOptimizer.js'
import { stripLeadingNonSql, normalizeSqlPunctuation } from './sqlSanitize.js'
import { buildGlossaryBlock } from './glossary.js'
import { matchNamedDomains } from './domainRouter.js'
import { isStoredName } from './namesIndex.js'

// Generic, tenant-agnostic access-denied message for end users. Deliberately
// omits internal table/view/column names — those are implementation details
// that confuse business users (and read as a data leak). The role-access
// boundary injected into the SQL prompt should make this rare; it stays as a
// security backstop. One constant, reused at every ACCESS_DENIED throw.
const ACCESS_DENIED_USER_MESSAGE = "This question needs data outside the areas your role can access, so I couldn't complete it. I can still answer for the areas you're granted — try narrowing the question to those, or contact your administrator if you need broader access."

/**
 * When a query returns no rows, look up the ACTUAL data coverage of the table(s)
 * it referenced, so the answer can tell the user what data really exists instead
 * of guessing. Best-effort: returns a short hint string, or '' if undeterminable.
 * Never throws (read-only MIN/MAX; failures degrade silently).
 */
async function getEmptyResultDataRangeHint(sql) {
  try {
    if (!sql || typeof sql !== 'string') return ''
    const schema = configStore.getSchema?.() || {}
    const tables = Array.isArray(schema.tables) ? schema.tables : []
    if (!tables.length) return ''
    // Tables referenced in the SQL (FROM / JOIN)
    const refs = new Set()
    const re = /\b(?:from|join)\s+\[?([A-Za-z0-9_]+)\]?/gi
    let m
    while ((m = re.exec(sql)) !== null) refs.add(m[1].toLowerCase())
    // Prefer a fact table that is actually referenced and has a date column.
    const isDateCol = (n) => /datekey|date_key/i.test(n) ? 2 : /date/i.test(n) ? 1 : 0
    let best = null
    for (const t of tables) {
      if (!refs.has(t.name.toLowerCase())) continue
      const cols = (t.columns || []).map(c => c.name).filter(Boolean)
      const dateCol = cols.map(c => ({ c, s: isDateCol(c) })).filter(x => x.s > 0).sort((a, b) => b.s - a.s)[0]
      if (!dateCol) continue
      const score = (t.type === 'fact' ? 10 : 0) + dateCol.s
      if (!best || score > best.score) best = { table: t.name, col: dateCol.c, isKey: dateCol.s === 2, score }
    }
    if (!best) return ''
    const r = await executeQuery(`SELECT MIN(${best.col}) AS mn, MAX(${best.col}) AS mx FROM ${best.table}`)
    const row = Array.isArray(r) ? r[0] : (r?._allResultSets?.[0]?.[0])
    if (!row || row.mx == null) return ''
    // Produce a clean MONTH-YEAR label (no day) — feeding the formatter day-level
    // dates causes "01 December 2025" to render as "01December2025" when bolded
    // (digit-vs-year merge). Month-year only avoids the collision entirely.
    const MONTHS = ['January','February','March','April','May','June','July','August','September','October','November','December']
    const toYM = (v) => {
      if (best.isKey) {
        const s = String(v)
        return { y: parseInt(s.slice(0,4), 10), m: parseInt(s.slice(4,6), 10) }
      }
      const d = new Date(v)
      return { y: d.getFullYear(), m: d.getMonth() + 1 }
    }
    const lbl = ({ y, m }) => `${MONTHS[m - 1]} ${y}`
    const mn = toYM(row.mn), mx = toYM(row.mx)
    const rangeLabel = (mn.y === mx.y && mn.m === mx.m) ? `${lbl(mx)} only` : `${lbl(mn)} to ${lbl(mx)}`
    return `ACTUAL DATA COVERAGE: the available data is "${rangeLabel}" (latest = ${lbl(mx)}). When you mention this coverage, write it EXACTLY as "${rangeLabel}" — use month names with a clear space before the year (e.g. "December 2025"); NEVER write a day directly before a year. State this real coverage and offer the latest available period — do NOT tell the user to "broaden the range" generically.`
  } catch (e) {
    return '' // best-effort; never block the answer
  }
}

// Shared RAG pipeline singleton (lazy-initialized)
let _ragPipeline = null
function getRagPipeline() {
  if (!_ragPipeline) _ragPipeline = new RagPipeline()
  return _ragPipeline
}

// ── Chat response language directive ──
// When the user picks a specific response language (or admin's default is not
// 'auto'), append a 1-line instruction to the user message telling the LLM
// what language to reply in. 'auto' or unknown codes → no directive (LLM picks
// the language naturally based on the question).
const RESPONSE_LANGUAGE_NAMES = {
  en: 'English',
  ar: 'Arabic (العربية)',
  ur: 'Urdu (اردو)',
  fr: 'French (Français)',
  es: 'Spanish (Español)'
}
export function buildResponseLanguageDirective(responseLanguage) {
  if (!responseLanguage || responseLanguage === 'auto') return ''
  const name = RESPONSE_LANGUAGE_NAMES[responseLanguage]
  if (!name) return ''
  // Forceful phrasing — earlier "Reply entirely in X" was being ignored by
  // some models inside long forecast/diagnostic prompts. The MANDATORY +
  // overrides language framing reliably forces compliance.
  return `\n\n🌐 MANDATORY RESPONSE LANGUAGE: Write your ENTIRE response in ${name}. This overrides any English text in the prompt above. Translate every heading, bullet, sentence, and label to ${name}. The only things that stay unchanged are: numbers, dates, currency symbols, brand names, product codes. If you reply in any other language, the response is invalid.`
}

// Resolve the effective response language for a request. Caller-supplied
// override wins; otherwise fall back to the admin's defaultChatLanguage.
export function resolveResponseLanguage(callerOverride) {
  if (typeof callerOverride === 'string' && callerOverride.length > 0) {
    return callerOverride
  }
  try {
    const langs = configStore.getLanguagesConfig?.() || {}
    return langs.defaultChatLanguage || 'auto'
  } catch {
    return 'auto'
  }
}

// Sniff the script of a piece of text to pick a concrete language code.
// We deliberately keep this simple — count letters in each script's Unicode
// range and pick the dominant one. If >25% of letters are non-Latin script
// X, return X. Otherwise default to English. Used so that "auto" mode can
// resolve to a concrete language and the LLM gets an explicit directive
// instead of having to guess from context.
// Arabic script covers main block, supplement, and both presentation forms.
const SCRIPT_RANGES = [
  { code: 'ar', regex: /[؀-ۿݐ-ݿﭐ-﷿ﹰ-﻿]/g },
  // Future scripts can slot in here without touching callers.
  // (Urdu shares the Arabic range, so any code that needs Urdu-specific
  //  detection should look at distinguishing characters separately.)
]
export function detectLanguageFromText(text) {
  if (!text || typeof text !== 'string') return 'en'
  const letters = text.match(/[\p{L}]/gu)
  const total = letters?.length || 0
  if (total < 3) return 'en' // too short to sniff reliably
  for (const { code, regex } of SCRIPT_RANGES) {
    const hits = (text.match(regex) || []).length
    if (hits / total > 0.25) return code
  }
  return 'en'
}

// Final resolver for "what concrete language should the LLM reply in?"
// Resolution order:
//   1. Caller-supplied responseLanguage (specific code like 'ar')
//   2. Admin's defaultChatLanguage from config
//   3. If still 'auto', sniff the question text
//   4. Fall back to English
// Returns a concrete code that buildResponseLanguageDirective will honor.
export function resolveConcreteLanguage(callerOverride, questionText) {
  const candidate = resolveResponseLanguage(callerOverride)
  if (candidate && candidate !== 'auto') return candidate
  return detectLanguageFromText(questionText)
}

/**
 * Escape special regex characters in a string
 */
function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * The business domains worth routing to / suggesting against — i.e. declared
 * domains that have at least one tagged table. Returns the raw domain objects
 * ({ key, label, description }). Empty array when no domains are configured.
 * Single source of truth so the classifier and the suggestion engine agree.
 */
function getLiveDomains() {
  const schema = configStore.getSchema()
  const domains = Array.isArray(schema?.domains) ? schema.domains : []
  const tables = Array.isArray(schema?.tables) ? schema.tables : []
  return domains.filter(d => d?.key && tables.some(t => t.domain === d.key))
}

/**
 * Convert SQL execution errors into user-friendly messages with suggestions
 */
export function wrapSqlError(error) {
  const lowerMessage = (error.message || '').toLowerCase()
  const wrappedError = new Error(error.message)
  wrappedError.originalError = error

  // Check if this is a config error (LLM API key not configured)
  if (error.type === 'CONFIG_ERROR' || lowerMessage.includes('api key not configured') || lowerMessage.includes('llm api key')) {
    wrappedError.type = 'CONFIG_ERROR'
    wrappedError.userMessage = 'LLM API key is not configured. Please ask your administrator to configure the LLM settings in Settings > LLM Configuration.'
    wrappedError.suggestions = [
      'Contact your administrator to configure LLM settings',
      'Check Settings > LLM Configuration page'
    ]
    return wrappedError
  }

  // Check if this is a user-friendly error from LLM provider
  if (error.userMessage) {
    wrappedError.type = error.type || 'LLM_ERROR'
    wrappedError.userMessage = error.userMessage
    wrappedError.suggestions = error.suggestions || []
    wrappedError.exampleQuestions = error.exampleQuestions || []
    return wrappedError
  }

  // GROUP BY errors (column not in aggregate or GROUP BY)
  if (lowerMessage.includes('not contained in either an aggregate function or the group by clause') ||
      lowerMessage.includes('group by') && lowerMessage.includes('invalid')) {
    wrappedError.type = 'SQL_COMPLEXITY'
    wrappedError.userMessage = "That's a complex analysis! Let me help you break it down into simpler questions."
    wrappedError.suggestions = [
      "Try asking for one type of analysis at a time",
      "Start with basic totals or rankings, then add comparisons in follow-up questions",
      "Reduce the number of metrics (e.g., ask for just growth rates OR rankings, not both)"
    ]
    wrappedError.exampleQuestions = [
      "Show me the top 20 distributors by total sales in the last 60 months",
      "What's the monthly sales trend for the last 12 months?",
      "Which distributors have the highest year-over-year growth?"
    ]
    return wrappedError
  }

  // Syntax errors
  if (lowerMessage.includes('syntax error') ||
      lowerMessage.includes('incorrect syntax') ||
      lowerMessage.includes('unexpected token')) {
    wrappedError.type = 'SQL_SYNTAX'
    wrappedError.userMessage = "I had trouble understanding that request. Could you try rephrasing it?"
    wrappedError.suggestions = [
      "Use simpler language to describe what you want",
      "Be specific about the time period (e.g., 'last 6 months' instead of 'recently')",
      "Ask for one thing at a time"
    ]
    wrappedError.exampleQuestions = [
      "Show me total sales by distributor for the last quarter",
      "What were the top 10 products by revenue last month?",
      "Compare this month's sales to last month"
    ]
    return wrappedError
  }

  // Table not found errors
  if (lowerMessage.includes('invalid object name') ||
      lowerMessage.includes('object name') && lowerMessage.includes("'")) {
    wrappedError.type = 'SQL_TABLE_NOT_FOUND'
    wrappedError.userMessage = "I couldn't find the data table you're asking about. The table might not exist in the database or might have a different name."
    wrappedError.suggestions = [
      "Try asking about data using common business terms like 'sales', 'distributors', 'products'",
      "Check if the table exists in the database schema",
      "Contact your administrator to verify available data tables"
    ]
    wrappedError.exampleQuestions = [
      "What are the total sales this year?",
      "Show me the top distributors",
      "Which products sold the most?"
    ]
    return wrappedError
  }

  // Column not found errors
  if (lowerMessage.includes('invalid column name') ||
      lowerMessage.includes('column') && lowerMessage.includes('not found') ||
      lowerMessage.includes('unknown column')) {
    wrappedError.type = 'SQL_COLUMN'
    wrappedError.userMessage = "I couldn't find some of the data you're looking for. Try a different approach."
    wrappedError.suggestions = [
      "Use more common business terms like 'sales', 'revenue', 'orders'",
      "Check if you're asking about data that exists in the system",
      "Try asking about distributors, products, or time-based sales data"
    ]
    wrappedError.exampleQuestions = [
      "What are the total sales this year?",
      "Show me the top distributors by order count",
      "Which products sold the most last quarter?"
    ]
    return wrappedError
  }

  // Timeout errors
  if (lowerMessage.includes('timeout') ||
      lowerMessage.includes('timed out') ||
      lowerMessage.includes('execution time')) {
    wrappedError.type = 'SQL_TIMEOUT'
    wrappedError.userMessage = "That query is taking too long. Let's try a simpler analysis."
    wrappedError.suggestions = [
      "Reduce the time period (e.g., 6 months instead of 60 months)",
      "Ask for fewer distributors/products (e.g., top 10 instead of top 40)",
      "Request one metric at a time instead of multiple calculations"
    ]
    wrappedError.exampleQuestions = [
      "Show me the top 10 distributors by sales this quarter",
      "What's the sales trend for the last 6 months?",
      "Which products had the highest growth last month?"
    ]
    return wrappedError
  }

  // Conversion/type errors
  if (lowerMessage.includes('conversion failed') ||
      lowerMessage.includes('cannot convert') ||
      lowerMessage.includes('type mismatch')) {
    wrappedError.type = 'SQL_TYPE'
    wrappedError.userMessage = "There was a data type issue. Let me help you rephrase your question."
    wrappedError.suggestions = [
      "Be specific about dates (e.g., 'January 2024' instead of 'start of year')",
      "Use clear numeric references (e.g., 'top 10' instead of 'top few')"
    ]
    wrappedError.exampleQuestions = [
      "Show me sales for January 2024",
      "What were the top 10 products last month?",
      "Compare Q1 to Q2 sales"
    ]
    return wrappedError
  }

  // Incomplete SQL (from our validation)
  if (lowerMessage.includes('incomplete') ||
      lowerMessage.includes('cut off') ||
      lowerMessage.includes('appears to be incomplete')) {
    wrappedError.type = 'SQL_INCOMPLETE'
    wrappedError.userMessage = "That's a very complex request! Let's break it down into smaller parts."
    wrappedError.suggestions = [
      "Ask for basic totals or rankings first",
      "Then ask for trends or growth rates separately",
      "Finally, ask for comparisons in a follow-up question"
    ]
    wrappedError.exampleQuestions = [
      "Show me the top 20 distributors by total sales",
      "What's the month-by-month trend for the top 5 distributors?",
      "Which distributors have the highest quarter-over-quarter growth?"
    ]
    return wrappedError
  }

  // Generic/other errors - still provide helpful suggestions
  // Log the actual error for debugging
  console.error(`⚠️ [wrapSqlError] Unmatched error pattern. Error message: "${error.message}"`)
  console.error(`⚠️ [wrapSqlError] Error type: ${error.constructor.name}`)
  if (error.stack) {
    console.error(`⚠️ [wrapSqlError] Error stack:`, error.stack.substring(0, 500))
  }
  
  wrappedError.type = 'SQL_GENERAL'
  // Include actual error message in user message for debugging (will be visible in logs)
  wrappedError.userMessage = `I ran into an issue processing that request: ${error.message}. Here are some alternative questions you can try.`
  wrappedError.suggestions = [
    "Try simplifying your question",
    "Focus on one metric or analysis at a time",
    "Be specific about the time period you're interested in"
  ]
  wrappedError.exampleQuestions = [
    "Show me the top 10 distributors by sales this year",
    "What's the total sales for the last quarter?",
    "Which products are selling the most?"
  ]

  return wrappedError
}

/**
 * Generate follow-up question suggestions based on the current question and results
 */
/**
 * Generate fallback suggestions based on question keywords
 */
/**
 * Check if a suggestion is too similar to the current question.
 * Uses keyword overlap — if 60%+ of suggestion words appear in the question, skip it.
 */
function isSimilarToQuestion(suggestion, question) {
  const stopWords = new Set(['the', 'a', 'an', 'is', 'are', 'was', 'were', 'me', 'my', 'i', 'for', 'of', 'in', 'to', 'by', 'with', 'these', 'this', 'that', 'those', 'show', 'what', 'which', 'how', 'do', 'does', 'did'])
  const normalize = (s) => s.toLowerCase().replace(/[?!.,]/g, '').split(/\s+/).filter(w => w.length > 1 && !stopWords.has(w))
  const qWords = new Set(normalize(question))
  const sWords = normalize(suggestion)
  if (sWords.length === 0) return false
  const overlap = sWords.filter(w => qWords.has(w)).length
  return (overlap / sWords.length) >= 0.6
}

// Generic top-up pool — used to guarantee a minimum of 3 suggestions when the
// LLM/fallback returns fewer. All entries are dimension-agnostic and free of
// any DB-specific identifiers, names, codes, or column tokens.
const GENERIC_SUGGESTIONS = [
  "Break this down by category",
  "Show the top items by share of total",
  "Compare with the previous period",
  "Which segment contributes the most?",
  "Show this as a percentage of total",
  "What are the bottom performers?",
  "Group these results by region"
]

// Detects whether a candidate suggestion leaks DB-specific content
// (raw IDs, sample row values, or schema column tokens). Returns true if the
// suggestion is safe (generic) and should be kept.
function isGenericSuggestion(suggestion, columns = [], sampleRows = [], allowedWords = [], askedQuestion = '') {
  if (typeof suggestion !== 'string') return false
  const s = suggestion.trim()
  if (!s) return false

  // Words the person themselves just typed are not leaked data. They asked
  // about CupKake; offering them another CupKake question tells them nothing
  // they did not already know, and refusing to is how this feature died on
  // exactly the conversations where a follow-up is worth most.
  const askedWords = new Set(
    String(askedQuestion || '').toLowerCase().match(/[a-z0-9]{3,}/g) || []
  )

  // The real column names of the result, which ARE schema and must not be
  // echoed back. Checked by name rather than by shape, so a brand that happens
  // to be CamelCase is not mistaken for an identifier.
  const columnWords = new Set(
    (columns || []).flatMap(c => String(c || '').toLowerCase().split(/[^a-z0-9]+/)).filter(w => w.length >= 3)
  )

  // Mask out allowed domain words (keys/labels) before the leak checks below.
  // A domain name in a suggestion is a routing hint, not leaked data — it must
  // not trip the schema-token / sample-value / column-name rules.
  let masked = s
  for (const w of (allowedWords || [])) {
    if (!w || typeof w !== 'string' || w.length < 2) continue
    masked = masked.replace(new RegExp(`\\b${escapeRegex(w)}\\b`, 'gi'), ' ')
  }

  // 1. Reject long digit runs — they look like IDs, codes or account numbers.
  //
  //    A YEAR is not one of those, and refusing it killed this feature on
  //    exactly the questions it serves best. Ask about a period — "jan-26 to
  //    june-26" — and every sensible follow-up names a month and a year; the
  //    log has "produced 3, 0 survived" on precisely that question, so the
  //    user was offered nothing. A 4-digit run near the present is read as a
  //    year and allowed; a longer run, or a 4-digit number far from now, is
  //    still refused, which keeps account codes and date keys (8 digits) out.
  //    The window is measured from the clock, so it never goes stale and no
  //    year is written down anywhere.
  const _thisYear = new Date().getFullYear()
  for (const run of (masked.match(/\d{4,}/g) || [])) {
    if (run.length !== 4) return false
    const n = Number(run)
    if (n < _thisYear - 10 || n > _thisYear + 2) return false
  }

  // 2. Reject schema identifiers echoed back at the user.
  //
  //    This used to reject any CamelCase word on sight, which in this business
  //    means every product: CupKake, BakeTime, DingDong. A conversation about
  //    CupKake therefore lost every suggestion that mentioned it — the QA log
  //    has "produced 4, 0 survived". Column names here are ALL-CAPS or
  //    snake_case (PRODUCT_NAME, NET_AMOUNT, DISTRIBUTOR_NAME), so those
  //    shapes are still refused; a CamelCase word is refused only when it
  //    actually names one of this result's columns.
  const identifierRe = /\b([a-z]+_[a-z_]+|[A-Z]{3,}[A-Za-z_]*)\b/
  if (identifierRe.test(masked)) return false

  const camelWords = masked.match(/\b[A-Z][a-z]+(?:[A-Z][a-z]+)+\b/g) || []
  for (const word of camelWords) {
    const lower = word.toLowerCase()
    if (columnWords.has(lower)) return false      // a real column name
    if (askedWords.has(lower)) continue           // the person's own word
  }

  // 3. Reject suggestions that contain literal values lifted from the sample
  //    data (string cells of length >= 3). Numeric cells are intentionally
  //    skipped — the digit-run rule above already handles them.
  //
  //    A value the person named in their own question is exempt: it came FROM
  //    them, so handing it back is not a disclosure.
  for (const row of (sampleRows || [])) {
    if (!row || typeof row !== 'object') continue
    for (const v of Object.values(row)) {
      if (typeof v !== 'string') continue
      const val = v.trim()
      if (val.length < 3) continue
      if (val.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).every(w => askedWords.has(w))) continue
      if (masked.toLowerCase().includes(val.toLowerCase())) return false
    }
  }

  // 4. Reject suggestions that echo a SCHEMA identifier back at the user —
  //    keeps the language plain English instead of schema-flavoured.
  //
  //    Only identifiers. This used to refuse any column name on sight, but
  //    most of the names in a result are aliases the generated statement
  //    invented for the reader: Domain, Period, Sales. Refusing those threw
  //    away ordinary English — "compare this with the previous period" died on
  //    the word "period" — and on a month-by-month answer that left the user
  //    with no follow-ups at all. A name is treated as an identifier when it
  //    is shaped like one (snake_case, or an unbroken run of capitals), which
  //    is how real column names in a warehouse are written and how a
  //    human-readable alias never is.
  for (const col of (columns || [])) {
    if (!col || typeof col !== 'string' || col.length < 3) continue
    const looksLikeIdentifier = col.includes('_') || /^[A-Z0-9]{3,}$/.test(col)
    if (!looksLikeIdentifier) continue
    const re = new RegExp(`\\b${escapeRegex(col)}\\b`, 'i')
    if (re.test(masked)) return false
  }

  return true
}

// Ensure exactly N (default 3) sanitized suggestions by topping up from the
// pattern-based fallback first, then a final generic pool. De-duplicates
// case-insensitively while preserving original order.
// Localized templates for the deterministic pattern/timeout fallback so the
// padded suggestions don't look out-of-place next to LLM output. Keep these
// in sync with the GENERIC_SUGGESTIONS list below.
const FALLBACK_TEMPLATES = {
  en: {
    topPerformers: (label) => `What are the top performers in ${label}?`,
    compareAll: 'Compare total sales across all domains',
    biggestContributor: 'Which domain contributed the most overall?'
  },
  ar: {
    topPerformers: (label) => `من هم أفضل المؤدّين في ${label}؟`,
    compareAll: 'قارن إجمالي المبيعات بين جميع القطاعات',
    biggestContributor: 'أي قطاع ساهم بأكبر قدر إجمالًا؟'
  }
}

function padSuggestions(list, question, data, target = 3, liveDomains = [], language = null) {
  const seen = new Set()
  const out = []
  const push = (s) => {
    if (typeof s !== 'string') return
    const key = s.trim().toLowerCase()
    if (!key || seen.has(key)) return
    seen.add(key)
    out.push(s.trim())
  }
  for (const s of (list || [])) push(s)
  if (out.length >= target) return out.slice(0, target)

  // Pad from the pattern fallback (domain-aware when liveDomains is supplied,
  // language-aware so the topped-up entries match the LLM output).
  try {
    const fb = generateFallbackSuggestions(question, data, liveDomains, language) || []
    for (const s of fb) {
      if (out.length >= target) break
      push(s)
    }
  } catch { /* ignore */ }

  // Final safety net: hard-coded generic suggestions. Only used as a last
  // resort and only in English mode — adding mixed-language English padding
  // when the user asked for Arabic was the bug being fixed here.
  if (!language || language === 'en' || language === 'auto') {
    for (const s of GENERIC_SUGGESTIONS) {
      if (out.length >= target) break
      push(s)
    }
  }
  return out.slice(0, target)
}

function generateFallbackSuggestions(question, data, liveDomains = [], language = null) {
  const lang = (language && FALLBACK_TEMPLATES[language]) ? language : 'en'
  const tpl = FALLBACK_TEMPLATES[lang]

  // Multi-domain install → deterministic spread so even the timeout fallback
  // keeps the per-domain + overall shape (one question per domain + overall).
  if (Array.isArray(liveDomains) && liveDomains.length >= 2) {
    const out = []
    for (const d of liveDomains) {
      // Drop a trailing parenthetical so "Nova Foods (FMCG)" reads cleanly
      const label = String(d?.label || d?.key || '').replace(/\s*\([^)]*\)\s*/g, ' ').trim()
      if (label) out.push(tpl.topPerformers(label))
    }
    out.push(tpl.compareAll)
    out.push(tpl.biggestContributor)
    return [...new Set(out)].filter(s => !isSimilarToQuestion(s, question))
  }

  const lq = question.toLowerCase()
  const columns = (data && data.length > 0) ? Object.keys(data[0]).map(c => c.toLowerCase()) : []

  // Detect entities in question and columns for smarter suggestions
  const hasSales = lq.includes('sales') || lq.includes('revenue') || lq.includes('amount') || columns.some(c => c.includes('sales') || c.includes('revenue') || c.includes('amount'))
  const hasDistributor = lq.includes('distributor') || columns.some(c => c.includes('distributor') || c.includes('customer'))
  const hasProduct = lq.includes('product') || lq.includes('sku') || columns.some(c => c.includes('product') || c.includes('sku') || c.includes('item'))
  const hasTime = lq.includes('month') || lq.includes('year') || lq.includes('quarter') || lq.includes('trend') || columns.some(c => c.includes('date') || c.includes('month') || c.includes('year'))
  const hasTop = lq.includes('top') || lq.includes('best') || lq.includes('highest') || lq.includes('most')
  const hasRegion = columns.some(c => c.includes('region') || c.includes('area') || c.includes('territory') || c.includes('city'))
  const hasGrowth = lq.includes('growth') || lq.includes('trend') || lq.includes('change') || lq.includes('increase') || lq.includes('decrease')
  const hasCompare = lq.includes('compare') || lq.includes('vs') || lq.includes('versus') || lq.includes('period')

  // Build a large pool of contextual candidates, then filter & pick best 3
  const candidates = []

  if (hasSales && hasDistributor && hasProduct) {
    // User asked about products + distributors + sales — suggest deeper dives
    candidates.push("Show me the monthly trend for these product-distributor combinations")
    candidates.push("Which region has the highest sales for these products?")
    candidates.push("Compare this with the same period last year")
    candidates.push("What is the growth rate for each product?")
    candidates.push("Predict sales for the next 3 months")
    candidates.push("Which product category is growing the fastest?")
  } else if (hasSales && hasDistributor) {
    candidates.push("Show me monthly sales trend for these distributors")
    candidates.push("Which products drive the most sales for these distributors?")
    candidates.push("Compare this with the same period last year")
    candidates.push("What is the growth rate for each distributor?")
    candidates.push("Which region do these distributors cover?")
    candidates.push("Show me the bottom 10 distributors for comparison")
  } else if (hasSales && hasProduct) {
    candidates.push("Which distributors sell the most of these products?")
    candidates.push("Show the monthly trend for top products")
    candidates.push("Compare product performance across regions")
    candidates.push("What is the growth rate for each product?")
    candidates.push("Which product category has declined the most?")
    candidates.push("Predict product sales for the next 3 months")
  }

  if (hasSales && hasTime) {
    candidates.push("Which distributors contributed most to this trend?")
    candidates.push("Break this down by product category")
    candidates.push("Predict sales for the next 3 months")
    candidates.push("What caused the biggest changes in this period?")
  }

  if (hasSales && !hasTime) {
    candidates.push("Show me the month-over-month sales trend")
    candidates.push("Compare with the previous period")
  }
  if (hasSales && !hasDistributor) {
    candidates.push("Which distributors contributed the most?")
  }
  if (hasSales && !hasProduct) {
    candidates.push("Break this down by product")
  }
  if (hasSales && hasGrowth) {
    candidates.push("Which items had negative growth?")
    candidates.push("Show me the top gainers and losers")
  }
  if (hasSales && hasCompare) {
    candidates.push("Show the percentage change for each item")
    candidates.push("Which category improved the most?")
  }

  if (hasDistributor && !hasSales) {
    candidates.push("Show me distributor-wise sales breakdown")
    candidates.push("Which products are most popular with these distributors?")
    candidates.push("Compare distributor performance over time")
  }
  if (hasProduct && !hasSales) {
    candidates.push("Show me top selling products by quantity")
    candidates.push("Which product categories have the highest revenue?")
    if (hasRegion) candidates.push("Compare product performance across regions")
    else candidates.push("Show the monthly trend for these products")
  }
  if (hasTop) {
    candidates.push("What are the trends for these top performers?")
    candidates.push("Compare with bottom performers")
  }
  if (hasTime && !hasSales) {
    candidates.push("Show me the trend for the last 6 months")
    candidates.push("Which month had the best performance?")
  }
  if (hasRegion) {
    candidates.push("Which region is performing the best?")
    candidates.push("Compare performance across all regions")
  }

  // Finance / accounting / trial-balance domain detection.
  // Trial balance is a SNAPSHOT (no time column), so don't suggest trends/predictions for it.
  // GUARD: only treat as finance if the data does NOT clearly look like sales/CRM data —
  // this prevents FMCG/textile sales scenarios from being mis-classified as finance just
  // because a column happens to be named "Amount" or "Revenue".
  const hasFinanceColumns = columns.some(c =>
    /openingbalance|closingbalance|trialbalance|^debit$|^credit$|equity|liabilit|ledger/i.test(c)
  )
  const hasFinanceQuestion = /balance|liabilit|equity|profit|loss|ratio|debit|credit|ledger|trial|head|subhead/i.test(lq)
  const looksLikeSalesData = hasSales || hasDistributor || hasProduct
  const isFinanceDomain = !looksLikeSalesData && (hasFinanceColumns || hasFinanceQuestion)

  const hasOpening = columns.some(c => /opening/i.test(c))
  const hasClosing = columns.some(c => /closing/i.test(c))
  const hasHeadCol = columns.some(c => c === 'head' || c === 'subhead' || c === 'category')

  if (isFinanceDomain) {
    if (lq.includes('ratio') || columns.some(c => /ratio/i.test(c))) {
      candidates.push("Show me the Debt-to-Equity ratio")
      candidates.push("What is the Working Capital position?")
      candidates.push("Which accounts contribute most to current liabilities?")
    }
    if (hasOpening && hasClosing) {
      candidates.push("Which accounts had the largest balance movement?")
      candidates.push("Show me accounts where closing balance differs most from opening")
    }
    if (lq.includes('asset')) {
      candidates.push("What is the breakdown of assets by Sub-Head?")
      candidates.push("Show me the largest asset accounts")
      candidates.push("Compare current vs fixed assets")
    }
    if (lq.includes('liabilit')) {
      candidates.push("What is the breakdown of liabilities by Sub-Head?")
      candidates.push("Compare current vs long-term liabilities")
    }
    if (lq.includes('expense') || lq.includes('cogs')) {
      candidates.push("Show me the top 10 expense accounts")
      candidates.push("Break expenses down by Sub-Head")
    }
    if (lq.includes('revenue') || lq.includes('income')) {
      candidates.push("Show me the breakdown of revenue accounts")
      candidates.push("Compare revenue vs total expenses")
    }
    if (hasHeadCol || lq.includes('head')) {
      candidates.push("Break this down by Sub-Head")
      candidates.push("Show me the top 5 accounts under this group")
    }
    candidates.push("Show me the breakdown by Category (BS vs P&L)")
    candidates.push("What are the largest accounts in this view?")
    candidates.push("Show this as a percentage of total")
  } else {
    // Non-finance domain (sales/CRM/etc.) — universal time-series fallbacks are appropriate
    candidates.push("Predict the next 3 months")
    candidates.push("Show me the trend over time")
    candidates.push("Compare with the previous period")
  }
  // Always-safe candidate (works for any tabular result)
  candidates.push("Break this down by category")

  // Filter: remove suggestions that are too similar to the current question
  const filtered = candidates.filter(s => !isSimilarToQuestion(s, question))

  // Deduplicate
  const unique = [...new Set(filtered)]

  return unique.slice(0, 3)
}

/**
 * Generate follow-up suggestions using LLM for contextual, intelligent recommendations.
 * Falls back to pattern-based suggestions if LLM fails or is too slow.
 *
 * @param {string} question - The user's original question
 * @param {Array} sqlResult - The SQL query result data (rows)
 * @param {string} [answerText] - The narrative answer text generated by the LLM
 * @param {string} [sqlQuery] - The SQL query that was executed
 */
export async function generateFollowUpSuggestions(question, sqlResult, answerText = '', sqlQuery = '', currentDomains = null, responseLanguage = null, allowedDomains = []) {
  // Sample rows are kept locally for the post-filter sanitizer (so we can
  // strip suggestions that leak literal cell values), but they are NOT sent
  // to the LLM — that is the most reliable way to stop value leakage.
  const columns = (sqlResult && sqlResult.length > 0) ? Object.keys(sqlResult[0]) : []
  const rowCount = sqlResult?.length || 0
  const sampleRows = (sqlResult || []).slice(0, 5).map(row => {
    const compact = {}
    for (const [k, v] of Object.entries(row)) {
      compact[k] = v
    }
    return compact
  })

  // Multi-domain installs get a SPREAD of suggestions: one per business domain
  // (named, so the click routes to the right dataset) plus at least one overall
  // cross-domain question. Single/zero-domain installs keep the original
  // 3-generic behaviour untouched.
  // Domain binding: a role restricted to specific domains must only ever be
  // suggested questions from THOSE domains. Empty allowedDomains = unrestricted
  // -> all live domains (unchanged behaviour). A role left with a single allowed
  // domain falls through to the single-domain 3-generic path below — so a
  // Silkora-only user never sees a Nova Foods (or cross-domain) suggestion.
  let liveDomains = getLiveDomains()
  if (Array.isArray(allowedDomains) && allowedDomains.length > 0) {
    liveDomains = liveDomains.filter(d => allowedDomains.includes(d.key))
  }
  // Callers pass either ['fmcg'] (classifier keys) or [{key,label}] (resolved)
  const _currentKeys = (Array.isArray(currentDomains) ? currentDomains : [])
    .map(d => (typeof d === 'string' ? d : d?.key)).filter(Boolean)

  // Spread across companies only when the ANSWER was about several of them.
  //
  // This used to key off how many domains the INSTALL has, so a Nova Foods
  // forecast came back with "what are the average defect rates for Silkora
  // stores" — a different company, a different business, and nothing the
  // person was thinking about. Someone mid-thought wants to go deeper, not to
  // be handed a tour of the group.
  const answerDomains = _currentKeys.length > 0
    ? liveDomains.filter(d => _currentKeys.includes(d.key))
    : liveDomains
  const spreadDomains = answerDomains.length > 0 ? answerDomains : liveDomains

  const isMultiDomain = spreadDomains.length >= 2
  const target = isMultiDomain ? Math.max(spreadDomains.length + 1, 4) : 3
  // Words the sanitizer must NOT treat as leaked data — domain keys + label
  // words are routing hints, not sensitive values. Split on any non-alphanumeric
  // so e.g. "Nova Foods (FMCG)" yields nova/Foods/FMCG cleanly.
  const allowedDomainWords = isMultiDomain
    ? [...new Set(liveDomains.flatMap(d => [d.key, ...String(d.label || '').split(/[^A-Za-z0-9]+/)])
        .map(w => String(w || '').trim()).filter(w => w.length >= 2))]
    : []
  const currentDomainKeys = _currentKeys

  // JSON-safe language directive: declared outside `try` so the catch block's
  // fallback can read `_effSugLang` too. Standard buildResponseLanguageDirective
  // uses emojis + prose which can confuse the strict-JSON output. For
  // suggestions we need each STRING inside the array translated, but the array
  // structure and proper-noun domain labels must remain untouched.
  const _effSugLang = resolveResponseLanguage(responseLanguage)
  const _sugLangName = (_effSugLang && _effSugLang !== 'auto') ? RESPONSE_LANGUAGE_NAMES[_effSugLang] : null
  const _sugLangDirective = _sugLangName
    ? `\n\nLANGUAGE: Write every suggestion in ${_sugLangName}. Keep brand/company/domain names and product codes unchanged (e.g. "Nova Foods:" stays in English). Still output strictly a JSON array of strings — no prose, no markdown, no code fences.`
    : ''

  try {
    // Truncate answer to ~500 chars to save tokens
    const answerSummary = answerText ? answerText.slice(0, 500) : ''

    let systemPrompt, userPrompt
    if (isMultiDomain) {
      const domainLines = spreadDomains
        .map(d => `  - "${d.key}" (${String(d.label || d.key).trim()})${d.description ? ': ' + String(d.description).trim() : ''}`)
        .join('\n')
      const overallCount = target - spreadDomains.length
      const currentCtx = currentDomainKeys.length
        ? `\nThe answer the user just saw was about: ${currentDomainKeys.join(', ')}. That domain's question can drill deeper into what they just saw; the others are fresh explorations.\n`
        : ''
      systemPrompt = `Suggest exactly ${target} follow-up questions for a multi-company business intelligence assistant.

The answer the user just read covered ${spreadDomains.length} business domain(s):
${domainLines}
${currentCtx}
Stay inside these domains. A question about a company the user was NOT just
reading about is a distraction, not a follow-up.

REQUIRED SPREAD — your ${target} questions MUST be:
- ONE question for EACH of the ${spreadDomains.length} domains listed above. Name that domain in the question (use its label) so the system routes it to the right dataset.
- ${overallCount} question${overallCount === 1 ? '' : 's'} that span ALL domains together — an overall / combined / cross-company comparison (e.g. "Compare total revenue across all companies").
- List the per-domain questions first, the overall question(s) last.

Rules:
- Different from the original question
- Specific, self-contained, under 16 words each
- You MUST name the relevant business domain in each domain-specific question — that is a REQUIRED routing hint, NOT a forbidden "brand name"
- STRICTLY FORBIDDEN from the data: specific product / customer / distributor / store / account names, IDs, codes, SKUs, any 4+ digit numbers, database column names, specific monetary amounts, specific years (say "previous period" instead)
- Do NOT suggest time-based questions (trends, predictions) unless the data has a date/time column
- WRITING QUALITY: proper English, a single space between every pair of words, never concatenate words
- Output format: a JSON array of exactly ${target} strings. Nothing else. No markdown, no code fences, no prose.`

      userPrompt = `User's original question: "${question}"
Row count: ${rowCount}
${answerSummary ? `Brief context (paraphrase only — copy no names, codes, or values from this): ${answerSummary}` : ''}

Suggest exactly ${target} follow-up questions in the required spread (per-domain first, overall last):${_sugLangDirective}`
    } else {
      systemPrompt = `Suggest exactly 3 follow-up questions a user might ask next, based on their original question and the answer they received.

Rules:
- Different from the original question
- Specific, self-contained, under 15 words each
- Phrase suggestions in plain natural English using GENERIC category words (e.g. "products", "customers", "regions", "categories", "segments")
- STRICTLY FORBIDDEN to include any of the following from the data:
  * Specific product names, customer names, brand names, account names, or distributor names
  * Any IDs, codes, SKUs, account numbers, or any 4+ digit numbers
  * Database column names — write "net sales" not "TotalNetSales", write "product code" not "ProductCode"
  * Specific monetary amounts or literal values copied from the answer
  * Specific years (use phrasing like "previous period" or "last quarter" instead)
- Do NOT suggest time-based questions (trends, predictions, last quarter) unless the data has a date/time column
- WRITING QUALITY: Use proper English with a single space between every pair of words. Never concatenate words (write "what were" NOT "whatwere", write "have the" NOT "havethe", write "of the" NOT "ofthe"). Each question must read as natural, well-spaced English.
- Output format: a JSON array of 3 strings. Nothing else. No markdown, no code fences, no prose.`

      userPrompt = `User's question: "${question}"
Row count: ${rowCount}
${answerSummary ? `Brief context (do NOT copy any names, codes, or values from this — paraphrase only): ${answerSummary}` : ''}

Suggest 3 generic follow-up questions:${_sugLangDirective}`
    }

    // Race: LLM call with 8s timeout vs fallback
    const llmPromise = llmProvider.chat(
      [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt }
      ],
      // reasoningEffort low, deliberately. This model spends hidden thinking
      // tokens INSIDE maxTokens, and the QA log caught it spending all 1,200 of
      // them and returning an empty string — "[Suggestions] Raw LLM response
      // (could not parse): """ — so the user silently got the pattern
      // fallback instead. Writing five follow-up questions needs no deep
      // reasoning; it needs room to write them.
      { task: 'conversational', temperature: 0.3, maxTokens: isMultiDomain ? 1600 : 800, reasoningEffort: 'low' }
    ).then(result => {
      const raw = (result.content || '').trim()

      // Try multiple parse strategies: model often wraps JSON in code fences,
      // returns numbered/bulleted lists, or prefixes prose like "Here are 3 follow-ups:".
      const tryParseArray = (text) => {
        // Strip markdown code fences first
        let t = text.replace(/```(?:json)?\s*/gi, '').replace(/```/g, '').trim()
        // 1) Try the largest [...] block as JSON
        const jsonMatch = t.match(/\[[\s\S]*\]/)
        if (jsonMatch) {
          try {
            const arr = JSON.parse(jsonMatch[0])
            if (Array.isArray(arr) && arr.length > 0) return arr.map(String)
          } catch { /* fall through */ }
        }
        // 2) Numbered list: "1. ...\n2. ...\n3. ..."  /  "1) ..."  /  "- ..."  /  "* ..."
        const lines = t.split('\n').map(l => l.trim()).filter(Boolean)
        const items = []
        for (const line of lines) {
          const m = line.match(/^(?:\d+[.)]|[-*•])\s*(.+?)\s*$/)
          if (m) {
            // Strip surrounding quotes the model sometimes adds
            items.push(m[1].replace(/^["'`](.+)["'`]$/, '$1'))
          }
        }
        if (items.length > 0) return items
        // 3) Plain newline-separated questions (each ends with ?)
        const questions = lines.filter(l => l.endsWith('?'))
        if (questions.length > 0) return questions
        return null
      }

      const parsed = tryParseArray(raw)
      if (!parsed) {
        console.warn('[Suggestions] Raw LLM response (could not parse):', JSON.stringify(raw.slice(0, 600)))
        throw new Error('Could not parse suggestions from LLM response')
      }

      // Filter: must be reasonable strings, not similar to original, and
      // must be free of any DB-specific identifiers/values/column names.
      const filtered = parsed
        .filter(s => typeof s === 'string' && s.length > 5 && s.length < 200)
        .filter(s => !isSimilarToQuestion(s, question))
        .filter(s => isGenericSuggestion(s, columns, sampleRows, allowedDomainWords, question))
      console.log(`[Suggestions] ✅ LLM produced ${parsed.length}, ${filtered.length} survived sanitization (target ${target}${isMultiDomain ? ', multi-domain' : ''})`)
      // Always return at least `target` — top up from pattern/generic pool if needed.
      // Pass `_effSugLang` so fallback fillers match the LLM output language
      // (prevents the mixed 3-Arabic-1-English suggestions bug).
      return padSuggestions(filtered, question, sqlResult, target, liveDomains, _effSugLang)
    })

    const timeoutPromise = new Promise((_, reject) =>
      setTimeout(() => reject(new Error('LLM suggestion timeout')), 8000)
    )

    const suggestions = await Promise.race([llmPromise, timeoutPromise])
    return suggestions

  } catch (error) {
    console.log(`[Suggestions] ⚠️ LLM failed (${error.message}), using pattern fallback`)
    return padSuggestions(generateFallbackSuggestions(question, sqlResult, liveDomains, _effSugLang), question, sqlResult, target, liveDomains, _effSugLang)
  }
}

// Patterns for detecting conversational messages
const GREETING_PATTERNS = [
  // \b after each greeting prevents partial matches like "Hi" matching "Hills" or "hey" matching "heyday"
  /^(hi|hello|hey|good\s*(morning|afternoon|evening)|greetings)\b/i,
  /^(thanks|thank\s*you|thx)\b/i,
  /^(bye|goodbye|see\s*you|take\s*care)\b/i,
  /^(how\s*are\s*you|what'*s\s*up)\b/i
]

const WHO_ARE_YOU_PATTERNS = [
  /who\s*(are|r)\s*you/i,
  /what\s*(are|r)\s*you/i,
  /tell\s*me\s*about\s*(yourself|you)/i,
  /introduce\s*yourself/i
]

const HELP_PATTERNS = [
  /what\s*can\s*you\s*do/i,
  /how\s*can\s*you\s*help/i,
  /what\s*(are|r)\s*your\s*capabilities/i,
  /help\s*me/i,
  /show\s*me\s*what\s*you\s*can/i,
  /can\s*you\s*do\s*(prediction|forecast|forecasting|analytics|analysis|trend)/i,
  /do\s*you\s*(support|have|do)\s*(prediction|forecast|forecasting|analytics)/i,
  /are\s*you\s*able\s*to\s*(predict|forecast)/i
]

// Patterns for detecting forecast/prediction questions
const FORECAST_PATTERNS = [
  /\b(predict|forecast|project|estimate)\b.*\b(next|future|coming|upcoming)\b/i,
  /\bwhat\s+will\b.*\b(be|look)\b/i,
  /\bnext\s+(month|quarter|year|week|6\s+months|three\s+months|12\s+months)\b/i,
  /\bforecast\b/i,
  /\bproject(ion|ed)?\s+(for|of|next)\b/i,
  /\bestimate\s+(future|next|upcoming)\b/i,
  /\bexpect(ed)?\s+(sales|revenue|growth|orders|demand)\b/i,
  /\bfuture\s+(sales|revenue|growth|orders|demand|performance|trend)\b/i,
  /\b(predict|forecast)\s+\w*\s*(sales|revenue|growth|orders|demand|amount|quantity|units|performance)\b/i,
  /\b(predict|forecast)\b.*\b(sales|revenue|growth|orders|demand|amount|quantity|units)\b/i,
  /\bperform\b.*\b(in\s+)?(20\d{2}|next|future|coming)\b/i,
  /\b(how\s+(will|would|might|could))\b.*\b(perform|do|sell|grow)\b/i,
  /\b(prediction|forecast)\s+(for|of|about)\b/i,
  /\bin\s+(20\d{2})\b.*\b(predict|forecast|sales|revenue|perform)\b/i,
  /\b(predict|forecast)\b.*\b(in\s+)?(20\d{2})\b/i,
]

// Patterns for detecting "why" / diagnostic analysis questions
const WHY_ANALYSIS_PATTERNS = [
  /\bwhy\s+(did|were|was|is|are|has|have|do)\b/i,
  /\bwhat\s+(caused|led\s+to|explains?)\b/i,
  /\broot\s+cause\b/i,
  /\bexplain\s+(the\s+)?(drop|increase|decrease|spike|decline|growth|change|dip|surge|fall|rise)\b/i,
  /\breason\s+(for|behind|of)\b/i,
  /\bwhat\s+happened\s+(to|in|with|during)\b/i,
  /\bwhat\s+went\s+wrong\b/i,
  // Follow-up factor/cause patterns
  /\b(what|which)\s+(were|are|is)\s+(the\s+)?(factors?|causes?|reasons?|drivers?)\b/i,
  /\b(on|about)\s+which\s+factors?\b/i,
  /\bfactors?\s+(for|behind|of|causing|that|responsible)\b/i,
  /\bwhat\s+(drove|affected|impacted|influenced)\b/i,
  /\bbehind\s+(this|the|that)\s+(dip|drop|decline|increase|spike|surge|fall|rise|change|growth)\b/i
]

// Patterns for detecting forecast follow-up questions (references to previous forecast answer)
const FORECAST_FOLLOWUP_PATTERNS = [
  /\b(this|the|that)\s+(dip|drop|decline|increase|spike|surge|fall|rise|change|growth|trend)\b/i,
  /\bmore\s+(detail|details|info|information|about|on)\b/i,
  /\belaborate\b/i,
  /\btell\s+me\s+more\b/i,
  /\bwhat\s+about\s+(the|this|that)\b/i,
  /\bcan\s+you\s+(explain|elaborate|detail)\b/i,
  /\bexternal\s+factors?\b/i
]

// Patterns for detecting "what if" scenario analysis questions
const SCENARIO_PATTERNS = [
  /\bwhat\s+if\b/i,
  /\bwhat\s+would\s+happen\s+if\b/i,
  /\bhow\s+would\s+.*\bchange\s+if\b/i,
  /\bscenario\s+(analysis|where|in\s+which)\b/i,
  /\bsimulate\s+(a\s+)?(scenario|situation)\b/i,
  /\bassume\s+(that\s+)?\w+\s+(grow|increase|decrease|drop|fall|rise)/i,
  /\bif\s+\w+\s+(grow|increase|decrease|drop|fall|rise)s?\s+by\s+\d+/i,
  /\bhypothetical(ly)?\b/i
]

// Patterns for detecting trend analysis questions
const TREND_PATTERNS = [
  /\b(show|display|give)\s+(me\s+)?(the\s+)?trend\b/i,
  /\btrend\s+(analysis|of|for|in)\b/i,
  /\bmoving\s+average\b/i,
  /\bseasonalit(y|ies)\b/i,
  /\bover\s+time\b.*\b(pattern|trend|performance)\b/i,
  /\bhistorical\s+(trend|performance|pattern)\b/i
]

const METADATA_PATTERNS = [
  /where\s*(did|does)\s*(this|that|the)\s*data\s*come\s*from/i,
  /what\s*(table|tables)\s*(is|are|did)/i,
  /source\s*of\s*(this|the)\s*data/i,
  /explain\s*(the|this)\s*query/i,
  /how\s*(did|was)\s*this\s*(calculated|computed)/i
]

// Patterns for OFF-TOPIC questions — general knowledge / math / jokes / capability
// questions about the assistant itself. These have NOTHING to do with the company's
// business database, and routing them to SQL generation produces embarrassing
// answers (jokes wrapped in "## 📊" headers, "No data found July 2025-June 2026"
// when the user asked who the president of Pakistan is, etc.). Catching them with
// regex here is faster and more reliable than relying on the LLM classifier.
const OFF_TOPIC_PATTERNS = [
  // World knowledge — political facts only, and only where the sentence cannot
  // be read as a business question.
  //
  // Four patterns were removed from this block, not narrowed. Each matched a
  // word that is ordinary business vocabulary the moment it is not about a
  // country, and each was turning a real question into "I'm not able to
  // retrieve that" without ever reaching SQL:
  //
  //   capital|population|area|history|geography|culture of X
  //        — "the area of coverage for Lahore region"
  //        — "history of sales for Confectionery"
  //   when did|was ... founded|established|born|died
  //        — "when was this distributor established"
  //   what year did|was ...
  //        — "what year did we start selling in Karachi"  (matched ANY such
  //          question — the broadest of the set)
  //   who is|was the ... founder|leader
  //        — overlaps the line below without adding a case it misses
  //
  // Testing eighteen ordinary business questions, this block blocked five. The
  // header above claims regex here is "more reliable than relying on the LLM
  // classifier"; that is not what the evidence shows. Weather, sport and
  // general knowledge match no pattern in this list today and already fall
  // through to the classifier, which routes them correctly — so the classifier
  // is carrying this work regardless, and only the false positives were ours.
  // What stays is the one shape that cannot be mistaken for business language:
  // a head of state or a currency "of" somewhere.
  /\b(president|prime\s*minister|king|queen|governor)\s+of\b/i,
  /\bwho\s+(is|was)\s+(the\s+)?(president|prime\s*minister|king|queen)\b/i,

  // Math / arithmetic — no database lookup needed.
  // ANCHORED AT THE START ONLY. There used to be a second, trailing-anchored
  // pattern here (`\b\d+ [+-*/] \d+ =? \??$`) meant to catch "2+2" phrased as a
  // tail. It read a fiscal year as a subtraction: "Period is FY 26 - 27" ends in
  // "26 - 27", so the question was answered with "I'm not able to retrieve that
  // specific percentage here" and never reached SQL at all. It caught five of
  // seven ordinary business questions in testing — anything ending "FY 26 - 27",
  // "Q1 26 - 27", "2025 - 2026", "20260701 - 20261016" — while catching no
  // arithmetic the line below misses. Deleted rather than narrowed: a regex
  // cannot tell a date range from a subtraction, and the LLM classifier
  // downstream already handles the cases no pattern here matches (weather,
  // sport, general knowledge all fall through to it today and route correctly).
  /^\s*(what\s+is\s+|whats\s+|calculate\s+|compute\s+|solve\s+)?\s*\d+\s*[\+\-\*\/x×÷]\s*\d/i,

  // Jokes / entertainment (allow 0-5 filler words between verb and noun, e.g.
  // "write me a really funny poem", "tell me a really funny joke")
  /^(tell|give|share|say)\s+(\w+\s+){0,5}(joke|story|riddle|fun\s+fact|quote)/i,
  /^(sing|write|compose|create|make|recite|read)\s+(\w+\s+){0,5}(song|poem|haiku|story|joke|essay|rap|lyric)/i,

  // Questions about the assistant itself (capability/identity beyond who-are-you)
  /^(do|can|are)\s+you\s+(speak|understand|know|like|love|hate|feel|sleep|eat|see|hear|think|love|sad|happy|tired)\b/i,
  /\bwhat\s+languages?\s+(do|can)\s+you\b/i,
  /\bhow\s+(smart|fast|good|big|small|old|powerful)\s+are\s+you\b/i,
  /\b(aap|tum|tu)\s+(ko|ki|kya)\s+\w+\s+(ati|aati|aata|aate|hai|ho)\b/i,  // Roman Urdu identity/capability ("aap ko english ati hai")

  // Programming / tech help unrelated to the business
  /^(how\s+do\s+i|how\s+to)\s+(write|create|make|build|code|program|debug|compile|deploy)\b/i,
  /\bexplain\s+(python|javascript|java|c\+\+|sql\s+syntax|html|css|react|blockchain|ai|machine\s+learning|bitcoin)\b/i,

  // Weather / news / current events outside the database
  /\bwhat'?s?\s+the\s+weather\b/i,
  /\b(latest|today'?s|recent)\s+news\b/i,
  /\bwhat'?s?\s+happening\s+in\s+the\s+world\b/i,
]

// SQL keywords that indicate a dangerous query
// ONLY match when they're actually used as statements, not in column names or aliases
const DANGEROUS_SQL_PATTERNS = [
  // Match only when followed by INTO (INSERT INTO)
  /\bINSERT\s+INTO\b/i,
  // Match only when followed by a table name (UPDATE table)
  /\bUPDATE\s+[a-zA-Z_][a-zA-Z0-9_]*\s+SET/i,
  // Match only when followed by FROM (DELETE FROM)
  /\bDELETE\s+FROM\b/i,
  // Match DROP followed by TABLE/DATABASE/INDEX/VIEW
  /\bDROP\s+(TABLE|DATABASE|INDEX|VIEW)\b/i,
  // Match ALTER followed by TABLE/DATABASE
  /\bALTER\s+(TABLE|DATABASE)\b/i,
  // Match CREATE followed by TABLE/DATABASE/INDEX/VIEW/PROCEDURE/FUNCTION
  /\bCREATE\s+(TABLE|DATABASE|INDEX|VIEW|PROCEDURE|FUNCTION|TRIGGER)\b/i,
  // Match TRUNCATE TABLE
  /\bTRUNCATE\s+TABLE\b/i,
  // Match EXEC/EXECUTE followed by parentheses
  /\b(EXEC|EXECUTE)\s*\(/i,
  // Match GRANT/REVOKE/DENY followed by space
  /\b(GRANT|REVOKE|DENY)\s+/i,
  // Match BACKUP/RESTORE DATABASE/LOG
  /\b(BACKUP|RESTORE)\s+(DATABASE|LOG)/i,
  // Match multiple statements separated by semicolon
  /;\s*(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|TRUNCATE)/i
]

// General conversational patterns — casual chat, not data queries
const CONVERSATIONAL_PATTERNS = [
  /^can\s*you\s*(do|help)\s*(me|us)\b/i,
  /^(sure|ok|okay|yes|yeah|yep|no|nope|nah|alright|right|correct|exactly|absolutely|definitely|of\s*course)/i,
  /^(please|pls|kindly)\b/i,
  /^(tell\s*me\s*more|go\s*on|continue|elaborate|explain)/i,
  /^(that'?s?\s*(great|good|nice|awesome|amazing|perfect|cool|fine|interesting|helpful|wrong|bad|incorrect))/i,
  /^(i\s*(think|believe|want|need|would|don'?t|am|was|have|had|like|love|hate|agree|disagree|understand|see|know|meant|mean))\b/i,
  /^(do\s*you\s*(think|know|understand|remember|like|have|believe))\b/i,
  /^(what\s*do\s*you\s*(think|mean|suggest|recommend))/i,
  /^(how\s*(about|come|so|does|do)\b)/i,
  /^(why\s*(not|is\s*that|do\s*you|would))\b/i,
  /^(let'?s?\s)/i,
  /^(never\s*mind|forget\s*it|skip|ignore)/i,
  /^(sounds?\s*(good|great|fine|like))/i,
  /^(got\s*it|understood|makes?\s*sense|fair\s*(enough|point))/i,
  /^(really|seriously|honestly|actually|basically|obviously|clearly)\??\s*$/i,
  /^(lol|haha|hehe|wow|oh|hmm|ahh|nice|cool|great|awesome)\s*[!.?]*$/i,
  /^(what\s*about|how\s*about)\s+(you|that|this|it)\s*\??$/i,
  /^(is\s*(that|it)\s*(true|correct|right|possible|so))\s*\??$/i,
  /^(are\s*you\s*(sure|serious|kidding|joking))/i,
  /^(no\s*(worries|problem)|don'?t\s*worry|it'?s?\s*(ok|fine|alright))/i,
]

/**
 * Check if message is conversational (not a data query)
 */
export function isConversationalMessage(message, history = []) {
  const lowerMessage = message.toLowerCase().trim()

  for (const pattern of GREETING_PATTERNS) {
    if (pattern.test(message)) return true
  }

  for (const pattern of WHO_ARE_YOU_PATTERNS) {
    if (pattern.test(message)) return true
  }

  for (const pattern of HELP_PATTERNS) {
    if (pattern.test(message)) return true
  }

  for (const pattern of CONVERSATIONAL_PATTERNS) {
    if (pattern.test(lowerMessage)) {
      // Make sure it doesn't contain data keywords that suggest a query
      const dataKeywords = ['sales', 'revenue', 'orders', 'customers', 'products', 'total', 'average', 'count',
        'distributors', 'top', 'bottom', 'monthly', 'quarterly', 'yearly', 'last', 'report', 'compare', 'between']
      if (!dataKeywords.some(kw => lowerMessage.includes(kw))) {
        return true
      }
    }
  }

  if (message.split(/\s+/).length <= 2 && !message.includes('?')) {
    const dataKeywords = ['sales', 'revenue', 'orders', 'customers', 'products', 'total', 'average', 'count']
    if (!dataKeywords.some(kw => lowerMessage.includes(kw))) {
      return true
    }
  }

  return false
}

/**
 * Check if message is asking about data metadata
 */
export function isMetadataQuestion(message) {
  for (const pattern of METADATA_PATTERNS) {
    if (pattern.test(message)) return true
  }
  return false
}

/**
 * Check if message is asking "who are you"
 */
export function isWhoAreYouQuestion(message) {
  for (const pattern of WHO_ARE_YOU_PATTERNS) {
    if (pattern.test(message)) return true
  }
  return false
}

/**
 * Check if message is asking for help
 */
export function isHelpQuestion(message) {
  for (const pattern of HELP_PATTERNS) {
    if (pattern.test(message)) return true
  }
  return false
}

/**
 * Handle conversational messages
 */
export async function handleConversationalMessage(message, history = [], stream = false, onChunk = null, responseLanguage = null) {
  // If the user has locked responses to a non-English language, skip the
  // hardcoded English fast-path replies — let the LLM handle them so they
  // come back in the chosen language. The cost is tiny (one LLM call instead
  // of a string lookup) and correctness wins.
  const _effectiveLang = resolveResponseLanguage(responseLanguage)
  const _hardcodedEnglishOK = !_effectiveLang || _effectiveLang === 'auto' || _effectiveLang === 'en'

  if (_hardcodedEnglishOK && isWhoAreYouQuestion(message)) {
    const response = promptLoader.getIntroduction()
    if (stream && onChunk) {
      for (const char of response) {
        onChunk(char)
        await new Promise(r => setTimeout(r, 5))
      }
      return { content: response, type: 'introduction' }
    }
    return { content: response, type: 'introduction' }
  }

  if (_hardcodedEnglishOK && isHelpQuestion(message)) {
    const response = promptLoader.getHelp()
    if (stream && onChunk) {
      for (const char of response) {
        onChunk(char)
        await new Promise(r => setTimeout(r, 5))
      }
      return { content: response, type: 'help' }
    }
    return { content: response, type: 'help' }
  }

  // ── Hardcoded fast-path for trivial greetings (no LLM call, instant response) ──
  // Matches "hi/hello/hey/good morning|afternoon|evening", "thanks/thank you", "bye/goodbye",
  // "how are you / what's up" — same set as GREETING_PATTERNS.
  // Skipped when the user has locked responses to a non-English language —
  // we fall through to the LLM so the reply comes back in their chosen language.
  const trimmed = (message || '').trim()
  let hardcoded = null
  if (_hardcodedEnglishOK) {
    if (/^(hi|hello|hey|greetings)[!.\s]*$/i.test(trimmed) ||
        /^(good\s*(morning|afternoon|evening))[!.\s]*$/i.test(trimmed)) {
      hardcoded = "Hello! 👋 How can I help you with your data today? You can ask me about sales, distributors, products, or trends."
    } else if (/^(thanks|thank\s*you|thx|ty)[!.\s]*$/i.test(trimmed)) {
      hardcoded = "You're welcome! Let me know if you have any other questions. 🙂"
    } else if (/^(bye|goodbye|see\s*you|take\s*care)[!.\s]*$/i.test(trimmed)) {
      hardcoded = "Goodbye! Feel free to come back anytime you need data insights. 👋"
    } else if (/^(how\s*are\s*you|what'?s\s*up)[?!.\s]*$/i.test(trimmed)) {
      hardcoded = "I'm doing great and ready to help! What would you like to explore in your data?"
    }
  }
  if (hardcoded) {
    if (stream && onChunk) {
      const chunk = 15
      for (let i = 0; i < hardcoded.length; i += chunk) {
        onChunk(hardcoded.slice(i, i + chunk))
      }
    }
    return { content: hardcoded, type: 'greeting', usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }, model: 'hardcoded' }
  }

  // The glossary belongs here as much as it does on the SQL path. "What is
  // GOLY?" is not a data question — it never reaches SQL generation, so it
  // never saw the one block that could answer it, and the model replied that
  // it did not know a term the business had already written down. Asking what
  // a word means is the most direct use a glossary has; the block renders
  // only for terms the question actually contains, and is '' otherwise.
  const systemPrompt = promptLoader.getConversationalSystem() + buildGlossaryBlock(message)
  const _langDirective = buildResponseLanguageDirective(_effectiveLang)

  const messages = [
    { role: 'system', content: systemPrompt },
    ...history.slice(-6),
    { role: 'user', content: `${message}${_langDirective}` }
  ]

  if (stream && onChunk) {
    return await llmProvider.streamChat(messages, { task: 'conversational' }, onChunk)
  }

  return await llmProvider.chat(messages, { task: 'conversational' })
}

/**
 * Handle metadata questions about previous queries
 */
export async function handleMetadataQuestion(message, history = [], lastSql = null, stream = false, onChunk = null, responseLanguage = null) {
  const systemPrompt = promptLoader.getMetadataSystem()

  let context = ''
  if (lastSql) {
    context = `\n\nThe previous SQL query was:\n\`\`\`sql\n${lastSql}\n\`\`\`\n`
  }

  const _effectiveLang = resolveResponseLanguage(responseLanguage)
  const _langDirective = buildResponseLanguageDirective(_effectiveLang)

  const messages = [
    { role: 'system', content: systemPrompt + context },
    ...history.slice(-6),
    { role: 'user', content: `${message}${_langDirective}` }
  ]

  if (stream && onChunk) {
    return await llmProvider.streamChat(messages, { task: 'conversational' }, onChunk)
  }

  return await llmProvider.chat(messages, { task: 'conversational' })
}

/**
 * Check if SQL appears to be complete
 */
function isSqlComplete(sql) {
  if (!sql || sql.trim().length === 0) {
    return false
  }

  const trimmedSql = sql.trim()
  
  // Check for balanced parentheses (important for complex queries)
  const openParens = (trimmedSql.match(/\(/g) || []).length
  const closeParens = (trimmedSql.match(/\)/g) || []).length
  
  if (openParens > closeParens) {
    console.error('❌ Unbalanced parentheses detected:', { openParens, closeParens })
    return false
  }
  
  // Check for incomplete CASE statements
  const caseMatches = (trimmedSql.match(/\bCASE\b/gi) || []).length
  const whenMatches = (trimmedSql.match(/\bWHEN\b/gi) || []).length
  const thenMatches = (trimmedSql.match(/\bTHEN\b/gi) || []).length
  const endMatches = (trimmedSql.match(/\bEND\b/gi) || []).length
  
  // CASE should have matching WHEN/THEN/END
  if (caseMatches > 0) {
    // CRITICAL FIX: Each CASE statement needs ONE END, not one END per THEN
    // Compare endMatches with caseMatches, not thenMatches
    // Example: 2 CASE statements with 3 WHEN each = 6 THEN, but only need 2 END
    if (endMatches < caseMatches) {
      console.error('❌ Incomplete CASE statement detected - missing END(s)')
      console.error('CASE counts:', { caseMatches, whenMatches, thenMatches, endMatches })
      return false
    }
    
    // Check if CASE ends without proper structure
    if (trimmedSql.match(/\bCASE\s+WHEN\s*$/i) || 
        trimmedSql.match(/\bWHEN\s+[^THEN]*$/i)) {
      console.error('❌ Incomplete CASE statement detected - ends with WHEN')
      return false
    }
  }
  
  // Check if it ends with incomplete function call
  if (trimmedSql.match(/\b(AVG|SUM|COUNT|MAX|MIN|CAST|CONVERT|LAG|ROW_NUMBER|RANK|DENSE_RANK)\s*\(\s*[^)]*$/i)) {
    console.error('❌ Incomplete function call detected')
    return false
  }
  
  // Check for incomplete CTEs (WITH without final SELECT)
  if (trimmedSql.match(/^\s*WITH\b/i)) {
    // Should have at least one SELECT after WITH
    const withMatches = (trimmedSql.match(/\bWITH\b/gi) || []).length
    const selectMatches = (trimmedSql.match(/\bSELECT\b/gi) || []).length
    // Should have more SELECTs than WITHs (at least one final SELECT)
    if (selectMatches <= withMatches) {
      console.error('❌ Incomplete CTE - missing final SELECT')
      return false
    }
  }
  
  // Check if SQL ends with incomplete clause
  const incompleteClauses = [
    /\bCASE\s+WHEN\s*$/i,
    /\bWHEN\s+[^THEN]*$/i,
    /\bTHEN\s+[^WHEN]*$/i
  ]
  
  for (const pattern of incompleteClauses) {
    if (pattern.test(trimmedSql)) {
      console.error('❌ SQL ends with incomplete clause')
      return false
    }
  }
  
  return true
}

/**
 * Generate SQL from a natural language question
 * @param {string} question - User's natural language question
 * @param {Array} history - Conversation history
 * @param {string} previousResultsContext - Previous query results context
 * @param {string} userRole - User's role for role-based schema filtering
 */
/**
 * Classify which business domain(s) a question is about, based on schema.domains[].
 *
 * Returns an array of domain keys (e.g. ['fmcg'], ['textile'], or ['fmcg','textile']).
 * - 1 element → use that domain only
 * - 2+ elements → UNION ALL across them
 * - empty array → no domains configured OR classifier abstained → caller falls back to
 *   sending the prompt without a TARGET_DOMAINS_HINT (current behavior preserved).
 *
 * Cheap LLM call: temperature 0, small response, JSON-only.
 * Safe fallback: if no domains configured OR classifier fails, returns [].
 */
const _domainClassifyCache = new Map()
const _domainCacheMaxSize = 200
function _getDomainCacheKey(message, domainKeys) {
  return `${domainKeys.join(',')}::${(message || '').trim().toLowerCase().slice(0, 200)}`
}

export async function classifyDomain(question, history = [], allowedDomains = []) {
  // Domains that have at least one tagged table (avoid sending dead options)
  const liveDomains = getLiveDomains()

  // No usable domains → preserve legacy single-domain behavior (no hint added)
  if (liveDomains.length === 0) return []
  if (liveDomains.length === 1) {
    // Only one usable domain — no need to ask the LLM
    return [liveDomains[0].key]
  }

  const domainKeys = liveDomains.map(d => d.key).sort()
  const cacheKey = _getDomainCacheKey(question, domainKeys)
  const cached = _domainClassifyCache.get(cacheKey)
  if (cached) {
    console.log(`⚡ [Domain Classify] Cache hit: "${question.substring(0, 40)}" → ${cached.join(',') || '(both/all)'}`)
    return cached
  }

  // 🎯 Deterministic name pre-router (runs BEFORE the LLM): if the CURRENT
  // question explicitly names live domain(s), trust that over the model and over
  // stale conversation history (fixes "Silkora question tagged Nova Foods").
  // Generic — built from each domain's key/label, no hardcoded names. Returns []
  // for generic questions and true follow-ups ("break that down by region"), so
  // those still resolve via the history-aware LLM classifier below. cardDomain
  // (quick-card injection) is a separate higher-priority path and never gets here.
  const namedDomains = matchNamedDomains(question, liveDomains, { isDataName: isStoredName })
  if (namedDomains.length > 0) {
    console.log(`🎯 [Domain Classify] Name match (no LLM): "${question.substring(0, 50)}" → ${namedDomains.join(', ')}`)
    return namedDomains // pure + instant; no need to cache (and avoids an unbounded write path)
  }

  // 🚀 Single-allowed-domain short-circuit (runs AFTER the foreign-name check so
  // a question that explicitly names another domain still falls through to the
  // normal reject path via matchNamedDomains above). When the caller's role is
  // scoped to exactly ONE domain, a GENERIC question (no domain named) can only
  // be about that domain — scopeDomainsForRole would collapse any LLM answer to
  // it anyway. Skip the LLM round-trip entirely. Guarded: the domain must be live.
  if (Array.isArray(allowedDomains) && allowedDomains.length === 1) {
    const only = allowedDomains[0]
    if (liveDomains.some(d => d.key === only)) {
      console.log(`🚀 [Domain Classify] Single-domain user (no LLM): generic question → ${only}`)
      return [only]
    }
  }

  // Build the classifier instruction
  const domainSpec = liveDomains.map(d => {
    const desc = (d.description || '').trim()
    return `- "${d.key}" (${d.label || d.key})${desc ? `: ${desc}` : ''}`
  }).join('\n')

  const historyContext = history.slice(-2).map(m => `${m.role}: ${(m.content || '').substring(0, 80)}`).join('\n')

  const systemPrompt = `You are a domain router for a multi-company BI database. Given a user question, decide which business domain(s) it is asking about.

Available domains:
${domainSpec}

⛔ PRIORITY RULE — read this FIRST:
The CURRENT user question is the authoritative signal. If it explicitly names a
domain (e.g. "Silkora", "Nova Foods", "Curelab", "Granite") or uses that
domain's distinctive terminology, return ONLY that domain. Do NOT add other
domains from the recent conversation, even if they were the previous topic.
Recent conversation is ONLY useful when the current question is a true
follow-up with no domain reference of its own (e.g. "and for last month?",
"break that down by region", "show the top one").

Rules:
- If the CURRENT question NAMES a single domain or its specific terminology → return that one domain.
- If the CURRENT question is GENERIC AND has NO domain hint (e.g. "total sales", "overall revenue", "top customers", "list of products") → return ALL applicable domains so results can be combined.
- If the CURRENT question explicitly mentions MULTIPLE domains → return all of them.
- If the CURRENT question is conversational / off-topic / unanswerable from data → return [].

${historyContext ? `Recent conversation (use ONLY if CURRENT question has no domain reference of its own; do NOT carry domains forward by default):\n${historyContext}\n\n` : ''}Respond with ONLY valid JSON, no markdown, no explanation:
{ "domains": ["<key>", ...] }

Use ONLY these keys: ${domainKeys.join(', ')}`

  try {
    const response = await llmProvider.chat(
      [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: question }
      ],
      // Use the dedicated 'classification' task so operators can override the
      // classifier model independently of the conversational chitchat model.
      // Without an override this falls back to the default model anyway.
      // maxTokens 400 + low effort: reasoning models spend hidden thinking
      // tokens INSIDE the budget — at 200 the tiny domains JSON can truncate,
      // silently wasting the call (fallback = all domains). Low effort also
      // caps the slow-provider penalty; a no-op on non-reasoning models.
      { task: 'classification', temperature: 0, maxTokens: 400, reasoningEffort: 'low' }
    )

    const jsonMatch = (response.content || '').match(/\{[\s\S]*\}/)
    if (!jsonMatch) {
      console.warn(`🧭 [Domain Classify] No JSON in response, defaulting to all domains`)
      _domainClassifyCache.set(cacheKey, domainKeys)
      return domainKeys
    }

    const parsed = JSON.parse(jsonMatch[0])
    let result = Array.isArray(parsed.domains) ? parsed.domains : []
    // Sanitize: keep only known domain keys, dedupe
    result = [...new Set(result.filter(k => domainKeys.includes(k)))]

    // Empty after sanitizing → safest default = all domains (UNION ALL); prevents
    // silent single-domain bias when the classifier is unsure.
    if (result.length === 0) {
      console.log(`🧭 [Domain Classify] "${question.substring(0, 60)}" → unknown, falling back to ALL domains`)
      result = domainKeys
    } else {
      console.log(`🧭 [Domain Classify] "${question.substring(0, 60)}" → ${result.join(', ')}`)
    }

    // Bounded LRU-ish cache
    if (_domainClassifyCache.size >= _domainCacheMaxSize) {
      const firstKey = _domainClassifyCache.keys().next().value
      _domainClassifyCache.delete(firstKey)
    }
    _domainClassifyCache.set(cacheKey, result)
    return result
  } catch (err) {
    console.warn(`🧭 [Domain Classify] Failed (${err.message}) — falling back to ALL domains`)
    return domainKeys
  }
}

/**
 * Context engineering: strip large data payloads from assistant messages in history.
 * Keeps user messages intact (they're short and contain key entity context).
 * For assistant messages: removes SQL blocks, JSON blocks, and markdown tables,
 * keeping a short text summary. Older messages get a tighter char limit than recent ones.
 * This reduces prompt tokens by ~60-80% for long conversations while preserving intent.
 */
function compressHistoryForContext(history, keepRawCount = 3) {
  if (!history || history.length === 0) return []

  return history.map((msg, idx) => {
    if (msg.role !== 'assistant') return msg
    const content = msg.content
    if (!content || typeof content !== 'string') return msg

    const isRecent = idx >= history.length - keepRawCount
    const charLimit = isRecent ? 500 : 200

    let compressed = content
    compressed = compressed.replace(/```sql[\s\S]*?```/gi, '[SQL query executed]')
    compressed = compressed.replace(/```json[\s\S]*?```/gi, '[JSON data returned]')
    compressed = compressed.replace(/```[\s\S]*?```/g, '[code block]')
    compressed = compressed.replace(/(\|[^\n]+\n)+/g, '[data table]\n')
    compressed = compressed.replace(/\n{3,}/g, '\n\n').trim()

    if (compressed.length > charLimit) {
      compressed = compressed.slice(0, charLimit) + '...'
    }

    return { ...msg, content: compressed }
  })
}

export async function generateSqlFromQuestion(question, history = [], previousResultsContext = null, userRole = null, userId = null, targetDomains = null, conversationLastSql = null, genOpts = {}) {
  // Check role-based access before generating SQL
  const accessCheck = schemaConfig.checkRoleBasedAccess(question, userRole)
  if (accessCheck) {
    throw new Error(JSON.stringify({
      type: 'ACCESS_DENIED',
      message: accessCheck.message,
      errorType: accessCheck.errorType,
      suggestions: accessCheck.suggestions
    }))
  }

  // RAG: Retrieve similar past queries for context (gated by forecastConfig.useRag)
  // OLD project did not use RAG. Default OFF for speed parity.
  let ragContext = ''
  const _ragFc = (function() { try { return configStore.getForecastConfig() } catch { return {} } })()
  if (_ragFc.useRag === true && await isFeatureEnabled('rag')) {
    try {
      const rag = getRagPipeline()
      ragContext = await Promise.race([
        rag.retrieveContext(question),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error('RAG timeout after 2s')), 2000)
        )
      ])
      if (ragContext) {
        console.log('🔍 RAG: Injecting context from', ragContext.split('\n').length, 'lines')
      }
    } catch (err) {
      console.warn('RAG retrieval failed (non-fatal):', err.message)
      ragContext = ''
    }
  }

  // Resolved here rather than after the prompt is built, because a measure
  // may need it: an expression carrying {{START_DATEKEY}}/{{END_DATEKEY}} has
  // those filled in before it is shown to the model. Same call, same fiscal
  // year, as the pinning below — moved up, not duplicated.
  // The companies this question targets, each with its own fiscal year (Branding
  // per company, else global); one month when they agree (fiscalYear.js).
  const _fyStartMonth = (() => { try { return fiscalYearsFor({ userRole, domains: (targetDomains || []).map(d => (d && d.key) || d) }).month } catch { return getFiscalYearStartMonthForRole(userRole) } })()
  // The dates this question is answered for — its own named period, its several
  // named periods, or the conversation's — worked out in datePins.js, the one
  // place the chat and the analyst agent share. resolveDate answers for ONE
  // period and stays silent when a question names several; resolveAllDates
  // then hands it one phrase at a time, because "june-26 with june-25" put May
  // 2025 in a column labelled June 2025 in 2 of 5 phrasings when the model
  // worked the windows out alone.
  const _dates = resolveQuestionDates({
    question,
    conversationLastSql,
    fyStartMonth: _fyStartMonth,
    llmConfig: (() => { try { return configStore.getLLMConfig() || {} } catch { return {} } })(),
  })
  const _resolvedDate = _dates.resolvedDate
  const _multiDates = _dates.multi

  const _basePrompt = promptLoader.getSqlGenerationPrompt(question, {
    dateWindow: (_resolvedDate && _resolvedDate.confidence === 'high') ? _resolvedDate : null,
    previousResults: previousResultsContext,
    userRole: userRole,
    ragContext: ragContext,
    targetDomains: targetDomains,
    // Follow-ups are trimmed against the conversation, not the fragment. "LAST
    // YEAR" is two stop words: on its own it scores no table at all and the
    // trim falls back to the full schema. Paired with the question it follows,
    // it selects what that question selected.
    trimQuestion: (() => {
      const lastUser = [...(Array.isArray(history) ? history : [])]
        .reverse()
        .find(m => m?.role === 'user' && m?.content)
      return lastUser ? `${lastUser.content} ${question}` : question
    })(),
    // A retry gets the whole schema back. The trim keeps the columns of the
    // tables the question pointed at; if the first attempt still failed, the
    // cheapest explanation is that it pointed somewhere else.
    fullSchema: Boolean(genOpts?.priorFailure),
  })

  // Server-side date pre-resolution (June/May bug fix).
  // gpt-oss-120b intermittently misreads month numbers when date rules are
  // buried deep in a 75k+ char prompt. By computing the literal DATEKEY range
  // here and injecting it at the TOP of the user message, the LLM has zero
  // arithmetic to do and the rules buried at char ~56k become advisory only.
  // The parser must use the SAME fiscal year the prompt advertises, otherwise
  // a "FY 2025" / "Q1 2025" / "in 2025" question gets a July-hardcoded range
  // pinned at the top of the message that contradicts the TIME CONTEXT below
  // it. Effective (per-domain) branding, same resolution the prompt uses.
  // Follow-up period inheritance (deterministic, kill-switch: llm config
  // `followupInheritance: false`). Fires only when the server-side parser did
  // NOT already resolve the question on its own — parser output always wins.
  //   Tier 2: question says nothing time-like → carry the single DATEKEY range
  //           of the conversation's last successful SQL.
  //   Tier 3: question names a month but no year ("sales of july" after a 2025
  //           conversation) → resolve the month inside the conversation's year.
  // Both tiers are read in datePins.js (resolveQuestionDates above).
  const _inheritedPeriod = _dates.inheritedPeriod
  const _inheritedMonthYear = _dates.inheritedMonthYear

  let prompt
  if (_resolvedDate && _resolvedDate.confidence === 'high') {
    prompt = `🔒 RESOLVED DATE RANGE — USE THESE LITERAL VALUES, DO NOT RECOMPUTE:
   DATEKEY BETWEEN ${_resolvedDate.startDateKey} AND ${_resolvedDate.endDateKey}   (covers ${_resolvedDate.humanLabel})
The user's question was parsed by a deterministic server-side date parser.
Use these EXACT numbers in your DATEKEY/Date_Key filter. Do NOT independently
re-derive the month/year — the parser is authoritative.

⚡ WRITE THE DATES AS LITERAL INTEGERS, INLINE.
   Do NOT wrap them in a CTE and CROSS JOIN it:

   SLOW  — WITH date_bounds AS (SELECT 20260701 AS cur_start, ...)
           SELECT ... FROM VW_FMCG_PRIMARY_SALES f
           CROSS JOIN date_bounds db WHERE f.DATEKEY BETWEEN db.prev_start AND db.cur_end

   FAST  — SELECT ... FROM VW_FMCG_PRIMARY_SALES f
           WHERE f.DATEKEY BETWEEN 20250701 AND 20261018

   Both return the same rows. The first took 55 seconds on this database and
   the second takes under two: a CROSS JOINed bound is not a constant, so the
   engine cannot seek the DATEKEY index and scans every row instead. Repeat the
   literals in each UNION branch rather than joining them in once.

${_basePrompt}`
    console.log(`📅 [Date Pre-Resolution] ${_resolvedDate.humanLabel} → ${_resolvedDate.startDateKey}..${_resolvedDate.endDateKey} (confidence: ${_resolvedDate.confidence})`)
  } else if (_multiDates) {
    // Numbered, quoted in the user's own words, and in the order they wrote
    // them: the model has to put each period in the right column, and the
    // phrase it was written as is the only label that cannot be mixed up.
    // The arithmetic is already done — there is nothing here to re-derive.
    const _lines = _multiDates
      .map((d, i) => `   ${i + 1}. "${d.text}"  →  DATEKEY BETWEEN ${d.startDateKey} AND ${d.endDateKey}   (covers ${d.humanLabel})`)
      .join('\n')
    prompt = `🔒 PERIODS THE USER NAMED — USE THESE LITERAL VALUES, DO NOT RECOMPUTE:
${_lines}
This question names ${_multiDates.length} periods. They were parsed by a
deterministic server-side date parser and it is authoritative: do NOT
independently re-derive any month or year, and do not drop one.

EVERY period above must be answered for. Write the dates as literal integers
inline — one filter per period, or one outer range that spans them with a
CASE WHEN per period, whichever suits the question. Both are accepted.

NAME EACH RESULT COLUMN AFTER THE PERIOD IT HOLDS, and make sure the filter
under that name is the one listed above for it. A column labelled for one
month while holding another month's rows is the exact failure this block
exists to prevent — the number looks right and the label lies.

${_basePrompt}`
    console.log(`📅 [Multi-Date Pin] ${_multiDates.length} periods: ${_multiDates.map(d => `"${d.text}"→${d.startDateKey}..${d.endDateKey}`).join(', ')}`)
  } else if (_inheritedPeriod) {
    const _label = humanizeDateKeyRange(_inheritedPeriod.startDateKey, _inheritedPeriod.endDateKey)
    prompt = `🔒 CONVERSATION PERIOD — INHERITED FROM THIS CONVERSATION:
   DATEKEY BETWEEN ${_inheritedPeriod.startDateKey} AND ${_inheritedPeriod.endDateKey}   (covers ${_label})
The current question mentions NO time period, and the previous question in
this conversation was answered for the period above. This is a follow-up:
apply the SAME period using these EXACT values in your DATEKEY/Date_Key
filter. This OVERRIDES any "no date filter → all available data" default —
that default applies only when the conversation has no established period.
This applies EVEN to TOP/RANKING/BEST/WORST questions: a follow-up ranking
question is ranked WITHIN the conversation period above, not all-time.

${_basePrompt}`
    console.log(`📎 [Period Inheritance] follow-up inherits ${_label} → ${_inheritedPeriod.startDateKey}..${_inheritedPeriod.endDateKey}`)
  } else if (_inheritedMonthYear?.type === 'range') {
    prompt = `🔒 RESOLVED DATE RANGE — USE THESE LITERAL VALUES, DO NOT RECOMPUTE:
   DATEKEY BETWEEN ${_inheritedMonthYear.startDateKey} AND ${_inheritedMonthYear.endDateKey}   (covers ${_inheritedMonthYear.humanLabel})
The user named this month WITHOUT a year; the year comes from this
conversation's previous answered question — the conversation's established
year, NOT the current calendar year. Use these EXACT numbers in your
DATEKEY/Date_Key filter. Do NOT independently re-derive the year.

${_basePrompt}`
    console.log(`📎 [Period Inheritance] bare month resolved in conversation year → ${_inheritedMonthYear.humanLabel} (${_inheritedMonthYear.startDateKey}..${_inheritedMonthYear.endDateKey})`)
  } else if (_inheritedMonthYear?.type === 'year') {
    prompt = `🔒 CONVERSATION YEAR — ${_inheritedMonthYear.year}:
This conversation's previous answered question was about year ${_inheritedMonthYear.year}.
The current question names month(s) without a year — interpret every named
month within year ${_inheritedMonthYear.year}, NOT the current calendar year.

${_basePrompt}`
    console.log(`📎 [Period Inheritance] months interpreted within conversation year ${_inheritedMonthYear.year}`)
  } else if (conversationLastSql && !questionMentionsTime(question) &&
             (() => { try { return inheritanceEnabled(configStore.getLLMConfig()) && hasUnparseableDateFilter(conversationLastSql) } catch { return false } })()) {
    // EVIDENCE tier — the previous query IS date-filtered, but in a syntax no
    // scanner tier can turn into numbers (YEAR()/MONTH(), DATEADD, exotic
    // formats). Exact numbers can't be pinned, but one thing is certain:
    // "no date mentioned → all available data" would be wrong, because the
    // conversation plainly has an established period. Say so, and let the
    // model read the previous SQL's own filter — any syntax, no list.
    prompt = `🔒 CONVERSATION PERIOD — KEEP THE PREVIOUS QUERY'S DATE FILTER:
The current question mentions NO time period. The previous answered query in
this conversation applied its own date filter — visible in the conversation
context. Apply the SAME period in your query (adapt the syntax to whatever
table you use). Do NOT fall back to "all available data".

${_basePrompt}`
    console.log(`📎 [Period Inheritance] evidence tier — previous filter unparseable, advising same-period carry`)
  } else {
    prompt = _basePrompt
  }

  // Conversation anchor — for SHORT follow-up fragments only ("product wise
  // breakup", "for june 2026"), state the subject/period/measure the previous
  // answered question established. Injection only: no extra LLM call, so a
  // qualifying turn costs no additional latency, and if the model ignores the
  // block the result is no worse than today's. Stands down entirely for
  // fully-worded questions, named subjects, broadened scope, reset phrasing,
  // quick cards and fresh chats.
  let _scopeFacts = null
  if (conversationLastSql) {
    try {
      const _aCfg = (function() { try { return configStore.getLLMConfig() } catch { return {} } })()
      if (anchorEnabled(_aCfg) && inheritanceEnabled(_aCfg)) {
        const _aSchema = (function() { try { return configStore.getSchema?.() } catch { return null } })()
        if (anchorApplies(question, _aSchema, { isCardQuery: genOpts.isCardQuery, maxWords: _aCfg?.followupAnchorMaxWords, followUpHint: genOpts.isFollowUp ?? null })) {
          // The previous QUESTION, in the user's own words, is the strongest
          // continuity signal we hold — the model interprets the fragment
          // against it ("against sales" after a budget question = budget vs
          // sales) with no modifier-word list to maintain.
          const _prevQuestion = [...history].reverse().find(h => h?.role === 'user')?.content || null
          const _anchorFacts = buildAnchor(conversationLastSql, _aSchema)
          const _block = buildAnchorBlock(_anchorFacts, question, _aSchema,
            { prevQuestion: _prevQuestion, prevSql: conversationLastSql, prevRows: genOpts.prevRows })
          if (_block) {
            prompt = `${_block}${prompt}`
            // What the block just ORDERED is what the Scope-Carry guard will
            // verify after generation — same gates, one source of truth.
            _scopeFacts = gatedAnchorFacts(_anchorFacts, question, _aSchema)
            const _facts = _block.split('\n').filter(l => l.startsWith('•')).map(l => l.slice(2, 70)).join(' | ')
            console.log(`⚓ [Conversation Anchor] context injected${_facts ? ' + facts: ' + _facts : ''} (prevQ: ${String(_prevQuestion || '').slice(0, 50)})`)
          }
        }
      }
    } catch (anchorErr) {
      console.warn(`⚓ [Conversation Anchor] skipped (non-fatal): ${anchorErr.message}`)
    }
  }

  // Tables the admin switched OFF are removed from the schema SECTION, but the
  // tableKnowledge prose and the template's own rules often still describe them
  // — and that is where the model picks them back up. The Schema Guard then
  // rejects the query, the retry rebuilds the same prompt, and all three
  // attempts are spent on a table that was never available. Naming them as
  // forbidden costs a few tokens and ends that loop. Only tables whose name is
  // actually still present in the prompt are listed, so a correctly-pruned
  // prompt adds nothing. Config-driven: no table names are baked in.
  try {
    const _offTables = ((configStore.getSchema?.()?.tables) || [])
      .filter(t => t?.includeInPrompt === false && t?.name)
      .map(t => String(t.name))
    if (_offTables.length > 0) {
      const _upperPrompt = prompt.toUpperCase()
      const _leaked = _offTables.filter(n => _upperPrompt.includes(n.toUpperCase()))
      if (_leaked.length > 0) {
        prompt = `⛔ TABLES YOU MUST NOT USE — these are switched off in this system.
Text elsewhere in these instructions still mentions them; ignore it. A query
naming any of them is rejected before it runs.
${_leaked.map(n => `- ${n}`).join('\n')}
If the question can only be answered from one of these, answer from the tables
that ARE available instead.

${prompt}`
        console.log(`⛔ [Schema Guard] ${_leaked.length} switched-off table(s) named as forbidden in the prompt: ${_leaked.join(', ')}`)
      }
    }
  } catch (offErr) {
    console.warn(`⛔ [Schema Guard] forbidden-table block skipped (non-fatal): ${offErr.message}`)
  }

  // A failed earlier attempt is pinned to the VERY TOP of the prompt — above
  // every other block — with the database's own words. When this sat in the
  // history instead, it drowned under the ~50k-char prompt rebuilt after it
  // and the model repeated the identical mistake three attempts in a row.
  // Generic for every execution error: the message is relayed verbatim, no
  // per-error rules to maintain.
  if (genOpts.priorFailure?.sql && genOpts.priorFailure?.error) {
    prompt = `🔒 YOUR PREVIOUS SQL FAILED — FIX EXACTLY THIS PROBLEM FIRST:
--- SQL THAT FAILED ---
${String(genOpts.priorFailure.sql).slice(0, 3000)}
--- DATABASE ERROR (verbatim) ---
${String(genOpts.priorFailure.error).slice(0, 600)}
${genOpts.priorFailure.columnFacts ? `
${genOpts.priorFailure.columnFacts}
` : ''}
Diagnose what in that SQL caused this exact error and produce a corrected
query. Keep the intent, period, domain, metric and grouping unchanged —
change only what the error requires.

${prompt}`
    console.log(`🩹 [Retry Context] prior failure pinned to prompt top${genOpts.priorFailure.columnFacts ? ' (+ real column list)' : ''}: ${String(genOpts.priorFailure.error).slice(0, 100)}`)
  }

  const messages = [
    { role: 'system', content: 'You are an expert SQL analyst. Generate ONLY COMPLETE, EXECUTABLE SQL Server queries. CRITICAL: The SQL must be 100% complete - every CASE statement must have END, every function call must be closed, every CTE must have a final SELECT. Never return incomplete SQL. No explanations, just complete SQL.' },
    ...compressHistoryForContext(history.slice(-8)), // Take up to 8 messages; compress older ones to save tokens while preserving more context
    { role: 'user', content: prompt }
  ]

  console.log(`🔍 [generateSqlFromQuestion] Calling LLM provider with ${messages.length} messages`)
  console.log(`🔍 [generateSqlFromQuestion] Question: "${question.substring(0, 100)}..."`)

  let response
  try {
    // No temperature here on purpose. This is the attempt that decides the
    // answer, and it is the one an operator needs to be able to make literal:
    // llmProvider resolves it from `sqlGenerationTemperature` in LLM Settings,
    // falling back to the 0.3 this line used to pass. A value passed here would
    // win over the config and put the setting back out of reach.
    response = await llmProvider.chat(messages, {
      task: 'sqlGeneration',
      maxTokens: configStore.getLLMConfig()?.sqlGenerationMaxTokens ?? 12000
    })
    console.log(`✅ [generateSqlFromQuestion] LLM response received. Content length: ${response.content?.length || 0}`)
  } catch (llmError) {
    console.error(`❌ [generateSqlFromQuestion] LLM provider call failed:`, llmError.message)
    console.error(`❌ [generateSqlFromQuestion] Error stack:`, llmError.stack)
    throw llmError
  }
  
  let sql
  try {
    sql = cleanSqlResponse(response.content)
    console.log(`✅ [generateSqlFromQuestion] SQL cleaned. Final SQL length: ${sql.length}`)
    console.log(`🔍 [generateSqlFromQuestion] SQL preview (first 300 chars): ${sql.substring(0, 300)}...`)
  } catch (cleanError) {
    console.error(`❌ [generateSqlFromQuestion] SQL cleaning failed:`, cleanError.message)
    console.error(`❌ [generateSqlFromQuestion] Raw response content:`, response.content?.substring(0, 500))
    throw cleanError
  }

  // 🔒 POST-GENERATION CHECK: Verify generated SQL doesn't reference hidden tables
  // This is critical because LLM might use hidden tables even if not explicitly mentioned in question
  if (userRole) {
    const hiddenTables = schemaConfig.getHiddenTablesForRole(userRole)

    if (hiddenTables.length > 0) {
      const sqlLower = sql.toLowerCase()
      for (const hiddenTable of hiddenTables) {
        const tableNameLower = hiddenTable.toLowerCase()
        const tableNameEscaped = escapeRegex(tableNameLower)
        
        // More comprehensive check: Look for table name in FROM/JOIN context
        // Patterns to match:
        // 1. FROM OrderReportCache (direct)
        // 2. FROM table1, OrderReportCache (comma-separated)
        // 3. JOIN OrderReportCache (any JOIN type)
        // 4. OrderReportCache. (column reference)
        // 5. [OrderReportCache] (bracketed)
        // 6. OrderReportCache AS alias or AS OrderReportCache
        // 7. In CTEs: WITH CTE AS (SELECT ... FROM OrderReportCache)
        
        const patterns = [
          // Direct FROM: FROM OrderReportCache or FROM [OrderReportCache]
          { name: 'FROM direct', regex: new RegExp(`\\bfrom\\s+(\\[)?${tableNameEscaped}(\\])?\\b`, 'i') },
          // Comma-separated: , OrderReportCache or ,[OrderReportCache]
          { name: 'FROM comma', regex: new RegExp(`,\\s*(\\[)?${tableNameEscaped}(\\])?\\b`, 'i') },
          // Any JOIN type: JOIN OrderReportCache
          { name: 'JOIN', regex: new RegExp(`\\b(inner|left|right|full|cross)?\\s*join\\s+(\\[)?${tableNameEscaped}(\\])?\\b`, 'i') },
          // Column reference: OrderReportCache.ColumnName
          { name: 'Column ref', regex: new RegExp(`\\b${tableNameEscaped}\\.`, 'i') },
          // Bracketed: [OrderReportCache]
          { name: 'Bracketed', regex: new RegExp(`\\[${tableNameEscaped}\\]`, 'i') },
          // Table AS alias: OrderReportCache AS o
          { name: 'Table AS', regex: new RegExp(`\\b${tableNameEscaped}\\s+as\\s+\\w+\\b`, 'i') },
          // AS table alias: AS OrderReportCache
          { name: 'AS table', regex: new RegExp(`\\bas\\s+${tableNameEscaped}\\b`, 'i') }
        ]
        
        let found = false
        for (const pattern of patterns) {
          if (pattern.regex.test(sqlLower)) {
            found = true
            break
          }
        }
        
        if (found) {
          const errorObj = {
            type: 'ACCESS_DENIED',
            message: ACCESS_DENIED_USER_MESSAGE,
            errorType: 'ACCESS_DENIED',
            suggestions: [
              'Try asking about data you have access to',
              'Contact your administrator to request access',
              'Check with your administrator about available data sources'
            ]
          }
          throw new Error(JSON.stringify(errorObj))
        }
      }
    }

    // POST-GENERATION CHECK: Verify generated SQL doesn't reference hidden columns
    const hiddenColumns = schemaConfig.getHiddenColumnsForRole(userRole)
    
    if (hiddenColumns.length > 0) {
      const sqlLower = sql.toLowerCase()
      for (const hiddenCol of hiddenColumns) {
        const tableNameLower = hiddenCol.tableName.toLowerCase()
        const columnNameLower = hiddenCol.columnName.toLowerCase()
        const tableNameEscaped = escapeRegex(tableNameLower)
        const columnNameEscaped = escapeRegex(columnNameLower)
        
        // Comprehensive check: Look for column name in various SQL contexts
        // Patterns to match:
        // 1. SELECT CustomerId or SELECT o.CustomerId or SELECT Orders.CustomerId
        // 2. WHERE CustomerId = ... or WHERE o.CustomerId = ...
        // 3. GROUP BY CustomerId or GROUP BY o.CustomerId
        // 4. ORDER BY CustomerId or ORDER BY o.CustomerId
        // 5. JOIN ... ON o.CustomerId = ... (JOIN conditions)
        // 6. HAVING CustomerId > ... or HAVING o.CustomerId > ...
        // 7. CASE WHEN CustomerId THEN ... (in CASE statements)
        // 8. [CustomerId] (bracketed column names)
        
        // Extract SELECT clause (between SELECT and FROM) for more accurate matching
        const selectClauseMatch = sqlLower.match(/\bselect\s+([\s\S]*?)\bfrom\b/i)
        const selectClause = selectClauseMatch ? selectClauseMatch[1] : ''
        
        const patterns = [
          // SELECT clause: Check if column appears in SELECT list
          { 
            name: 'SELECT clause with table', 
            test: () => selectClause && new RegExp(`\\b${tableNameEscaped}\\.${columnNameEscaped}\\b`, 'i').test(selectClause)
          },
          { 
            name: 'SELECT clause with alias', 
            test: () => selectClause && new RegExp(`\\b\\w+\\.${columnNameEscaped}\\b`, 'i').test(selectClause)
          },
          { 
            name: 'SELECT clause direct', 
            test: () => selectClause && new RegExp(`\\b${columnNameEscaped}\\b`, 'i').test(selectClause)
          },
          // WHERE clause: WHERE CustomerId =, WHERE o.CustomerId =
          { name: 'WHERE with table', regex: new RegExp(`\\bwhere\\s+[^\\s]*\\b${tableNameEscaped}\\.${columnNameEscaped}\\b`, 'i') },
          { name: 'WHERE with alias', regex: new RegExp(`\\bwhere\\s+[^\\s]*\\b\\w+\\.${columnNameEscaped}\\b`, 'i') },
          { name: 'WHERE direct', regex: new RegExp(`\\bwhere\\s+[^\\s]*\\b${columnNameEscaped}\\b`, 'i') },
          // GROUP BY clause
          { name: 'GROUP BY with table', regex: new RegExp(`\\bgroup\\s+by\\s+[^\\s,]*\\b${tableNameEscaped}\\.${columnNameEscaped}\\b`, 'i') },
          { name: 'GROUP BY with alias', regex: new RegExp(`\\bgroup\\s+by\\s+[^\\s,]*\\b\\w+\\.${columnNameEscaped}\\b`, 'i') },
          { name: 'GROUP BY direct', regex: new RegExp(`\\bgroup\\s+by\\s+[^\\s,]*\\b${columnNameEscaped}\\b`, 'i') },
          // ORDER BY clause
          { name: 'ORDER BY with table', regex: new RegExp(`\\border\\s+by\\s+[^\\s,]*\\b${tableNameEscaped}\\.${columnNameEscaped}\\b`, 'i') },
          { name: 'ORDER BY with alias', regex: new RegExp(`\\border\\s+by\\s+[^\\s,]*\\b\\w+\\.${columnNameEscaped}\\b`, 'i') },
          { name: 'ORDER BY direct', regex: new RegExp(`\\border\\s+by\\s+[^\\s,]*\\b${columnNameEscaped}\\b`, 'i') },
          // JOIN conditions: JOIN ... ON o.CustomerId = ...
          { name: 'JOIN ON with table', regex: new RegExp(`\\bon\\s+[^\\s]*\\b${tableNameEscaped}\\.${columnNameEscaped}\\b`, 'i') },
          { name: 'JOIN ON with alias', regex: new RegExp(`\\bon\\s+[^\\s]*\\b\\w+\\.${columnNameEscaped}\\b`, 'i') },
          { name: 'JOIN ON direct', regex: new RegExp(`\\bon\\s+[^\\s]*\\b${columnNameEscaped}\\b`, 'i') },
          // HAVING clause
          { name: 'HAVING with table', regex: new RegExp(`\\bhaving\\s+[^\\s]*\\b${tableNameEscaped}\\.${columnNameEscaped}\\b`, 'i') },
          { name: 'HAVING with alias', regex: new RegExp(`\\bhaving\\s+[^\\s]*\\b\\w+\\.${columnNameEscaped}\\b`, 'i') },
          { name: 'HAVING direct', regex: new RegExp(`\\bhaving\\s+[^\\s]*\\b${columnNameEscaped}\\b`, 'i') },
          // Bracketed column names: [CustomerId]
          { name: 'Bracketed column', regex: new RegExp(`\\[${columnNameEscaped}\\]`, 'i') },
          // Column reference with dot: Orders.CustomerId or o.CustomerId (catch-all)
          { name: 'Table.Column ref', regex: new RegExp(`\\b${tableNameEscaped}\\.${columnNameEscaped}\\b`, 'i') },
          { name: 'Alias.Column ref', regex: new RegExp(`\\b\\w+\\.${columnNameEscaped}\\b`, 'i') }
        ]
        
        let found = false
        for (const pattern of patterns) {
          let match = false
          if (pattern.test) {
            match = pattern.test()
          } else if (pattern.regex) {
            match = pattern.regex.test(sqlLower)
          }

          if (match) {
            found = true
            break
          }
        }
        
        if (found) {
          const errorObj = {
            type: 'ACCESS_DENIED',
            message: ACCESS_DENIED_USER_MESSAGE,
            errorType: 'ACCESS_DENIED',
            suggestions: [
              'Try asking about data you have access to',
              'Contact your administrator to request access',
              'Check with your administrator about available data sources'
            ]
          }
          throw new Error(JSON.stringify(errorObj))
        }
      }
    }
  }

  // Check if SQL is complete before safety check
  if (!isSqlComplete(sql)) {
    console.error('❌ Generated SQL is incomplete')
    console.error('SQL preview (last 500 chars):', sql.substring(Math.max(0, sql.length - 500)))
    // Log CASE statement counts for debugging
    const caseMatches = (sql.match(/\bCASE\b/gi) || []).length
    const whenMatches = (sql.match(/\bWHEN\b/gi) || []).length
    const thenMatches = (sql.match(/\bTHEN\b/gi) || []).length
    const endMatches = (sql.match(/\bEND\b/gi) || []).length
    console.error('CASE statement counts:', { caseMatches, whenMatches, thenMatches, endMatches })
    throw new Error('Generated SQL query appears to be incomplete. The query was cut off mid-statement. Please try rephrasing your question or breaking it into smaller parts.')
  }

  if (!isSqlSafe(sql)) {
    console.error('❌ SQL Safety check failed')
    // Distinguish "model returned prose / refusal" from a genuinely dangerous query.
    // If the response doesn't even start with SELECT / WITH, the model declined to
    // write SQL at all (usually because the question can't be answered from the
    // configured schema) — saying "dangerous operations" misleads the user.
    const looksLikeSql = /^\s*(SELECT|WITH)\b/i.test(sql)
    if (!looksLikeSql) {
      throw new Error("I couldn't translate that question into a SQL query — most likely the data doesn't contain what you asked for, or the question needs to be more specific.")
    }
    throw new Error('Generated query contains potentially dangerous operations')
  }

  // Post-generation date guard: when a range was pinned server-side — by the
  // deterministic parser (high confidence) OR by conversation inheritance —
  // verify the generated SQL actually carries it. Parser case keeps the
  // original lenient check (no date filter can be a legitimate all-time
  // answer); inherited case uses the strict check (a DROPPED filter is the
  // exact failure mode: the "TOP/RANKING → all-time" default swallowing a
  // follow-up). On mismatch retry ONCE with extra emphasis; falls through on
  // second mismatch (no infinite loop).
  // Both post-generation guards below may replace the SQL; the function has a
  // single exit point so each guard sees the previous guard's result.
  let finalSql = sql
  let finalUsage = response.usage || null
  let finalModel = response.model || 'unknown'

  // What was pinned above, in a shape the one retry below can work from:
  // the question's own period, its several periods, or the conversation's
  // (datePins.js, shared with the analyst agent). One correction path — the
  // retry hands the rejected statement back so the model fixes the dates
  // without rewriting the answer.
  const _pinned = buildPinnedCheck(_dates)
  // Switch datePinEnforce (ruleSwitches.js): off, the reading is not forced
  // back in, here or by the guards below.
  const _enforceDates = ruleOn('datePinEnforce', (function() { try { return configStore.getLLMConfig() || {} } catch { return {} } })())

  // The entity, function-word and scope-carry guards below each regenerate the
  // statement, and each must leave the dates alone while doing so. Nothing
  // pinned means nothing to violate, which is what this returned before.
  const _sqlHonorsPinned = (s) => !_pinned || !_enforceDates || _pinned.honors(s)

  if (_pinned && _enforceDates && !_pinned.honors(sql)) {
    console.warn(`📅 [Date Post-Gen Guard] SQL date mismatch (${_pinned.kind}) — expected ${_pinned.expected}. Retrying once.`)
    const _requirement = _pinned.requirement(sql)
    // The rejected statement goes back with the correction. Without it the
    // model rewrote from scratch and quietly changed the ANSWER: the QA log
    // has a product-by-product question come back as a single total, because
    // the retry fixed the date and dropped the product breakdown with it. The
    // date was wrong; the shape was not.
    const retryPrompt = `🔒🔒🔒 CRITICAL DATE CORRECTION — YOUR PREVIOUS ATTEMPT DID NOT USE THE REQUIRED DATE RANGE.
${_requirement}

Here is the statement you just wrote. ONLY its date filter is wrong:

${sql}

Return that same statement with the date range corrected. Keep every other
part of it exactly as it is — the same columns, the same grouping, the same
joins, the same ordering. The question has not changed, only the dates were
missing or wrong, and an answer that quietly drops a breakdown the user asked
for is a worse failure than the one being fixed.

${prompt}`
    // Up to 2 correction attempts: a transient provider error on the first
    // must not silently hand back the non-compliant SQL.
    for (let _guardTry = 1; _guardTry <= 2; _guardTry++) {
      try {
        const retryResp = await llmProvider.chat([
          { role: 'system', content: 'You are an expert SQL analyst. A required DATEKEY range was given and your previous attempt did not apply it. Use the EXACT DATEKEY numbers given.' },
          ...history.slice(-6),
          { role: 'user', content: retryPrompt }
        ], { task: 'sqlGeneration', temperature: 0.1, maxTokens: configStore.getLLMConfig()?.sqlGenerationMaxTokens ?? 12000 })
        const retrySql = cleanSqlResponse(retryResp.content)
        if (_sqlHonorsPinned(retrySql)) {
          console.log(`📅 [Date Post-Gen Guard] Retry succeeded.`)
          finalSql = retrySql
          finalUsage = retryResp.usage || finalUsage
          finalModel = retryResp.model || finalModel
          break
        }
        console.warn(`📅 [Date Post-Gen Guard] Retry still mismatched. Returning first attempt.`)
        break // model answered but ignored the range again — don't loop on it
      } catch (retryErr) {
        console.warn(`📅 [Date Post-Gen Guard] Retry attempt ${_guardTry} failed: ${retryErr.message}.`)
        // Brief backoff — an immediate re-send of a ~30k-token prompt tends to
        // hit the same provider rate-limit that killed the first attempt.
        if (_guardTry < 2) await new Promise(r => setTimeout(r, 1500))
      }
    }
  }

  // Entity-fidelity guard: did the SQL filter on the subject the CURRENT
  // question names, or did it recycle the previous turn's subject? (Real case:
  // "cup cake sales jan–june" then "freshup sales" → SQL still LIKE
  // '%cup%cake%'.) checkEntityFidelity is deliberately narrow and returns null
  // for everything else, so the common path costs only string work — the extra
  // generation happens solely on a detected mismatch. Wrapped whole: a guard
  // must never be able to break a chat that already has usable SQL.
  try {
    const _eCfg = (function() { try { return configStore.getLLMConfig() } catch { return {} } })()
    if (entityGuardEnabled(_eCfg)) {
      const _eSchema = (function() { try { return configStore.getSchema?.() } catch { return null } })()
      const _eViolation = checkEntityFidelity(finalSql, question, _eSchema)
      if (_eViolation) {
        console.warn(`🏷️ [Entity Guard] SQL filters on ${JSON.stringify(_eViolation.foreign)} but the current question names ${JSON.stringify(_eViolation.missing)} — regenerating once.`)
        const entityPrompt = `🔒🔒🔒 CRITICAL SUBJECT CORRECTION — YOUR PREVIOUS ATTEMPT FILTERED ON THE WRONG SUBJECT.
Your previous SQL filtered on: ${_eViolation.foreign.map(v => `"${v}"`).join(', ')}
The CURRENT question is about: ${_eViolation.missing.map(v => `"${v}"`).join(', ')}
The value you used comes from an EARLIER question in this conversation. Earlier
subjects are NOT a lookup list — the current question replaces the subject.
Rewrite the query so it filters on the CURRENT question's own words using the
word-split LIKE pattern (never equality), and include that entity's NAME column
in the SELECT list so the answer shows which one it is. Keep everything else —
period, domain, metric, grouping — exactly as it was.

${prompt}`
        const entityResp = await llmProvider.chat([
          { role: 'system', content: 'You are an expert SQL analyst. Your previous query filtered on the wrong subject. Filter on exactly what the current question names.' },
          { role: 'user', content: entityPrompt }
        ], { task: 'sqlGeneration', temperature: 0.1, maxTokens: configStore.getLLMConfig()?.sqlGenerationMaxTokens ?? 12000 })
        const entitySql = cleanSqlResponse(entityResp.content)
        // Accept only a strictly better result: subject fixed AND the pinned
        // period (if any) still honored. Otherwise keep the original — the
        // guard must never make the answer worse.
        if (entitySql && !checkEntityFidelity(entitySql, question, _eSchema) && _sqlHonorsPinned(entitySql)) {
          console.log(`🏷️ [Entity Guard] Correction accepted.`)
          finalSql = entitySql
          finalUsage = entityResp.usage || finalUsage
          finalModel = entityResp.model || finalModel
        } else {
          console.warn(`🏷️ [Entity Guard] Correction rejected (still wrong or broke the period) — keeping original SQL.`)
        }
      }
    }
  } catch (entityErr) {
    console.warn(`🏷️ [Entity Guard] Skipped (non-fatal): ${entityErr.message}`)
  }

  // Function-word filter guard: did the SQL turn the question's own REFERENCE
  // words into a product filter? (Production: "Compare both of them …" →
  // LIKE '%both%them%'; "Compare both MOM …" → LIKE '%MOM%'.) The entity
  // guard above cannot see these — the words ARE from the question. WHO says
  // what counts as an entity? THE MODEL: the per-message classifier's
  // `entities` list (same call, any language, no word-list to maintain).
  // Code only verifies membership; closed-class stopwords are the fallback
  // when the classifier is off. Kill-switch: functionWordFilterGuard.
  try {
    const _fCfg = (function() { try { return configStore.getLLMConfig() } catch { return {} } })()
    if (_fCfg?.functionWordFilterGuard !== false) {
      const _fSchema = (function() { try { return configStore.getSchema?.() } catch { return null } })()
      const _fw = checkFunctionWordFilter(finalSql, question, genOpts.entityHints ?? null, _fSchema)
      if (_fw) {
        console.warn(`🚯 [Function-Word Guard] SQL filters on "${_fw.literal}" — a reference/function word from the question, not an entity. Regenerating once.`)
        const fwPrompt = `🔒🔒🔒 CRITICAL FILTER CORRECTION — YOUR PREVIOUS ATTEMPT FILTERED ON A REFERENCE WORD.
Your previous SQL contained a text filter on "${_fw.literal}". Those are the
question's own REFERENCE/FUNCTION words (like "both", "them", "MOM") — they are
NOT a product, brand, branch or any real entity, and such a filter always
returns nothing.
What the user's reference words point at is in the conversation context above
(the previous question, its SQL, the listed ITEMS / previous results). Rebuild
the query using THOSE actual values. If the conversation names two things,
compare those two things. NEVER build a LIKE filter from a pronoun, a
comparison word, or a time abbreviation.

${prompt}`
        const fwResp = await llmProvider.chat([
          { role: 'system', content: 'You are an expert SQL analyst. Your previous query filtered on a reference word instead of a real entity. Resolve the reference from the conversation context and rebuild the query.' },
          { role: 'user', content: fwPrompt }
        ], { task: 'sqlGeneration', temperature: 0.1, maxTokens: configStore.getLLMConfig()?.sqlGenerationMaxTokens ?? 12000 })
        const fwSql = cleanSqlResponse(fwResp.content)
        // Accept only a strictly better result: the reference-word filter gone
        // AND the pinned period (if any) still honored.
        if (fwSql && !checkFunctionWordFilter(fwSql, question, genOpts.entityHints ?? null, _fSchema) && _sqlHonorsPinned(fwSql)) {
          console.log(`🚯 [Function-Word Guard] Correction accepted.`)
          finalSql = fwSql
          finalUsage = fwResp.usage || finalUsage
          finalModel = fwResp.model || finalModel
        } else {
          console.warn(`🚯 [Function-Word Guard] Correction rejected — keeping original SQL.`)
        }
      }
    }
  } catch (fwErr) {
    console.warn(`🚯 [Function-Word Guard] Skipped (non-fatal): ${fwErr.message}`)
  }

  // Scope-Carry Guard: the anchor's imperative lines (SUBJECT FILTER /
  // PERIODS) are orders, but an order inside a ~27k-token prompt loses to the
  // model's habits about one turn in three (measured live: mardan and both
  // comparison years dropped for a rolling 12-month default with the order in
  // plain sight). Same recipe as the guards above — zero cost when the model
  // obeyed, one corrective regeneration when it did not, keep the original
  // unless the correction is strictly better. Kill-switch: scopeCarryGuard.
  try {
    const _scCfg = (function() { try { return configStore.getLLMConfig() } catch { return {} } })()
    if (_scCfg?.scopeCarryGuard !== false && _scopeFacts) {
      const _sc = checkScopeCarry(finalSql, _scopeFacts)
      if (_sc) {
        const _scList = _sc.map(m => m.kind === 'filter'
          ? `- the carried filter: ${m.column} matching "${String(m.literal).replace(/%/g, '')}" (if that column lives in another table, apply it through the appropriate JOIN)`
          : `- the comparison period ${m.label} — keep BOTH periods exactly as given, do NOT substitute any other date window`).join('\n')
        console.warn(`🧷 [Scope-Carry Guard] SQL dropped carried scope: ${_sc.map(m => m.kind === 'filter' ? m.literal : m.label).join('; ')} — regenerating once.`)
        const scPrompt = `🔒🔒🔒 CRITICAL SCOPE CORRECTION — YOUR PREVIOUS ATTEMPT DROPPED THE CONVERSATION'S ESTABLISHED SCOPE.
The current message is a short follow-up fragment: it KEEPS the previous
query's scope. Your previous SQL for it dropped:
${_scList}
Rewrite the SQL for the SAME request with that scope restored. Change nothing
else about what the question asks for.

${prompt}`
        const scResp = await llmProvider.chat([
          { role: 'system', content: 'You are an expert SQL analyst. Your previous query dropped scope carried from the conversation (a subject filter or comparison periods). Restore it and answer the same question.' },
          { role: 'user', content: scPrompt }
        ], { task: 'sqlGeneration', temperature: 0.1, maxTokens: configStore.getLLMConfig()?.sqlGenerationMaxTokens ?? 12000 })
        const scSql = cleanSqlResponse(scResp.content)
        // Strictly better only: carried scope restored, pinned dates still
        // honored, and no reference-word filter smuggled in by the rewrite.
        const _scSchema = (function() { try { return configStore.getSchema?.() } catch { return null } })()
        if (scSql && !checkScopeCarry(scSql, _scopeFacts) && _sqlHonorsPinned(scSql) &&
            !checkFunctionWordFilter(scSql, question, genOpts.entityHints ?? null, _scSchema)) {
          console.log(`🧷 [Scope-Carry Guard] Correction accepted.`)
          finalSql = scSql
          finalUsage = scResp.usage || finalUsage
          finalModel = scResp.model || finalModel
        } else {
          console.warn(`🧷 [Scope-Carry Guard] Correction rejected — keeping original SQL.`)
        }
      }
    }
  } catch (scErr) {
    console.warn(`🧷 [Scope-Carry Guard] Skipped (non-fatal): ${scErr.message}`)
  }

  return { sql: finalSql, usage: finalUsage, model: finalModel }
}

/**
 * Build a map of column names → data types from schema.
 * Fully schema-driven — no hardcoded column names or regex patterns.
 * Used by cleanSqlResponse to determine if a column needs type conversion.
 */
function _getColumnTypeMap() {
  const colTypes = new Map()
  try {
    const schema = configStore.getSchema()
    if (schema?.tables) {
      for (const table of schema.tables) {
        for (const col of (table.columns || [])) {
          const colType = (col.type || col.dataType || '').toUpperCase()
          const colName = (col.name || '').toLowerCase()
          if (colName && colType) {
            colTypes.set(colName, colType)
          }
        }
      }
    }
  } catch (e) { /* schema not available yet */ }
  return colTypes
}

/**
 * Check if a SQL type is an integer type (needs CONVERT for FORMAT).
 */
function _isIntegerType(sqlType) {
  return /\b(INT|BIGINT|SMALLINT|TINYINT|INTEGER)\b/i.test(sqlType)
}

/**
 * Clean SQL response (remove markdown, extra whitespace)
 */
function cleanSqlResponse(response) {
  let sql = response.trim()

  sql = sql.replace(/```sql\n?/gi, '')
  sql = sql.replace(/```\n?/g, '')

  // Normalize unicode hyphens/dashes/nbsp the LLM sometimes emits (they cause
  // "Incorrect syntax near '-'") before any structural parsing below.
  sql = normalizeSqlPunctuation(sql)

  // COMPREHENSIVE FIX: SELECT followed by any SQL keyword without space
  // Handle ALL common SQL keywords that can appear after SELECT: CAST, CONVERT, aggregate functions, DISTINCT, TOP
  sql = sql.replace(/\bSELECT(CAST|CONVERT|SUM|COUNT|AVG|MAX|MIN|DISTINCT|TOP)\b/gi, 'SELECT $1')
  
  // Fix: SELECTCAST( -> SELECT CAST(, SELECTCONVERT( -> SELECT CONVERT(, SELECTSUM( -> SELECT SUM(, etc.
  sql = sql.replace(/\bSELECT(CAST|CONVERT|SUM|COUNT|AVG|MAX|MIN|DISTINCT)\(/gi, 'SELECT $1(')
  
  // Fix: SELECTTOP10 -> SELECT TOP 10 (no space anywhere)
  sql = sql.replace(/\bSELECTTOP(\d+)/gi, 'SELECT TOP $1')
  
  // Fix: SELECT TOP10 -> SELECT TOP 10 (space after SELECT but not after TOP)
  sql = sql.replace(/\bSELECT\s+TOP(\d+)/gi, 'SELECT TOP $1')

  // Fix: AS-keyword glued to a CAST type (ASCHAR(8) -> AS CHAR(8), ASINT -> AS INT). The LLM
  // intermittently drops the space inside CAST(<col> AS <type>) — most often on the DATEKEY
  // date-bucketing pattern CAST(DATEKEY AS CHAR(8)) — producing SQL Server "Incorrect syntax
  // near 'ASCHAR'". The (?=\s*[()]) lookahead SCOPES this to a genuine cast context: a CAST
  // type is always immediately followed by its size-parens — CHAR(8), DECIMAL(18,2) — or by the
  // cast's closing ')'. This deliberately EXCLUDES string literals ('ASDATE') and delimited /
  // qualified identifiers ([ASMONEY], t.ASINT), which are never followed by a paren, so a value
  // or column that merely equals AS<type> is never corrupted (cleanSqlResponse is shared with
  // the main chat path). Run BEFORE optimizePeriodFormatting so the period rewrite sees the cast.
  sql = sql.replace(/\bAS(SMALLDATETIME|DATETIME2|DATETIME|SMALLINT|TINYINT|BIGINT|NVARCHAR|NCHAR|VARCHAR|CHAR|NUMERIC|DECIMAL|FLOAT|REAL|MONEY|DATE|TIME|INT|BIT)\b(?=\s*[()])/gi, 'AS $1')

  // Fix: WITHDistributorSales -> WITH DistributorSales (WITH immediately followed by CTE name without space)
  sql = sql.replace(/\bWITH([A-Z][a-zA-Z0-9_]*)\s+AS\s*\(/gi, 'WITH $1 AS (')
  
  // Fix: WHENf.COMPANYKEY -> WHEN f.COMPANYKEY (WHEN immediately followed by column/expression without space)
  // Only match WHEN followed by lowercase/underscore (column names), not numbers or uppercase (keywords)
  sql = sql.replace(/\bWHEN([a-z_$@#][a-zA-Z0-9_$@#\.\[\]]*)/gi, 'WHEN $1')
  
  // Fix common CTE syntax errors: WITH NameAS -> WITH Name AS
  sql = sql.replace(/\bWITH\s+([a-zA-Z_][a-zA-Z0-9_]*)AS\s*\(/gi, 'WITH $1 AS (')
  
  // Fix: WITH NameAS( -> WITH Name AS (
  sql = sql.replace(/\bWITH\s+([a-zA-Z_][a-zA-Z0-9_]*)AS\(/gi, 'WITH $1 AS (')

  // Strip leading prose AND whole leading comments before the actual SQL.
  // (The old "find first SELECT/WITH" sliced a comment open when the comment
  // itself contained the word "with"/"select" — see sqlSanitize.js.)
  sql = stripLeadingNonSql(sql)

  // Remove orphaned comment closers (e.g., leftover */ without matching /*)
  sql = sql.replace(/^\s*\*\/\s*/gm, '')

  // PERF: rewrite SQL Server FORMAT()-based month bucketing to a CLR-free
  // integer form (~15-40x faster per row, identical 'yyyy-MM' output). The
  // self-identifying FORMAT(CONVERT(date, CAST(<col> AS CHAR(8))), 'yyyy-MM')
  // pattern is always rewritten; the ambiguous bare-FORMAT / LEFT-CAST forms
  // are gated by the schema column-type map. See sqlPeriodOptimizer.js.
  const colTypeMap = _getColumnTypeMap()
  const isDateKeyColumn = (colName) => {
    const colType = colTypeMap.get(colName)
    return !!(colType && _isIntegerType(colType))
  }
  sql = optimizePeriodFormatting(sql, isDateKeyColumn)

  const lines = sql.split('\n')
  const sqlLines = []
  let inSql = false

  for (const line of lines) {
    const trimmed = line.trim()
    if (trimmed.match(/^(SELECT|WITH|FROM|WHERE|GROUP|ORDER|HAVING|JOIN|LEFT|RIGHT|INNER|OUTER|\)|,|AND|OR)/i) || inSql) {
      sqlLines.push(line)
      inSql = true
    }
  }

  if (sqlLines.length > 0) {
    sql = sqlLines.join('\n')
  }

  // Drop anything AFTER the SQL. The collector above starts at the first SQL
  // line and then keeps every following line, so when the model appends an
  // explanation ("**What the query does** …") it rides along. The read-only
  // gate splits on ';' and demands every statement start with SELECT/WITH, so
  // that prose became a second "statement" and the whole answer was rejected
  // with a security message — for a perfectly good SELECT.
  sql = keepOnlySqlStatements(sql)

  return sql.trim()
}

/**
 * Keep the leading run of real SQL statements and discard whatever follows.
 * Semicolons inside string literals are not statement separators.
 */
function keepOnlySqlStatements(sql) {
  const text = String(sql || '')
  // Split on top-level semicolons (ignore those inside '...' literals).
  const parts = []
  let start = 0, inStr = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (ch === "'") {
      if (inStr && text[i + 1] === "'") { i++; continue } // escaped ''
      inStr = !inStr
    } else if (ch === ';' && !inStr) {
      parts.push(text.slice(start, i))
      start = i + 1
    }
  }
  parts.push(text.slice(start))

  const isSqlStart = (s) => {
    const bare = s.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--[^\n\r]*/g, ' ').trim()
    return bare === '' || /^(SELECT|WITH|\()/i.test(bare)
  }

  const kept = []
  for (const p of parts) {
    if (!isSqlStart(p)) break        // prose (or anything non-SELECT) → stop here
    kept.push(p)
  }
  let out = kept.join(';').trim()
  if (!out) out = text.trim()        // never return empty — fall back untouched

  // Second net: an explanation appended WITHOUT a terminating semicolon.
  // Only unmistakable markdown starts a cut — a heading, a bold run, or a
  // bulleted bold item. Ordinary SQL never begins a line that way.
  const lines = out.split('\n')
  const cut = lines.findIndex((l, i) => i > 0 && /^\s*(#{1,6}\s|\*\*|[-*]\s+\*\*|```)/.test(l))
  if (cut > 0) out = lines.slice(0, cut).join('\n').trim()

  return out
}

/**
 * Check if SQL query is safe (read-only)
 */
export function isSqlSafe(sql) {
  if (!sql) {
    console.error('❌ isSqlSafe: SQL is empty or null')
    return false
  }

  // Normalize SQL: remove comments and string literals before checking
  let normalizedSql = sql
  
  // Remove single-line comments (-- comment)
  normalizedSql = normalizedSql.replace(/--[^\r\n]*/g, '')
  
  // Remove multi-line comments (/* comment */)
  normalizedSql = normalizedSql.replace(/\/\*[\s\S]*?\*\//g, '')
  
  // Remove string literals to avoid false positives from keywords in strings
  // Handle single quotes (SQL standard) - handle escaped quotes too
  normalizedSql = normalizedSql.replace(/'([^']|'')*'/g, "''")
  // Handle double quotes (if used) - handle escaped quotes too
  normalizedSql = normalizedSql.replace(/"([^"]|"")*"/g, '""')
  // Handle bracket identifiers like [column name]
  normalizedSql = normalizedSql.replace(/\[[^\]]*\]/g, '[]')
  
  // Trim whitespace
  normalizedSql = normalizedSql.trim()

  // Check for dangerous patterns (only outside comments and strings)
  for (const pattern of DANGEROUS_SQL_PATTERNS) {
    if (pattern.test(normalizedSql)) {
      console.error(`❌ SQL Safety: Dangerous pattern matched: ${pattern.toString()}`)
      console.error(`SQL preview (first 500 chars):\n${normalizedSql.substring(0, 500)}`)
      return false
    }
  }

  // Must start with SELECT or WITH (CTE) - but allow multiple queries separated by semicolons
  // Split by semicolon and check each query
  const queries = normalizedSql.split(';').map(q => q.trim()).filter(q => q.length > 0)
  
  for (const query of queries) {
    if (!query.match(/^\s*(SELECT|WITH)\b/i)) {
      console.error('❌ SQL Safety: Query does not start with SELECT or WITH')
      console.error(`Query preview (first 200 chars):\n${query.substring(0, 200)}`)
      return false
    }
  }
  
  // Log if multiple queries detected
  if (queries.length > 1) {
    console.log(`✅ SQL Safety: ${queries.length} queries detected (all safe)`)
  }

  // Additional check: Ensure no dangerous operations in actual SQL structure
  // This checks for statements that follow dangerous keywords immediately
  // Pattern: dangerous keyword followed by SQL keywords (not in string)
  const dangerousStatements = [
    /\bINSERT\s+INTO/i,
    /\bUPDATE\s+[a-zA-Z_][a-zA-Z0-9_]*\s+SET/i,  // More specific - requires SET keyword
    /\bDELETE\s+FROM/i,
    /\bDROP\s+(TABLE|DATABASE|INDEX|VIEW)/i,
    /\bALTER\s+(TABLE|DATABASE)/i,
    /\bCREATE\s+(TABLE|DATABASE|INDEX|VIEW|PROCEDURE|FUNCTION)/i,
    /\bTRUNCATE\s+TABLE/i,
    /\bEXEC\s+\(/i,
    /\bEXECUTE\s+\(/i
  ]
  
  for (const pattern of dangerousStatements) {
    if (pattern.test(normalizedSql)) {
      console.error(`❌ SQL Safety: Dangerous statement matched: ${pattern.toString()}`)
      console.error(`SQL preview (first 500 chars):\n${normalizedSql.substring(0, 500)}`)
      return false
    }
  }

  return true
}

/**
 * Summarize data for LLM - limit to prevent token overflow
 * @param {Array} data - Array of row objects
 * @param {number} maxRows - Maximum rows to include in detail
 * @param {number} maxChars - Maximum total characters for the summary
 */
// 15 rows was too tight for a grouped answer. "top 5 products for jun-25,
// jul-26, aug-25 and sep-26" returns 20 rows — five per month — so the last
// month fell outside the sample and the narrative covered three of the four
// periods the user asked for, while the data table held all four. The real
// token guard is maxChars below: at ~100 chars a row it binds long before this
// does, so the row cap only has to be loose enough not to cut a grouped result
// in half.
function summarizeDataForLLM(data, maxRows = 60, maxChars = 30000) {
  if (!data || data.length === 0) {
    return 'No results.'
  }

  const columns = Object.keys(data[0])
  const rowCount = data.length

  let summary = `${rowCount} row(s), columns: ${columns.join(', ')}\n\n`

  // Include sample rows
  const grouped = rowCount > maxRows ? groupedSample(data, columns, maxRows) : null
  const sampleRows = grouped ? grouped.rows : data.slice(0, maxRows)
  const sampleJson = JSON.stringify(sampleRows, tidyNumber, 2)

  // Check if we're within limits
  if (summary.length + sampleJson.length > maxChars) {
    // Reduce to just top 5 rows with minimal formatting
    const minimalSample = data.slice(0, 5).map(row => {
      const reduced = {}
      for (const col of columns.slice(0, 8)) { // Max 8 columns
        reduced[col] = row[col]
      }
      return reduced
    })
    summary += 'Sample (first 5 rows, limited columns):\n'
    summary += JSON.stringify(minimalSample, tidyNumber, 1)
  } else {
    summary += 'Sample data:\n'
    summary += sampleJson
  }

  if (rowCount > maxRows) {
    summary += grouped
      ? `\n\nSample: the first ${grouped.per} rows of each ${grouped.column} (rows per ${grouped.column}: ${grouped.counts}).\n... and ${rowCount - sampleRows.length} more rows (data table shows all ${rowCount} rows)`
      : `\n\n... and ${rowCount - maxRows} more rows (data table shows all ${rowCount} rows)`
  }

  return summary
}

// The answer is written from rounded numbers: two decimals, or four significant
// figures below 1 so a ratio such as 0.0347 keeps its meaning. The rounding rule
// in the formatting prompt was not always followed -- "-15.282644240037822 %"
// reached a client answer (QA, 1 Nov). The data table and exports keep full values.
function tidyNumber(key, value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || Number.isInteger(value)) return value
  return Math.abs(value) >= 1 ? Math.round(value * 100) / 100 : Number(value.toPrecision(4))
}

// A long result that spans a few groups (companies, regions, months) is sampled
// group by group, not from the top. A three-company product list of 201 rows
// came out of the UNION with all of Nova Foods first, so the sample held no
// other company and the answer reported their breakdown as missing. The group
// is the lowest-cardinality text column that has a finer text column beside it
// (company beside product); without one the plain top-N sample stands.
function groupedSample(data, columns, maxRows) {
  const text = columns.filter(c => data.every(r => r[c] == null || typeof r[c] === 'string'))
  const card = text.map(c => ({ c, n: new Set(data.map(r => r[c])).size }))
  const group = card
    .filter(x => x.n >= 2 && x.n <= Math.floor(maxRows / 2) && card.some(y => y.n > x.n))
    .sort((a, b) => a.n - b.n)[0]
  if (!group) return null
  const per = Math.floor(maxRows / group.n)
  const byGroup = new Map()
  for (const r of data) {
    const k = r[group.c]
    if (!byGroup.has(k)) byGroup.set(k, [])
    byGroup.get(k).push(r)
  }
  return {
    column: group.c,
    per,
    rows: [...byGroup.values()].flatMap(rs => rs.slice(0, per)),
    counts: [...byGroup].map(([k, rs]) => `${k} ${rs.length}`).join(', '),
  }
}

/**
 * Generate lightweight analytics for regular query results
 * Similar to diagnostic but simpler - provides insights, trends, patterns
 */
export async function generateQueryAnalytics(question, data, sql) {
  if (!data || !Array.isArray(data) || data.length === 0) {
    return null
  }

  try {
    // Find numeric columns for analysis
    const columns = Object.keys(data[0])
    const numericColumns = columns.filter(col => {
      const sample = data[0][col]
      return typeof sample === 'number' || (!isNaN(parseFloat(sample)) && isFinite(sample))
    })

    if (numericColumns.length === 0) {
      return null // No numeric data to analyze
    }

    // Analyze the primary numeric column (usually the first one)
    const primaryColumn = numericColumns[0]
    const values = data.map(row => parseFloat(row[primaryColumn]) || 0).filter(v => !isNaN(v))

    if (values.length < 2) {
      return null // Need at least 2 data points
    }

    // Calculate basic statistics
    const sum = values.reduce((a, b) => a + b, 0)
    const mean = sum / values.length
    const sorted = [...values].sort((a, b) => a - b)
    const median = sorted.length % 2 === 0
      ? (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2
      : sorted[Math.floor(sorted.length / 2)]
    const min = sorted[0]
    const max = sorted[sorted.length - 1]
    const stdDev = Math.sqrt(values.reduce((acc, val) => acc + Math.pow(val - mean, 2), 0) / values.length)

    // Detect trends (if data is ordered)
    let trend = 'stable'
    let changePercent = 0
    if (values.length >= 3) {
      const firstHalf = values.slice(0, Math.floor(values.length / 2))
      const secondHalf = values.slice(Math.ceil(values.length / 2))
      const firstAvg = firstHalf.reduce((a, b) => a + b, 0) / firstHalf.length
      const secondAvg = secondHalf.reduce((a, b) => a + b, 0) / secondHalf.length
      changePercent = firstAvg !== 0 ? ((secondAvg - firstAvg) / firstAvg) * 100 : 0
      
      if (changePercent > 5) trend = 'increasing'
      else if (changePercent < -5) trend = 'decreasing'
    }

    // Detect outliers (values > 2 standard deviations from mean)
    const outliers = values.filter(v => Math.abs(v - mean) > 2 * stdDev)

    // Calculate confidence (based on data quality)
    let confidence = 70
    if (values.length >= 10) confidence += 10
    if (stdDev / mean < 0.3) confidence += 10 // Low variance = higher confidence
    if (outliers.length === 0) confidence += 10
    confidence = Math.min(confidence, 95)

    return {
      primaryMetric: primaryColumn,
      statistics: {
        count: values.length,
        sum,
        mean,
        median,
        min,
        max,
        stdDev,
        variance: stdDev * stdDev
      },
      trend: {
        direction: trend,
        changePercent: changePercent
      },
      outliers: {
        count: outliers.length,
        values: outliers.slice(0, 5) // Limit to 5 outliers
      },
      confidence: {
        level: confidence >= 80 ? 'High' : confidence >= 60 ? 'Medium' : 'Low',
        score: confidence,
        reasons: [
          values.length >= 10 ? 'Sufficient data points' : 'Limited data points',
          stdDev / mean < 0.3 ? 'Low variance indicates consistent data' : 'High variance detected',
          outliers.length === 0 ? 'No outliers detected' : `${outliers.length} outliers found`
        ]
      },
      insights: [
        `Total ${primaryColumn}: ${sum.toLocaleString()}`,
        `Average: ${mean.toLocaleString()}`,
        trend !== 'stable' ? `Trend: ${trend} (${Math.abs(change).toFixed(1)}% change)` : 'Trend: Stable',
        outliers.length > 0 ? `${outliers.length} outlier(s) detected` : 'No significant outliers'
      ]
    }
  } catch (error) {
    console.error('Error generating query analytics:', error)
    return null
  }
}

// Deterministic brand/entity-name repair. The low-effort answer formatter
// occasionally swaps a rare brand word for a common look-alike (observed live:
// "Nova Foods" -> "Novo Foods"). Using the tenant's OWN known names (company +
// domain labels — NO name is hardcoded here, they come from config), restore any
// multi-word name whose tail words are intact but whose lead/brand word was
// replaced by a different word sharing the same 3-char prefix. Anchored on the
// exact tail, so it's safe (won't touch unrelated text). The prompt rule still
// reduces the slip up front; this guarantees the final/persisted text is correct.
function repairBrandNames(text, knownNames) {
  if (!text || typeof text !== 'string' || !Array.isArray(knownNames)) return text
  const esc = s => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  let out = text
  for (const raw of knownNames) {
    const parts = String(raw || '').trim().split(/\s+/).filter(Boolean)
    if (parts.length < 2) continue            // need a multi-word name to anchor the tail
    const lead = parts[0]
    if (lead.length < 3) continue
    const tail = parts.slice(1).map(esc).join('\\s+')
    const re = new RegExp(`\\b(${esc(lead.slice(0, 3))}[A-Za-z'’.\\-]*)\\s+(${tail})\\b`, 'gi')
    const correct = parts.join(' ')
    out = out.replace(re, (m, w) => (w.toLowerCase() === lead.toLowerCase() ? m : correct))
  }
  return out
}

function getKnownEntityNames() {
  try {
    const names = [configStore.getBranding?.()?.companyName]
    const domains = (configStore.getSchema?.() || {}).domains || []
    for (const d of domains) if (d && d.label) names.push(d.label)
    return names.filter(Boolean)
  } catch { return [] }
}

/**
 * Format query results into a readable response
 * Handles both single and multiple result sets
 */
/**
 * The literal text of every WHERE clause in the SQL (comments stripped,
 * whitespace collapsed, truncated). No parsing, no interpretation — the SQL's
 * own words are handed to the formatter so any filter shape in any tenant is
 * covered. Returns [] when the SQL has no WHERE at all.
 */
function extractWhereClauseTexts(sql) {
  const cleaned = String(sql || '')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/--[^\n\r]*/g, ' ')
  const out = []
  const re = /\bWHERE\b([\s\S]*?)(?=\bGROUP\s+BY\b|\bORDER\s+BY\b|\bHAVING\b|\bUNION\b|\bSELECT\b|;|$)/gi
  let m
  while ((m = re.exec(cleaned)) !== null) {
    let w = m[1].replace(/\s+/g, ' ').trim().replace(/[()\s,]+$/, '')
    if (!w) continue
    if (w.length > 260) w = w.slice(0, 260) + ' …'
    if (!out.includes(w)) out.push(w)
    if (out.length >= 4) break
  }
  return out
}

/**
 * Calculator-exact aggregates of a result set, computed in JS so the
 * formatter never does arithmetic itself. The client caught the narrative
 * summing 11 region rows to 13,045.73 when the data adds to 12,945.09 —
 * an LLM "computes" by intuition, not by calculator, so any figure it is
 * ever tempted to derive must be handed to it pre-computed.
 *
 * Only rows >= 2 produce facts (a single already-aggregated row needs no
 * summing — its number is in the data and that path stays untouched).
 * Only true JS numbers count; digit-bearing strings (ProductCode) and
 * id/key-named columns never aggregate.
 */
/** A number in short form (2.35B, 4.5M, 12K), as the answers write figures. */
export function compactNumber(n) {
  if (n == null) return 'N/A'
  const abs = Math.abs(n)
  if (abs >= 1e9) return `${(n / 1e9).toFixed(2)}B`
  if (abs >= 1e6) return `${(n / 1e6).toFixed(1)}M`
  if (abs >= 1e3) return `${(n / 1e3).toFixed(0)}K`
  return n.toLocaleString()
}

export function computeResultFacts(rows) {
  if (!Array.isArray(rows) || rows.length < 2 || !rows[0] || typeof rows[0] !== 'object') return null
  const idLike = (c) => /id$|key$/i.test(c)
  const cols = Object.keys(rows[0]).filter(
    (c) => !idLike(c) && rows.every((r) => typeof r[c] === 'number' && isFinite(r[c]))
  ).slice(0, 8)
  if (!cols.length) return null
  // The short form beside the exact figure, so the writer never converts it
  // itself: on QA (2 Nov) a total of 451,0xx,xxx was written "Rs 4.51 B".
  const fmt = (v) => `${(Math.round(v * 100) / 100).toLocaleString('en-US', { maximumFractionDigits: 2 })}${Math.abs(v) >= 1e3 ? ` (= ${compactNumber(v)})` : ''}`
  const lines = cols.map((c) => {
    const total = rows.reduce((s, r) => s + r[c], 0)
    return `Total ${c}: ${fmt(total)}   |   Average ${c}: ${fmt(total / rows.length)}`
  })
  return `Rows shown: ${rows.length}\n${lines.join('\n')}`
}

/**
 * Warn the answer model when the query deliberately returned only part of the data.
 *
 * TOP (n) / LIMIT n / FETCH NEXT n means the rows on screen are a slice, not the
 * population — but the model never sees the SQL, so it reads a one-row result as
 * "there is only one". That produced "Retail is the sole contributor; no other
 * channels appear in the dataset" from a SELECT TOP (1), which is a confident
 * false statement an executive has no way to catch.
 *
 * Returns '' when the query returns everything it matched.
 */
/**
 * The unit of the figures, read from the SQL: the database columns the
 * statement adds up (SUM / AVG / MIN / MAX) say whether they are cartons,
 * units or money; the aliases count only when those say nothing. The
 * question can carry a unit from earlier in the conversation: "branch wise
 * budget of june 26", asked after a question in cartons, was completed as a
 * budget "in cartons" and answered "Primary Budget (Cartons) ... 935.14M
 * cartons" on a statement that summed money (UAT, 8 Nov).
 *
 * @returns {'cartons'|'units'|'money'|'mixed'|null}
 */
export function measureUnitFromSql(sql) {
  const s = String(sql || '')
  const kindOf = (text) => {
    const t = String(text).toLowerCase()
    const k = new Set()
    if (/carton|\bctn/.test(t)) k.add('cartons')
    if (/\b(units?|qty|quantity|pieces|pcs)\b|_units?\b|_qty\b/.test(t)) k.add('units')
    if (/amount|value|sales|exfact|budget|revenue|royalty|price|\brs\b|pkr|netsale|grosssale/.test(t)) k.add('money')
    return k
  }
  const inner = new Set()
  const aliases = new Set()
  for (const m of s.matchAll(/\b(SUM|AVG|MIN|MAX)\s*\(((?:[^()]|\([^()]*\))*)\)(?:[^,]*?\bAS\s+\[?([A-Za-z_][\w ]*?)\]?(?=\s*(?:,|\bFROM\b|$)))?/gi)) {
    for (const k of kindOf(m[2])) inner.add(k)
    if (m[3]) for (const k of kindOf(m[3])) aliases.add(k)
  }
  const kinds = inner.size ? inner : aliases
  if (!kinds.size) return null
  if (kinds.size > 1) return 'mixed'
  return [...kinds][0]
}

/** The line that tells the narrative the unit, from measureUnitFromSql. */
export function buildUnitNote(sql, currencySymbol = 'Rs') {
  const unit = measureUnitFromSql(sql)
  const ignore = ' The question may name another unit carried from earlier in the conversation: ignore it; name a unit only as given here, in the headings, the column names and the text.'
  if (unit === 'cartons') return `\n\n📏 UNIT (from the query): the figures are cartons. Never write ${currencySymbol} for them.${ignore}`
  if (unit === 'units') return `\n\n📏 UNIT (from the query): the figures are units (pieces). Never write ${currencySymbol} or cartons for them.${ignore}`
  if (unit === 'money') return `\n\n📏 UNIT (from the query): the figures are money, in ${currencySymbol}. Never call them cartons or units.${ignore}`
  if (unit === 'mixed') return `\n\n📏 UNIT (from the query): the columns mix money and quantities; take each column's unit from its own name, never from the question.`
  return `\n\n📏 UNIT: the query does not say what unit the figures are in. Do not call them cartons or units, and use ${currencySymbol} only for columns whose names say amount, value, sales, budget or revenue.`
}

export function buildTruncationNote(sql) {
  if (!sql || typeof sql !== 'string') return ''

  // Ignore anything inside quotes or comments so a literal never trips this.
  const cleaned = sql
    .replace(/'[^']*'/g, "''")
    .replace(/--[^\n]*/g, '')
    .replace(/\/\*[\s\S]*?\*\//g, '')

  let limit = null
  let m
  if ((m = cleaned.match(/\bTOP\s*\(\s*(\d+)\s*\)/i)) || (m = cleaned.match(/\bTOP\s+(\d+)\b/i))) limit = +m[1]
  else if ((m = cleaned.match(/\bLIMIT\s+(\d+)\b/i))) limit = +m[1]
  else if ((m = cleaned.match(/\bFETCH\s+(?:FIRST|NEXT)\s+(\d+)\s+ROWS?\b/i))) limit = +m[1]

  if (!limit) return ''

  const subject = limit === 1 ? 'ONLY THE SINGLE HIGHEST-RANKED ROW' : `ONLY THE TOP ${limit} ROWS`
  return `\n\n⚠️ TRUNCATED RESULT: the query returned ${subject}. Other rows exist in the data and were not requested. Describe this as the top ${limit === 1 ? 'result' : limit}, and NEVER say or imply it is the only one, the sole contributor, the complete list, or that no other values appear in the data.`
}

// Switch promptCaching (llmProvider.withPromptCache): the answer writer's
// system message is the same fixed instructions answer after answer, so it is
// kept in the cache; one session keeps every answer on the provider that holds it.
const ANSWER_PROMPT_CACHE = { promptCache: 'system', sessionId: 'answer-formatting' }

export async function formatAnswer(question, sqlResult, sql, stream = false, onChunk = null, extraContext = '', responseLanguage = null, allowedDomains = []) {
  const systemPrompt = promptLoader.getAnswerFormattingSystem()
  const _knownNames = getKnownEntityNames()
  // Domain-scoped currency: a single-domain-restricted user sees THAT domain's
  // currency in the answer. Empty allowedDomains -> global branding (unchanged).
  const _answerBranding = configStore.getEffectiveBranding(allowedDomains)

  let resultSummary = ''

  // Check if multiple result sets exist
  const allResultSets = sqlResult?._allResultSets || (sqlResult ? [sqlResult] : [])
  const isMultiple = sqlResult?._isMultiple || false

  if (isMultiple && allResultSets.length > 1) {
    // Handle multiple result sets - LIMIT data to prevent token overflow
    resultSummary = `Query returned ${allResultSets.length} result sets:\n\n`

    // The agent's parts of one question, each labelled with what it answers.
    // 10 rows a set cut a Baking region breakdown at 10 of its 11 regions.
    const labels = Array.isArray(sqlResult?._partLabels) ? sqlResult._partLabels : null

    // Calculate per-result-set limits
    const maxCharsPerSet = Math.floor(25000 / allResultSets.length)
    const maxRowsPerSet = labels
      ? Math.min(30, Math.floor(100 / allResultSets.length))
      : Math.min(10, Math.floor(50 / allResultSets.length))

    allResultSets.forEach((resultSet, index) => {
      resultSummary += `\n=== Result Set ${index + 1}${labels?.[index] ? `: ${labels[index]}` : ''} ===\n`
      resultSummary += summarizeDataForLLM(resultSet, maxRowsPerSet, maxCharsPerSet)
    })

    resultSummary += labels
      // On QA (3 Nov) one brand-by-region table was read as regions by
      // averaging their growth percentages: E-Commerce "+73%" for a fall of 5.6%.
      ? `\n\nEach result set answers the part of the question its label names: give each its own section, in this order. Take every figure, growth and share from the rows themselves, never by averaging percentages across rows. Base any explanation or recommendation the question asks for only on these numbers.`
      : `\n\nSummarize the key insights from these ${allResultSets.length} result sets.`
  } else {
    // Single result set. The default row cap (9f8c567 raised it to 60) — the
    // explicit 15 here had kept that fix from ever taking effect.
    resultSummary = summarizeDataForLLM(sqlResult)
  }

  // ── Auto data-range on EMPTY results ──
  // When nothing came back, look up the table's REAL coverage so the answer
  // tells the user what data actually exists (e.g. "latest data is Dec 2025")
  // instead of guessing a period or sending them on a hunt.
  let _emptyRangeHint = ''
  const _rowsForEmptyCheck = sqlResult?._allResultSets
    ? (sqlResult._allResultSets.reduce((n, rs) => n + (Array.isArray(rs) ? rs.length : 0), 0))
    : (Array.isArray(sqlResult) ? sqlResult.length : 0)
  if (_rowsForEmptyCheck === 0 && sql) {
    _emptyRangeHint = await getEmptyResultDataRangeHint(sql)
  }

  // ── One row is not a finding when one row is the only possible outcome ──
  //
  // The completeness rule tells the writer to flag a suspiciously low row
  // count, which is right for a breakdown and wrong for a total: a statement
  // that aggregates with no GROUP BY returns exactly one row no matter how
  // much data it read. The writer took that literally and opened an answer
  // with "Only 1 record was returned for the requested period", which reads as
  // "there is almost no data here" when it says nothing about the data at all.
  //
  // Decided here in JS rather than left to the model, and deliberately
  // conservative: any GROUP BY anywhere in the statement (including inside a
  // CTE) means we stay quiet and the existing rule applies unchanged.
  let _singleRowShapeNote = ''
  if (sql && _rowsForEmptyCheck === 1) {
    const _bare = String(sql).replace(/--[^\n]*/g, ' ').replace(/\/\*[\s\S]*?\*\//g, ' ')
    const _hasGroupBy = /\bGROUP\s+BY\b/i.test(_bare)
    const _hasAggregate = /\b(SUM|COUNT|AVG|MIN|MAX)\s*\(/i.test(_bare)
    if (!_hasGroupBy && _hasAggregate) {
      _singleRowShapeNote = `

=== ABOUT THE ROW COUNT ===
This statement aggregates into a single total and has no GROUP BY, so ONE row
is the only result it could ever return. That one row is a fact about the
QUERY, not about how much data was found. Do NOT write "only 1 record was
returned", do NOT present it as a low or surprising count, and do NOT suggest
the period may be missing data on that basis. Report the figure, and say
plainly which filter produced it.`
    }
  }

  // (helper defined below formatAnswer: extractWhereClauseTexts)
  // Inject current date context so the LLM doesn't hallucinate years (e.g. parse 20260301 as "March 2023").
  // DATEKEY values in the result are integers in YYYYMMDD format and the model needs grounding in today's date.
  // Uses the EFFECTIVE per-domain fiscal year so the narrative describes the SAME
  // fiscal-year period the SQL queried — never an invented one.
  const _dateVars = promptLoader.computeDateVariables(_answerBranding.fiscalYearStartMonth, _answerBranding.timezone)
  let _dateContext = `Today's date: ${_dateVars.CURRENT_DATE} (${_dateVars.CURRENT_MONTH_NAME} ${_dateVars.CURRENT_YEAR}). DATEKEY values in results are integers in YYYYMMDD format — interpret them as actual calendar dates. Do NOT assume dates are in the past based on training data; trust the dates given. "Last month" = ${_dateVars.LAST_MONTH_NAME} ${_dateVars.LAST_MONTH_YEAR}. The FISCAL YEAR starts in ${_dateVars.FISCAL_YEAR_START_MONTH}. The CURRENT fiscal year (${_dateVars.CURRENT_FISCAL_YEAR_LABEL}) runs ${_dateVars.CURRENT_FISCAL_YEAR_HUMAN} (DATEKEY ${_dateVars.CURRENT_FISCAL_YEAR_START}..${_dateVars.CURRENT_FISCAL_YEAR_END}). The PREVIOUS fiscal year (${_dateVars.PREVIOUS_FISCAL_YEAR_LABEL}) runs ${_dateVars.PREVIOUS_FISCAL_YEAR_HUMAN} (DATEKEY ${_dateVars.PREVIOUS_FISCAL_YEAR_START}..${_dateVars.PREVIOUS_FISCAL_YEAR_END}). When labeling a fiscal year period, MATCH the SQL's DATEKEY filter to the correct FY: DATEKEY in ${_dateVars.CURRENT_FISCAL_YEAR_START}..${_dateVars.CURRENT_FISCAL_YEAR_END} → write "${_dateVars.CURRENT_FISCAL_YEAR_HUMAN}"; DATEKEY in ${_dateVars.PREVIOUS_FISCAL_YEAR_START}..${_dateVars.PREVIOUS_FISCAL_YEAR_END} → write "${_dateVars.PREVIOUS_FISCAL_YEAR_HUMAN}". Use month names with a space before the year (e.g. "January 2026"); NEVER write a day directly before a year and NEVER invent different boundaries.`

  // Pin the period label(s) to what the SQL actually queried. Deterministic
  // extraction in JS — separating "what dates ran" from "narrate it" is the
  // same split Snowflake Copilot / Tableau Ask Data use under the hood, and
  // it kills the long-standing bug where the LLM invented a title like
  // "May 2026" for SQL that filtered June 2025.
  // Handles single-period AND multi-period (3-leg UNION ALL) cases, strips
  // SQL comments so example dates in `-- target month: X` don't leak, and
  // bails out on NOT BETWEEN to avoid inverted labels.
  if (sql) {
    _dateContext += buildQueryPeriodBlock(sql, _dateVars.FISCAL_YEAR_START_MONTH_NUM)
    // Scope visibility: quote the SQL's own WHERE clause(s) to the formatter
    // and demand every narrowing condition be stated in plain words. The
    // Karachi incident: an inherited REGION='KARACHI' filter ran, the title
    // said only "June 2026", and the client read city numbers as company
    // totals. Nothing is parsed or interpreted here — the WHERE text itself
    // is the authority, so ANY filter shape (region, product, status code,
    // month arithmetic) in ANY tenant is covered without a pattern list.
    // Formatter-input only: SQL generation and routing are untouched.
    // Kill-switch: llm config `answerScopeBlock: false`.
    try {
      const _scopeCfg = (function() { try { return configStore.getLLMConfig() } catch { return {} } })()
      if (_scopeCfg?.answerScopeBlock !== false) {
        const _wheres = extractWhereClauseTexts(sql)
        if (_wheres.length) {
          // Date keys decoded here rather than left to the model.
          //
          // Asked to put "DATEKEY BETWEEN 20261001 AND 20261021" into plain
          // words, it answered "10 Oct 2026 – 21 Oct 2026" — it read the
          // month as the day. The reader was told twelve days where the
          // query covered twenty-one, which is a wrong number wearing a
          // correct one's clothes. An eight-digit key has one reading and
          // nothing about it needs a model.
          const _MONTHS = ['January', 'February', 'March', 'April', 'May', 'June',
            'July', 'August', 'September', 'October', 'November', 'December']
          const _keys = [...new Set(_wheres.join(' ').match(/\b(?:19|20)\d{6}\b/g) || [])]
            .filter(k => {
              const mo = Number(k.slice(4, 6)); const d = Number(k.slice(6, 8))
              return mo >= 1 && mo <= 12 && d >= 1 && d <= 31
            })
          const _decoded = _keys.length
            ? `\nTHESE DATE KEYS MEAN EXACTLY THIS — use these words, do not re-read the digits:\n` +
              _keys.map(k =>
                `  • ${k} = ${Number(k.slice(6, 8))} ${_MONTHS[Number(k.slice(4, 6)) - 1]} ${k.slice(0, 4)}`
              ).join('\n')
            : ''

          _dateContext += `\n\n🔒 QUERY SCOPE (the SQL's own WHERE conditions — authoritative):
${_wheres.map(w => '  • ' + w).join('\n')}${_decoded}
INSTRUCTION: State every condition above IN PLAIN WORDS so the reader knows
exactly whose and which data this is — put business scopes (region, city,
product, brand, branch, distributor, channel…) in the TITLE when short, else
in the first summary bullet (e.g. "Scope: Karachi region only"). Translate a
technical filter into the business word it stands for, but ONLY for filters
that are actually listed above: describing a condition the SQL does not
contain is a factual error, not a simplification. If a condition concerns
dates, state the period using the decoded dates given above. NEVER present
these numbers as unfiltered company-wide totals when a narrowing condition
exists.`
        }
      }
    } catch { /* scope block must never break formatting */ }
  }

  // Calculator-exact aggregates so the model NEVER does its own arithmetic
  // in the narrative (see computeResultFacts). Injection-only — nothing is
  // enforced, so the worst case is exactly today's behaviour.
  // Kill-switch: llm config `computedFactsBlock: false`.
  try {
    const _factsCfg = (function() { try { return configStore.getLLMConfig() } catch { return {} } })()
    if (_factsCfg?.computedFactsBlock !== false) {
      const _factParts = []
      if (isMultiple && allResultSets.length > 1) {
        allResultSets.forEach((rs, i) => {
          const f = computeResultFacts(rs)
          const label = sqlResult?._partLabels?.[i]
          if (f) _factParts.push(`— Result Set ${i + 1}${label ? `: ${label}` : ''} —\n${f}`)
        })
      } else {
        const f = computeResultFacts(Array.isArray(sqlResult) ? sqlResult : null)
        if (f) _factParts.push(f)
      }
      if (_factParts.length) {
        _dateContext += `\n\n🔒 COMPUTED FACTS (calculator-exact, derived from the full result set):
${_factParts.join('\n')}
INSTRUCTION: If you state any total, sum, average or other aggregate of the
shown data, take the figure ONLY from the lines above — NEVER calculate
numbers yourself. If a figure you would need is not listed, omit that
statement rather than computing it. Only mention a total/average where the
question calls for it and it is meaningful for the metric (do not total
percentages, ratios or averages).`
      }
    }
  } catch { /* facts block must never break formatting */ }

  // Resolve the effective response language (caller override OR admin default).
  // Append the directive to BOTH the system prompt and the user content tail
  // — single placement is often ignored when the user content is long.
  const _effectiveLang = resolveResponseLanguage(responseLanguage)
  const _langDirective = buildResponseLanguageDirective(_effectiveLang)
  const _finalSystemPrompt = _langDirective ? `${systemPrompt}${_langDirective}` : systemPrompt

  // A truncated result set must not be narrated as the whole truth. A channel
  // question answered by SELECT TOP (1) came back as "Retail is the sole
  // contributor — no other channels appear in the dataset", which was false:
  // the other channels existed, the query simply did not ask for them. The
  // model cannot see the SQL, so it has no way to know the list was cut.
  const _truncationNote = buildTruncationNote(sql)
  const _unitNote = buildUnitNote(sql, _answerBranding.currencySymbol || 'Rs')

  const messages = [
    { role: 'system', content: _finalSystemPrompt },
    {
      role: 'user',
      content: `Original question: "${question}"${_truncationNote}${_unitNote}\n\n📅 DATE CONTEXT: ${_dateContext}\n\n⚠️ CURRENCY: Use "${(_answerBranding.currencySymbol || 'Rs')}" for ALL monetary values (${(_answerBranding.currency || 'PKR')}). Do NOT use ₹ or any other symbol. The symbol goes BEFORE the number (${(_answerBranding.currencySymbol || 'Rs')} 3.65B — never 3.65B ${(_answerBranding.currencySymbol || 'Rs')}), and every large number, money or not, rolls up to the largest unit that leaves it under 1000, carrying 2 decimals: ${(_answerBranding.currencySymbol || 'Rs')} 3.65B rather than ${(_answerBranding.currencySymbol || 'Rs')} 3,654M, and 1.05M units rather than 1,049K units.\n\nResults:\n${resultSummary}${_singleRowShapeNote}${extraContext}\n\n🚫 STRICT RULES (override anything else):\n- NEVER mention column names, table names, JOINs, NULL filters, or any SQL/database terms\n- NEVER add up or average a column that is a percentage, a ratio, a share or an average. Three branches at 99%, 98% and 99% do not total 296% of anything, and such a total is always meaningless and usually wrong as well — the stored value may be 0.99 while the table shows 99%, so the "total" ends up disagreeing with the rows right above it. Report the range, the highest and lowest, or a weighted figure the data actually supports; if the data does not support one, say nothing.
- Any figure you state in prose MUST match what the table shows, to the same scale and the same number of decimals. A reader who sees 99.61% in a row and 2.98% in a summary stops trusting both.
- NEVER illustrate with example values that are not in the results above. If the statement matched on a text pattern, name the pattern in plain words and stop there — inventing plausible-looking product, branch or customer names to show what \"might\" have matched presents guesses as data\n- NEVER show code blocks, SQL examples, or "suggested query" sections\n- If results are empty: say "No data found for [period]" where [period] comes ONLY from the 🔒 QUERY PERIOD METADATA block above (the SQL's ACTUAL filter). If that block says the SQL has NO date filter, write "No data found in the available data" — do NOT name any month, fiscal-year or calendar-year range. NEVER take the period from the fiscal-year context lines — they exist only for interpreting DATEKEY values.${_emptyRangeHint ? ' ' + _emptyRangeHint : ' Then suggest a broader date range.'} Do NOT explain technical reasons\n\nPlease format these results into a clear, helpful business response.${_langDirective}`
    }
  ]

  console.log(`🔍 [formatAnswer] Calling LLM provider for answer formatting. Data rows: ${sqlResult?.length || 0}`)

  // Stream the model's output LIVE (no extra wait / no longer "Crafting…"), but
  // hold back a small trailing window so a brand name — which can span chunk
  // boundaries — is repaired BEFORE it is shown. Real-time typing is preserved AND
  // "Hilbert" never reaches the user or the persisted message. The repair is a
  // microsecond regex, so this adds no perceptible time.
  if (stream && onChunk) {
    let response
    let buf = ''
    const HOLDBACK = 64
    const flush = (final) => {
      buf = repairBrandNames(buf, _knownNames)
      if (final) {
        if (buf) { onChunk(buf); buf = '' }
        return
      }
      if (buf.length <= HOLDBACK) return
      const sp = buf.lastIndexOf(' ', buf.length - HOLDBACK) // never split mid-word
      if (sp <= 0) return
      onChunk(buf.slice(0, sp + 1))
      buf = buf.slice(sp + 1)
    }
    try {
      response = await llmProvider.streamChat(messages, { task: 'answerFormatting', maxTokens: configStore.getLLMConfig()?.answerFormattingMaxTokens ?? 4000, ...ANSWER_PROMPT_CACHE }, (chunk) => {
        buf += chunk
        flush(false)
      })
      console.log(`✅ [formatAnswer] Streamed response. Content length: ${response.content?.length || 0}`)
    } catch (formatError) {
      console.error(`❌ [formatAnswer] LLM streaming call failed:`, formatError.message)
      throw formatError
    }
    flush(true) // release the repaired remainder
    console.log('[LLM] formatAnswer actual usage:', JSON.stringify(response.usage))
    if (response && typeof response.content === 'string') response.content = repairBrandNames(response.content, _knownNames)
    return response
  }

  // Non-streaming fallback (for non-streaming callers)
  let response
  try {
    response = await llmProvider.chat(messages, { task: 'answerFormatting', maxTokens: configStore.getLLMConfig()?.answerFormattingMaxTokens ?? 4000, ...ANSWER_PROMPT_CACHE })
    console.log(`✅ [formatAnswer] LLM response received. Content length: ${response.content?.length || 0}`)
  } catch (formatError) {
    console.error(`❌ [formatAnswer] LLM provider call failed:`, formatError.message)
    throw formatError
  }
  console.log('[LLM] formatAnswer actual usage:', JSON.stringify(response.usage))
  if (response && typeof response.content === 'string') response.content = repairBrandNames(response.content, _knownNames)
  return response
}

/**
 * Suggest better questions when the original couldn't be answered
 */
export async function suggestBetterQuestions(question, error) {
  const systemPrompt = promptLoader.getPromptWithPlaceholders('questionRephrasing')

  const messages = [
    { role: 'system', content: systemPrompt },
    {
      role: 'user',
      content: `The user asked: "${question}"\n\nThis resulted in an error: ${error}\n\nSuggest 2-3 alternative ways to ask this question.`
    }
  ]

  return await llmProvider.chat(messages, { task: 'conversational' })
}

/**
 * Check if the last assistant message in history was a forecast answer
 */
function lastMessageWasForecast(history) {
  if (!history || history.length === 0) return false
  // Walk backwards to find last assistant message
  for (let i = history.length - 1; i >= 0; i--) {
    const msg = history[i]
    if (msg.role === 'assistant') {
      const content = (msg.content || '').toLowerCase()
      // Forecast answers contain these distinctive markers from our prompt template
      return content.includes('key drivers') ||
             content.includes('what to watch') ||
             content.includes('forecast') ||
             content.includes('anomal') ||
             content.includes('external factor') ||
             content.includes('seasonalit')
    }
  }
  return false
}

// ==================== LLM-PRIMARY QUERY CLASSIFICATION ====================

const VALID_QUERY_TYPES = ['data_query', 'predict', 'trend', 'why_analysis', 'scenario', 'factor_decomposition', 'conversational']
const FORECAST_TYPES = ['predict', 'trend', 'why_analysis', 'scenario', 'factor_decomposition']

// Classification cache — avoids duplicate LLM calls for same message
const _classifyCache = new Map()
const CLASSIFY_CACHE_TTL = 60000 // 1 minute
const CLASSIFY_CACHE_MAX = 100

function _getClassifyCacheKey(message, history) {
  const historyTail = history.slice(-2).map(m => (m.content || '').substring(0, 50)).join('|')
  return `${message.substring(0, 200)}::${historyTail}`
}

function _getCachedClassification(key) {
  const entry = _classifyCache.get(key)
  if (entry && Date.now() - entry.ts < CLASSIFY_CACHE_TTL) return entry.result
  if (entry) _classifyCache.delete(key)
  return null
}

function _setCachedClassification(key, result) {
  // Evict oldest if cache full
  if (_classifyCache.size >= CLASSIFY_CACHE_MAX) {
    const firstKey = _classifyCache.keys().next().value
    _classifyCache.delete(firstKey)
  }
  _classifyCache.set(key, { result, ts: Date.now() })
}

/**
 * Classify query using LLM (primary classification method) — with cache
 */
async function classifyQueryWithLLM(message, history = []) {
  const cacheKey = _getClassifyCacheKey(message, history)
  const cached = _getCachedClassification(cacheKey)
  if (cached) {
    console.log(`⚡ [LLM Classify] Cache hit: "${message.substring(0, 40)}" → ${cached.type}`)
    return cached
  }

  try {
    // History is ONLY for resolving genuine follow-ups (e.g. "and for last
    // month?"). Feed in just the recent USER questions that are themselves
    // data-style — drop assistant replies (their conversational deflections
    // drag the classifier toward "conversational") and drop greetings / help /
    // off-topic chit-chat. This kills the "once conversational, always
    // conversational" stickiness without losing real follow-up context.
    const historyContext = history
      .filter(m => m && m.role === 'user' && (m.content || '').trim()
        && !isConversationalMessage(m.content)
        && !OFF_TOPIC_PATTERNS.some(p => p.test(m.content)))
      .slice(-3)
      .map(m => `earlier question: ${(m.content || '').substring(0, 100)}`)
      .join('\n')

    const response = await llmProvider.chat([
      {
        role: 'system',
        content: `You are a query classifier for a data analytics system. Classify the user's question into exactly one type.

⛔ PRIORITY RULE — read FIRST: Judge the CURRENT question on its OWN merits. The recent conversation (if shown below) is CONTEXT ONLY — never classify the current question as "conversational" just because earlier replies were greetings or small talk. A data question is still a data question after chit-chat.

Types:
- "data_query" — Questions about BUSINESS DATA stored in the configured database — sales, customers, products, distributors, stores, regions, revenue, cost, profit, margin, profitability, orders, inventory, performance, operational metrics (timings, durations, counts, rates, KPIs), etc. The answer comes from the database's own tables. Aggregations, comparisons, rankings, growth rates, MoM/YoY, ratios all count. (e.g., "Show top 10 products", "What were total sales last month?", "Compare sales by region", "What is the growth rate for each product?", "Which company has the highest profit margin?")
  MULTI-ENTITY / MULTI-COMPANY: an organizational grouping in the question — "which company / business unit / division / subsidiary / brand / branch / store / region has the highest <metric>" — is a data_query. Words like "company" or "business unit" are a GROUPING DIMENSION over the database (in a multi-company database they name the business units inside it), NOT a general-knowledge subject. Never route these to conversational.

  IMPORTANT EXCLUSIONS — these are NOT "data_query", classify as "conversational" instead:
  • General knowledge questions: "Who is the president of Pakistan?", "What's the capital of France?", "When did World War 2 end?" — answer would come from world knowledge, NOT from this company's database.
  • Math / calculations: "What is 2+2?", "Calculate 15% of 200" — no database lookup needed; the SQL path would just wrap a literal answer.
  • Jokes / casual entertainment: "Tell me a joke", "Sing a song", "Write a poem" — completely off-topic for a business analytics tool.
  • Language / capability questions about the assistant itself: "Do you speak English?", "What languages do you support?", "How smart are you?" — these are about the assistant, not the data.
  • Programming / tech questions unrelated to the business: "How do I write a Python loop?", "Explain blockchain" — off-topic.
  • Weather / news / current events: "What's the weather today?", "Latest news?" — not in the company's database.

  Rule of thumb: route to "conversational" ONLY for the off-topic categories listed above (general knowledge, math, jokes, assistant-capability, unrelated tech, weather/news). Do NOT try to judge whether a specific metric or column actually exists in the schema — that is decided downstream, not here. A question that names ANY business metric or entity (sales, revenue, profit, margin, cost, customers, products, companies, branches, etc.) is a data_query even if you are unsure the exact data is present. When a question is business-flavoured but you are unsure, choose "data_query", never "conversational".
- "predict" — Future predictions and forecasts that require statistical modeling (e.g., "What will sales be next quarter?", "Forecast revenue for next 6 months", "Predict demand for next year")
- "trend" — Requests to visualize or analyze a time-series trend line, NOT computed metrics. Use ONLY when the user explicitly wants to see a trend chart or pattern over time. (e.g., "Show me the sales trend over the past year", "How have orders changed over time?", "Display the monthly revenue trend")
- "why_analysis" — Root cause analysis, diagnostics for an OBSERVED CHANGE in actual data (e.g., "Why did revenue drop?", "What caused the spike in March?", "Explain the decline"). The user is asking WHY a real, computed metric moved.

  IMPORTANT EXCLUSION — these are NOT "why_analysis", classify as "data_query" instead:
  • "Why is January data missing?" / "Why no data for April?" / "Why are January-April sales empty?" — this is a DATA-COVERAGE question (does the data exist?), not a root-cause question about a moved metric. The right answer is to show MIN/MAX/COUNT of the date column, NOT a diagnostic MoM analysis on a different period.
  • "Why is X blank/null/zero?" when X refers to a period — same: data-coverage question.
  • If the user is asking about ABSENCE of data for a specified period, route to "data_query". Only route to "why_analysis" when the user is asking about a NUMBER that actually moved.
- "scenario" — What-if and hypothetical analysis (e.g., "What if prices increase 10%?", "Simulate a 20% growth scenario")
- "factor_decomposition" — Breaking down drivers/factors of a metric (e.g., "What factors drove growth?", "Break down the revenue change")
- "conversational" — ONLY pure greetings, thanks, help requests, or small talk that names NO business metric, entity, product, place, or operation (e.g., "Hi", "What can you do?", "Help"). ⚠️ If the question references ANY business metric, entity, product, store, region, time, duration, count, or operation → it is "data_query", NOT conversational — even if the wording is terse.

IMPORTANT: Questions asking for growth rate, percentage change, increase/decrease, or comparison between periods should be "data_query" — these are SQL-computable metrics, NOT trend analysis or forecasting.

${historyContext ? `Recent conversation (context only — classify the CURRENT question on its own merits):\n${historyContext}\n` : ''}
⚠️ FRAGMENT ROUTING RULE: if the CURRENT message is a FOLLOW-UP FRAGMENT and the recent conversation above shows data questions, classify it as "data_query" (the fragment continues that data conversation — "also freshup" after a product-sales question IS a data query about freshup). Never classify such fragments as "conversational".

ALSO judge, independently of type: is the CURRENT message SELF-CONTAINED (it fully states its own subject), or a FOLLOW-UP FRAGMENT that leans on the earlier conversation to be understood? Fragments include continuations and modifiers in any language — "also freshup", "against sales", "along with the top selling product", "or lowest wali bhi bataou", "per unit main", "in percentage of total", "also tell me its sales of july 2026 along with number of distributors". If NO earlier questions are shown above, followUp is always false.

ALSO extract "entities": the words/phrases in the CURRENT message that name a CONCRETE business thing — a product, brand, branch, store, city, region, distributor, customer, channel or company — copied in the user's own spelling. Do NOT include pronouns or references (both, them, its, these, dono, unka), time words (June, MOM, YoY, monthly, 2026), metrics (sales, cartons, revenue), or question scaffolding (top, compare, wise, breakup). Empty list when the message names none.

Respond with ONLY valid JSON (no markdown): { "type": "<type>", "confidence": <0.0-1.0>, "followUp": <true|false>, "entities": ["<word>", ...] }`
      },
      { role: 'user', content: message }
      // reasoningEffort low: on reasoning-model installs (gpt-oss-120b) hidden
      // thinking tokens both eat the 500-token budget and turn a ~1s classify
      // into 10-40s when OpenRouter falls back to a slow provider. Low effort
      // caps that; a no-op on non-reasoning models. Same pattern as the gate.
    ], { task: 'conversational', temperature: 0, maxTokens: 500, reasoningEffort: 'low' })

    const jsonMatch = response.content.match(/\{[\s\S]*\}/)
    if (jsonMatch) {
      const parsed = JSON.parse(jsonMatch[0])
      if (VALID_QUERY_TYPES.includes(parsed.type) && typeof parsed.confidence === 'number') {
        parsed.followUp = typeof parsed.followUp === 'boolean' ? parsed.followUp : null
        parsed.entities = Array.isArray(parsed.entities) ? parsed.entities.filter(e => typeof e === 'string' && e.trim()).slice(0, 10) : null
        console.log(`🧠 [LLM Classify] "${message.substring(0, 60)}" → ${parsed.type} (${(parsed.confidence * 100).toFixed(0)}%)`)
        _setCachedClassification(cacheKey, parsed)
        return parsed
      }
    }
  } catch (err) {
    console.warn(`🧠 [LLM Classify] Failed, falling back to regex: ${err.message}`)
  }
  return null
}

// ==================== METRIC AVAILABILITY GATE (anti-fabrication) ====================
// Stops the "asked for a metric that doesn't exist → silently substitute a real column
// and relabel it" failure (e.g. "share budget" returning royalty-sales labeled "Budget").
// GENERIC: judges the user's CORE metric against the real schema vocabulary for the
// domains the user can see — not budget-specific. Fails OPEN on any error/uncertainty,
// so a legitimate question is NEVER blocked. Kill-switch: forecastConfig.metricAvailabilityGate = false.

const _metricGateCache = new Map()
// 10 min: the verdict depends only on the schema vocabulary + the question, and
// the schema changes rarely. At the old 60s nearly every real question missed
// the cache and paid a fresh LLM round-trip. Worst case after an admin ADDS a
// metric to the schema, its verdict can stay stale for up to this long.
const METRIC_GATE_TTL = 600000
const METRIC_GATE_MAX = 100

function _metricGateKey(message, allowedDomains) {
  return `${(allowedDomains || []).slice().sort().join(',')}::${message.substring(0, 200)}`
}

/**
 * Compact "available measures & entities" vocabulary for the domains the user can
 * query, straight from the live schema (same source the SQL generator sees). Returns
 * '' when no schema is configured (caller then fails open).
 */
function buildMetricVocabulary(allowedDomains = []) {
  let schema
  try { schema = configStore.getSchema() } catch { return '' }
  if (!schema || !Array.isArray(schema.tables) || schema.tables.length === 0) return ''
  const restrict = Array.isArray(allowedDomains) && allowedDomains.length > 0
  const domSet = new Set((allowedDomains || []).map(d => (d || '').trim()))
  const tables = schema.tables.filter(t => {
    if (t.includeInPrompt === false) return false
    if (!restrict) return true            // unrestricted user → all domains
    return domSet.has((t.domain || '').trim())
  })
  if (tables.length === 0) return ''
  const lines = []
  for (const t of tables) {
    const cols = Array.isArray(t.columns) ? t.columns : []
    if (cols.length === 0) continue
    const label = t.displayName || t.name
    const colStr = cols
      .map(c => (c.description ? `${c.name} (${String(c.description).slice(0, 60)})` : c.name))
      .join(', ')
    lines.push(`- ${label}: ${colStr}`)
  }
  return lines.join('\n')
}

/**
 * Decide whether the user's CORE requested metric exists in the schema.
 * Always resolves; fails OPEN (answerable:true) on any error/uncertainty.
 * @returns {Promise<{answerable:boolean, requested?:string, available?:string[]}>}
 */
async function assessMetricAvailability(message, { allowedDomains = [] } = {}) {
  try {
    // On/off switch. Primary source is the LLM Settings tab
    // (llmConfig.metricAvailabilityGate); forecastConfig is kept as a fallback so
    // any deployment already toggled via that older key keeps its setting. When
    // neither is set the gate defaults ON. This ONLY decides whether the gate
    // runs — the answerability judgement below is unchanged.
    const _gateFlag = (function () {
      try {
        const l = configStore.getLLMConfig() || {}
        if (typeof l.metricAvailabilityGate === 'boolean') return l.metricAvailabilityGate
        const f = configStore.getForecastConfig() || {}
        if (typeof f.metricAvailabilityGate === 'boolean') return f.metricAvailabilityGate
      } catch { /* fall through to default-on */ }
      return true
    })()
    if (_gateFlag === false) return { answerable: true }   // gate OFF → straight to SQL generation

    const vocab = buildMetricVocabulary(allowedDomains)
    if (!vocab) return { answerable: true }   // no schema knowledge → never block

    const key = _metricGateKey(message, allowedDomains)
    const cached = _metricGateCache.get(key)
    if (cached && Date.now() - cached.ts < METRIC_GATE_TTL) return cached.v

    const response = await llmProvider.chat([
      {
        role: 'system',
        content: `You are an answerability checker for a business-intelligence assistant. Decide ONE thing: can the user's question be answered from the AVAILABLE DATA below — fully or even partially?

AVAILABLE DATA (tables → columns) — the ONLY source of truth. It may describe ANY business domain (sales, HR, finance, inventory, healthcare, logistics — whatever is listed below is what exists):
${vocab}

PRINCIPLES — apply in order. There is NO fixed list of allowed or blocked words; every judgment is made against the AVAILABLE DATA above.
1. DEFAULT IS answerable:true. Answer false ONLY in the narrow case of principle 5.
2. VAGUE / BROAD / CATEGORY questions are ALWAYS answerable:true. If the question does not name ONE specific measurable concept — it uses category words like "metrics", "KPIs", "stats", "numbers", "details", "info", "insights", "performance", "efficiency", "overview", "summary", "report", "analysis" (or their equivalent in any language) — then nothing specific can be missing; the downstream system decides what to show. An entity plus a category word ("store efficiency", "customer insights", "rider stats") is STILL a category question: the entity is just a dimension.
3. DERIVED CONCEPTS are answerable:true. If the concept can be COMPUTED from ANY combination of the columns above — filtering, counting, ratios, date math, grouping, period comparisons, history analysis (churn, retention, aging, frequency, lifetime value, peaks, seasonality, cohorts, rates — or whatever the equivalent derivations are for THIS dataset's domain) — it is answerable even though no column carries that exact name.
4. LANGUAGE- AND WORDING-AGNOSTIC: the user may write in English, Urdu, Roman Urdu, or a mix, with typos and slang ("buddged" means budget, "churn batao" means churn analysis). Judge the CONCEPT they mean, never the exact wording. The same concept must get the same verdict in every language.
5. Answer answerable:false ONLY when BOTH hold:
   (a) the question names ONE SPECIFIC concrete concept (not a category word), AND
   (b) answering it requires a KIND of data that appears NOWHERE in the AVAILABLE DATA and cannot be derived from any combination of it — a concept this dataset simply does not contain.
   Judge (b) strictly against the AVAILABLE DATA above, never against assumptions about what businesses usually track. The SAME question flips with the schema: a question about employee pay is unanswerable when the data holds only sales tables, but fully answerable when a payroll/HR table is listed; a question about sales revenue is answerable in a sales dataset but unanswerable in a pure HR dataset. Planned/target figures (budgets, quotas, forecasts entered by management) are unanswerable ONLY if no such planning data is listed above.
6. Dimensions, time periods, rankings, growth %, "share of", comparisons and filters NEVER make a question unanswerable — ignore them and judge only the core concept. The same goes for HOW the user wants it processed: forecasts, predictions, what-if scenarios, trends, projections and simulations are COMPUTED FROM historical data — if the underlying concept exists (or is derivable) in the AVAILABLE DATA, a request to forecast/simulate/project it is answerable:true. Never answer false because future values are not stored; judge only whether the concept's HISTORY exists.
7. Data-coverage questions ("which months do we have data for?", "kab tak ka data hai?") are always answerable.
8. When genuinely unsure → answerable:true. A false ALLOW costs little; a false BLOCK breaks a legitimate question.

Respond with ONLY valid JSON (no markdown), nothing else: {"answerable":true} OR {"answerable":false,"requested":"<the missing concept, 1-4 words>"}. Keep it minimal — do NOT add any other keys or lists.`
      },
      { role: 'user', content: message }
      // maxTokens 500 + low reasoning effort: gpt-oss-class reasoning models burn
      // hidden "thinking" tokens first; at 250 the JSON verdict for a NOT-in-schema
      // metric gets truncated (finish=length, empty content) → gate would silently
      // fail open. 500 + low effort leaves ample room and keeps the check fast.
    ], { task: 'conversational', temperature: 0, maxTokens: 500, reasoningEffort: 'low' })

    let verdict = { answerable: true }
    const m = response.content.match(/\{[\s\S]*\}/)
    if (m) {
      const parsed = JSON.parse(m[0])
      if (parsed && parsed.answerable === false) {
        verdict = {
          answerable: false,
          requested: typeof parsed.requested === 'string' ? parsed.requested.slice(0, 60) : 'that metric'
        }
      }
    }
    if (_metricGateCache.size >= METRIC_GATE_MAX) _metricGateCache.delete(_metricGateCache.keys().next().value)
    _metricGateCache.set(key, { v: verdict, ts: Date.now() })
    if (!verdict.answerable) console.log(`🛑 [MetricGate] "${message.substring(0, 60)}" → metric not in schema: ${verdict.requested}`)
    return verdict
  } catch (err) {
    console.warn(`🛑 [MetricGate] check failed, failing open: ${err.message}`)
    return { answerable: true }
  }
}

/**
 * Honest, generic message shown when the requested metric is not in the schema.
 * No SQL, no fabricated table — states plainly what is NOT tracked and what IS.
 */
function buildUnanswerableMessage(verdict) {
  let companyName = 'this system'
  try { companyName = configStore.getBranding?.()?.companyName || companyName } catch { /* default */ }
  const requested = verdict.requested || 'that metric'
  return `I checked, but **${requested}** is not tracked in ${companyName}'s data — there is no such measure in the current schema, so I can't report it, and I won't substitute a different number in its place. If you meant one of the measures we do track, tell me which and I'll pull it right away.`
}

function isForecastQuestionRegex(message, history = []) {
  for (const pattern of SCENARIO_PATTERNS) { if (pattern.test(message)) return true }
  for (const pattern of FORECAST_PATTERNS) { if (pattern.test(message)) return true }
  for (const pattern of WHY_ANALYSIS_PATTERNS) { if (pattern.test(message)) return true }
  for (const pattern of TREND_PATTERNS) { if (pattern.test(message)) return true }
  if (lastMessageWasForecast(history)) {
    for (const pattern of FORECAST_FOLLOWUP_PATTERNS) { if (pattern.test(message)) return true }
  }
  return false
}

function detectForecastTypeRegex(message, history = []) {
  for (const pattern of SCENARIO_PATTERNS) { if (pattern.test(message)) return 'scenario' }
  for (const pattern of WHY_ANALYSIS_PATTERNS) { if (pattern.test(message)) return 'why_analysis' }
  if (lastMessageWasForecast(history)) {
    for (const pattern of FORECAST_FOLLOWUP_PATTERNS) { if (pattern.test(message)) return 'factor_decomposition' }
  }
  for (const pattern of FORECAST_PATTERNS) { if (pattern.test(message)) return 'predict' }
  for (const pattern of TREND_PATTERNS) { if (pattern.test(message)) return 'trend' }
  return 'predict'
}

// Figures the data already holds for a period still to come: next month's
// target is a data question, however forward-looking the words are.
const PLANNED_FIGURE = /\b(target|targets|budget|budgeted|plan|planned|quota)\b/i
// Asks for a number that does not exist yet, in so many words. Deliberately
// narrower than FORECAST_PATTERNS, which also matches "in 2026 ... sales" --
// a question about the past, and not one to hand to the forecast engine.
const EXPLICIT_FORECAST = [
  /\bproject(ion|ions|ed)\b.*\b(next|coming|upcoming|future)\b/i,
  /\bwhat\s+will\b.*\b(be|look|happen|sell|grow|reach)\b/i,
  /\b(expect|expected|estimate|estimated)\b.*\b(next|coming|upcoming|future)\b/i,
  /\b(next|coming|upcoming)\s+(\d+\s+|few\s+|several\s+)?(day|days|week|weeks|month|months|quarter|quarters|year|years)\b/i,
  /\bfuture\s+(sales|revenue|growth|orders|demand|performance)\b/i,
  /\brest\s+of\s+(the\s+)?(month|quarter|year)\b/i,
]

/**
 * The forecast type a question asks for plainly enough to override a plan that
 * called it ordinary data -- the analyst agent answered "forecast the next six
 * months" with a twelve-month average times six (QA and UAT, 2 Nov), a made-up
 * number with no trend, seasonality or error bound, presented as a forecast.
 * Only unmistakable intent counts; anything else returns null and the plan
 * stands. Diagnostics ("why did it drop") are not included: the agent has its
 * own kind for those.
 *
 * @returns {'predict'|'trend'|'scenario'|null}
 */
export function agentForecastKind(message) {
  const m = String(message || '')
  const named = /\b(forecast|forecasts|forecasting|forecasted|predict|predicts|prediction|predictions)\b/i.test(m)
  if (!named && PLANNED_FIGURE.test(m)) return null
  for (const pattern of SCENARIO_PATTERNS) { if (pattern.test(m)) return 'scenario' }
  if (named) return 'predict'
  for (const pattern of EXPLICIT_FORECAST) { if (pattern.test(m)) return 'predict' }
  for (const pattern of TREND_PATTERNS) { if (pattern.test(m)) return 'trend' }
  return null
}

/**
 * A plain "why" question about a change: a why word (why / kyun / wajah /
 * reason / what caused) and a change word (low, drop, fell, decline, kam,
 * gira, rose, grew, jump ...). It goes to the diagnostic engine without the
 * analyst agent, which sent the same question to the engine one time and to a
 * KPI table the next (UAT, 7 Nov). A forecast or a what-if is not one.
 */
const WHY_WORD = /\b(why|kyun|kyu|kyon|kiun|wajah|wja|reason|reasons|what\s+caused|cause\s+of|explain\s+(?:the\s+)?(?:drop|decline|fall|dip|increase|rise|change))\b/i
const CHANGE_WORD = /\b(low|lower|lowest|drop|drops|dropped|dropping|decline|declined|declining|decrease|decreased|fall|falls|fell|fallen|falling|down|dip|dipped|slump|slumped|weak|weaker|poor|less|kam|kami|gir|gira|giri|gire|high|higher|highest|rise|rose|risen|increase|increased|grow|grew|grown|growth|up|jump|jumped|spike|spiked|surge|surged|zyada|zaida|barh|barha|barhi|barhe|change|changed)\b/i
export function isWhyQuestion(message) {
  const m = String(message || '')
  if (!WHY_WORD.test(m) || !CHANGE_WORD.test(m)) return false
  return !agentForecastKind(m)
}

/**
 * Unified classify: returns { isForecast, forecastType } in ONE call (no duplicates)
 *
 * Strategy: REGEX FIRST (instant, free), LLM only for ambiguous cases.
 * - If regex confidently matches a forecast type → use it (no LLM needed)
 * - If regex says "not forecast" but message is ambiguous → ask LLM
 * - This saves 1-2s on ~80% of questions that regex handles fine
 */
export async function classifyQuery(message, history = []) {
  const fc = configStore.getForecastConfig()
  const useLlm = fc.useLlmClassification !== false

  // Step 1: Try regex first (instant, zero cost)
  const regexIsForecast = isForecastQuestionRegex(message, history)

  if (regexIsForecast) {
    // Regex confidently matched a forecast pattern — no LLM needed
    const forecastType = detectForecastTypeRegex(message, history)
    console.log(`⚡ [Classify] Regex match: "${message.substring(0, 50)}" → ${forecastType}`)
    return { isForecast: true, forecastType, queryType: forecastType, confidence: 0.8 }
  }

  // Step 2: Regex says "not forecast" — check if LLM might disagree for ambiguous cases
  if (useLlm) {
    // Only call LLM for messages that MIGHT be forecast but regex missed
    // Skip LLM for obviously simple data queries (saves tokens + time)
    const isObviousDataQuery = /^(show|list|get|give|display|count|how many|what are|what is|which|top \d+|total|sum|average)\b/i.test(message)
      && !/\b(trend|over time|next|future|predict|forecast|why|what if|growth|decline|increase|decrease|change|compar)/i.test(message)

    if (!isObviousDataQuery) {
      const llmResult = await classifyQueryWithLLM(message, history)
      if (llmResult && llmResult.confidence >= 0.7) {
        const isForecast = FORECAST_TYPES.includes(llmResult.type)
        console.log(`🧠 [Classify] LLM override: "${message.substring(0, 50)}" → ${llmResult.type} (${(llmResult.confidence * 100).toFixed(0)}%)`)
        return { isForecast, forecastType: isForecast ? llmResult.type : 'data_query', queryType: llmResult.type, confidence: llmResult.confidence }
      }
    } else {
      console.log(`⚡ [Classify] Obvious data query, skipping LLM: "${message.substring(0, 50)}"`)
    }
  }

  return { isForecast: false, forecastType: 'data_query', queryType: 'data_query', confidence: 0.6 }
}

/**
 * Check if message is a forecast/why/trend/scenario question
 * LLM-primary with regex fallback (uses cached classification)
 */
export async function isForecastQuestion(message, history = []) {
  const result = await classifyQuery(message, history)
  return result.isForecast
}

/**
 * Detect the type of forecast question
 * LLM-primary with regex fallback (uses cached classification)
 */
export async function detectForecastType(message, history = []) {
  const result = await classifyQuery(message, history)
  return result.forecastType
}

/**
 * Generate SQL specifically for forecast/time-series analysis
 */
export const FORECAST_NO_SQL = "I couldn't write a time series for that question — most likely the data doesn't hold it, or the question needs the business, the measure or the period named."

export async function generateForecastSql(question, history = [], userRole = null, forecastConfig = null, targetDomains = null, priorAttempt = null) {
  // Check role-based access
  const accessCheck = schemaConfig.checkRoleBasedAccess(question, userRole)
  if (accessCheck) {
    throw new Error(JSON.stringify({
      type: 'ACCESS_DENIED',
      message: accessCheck.message,
      errorType: accessCheck.errorType,
      suggestions: accessCheck.suggestions
    }))
  }

  const prompt = promptLoader.getForecastSqlGenerationPrompt(question, {
    userRole,
    forecastConfig,
    targetDomains
  })

  const messages = [
    { role: 'system', content: 'You are an expert SQL analyst specializing in time-series data. Generate ONLY COMPLETE, EXECUTABLE SQL queries that return chronological data suitable for trend analysis and forecasting. For aggregate forecasts return 2 columns: period (text) and value (numeric). For dimension-wise forecasts (by region, product, distributor, etc.) return 3 columns: dimension (text), period (text), and value (numeric). No explanations, just complete SQL.' },
    ...history.slice(-6),
    { role: 'user', content: prompt }
  ]

  // Error-feedback self-repair: when a previous attempt's SQL failed (execution or validation),
  // hand the EXACT failure back to the model so it corrects THIS specific error — any error
  // type (syntax, unknown column, type mismatch, …), not a hardcoded pattern. This mirrors the
  // main chat path's executeWithAutoRetry and is what makes the fix generic / future-proof.
  if (priorAttempt && priorAttempt.error) {
    const prevSql = (priorAttempt.sql || '').trim()
    messages.push({
      role: 'user',
      content: `The SQL you generated for this exact request FAILED when run against SQL Server.\n\n${prevSql ? `Failed SQL:\n${prevSql}\n\n` : ''}Database error:\n${String(priorAttempt.error).slice(0, 400)}\n\nReturn ONLY the corrected, complete SQL that fixes the precise cause of this error. Keep the SAME result shape (2 columns: period, value — or 3 columns: dimension, period, value) and the SAME analytical intent. No explanations.`
    })
  }

  const response = await llmProvider.chat(messages, {
    task: 'forecastSqlGeneration',
    temperature: 0.3,
    maxTokens: 8000
  })

  let sql = cleanSqlResponse(response.content)

  // Role-based post-generation check (same as regular SQL)
  if (userRole) {
    const hiddenTables = schemaConfig.getHiddenTablesForRole(userRole)
    if (hiddenTables.length > 0) {
      const sqlLower = sql.toLowerCase()
      for (const hiddenTable of hiddenTables) {
        const tableNameLower = hiddenTable.toLowerCase()
        const tableNameEscaped = escapeRegex(tableNameLower)
        const patterns = [
          new RegExp(`\\bfrom\\s+(\\[)?${tableNameEscaped}(\\])?\\b`, 'i'),
          new RegExp(`\\b(inner|left|right|full|cross)?\\s*join\\s+(\\[)?${tableNameEscaped}(\\])?\\b`, 'i'),
          new RegExp(`\\[${tableNameEscaped}\\]`, 'i')
        ]
        for (const pattern of patterns) {
          if (pattern.test(sqlLower)) {
            throw new Error(JSON.stringify({
              type: 'ACCESS_DENIED',
              message: ACCESS_DENIED_USER_MESSAGE,
              errorType: 'ACCESS_DENIED',
              suggestions: ['Try asking about data you have access to']
            }))
          }
        }
      }
    }
  }

  // ── Period Post-Gen Guard ────────────────────────────────────────────────
  // A forecast needs a time axis. Every shape the prompt defines carries a
  // column aliased `period`; without one the engine has a single point per
  // dimension and cannot forecast anything.
  //
  // The shape that keeps slipping through is the decomposition question —
  // "what drove the growth". It reads like a comparison, so the model writes
  // current-versus-prior sums grouped by the dimension alone:
  //
  //   SELECT 'Brand' AS dimension_type, PRODUCTBRAND AS dim_value,
  //          SUM(CASE WHEN datekey BETWEEN <current> ...) AS cur_sales,
  //          SUM(CASE WHEN datekey BETWEEN <prior>   ...) AS prev_sales
  //
  // Observed live: ARIMA fitted that at MAPE 180.82% and every projection came
  // back as zero, under a confident narrative. A wrong forecast presented
  // calmly is worse than a slow one.
  //
  // Checked in code rather than left to the prompt because the prompt is
  // editable per deployment — this holds whatever prompt is stored.
  let finalSql = sql
  let finalUsage = response.usage
  if (!/\bAS\s+\[?period\]?\b/i.test(sql)) {
    console.warn('🔮 [Period Post-Gen Guard] Forecast SQL has no `period` column — a decomposition is still a time series. Regenerating once.')
    try {
      const correction = `The SQL you produced has NO column aliased \`period\`, so it cannot be forecast: every dimension collapses to a single data point.

A breakdown question is STILL A TIME SERIES. Do not compare a current total against a prior total grouped by the dimension alone. Emit one row per dimension PER PERIOD:

  dimension (text)  |  period (text, e.g. '2026-07')  |  value (numeric)

ORDER BY dimension, period. Keep the same analytical intent and the same tables. Return ONLY the corrected SQL.

Your previous SQL:
${sql}`
      const retry = await llmProvider.chat([
        { role: 'system', content: 'You are an expert SQL analyst. Every forecast query must carry a time axis aliased `period`.' },
        { role: 'user', content: prompt },
        { role: 'user', content: correction },
      ], { task: 'forecastSqlGeneration', temperature: 0.1, maxTokens: 8000 })

      const retrySql = cleanSqlResponse(retry.content)
      if (/\bAS\s+\[?period\]?\b/i.test(retrySql) && isSqlSafe(retrySql)) {
        console.log('🔮 [Period Post-Gen Guard] Retry produced a time axis — using it.')
        finalSql = retrySql
        finalUsage = retry.usage || finalUsage
      } else {
        // Two failures mean the question probably has no time axis to find.
        // Returning the first attempt keeps today's behaviour rather than
        // failing the question outright.
        console.warn('🔮 [Period Post-Gen Guard] Retry still has no period column — returning the first attempt.')
      }
    } catch (guardErr) {
      console.warn(`🔮 [Period Post-Gen Guard] Retry failed (non-fatal): ${guardErr.message}`)
    }
  }

  // Safety check. Prose instead of SQL is the model declining (the data does
  // not hold what was asked), not a dangerous query: said as such, and the
  // forecast route does not ask the same thing twice more.
  if (!isSqlSafe(finalSql)) {
    if (!/^\s*(SELECT|WITH)\b/i.test(String(finalSql || ''))) throw new Error(FORECAST_NO_SQL)
    throw new Error('Generated SQL contains dangerous operations')
  }

  return { sql: finalSql, usage: finalUsage }
}

/**
 * Format forecast analysis into a readable narrative using LLM
 */
export async function formatForecastAnswer(question, analysis, externalFactors = [], forecastType = 'predict', stream = false, onChunk = null, history = [], responseLanguage = null) {
  // Use DIFFERENT prompt based on forecast type
  const systemPrompt = forecastType === 'factor_decomposition'
    ? promptLoader.getFactorDecompositionSystem()
    : forecastType === 'trend'
    ? promptLoader.getTrendFormattingSystem()
    : promptLoader.getForecastFormattingSystem()

  // Helper to format numbers compactly for context
  const fmtNum = compactNumber

  // Get currency symbol from branding to inject directly into context
  const branding = configStore.getBranding()
  const currencySymbol = branding.currencySymbol || 'Rs'
  const currencyName = branding.currency || 'PKR'

  // Build DETAILED context with full data — feed as markdown tables so LLM mirrors them
  let context = `User asked: "${question}"\n\n`
  if (analysis.businessLabel) {
    context += `Business: ${analysis.businessLabel}. All the data below is this business's own; never say it was not found or that it covers another business.\n\n`
  }
  // "month on month" / "by month": the months are what was asked for, so they
  // are shown in the answer itself (the card's table shows totals).
  const _byMonth = /\bmonth[\s-]*(on|by|over|wise)[\s-]*month\b|\bmonthly\b|\bmonth[\s-]*wise\b|\bby\s+month\b|\bmom\b/i.test(String(question || ''))
  context += `⚠️ CURRENCY: Use "${currencySymbol}" for ALL monetary values. The currency is ${currencyName}. Do NOT use ₹ or any other currency symbol — ONLY "${currencySymbol}". Example: ${currencySymbol} 1,234,567 or ${currencySymbol} 2.1B\n\n`

  // The running period, left out of the history by the engine (forecasting.js
  // withoutOpenPeriod): said once, so the answer does not read it as a fall.
  const _open = analysis.openPeriod || analysis.aggregate?.openPeriod
  if (_open?.period) {
    context += `Note: ${_open.period} is still running (so far ${fmtNum(_open.value)}${analysis.isDimensional ? ' across all' : ''}); it was left out of the history the forecast rests on. Mention it once as the month in progress, never as a decline.

`
  }

  // ── DIMENSIONAL (multi-series) data: provide per-dimension summaries + aggregate ──
  if (analysis.isDimensional) {
    const groupNames = Object.keys(analysis.groups)
    context += `**Multi-Dimension Forecast** — ${analysis.totalDimensions} dimensions detected by "${analysis.dimensionName}", showing top ${analysis.topN}.\n\n`

    if (analysis.excludedCount > 0) {
      context += `_Note: ${analysis.excludedCount} smaller dimensions excluded (total: ${fmtNum(analysis.excludedTotal)}). Showing top ${analysis.topN} by volume._\n\n`
    }

    // Per-dimension summary table
    // Reliability is carried per row, in numbers, because the narrative was
    // treating a 130% back-test error exactly like a 6% one.
    const _reliabilityOf = (g) => {
      const m = g.forecastMeta?.mape
      const bucket = g.forecastMeta?.reliability
        || (m === null || m === undefined ? 'unknown'
          : m <= 15 ? 'high' : m <= 35 ? 'fair' : m <= 50 ? 'weak' : 'unusable')
      return { bucket, mape: m }
    }
    const _weakNames = groupNames.filter(n => {
      const r = _reliabilityOf(analysis.groups[n]).bucket
      return r === 'weak' || r === 'unusable'
    })

    // Every total the answer may state, added up here: the model added the
    // lines itself, found its sum did not match the separate combined
    // forecast, and corrected itself in the answer ("Hmm, I need to be
    // careful...", QA 6 Nov). N = the months forecast; the same N months of
    // actuals before them.
    const _label = analysis.dimensionLabel || analysis.dimensionName
    const _lens = groupNames.map(n => analysis.groups[n].forecast?.length || 0).filter(x => x > 0)
    const _N = _lens.length ? Math.min(..._lens) : 0
    const _sum = (arr) => arr.reduce((a, v) => a + (Number(v) || 0), 0)
    const _rows = groupNames.map(name => {
      const g = analysis.groups[name]
      const last = _sum((g.historical || []).slice(-_N).map(h => h.value))
      const next = _sum((g.forecast || []).slice(0, _N).map(f => f.value))
      const { bucket, mape } = _reliabilityOf(g)
      return { name, last, next, bucket, mape, reliable: bucket === 'high' || bucket === 'fair' }
    })
    const _pct = (a, b) => (b > 0 ? `${(a - b) / b >= 0 ? '+' : ''}${((a - b) / b * 100).toFixed(1)}%` : 'n/a')

    context += `**Summary by ${_label}** (last ${_N} months actual against the next ${_N} months forecast; the chart card under the answer shows this same table):\n`
    context += `| ${_label} | Last ${_N} months | Next ${_N} months | Change | Back-test error | Reliability |\n`
    context += `|------|------|------|------|------|------|\n`
    for (const r of _rows) {
      const mapeText = (r.mape === null || r.mape === undefined) ? 'n/a' : `${Number(r.mape).toFixed(1)}%`
      context += `| ${r.name} | ${fmtNum(r.last)} | ${r.reliable ? fmtNum(r.next) : 'not reliable'} | ${r.reliable ? _pct(r.next, r.last) : '—'} | ${mapeText} | ${r.bucket} |\n`
    }
    const _rel = _rows.filter(r => r.reliable)
    const _relLast = _sum(_rel.map(r => r.last))
    const _relNext = _sum(_rel.map(r => r.next))
    context += `\n**Totals (added up by the server — use these, never add lines yourself):**\n`
    context += `- Reliable lines (${_rel.length} of ${_rows.length}): last ${_N} months ${fmtNum(_relLast)}, next ${_N} months ${fmtNum(_relNext)}, change ${_pct(_relNext, _relLast)}.\n`
    if (_N > 0 && _rel.length) {
      const per = Array.from({ length: _N }, (_, i) => {
        const p = analysis.groups[_rel[0].name].forecast?.[i]?.period
        return `${p}: ${fmtNum(_sum(_rel.map(r => analysis.groups[r.name].forecast?.[i]?.value)))}`
      })
      context += `- Reliable lines by month: ${per.join(', ')}.\n`
    }
    context += `- All ${_rows.length} lines: last ${_N} months ${fmtNum(_sum(_rows.map(r => r.last)))}.\n\n`

    context += `⚠️ RELIABILITY — READ THIS BEFORE WRITING THE ANSWER\n`
    context += `"Back-test error" is how far the same method missed the last 3 months when\n`
    context += `it was run without them (a line with too little history shows its fit error\n`
    context += `instead). It is the forecast's own measure of whether it should be believed:\n`
    context += `  high (up to 15%)  — state it plainly.\n`
    context += `  fair (15-35%)     — state it, it is directionally sound.\n`
    context += `  weak (35-50%)     — give the number only if asked for it, and say it is uncertain.\n`
    context += `  unusable (50%+) — the model could not fit this line's history. Its\n`
    context += `      projection is noise. Do NOT state its direction as fact, do NOT put\n`
    context += `      it in the headline, and do NOT build an explanation on it.\n`
    if (_weakNames.length > 0) {
      context += `\nLines that cannot carry a claim: ${_weakNames.join(', ')}.\n`
      context += `Mention them once, together, as having too little signal to forecast —\n`
      context += `then write the rest of the answer from the reliable lines only.\n`
    } else {
      context += `\nEvery line here back-tests acceptably.\n`
    }
    context += `\nSaying "not enough signal" about a line is a correct answer. Reporting a\n`
    context += `direction the data does not support is not, however confident it reads.\n\n`

    // Per-dimension details (brief)
    for (const name of groupNames) {
      const g = analysis.groups[name]
      context += `### ${name}\n`
      if (g.historical?.length > 0) {
        context += `Historical: ${g.historical.map(h => `${h.period}: ${fmtNum(h.value)}`).join(', ')}\n`
      }
      if (g.forecast?.length > 0) {
        context += `Forecast: ${g.forecast.map(f => `${f.period}: ${fmtNum(f.value)} (${fmtNum(f.lower)}-${fmtNum(f.upper)})`).join(', ')}\n`
      }
      if (g.stats) {
        context += `Stats: Avg ${fmtNum(g.stats.mean)}, Min ${fmtNum(g.stats.min)}, Max ${fmtNum(g.stats.max)}\n`
      }
      context += `\n`
    }

    // Aggregate summary
    if (analysis.aggregate) {
      context += `### Overall (a separate forecast of the combined total)\n`
      context += `This is its own model on the total, so it does not equal the sum of the lines; use it only for the overall trend. Totals in the answer come from "Totals" above.\n`
      const agg = analysis.aggregate
      if (agg.stats) {
        context += `Stats: Avg ${fmtNum(agg.stats.mean)}, Total datapoints: ${agg.stats.count}\n`
      }
      if (agg.trend) {
        context += `Trend: ${agg.trend.direction} (${agg.trend.strength})\n`
      }
      if (agg.forecast?.length > 0) {
        const totalProjected = agg.forecast.reduce((a, f) => a + f.value, 0)
        context += `Forecast: ${agg.forecast.map(f => `${f.period}: ${fmtNum(f.value)}`).join(', ')} | Total: ${fmtNum(totalProjected)}\n`
      }
      context += `\n`
    }

    // Skip the standard single-series context building below
    if (forecastType === 'trend') {
      context += `\nIMPORTANT: This is a dimension-wise TREND analysis. Show a comparison table of all dimensions. Highlight best/worst performers, growth differences. Do NOT include external factors or predictions.`
    } else {
      context += `\nIMPORTANT: Present this as a forecast by ${_label}. The chart card under your answer already shows the per-line table (last ${_N} months, next ${_N} months, change, confidence) and the chart, so do not repeat that table: lead with the reliable-lines total from "Totals", then the lines that move it. Keep it business-focused.`
    }

    // Asked month by month: the table, built here so its numbers are exact.
    if (_byMonth && forecastType !== 'trend') {
      const _askedBack = Number(String(question).match(/\blast\s+(\d{1,2})\s+months?\b/i)?.[1]) || 6
      const _histP = [...new Set(groupNames.flatMap(n => (analysis.groups[n].historical || []).map(h => h.period)))].sort().slice(-_askedBack)
      const _fcP = [...new Set(groupNames.flatMap(n => (analysis.groups[n].forecast || []).map(f => f.period)))].sort()
      const _val = (arr, p) => { const x = (arr || []).find(e => e.period === p); return x ? fmtNum(x.value) : '—' }
      let table = `| ${_label} | ${_histP.join(' | ')} | ${_fcP.map(p => `${p} (F)`).join(' | ')} |\n|${'---|'.repeat(1 + _histP.length + _fcP.length)}\n`
      for (const r of _rows) {
        const g = analysis.groups[r.name]
        table += `| ${r.name} | ${_histP.map(p => _val(g.historical, p)).join(' | ')} | ${_fcP.map(p => (r.reliable ? _val(g.forecast, p) : '—')).join(' | ')} |\n`
      }
      context += `\n\nThe user asked month by month. Put this table in the answer exactly as given, right after the headline ((F) = forecast; — = not reliable enough to forecast):\n${table}`
    }

    // Skip to LLM call
  } else {
  // ── SINGLE SERIES (standard path) ──

  // Historical data — provide as a markdown table so LLM naturally presents it as a table
  if (analysis.historical && analysis.historical.length > 0) {
    context += `**Historical Data (${analysis.historical.length} periods):**\n`
    context += `| Period | Value |\n|--------|-------|\n`
    analysis.historical.forEach(d => {
      context += `| ${d.period} | ${fmtNum(d.value)} |\n`
    })
    context += `\n`
  }

  // Statistics
  if (analysis.stats) {
    context += `**Key Statistics:** Average: ${fmtNum(analysis.stats.mean)}, Median: ${fmtNum(analysis.stats.median)}, Lowest: ${fmtNum(analysis.stats.min)}, Highest: ${fmtNum(analysis.stats.max)}\n\n`
  }

  // Trend — plain language
  if (analysis.trend) {
    const dir = analysis.trend.direction === 'increasing' ? 'growing' :
                analysis.trend.direction === 'decreasing' ? 'declining' : 'stable'
    const strength = analysis.trend.strength === 'strong' ? 'clearly' :
                     analysis.trend.strength === 'moderate' ? 'moderately' : 'slightly'
    context += `**Trend:** The data is ${strength} ${dir}\n\n`
  }

  // Forecast reliability — plain language, no MAPE number
  if (analysis.forecastMeta?.mape != null) {
    const mape = analysis.forecastMeta.mape
    const confidence = mape <= 15 ? 'high (model closely fits historical patterns)' :
                       mape <= 35 ? 'moderate (reasonable fit with some variation)' :
                       'rough estimate (significant variation in historical data)'
    context += `**Forecast Reliability:** ${confidence}\n\n`
  }

  // Seasonality
  if (analysis.seasonality && analysis.seasonality.strength !== 'none') {
    context += `**Seasonal Pattern:** ${analysis.seasonality.strength} pattern detected, repeating every ${analysis.seasonality.cycleLength} months\n\n`
  }

  // Forecast projections — provide as a markdown table so LLM naturally presents it as a table
  if (analysis.forecast && analysis.forecast.length > 0) {
    const totalProjected = analysis.forecast.reduce((a, f) => a + f.value, 0)
    context += `**Forecast Projections (${analysis.forecast.length} periods ahead):**\n`
    context += `| Period | Projected Value | Conservative | Optimistic |\n|--------|----------------|-------------|------------|\n`
    analysis.forecast.forEach(f => {
      context += `| ${f.period} | ${fmtNum(f.value)} | ${fmtNum(f.lower)} | ${fmtNum(f.upper)} |\n`
    })
    context += `| **TOTAL** | **${fmtNum(totalProjected)}** | | |\n\n`
  }

  // Anomalies
  if (analysis.anomalies && analysis.anomalies.length > 0) {
    context += `\n**Unusual Periods:**\n`
    analysis.anomalies.forEach(a => {
      const pctDiff = a.expected !== 0 ? Math.round(((a.value - a.expected) / a.expected) * 100) : 0
      const dir = a.direction === 'above' ? 'higher' : 'lower'
      context += `  ${a.period}: ${fmtNum(a.value)} — ${Math.abs(pctDiff)}% ${dir} than expected (${fmtNum(a.expected)})\n`
    })
  }

  // Period-over-period changes (for "why" analysis and factor decomposition)
  if (analysis.changes && analysis.changes.length > 0 && (forecastType === 'why_analysis' || forecastType === 'factor_decomposition')) {
    const significantChanges = analysis.changes
      .filter(c => Math.abs(c.changePercent) > 10)
      .sort((a, b) => Math.abs(b.changePercent) - Math.abs(a.changePercent))
      .slice(0, 5)
    if (significantChanges.length > 0) {
      context += `\n**Biggest Period-to-Period Changes:**\n`
      significantChanges.forEach(c => {
        const dir = c.changePercent > 0 ? 'increased' : 'decreased'
        context += `  ${c.previousPeriod} → ${c.period}: ${dir} by ${Math.abs(c.changePercent)}%\n`
      })
    }
  }

  // External factors — skip for trend (trend = pure historical data, no external context)
  if (forecastType !== 'trend') {
    const rankedFactors = analysis.rankedFactors || []
    const factorLimit = forecastType === 'factor_decomposition' ? rankedFactors.length : 8
    if (rankedFactors.length > 0) {
      const topFactors = rankedFactors.slice(0, factorLimit)
      context += `\n**Known Business Factors Affecting This Metric (from management/external sources):**\n`
      topFactors.forEach((f, i) => {
        context += `  ${i + 1}. **${f.name}**`
        if (f.startDate || f.endDate) context += ` [${f.startDate || '?'} to ${f.endDate || '?'}]`
        if (f.severity) context += ` — Severity: ${f.severity}`
        if (f.impact) context += `, Impact: ${f.impact}`
        if (f.description) context += `\n     ${f.description}`
        if (f.source === 'admin') context += ` (confirmed by management)`
        context += `\n`
      })
    } else if (externalFactors && externalFactors.length > 0) {
      const limit = forecastType === 'factor_decomposition' ? externalFactors.length : 8
      context += `\n**Known Business Factors (from management/external sources):**\n`
      externalFactors.slice(0, limit).forEach((f, i) => {
        const name = f.Name || f.name
        const desc = f.Description || f.description
        const start = f.StartDate || f.startDate
        const end = f.EndDate || f.endDate
        const impact = f.Impact || f.impact
        const severity = f.Severity || f.severity
        context += `  ${i + 1}. **${name}**`
        if (start || end) context += ` [${start || '?'} to ${end || '?'}]`
        if (severity) context += ` — Severity: ${severity}`
        if (impact) context += `, Impact: ${impact}`
        if (desc) context += `\n     ${desc}`
        context += `\n`
      })
    }
  }

  // What lies ahead of the forecast (externalSignals.upcomingEvents): the
  // calendar of its months and disruptions announced in the last 30 days.
  const ahead = Array.isArray(analysis?.upcomingEvents) ? analysis.upcomingEvents : []
  if (ahead.length && forecastType !== 'trend') {
    const niceDay = (d) => { const t = Date.parse(`${d}T00:00:00Z`); return Number.isFinite(t) ? new Date(t).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }) : d }
    context += `\n**Coming up in the months forecast (calendar, the business's own entries, disruptions announced lately):**\n`
    for (const e of ahead) {
      const when = e.start === e.end ? niceDay(e.start) : `${niceDay(e.start)} – ${niceDay(e.end)}`
      const src = e.source === 'news' ? (e.link ? `[news report](${e.link})` : 'news report') : e.source === 'admin' ? 'entered by the business' : 'calendar'
      context += `- **${e.name}** — ${e.region || 'Nationwide'}, ${when}. Source: ${src}\n`
    }
    context += `End the answer with a short section "📅 Coming up" listing these as written, and say in one line which forecast months they may lift or lower. Never change a forecast number because of them, and call an announced strike "announced", not certain.\n`
  }

  if (forecastType === 'trend') {
    context += `\nIMPORTANT: This is a TREND analysis — show ONLY actual historical data. Do NOT forecast, predict, or include external factors. Focus on: data table, growth rates, patterns, turning points, best/worst periods. Use ## headings, markdown tables, business language. NEVER mention algorithms.`
  } else {
    context += `\nIMPORTANT: Give a DETAILED, data-rich answer with ## headings, markdown tables for historical data and forecast projections, and clear reasoning. If external/business factors were provided above, you MUST discuss them in your Key Factors section — they are critical business context. NEVER mention algorithm names or statistical metrics. Use plain business language throughout.`
  }

  } // end of single-series else block

  // The answer only: a model that wrote without reasoning first put its
  // checking into the answer ("Hmm, I need to be careful... Correcting the
  // headline", QA 6 Nov). Said in the system prompt and at the end of the data.
  const _finalOnly = '\n\nWrite only the finished answer for the user. Never show your working, doubts, checks or corrections; if a number needs checking, check it before writing and write the right one once.'
  context += _finalOnly

  // Append language directive to BOTH the system prompt and user content
  // — for long-context calls like forecast, the model often ignores a single
  //   user-end directive but reliably honors a short system-prompt addition.
  const _effLang = resolveResponseLanguage(responseLanguage)
  const _langDirective = buildResponseLanguageDirective(_effLang)
  context += _langDirective
  const finalSystemPrompt = `${systemPrompt}${_finalOnly}${_langDirective || ''}`

  // Include conversation history so follow-up questions have context
  const messages = [
    { role: 'system', content: finalSystemPrompt },
    ...history.slice(-4),
    { role: 'user', content: context }
  ]

  // Use real streaming when requested — user sees text appearing word-by-word
  // maxTokens must be high enough to cover BOTH reasoning tokens (model thinking) AND visible output
  // Some models (e.g., gpt-oss-120b) use 50-99% of tokens for reasoning, leaving very little for visible content
  const maxTokens = analysis.isDimensional ? 8000 : 6000
  if (stream && onChunk) {
    const response = await llmProvider.streamChat(messages, { task: 'forecastAnswerFormatting', maxTokens, temperature: 0.2 }, (chunk) => {
      onChunk(chunk)
    })
    console.log('[LLM] formatForecastAnswer actual usage:', JSON.stringify(response.usage))
    return response
  }

  const response = await llmProvider.chat(messages, { task: 'forecastAnswerFormatting', maxTokens, temperature: 0.2 })
  console.log('[LLM] formatForecastAnswer actual usage:', JSON.stringify(response.usage))
  return response
}

/**
 * Format diagnostic engine results into a business narrative via LLM.
 * The LLM does NOT compute anything — it only writes prose around pre-computed data.
 */
/**
 * "What happened at the same time", written out: major events first, then
 * other news, each "**what** — where, when. *Source: [Dawn](link)*". The
 * business's own entries (a price rise, a stock-out) are major and come first
 * (rankFactorsForChange). A news item names its paper ("Dawn", from the feed
 * or after " - " in the title), never the bare address; "Google News" when it
 * names none.
 */
export function externalEventsSection(factors = []) {
  const day = (d) => (d instanceof Date ? d.toISOString().slice(0, 10) : String(d || '').slice(0, 10))
  const nice = (d) => {
    const t = Date.parse(`${day(d)}T00:00:00Z`)
    return Number.isFinite(t) ? new Date(t).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }) : day(d)
  }
  const icon = { weather: '🌧️', political: '✊', seasonal: '🕌', economic: '💰', supply_chain: '🚚', price_change: '🏷️', stock_out: '📦', campaign: '📣', distributor_change: '🔄' }
  const bullet = (f) => {
    const source = f.Source || f.source
    const rawName = String(f.Name || f.name || '')
    const desc = String(f.Description || f.description || '')
    const publisher = (desc.match(/^([^:]{2,60}):\s/)?.[1] || rawName.match(/\s[-–—]\s([^-–—]{2,40})$/)?.[1] || 'Google News').trim()
    const name = source === 'news' ? rawName.replace(/\s[-–—]\s[^-–—]{2,40}$/, '').trim() : rawName
    const from = nice(f.StartDate || f.startDate)
    const to = nice(f.EndDate || f.endDate)
    const when = from === to ? from : `${from} – ${to}`
    const where = f.Region || f.region ? String(f.Region || f.region) : 'Nationwide'
    const link = f.Link || f.link
    const more = f.reports > 1 ? ` and ${f.reports - 1} more report${f.reports > 2 ? 's' : ''}` : ''
    const src = source === 'news' ? `${link ? `[${publisher}](${link})` : publisher}${more}`
      : source === 'weather' ? 'Open-Meteo weather record'
        : source === 'calendar' ? 'calendar'
          : 'entered by the business'
    const mark = icon[f.Category || f.category] || '📌'
    const fell = f.matchedTo ? ` (sales fell in ${f.matchedTo})` : ''
    return `- ${mark} **${name}** — ${where}${fell}, ${when}. *Source: ${src}*`
  }
  const major = factors.filter(f => f.priority === 'major').slice(0, 4)
  const other = factors.filter(f => f.priority !== 'major').slice(0, 3)
  const lines = ['**🌍 What happened at the same time**', '*Possible reasons, not proven causes.*', '']
  lines.push(...major.map(bullet))
  if (other.length) lines.push('', '**Other news that may have affected sales**', ...other.map(bullet))
  return lines.join('\n')
}

/**
 * The figures of a diagnosis as the answer must show them: the two periods by
 * the names the engine chose, every amount in the answers' short form
 * (compactNumber, the branding's currency), and the "What the numbers show"
 * table ready to copy. The writer copies; it never converts a number nor
 * works a period out -- on UAT (9 Nov) "last month" (October) came back as
 * "September vs August", and 15427466.19 printed with all its digits.
 */
export function diagnosticFigures({ metricContext, periods, baseResult, rowCountRatio = 1 }, currencySymbol = '') {
  const short = (v) => `${currencySymbol}${compactNumber(Math.abs(v))}`
  const signed = (v) => `${v < 0 ? '−' : '+'}${short(v)}`
  const exact = (v) => `${currencySymbol}${(Math.round(v * 100) / 100).toLocaleString('en-US', { maximumFractionDigits: 2 })}`
  const pct = (p) => `${p > 0 ? '+' : ''}${Number(p).toFixed(1)}%`
  let out = ''
  out += `**Metric:** ${metricContext.aggregation}(${metricContext.metric}) from ${metricContext.table}\n`
  out += `**Period asked about:** ${periods.currentLabel}. **Compared with:** ${periods.comparisonLabel}.${periods.cut ? ' Both are cut to the same days: the data stops inside the period asked about.' : ''}\n`
  out += `Use these two period names exactly as written, everywhere in the answer. Never work a period out yourself from the question's words ("last month", "this month") or from earlier messages.\n`
  out += `**${periods.currentLabel} total:** ${short(baseResult.currentTotal)} (exact ${exact(baseResult.currentTotal)})\n`
  out += `**${periods.comparisonLabel} total:** ${short(baseResult.comparisonTotal)} (exact ${exact(baseResult.comparisonTotal)})\n`
  out += `**Change:** ${signed(baseResult.absoluteChange)} (${pct(baseResult.percentChange)})\n`
  out += `**Row Count:** ${baseResult.currentRowCount.toLocaleString()} in ${periods.currentLabel}, ${baseResult.comparisonRowCount.toLocaleString()} in ${periods.comparisonLabel}\n`
  out += `**Row Count Ratio:** ${(rowCountRatio * 100).toFixed(1)}%\n\n`
  out += `"What the numbers show" table -- use exactly this one, rows in this order, figures as written:\n\n`
  out += `| Period | Total | Change |\n|---|---|---|\n`
  out += `| **${periods.currentLabel}** (asked about) | ${short(baseResult.currentTotal)} | ${signed(baseResult.absoluteChange)} (${pct(baseResult.percentChange)}) |\n`
  out += `| ${periods.comparisonLabel} | ${short(baseResult.comparisonTotal)} | — |\n\n`
  out += `Write every amount in the answer in this short form (${short(baseResult.currentTotal)}), never with all its digits.\n\n`
  return { text: out, short, signed, pct }
}

export async function formatDiagnosticAnswer(question, diagnosticResult, stream = false, onChunk = null, history = [], responseLanguage = null) {
  const { metricContext, periods, baseResult, dimensionalContributions, statisticalValidation, externalFactors, confidence,
    diagnosticClassification = 'Normal', diagnosticFlags = {}, rowCountRatio = 1, suppressExternalFactors = false } = diagnosticResult

  const branding = configStore.getBranding()
  const currencySymbol = branding?.currencySymbol || '$'

  // Build structured data context for LLM
  let dataContext = `User asked: "${question}"\n\n`

  // ── Gate Classification Context ──
  if (diagnosticClassification !== 'Normal') {
    dataContext += `### ⚠️ DIAGNOSTIC CLASSIFICATION: ${diagnosticClassification}\n`
    if (diagnosticFlags.dataIntegrityRisk) {
      dataContext += `**DATA INTEGRITY WARNING:** Current period has ${baseResult.currentRowCount.toLocaleString()} rows vs ${baseResult.comparisonRowCount.toLocaleString()} comparison rows (ratio: ${(rowCountRatio * 100).toFixed(1)}%). This strongly suggests incomplete data loading, NOT a genuine business decline.\n`
    }
    if (diagnosticFlags.noDominantDriver) {
      dataContext += `**UNIFORM DECLINE:** All segments declined proportionally. No single segment disproportionately drove the change. Do NOT identify any value as a "dominant driver" or "root cause".\n`
    }
    dataContext += '\n'
  }

  if (diagnosticFlags.weakEvidence) {
    dataContext += `**WEAK EVIDENCE NOTICE:** Statistical evidence does not support a specific root cause. Avoid assigning external or macro explanations. State clearly that evidence is insufficient.\n\n`
  }

  // Impact summary data: the figures and period names as the engine has them.
  const { text: figuresText, short, signed, pct } = diagnosticFigures(diagnosticResult, currencySymbol)
  dataContext += figuresText

  // Dimensional contribution tables
  // Filter out low-quality dimensions before presenting to LLM
  const meaningfulDimensions = dimensionalContributions
    .map((dim, i) => ({ dim, stat: statisticalValidation[i] }))
    .filter(({ stat }) => {
      if (stat && stat.distinctValues < 2) return false
      if (stat && stat.qualityFlag === 'low_cardinality') return false
      return true
    })

  if (meaningfulDimensions.length === 0) {
    dataContext += `### Dimensions\nNo dimensions with meaningful variation found. All analyzed dimensions had insufficient distinct values for actionable insight.\n\n`
  } else {
    for (const { dim, stat } of meaningfulDimensions) {
      dataContext += `### Dimension: ${dim.dimension}\n`
      dataContext += `Statistical Strength: ${stat?.statisticalStrength || 'unknown'} | Effect Size: ${stat?.effectSizeLabel || 'unknown'} (${stat?.effectSize || 0}) | Concentration: ${dim.concentrationRatio}%\n`
      if (stat?.qualityFlag === 'near_monopoly') {
        dataContext += `**Note:** This dimension is heavily concentrated in a single value. Interpret with caution.\n`
      }
      dataContext += `Waterfall Sum: ${dim.waterfallSum}% | Integrity: ${dim.waterfallIntegrity ? 'PASS' : 'MINOR ROUNDING'}\n\n`

      dataContext += `| ${dim.dimension} | ${periods.comparisonLabel} | ${periods.currentLabel} | Change | Contribution |\n`
      dataContext += `|---|---|---|---|---|\n`

      const topN = dim.contributions.slice(0, 10)
      for (const c of topN) {
        dataContext += `| ${c.value} | ${short(c.comparisonValue)} | ${short(c.currentValue)} | ${signed(c.absoluteChange)} (${pct(c.percentChange)}) | ${c.contributionPercent}% |\n`
      }
      if (dim.contributions.length > 10) {
        dataContext += `| _(${dim.contributions.length - 10} more values)_ | ... | ... | ... | ... |\n`
      }
      dataContext += '\n'
    }
  }

  // External factors — suppressed by Gate 3 when data integrity risk detected
  if (!suppressExternalFactors && externalFactors && externalFactors.length > 0) {
    // Calendar, weather and approved news, gathered by the server
    // (externalSignals.js), and the admin's own. A regional one is listed only
    // when its place is among the values that fell most (matchedTo).
    // The section is written here, sources as their names with the link
    // behind them: left to the writer, the bare Google News address was
    // printed in full (UAT, 9 Nov).
    dataContext += `### What happened in the same period (possible reasons, not proven causes)
After explaining the change from the data, end with this section exactly as written below. You may add, after the place and date of a bullet, one short sentence on how it may have affected sales there. Never change a name, a place, a date or a source, never add an item, never say one caused the change.

${externalEventsSection(externalFactors)}
`
  }

  // The calendar of both periods in days: how much of each one Ramadan, the
  // Eids, a holiday covered.
  const calendarDays = Array.isArray(diagnosticResult.calendar) ? diagnosticResult.calendar : []
  if (calendarDays.length) {
    dataContext += `### Calendar in the two periods (days each covered)\n`
    for (const c of calendarDays) dataContext += `- ${c.name}: ${c.currentDays} day${c.currentDays === 1 ? '' : 's'} in ${periods.currentLabel}, ${c.comparisonDays} day${c.comparisonDays === 1 ? '' : 's'} in ${periods.comparisonLabel}\n`
    dataContext += `Say this in the explanation when it fits the change (more days of Ramadan, a holiday more or less), with these day counts.\n\n`
  }

  // Confidence
  dataContext += `### Diagnostic Confidence\n`
  dataContext += `**Level:** ${confidence.level} (${confidence.score}/100)\n`
  dataContext += `**Reasons:** ${confidence.reasons.join(', ')}\n\n`

  // Final instructions
  dataContext += `IMPORTANT: Use the exact numbers above. Do NOT invent any numbers, percentages, or causes not present in this data.\n`
  if (diagnosticClassification !== 'Normal') {
    dataContext += `CRITICAL: If classification indicates systemic or data issue, prioritize operational explanation over demand or macro explanation. State that pattern indicates possible reporting or operational interruption.\n`
  }

  // Language directive on both system prompt + user content tail.
  const _effLang = resolveResponseLanguage(responseLanguage)
  const _langDirective = buildResponseLanguageDirective(_effLang)
  dataContext += _langDirective

  // Get system prompt
  let systemPrompt = getDiagnosticFormattingPrompt()
  systemPrompt = systemPrompt.replace('{{CURRENCY_SYMBOL}}', currencySymbol)
  if (_langDirective) systemPrompt += _langDirective

  const messages = [
    { role: 'system', content: systemPrompt },
    ...history.slice(-4),
    { role: 'user', content: dataContext }
  ]

  // Use real streaming when requested
  if (stream && onChunk) {
    const response = await llmProvider.streamChat(messages, { task: 'answerFormatting', maxTokens: 6000, temperature: 0.2, ...ANSWER_PROMPT_CACHE }, (chunk) => {
      onChunk(chunk)
    })
    console.log('[LLM] formatDiagnosticAnswer actual usage:', JSON.stringify(response.usage))
    return response
  }

  const response = await llmProvider.chat(messages, { task: 'answerFormatting', maxTokens: 6000, temperature: 0.2, ...ANSWER_PROMPT_CACHE })
  console.log('[LLM] formatDiagnosticAnswer actual usage:', JSON.stringify(response.usage))
  return response
}

/**
 * A short reply to a question the assistant asked back ("which region?" ->
 * "punjab") is read together with the question it answers. Returns the merged
 * text, or null when the message stands on its own.
 *   - "Would you like a breakdown?" ends many answers; it is an offer, not a
 *     question back, so it does not count.
 *   - A message that is itself a whole question ("Up to which date is Foods
 *     primary sales data available?") is a new question: on 5 Nov it was merged
 *     with the previous one and answered as that.
 */
export function mergeFollowUpClarification(message, history = []) {
  if (history.length < 2) return null
  const lastAssistant = [...history].reverse().find(m => m.role === 'assistant')
  const lastUserQuestion = [...history].reverse().find(m => m.role === 'user')
  const c = lastAssistant?.content || ''
  const isClarification = Boolean(c) && (
    /could you (confirm|clarify|specify|tell me|let me know)/i.test(c) ||
    /which (company|store|product|category|region|distributor|period|year)/i.test(c) ||
    /please (specify|confirm|clarify|provide)/i.test(c) ||
    /can you (specify|confirm|tell|provide)/i.test(c) ||
    /do you mean|what (specific|particular)/i.test(c)
  )
  const ownQuestion = /\?\s*$/.test(message) && message.trim().split(/\s+/).length >= 5
  if (!isClarification || ownQuestion || !lastUserQuestion || message.split(/\s+/).length > 12) return null
  return `${lastUserQuestion.content} — ${message}`
}

/**
 * Main chat handler - routes to appropriate handler
 *
 * Strategy: Regex ONLY for trivial greetings (instant, free).
 * Everything else goes through LLM classification (accurate, cached, ~300ms).
 */
export async function handleChat(message, history = [], context = {}, stream = false, onChunk = null) {
  const { lastSql = null, responseLanguage = null, allowedDomains = [] } = context
  // Resolve once at the top: caller override > admin default > sniff question.
  // Every downstream call uses this concrete code so the answer + suggestions
  // + conversational fallback all reply in the same language.
  const concreteLanguage = resolveConcreteLanguage(responseLanguage, message)

  // ── Follow-up clarification detection ──
  let effectiveMessage = message
  const merged = mergeFollowUpClarification(message, history)
  if (merged) {
    effectiveMessage = merged
    console.log(`🔄 [handleChat] Merged follow-up clarification: "${effectiveMessage.substring(0, 120)}..."`)
  }

  // Metric-availability gate: before committing a message to SQL generation, verify
  // the CORE metric it asks for actually exists in the schema. If not, return an
  // honest "not tracked" answer instead of letting the SQL stage substitute a real
  // column and the formatter relabel it (the "share budget" → royalty-sales bug).
  // Fails OPEN — assessMetricAvailability never throws and defaults to answerable.
  const routeToSql = async (result) => {
    // Hard 4s cap: llmProvider retries can hold a hung provider call for minutes,
    // and a SLOW success is not an error — the fail-open catch never fires for it.
    // Racing a 4s answerable:true bounds the gate's worst-case added latency
    // (same pattern as the 8s follow-up-suggestions race). The in-flight check
    // still completes in the background and fills the cache for the next ask.
    let gateTimer
    const verdict = await Promise.race([
      assessMetricAvailability(effectiveMessage, { allowedDomains }),
      new Promise(resolve => { gateTimer = setTimeout(() => resolve({ answerable: true, timedOut: true }), 4000) })
    ])
    clearTimeout(gateTimer)
    if (verdict && verdict.timedOut) console.warn(`🛑 [MetricGate] verdict not ready in 4s — failing open (query proceeds)`)
    if (verdict && verdict.answerable === false) {
      return { type: 'conversational', unanswerable: true, needsSql: false, content: buildUnanswerableMessage(verdict) }
    }
    return result
  }

  // ── Step 1: Instant regex for trivial greetings/thanks (no LLM cost, <1ms) ──
  const trivialGreeting = GREETING_PATTERNS.some(p => p.test(message))
  if (trivialGreeting) {
    console.log(`⚡ [handleChat] Trivial greeting detected — instant response`)
    const convResult = await handleConversationalMessage(message, history, stream, onChunk, concreteLanguage)
    return { ...convResult, type: 'conversational' }
  }

  // Who are you?
  if (WHO_ARE_YOU_PATTERNS.some(p => p.test(message))) {
    const convResult = await handleConversationalMessage(message, history, stream, onChunk, concreteLanguage)
    return { ...convResult, type: 'conversational' }
  }

  // Off-topic — world knowledge, math, jokes, assistant identity, weather, etc.
  // Catch these BEFORE the LLM classifier and BEFORE falling through to data_query.
  // Routing them to SQL generation embarrasses the system ("## 📊 Joke" with a
  // chicken joke, "## 📊 Calculation Result: 4" for 2+2, etc.). The conversational
  // prompt is hardened to redirect these politely back to data topics.
  if (OFF_TOPIC_PATTERNS.some(p => p.test(message))) {
    console.log(`🚫 [handleChat] Off-topic detected — routing to conversational`)
    const convResult = await handleConversationalMessage(message, history, stream, onChunk, concreteLanguage)
    return { ...convResult, type: 'conversational' }
  }

  // Metadata questions (about previous SQL)
  if (isMetadataQuestion(effectiveMessage) && lastSql) {
    return {
      type: 'metadata',
      ...(await handleMetadataQuestion(effectiveMessage, history, lastSql, stream, onChunk, concreteLanguage))
    }
  }

  // ── Step 2: LLM classification (gated by forecastConfig.useLlmClassification) ──
  // Default ON — aligns with configStore.getForecastConfig() which seeds the field
  // with `?? true`, and with the same check at llm.js:2264. The LLM classifier is
  // what catches off-topic questions ("Who is the president of Pakistan?", "Tell me
  // a joke", "What is 2+2?") and routes them to conversational; without it those
  // fall through to data_query (SQL generation) and produce embarrassing answers.
  // Cost is ~300ms + a small LLM call per chat message, cached per question.
  const _fc = (function() { try { return configStore.getForecastConfig() } catch { return {} } })()
  const _useLlmClassify = _fc.useLlmClassification !== false
  const llmResult = _useLlmClassify ? await classifyQueryWithLLM(effectiveMessage, history) : null

  if (llmResult && llmResult.confidence >= 0.6) {
    const queryType = llmResult.type
    console.log(`🧠 [handleChat] LLM classified: "${message.substring(0, 60)}" → ${queryType} (${(llmResult.confidence * 100).toFixed(0)}%)`)

    // Conversational
    if (queryType === 'conversational') {
      const convResult = await handleConversationalMessage(message, history, stream, onChunk)
      return { ...convResult, type: 'conversational' }
    }

    // Forecast types
    const FORECAST_QUERY_TYPES = ['predict', 'trend', 'why_analysis', 'scenario', 'factor_decomposition']
    if (FORECAST_QUERY_TYPES.includes(queryType)) {
      console.log(`🔮 [Forecast] LLM detected forecast type: ${queryType}`)
      return await routeToSql({ type: 'forecast_query', needsSql: true, forecastType: queryType, effectiveMessage, isFollowUp: llmResult.followUp ?? null, entityHints: llmResult.entities ?? null })
    }

    // Data query (default)
    return await routeToSql({ type: 'data_query', needsSql: true, effectiveMessage, isFollowUp: llmResult.followUp ?? null, entityHints: llmResult.entities ?? null })
  }

  // ── Step 3: Fallback — regex classification if LLM failed or low confidence ──
  console.log(`⚠️ [handleChat] LLM classification failed/low confidence, falling back to regex`)

  // Check conversational patterns
  if (isConversationalMessage(effectiveMessage, history)) {
    if (effectiveMessage !== message && !isConversationalMessage(message, history)) {
      // Merged message — not conversational
    } else if (effectiveMessage === message) {
      const convResult = await handleConversationalMessage(message, history, stream, onChunk)
      return { ...convResult, type: 'conversational' }
    }
  }

  // Check forecast patterns via regex
  const regexIsForecast = isForecastQuestionRegex(effectiveMessage, history)
  if (regexIsForecast) {
    const forecastType = detectForecastTypeRegex(effectiveMessage, history)
    console.log(`⚡ [Classify] Regex fallback: "${message.substring(0, 50)}" → ${forecastType}`)
    return await routeToSql({ type: 'forecast_query', needsSql: true, forecastType, effectiveMessage })
  }

  return await routeToSql({ type: 'data_query', needsSql: true, effectiveMessage })
}

export default {
  FORECAST_NO_SQL,
  isConversationalMessage,
  isMetadataQuestion,
  isWhoAreYouQuestion,
  isHelpQuestion,
  classifyQuery,
  classifyDomain,
  isForecastQuestion,
  detectForecastType,
  agentForecastKind,
  isWhyQuestion,
  diagnosticFigures,
  externalEventsSection,
  handleConversationalMessage,
  handleMetadataQuestion,
  generateSqlFromQuestion,
  generateForecastSql,
  formatAnswer,
  formatForecastAnswer,
  formatDiagnosticAnswer,
  suggestBetterQuestions,
  generateFollowUpSuggestions,
  isSqlSafe,
  handleChat,
  wrapSqlError,
  resolveResponseLanguage,
  resolveConcreteLanguage,
  detectLanguageFromText,
  buildResponseLanguageDirective
}