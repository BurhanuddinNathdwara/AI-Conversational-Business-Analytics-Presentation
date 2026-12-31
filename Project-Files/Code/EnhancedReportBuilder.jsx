import { useState, useEffect, useCallback, useRef, useMemo } from 'react'
import { useConfirm } from '../ui/confirm'
import { toBody } from '../../utils/portal'
import { useNavigate } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { useAuth } from '../../context/AuthContext'
import { useWorkspaceAccess } from '../../utils/workspaceAccess'
import ReportCanvas from './ReportCanvas'
import FieldPanel from './FieldPanel'
import FieldBindingPanel from './FieldBindingPanel'
import PropertiesPanel from './PropertiesPanel'
import VisualTypePicker from './VisualTypePicker'
import AIDashboardGenerator from './AIDashboardGenerator'
import ScheduleDialog from './ScheduleDialog'
import DashboardTemplates from './DashboardTemplates'
import { generateQuery, detectFieldType } from '../../utils/queryEngine'
import { isDataZone, getMaxFields, getZonesForVisualType } from '../../utils/zoneConfig'
import { THEMES, THEME_OPTIONS, DARK_THEMES, HEADER_COLORS, CANVAS_BG_PRESETS } from '../../utils/dashboardThemes'
import { reportPdfTask } from '../../utils/exportUtils'
import { runExport } from '../../utils/exportJob'
import { Save, Undo2, Redo2, Plus, Wand2, Clock, ChevronLeft, RefreshCw, PanelLeftClose, PanelLeft, PanelRightClose, PanelRight, X, Layout, Download, Settings2, MoreVertical } from 'lucide-react'

import { secureFetch } from '../../utils/secureChannel'
const API_BASE = ''

export default function EnhancedReportBuilder({ reportId }) {
  const { t } = useTranslation()
  const confirm = useConfirm()
  const { token } = useAuth()
  const { canAdmin } = useWorkspaceAccess()
  const navigate = useNavigate()
  const headers = useMemo(() => ({ 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }), [token])

  // Report state
  const [report, setReport] = useState(null)
  const [visuals, setVisuals] = useState([])
  const [pages, setPages] = useState([{ id: 0, pageIndex: 0, name: 'Page 1', isActive: true }])

  // Sync visuals ref whenever visuals state changes
  useEffect(() => {
    visualsRef.current = visuals
  }, [visuals])
  const [activePage, setActivePage] = useState(0)
  const [editingPageIdx, setEditingPageIdx] = useState(null)
  const [selectedVisualId, setSelectedVisualId] = useState(null)
  const [visualData, setVisualData] = useState({})
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [executing, setExecuting] = useState(false)

  // Schema state
  const [schema, setSchema] = useState({ tables: [] })

  // Panel visibility (hidden by default on mobile)
  const [showLeftPanel, setShowLeftPanel] = useState(typeof window !== 'undefined' ? window.innerWidth >= 768 : true)
  const [showRightPanel, setShowRightPanel] = useState(typeof window !== 'undefined' ? window.innerWidth >= 768 : true)
  const [showAIGenerator, setShowAIGenerator] = useState(false)
  const [showScheduleDialog, setShowScheduleDialog] = useState(false)
  const [showVisualPicker, setShowVisualPicker] = useState(false)
  const [showTemplates, setShowTemplates] = useState(false)

  // Undo/redo
  const [undoStack, setUndoStack] = useState([])
  const [redoStack, setRedoStack] = useState([])

  // Cross-filtering
  const [crossFilters, setCrossFilters] = useState([])
  const crossFiltersRef = useRef([])

  // Dashboard theme
  const [dashboardTheme, setDashboardTheme] = useState('light')
  const [dashboardHeaderColor, setDashboardHeaderColor] = useState('#1e3a5f')
  const [dashboardHeaderVisible, setDashboardHeaderVisible] = useState(true)
  const [canvasBgColor, setCanvasBgColor] = useState(null)

  // Refs to avoid stale closures in saveSettings
  const themeRef = useRef(dashboardTheme)
  const headerColorRef = useRef(dashboardHeaderColor)
  const headerVisibleRef = useRef(dashboardHeaderVisible)
  const canvasBgRef = useRef(canvasBgColor)
  themeRef.current = dashboardTheme
  headerColorRef.current = dashboardHeaderColor
  headerVisibleRef.current = dashboardHeaderVisible
  canvasBgRef.current = canvasBgColor

  // Role assignment
  const [availableRoles, setAvailableRoles] = useState([])
  const [reportRoles, setReportRoles] = useState([])

  // Responsive layout
  const [windowWidth, setWindowWidth] = useState(typeof window !== 'undefined' ? window.innerWidth : 1920)
  useEffect(() => {
    const handler = () => setWindowWidth(window.innerWidth)
    window.addEventListener('resize', handler)
    return () => window.removeEventListener('resize', handler)
  }, [])
  const isSmallScreen = windowWidth < 1440
  const isMobile = windowWidth < 768

  // Mobile field tap → zone picker
  const [pendingField, setPendingField] = useState(null) // field waiting for zone selection

  // Export menu
  const [showExportMenu, setShowExportMenu] = useState(false)
  const [showMobileMenu, setShowMobileMenu] = useState(false)
  // The report as a PDF, behind the app's progress overlay (utils/exportJob.js).
  const exportPdf = () => runExport(reportPdfTask(report?.name))
  const [applyingTemplate, setApplyingTemplate] = useState(false)

  // Right panel mode: 'visual' or 'settings'
  const [rightPanelMode, setRightPanelMode] = useState('settings')

  // Auto-save debounce
  const saveTimeoutRef = useRef(null)
  const settingsSaveRef = useRef(null)
  const [lastSaved, setLastSaved] = useState(null)
  const [hasUnsavedChanges, setHasUnsavedChanges] = useState(false)
  // A failed save/page action is shown in the toolbar, not in a blocking browser dialog.
  const [notice, setNotice] = useState(null)
  const noticeTimerRef = useRef(null)
  const showNotice = useCallback((msg) => {
    clearTimeout(noticeTimerRef.current)
    setNotice(msg)
    noticeTimerRef.current = setTimeout(() => setNotice(null), 8000)
  }, [])
  useEffect(() => () => clearTimeout(noticeTimerRef.current), [])
  const layoutInitializedRef = useRef(false)
  const visualSaveRef = useRef({}) // { [visualId]: { timeout, pendingUpdates } }
  const queryExecTimeoutRef = useRef({}) // Debounce query execution per visual
  const updateVisualRef = useRef(null) // Store latest updateVisual function
  const visualsRef = useRef([]) // Store latest visuals for functional reads
  const tempIdMapRef = useRef({}) // { [tempId]: realId } once a visual's POST resolves
  const deletedTempIdsRef = useRef(new Set()) // temp visuals deleted while their POST was still in flight
  const execSeqRef = useRef({}) // { [visualId]: n } latest query request per visual; older responses are dropped
  const execInFlightRef = useRef(0) // number of executeAllVisuals runs in flight (drives `executing`)
  const lastUndoRef = useRef({ id: null, at: 0 }) // coalesces undo snapshots for a burst of edits to one visual

  // ============================================================
  // Load report and schema
  // ============================================================
  useEffect(() => {
    loadSchema()
    if (reportId && reportId !== 'new') {
      loadReport()
    } else {
      setLoading(false)
    }
  }, [reportId])

  const loadSchema = async () => {
    try {
      // The tables this user's role may put in a report and the roles a report
      // can be given to, in one answer (a role with manage_reports needs no
      // Settings permission for it, and is not sent the whole configuration).
      const res = await secureFetch(`${API_BASE}/api/reports/meta/builder`, { headers })
      if (res.ok) {
        const data = await res.json()
        if (data.schema?.tables) setSchema(data.schema)
        if (Array.isArray(data.roles)) setAvailableRoles(data.roles)
      }
    } catch (err) {
      console.error('Failed to load schema:', err)
    }
  }

  // Helper: Extract columns from SQL SELECT clause and sync to field bindings
  const syncColumnsFromSQL = (visual) => {
    if (!visual.sqlQuery || !visual.fieldBindings) return visual

    try {
      const sql = visual.sqlQuery
      const bindings = JSON.parse(JSON.stringify(visual.fieldBindings))
      let updated = false

      // Extract SELECT clause — must handle subqueries like (SELECT ... FROM ...)
      // Strategy: find the main FROM by skipping parenthesized subqueries
      let selectClause = ''
      const selectStart = sql.search(/SELECT\s+/i)
      if (selectStart === -1) return visual
      const afterSelect = sql.substring(selectStart).replace(/^SELECT\s+/i, '')
      // Strip TOP N / TOP (N) so it doesn't interfere with column parsing
      const afterTop = afterSelect.replace(/^TOP\s+\(?\d+\)?\s+/i, '')
      // Walk through the string, tracking paren depth, to find the main FROM
      let depth = 0
      let mainFromIdx = -1
      for (let ci = 0; ci < afterTop.length; ci++) {
        if (afterTop[ci] === '(') depth++
        else if (afterTop[ci] === ')') depth--
        else if (depth === 0 && afterTop.substring(ci).match(/^FROM\s/i)) {
          mainFromIdx = ci
          break
        }
      }
      if (mainFromIdx === -1) return visual
      selectClause = afterTop.substring(0, mainFromIdx).trim()

      // Extract table name from SQL
      const fromMatch = sql.match(/FROM\s+(?:\[)?(\w+)(?:\])?/i)
      const tableName = fromMatch ? fromMatch[1] : ''

      // Parse columns from SELECT clause
      // Need to handle complex expressions with nested CASE statements
      // Strategy: Find all "AS alias" patterns, then work backwards to find the expression
      const columns = []

      // Find all "AS alias" patterns, but skip CAST(... AS type) and CONVERT(type, ...) patterns
      // SQL type keywords that appear after CAST(... AS <type>) and should NOT be treated as column aliases
      const sqlTypeKeywords = new Set([
        'char', 'varchar', 'nchar', 'nvarchar', 'text', 'ntext',
        'int', 'integer', 'bigint', 'smallint', 'tinyint',
        'decimal', 'numeric', 'float', 'real', 'money', 'smallmoney',
        'date', 'datetime', 'datetime2', 'smalldatetime', 'time', 'datetimeoffset',
        'bit', 'binary', 'varbinary', 'image',
        'xml', 'uniqueidentifier', 'sql_variant', 'timestamp'
      ])

      const asPattern = /\s+AS\s+(?:\[([^\]]+)\]|(\w+))/gi
      let asMatch
      const asMatches = []

      while ((asMatch = asPattern.exec(selectClause)) !== null) {
        const alias = asMatch[1] || asMatch[2] // [1] = bracketed alias, [2] = plain alias

        // Skip if the alias is a SQL type keyword (e.g., CAST([X] AS char(8)))
        if (sqlTypeKeywords.has(alias.toLowerCase())) continue

        // Also skip if inside a CAST() / TRY_CAST() / CONVERT() expression
        // by checking for unmatched open parens from the nearest CAST/CONVERT before this AS
        const textBefore = selectClause.substring(0, asMatch.index).toUpperCase()
        const lastCast = Math.max(textBefore.lastIndexOf('CAST('), textBefore.lastIndexOf('TRY_CAST('), textBefore.lastIndexOf('CONVERT('))
        if (lastCast !== -1) {
          const betweenText = selectClause.substring(lastCast, asMatch.index)
          const opens = (betweenText.match(/\(/g) || []).length
          const closes = (betweenText.match(/\)/g) || []).length
          if (opens > closes) continue
        }

        asMatches.push({
          alias: alias,
          aliasEnd: asMatch.index + asMatch[0].length,
          aliasStart: asMatch.index
        })
      }

      // For each AS alias, find the expression before it
      for (let i = 0; i < asMatches.length; i++) {
        const asMatch = asMatches[i]
        const nextAsStart = i < asMatches.length - 1 ? asMatches[i + 1].aliasStart : selectClause.length

        // Find the start of this expression (after previous comma or start of SELECT)
        let exprStart = i === 0 ? 0 : asMatches[i - 1].aliasEnd
        // Skip to after comma if present
        while (exprStart < asMatch.aliasStart && /[\s,]/.test(selectClause[exprStart])) {
          exprStart++
        }

        // Extract expression (everything between exprStart and aliasStart)
        const expression = selectClause.substring(exprStart, asMatch.aliasStart).trim()

        if (!expression) continue

        // Determine aggregation from expression
        // Check if expression starts with an aggregation function
        let aggregation = 'NONE'
        const trimmedExpr = expression.trim()

        if (trimmedExpr.match(/^SUM\s*\(/i)) {
          aggregation = 'SUM'
        } else if (trimmedExpr.match(/^COUNT\s*\(\s*DISTINCT/i)) {
          aggregation = 'COUNT DISTINCT'
        } else if (trimmedExpr.match(/^COUNT\s*\(/i)) {
          aggregation = 'COUNT'
        } else if (trimmedExpr.match(/^AVG\s*\(/i)) {
          aggregation = 'AVG'
        } else if (trimmedExpr.match(/^MIN\s*\(/i)) {
          aggregation = 'MIN'
        } else if (trimmedExpr.match(/^MAX\s*\(/i)) {
          aggregation = 'MAX'
        } else if (/\bSUM\s*\(/i.test(trimmedExpr) || /\bAVG\s*\(/i.test(trimmedExpr) || /\bCOUNT\s*\(/i.test(trimmedExpr) || /\bMIN\s*\(/i.test(trimmedExpr) || /\bMAX\s*\(/i.test(trimmedExpr)) {
          // Expression contains aggregation but doesn't start with it
          // e.g., subquery: (SELECT SUM(...) FROM ...) or CASE with SUM inside
          // Keep aggregation as NONE (raw SQL handles it) but mark as measure below
          aggregation = 'NONE'
        }

        // Determine field type: measure if has aggregation OR expression contains aggregate functions / subqueries
        const hasEmbeddedAgg = /\b(SUM|AVG|COUNT|MIN|MAX)\s*\(/i.test(trimmedExpr)
        const isSubquery = /^\(\s*SELECT\b/i.test(trimmedExpr)
        const fieldType = (aggregation !== 'NONE' || hasEmbeddedAgg || isSubquery) ? 'measure' : 'dimension'

        columns.push({
          column: asMatch.alias,
          table: tableName,
          aggregation: aggregation,
          fieldType: fieldType
        })
      }

      if (columns.length === 0) return visual

      // Store ALL detected aliases so FieldBindingPanel can show unbound ones
      const detectedAliases = columns.map(c => ({ ...c }))

      // Determine which zone to add columns to based on visual type
      const isCard = visual.visualType === 'card' || visual.visualType === 'kpi'
      const isTable = visual.visualType === 'table' || visual.visualType === 'matrix' || visual.visualType === 'pivot'

      if (isTable) {
        // For tables: all columns go in axis zone
        const newColumns = columns.map(col => {
          const existing = (bindings.axis || []).find(f => f.column === col.column)
          return existing ? { ...existing, aggregation: col.aggregation, fieldType: col.fieldType } : col
        })
        const oldCols = (bindings.axis || []).map(f => `${f.column}:${f.aggregation}`).join(',')
        const newCols = newColumns.map(f => `${f.column}:${f.aggregation}`).join(',')
        if (oldCols !== newCols) {
          bindings.axis = newColumns
          updated = true
        }
      } else if (isCard) {
        // For cards: all columns go in values zone
        const newColumns = columns.map(col => {
          const existing = (bindings.values || []).find(f => f.column === col.column)
          return existing ? { ...existing, aggregation: col.aggregation, fieldType: col.fieldType } : col
        })
        const oldCols = (bindings.values || []).map(f => `${f.column}:${f.aggregation}`).join(',')
        const newCols = newColumns.map(f => `${f.column}:${f.aggregation}`).join(',')
        if (oldCols !== newCols) {
          bindings.values = newColumns
          updated = true
        }
      } else {
        // For charts: separate dimensions → axis, measures → values
        // Smart detection: if there are multiple dimension columns, detect which
        // one is a series/legend column and route it to the legend zone
        const SERIES_NAMES = ['series', 'type', 'group', 'segment', 'channel', 'category_type', 'source']
        const dimensions = columns.filter(c => c.fieldType === 'dimension')
        const measures = columns.filter(c => c.fieldType === 'measure')

        // Separate axis dimensions from legend dimensions
        let axisDims = dimensions
        let legendDim = null

        if (dimensions.length >= 2 && measures.length >= 1) {
          // Check if any dimension column name matches known series/legend names
          const seriesCandidate = dimensions.find(d =>
            SERIES_NAMES.includes(d.column.toLowerCase())
          )
          if (seriesCandidate) {
            legendDim = seriesCandidate
            axisDims = dimensions.filter(d => d !== seriesCandidate)
          } else {
            // Heuristic: first dimension is axis (label), second is legend (series)
            axisDims = [dimensions[0]]
            legendDim = dimensions[1]
          }
        }

        // Sync axis zone with axis dimensions
        const newAxis = axisDims.map(col => {
          const existing = (bindings.axis || []).find(f => f.column === col.column)
          return existing ? { ...existing, aggregation: col.aggregation, fieldType: col.fieldType } : col
        })
        const oldAxisCols = (bindings.axis || []).map(f => `${f.column}:${f.aggregation}`).join(',')
        const newAxisCols = newAxis.map(f => `${f.column}:${f.aggregation}`).join(',')
        if (oldAxisCols !== newAxisCols) {
          bindings.axis = newAxis
          updated = true
        }

        // Sync legend zone if a legend dimension was detected
        if (legendDim) {
          const existing = (bindings.legend || []).find(f => f.column === legendDim.column)
          const newLegend = [existing ? { ...existing, aggregation: legendDim.aggregation, fieldType: legendDim.fieldType } : legendDim]
          const oldLegendCols = (bindings.legend || []).map(f => `${f.column}:${f.aggregation}`).join(',')
          const newLegendCols = newLegend.map(f => `${f.column}:${f.aggregation}`).join(',')
          if (oldLegendCols !== newLegendCols) {
            bindings.legend = newLegend
            updated = true
          }
        }

        // Sync values zone with measures
        const newValues = measures.map(col => {
          const existing = (bindings.values || []).find(f => f.column === col.column)
          return existing ? { ...existing, aggregation: col.aggregation, fieldType: col.fieldType } : col
        })
        const oldValCols = (bindings.values || []).map(f => `${f.column}:${f.aggregation}`).join(',')
        const newValCols = newValues.map(f => `${f.column}:${f.aggregation}`).join(',')
        if (oldValCols !== newValCols) {
          bindings.values = newValues
          updated = true
        }
      }

      if (updated) {
        return { ...visual, fieldBindings: bindings, detectedAliases }
      }
      // Always attach detectedAliases even if bindings didn't change
      if (visual.detectedAliases?.length !== detectedAliases.length) {
        return { ...visual, detectedAliases }
      }
      return visual
    } catch (err) {
      console.warn('Failed to sync columns from SQL:', err)
      return visual
    }
  }

  // Helper: Parse aggregation from SQL query and sync with field bindings
  const syncAggregationFromSQL = (visual) => {
    if (!visual.sqlQuery || !visual.fieldBindings) return visual

    try {
      const sql = visual.sqlQuery
      const bindings = JSON.parse(JSON.stringify(visual.fieldBindings))
      let updated = false

      // Helper to extract aggregation from SQL expression
      const extractAggregation = (sql, columnName) => {
        // Escape special regex characters in column name
        const escapedColumn = columnName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

        // Match patterns like: SUM([table].[column]), COUNT([table].[column]), AVG([table].[column]), etc.
        // Also match: SUM([column]), COUNT([column]), etc.
        // Pattern: AGG_FUNC([table].[column]) or AGG_FUNC([column])
        const patterns = [
          // Match SUM([table].[column]) or SUM([column])
          new RegExp(`(SUM|COUNT|AVG|MIN|MAX)\\s*\\([^)]*\\[${escapedColumn}\\][^)]*\\)`, 'i'),
          // Match COUNT(DISTINCT [table].[column])
          new RegExp(`COUNT\\s*\\(\\s*DISTINCT\\s+[^)]*\\[${escapedColumn}\\][^)]*\\)`, 'i')
        ]

        for (const pattern of patterns) {
          const match = sql.match(pattern)
          if (match) {
            if (match[0].toUpperCase().includes('COUNT') && match[0].toUpperCase().includes('DISTINCT')) {
              return 'COUNT DISTINCT'
            }
            const agg = match[1]?.toUpperCase().trim()
            if (agg) return agg
          }
        }

        // Check if column appears without aggregation (direct reference in SELECT)
        // Look for [column] or [table].[column] in SELECT clause without aggregation
        const selectMatch = sql.match(/SELECT\s+(.+?)\s+FROM/i)
        if (selectMatch) {
          const selectClause = selectMatch[1]
          // Check if this column appears directly (not in an aggregation function)
          // Pattern: [column] OR [table].[column]
          const directPattern = new RegExp(`\\[${escapedColumn}\\]|\\[\\w+\\]\\.\\[${escapedColumn}\\]`, 'i')
          if (directPattern.test(selectClause)) {
            // Check if there's any aggregation function in the SELECT clause
            const hasAggregation = /(SUM|COUNT|AVG|MIN|MAX)\s*\(/i.test(selectClause)
            if (!hasAggregation) {
              return 'NONE'
            }
          }
        }

        return null
      }

      // Sync aggregation for all zones
      const zones = ['axis', 'values', 'legend', 'tooltip']
      zones.forEach(zone => {
        if (Array.isArray(bindings[zone])) {
          bindings[zone] = bindings[zone].map(field => {
            if (field.column) {
              const aggFromSQL = extractAggregation(sql, field.column)
              if (aggFromSQL && field.aggregation !== aggFromSQL) {
                updated = true
                return { ...field, aggregation: aggFromSQL }
              }
            }
            return field
          })
        }
      })

      if (updated) {
        return { ...visual, fieldBindings: bindings }
      }
      return visual
    } catch (err) {
      console.warn('Failed to sync aggregation from SQL:', err)
      // Return original visual if parsing fails
      return visual
    }
  }

  const loadReport = async () => {
    try {
      setLoading(true)
      const res = await secureFetch(`${API_BASE}/api/reports/${reportId}`, { headers })
      if (!res.ok) throw new Error('Failed to load report')
      const data = await res.json()

      setReport(data)
      let visualsData = data.visuals || []

      // Sync columns and aggregation from SQL for all visuals
      visualsData = visualsData.map(visual => {
        // First sync columns from SQL, then sync aggregation
        let synced = syncColumnsFromSQL(visual)
        synced = syncAggregationFromSQL(synced)
        return synced
      })

      setVisuals(visualsData)
      visualsRef.current = visualsData // Update ref
      if (data.pages?.length > 0) setPages(data.pages)
      setReportRoles(data.roles || [])

      // Restore saved settings
      if (data.settings && Object.keys(data.settings).length > 0) {
        const s = data.settings
        if (s.theme) setDashboardTheme(s.theme)
        if (s.headerColor) setDashboardHeaderColor(s.headerColor)
        if (s.headerVisible !== undefined) setDashboardHeaderVisible(s.headerVisible)
        if (s.canvasBgColor !== undefined) setCanvasBgColor(s.canvasBgColor)
      }

      // Execute queries to load data immediately (no delay)
      if (data.visuals?.length > 0) {
        executeAllVisuals()
      }
    } catch (err) {
      console.error('Failed to load report:', err)
    } finally {
      setLoading(false)
    }
  }

  // Re-execute visuals when switching pages (skip initial mount — loadReport handles that)
  const initialLoadDone = useRef(false)
  useEffect(() => {
    if (!initialLoadDone.current) {
      initialLoadDone.current = true
      return
    }
    if (visualsRef.current.some(v => (v.pageIndex || 0) === activePage && v.sqlQuery)) {
      executeAllVisuals()
    }
  }, [activePage])

  // ============================================================
  // Execute visual queries
  // ============================================================
  const executeAllVisuals = async (filtersOverride, skipVisualId) => {
    execInFlightRef.current += 1
    try {
      setExecuting(true)
      // Array check: the Refresh button passes its click event as the first argument
      const activeFilters = Array.isArray(filtersOverride) ? filtersOverride : crossFiltersRef.current
      // Skip all slicers that have active filters — preserves their React state (checkmarks)
      const activeSlicerIds = new Set(activeFilters.map(f => f.sourceVisualId).filter(Boolean))
      if (skipVisualId) activeSlicerIds.add(skipVisualId)
      const pageVisuals = visualsRef.current.filter(v => (v.pageIndex || 0) === activePage)

      // Set visuals to loading — skip active slicers so their React state is preserved
      setVisualData(prev => {
        const next = { ...prev }
        for (const v of pageVisuals) {
          if (v.sqlQuery && !activeSlicerIds.has(v.id)) next[v.id] = { data: [], error: null, loading: true }
        }
        return next
      })

      // Execute each visual in parallel — skip active slicers (they don't need re-query)
      await Promise.all(pageVisuals.map(async (visual) => {
        if (!visual.sqlQuery || activeSlicerIds.has(visual.id)) return
        const seq = (execSeqRef.current[visual.id] || 0) + 1
        execSeqRef.current[visual.id] = seq
        const isLatest = () => execSeqRef.current[visual.id] === seq
        try {
          const res = await secureFetch(`${API_BASE}/api/reports/${reportId}/execute`, {
            method: 'POST', headers,
            body: JSON.stringify({ visualId: visual.id, pageIndex: activePage, filters: activeFilters })
          })
          if (!res.ok) {
            // Retry once on 500/504 (cold start)
            if (res.status === 504 || res.status === 500) {
              const retry = await secureFetch(`${API_BASE}/api/reports/${reportId}/execute`, {
                method: 'POST', headers,
                body: JSON.stringify({ visualId: visual.id, pageIndex: activePage, filters: activeFilters })
              })
              if (retry.ok) {
                const { visualData: data } = await retry.json()
                if (data?.[0] && isLatest()) {
                  setVisualData(prev => ({ ...prev, [data[0].visualId]: { data: data[0].data, error: data[0].error, loading: false } }))
                }
                return
              }
            }
            if (isLatest()) setVisualData(prev => ({ ...prev, [visual.id]: { data: [], error: 'Query failed', loading: false } }))
            return
          }
          const { visualData: data } = await res.json()
          if (data?.[0] && isLatest()) {
            setVisualData(prev => ({ ...prev, [data[0].visualId]: { data: data[0].data, error: data[0].error, loading: false } }))
          }
        } catch (err) {
          if (isLatest()) setVisualData(prev => ({ ...prev, [visual.id]: { data: [], error: err.message, loading: false } }))
        }
      }))
    } catch (err) {
      console.error('Failed to execute visuals:', err)
    } finally {
      execInFlightRef.current -= 1
      if (execInFlightRef.current === 0) setExecuting(false)
    }
  }

  const executeSingleVisual = async (visualId, sqlQuery) => {
    if (!sqlQuery) return
    const seq = (execSeqRef.current[visualId] || 0) + 1
    execSeqRef.current[visualId] = seq
    setVisualData(prev => ({ ...prev, [visualId]: { data: [], error: null, loading: true } }))
    try {
      const res = await secureFetch(`${API_BASE}/api/reports/${reportId}/execute-query`, {
        method: 'POST', headers,
        body: JSON.stringify({ sqlQuery })
      })
      if (!res.ok) {
        // 403: the server says what the role may not read; shown on the visual
        const refused = res.status === 403 ? await res.json().catch(() => null) : null
        throw new Error(refused?.error || 'Query failed')
      }
      const { data } = await res.json()
      // A newer query for this visual was started meanwhile — don't let this older result overwrite it
      if (execSeqRef.current[visualId] !== seq) return
      setVisualData(prev => ({ ...prev, [visualId]: { data, error: null, loading: false } }))

      // Sync field bindings: try SQL parsing first, then fallback to result-based detection
      const visual = visualsRef.current.find(v => v.id === visualId)
      if (!visual) return

      const bindings = visual?.fieldBindings || { axis: [], values: [], legend: [], tooltip: [], filters: [] }
      const hasBindings = bindings.values?.length > 0 || bindings.axis?.length > 0
      const isTable = visual.visualType === 'table' || visual.visualType === 'matrix' || visual.visualType === 'pivot'
      const isCard = visual.visualType === 'card' || visual.visualType === 'kpi'
      const shouldSync = !hasBindings || (isTable && (!bindings.axis || bindings.axis.length === 0))

      // Always detect SQL aliases for the Available Columns feature
      if (visual.sqlQuery) {
        const synced = syncColumnsFromSQL(visual)
        if (synced.detectedAliases && synced.detectedAliases.length > 0) {
          const currentAliases = (visual.detectedAliases || []).map(a => a.column).join(',')
          const newAliases = synced.detectedAliases.map(a => a.column).join(',')
          if (currentAliases !== newAliases) {
            updateVisual(visualId, { detectedAliases: synced.detectedAliases }, { skipUndo: true })
          }
        }
      }

      if (shouldSync) {
        // Try SQL-based sync first (most accurate — understands aggregations, subqueries, etc.)
        let syncedVisual = visual.sqlQuery ? syncColumnsFromSQL(visual) : visual
        const syncWorked = syncedVisual !== visual

        if (syncWorked) {
          // SQL sync produced new bindings — use them directly
          updateVisual(visualId, { fieldBindings: syncedVisual.fieldBindings, detectedAliases: syncedVisual.detectedAliases }, { skipUndo: true })
        } else if (data?.length > 0) {
          // Fallback: use actual query result columns + data types
          const cols = Object.keys(data[0])
          const numCols = cols.filter(k => typeof data[0][k] === 'number')
          const strCols = cols.filter(k => typeof data[0][k] === 'string')

          const newBindings = { ...bindings }

          if (isTable) {
            newBindings.axis = cols.map(col => ({
              column: col, table: '', aggregation: 'NONE',
              fieldType: typeof data[0][col] === 'number' ? 'measure' : 'dimension'
            }))
          } else if (isCard) {
            newBindings.values = numCols.map(col => ({
              column: col, table: '', aggregation: 'NONE', fieldType: 'measure'
            }))
          } else {
            // For charts: string cols → axis, numeric cols → values
            if (strCols.length > 0) newBindings.axis = [{ column: strCols[0], table: '', aggregation: 'NONE' }]
            newBindings.values = numCols.slice(0, 3).map(k => ({ column: k, table: '', aggregation: 'SUM' }))
          }
          updateVisual(visualId, { fieldBindings: newBindings }, { skipUndo: true })
        }
      }
    } catch (err) {
      if (execSeqRef.current[visualId] === seq) setVisualData(prev => ({ ...prev, [visualId]: { data: [], error: err.message, loading: false } }))
    }
  }

  // ============================================================
  // Visual CRUD operations
  // ============================================================
  const addVisual = async (visualType, extraProps = {}, { skipUndo = false } = {}) => {
    // Calculate position - find first open spot
    const pageVisuals = visuals.filter(v => v.pageIndex === activePage)
    let maxY = 0
    for (const v of pageVisuals) {
      const bottom = (v.positionY || 0) + (v.height || 4)
      if (bottom > maxY) maxY = bottom
    }

    const sizes = {
      card: { w: 3, h: 2 }, kpi: { w: 3, h: 2 },
      table: { w: 12, h: 6 }, pie: { w: 4, h: 4 }, donut: { w: 4, h: 4 },
      gauge: { w: 3, h: 3 }, slicer: { w: 3, h: 3 },
      default: { w: 6, h: 4 }
    }
    const size = sizes[visualType] || sizes.default

    // Generate temp ID for optimistic UI
    const tempId = `temp_${Date.now()}_${Math.random().toString(36).slice(2)}`
    const visual = {
      id: tempId,
      visualType,
      title: extraProps.title || `${visualType.charAt(0).toUpperCase() + visualType.slice(1)}`,
      positionX: extraProps.positionX ?? 0,
      positionY: extraProps.positionY ?? maxY,
      width: extraProps.width ?? size.w,
      height: extraProps.height ?? size.h,
      config: extraProps.config || {},
      sqlQuery: extraProps.sqlQuery || '',
      pageIndex: activePage,
      fieldBindings: extraProps.fieldBindings || { axis: [], values: [], legend: [], tooltip: [], filters: [] },
      filters: {}
    }

    // OPTIMISTIC: Add to state immediately
    if (!skipUndo) pushUndo()
    setVisuals(prev => {
      const updated = [...prev, visual]
      visualsRef.current = updated
      return updated
    })
    setSelectedVisualId(tempId)
    setHasUnsavedChanges(true)

    // BACKGROUND: POST to server, swap temp ID for real ID
    try {
      const res = await secureFetch(`${API_BASE}/api/reports/${reportId}/visuals`, {
        method: 'POST', headers, body: JSON.stringify({ ...visual, id: undefined })
      })
      if (!res.ok) throw new Error('Failed to add visual')
      const { visual: saved } = await res.json()

      // Deleted by the user while the POST was in flight — remove it on the server too
      if (deletedTempIdsRef.current.has(tempId)) {
        deletedTempIdsRef.current.delete(tempId)
        secureFetch(`${API_BASE}/api/reports/${reportId}/visuals/${saved.id}`, { method: 'DELETE', headers })
          .catch(err => console.error('Failed to delete orphaned visual:', err))
        return
      }
      tempIdMapRef.current[tempId] = saved.id

      // Swap temp ID for real server ID
      setVisuals(prev => {
        const updated = prev.map(v => v.id === tempId ? { ...v, id: saved.id } : v)
        visualsRef.current = updated
        return updated
      })
      setSelectedVisualId(prev => prev === tempId ? saved.id : prev)

      // Edits made before the POST returned were held under the temp id (never PUT to a temp_ id);
      // re-queue them against the real id now.
      const heldEdits = visualSaveRef.current[tempId]
      if (heldEdits) {
        clearTimeout(heldEdits.timeout)
        delete visualSaveRef.current[tempId]
        if (Object.keys(heldEdits.pendingUpdates).length > 0) {
          updateVisualRef.current(saved.id, heldEdits.pendingUpdates, { skipUndo: true })
        }
      }

      // Execute SQL if present (only with real ID)
      const latestSql = visualsRef.current.find(v => v.id === saved.id || v.id === tempId)?.sqlQuery ?? visual.sqlQuery
      if (latestSql) executeSingleVisual(saved.id, latestSql)
      return saved.id
    } catch (err) {
      console.error('Failed to add visual:', err)
      const heldEdits = visualSaveRef.current[tempId]
      if (heldEdits) { clearTimeout(heldEdits.timeout); delete visualSaveRef.current[tempId] }
      deletedTempIdsRef.current.delete(tempId)
      // ROLLBACK: remove the optimistic visual
      setVisuals(prev => {
        const updated = prev.filter(v => v.id !== tempId)
        visualsRef.current = updated
        return updated
      })
    }
  }

  const updateVisual = async (visualId, updates, { skipUndo = false } = {}) => {
    // A caller may still hold the temp id after the POST resolved — use the real id
    visualId = tempIdMapRef.current[visualId] ?? visualId
    // One undo step per burst of edits to the same visual (not one per keystroke);
    // automatic updates (skipUndo) don't create undo steps at all.
    if (!skipUndo) {
      const now = Date.now()
      const last = lastUndoRef.current
      if (last.id !== visualId || now - last.at > 1000) pushUndo()
      lastUndoRef.current = { id: visualId, at: now }
    }
    setVisuals(prev => {
      let updated = prev.map(v => v.id === visualId ? { ...v, ...updates } : v)

      // NOTE: Column sync from SQL is now done only after successful query execution
      // (inside executeSingleVisual) to avoid extracting partial column names during typing

      // Update ref with latest visuals for functional reads
      visualsRef.current = updated
      return updated
    })
    setHasUnsavedChanges(true)

    // Accumulate pending updates per visual and debounce save
    const entry = visualSaveRef.current[visualId] || { timeout: null, pendingUpdates: {} }
    clearTimeout(entry.timeout)

    // Deep merge config objects, always use latest for fieldBindings and sqlQuery
    const merged = { ...entry.pendingUpdates }
    for (const [key, value] of Object.entries(updates)) {
      if (key === 'config' && merged.config) {
        merged.config = { ...merged.config, ...value }
      } else if (key === 'fieldBindings' || key === 'sqlQuery') {
        // Always use the latest fieldBindings and sqlQuery to avoid stale data
        merged[key] = value
      } else {
        merged[key] = value
      }
    }

    entry.pendingUpdates = merged
    entry.timeout = setTimeout(async () => {
      // POST for this visual hasn't returned yet: keep the edits queued; addVisual
      // re-sends them against the real id once it is known.
      if (typeof visualId === 'string' && visualId.startsWith('temp_')) { entry.timeout = null; return }
      const { detectedAliases: _drop, ...toSave } = entry.pendingUpdates // strip client-only fields
      entry.pendingUpdates = {}
      delete visualSaveRef.current[visualId]

      // Check if toSave has any valid fields before sending
      const hasValidFields = Object.keys(toSave).some(key => {
        const value = toSave[key]
        // Check if value is not undefined and not null
        if (value === undefined || value === null) return false
        // For objects/arrays, check if they're not empty
        if (typeof value === 'object' && !Array.isArray(value)) {
          return Object.keys(value).length > 0
        }
        // For strings, check if not empty (but allow empty string for sqlQuery)
        if (typeof value === 'string' && key !== 'sqlQuery' && value.trim() === '') return false
        return true
      })

      if (!hasValidFields) {
        // No valid fields to update, skip the API call
        return
      }

      try {
        const res = await secureFetch(`${API_BASE}/api/reports/${reportId}/visuals/${visualId}`, {
          method: 'PUT', headers, body: JSON.stringify(toSave)
        })

        if (!res.ok) {
          let errorMsg = `HTTP ${res.status}`
          try {
            const errorData = await res.json()
            errorMsg = errorData.error || errorMsg
          } catch {
            // Response body is not JSON — try text
            try { errorMsg = await res.text() || errorMsg } catch { }
          }
          console.error('Failed to save visual:', errorMsg)
        }
      } catch (err) {
        console.error('Failed to save visual:', err)
      }
    }, 1000)
    visualSaveRef.current[visualId] = entry

    // Always update visual data, even if SQL is empty
    if (updates.sqlQuery !== undefined) {
      if (updates.sqlQuery) {
        // Debounce query execution to avoid flooding the server with incomplete SQL while typing
        clearTimeout(queryExecTimeoutRef.current[visualId])
        queryExecTimeoutRef.current[visualId] = setTimeout(() => {
          // Read the LATEST sqlQuery from the ref, not the stale closure value
          const latestVisual = visualsRef.current.find(v => v.id === visualId)
          if (latestVisual?.sqlQuery) {
            executeSingleVisual(visualId, latestVisual.sqlQuery)
          }
        }, 800)
      } else {
        // Clear any pending execution and visual data when SQL is empty
        clearTimeout(queryExecTimeoutRef.current[visualId])
        setVisualData(prev => ({ ...prev, [visualId]: { data: [], error: null, loading: false } }))
      }
    }
  }

  // Store latest updateVisual in ref
  updateVisualRef.current = updateVisual

  const deleteVisual = async (visualId) => {
    visualId = tempIdMapRef.current[visualId] ?? visualId
    // Skip server call for temp visuals (not yet saved)
    const isTemp = typeof visualId === 'string' && visualId.startsWith('temp_')
    const deletedIndex = visualsRef.current.findIndex(v => v.id === visualId)
    const deletedVisual = visualsRef.current[deletedIndex]
    if (isTemp) {
      // POST still in flight: addVisual deletes it on the server once the real id arrives
      deletedTempIdsRef.current.add(visualId)
      const held = visualSaveRef.current[visualId]
      if (held) { clearTimeout(held.timeout); delete visualSaveRef.current[visualId] }
    }

    // OPTIMISTIC: Remove immediately
    pushUndo()
    setVisuals(prev => {
      const updated = prev.filter(v => v.id !== visualId)
      visualsRef.current = updated
      return updated
    })
    if (selectedVisualId === visualId) setSelectedVisualId(null)
    setHasUnsavedChanges(true)

    // BACKGROUND: Fire DELETE (skip for temp visuals)
    if (!isTemp) {
      try {
        const res = await secureFetch(`${API_BASE}/api/reports/${reportId}/visuals/${visualId}`, {
          method: 'DELETE', headers
        })
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
      } catch (err) {
        console.error('Failed to delete visual:', err)
        // ROLLBACK on failure — put it back where it was
        if (deletedVisual) {
          setVisuals(prev => {
            if (prev.some(v => v.id === visualId)) return prev
            const updated = [...prev]
            updated.splice(Math.min(Math.max(deletedIndex, 0), updated.length), 0, deletedVisual)
            visualsRef.current = updated
            return updated
          })
        }
      }
    }
  }

  const duplicateVisual = async (visualId) => {
    const visual = visuals.find(v => v.id === visualId)
    if (!visual) return
    await addVisual(visual.visualType, {
      ...visual, id: undefined,
      title: `${visual.title} (Copy)`,
      positionY: visual.positionY + visual.height
    })
  }

  // ============================================================
  // Layout changes
  // ============================================================
  const handleLayoutChange = useCallback((newLayout) => {
    // Skip the first layout change fired on mount by react-grid-layout
    if (!layoutInitializedRef.current) {
      layoutInitializedRef.current = true
      return
    }

    // Validate that newLayout is an array and has items
    if (!Array.isArray(newLayout) || newLayout.length === 0) {
      return
    }

    setVisuals(prev => {
      const updated = prev.map(v => {
        const item = newLayout.find(l => l.i === String(v.id))
        if (item) return { ...v, positionX: item.x, positionY: item.y, width: item.w, height: item.h }
        return v
      })
      visualsRef.current = updated // Update ref
      return updated
    })
    setHasUnsavedChanges(true)

    clearTimeout(saveTimeoutRef.current)
    saveTimeoutRef.current = setTimeout(async () => {
      try {
        // Validate layout items have valid IDs before creating batch
        const batch = newLayout
          .filter(l => l.i && !isNaN(parseInt(l.i))) // Filter out invalid items
          .map(l => ({
            id: parseInt(l.i),
            positionX: l.x,
            positionY: l.y,
            width: l.w,
            height: l.h
          }))

        // Don't send request if batch is empty
        if (batch.length === 0) {
          return
        }

        const res = await secureFetch(`${API_BASE}/api/reports/${reportId}/visuals/batch`, {
          method: 'PUT',
          headers,
          body: JSON.stringify({ visuals: batch })
        })

        if (!res.ok) {
          const errorData = await res.json().catch(() => ({ error: 'Unknown error' }))
          console.error('Failed to save layout:', errorData.error || `HTTP ${res.status}`)
          return
        }
      } catch (err) {
        console.error('Failed to save layout:', err)
      }
    }, 1500)
  }, [reportId, headers])

  // ============================================================
  // Field binding handlers — SQL regeneration rules (Power BI-style):
  // - Field added to data zone (axis/values/legend) → regenerate SQL
  // - Field removed from data zone → regenerate SQL
  // - Aggregation changed on data zone → regenerate SQL
  // - Field moved between zones → NO SQL regeneration (just visual mapping)
  // - Field added/removed from tooltip/filters → NO SQL regeneration
  // ============================================================

  // Helper: regenerate SQL from current bindings
  // Use ref to get latest updateVisual function and get latest visual from ref
  const regenerateSql = useCallback((vid, bindings) => {
    // Get latest visual from ref (updated on every render)
    const visual = visualsRef.current.find(v => v.id === vid)
    if (!visual) return

    // Ensure bindings structure is valid
    let safeBindings = {
      axis: Array.isArray(bindings.axis) ? bindings.axis : [],
      values: Array.isArray(bindings.values) ? bindings.values : [],
      legend: Array.isArray(bindings.legend) ? bindings.legend : [],
      tooltip: Array.isArray(bindings.tooltip) ? bindings.tooltip : [],
      filters: Array.isArray(bindings.filters) ? bindings.filters : []
    }

    const allFields = [...safeBindings.axis, ...safeBindings.values, ...safeBindings.legend]
    let sqlQuery = visual.sqlQuery || '' // Preserve existing SQL as fallback

    if (allFields.length === 0) {
      sqlQuery = ''
    } else {
      // Helper to extract table name from existing SQL
      const extractTableFromSQL = (sql) => {
        if (!sql) return null
        // Try to find table name in FROM clause: FROM [TableName] or FROM TableName
        const fromMatch = sql.match(/FROM\s+(?:\[)?(\w+)(?:\])?/i)
        return fromMatch ? fromMatch[1] : null
      }

      // Ensure all fields have table property - fill from existing SQL if missing
      const tableFromSQL = extractTableFromSQL(visual.sqlQuery)
      const enrichedFields = allFields.map(f => {
        // Preserve all field properties, ensure table exists
        if (!f.table && tableFromSQL) {
          return { ...f, table: tableFromSQL }
        }
        // If field has column but no table, try to infer from existing bindings
        if (!f.table && f.column) {
          // Look for table in other fields in the same bindings
          const fieldWithTable = allFields.find(ff => ff.table && ff.column)
          if (fieldWithTable) {
            return { ...f, table: fieldWithTable.table }
          }
        }
        return f
      })

      // Validate fields have required properties
      const validFields = enrichedFields.filter(f => f.column && (f.table || tableFromSQL))

      if (validFields.length > 0) {
        // Fill in table for fields that still don't have it
        const fieldsWithTable = validFields.map(f => ({
          ...f,
          table: f.table || tableFromSQL
        }))

        const generated = generateQuery(visual.visualType, fieldsWithTable, {
          limit: 1000,
          filters: safeBindings.filters || []
        })

        // Only update SQL if generation succeeded, otherwise preserve existing
        if (generated) {
          sqlQuery = generated

          // Update bindings with enriched fields (with table property) to ensure consistency
          // Map enriched fields back to their respective zones
          safeBindings = {
            ...safeBindings,
            axis: safeBindings.axis.map(f => {
              const enriched = fieldsWithTable.find(ef => ef.column === f.column && (!f.table || ef.table === f.table))
              return enriched || f
            }),
            values: safeBindings.values.map(f => {
              const enriched = fieldsWithTable.find(ef => ef.column === f.column && (!f.table || ef.table === f.table))
              return enriched || f
            }),
            legend: safeBindings.legend.map(f => {
              const enriched = fieldsWithTable.find(ef => ef.column === f.column && (!f.table || ef.table === f.table))
              return enriched || f
            })
          }
        }
        // If generation failed, sqlQuery already has existing SQL as fallback
      } else {
        // No valid fields, set to empty
        sqlQuery = ''
      }
    }

    // Update using ref to avoid stale closure - use safeBindings to ensure structure is correct
    // This will trigger auto-execution via updateVisual's sqlQuery check
    updateVisualRef.current(vid, { fieldBindings: safeBindings, sqlQuery })
  }, [])

  const handleFieldDrop = useCallback((zone, field, visualId) => {
    const vid = visualId || selectedVisualId
    if (!vid) return

    // Get latest visual from ref (always up-to-date)
    const visual = visualsRef.current.find(v => v.id === vid)
    if (!visual) return

    // Enforce maxFields constraint
    const maxFields = getMaxFields(visual.visualType, zone)
    const currentBindings = visual.fieldBindings || { axis: [], values: [], legend: [], tooltip: [], filters: [] }
    if (maxFields !== null && (currentBindings[zone] || []).length >= maxFields) return

    const bindings = JSON.parse(JSON.stringify(currentBindings))
    const exists = bindings[zone]?.some(f => f.table === field.table && f.column === field.column)
    if (exists) return

    const isSlicer = visual.visualType === 'slicer'
    const rawFieldType = detectFieldType(field)
    const fieldType = isSlicer ? 'dimension' : rawFieldType
    const newField = {
      ...field,
      fieldType,
      aggregation: isSlicer ? null : (rawFieldType === 'measure' ? 'SUM' : null)
    }

    if (zone === 'filters') {
      newField.filterType = rawFieldType === 'measure' ? 'greaterThan' : 'in'
      newField.filterValue = rawFieldType === 'measure' ? '0' : ''
    }

    bindings[zone] = [...(bindings[zone] || []), newField]

    // If this field is a detected alias from the current SQL, just bind it — don't regenerate SQL
    const isExistingAlias = (visual.detectedAliases || []).some(a => a.column === field.column)
    if (isExistingAlias) {
      updateVisual(vid, { fieldBindings: bindings })
    } else if (isDataZone(visual.visualType, zone)) {
      // Data zone with new schema field → regenerate SQL
      regenerateSql(vid, bindings)
    } else {
      updateVisual(vid, { fieldBindings: bindings })
    }
  }, [selectedVisualId, regenerateSql])

  const handleFieldRemove = useCallback((zone, fieldIndex, visualId) => {
    const vid = visualId || selectedVisualId
    if (!vid) return

    // Get latest visual from ref (always up-to-date)
    const visual = visualsRef.current.find(v => v.id === vid)
    if (!visual) return

    const bindings = JSON.parse(JSON.stringify(visual.fieldBindings || { axis: [], values: [], legend: [], tooltip: [], filters: [] }))

    // Ensure zone array exists before filtering
    if (!Array.isArray(bindings[zone])) {
      bindings[zone] = []
    }

    // Filter out the field at the specified index
    bindings[zone] = bindings[zone].filter((_, i) => i !== fieldIndex)

    // Data zone → regenerate SQL; tooltip/filters → only update bindings
    if (isDataZone(visual.visualType, zone)) {
      regenerateSql(vid, bindings)
    } else {
      updateVisual(vid, { fieldBindings: bindings })
    }
  }, [selectedVisualId, regenerateSql])

  // Helper: Update aggregation in existing SQL while preserving structure
  const updateAggregationInSQL = (sql, columnName, oldAggregation, newAggregation) => {
    if (!sql || !columnName) return sql

    const aggMap = {
      'SUM': 'SUM', 'COUNT': 'COUNT', 'AVG': 'AVG',
      'MIN': 'MIN', 'MAX': 'MAX', 'COUNT DISTINCT': 'COUNT DISTINCT', 'NONE': null
    }
    const newAggFunc = aggMap[newAggregation]

    // ── Step 1: Extract SELECT body and the FROM-onward tail ──
    const selectFromMatch = sql.match(/^(SELECT\s+(?:TOP\s+\d+\s+)?)([\s\S]+?)\s+(FROM\s+[\s\S]*)$/i)
    if (!selectFromMatch) return sql

    const selectPrefix = selectFromMatch[1]  // "SELECT " or "SELECT TOP 1000 "
    const selectBody = selectFromMatch[2]   // column expressions
    const fromOnward = selectFromMatch[3]   // "FROM ..." to end

    // ── Step 2: Split selectBody by commas, respecting parentheses ──
    const parts = []
    let current = '', depth = 0
    for (const ch of selectBody) {
      if (ch === '(') depth++
      else if (ch === ')') depth--
      else if (ch === ',' && depth === 0) {
        parts.push(current)
        current = ''
        continue
      }
      current += ch
    }
    parts.push(current)

    // ── Step 3: Find the part containing " AS columnName" ──
    const escapedColumn = columnName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const asRegex = new RegExp(`\\bAS\\s+${escapedColumn}\\b`, 'i')

    let targetIdx = -1
    for (let i = 0; i < parts.length; i++) {
      if (asRegex.test(parts[i])) { targetIdx = i; break }
    }
    if (targetIdx === -1) return sql  // alias not found

    const part = parts[targetIdx].trim()
    const partMatch = part.match(new RegExp(`^(.+?)\\s+AS\\s+(${escapedColumn})\\s*$`, 'i'))
    if (!partMatch) return sql

    const expression = partMatch[1].trim()
    const alias = partMatch[2]

    // ── Step 4: Detect current aggregation from the isolated expression ──
    let currentAgg = null
    const aggPatterns = [
      { pattern: /^SUM\s*\(/i, name: 'SUM' },
      { pattern: /^AVG\s*\(/i, name: 'AVG' },
      { pattern: /^COUNT\s*\(\s*DISTINCT/i, name: 'COUNT DISTINCT' },
      { pattern: /^COUNT\s*\(/i, name: 'COUNT' },
      { pattern: /^MIN\s*\(/i, name: 'MIN' },
      { pattern: /^MAX\s*\(/i, name: 'MAX' }
    ]
    for (const { pattern, name } of aggPatterns) {
      if (pattern.test(expression)) { currentAgg = name; break }
    }

    // Same aggregation → nothing to do
    if (currentAgg && currentAgg.toUpperCase() === newAggregation.toUpperCase()) return sql

    // ── Step 5: Unwrap current aggregation to get inner expression ──
    let innerExpr = expression
    if (currentAgg) {
      const openParen = expression.indexOf('(')
      if (openParen >= 0) {
        let d = 1, cp = openParen + 1
        while (cp < expression.length && d > 0) {
          if (expression[cp] === '(') d++
          else if (expression[cp] === ')') d--
          cp++
        }
        if (d === 0) innerExpr = expression.substring(openParen + 1, cp - 1).trim()
      }
      // Strip DISTINCT for COUNT DISTINCT
      if (currentAgg === 'COUNT DISTINCT') {
        innerExpr = innerExpr.replace(/^DISTINCT\s+/i, '')
      }
    }

    // COUNT(*) → SUM/AVG/MIN/MAX  is invalid (can't SUM(*))
    if (innerExpr === '*' && newAggFunc && newAggFunc !== 'COUNT') {
      console.warn(`Cannot change COUNT(*) to ${newAggFunc}(*)`)
      return sql
    }

    // ── Step 6: Build new expression ──
    let newExpression
    if (!newAggFunc) {
      newExpression = innerExpr          // NONE
    } else if (newAggFunc === 'COUNT DISTINCT') {
      newExpression = `COUNT(DISTINCT ${innerExpr})`
    } else {
      newExpression = `${newAggFunc}(${innerExpr})`
    }

    // ── Step 7: Reconstruct SQL ──
    parts[targetIdx] = (targetIdx > 0 ? ' ' : '') + newExpression + ' AS ' + alias
    const updatedSQL = selectPrefix + parts.join(',') + ' ' + fromOnward

    // Validate the updated SQL (basic check)
    if (!updatedSQL.includes('SELECT') || !updatedSQL.includes('FROM')) {
      console.warn('Updated SQL appears invalid, returning original')
      return sql
    }

    return updatedSQL
  }

  const handleAggregationChange = useCallback((zone, fieldIndex, aggregation, visualId) => {
    const vid = visualId || selectedVisualId
    if (!vid) return

    // Get latest visual from ref (always up-to-date)
    const visual = visualsRef.current.find(v => v.id === vid)
    if (!visual) return

    const bindings = JSON.parse(JSON.stringify(visual.fieldBindings || { axis: [], values: [], legend: [], tooltip: [], filters: [] }))

    // Ensure zone array exists
    if (!Array.isArray(bindings[zone])) {
      bindings[zone] = []
    }

    // Get the field being updated
    const fieldToUpdate = bindings[zone][fieldIndex]
    if (!fieldToUpdate) return

    const oldAggregation = fieldToUpdate.aggregation || 'NONE'

    // Update aggregation while preserving all other field properties (table, column, fieldType, etc.)
    bindings[zone] = bindings[zone].map((f, i) => {
      if (i === fieldIndex) {
        // Preserve all existing properties, only update aggregation
        return { ...f, aggregation }
      }
      return f
    })

    // Data zone → update aggregation in existing SQL, or regenerate if no SQL exists
    if (isDataZone(visual.visualType, zone)) {
      if (visual.sqlQuery && fieldToUpdate.column) {
        // Try to update aggregation in-place in existing SQL (preserves custom WHERE, ORDER BY, etc.)
        const updatedSQL = updateAggregationInSQL(
          visual.sqlQuery, fieldToUpdate.column, oldAggregation, aggregation
        )
        if (updatedSQL !== visual.sqlQuery) {
          // Successfully updated — use the modified SQL
          updateVisual(vid, { fieldBindings: bindings, sqlQuery: updatedSQL })
        } else {
          // Could not update in-place — regenerate from bindings
          regenerateSql(vid, bindings)
        }
      } else {
        regenerateSql(vid, bindings)
      }
    } else {
      // Non-data zone - just update bindings
      updateVisual(vid, { fieldBindings: bindings })
    }
  }, [selectedVisualId, regenerateSql])

  // ============================================================
  // Filter value change (from FieldBindingPanel filter zone)
  // ============================================================
  const handleFilterValueChange = useCallback((fieldIndex, updates, visualId) => {
    const vid = visualId || selectedVisualId
    if (!vid) return

    // Get latest visual from ref (always up-to-date)
    const visual = visualsRef.current.find(v => v.id === vid)
    if (!visual) return

    const bindings = JSON.parse(JSON.stringify(visual.fieldBindings || { axis: [], values: [], legend: [], tooltip: [], filters: [] }))
    const filterField = bindings.filters[fieldIndex]
    if (!filterField) return

    if (updates.filterType !== undefined) filterField.filterType = updates.filterType
    if (updates.filterValue !== undefined) filterField.filterValue = updates.filterValue
    bindings.filters[fieldIndex] = filterField

    // Only update bindings — never overwrite SQL
    updateVisual(vid, { fieldBindings: bindings })
  }, [selectedVisualId])

  // ============================================================
  // Move field between binding zones (drag & drop reorder)
  // ============================================================
  const handleFieldMove = useCallback((sourceZone, sourceIndex, targetZone, visualId) => {
    const vid = visualId || selectedVisualId
    if (!vid) return

    // Get latest visual from ref (always up-to-date)
    const visual = visualsRef.current.find(v => v.id === vid)
    if (!visual) return

    const bindings = JSON.parse(JSON.stringify(visual.fieldBindings || { axis: [], values: [], legend: [], tooltip: [], filters: [] }))
    const field = bindings[sourceZone]?.[sourceIndex]
    if (!field) return

    bindings[sourceZone] = bindings[sourceZone].filter((_, i) => i !== sourceIndex)

    const movedField = { ...field }
    if (targetZone === 'filters') {
      movedField.filterType = movedField.filterType || (field.aggregation ? 'greaterThan' : 'in')
      movedField.filterValue = movedField.filterValue || ''
    }

    bindings[targetZone] = [...(bindings[targetZone] || []), movedField]

    // Only update bindings — never overwrite SQL
    updateVisual(vid, { fieldBindings: bindings })
  }, [selectedVisualId])

  // ============================================================
  // Cross-filtering
  // ============================================================
  const handleCrossFilter = useCallback((sourceVisualId, filterData) => {
    if (!filterData) {
      if (!sourceVisualId) {
        // Clear ALL filters (from "Clear All" button)
        crossFiltersRef.current = []
        setCrossFilters([])
        executeAllVisuals([])
        return
      }
      // Remove only THIS source's filter — other slicers stay active
      const updated = crossFiltersRef.current.filter(f => f.sourceVisualId !== sourceVisualId)
      crossFiltersRef.current = updated
      setCrossFilters([...updated])
      executeAllVisuals(updated, sourceVisualId)
      return
    }

    // Enrich filter with the source visual's SQL query so the backend can
    // extract the real underlying column (e.g., [CATEGORY_DESC] AS label → CATEGORY_DESC)
    const sourceVisual = visualsRef.current.find(v => v.id === sourceVisualId)
    if (sourceVisual?.sqlQuery) {
      filterData.sourceQuery = sourceVisual.sqlQuery
    }

    // Merge: replace this source's filter, keep others
    const updated = crossFiltersRef.current.filter(f => f.sourceVisualId !== sourceVisualId)
    updated.push(filterData)
    crossFiltersRef.current = updated
    setCrossFilters([...updated])
    executeAllVisuals(updated, sourceVisualId)
  }, [reportId, headers, activePage])

  // ============================================================
  // Undo/Redo
  // ============================================================
  // Snapshot from the ref, not the render closure, so back-to-back calls see the latest visuals
  const pushUndo = () => {
    setUndoStack(prev => [...prev.slice(-20), JSON.stringify(visualsRef.current)])
    setRedoStack([])
  }

  // Snapshots may predate a POST — swap any temp_ id that has since got its real id
  const remapTempIds = (list) => list.map(v => tempIdMapRef.current[v.id] ? { ...v, id: tempIdMapRef.current[v.id] } : v)

  const handleUndo = () => {
    if (undoStack.length === 0) return
    setRedoStack(r => [...r, JSON.stringify(visualsRef.current)])
    const restored = remapTempIds(JSON.parse(undoStack[undoStack.length - 1]))
    setVisuals(restored)
    visualsRef.current = restored // Update ref
    setUndoStack(u => u.slice(0, -1))
    setHasUnsavedChanges(true)
  }

  const handleRedo = () => {
    if (redoStack.length === 0) return
    setUndoStack(u => [...u, JSON.stringify(visualsRef.current)])
    const restored = remapTempIds(JSON.parse(redoStack[redoStack.length - 1]))
    setVisuals(restored)
    visualsRef.current = restored // Update ref
    setRedoStack(r => r.slice(0, -1))
    setHasUnsavedChanges(true)
  }

  // ============================================================
  // Save report
  // ============================================================
  const saveReport = async () => {
    setSaving(true)
    // Cancel any pending debounced settings save
    clearTimeout(settingsSaveRef.current)

    // Flush all pending visual updates before saving report
    const pendingVisualSaves = Object.entries(visualSaveRef.current)
    let visualSaveFailed = false
    let visualSavePending = false
    // Put failed edits back in the queue so the next save retries them
    const requeue = (visualId, toSave) => {
      visualSaveFailed = true
      const existing = visualSaveRef.current[visualId]
      visualSaveRef.current[visualId] = { timeout: existing?.timeout ?? null, pendingUpdates: { ...toSave, ...(existing?.pendingUpdates || {}) } }
    }
    const savePromises = pendingVisualSaves.map(async ([visualId, entry]) => {
      // Visual's POST hasn't returned yet — leave its edits queued (addVisual sends them)
      if (visualId.startsWith('temp_')) { visualSavePending = true; return }
      // Clear the timeout to prevent duplicate saves
      clearTimeout(entry.timeout)
      const toSave = entry.pendingUpdates
      entry.pendingUpdates = {}
      delete visualSaveRef.current[visualId]

      // Check if toSave has any valid fields before sending
      const hasValidFields = Object.keys(toSave).some(key => {
        const value = toSave[key]
        // Check if value is not undefined and not null
        if (value === undefined || value === null) return false
        // For objects/arrays, check if they're not empty
        if (typeof value === 'object' && !Array.isArray(value)) {
          return Object.keys(value).length > 0
        }
        // For strings, check if not empty (but allow empty string for sqlQuery)
        if (typeof value === 'string' && key !== 'sqlQuery' && value.trim() === '') return false
        return true
      })

      if (!hasValidFields) {
        return Promise.resolve()
      }

      try {
        const res = await secureFetch(`${API_BASE}/api/reports/${reportId}/visuals/${visualId}`, {
          method: 'PUT', headers, body: JSON.stringify(toSave)
        })
        if (!res.ok) {
          const errorData = await res.json().catch(() => ({ error: 'Unknown error' }))
          console.error(`Failed to save visual ${visualId}:`, errorData.error || `HTTP ${res.status}`)
          requeue(visualId, toSave)
        }
      } catch (err) {
        console.error(`Failed to save visual ${visualId}:`, err)
        requeue(visualId, toSave)
      }
    })

    // Wait for all visual saves to complete
    await Promise.all(savePromises)

    try {
      if (report) {
        const settingsToSave = getCurrentSettings()
        const res = await secureFetch(`${API_BASE}/api/reports/${reportId}`, {
          method: 'PUT', headers,
          body: JSON.stringify({
            name: report.name, description: report.description,
            settings: settingsToSave
          })
        })
        if (!res.ok) throw new Error('Save failed')
      }
      if (visualSaveFailed) throw new Error('Some visuals could not be saved')
      setLastSaved(new Date())
      // Edits to a just-added visual are still waiting for its POST, so they aren't saved yet
      if (!visualSavePending) setHasUnsavedChanges(false)
    } catch (err) {
      console.error('Failed to save:', err)
      showNotice(`Save failed: ${err.message}. Your changes are still unsaved — please try again.`)
    } finally {
      setSaving(false)
    }
  }

  // Get current settings object from refs (always fresh)
  const getCurrentSettings = useCallback(() => ({
    theme: themeRef.current,
    headerColor: headerColorRef.current,
    headerVisible: headerVisibleRef.current,
    canvasBgColor: canvasBgRef.current
  }), [])

  // Debounced settings auto-save (800ms) - uses refs to avoid stale closures
  const saveSettings = useCallback((partial) => {
    if (!reportId || reportId === 'new') return
    clearTimeout(settingsSaveRef.current)
    settingsSaveRef.current = setTimeout(async () => {
      try {
        const settings = { ...getCurrentSettings(), ...partial }
        const res = await secureFetch(`${API_BASE}/api/reports/${reportId}`, {
          method: 'PUT', headers,
          body: JSON.stringify({ settings })
        })
        if (!res.ok) console.error('Settings save failed:', res.status)
      } catch (err) { console.error('Failed to save settings:', err) }
    }, 800)
  }, [reportId, headers, getCurrentSettings])

  const saveRoles = useCallback((roles) => {
    setReportRoles(roles)
    if (!reportId || reportId === 'new') return
    secureFetch(`${API_BASE}/api/reports/${reportId}`, {
      method: 'PUT', headers, body: JSON.stringify({ roles })
    }).catch(err => console.error('Failed to save roles:', err))
  }, [reportId, headers])

  // ============================================================
  // Page management
  // ============================================================
  const addPage = async () => {
    const newIndex = pages.length
    const tempPage = { id: `temp-${Date.now()}`, pageIndex: newIndex, name: `Page ${newIndex + 1}`, isActive: true }
    // Optimistic: show page immediately
    setPages(prev => [...prev, tempPage])
    setActivePage(newIndex)
    // Background: persist to server
    try {
      const res = await secureFetch(`${API_BASE}/api/reports/${reportId}/pages`, {
        method: 'POST', headers,
        body: JSON.stringify({ pageIndex: newIndex, name: tempPage.name })
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const { page } = await res.json()
      setPages(prev => prev.map(p => p.id === tempPage.id ? { ...page, pageIndex: newIndex, isActive: true } : p))
    } catch (err) {
      console.error('Failed to add page:', err)
      // Rollback on failure
      setPages(prev => prev.filter(p => p.id !== tempPage.id))
      setActivePage(0)
      showNotice('Could not add the page. Please try again.')
    }
  }

  const renamePage = async (pageIndex, rawName) => {
    const newName = (rawName || '').trim()
    const page = pages[pageIndex]
    if (!page) { setEditingPageIdx(null); return }
    if (!newName || newName === page.name) { setEditingPageIdx(null); return }

    const prevName = page.name
    setPages(prev => prev.map((p, i) => i === pageIndex ? { ...p, name: newName } : p))
    setEditingPageIdx(null)

    const pageId = Number(page.id)
    if (!Number.isInteger(pageId) || pageId <= 0) {
      // Page isn't on the server yet (still being created, or the unsaved default page) — the
      // rename can't be stored, so say so instead of silently dropping it.
      console.warn('Rename skipped: page has no server id yet', page.id)
      setPages(prev => prev.map((p, i) => i === pageIndex ? { ...p, name: prevName } : p))
      showNotice('This page has not been saved yet, so it cannot be renamed. Please try again in a moment.')
      return
    }
    try {
      const res = await secureFetch(`${API_BASE}/api/reports/${reportId}/pages/${pageId}`, {
        method: 'PUT', headers,
        body: JSON.stringify({ name: newName })
      })
      if (!res.ok) throw new Error('rename failed')
    } catch (err) {
      console.error('Failed to rename page:', err)
      setPages(prev => prev.map((p, i) => i === pageIndex ? { ...p, name: prevName } : p))
    }
  }

  const deletePage = async (pageIndex) => {
    if (pages.length <= 1) return // Can't delete the last page
    const pageToDelete = pages[pageIndex]
    if (!pageToDelete) return

    // Use the page's actual pageIndex value (not the array index) to identify its visuals.
    // These can diverge if the server returned non-sequential indices (e.g. historical gaps).
    const deletedPageIdx = pageToDelete.pageIndex ?? pageIndex

    // Build an explicit old-pageIndex -> new-array-position remap from the SURVIVING pages.
    // This is bulletproof regardless of whether existing pageIndex values were sequential,
    // had gaps, or didn't match their array position.
    const survivingPages = pages.filter((_, i) => i !== pageIndex)
    const remap = new Map()
    survivingPages.forEach((p, newIdx) => remap.set(p.pageIndex ?? newIdx, newIdx))

    try {
      // temp- pages were never stored, so there is nothing to delete on the server
      if (pageToDelete.id && pageToDelete.id !== 0 && !String(pageToDelete.id).startsWith('temp-')) {
        const res = await secureFetch(`${API_BASE}/api/reports/${reportId}/pages/${pageToDelete.id}`, {
          method: 'DELETE', headers
        })
        // Stop before touching local state, so the page and its visuals stay as they were
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
      }

      // Remove visuals on the deleted page, then remap surviving visuals' pageIndex
      // to the new array positions of their pages.
      setVisuals(prev => {
        const updated = prev
          .filter(v => (v.pageIndex ?? 0) !== deletedPageIdx)
          .map(v => {
            const oldIdx = v.pageIndex ?? 0
            return remap.has(oldIdx) ? { ...v, pageIndex: remap.get(oldIdx) } : v
          })
        visualsRef.current = updated
        return updated
      })

      setPages(prev => {
        const updated = prev.filter((_, i) => i !== pageIndex)
        // Renumber pageIndex to match array position
        return updated.map((p, i) => ({ ...p, pageIndex: i, name: p.name || `Page ${i + 1}` }))
      })

      // Switch to previous page or first page
      setActivePage(Math.max(0, pageIndex - 1))
      setSelectedVisualId(null)
    } catch (err) {
      console.error('Failed to delete page:', err)
      showNotice('Could not delete the page. Please try again.')
    }
  }

  // ============================================================
  // AI Generation
  // ============================================================
  const handleAIGenerate = async (generatedVisuals) => {
    setApplyingTemplate(true)
    setShowAIGenerator(false)
    pushUndo()
    await Promise.all(generatedVisuals.map(v =>
      addVisual(v.type, {
        title: v.title, sqlQuery: v.sqlQuery,
        fieldBindings: v.fieldBindings || { axis: [], values: [], legend: [], tooltip: [], filters: [] },
        positionX: v.position?.x ?? 0, positionY: v.position?.y ?? 0,
        width: v.position?.w ?? 6, height: v.position?.h ?? 4
      }, { skipUndo: true })
    ))
    setApplyingTemplate(false)
    setTimeout(executeAllVisuals, 300)
  }

  // ============================================================
  // Template application
  // ============================================================
  const handleApplyTemplate = async (templateVisuals) => {
    setApplyingTemplate(true)
    setShowTemplates(false)
    pushUndo()
    await Promise.all(templateVisuals.map(v =>
      addVisual(v.type, {
        title: v.title,
        positionX: v.positionX ?? 0,
        positionY: v.positionY ?? 0,
        width: v.width ?? 6,
        height: v.height ?? 4,
        config: v.config || {},
        sqlQuery: v.sqlQuery || '',
        fieldBindings: v.fieldBindings || { axis: [], values: [], legend: [], tooltip: [], filters: [] }
      }, { skipUndo: true })
    ))
    setApplyingTemplate(false)
  }

  // ============================================================
  // Keyboard shortcuts
  // ============================================================
  useEffect(() => {
    const handler = (e) => {
      if (e.ctrlKey && e.key === 's') { e.preventDefault(); saveReport() }
      if (e.ctrlKey && e.key === 'z' && !e.shiftKey) { e.preventDefault(); handleUndo() }
      if (e.ctrlKey && (e.key === 'y' || (e.key === 'z' && e.shiftKey))) { e.preventDefault(); handleRedo() }
      if (e.key === 'Delete' && selectedVisualId && !e.target.closest('input, textarea, [contenteditable]')) {
        e.preventDefault(); deleteVisual(selectedVisualId)
      }
      if (e.key === 'Escape') { setSelectedVisualId(null); setShowVisualPicker(false) }
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [selectedVisualId, visuals, undoStack, redoStack])

  const selectedVisual = useMemo(() => visuals.find(v => v.id === selectedVisualId), [visuals, selectedVisualId])
  const pageVisuals = useMemo(() => visuals.filter(v => (v.pageIndex || 0) === activePage), [visuals, activePage])

  // No full-screen loading block — toolbar renders immediately, canvas shows loading inline

  return (
    <div className="h-screen flex flex-col bg-[#f3f2f1] overflow-hidden">
      {/* ====== TOOLBAR ====== */}
      <div className="h-12 bg-white border-b border-gray-200 flex items-center px-1.5 sm:px-3 gap-0.5 sm:gap-1 shrink-0 shadow-sm z-10">
        {/* Exit Builder — visible labelled button that returns to admin Reports
            list. Guards against losing unsaved work and respects RTL (chevron
            flips). Mobile shows short "Exit" label; ≥sm shows the full
            "Back to Reports" label so it's always unmissable. */}
        <button
          onClick={async () => {
            if (hasUnsavedChanges && !(await confirm(t('admin.reportsAdmin.unsavedExitConfirm')))) return
            // Without Settings access the list is on the Reports page
            navigate(canAdmin ? '/admin/reports' : '/reports')
          }}
          className="inline-flex items-center gap-1.5 px-2 sm:px-3 py-1.5 text-sm font-medium text-gray-600 hover:text-gray-900 hover:bg-gray-100 rounded-lg transition-colors min-h-[36px] active:scale-95 shrink-0"
          title={t('admin.reportsAdmin.exitBuilderFull')}
          aria-label={t('admin.reportsAdmin.exitBuilderFull')}
        >
          <ChevronLeft size={18} className="shrink-0 rtl:rotate-180" />
          <span className="sm:hidden">{t('admin.reportsAdmin.exitBuilder')}</span>
          <span className="hidden sm:inline">{t('admin.reportsAdmin.exitBuilderFull')}</span>
        </button>
        <div className="mx-1 sm:mx-2 border-r h-6 border-gray-200" />

        <div className="flex flex-col mx-1 min-w-0" title="This name appears in the dashboard header bar">
          <span className="text-[9px] text-gray-400 uppercase tracking-wider leading-none mb-0.5 hidden sm:block">Dashboard / Header Name</span>
          <input
            className="text-sm font-semibold bg-transparent border-none outline-none w-28 sm:w-52 px-1 py-0.5 hover:bg-gray-50 focus:bg-white focus:ring-1 focus:ring-blue-500 rounded transition-colors text-gray-800 truncate"
            value={report?.name ?? ''}
            onChange={e => { setReport(prev => prev ? { ...prev, name: e.target.value } : { name: e.target.value }); setHasUnsavedChanges(true) }}
            placeholder="Untitled Report"
          />
        </div>

        <div className="mx-1 sm:mx-2 border-r h-6 border-gray-200 hidden sm:block" />

        <span className="hidden sm:contents">
          <ToolbarBtn icon={Undo2} label="Undo" onClick={handleUndo} disabled={undoStack.length === 0} />
          <ToolbarBtn icon={Redo2} label="Redo" onClick={handleRedo} disabled={redoStack.length === 0} />
          <div className="mx-1 border-r h-6 border-gray-200" />
        </span>

        {/* Desktop: inline buttons */}
        <span className="hidden md:contents">
          <ToolbarBtn icon={Plus} label="Add Visual" onClick={() => setShowVisualPicker(true)} accent />
          <ToolbarBtn icon={Layout} label="Templates" onClick={() => setShowTemplates(true)} />
          <ToolbarBtn icon={Wand2} label="AI Generate" onClick={() => setShowAIGenerator(true)} />
          <ToolbarBtn icon={Clock} label="Schedule" onClick={() => setShowScheduleDialog(true)} />
          <div className="mx-1 border-r h-6 border-gray-200" />
          <ToolbarBtn icon={RefreshCw} label="Refresh" onClick={executeAllVisuals} spinning={executing} />
          <div className="relative">
            <ToolbarBtn icon={Download} label="Export" onClick={() => setShowExportMenu(!showExportMenu)} />
            {showExportMenu && (
              <>
                <div className="fixed inset-0 z-40" onClick={() => setShowExportMenu(false)} />
                <div className="absolute top-full right-0 mt-1 bg-white rounded-lg shadow-xl border border-gray-200 py-1 min-w-[160px] z-50">
                  <button onClick={() => { setShowExportMenu(false); exportPdf() }}
                    className="w-full text-left px-3 py-2 text-xs text-gray-700 hover:bg-gray-50 disabled:opacity-50">Export as PDF</button>
                  <button onClick={() => { setShowExportMenu(false) }}
                    className="w-full text-left px-3 py-2 text-xs text-gray-700 hover:bg-gray-50">Export as PNG</button>
                </div>
              </>
            )}
          </div>
        </span>
        {/* Mobile: single overflow menu with all actions */}
        {isMobile && (
          <div className="relative md:hidden">
            <ToolbarBtn icon={MoreVertical} label="More" onClick={() => setShowMobileMenu(!showMobileMenu)} />
            {showMobileMenu && (
              <>
                <div className="fixed inset-0 z-40" onClick={() => setShowMobileMenu(false)} />
                <div className="absolute top-full left-0 mt-1 bg-white rounded-lg shadow-xl border border-gray-200 py-1 min-w-[170px] z-50">
                  <button onClick={() => { setShowVisualPicker(true); setShowMobileMenu(false) }}
                    className="w-full flex items-center gap-2 px-3 py-2.5 text-xs text-gray-700 hover:bg-gray-50">
                    <Plus size={14} className="text-blue-500" /> Add Visual
                  </button>
                  <button onClick={() => { executeAllVisuals(); setShowMobileMenu(false) }}
                    className="w-full flex items-center gap-2 px-3 py-2.5 text-xs text-gray-700 hover:bg-gray-50">
                    <RefreshCw size={14} className={`text-gray-400 ${executing ? 'animate-spin' : ''}`} /> Refresh
                  </button>
                  <div className="my-1 border-t border-gray-100" />
                  <button onClick={() => { setShowTemplates(true); setShowMobileMenu(false) }}
                    className="w-full flex items-center gap-2 px-3 py-2.5 text-xs text-gray-700 hover:bg-gray-50">
                    <Layout size={14} className="text-gray-400" /> Templates
                  </button>
                  <button onClick={() => { setShowAIGenerator(true); setShowMobileMenu(false) }}
                    className="w-full flex items-center gap-2 px-3 py-2.5 text-xs text-gray-700 hover:bg-gray-50">
                     AI Generate
                  </button>
                  <button onClick={() => { setShowScheduleDialog(true); setShowMobileMenu(false) }}
                    className="w-full flex items-center gap-2 px-3 py-2.5 text-xs text-gray-700 hover:bg-gray-50">
                    <Clock size={14} className="text-gray-400" /> Schedule
                  </button>
                  <div className="my-1 border-t border-gray-100" />
                  <button onClick={() => { setShowMobileMenu(false); exportPdf() }}
                    className="w-full flex items-center gap-2 px-3 py-2.5 text-xs text-gray-700 hover:bg-gray-50 disabled:opacity-50">
                    <Download size={14} className="text-gray-400" /> Export as PDF
                  </button>
                </div>
              </>
            )}
          </div>
        )}

        <div className="flex-1" />

        <ToolbarBtn icon={showLeftPanel ? PanelLeftClose : PanelLeft} label="Fields" onClick={() => { const next = !showLeftPanel; setShowLeftPanel(next); if (isMobile && next) setShowRightPanel(false) }} />
        <ToolbarBtn icon={showRightPanel ? PanelRightClose : PanelRight} label="Properties" onClick={() => { const next = !showRightPanel; setShowRightPanel(next); if (isMobile && next) setShowLeftPanel(false) }} />
        <div className="mx-1 border-r h-6 border-gray-200 hidden sm:block" />

        {notice && <span role="alert" className="text-xs text-red-600 me-2 max-w-[18rem] truncate" title={notice}>{notice}</span>}
        {hasUnsavedChanges && <span className="text-xs text-amber-600 me-2 hidden sm:inline">Unsaved</span>}
        {hasUnsavedChanges && <span className="w-2 h-2 rounded-full bg-amber-500 me-1.5 sm:hidden shrink-0" />}
        {lastSaved && !hasUnsavedChanges && <span className="text-xs text-green-600 me-2 hidden sm:inline">Saved</span>}

        <button onClick={saveReport} disabled={saving}
          className="flex items-center gap-1.5 px-2 sm:px-3 py-1.5 bg-primary-600 text-white text-xs font-medium rounded-md hover:bg-primary-700 disabled:opacity-50 transition-colors shadow-sm">
          <Save size={14} />
          <span className="hidden sm:inline">{saving ? 'Saving...' : 'Save'}</span>
        </button>
      </div>

      {/* ====== COOKING OVERLAY ====== */}
      {applyingTemplate && (
        toBody(<div className="modal-overlay">
          <div className="modal-card bg-white rounded-xl shadow-2xl p-8 flex flex-col items-center gap-4">
            <p className="text-sm font-medium text-gray-700">Preparing your dashboard...</p>
            <div className="w-48 h-1.5 bg-gray-200 rounded-full overflow-hidden">
              <div className="h-full bg-blue-500 rounded-full animate-slide-right" style={{ width: '60%' }} />
            </div>
          </div>
        </div>)
      )}

      {/* ====== MOBILE PANEL BACKDROP ====== */}
      {isMobile && (showLeftPanel || showRightPanel) && (
        <div className="fixed inset-0 bg-black/30 z-20" onClick={() => { setShowLeftPanel(false); setShowRightPanel(false) }} />
      )}

      {/* ====== MOBILE ZONE PICKER (tap-to-add field) ====== */}
      {pendingField && selectedVisual && (
        toBody(<div className="modal-overlay" onClick={() => setPendingField(null)}>
          <div className="modal-card bg-white rounded-t-xl sm:rounded-xl shadow-2xl w-full sm:max-w-xs mx-0 sm:mx-4 p-4 animate-in" onClick={e => e.stopPropagation()}>
            <div className="text-xs font-semibold text-gray-700 mb-1">Add field to zone</div>
            <div className="text-[10px] text-gray-400 mb-3 truncate">{pendingField.table}.{pendingField.column}</div>
            <div className="flex flex-col gap-1.5">
              {getZonesForVisualType(selectedVisual.visualType).map(zone => {
                const currentFields = (selectedVisual.fieldBindings || {})[zone.key] || []
                const isFull = zone.maxFields !== null && currentFields.length >= zone.maxFields
                return (
                  <button key={zone.key}
                    disabled={isFull}
                    onClick={() => { handleFieldDrop(zone.key, pendingField, selectedVisualId); setPendingField(null) }}
                    className={`flex items-center gap-2 px-3 py-2.5 rounded-lg text-xs font-medium transition-colors ${isFull ? 'opacity-40 cursor-not-allowed bg-gray-50 text-gray-400' : 'hover:bg-blue-50 active:bg-blue-100 text-gray-700'}`}>
                    <span className={`w-2 h-2 rounded-full ${zone.color === 'blue' ? 'bg-blue-400' : zone.color === 'green' ? 'bg-green-400' : zone.color === 'purple' ? 'bg-purple-400' : zone.color === 'amber' ? 'bg-amber-400' : 'bg-red-400'}`} />
                    {zone.label}
                    {isFull && <span className="ml-auto text-[9px] text-gray-400">Full</span>}
                    {!isFull && currentFields.length > 0 && <span className="ml-auto text-[9px] text-gray-400">{currentFields.length} field{currentFields.length !== 1 ? 's' : ''}</span>}
                  </button>
                )
              })}
            </div>
            <button onClick={() => setPendingField(null)} className="w-full mt-3 py-2 text-xs text-gray-500 hover:text-gray-700 transition-colors">Cancel</button>
          </div>
        </div>)
      )}

      {/* ====== MAIN CONTENT ====== */}
      <div className="flex-1 flex overflow-hidden">
        {/* LEFT PANEL */}
        {showLeftPanel && (
          <div className={`${isSmallScreen ? 'w-56' : 'w-64'} bg-white border-r border-gray-200 flex flex-col shrink-0 overflow-hidden text-gray-900 ${isMobile ? 'fixed inset-y-12 left-0 z-30 shadow-xl w-72' : ''}`}>
            {isMobile && (
              <div className="flex items-center justify-between px-3 py-2 border-b border-gray-200 shrink-0">
                <span className="text-xs font-semibold text-gray-700">Fields & Visuals</span>
                <button onClick={() => setShowLeftPanel(false)} className="p-1 hover:bg-gray-100 rounded"><X size={14} className="text-gray-500" /></button>
              </div>
            )}
            <VisualTypePicker onSelect={(type) => { addVisual(type); if (isMobile) setShowLeftPanel(false) }} compact />
            <div className="border-t border-gray-100" />
            <FieldPanel schema={schema} onFieldTap={isMobile ? (field) => {
              if (!selectedVisualId) {
                setShowLeftPanel(false)
                return
              }
              setPendingField(field)
              setShowLeftPanel(false)
            } : undefined} />
          </div>
        )}

        {/* CENTER CANVAS */}
        <div id="dashboard-export-area" className="flex-1 flex flex-col overflow-hidden relative">
          {loading && (
            <div className="absolute inset-0 z-10 flex items-center justify-center bg-white/60">
              <div className="flex items-center gap-2 text-gray-500 text-sm">
                <RefreshCw size={16} className="animate-spin" />
                <span>Loading...</span>
              </div>
            </div>
          )}
          <ReportCanvas
            visuals={pageVisuals}
            visualData={visualData}
            selectedVisualId={selectedVisualId}
            onSelectVisual={(id) => { setSelectedVisualId(id); if (id) setRightPanelMode('visual'); }}
            onLayoutChange={handleLayoutChange}
            onDeleteVisual={deleteVisual}
            onDuplicateVisual={duplicateVisual}
            onCrossFilter={handleCrossFilter}
            crossFilters={crossFilters}
            onAddVisual={addVisual}
            dashboardTheme={dashboardTheme}
            dashboardHeaderColor={dashboardHeaderColor}
            dashboardHeaderVisible={dashboardHeaderVisible}
            reportName={report?.name || ''}
            canvasBgColor={canvasBgColor}
            onReportNameChange={(name) => { setReport(prev => prev ? { ...prev, name } : { name }); setHasUnsavedChanges(true) }}
            isMobile={isMobile}
          />

          {/* Page tabs */}
          <div className="h-9 bg-white border-t border-gray-200 flex items-center px-3 gap-1 shrink-0">
            <div className="flex items-center gap-1 overflow-x-auto scrollbar-hide min-w-0">
              {pages.map((page, idx) => (
                <div key={page.id || idx} className="flex items-center group shrink-0">
                  {editingPageIdx === idx ? (
                    <input
                      type="text"
                      autoFocus
                      defaultValue={page.name}
                      onFocus={(e) => e.target.select()}
                      onBlur={(e) => renamePage(idx, e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') e.target.blur()
                        else if (e.key === 'Escape') { e.target.value = page.name; setEditingPageIdx(null) }
                      }}
                      className="px-3 py-1 text-xs rounded-l bg-white text-blue-700 font-medium border border-blue-300 outline-none focus:ring-1 focus:ring-blue-300 whitespace-nowrap min-w-[80px]"
                      style={{ width: `${Math.max(80, (page.name?.length || 6) * 8 + 24)}px` }}
                    />
                  ) : (
                    <button
                      onClick={() => setActivePage(idx)}
                      onDoubleClick={() => { setActivePage(idx); setEditingPageIdx(idx) }}
                      title="Double-click to rename"
                      className={`px-3 py-1 text-xs rounded-l transition-colors whitespace-nowrap ${activePage === idx
                        ? 'bg-blue-50 text-blue-700 font-medium border border-blue-200 border-r-0'
                        : 'text-gray-500 hover:text-gray-700 hover:bg-gray-50'
                        }`}>
                      {page.name}
                    </button>
                  )}
                  {pages.length > 1 && (
                    <button
                      onClick={(e) => { e.stopPropagation(); deletePage(idx) }}
                      className={`px-1 py-1 text-xs rounded-r transition-colors ${isMobile ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'} ${activePage === idx
                        ? 'bg-blue-50 text-red-400 hover:text-red-600 border border-blue-200 border-l-0'
                        : 'text-gray-400 hover:text-red-500 hover:bg-gray-50'
                        }`}
                      title={`Delete ${page.name}`}
                    >
                      <X size={12} />
                    </button>
                  )}
                </div>
              ))}
              <button onClick={addPage} className="p-1 text-gray-400 hover:text-gray-600 hover:bg-gray-50 rounded shrink-0" title="Add Page">
                <Plus size={14} />
              </button>
            </div>
            <div className="flex-1" />
            <span className="text-xs text-gray-400 shrink-0 hidden sm:inline">{pageVisuals.length} visual{pageVisuals.length !== 1 ? 's' : ''}</span>
          </div>
        </div>

        {/* RIGHT PANEL */}
        {showRightPanel && (
          <div className={`${isSmallScreen ? 'w-64' : 'w-72'} bg-white border-l border-gray-200 flex flex-col shrink-0 overflow-hidden text-gray-900 ${isMobile ? 'fixed inset-y-12 right-0 z-30 shadow-xl w-72' : ''}`}>
            {isMobile && (
              <div className="flex items-center justify-between px-3 py-2 border-b border-gray-200 shrink-0">
                <span className="text-xs font-semibold text-gray-700">Properties</span>
                <button onClick={() => setShowRightPanel(false)} className="p-1 hover:bg-gray-100 rounded"><X size={14} className="text-gray-500" /></button>
              </div>
            )}
            {/* Panel mode tabs - always visible when a visual is selected */}
            {selectedVisual && (
              <div className="flex border-b border-gray-200 shrink-0">
                <button
                  onClick={() => setRightPanelMode('visual')}
                  className={`flex-1 flex items-center justify-center gap-1 py-2 text-[10px] font-medium border-b-2 transition-colors ${rightPanelMode === 'visual' ? 'border-blue-500 text-blue-600 bg-blue-50/50' : 'border-transparent text-gray-500 hover:text-gray-700'
                    }`}
                >
                  Visual Properties
                </button>
                <button
                  onClick={() => setRightPanelMode('settings')}
                  className={`flex-1 flex items-center justify-center gap-1 py-2 text-[10px] font-medium border-b-2 transition-colors ${rightPanelMode === 'settings' ? 'border-blue-500 text-blue-600 bg-blue-50/50' : 'border-transparent text-gray-500 hover:text-gray-700'
                    }`}
                >
                  <Settings2 size={11} />
                  Dashboard
                </button>
              </div>
            )}

            {selectedVisual && rightPanelMode === 'visual' ? (
              <>
                <FieldBindingPanel
                  visual={selectedVisual}
                  onFieldDrop={handleFieldDrop}
                  onFieldRemove={handleFieldRemove}
                  onAggregationChange={handleAggregationChange}
                  onFilterValueChange={handleFilterValueChange}
                  onFieldMove={handleFieldMove}
                  onAliasTap={isMobile ? (field) => setPendingField(field) : undefined}
                />
                <div className="border-t border-gray-100" />
                <PropertiesPanel
                  visual={selectedVisual}
                  onUpdate={(updates) => updateVisual(selectedVisualId, updates)}
                  onExecute={() => executeSingleVisual(selectedVisualId, selectedVisual.sqlQuery)}
                />
              </>
            ) : (
              <DashboardSettings
                theme={dashboardTheme}
                onThemeChange={(t) => { setDashboardTheme(t); saveSettings({ theme: t }) }}
                headerColor={dashboardHeaderColor}
                onHeaderColorChange={(c) => { setDashboardHeaderColor(c); saveSettings({ headerColor: c }) }}
                headerVisible={dashboardHeaderVisible}
                onHeaderVisibleChange={(v) => { setDashboardHeaderVisible(v); saveSettings({ headerVisible: v }) }}
                canvasBgColor={canvasBgColor}
                onCanvasBgColorChange={(c) => { setCanvasBgColor(c); saveSettings({ canvasBgColor: c }) }}
                availableRoles={availableRoles}
                reportRoles={reportRoles}
                onRolesChange={saveRoles}
              />
            )}
          </div>
        )}
      </div>

      {/* ====== MODALS ====== */}
      {showVisualPicker && (
        toBody(<div className="modal-overlay" onClick={() => setShowVisualPicker(false)}>
          <div className="modal-card bg-white rounded-xl shadow-2xl p-6 max-w-lg w-full mx-4 animate-in" onClick={e => e.stopPropagation()}>
            <h3 className="text-lg font-semibold mb-4">Add Visual</h3>
            <VisualTypePicker onSelect={(type) => { addVisual(type); setShowVisualPicker(false) }} />
          </div>
        </div>)
      )}

      {showAIGenerator && (
        <AIDashboardGenerator
          reportId={reportId} token={token}
          schema={schema}
          onGenerate={handleAIGenerate}
          onClose={() => setShowAIGenerator(false)}
        />
      )}

      {showScheduleDialog && (
        <ScheduleDialog
          reportId={reportId} reportName={report?.name} token={token}
          onClose={() => setShowScheduleDialog(false)}
        />
      )}

      {showTemplates && (
        <DashboardTemplates
          onApply={handleApplyTemplate}
          onClose={() => setShowTemplates(false)}
        />
      )}

    </div>
  )
}

function ToolbarBtn({ icon: Icon, label, onClick, disabled, accent, spinning }) {
  return (
    <button onClick={onClick} disabled={disabled}
      className={`flex items-center justify-center gap-1 px-2 py-1.5 min-w-[36px] min-h-[36px] sm:min-w-0 sm:min-h-0 text-xs rounded transition-colors active:scale-95 ${accent ? 'text-blue-600 hover:bg-blue-50 font-medium' : 'text-gray-600 hover:bg-gray-100'
        } ${disabled ? 'opacity-30 cursor-not-allowed' : 'cursor-pointer'}`}
      title={label}>
      <Icon size={15} className={spinning ? 'animate-spin' : ''} />
      <span className="hidden xl:inline">{label}</span>
    </button>
  )
}

function DashboardSettings({ theme, onThemeChange, headerColor, onHeaderColorChange, headerVisible, onHeaderVisibleChange, canvasBgColor, onCanvasBgColorChange, availableRoles, reportRoles, onRolesChange }) {
  const toggleRole = (roleId) => {
    const rid = String(roleId)
    const current = reportRoles.map(String)
    const updated = current.includes(rid) ? current.filter(r => r !== rid) : [...current, rid]
    onRolesChange(updated)
  }

  return (
    <div className="flex-1 flex flex-col overflow-y-auto p-3 text-gray-900">
      <div className="text-xs font-semibold text-gray-500 uppercase tracking-wider mb-3">Dashboard Settings</div>

      {/* Theme */}
      <div className="mb-4">
        <div className="text-[10px] text-gray-500 font-medium mb-1.5">Theme</div>
        <div className="grid grid-cols-2 gap-1.5 max-h-[280px] overflow-y-auto pe-1">
          {THEME_OPTIONS.map(t => (
            <button
              key={t.id}
              onClick={() => onThemeChange(t.id)}
              className={`flex flex-col items-center p-2 rounded-lg border transition-all ${theme === t.id ? 'border-blue-400 bg-blue-50 ring-1 ring-blue-200' : 'border-gray-200 hover:border-gray-300'
                }`}
            >
              <div className="w-full h-10 rounded-md border border-gray-200 overflow-hidden mb-1">
                <div className="h-2.5" style={{ backgroundColor: t.id === 'dark' || t.id === 'midnight' || t.id === 'grafana' ? '#1e3a5f' : '#1e40af' }} />
                <div className="h-7 flex gap-0.5 p-0.5" style={{ backgroundColor: t.bg }}>
                  <div className="flex-1 rounded-sm" style={{ backgroundColor: t.card, border: '1px solid #e5e7eb33' }} />
                  <div className="flex-1 rounded-sm" style={{ backgroundColor: t.card, border: '1px solid #e5e7eb33' }} />
                </div>
              </div>
              <div className="text-[10px] font-semibold text-gray-700">{t.label}</div>
              <div className="text-[8px] text-gray-400 leading-tight">{t.desc}</div>
            </button>
          ))}
        </div>
      </div>

      {/* Header visibility */}
      <div className="mb-4">
        <div className="flex items-center justify-between mb-1.5">
          <span className="text-[10px] text-gray-500 font-medium">Dashboard Header</span>
          <button onClick={() => onHeaderVisibleChange(!headerVisible)}
            className={`relative w-8 h-4.5 rounded-full transition-colors ${headerVisible ? 'bg-blue-500' : 'bg-gray-300'}`}>
            <div className={`absolute top-0.5 w-3.5 h-3.5 bg-white rounded-full shadow transition-transform ${headerVisible ? 'translate-x-4' : 'translate-x-0.5'}`} />
          </button>
        </div>
      </div>

      {/* Header Color */}
      {headerVisible && (
        <div className="mb-4">
          <div className="text-[10px] text-gray-500 font-medium mb-1.5">Header Color</div>
          <div className="flex flex-wrap gap-1.5">
            {HEADER_COLORS.map(c => (
              <button
                key={c}
                onClick={() => onHeaderColorChange(c)}
                className={`w-7 h-7 rounded-md transition-all ${headerColor === c ? 'ring-2 ring-blue-400 ring-offset-1 scale-110' : 'hover:scale-105'
                  }`}
                style={{ backgroundColor: c }}
              />
            ))}
          </div>
          <input
            type="color"
            value={headerColor}
            onChange={e => onHeaderColorChange(e.target.value)}
            className="w-full h-7 mt-2 rounded border border-gray-200 cursor-pointer"
          />
        </div>
      )}

      {/* Canvas Background Color */}
      <div className="mb-4">
        <div className="flex items-center justify-between mb-1.5">
          <span className="text-[10px] text-gray-500 font-medium">Canvas Background</span>
          {canvasBgColor && (
            <button onClick={() => onCanvasBgColorChange(null)}
              className="text-[9px] text-blue-500 hover:text-blue-700">Use Theme Default</button>
          )}
        </div>
        <div className="flex flex-wrap gap-1.5">
          {CANVAS_BG_PRESETS.map(c => (
            <button
              key={c}
              onClick={() => onCanvasBgColorChange(c)}
              className={`w-7 h-7 rounded-md border transition-all ${canvasBgColor === c ? 'ring-2 ring-blue-400 ring-offset-1 scale-110' : 'border-gray-200 hover:scale-105'
                }`}
              style={{ backgroundColor: c }}
            />
          ))}
        </div>
        <input
          type="color"
          value={canvasBgColor || '#f3f2f1'}
          onChange={e => onCanvasBgColorChange(e.target.value)}
          className="w-full h-7 mt-2 rounded border border-gray-200 cursor-pointer"
        />
      </div>

      {/* Role Assignment */}
      {availableRoles?.length > 0 && (
        <div className="mb-4">
          <div className="text-[10px] text-gray-500 font-medium mb-1.5">Visible to Roles</div>
          <div className="space-y-1 max-h-[140px] overflow-y-auto">
            {availableRoles.map(role => {
              const rid = String(role.Id || role.id)
              const checked = reportRoles.map(String).includes(rid)
              return (
                <label key={rid} className="flex items-center gap-2 px-2 py-1.5 rounded-md hover:bg-gray-50 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={() => toggleRole(rid)}
                    className="w-3.5 h-3.5 rounded border-gray-300 text-blue-600 focus:ring-blue-500"
                  />
                  <span className="text-xs text-gray-700">{role.Name || role.name}</span>
                </label>
              )
            })}
          </div>
          {reportRoles.length === 0 && (
            <p className="text-[9px] text-amber-600 mt-1">No roles selected — visible to all users</p>
          )}
        </div>
      )}

      <div className="mt-auto pt-4 border-t border-gray-100">
        <p className="text-[10px] text-gray-400 text-center leading-relaxed">
          Select a visual on the canvas to edit its properties and data bindings
        </p>
      </div>
    </div>
  )
}
