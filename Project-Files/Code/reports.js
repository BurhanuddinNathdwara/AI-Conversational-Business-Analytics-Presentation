import express from 'express'
import crypto from 'crypto'
import { getDbPool, sql, executeQuery } from '../db.js'
import { getSystemPool } from '../systemDb.js'
import { authenticate } from './auth.js'
import configStore from '../configStore.js'
import { matchNamedDomains } from '../domainRouter.js'
import { isStoredName } from '../namesIndex.js'
import { trimTableKnowledgeByDomain, buildDomainTrimContext } from '../promptDomainTrim.js'
import { optimizePeriodFormatting } from '../sqlPeriodOptimizer.js'
import { safeRecordUsage, FEATURES } from '../tokenTracker.js'
import { toClientUsage } from '../tokenVault.js'
import { sendReportNow, reloadSchedules } from '../reportScheduler.js'
import { getCap } from '../license/license.js'
import { knowledgeForPrompt } from '../analystAgent.js'
import { ruleOn } from '../ruleSwitches.js'
import { replacePlaceholders } from '../promptLoader.js'
import { canManageReports, isReportAdmin, mayChangeReport, rolesToSave } from '../reportAccess.js'
import { reportSqlRefusalFor, reportTablesFor, reportDomainsFor } from '../reportSqlScope.js'

const router = express.Router()

// ============================================================
// In-memory query cache with TTL (5 minutes)
// ============================================================
const queryCache = new Map()
const CACHE_TTL = 5 * 60 * 1000 // 5 minutes

function getCacheKey(sqlQuery) {
  return crypto.createHash('sha256').update(sqlQuery.trim()).digest('hex')
}

function getCachedResult(sqlQuery) {
  const key = getCacheKey(sqlQuery)
  const entry = queryCache.get(key)
  if (entry && Date.now() - entry.timestamp < CACHE_TTL) {
    entry.hits++
    return entry.data
  }
  if (entry) queryCache.delete(key) // expired
  return null
}

function setCachedResult(sqlQuery, data) {
  const key = getCacheKey(sqlQuery)
  // LRU: evict oldest if cache is too large
  if (queryCache.size > 200) {
    const oldest = [...queryCache.entries()].sort((a, b) => a[1].timestamp - b[1].timestamp)[0]
    if (oldest) queryCache.delete(oldest[0])
  }
  queryCache.set(key, { data, timestamp: Date.now(), hits: 0 })
}

function invalidateCache() {
  queryCache.clear()
}

// ============================================================
// Who may manage reports (reportAccess.js)
// ============================================================
const NO_MANAGE_REPORTS = 'Your role does not have the Manage Reports permission'

/**
 * May this user change this report? Sends the refusal and returns false when
 * not. Admin and superadmin: any report, with no extra read (as before). A role
 * with Manage Reports: the reports it made and the ones given to its role.
 */
async function allowReportChange(req, res, reportId) {
  if (!canManageReports(req.user)) {
    res.status(403).json({ error: NO_MANAGE_REPORTS })
    return false
  }
  if (isReportAdmin(req.user)) return true
  const pool = await getSystemPool()
  const found = await pool.request()
    .input('id', sql.Int, parseInt(reportId))
    .query(`SELECT r.CreatedBy, rr.RoleId FROM _AppReports r LEFT JOIN _AppReportRoles rr ON rr.ReportId = r.Id WHERE r.Id = @id AND r.IsActive = 1`)
  if (found.recordset.length === 0) {
    res.status(404).json({ error: 'Report not found' })
    return false
  }
  const report = { createdBy: found.recordset[0].CreatedBy, roleIds: found.recordset.map(r => r.RoleId).filter(Boolean) }
  if (!mayChangeReport(req.user, report)) {
    res.status(403).json({ error: 'You can change only the reports you made and the ones shared with your role' })
    return false
  }
  return true
}

/** Refuses SQL outside what the user's role may read; false when refused. */
function allowReportSql(req, res, sqlQuery) {
  const refusal = reportSqlRefusalFor(req.user, sqlQuery)
  if (!refusal) return true
  res.status(403).json({ error: refusal })
  return false
}

// ============================================================
// AI Dashboard Generator — deterministic post-processing
// The LLM is good at deciding WHAT visuals to make (type, SQL, title) but
// unreliable at the mechanical parts: fieldBindings that match the SQL's
// output columns, and gap-free grid math. So we derive both from the actual
// query result here instead of trusting the LLM.
// ============================================================

/**
 * Build correct fieldBindings from the REAL output columns of a visual's query.
 * @param {{name:string,isNumeric:boolean}[]} columns - actual result columns
 * @param {string} visualType - card/pie/bar/line/table/...
 */
function deriveFieldBindings(columns, visualType) {
  if (!Array.isArray(columns) || columns.length === 0) return null
  const type = String(visualType || '').toLowerCase()

  // Cards/gauges: a single value, no axis. (CardVisual just looks for a 'value'
  // column, but set an explicit binding for the editor UI anyway.)
  if (type === 'card' || type === 'kpi' || type === 'gauge') {
    const valueCol = columns.find(c => c.name.toLowerCase() === 'value')
      || columns.find(c => c.isNumeric)
      || columns[0]
    return { axis: [], values: [{ column: valueCol.name }], legend: [], tooltip: [], filters: [] }
  }

  // Charts/tables: first non-numeric column = axis (SQL order reflects intent),
  // a 2nd non-numeric column = legend/series, numeric columns = values.
  const nonNumeric = columns.filter(c => !c.isNumeric)
  const numeric = columns.filter(c => c.isNumeric)
  const axisCol = nonNumeric[0] || columns[0]
  const legendCol = nonNumeric.find(c => c.name !== axisCol.name) || null
  let valueCols = numeric.filter(c => c.name !== axisCol.name)
  if (valueCols.length === 0) {
    valueCols = columns.filter(c => c.name !== axisCol.name && (!legendCol || c.name !== legendCol.name))
  }
  return {
    axis: axisCol ? [{ column: axisCol.name }] : [],
    values: valueCols.map(c => ({ column: c.name })),
    legend: legendCol ? [{ column: legendCol.name }] : [],
    tooltip: [],
    filters: []
  }
}

/**
 * Re-tile visuals into a clean, gap-free 12-column grid. Never trusts the LLM's
 * x/y/w/h. Cards across the top (equal width, exactly filling each row), then
 * charts 2-per-row, then tables full-width. Returns visuals grouped in that
 * order with a fresh `position` on each.
 */
function normalizeLayout(visuals) {
  const COLS = 12
  const cards = [], tables = [], charts = []
  for (const v of (visuals || [])) {
    const t = String(v.type || '').toLowerCase()
    if (t === 'card' || t === 'kpi') cards.push(v)
    else if (t === 'table' || t === 'matrix' || t === 'pivot') tables.push(v)
    else charts.push(v)
  }
  let y = 0
  // Cards — chunk into rows of up to 4, each row fills all 12 columns exactly.
  for (let i = 0; i < cards.length; i += 4) {
    const row = cards.slice(i, i + 4)
    const base = Math.floor(COLS / row.length)
    let x = 0
    row.forEach((v, idx) => {
      const w = idx === row.length - 1 ? COLS - x : base
      v.position = { x, y, w, h: 2 }
      x += w
    })
    y += 2
  }
  // Charts — 2 per row (w:6 each); a lone trailing chart goes full-width.
  for (let i = 0; i < charts.length; i += 2) {
    const row = charts.slice(i, i + 2)
    if (row.length === 2) {
      row[0].position = { x: 0, y, w: 6, h: 5 }
      row[1].position = { x: 6, y, w: 6, h: 5 }
    } else {
      row[0].position = { x: 0, y, w: 12, h: 5 }
    }
    y += 5
  }
  // Tables — full width, stacked.
  for (const v of tables) {
    v.position = { x: 0, y, w: 12, h: 5 }
    y += 5
  }
  return [...cards, ...charts, ...tables]
}

// ============================================================
// GET /api/reports - List reports for current user
// ============================================================
router.get('/', authenticate, async (req, res) => {
  try {
    const userRole = req.user?.role || 'user'
    const username = req.user?.username || ''
    const pool = await getSystemPool()

    const tableCheck = await pool.request().query(`
      SELECT COUNT(*) as count FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_NAME = '_AppReports'
    `)
    if (tableCheck.recordset[0].count === 0) {
      return res.json({ reports: [] })
    }

    // Role-based filtering applies to ALL users including admins.
    // If a report has roles assigned, only users with those roles can see it.
    // If a report has NO roles assigned, it's visible to everyone.
    // Admins can always see reports they created (for editing purposes).
    const isAdmin = userRole === 'admin' || userRole === 'superadmin'
    let query = `
      SELECT DISTINCT r.Id, r.Name, r.Description, r.CreatedBy, r.CreatedAt, r.UpdatedAt, r.IsActive, r.Settings,
        (SELECT COUNT(*) FROM _AppReportVisuals WHERE ReportId = r.Id) as VisualCount,
        (SELECT STRING_AGG(rr2.RoleId, ',') FROM _AppReportRoles rr2 WHERE rr2.ReportId = r.Id) as RoleIds
      FROM _AppReports r
      LEFT JOIN _AppReportRoles rr ON r.Id = rr.ReportId
      WHERE r.IsActive = 1
        AND (
          rr.RoleId = @role
          OR NOT EXISTS (SELECT 1 FROM _AppReportRoles rr3 WHERE rr3.ReportId = r.Id)
          OR r.CreatedBy = @username
        )
    `
    query += ` ORDER BY r.UpdatedAt DESC`

    const result = await pool.request()
      .input('role', sql.NVarChar(50), userRole || '')
      .input('username', sql.NVarChar(100), username)
      .query(query)

    const safeParseLs = (str) => { try { const v = JSON.parse(str); return v && typeof v === 'object' ? v : null } catch { return null } }
    res.json({
      reports: result.recordset.map(r => ({
        id: r.Id, name: r.Name, description: r.Description,
        createdBy: r.CreatedBy, createdAt: r.CreatedAt, updatedAt: r.UpdatedAt,
        isActive: r.IsActive, visualCount: r.VisualCount,
        settings: safeParseLs(r.Settings),
        roles: r.RoleIds ? r.RoleIds.split(',').filter(Boolean) : [],
        canEdit: mayChangeReport(req.user, { createdBy: r.CreatedBy, roleIds: r.RoleIds ? r.RoleIds.split(',').filter(Boolean) : [] })
      })),
      canManage: canManageReports(req.user)
    })
  } catch (error) {
    console.error('Error fetching reports:', error)
    if (error.message?.includes("Invalid object name '_AppReports'")) {
      return res.json({ reports: [] })
    }
    res.status(500).json({ error: 'Failed to fetch reports', details: error.message })
  }
})

// ============================================================
// GET /api/reports/meta/builder - What the report builder shows: the tables
// and columns to pick from, and the roles a report can be given to. A role
// that is not admin gets only what it may read (reportSqlScope.js), so the
// builder needs no admin permission and shows no other company's tables.
// ============================================================
router.get('/meta/builder', authenticate, async (req, res) => {
  try {
    if (!canManageReports(req.user)) {
      return res.status(403).json({ error: NO_MANAGE_REPORTS })
    }
    await configStore.loadConfig()
    const roles = (configStore.getRoles() || []).map(r => ({ id: r.id, name: r.name }))
    if (isReportAdmin(req.user)) {
      return res.json({ schema: configStore.getSchema() || { tables: [] }, roles })
    }
    res.json({
      schema: { tables: reportTablesFor(req.user.role), domains: reportDomainsFor(req.user.role) },
      roles
    })
  } catch (error) {
    console.error('Error loading report builder data:', error)
    res.status(500).json({ error: 'Failed to load the report builder data' })
  }
})

// ============================================================
// GET /api/reports/:id - Get report with visuals and pages
// ============================================================
router.get('/:id', authenticate, async (req, res) => {
  try {
    const { id } = req.params
    const userRole = req.user.role
    const pool = await getSystemPool()

    // Get report with role-based access check (same logic as listing)
    const reportResult = await pool.request()
      .input('id', sql.Int, parseInt(id))
      .input('role', sql.NVarChar(50), userRole)
      .input('username', sql.NVarChar(100), req.user.username)
      .query(`
        SELECT DISTINCT r.Id, r.Name, r.Description, r.CreatedBy, r.CreatedAt, r.UpdatedAt, r.Settings
        FROM _AppReports r
        LEFT JOIN _AppReportRoles rr ON r.Id = rr.ReportId
        WHERE r.Id = @id AND r.IsActive = 1
          AND (rr.RoleId = @role OR r.CreatedBy = @username
               OR NOT EXISTS (SELECT 1 FROM _AppReportRoles rr2 WHERE rr2.ReportId = r.Id))
      `)

    if (reportResult.recordset.length === 0) {
      return res.status(404).json({ error: 'Report not found or access denied' })
    }
    const report = reportResult.recordset[0]
    const reportId = parseInt(id)

    // Load all report data in PARALLEL (5 queries at once instead of sequential)
    const [visualsResult, pagesResult, rolesResult, filtersResult, schedulesResult] = await Promise.all([
      pool.request().input('reportId', sql.Int, reportId).query(`
        SELECT Id, VisualType, Title, PositionX, PositionY, Width, Height, Config, SqlQuery,
               PageIndex, FieldBindings, Filters, SortOrder
        FROM _AppReportVisuals WHERE ReportId = @reportId
        ORDER BY PageIndex, SortOrder, PositionY, PositionX
      `),
      pool.request().input('reportId', sql.Int, reportId).query(`SELECT Id, PageIndex, Name, IsActive FROM _AppReportPages WHERE ReportId = @reportId ORDER BY PageIndex`),
      pool.request().input('reportId', sql.Int, reportId).query(`SELECT RoleId FROM _AppReportRoles WHERE ReportId = @reportId`),
      pool.request().input('reportId', sql.Int, reportId).query(`SELECT Id, PageIndex, VisualId, TableName, ColumnName, FilterType, FilterValue, IsActive FROM _AppReportFilters WHERE ReportId = @reportId`),
      pool.request().input('reportId', sql.Int, reportId).query(`SELECT Id, CronExpression, Recipients, Subject, Message, Format, IsActive, LastRunAt, NextRunAt, CreatedBy FROM _AppReportSchedules WHERE ReportId = @reportId`)
    ])

    const safeParse = (str) => { try { const v = JSON.parse(str); return v && typeof v === 'object' ? v : {} } catch { return {} } }

    const parsedSettings = safeParse(report.Settings)

    // Compact PageIndex to sequential 0..N-1 on read so historical gaps
    // (from older deletions that didn't shift) don't leave pages/visuals stranded.
    const sortedPages = [...pagesResult.recordset].sort((a, b) => a.PageIndex - b.PageIndex)
    const pageIndexRemap = new Map()
    sortedPages.forEach((p, i) => pageIndexRemap.set(p.PageIndex, i))
    const remap = (orig) => pageIndexRemap.has(orig) ? pageIndexRemap.get(orig) : (orig || 0)

    res.json({
      id: report.Id, name: report.Name, description: report.Description,
      createdBy: report.CreatedBy, createdAt: report.CreatedAt, updatedAt: report.UpdatedAt,
      settings: parsedSettings,
      visuals: visualsResult.recordset.map(v => ({
        id: v.Id, visualType: v.VisualType, title: v.Title,
        positionX: v.PositionX, positionY: v.PositionY, width: v.Width, height: v.Height,
        config: safeParse(v.Config), sqlQuery: v.SqlQuery,
        pageIndex: remap(v.PageIndex || 0), fieldBindings: safeParse(v.FieldBindings),
        filters: safeParse(v.Filters), sortOrder: v.SortOrder || 0
      })),
      pages: sortedPages.length > 0
        ? sortedPages.map((p, i) => ({ id: p.Id, pageIndex: i, name: p.Name, isActive: p.IsActive }))
        : [{ id: 0, pageIndex: 0, name: 'Page 1', isActive: true }],
      roles: rolesResult.recordset.map(r => r.RoleId),
      canEdit: mayChangeReport(req.user, { createdBy: report.CreatedBy, roleIds: rolesResult.recordset.map(r => r.RoleId) }),
      filters: filtersResult.recordset.map(f => ({
        id: f.Id, pageIndex: remap(f.PageIndex || 0), visualId: f.VisualId,
        tableName: f.TableName, columnName: f.ColumnName,
        filterType: f.FilterType, filterValue: safeParse(f.FilterValue), isActive: f.IsActive
      })),
      schedules: schedulesResult.recordset.map(s => ({
        id: s.Id, cronExpression: s.CronExpression,
        recipients: safeParse(s.Recipients), subject: s.Subject,
        message: s.Message, format: s.Format, isActive: s.IsActive,
        lastRunAt: s.LastRunAt, nextRunAt: s.NextRunAt, createdBy: s.CreatedBy
      }))
    })
  } catch (error) {
    console.error('Error fetching report:', error)
    res.status(500).json({ error: 'Failed to fetch report', details: error.message })
  }
})

// ============================================================
// POST /api/reports - Create new report
// ============================================================
router.post('/', authenticate, async (req, res) => {
  try {
    if (!canManageReports(req.user)) {
      return res.status(403).json({ error: NO_MANAGE_REPORTS })
    }

    const { name, description } = req.body
    // A role that is not admin never leaves a report open to everyone (reportAccess.js)
    const roles = rolesToSave(req.user, req.body.roles)
    if (!name) return res.status(400).json({ error: 'Report name is required' })

    const pool = await getSystemPool()

    // License cap: max number of report dashboards on the plan
    const reportCap = await getCap('max_reports')
    if (reportCap != null) {
      const cnt = await pool.request().query(`SELECT COUNT(*) AS n FROM _AppReports`)
      if (Number(cnt.recordset[0]?.n || 0) >= reportCap) {
        return res.status(403).json({ error: `Your license plan allows a maximum of ${reportCap} reports. Upgrade the plan to add more.` })
      }
    }

    const result = await pool.request()
      .input('name', sql.NVarChar(200), name)
      .input('description', sql.NVarChar(500), description || '')
      .input('createdBy', sql.NVarChar(50), req.user.username)
      .query(`INSERT INTO _AppReports (Name, Description, CreatedBy) OUTPUT INSERTED.Id VALUES (@name, @description, @createdBy)`)

    const reportId = result.recordset[0].Id

    // Create default page
    await pool.request()
      .input('reportId', sql.Int, reportId)
      .input('name', sql.NVarChar(100), 'Page 1')
      .query(`INSERT INTO _AppReportPages (ReportId, PageIndex, Name) VALUES (@reportId, 0, @name)`)

    // Assign roles
    for (const roleId of roles) {
      await pool.request()
        .input('reportId', sql.Int, reportId)
        .input('roleId', sql.NVarChar(50), roleId)
        .query(`INSERT INTO _AppReportRoles (ReportId, RoleId) VALUES (@reportId, @roleId)`)
    }

    res.json({ success: true, report: { id: reportId, name, description, createdBy: req.user.username, roles } })
  } catch (error) {
    console.error('Error creating report:', error)
    res.status(500).json({ error: 'Failed to create report' })
  }
})

// ============================================================
// PUT /api/reports/:id - Update report metadata
// ============================================================
router.put('/:id', authenticate, async (req, res) => {
  try {
    const { id } = req.params
    if (!(await allowReportChange(req, res, id))) return
    const { name, description, settings } = req.body
    const roles = req.body.roles === undefined ? undefined : rolesToSave(req.user, req.body.roles)
    const pool = await getSystemPool()

    if (name || description !== undefined) {
      await pool.request()
        .input('id', sql.Int, parseInt(id))
        .input('name', sql.NVarChar(200), name)
        .input('description', sql.NVarChar(500), description || '')
        .query(`UPDATE _AppReports SET Name = ISNULL(@name, Name), Description = ISNULL(@description, Description), UpdatedAt = GETDATE() WHERE Id = @id`)
    }

    if (settings !== undefined) {
      const settingsJson = JSON.stringify(settings)
      try {
        await pool.request()
          .input('id', sql.Int, parseInt(id))
          .input('settings', sql.NVarChar(sql.MAX), settingsJson)
          .query(`UPDATE _AppReports SET Settings = @settings, UpdatedAt = GETDATE() WHERE Id = @id`)
      } catch (settingsErr) {
        // Settings column might not exist — create it and retry
        if (settingsErr.message?.includes('Settings')) {
          try {
            await pool.request().query(`ALTER TABLE _AppReports ADD Settings NVARCHAR(MAX)`)
            await pool.request()
              .input('id', sql.Int, parseInt(id))
              .input('settings', sql.NVarChar(sql.MAX), settingsJson)
              .query(`UPDATE _AppReports SET Settings = @settings, UpdatedAt = GETDATE() WHERE Id = @id`)
          } catch (colErr) {
            console.error('[Reports] Failed to add Settings column:', colErr.message)
          }
        } else {
          console.error('[Reports] Failed to save settings:', settingsErr.message)
        }
      }
    }

    if (roles !== undefined) {
      await pool.request().input('reportId', sql.Int, parseInt(id)).query('DELETE FROM _AppReportRoles WHERE ReportId = @reportId')
      for (const roleId of roles) {
        await pool.request()
          .input('reportId', sql.Int, parseInt(id))
          .input('roleId', sql.NVarChar(50), roleId)
          .query(`INSERT INTO _AppReportRoles (ReportId, RoleId) VALUES (@reportId, @roleId)`)
      }
    }

    res.json({ success: true })
  } catch (error) {
    console.error('Error updating report:', error)
    res.status(500).json({ error: 'Failed to update report' })
  }
})

// ============================================================
// DELETE /api/reports/:id
// ============================================================
router.delete('/:id', authenticate, async (req, res) => {
  try {
    if (!(await allowReportChange(req, res, req.params.id))) return
    const pool = await getSystemPool()
    await pool.request().input('id', sql.Int, parseInt(req.params.id)).query('DELETE FROM _AppReports WHERE Id = @id')
    res.json({ success: true })
  } catch (error) {
    console.error('Error deleting report:', error)
    res.status(500).json({ error: 'Failed to delete report' })
  }
})

// ============================================================
// POST /api/reports/:id/visuals - Add visual
// ============================================================
router.post('/:id/visuals', authenticate, async (req, res) => {
  try {
    const { id } = req.params
    if (!(await allowReportChange(req, res, id))) return
    const { visualType, title, positionX, positionY, width, height, config, sqlQuery, pageIndex, fieldBindings, filters } = req.body
    if (!visualType) return res.status(400).json({ error: 'Visual type is required' })
    if (!allowReportSql(req, res, sqlQuery)) return

    const pool = await getSystemPool()

    // Verify report exists
    const check = await pool.request().input('reportId', sql.Int, parseInt(id)).query(`SELECT Id FROM _AppReports WHERE Id = @reportId AND IsActive = 1`)
    if (check.recordset.length === 0) return res.status(404).json({ error: 'Report not found' })

    const result = await pool.request()
      .input('reportId', sql.Int, parseInt(id))
      .input('visualType', sql.NVarChar(50), visualType)
      .input('title', sql.NVarChar(200), title || `${visualType} Visual`)
      .input('positionX', sql.Int, positionX ?? 0)
      .input('positionY', sql.Int, positionY ?? 0)
      .input('width', sql.Int, width ?? 6)
      .input('height', sql.Int, height ?? 4)
      .input('config', sql.NVarChar(sql.MAX), config ? JSON.stringify(config) : '{}')
      .input('sqlQuery', sql.NVarChar(sql.MAX), sqlQuery || '')
      .input('pageIndex', sql.Int, pageIndex ?? 0)
      .input('fieldBindings', sql.NVarChar(sql.MAX), fieldBindings ? JSON.stringify(fieldBindings) : null)
      .input('filters', sql.NVarChar(sql.MAX), filters ? JSON.stringify(filters) : null)
      .query(`
        INSERT INTO _AppReportVisuals (ReportId, VisualType, Title, PositionX, PositionY, Width, Height, Config, SqlQuery, PageIndex, FieldBindings, Filters)
        OUTPUT INSERTED.Id
        VALUES (@reportId, @visualType, @title, @positionX, @positionY, @width, @height, @config, @sqlQuery, @pageIndex, @fieldBindings, @filters)
      `)

    // Update report timestamp
    await pool.request().input('id', sql.Int, parseInt(id)).query(`UPDATE _AppReports SET UpdatedAt = GETDATE() WHERE Id = @id`)

    // Invalidate cache for this report
    invalidateCache()

    res.json({
      success: true,
      visual: {
        id: result.recordset[0].Id, visualType, title: title || `${visualType} Visual`,
        positionX: positionX ?? 0, positionY: positionY ?? 0, width: width ?? 6, height: height ?? 4,
        config: config || {}, sqlQuery, pageIndex: pageIndex ?? 0,
        fieldBindings: fieldBindings || {}, filters: filters || {}
      }
    })
  } catch (error) {
    console.error('Error adding visual:', error)
    res.status(500).json({ error: 'Failed to add visual', details: error.message })
  }
})

// ============================================================
// PUT /api/reports/:id/visuals/batch - Batch update visuals (positions)
// NOTE: Must be defined BEFORE /:id/visuals/:visualId to avoid "batch" matching as :visualId
// ============================================================
router.put('/:id/visuals/batch', authenticate, async (req, res) => {
  try {
    const { id } = req.params
    if (!(await allowReportChange(req, res, id))) return
    const { visuals } = req.body
    if (!Array.isArray(visuals)) return res.status(400).json({ error: 'visuals must be an array' })

    const pool = await getSystemPool()

    for (const v of visuals) {
      if (!v.id) continue
      const request = pool.request()
        .input('visualId', sql.Int, parseInt(v.id))
        .input('reportId', sql.Int, parseInt(id))
        .input('positionX', sql.Int, v.positionX ?? 0)
        .input('positionY', sql.Int, v.positionY ?? 0)
        .input('width', sql.Int, v.width ?? 6)
        .input('height', sql.Int, v.height ?? 4)

      await request.query(`
        UPDATE _AppReportVisuals
        SET PositionX = @positionX, PositionY = @positionY, Width = @width, Height = @height
        WHERE Id = @visualId AND ReportId = @reportId
      `)
    }

    await pool.request().input('id', sql.Int, parseInt(id)).query(`UPDATE _AppReports SET UpdatedAt = GETDATE() WHERE Id = @id`)
    res.json({ success: true })
  } catch (error) {
    console.error('Error batch updating visuals:', error)
    res.status(500).json({ error: 'Failed to batch update visuals' })
  }
})

// ============================================================
// PUT /api/reports/:id/visuals/:visualId - Update visual
// ============================================================
router.put('/:id/visuals/:visualId', authenticate, async (req, res) => {
  try {
    const { id, visualId } = req.params
    if (!(await allowReportChange(req, res, id))) return
    const { visualType, title, positionX, positionY, width, height, config, sqlQuery, pageIndex, fieldBindings, filters, sortOrder } = req.body
    if (!allowReportSql(req, res, sqlQuery)) return
    const pool = await getSystemPool()

    const updates = []
    const request = pool.request()
      .input('visualId', sql.Int, parseInt(visualId))
      .input('reportId', sql.Int, parseInt(id))

    if (visualType) { updates.push('VisualType = @visualType'); request.input('visualType', sql.NVarChar(50), visualType) }
    if (title !== undefined) { updates.push('Title = @title'); request.input('title', sql.NVarChar(200), title) }
    if (positionX !== undefined) { updates.push('PositionX = @positionX'); request.input('positionX', sql.Int, positionX) }
    if (positionY !== undefined) { updates.push('PositionY = @positionY'); request.input('positionY', sql.Int, positionY) }
    if (width !== undefined) { updates.push('Width = @width'); request.input('width', sql.Int, width) }
    if (height !== undefined) { updates.push('Height = @height'); request.input('height', sql.Int, height) }
    if (config !== undefined) { updates.push('Config = @config'); request.input('config', sql.NVarChar(sql.MAX), JSON.stringify(config)) }
    if (sqlQuery !== undefined) { updates.push('SqlQuery = @sqlQuery'); request.input('sqlQuery', sql.NVarChar(sql.MAX), sqlQuery) }
    if (pageIndex !== undefined) { updates.push('PageIndex = @pageIndex'); request.input('pageIndex', sql.Int, pageIndex) }
    if (fieldBindings !== undefined) { updates.push('FieldBindings = @fieldBindings'); request.input('fieldBindings', sql.NVarChar(sql.MAX), JSON.stringify(fieldBindings)) }
    if (filters !== undefined) { updates.push('Filters = @filters'); request.input('filters', sql.NVarChar(sql.MAX), JSON.stringify(filters)) }
    if (sortOrder !== undefined) { updates.push('SortOrder = @sortOrder'); request.input('sortOrder', sql.Int, sortOrder) }

    if (updates.length === 0) return res.status(400).json({ error: 'No fields to update' })

    await request.query(`UPDATE _AppReportVisuals SET ${updates.join(', ')} WHERE Id = @visualId AND ReportId = @reportId`)

    // Update report timestamp
    await pool.request().input('id', sql.Int, parseInt(id)).query(`UPDATE _AppReports SET UpdatedAt = GETDATE() WHERE Id = @id`)

    invalidateCache()
    res.json({ success: true })
  } catch (error) {
    console.error('Error updating visual:', error)
    res.status(500).json({ error: 'Failed to update visual' })
  }
})

// ============================================================
// DELETE /api/reports/:id/visuals/:visualId
// ============================================================
router.delete('/:id/visuals/:visualId', authenticate, async (req, res) => {
  try {
    const { id, visualId } = req.params
    if (!(await allowReportChange(req, res, id))) return
    const pool = await getSystemPool()
    await pool.request()
      .input('visualId', sql.Int, parseInt(visualId))
      .input('reportId', sql.Int, parseInt(id))
      .query('DELETE FROM _AppReportVisuals WHERE Id = @visualId AND ReportId = @reportId')

    invalidateCache()
    res.json({ success: true })
  } catch (error) {
    console.error('Error deleting visual:', error)
    res.status(500).json({ error: 'Failed to delete visual' })
  }
})

// ============================================================
// POST /api/reports/:id/execute - Execute queries (parallel + caching)
// ============================================================
router.post('/:id/execute', authenticate, async (req, res) => {
  try {
    const { id } = req.params
    const { visualId, filters: runtimeFilters, pageIndex } = req.body
    const userRole = req.user.role
    const pool = await getSystemPool()

    // Version marker — lets us verify which code the server is running
    console.log(`[ExecuteReport] reportId=${id} visualId=${visualId || 'all'} filters=${runtimeFilters?.length || 0} code-version=2026-04-11-slicer-fix`)

    // Access check + get visuals in a single query (combined to avoid extra round-trip).
    // The roles are checked with EXISTS, never joined: joined, the report's creator got
    // each visual once per role of the report, and its query ran that many times at once.
    let visualsQuery = `SELECT v.Id, v.VisualType, v.SqlQuery, v.Filters
      FROM _AppReportVisuals v
      INNER JOIN _AppReports r ON r.Id = v.ReportId
      WHERE v.ReportId = @reportId AND r.IsActive = 1
        AND (r.CreatedBy = @username
             OR NOT EXISTS (SELECT 1 FROM _AppReportRoles rr2 WHERE rr2.ReportId = r.Id)
             OR EXISTS (SELECT 1 FROM _AppReportRoles rr WHERE rr.ReportId = r.Id AND rr.RoleId = @role))`
    const params = { reportId: parseInt(id) }

    if (visualId) {
      visualsQuery += ` AND v.Id = @visualId`
      params.visualId = parseInt(visualId)
    }
    if (pageIndex !== undefined) {
      visualsQuery += ` AND v.PageIndex = @pageIndex`
      params.pageIndex = parseInt(pageIndex)
    }

    const request = pool.request()
      .input('reportId', sql.Int, params.reportId)
      .input('role', sql.NVarChar(50), userRole)
      .input('username', sql.NVarChar(100), req.user.username)
    if (params.visualId) request.input('visualId', sql.Int, params.visualId)
    if (params.pageIndex !== undefined) request.input('pageIndex', sql.Int, params.pageIndex)

    const visualsResult = await request.query(visualsQuery)

    // Execute queries in PARALLEL with caching
    const visualData = await Promise.all(
      visualsResult.recordset.map(async (visual) => {
        if (!visual.SqlQuery || visual.SqlQuery.trim() === '') {
          return { visualId: visual.Id, visualType: visual.VisualType, data: [], error: 'No SQL query defined' }
        }

        let finalQuery = visual.SqlQuery

        // Apply runtime filters (slicer values, cross-filters)
        // Skip filters whose source is THIS visual — a slicer must not filter its own list.
        if (runtimeFilters && runtimeFilters.length > 0) {
          const applicable = runtimeFilters.filter(f => f.sourceVisualId !== visual.Id)
          if (applicable.length > 0) {
            const before = finalQuery
            finalQuery = applyRuntimeFilters(finalQuery, applicable)
            if (before !== finalQuery) {
              console.log(`[RuntimeFilter] visual=${visual.Id} applied ${applicable.length} filter(s):`, applicable.map(f => `${f.tableName || '?'}.${f.columnName}=${JSON.stringify(f.values).slice(0,80)}`).join(' | '))
            } else {
              console.log(`[RuntimeFilter] visual=${visual.Id} SKIPPED ${applicable.length} filter(s) — no match. Filters:`, JSON.stringify(applicable).slice(0, 300))
            }
          }
        }

        try {
          // Check cache first
          const cached = getCachedResult(finalQuery)
          if (cached) {
            return { visualId: visual.Id, visualType: visual.VisualType, data: cached, error: null, cached: true }
          }

          const startedAt = Date.now()
          const data = await executeQuery(finalQuery)
          const result = Array.isArray(data) ? data : []
          // How long each visual's query took, so a slow report can be traced to its visual.
          console.log(`[ExecuteReport] reportId=${id} visual=${visual.Id} ms=${Date.now() - startedAt} rows=${result.length}`)

          // Cache the result
          setCachedResult(finalQuery, result)

          return { visualId: visual.Id, visualType: visual.VisualType, data: result, error: null }
        } catch (error) {
          const msg = error.message || 'Unknown error'
          return {
            visualId: visual.Id, visualType: visual.VisualType, data: [],
            error: msg.includes('timeout') ? 'Query timed out. Please optimize your query.' : `Query failed: ${msg}`
          }
        }
      })
    )

    res.json({ visualData })
  } catch (error) {
    console.error('Error executing report:', error)
    res.status(500).json({ error: 'Failed to execute report', details: error.message })
  }
})

// ============================================================
// POST /api/reports/:id/execute-query - Execute a single ad-hoc query (preview)
// ============================================================
router.post('/:id/execute-query', authenticate, async (req, res) => {
  try {
    if (!canManageReports(req.user)) {
      return res.status(403).json({ error: NO_MANAGE_REPORTS })
    }

    const { sqlQuery } = req.body
    if (!sqlQuery) return res.status(400).json({ error: 'SQL query is required' })
    if (!allowReportSql(req, res, sqlQuery)) return

    const cached = getCachedResult(sqlQuery)
    if (cached) {
      return res.json({ data: cached, cached: true })
    }

    const data = await executeQuery(sqlQuery)
    const result = Array.isArray(data) ? data : []
    setCachedResult(sqlQuery, result)

    res.json({ data: result })
  } catch (error) {
    console.error('Error executing query:', error)
    res.status(500).json({ error: 'Query execution failed', details: error.message })
  }
})

// ============================================================
// POST /api/reports/:id/slicer-values - Get distinct values for slicer
// ============================================================
router.post('/:id/slicer-values', authenticate, async (req, res) => {
  try {
    const { tableName, columnName } = req.body
    if (!tableName || !columnName) return res.status(400).json({ error: 'tableName and columnName required' })

    const col = `[${tableName}].[${columnName}]`
    const query = `SELECT DISTINCT TOP 10000 ${col} AS value FROM [${tableName}] WITH (NOLOCK) WHERE ${col} IS NOT NULL OPTION (FAST 10000)`
    const data = await executeQuery(query)

    res.json({ values: Array.isArray(data) ? data.map(r => r.value) : [] })
  } catch (error) {
    console.error('Error fetching slicer values:', error)
    res.status(500).json({ error: 'Failed to fetch slicer values', details: error.message })
  }
})

// ============================================================
// Pages CRUD
// ============================================================
router.post('/:id/pages', authenticate, async (req, res) => {
  try {
    const { id } = req.params
    if (!(await allowReportChange(req, res, id))) return
    const { name, pageIndex } = req.body
    const pool = await getSystemPool()

    const result = await pool.request()
      .input('reportId', sql.Int, parseInt(id))
      .input('pageIndex', sql.Int, pageIndex ?? 0)
      .input('name', sql.NVarChar(100), name || `Page ${(pageIndex ?? 0) + 1}`)
      .query(`INSERT INTO _AppReportPages (ReportId, PageIndex, Name) OUTPUT INSERTED.Id VALUES (@reportId, @pageIndex, @name)`)

    res.json({ success: true, page: { id: result.recordset[0].Id, pageIndex, name: name || `Page ${(pageIndex ?? 0) + 1}` } })
  } catch (error) {
    console.error('Error adding page:', error)
    res.status(500).json({ error: 'Failed to add page' })
  }
})

router.put('/:id/pages/:pageId', authenticate, async (req, res) => {
  try {
    const { id, pageId } = req.params
    if (!(await allowReportChange(req, res, id))) return
    const { name } = req.body
    const pool = await getSystemPool()
    await pool.request()
      .input('pageId', sql.Int, parseInt(pageId))
      .input('reportId', sql.Int, parseInt(id))
      .input('name', sql.NVarChar(100), name)
      .query(`UPDATE _AppReportPages SET Name = @name WHERE Id = @pageId AND ReportId = @reportId`)
    res.json({ success: true })
  } catch (error) {
    res.status(500).json({ error: 'Failed to update page' })
  }
})

router.delete('/:id/pages/:pageId', authenticate, async (req, res) => {
  try {
    const { id, pageId } = req.params
    if (!(await allowReportChange(req, res, id))) return
    const reportId = parseInt(id)
    const pageIdInt = parseInt(pageId)
    const pool = await getSystemPool()

    // Get page index so we can delete the right visuals AND shift everything above it down
    const page = await pool.request()
      .input('pageId', sql.Int, pageIdInt)
      .query(`SELECT PageIndex FROM _AppReportPages WHERE Id = @pageId`)

    if (page.recordset.length === 0) {
      return res.json({ success: true })
    }

    const deletedIndex = page.recordset[0].PageIndex

    // 1. Delete visuals on the deleted page
    await pool.request()
      .input('reportId', sql.Int, reportId)
      .input('pageIndex', sql.Int, deletedIndex)
      .query(`DELETE FROM _AppReportVisuals WHERE ReportId = @reportId AND PageIndex = @pageIndex`)

    // 2. Delete filters scoped to the deleted page
    await pool.request()
      .input('reportId', sql.Int, reportId)
      .input('pageIndex', sql.Int, deletedIndex)
      .query(`DELETE FROM _AppReportFilters WHERE ReportId = @reportId AND PageIndex = @pageIndex`)

    // 3. Delete the page row itself
    await pool.request()
      .input('pageId', sql.Int, pageIdInt)
      .input('reportId', sql.Int, reportId)
      .query(`DELETE FROM _AppReportPages WHERE Id = @pageId AND ReportId = @reportId`)

    // 4. Shift down PageIndex for everything above the deleted page so indices stay sequential.
    //    Without this, surviving pages/visuals/filters keep their old indices and the UI
    //    (which uses array position as activePage) ends up filtering by the wrong index → empty canvas.
    await pool.request()
      .input('reportId', sql.Int, reportId)
      .input('deletedIndex', sql.Int, deletedIndex)
      .query(`UPDATE _AppReportPages   SET PageIndex = PageIndex - 1 WHERE ReportId = @reportId AND PageIndex > @deletedIndex`)
    await pool.request()
      .input('reportId', sql.Int, reportId)
      .input('deletedIndex', sql.Int, deletedIndex)
      .query(`UPDATE _AppReportVisuals SET PageIndex = PageIndex - 1 WHERE ReportId = @reportId AND PageIndex > @deletedIndex`)
    await pool.request()
      .input('reportId', sql.Int, reportId)
      .input('deletedIndex', sql.Int, deletedIndex)
      .query(`UPDATE _AppReportFilters SET PageIndex = PageIndex - 1 WHERE ReportId = @reportId AND PageIndex > @deletedIndex`)

    res.json({ success: true })
  } catch (error) {
    console.error('Error deleting page:', error)
    res.status(500).json({ error: 'Failed to delete page' })
  }
})

// ============================================================
// Schedules CRUD
// ============================================================
router.post('/:id/schedules', authenticate, async (req, res) => {
  try {
    const { id } = req.params
    if (!(await allowReportChange(req, res, id))) return
    const { cronExpression, recipients, subject, message, format } = req.body
    if (!cronExpression || !recipients?.length) {
      return res.status(400).json({ error: 'cronExpression and recipients are required' })
    }

    const pool = await getSystemPool()
    const result = await pool.request()
      .input('reportId', sql.Int, parseInt(id))
      .input('cronExpression', sql.NVarChar(100), cronExpression)
      .input('recipients', sql.NVarChar(sql.MAX), JSON.stringify(recipients))
      .input('subject', sql.NVarChar(500), subject || 'Scheduled Report')
      .input('message', sql.NVarChar(sql.MAX), message || '')
      .input('format', sql.NVarChar(20), format || 'pdf')
      .input('createdBy', sql.NVarChar(200), req.user.username)
      .query(`
        INSERT INTO _AppReportSchedules (ReportId, CronExpression, Recipients, Subject, Message, Format, CreatedBy)
        OUTPUT INSERTED.Id
        VALUES (@reportId, @cronExpression, @recipients, @subject, @message, @format, @createdBy)
      `)

    res.json({ success: true, schedule: { id: result.recordset[0].Id } })
    
    // Reload schedules after creating
    try {
      await reloadSchedules()
      console.log('✓ Schedules reloaded after creating new schedule')
    } catch (reloadErr) {
      console.error('Failed to reload schedules after create:', reloadErr)
    }
  } catch (error) {
    console.error('Error creating schedule:', error)
    res.status(500).json({ error: 'Failed to create schedule' })
  }
})

router.put('/:id/schedules/:scheduleId', authenticate, async (req, res) => {
  try {
    const { id, scheduleId } = req.params
    if (!(await allowReportChange(req, res, id))) return
    const { cronExpression, recipients, subject, message, format, isActive } = req.body
    const pool = await getSystemPool()

    const updates = []
    const request = pool.request().input('scheduleId', sql.Int, parseInt(scheduleId)).input('reportId', sql.Int, parseInt(id))

    if (cronExpression) { updates.push('CronExpression = @cron'); request.input('cron', sql.NVarChar(100), cronExpression) }
    if (recipients) { updates.push('Recipients = @recip'); request.input('recip', sql.NVarChar(sql.MAX), JSON.stringify(recipients)) }
    if (subject !== undefined) { updates.push('Subject = @subj'); request.input('subj', sql.NVarChar(500), subject) }
    if (message !== undefined) { updates.push('Message = @msg'); request.input('msg', sql.NVarChar(sql.MAX), message) }
    if (format) { updates.push('Format = @fmt'); request.input('fmt', sql.NVarChar(20), format) }
    if (isActive !== undefined) { updates.push('IsActive = @active'); request.input('active', sql.Bit, isActive) }

    if (updates.length > 0) {
      await request.query(`UPDATE _AppReportSchedules SET ${updates.join(', ')} WHERE Id = @scheduleId AND ReportId = @reportId`)
    }

    res.json({ success: true })
    
    // Reload schedules after updating
    try {
      await reloadSchedules()
      console.log('✓ Schedules reloaded after updating schedule')
    } catch (reloadErr) {
      console.error('Failed to reload schedules after update:', reloadErr)
    }
  } catch (error) {
    res.status(500).json({ error: 'Failed to update schedule' })
  }
})

router.delete('/:id/schedules/:scheduleId', authenticate, async (req, res) => {
  try {
    if (!(await allowReportChange(req, res, req.params.id))) return
    const pool = await getSystemPool()
    await pool.request()
      .input('scheduleId', sql.Int, parseInt(req.params.scheduleId))
      .input('reportId', sql.Int, parseInt(req.params.id))
      .query('DELETE FROM _AppReportSchedules WHERE Id = @scheduleId AND ReportId = @reportId')
    res.json({ success: true })
    
    // Reload schedules after deleting
    try {
      await reloadSchedules()
      console.log('✓ Schedules reloaded after deleting schedule')
    } catch (reloadErr) {
      console.error('Failed to reload schedules after delete:', reloadErr)
    }
  } catch (error) {
    res.status(500).json({ error: 'Failed to delete schedule' })
  }
})

// ============================================================
// POST /api/reports/:id/send-now - Send report email immediately
// ============================================================
router.post('/:id/send-now', authenticate, async (req, res) => {
  try {
    const { id } = req.params
    if (!(await allowReportChange(req, res, id))) return
    const { recipients, subject, message, format } = req.body

    if (!recipients || recipients.length === 0) {
      return res.status(400).json({ error: 'At least one recipient is required' })
    }

    await sendReportNow(id, { recipients, subject, message, format, requestedBy: req.user?.username })
    res.json({ success: true })
  } catch (error) {
    console.error('Error sending report:', error)
    res.status(500).json({ error: error.message || 'Failed to send report' })
  }
})

// ============================================================
// POST /api/reports/:id/ai-generate - AI Dashboard Generation
// ============================================================
router.post('/:id/ai-generate', authenticate, async (req, res) => {
  try {
    if (!(await allowReportChange(req, res, req.params.id))) return

    const { description } = req.body
    if (!description) return res.status(400).json({ error: 'Description is required' })

    // Get schema for context (also populates LLM config cache)
    let config
    try {
      config = await configStore.loadConfig()
    } catch (cfgErr) {
      console.error('[Reports] Failed to load config for AI generation:', cfgErr.message)
      return res.status(500).json({ error: 'Failed to load database schema. Please check your database connection.' })
    }

    // Pre-flight: check LLM configuration (must be after loadConfig which populates cache from DB)
    const llmConfig = configStore.getLLMConfig()
    if (!llmConfig.apiKey) {
      return res.status(400).json({ error: 'LLM API key is not configured. Please set it up in Admin → LLM Settings.' })
    }

    const schema = config.schema || { tables: [] }

    // Give the dashboard generator the SAME domain knowledge the chat SQL engine
    // uses, so its SQL obeys the same rules — WITHOUT the giant full chat prompt
    // (that ~34k-token blob sits on the fast provider's context-limit edge and
    // intermittently 500s). Two config-driven pieces, nothing tenant-specific
    // hardcoded, both empty-safe:
    //   1. dashRules  — the sqlGeneration prompt's literal rules: per-domain
    //      business rules, sales-column mappings, and operational KPI definitions
    //      (e.g. the delivery/wait/load-time BUCKET definitions). The
    //      {{PLACEHOLDER}} tokens are stripped because schema + table knowledge are
    //      supplied separately below.
    //   2. tableKnowledge — each table's stated "Primary metric" (e.g. Foods →
    //      SUM(NetValueEGP), Cement → SUM(Tons)), so the generator
    //      aggregates the right column instead of guessing a generic one.
    // Switch reportAgentKnowledge (on by default): the dashboard is also given
    // what the chat agent knows -- glossary, per-table rules, documentation,
    // measured facts, today and the fiscal year (knowledgeForPrompt). The date,
    // currency and dialect placeholders are filled as the chat fills them; the
    // rest ({{SCHEMA}} ...) are still dropped. Off: as before.
    const useAgentKnowledge = ruleOn('reportAgentKnowledge', llmConfig)
    const rulesTemplate = String((config.prompts && config.prompts.sqlGeneration) || '')
    const dashRules = (useAgentKnowledge ? replacePlaceholders(rulesTemplate) : rulesTemplate)
      .replace(/\{\{[A-Z_]+\}\}/g, '').trim()
    let tableKnowledge = String((config.prompts && config.prompts.tableKnowledge) || '').trim()

    // Build schema summary for LLM
    // A role that is not admin is given only what it may read: its companies'
    // tables, without the columns hidden from it (reportSqlScope.js).
    const limitedRole = !isReportAdmin(req.user)
    const enabledTablesAll = (limitedRole ? reportTablesFor(req.user.role) : schema.tables).filter(t => t.enabled !== false)
    if (enabledTablesAll.length === 0) {
      return res.status(400).json({ error: 'No database tables are configured. Please set up your schema in Admin → Schema Settings.' })
    }

    // Filled below once the tables are known (switch reportAgentKnowledge).
    let knowledge = null
    const tableNotes = (t) => {
      const n = knowledge?.tables.get(String(t.name || '').split('.').pop().replace(/[[\]"]/g, '').trim().toUpperCase())
      if (!n) return ''
      const parts = []
      if (n.rules.length) parts.push(`  Business rules (apply every one -- each filter, exclusion and column):\n${n.rules.map(r => `    - ${r}`).join('\n')}`)
      if (n.documentation) parts.push(`  Documentation:\n${n.documentation.split('\n').map(l => `    ${l}`).join('\n')}`)
      if (n.facts) parts.push(`  Measured facts (what the data held when last measured): ${JSON.stringify(n.facts)}`)
      return parts.length ? `\n${parts.join('\n')}` : ''
    }

    const renderTable = (t) => {
      const cols = (t.columns || [])
        .filter(c => c.enabled !== false)
        .map(c => `  - ${c.name} (${c.type})${c.description ? ': ' + c.description : ''}`)
        .join('\n')
      return `Table: ${t.name}${t.description ? ' - ' + t.description : ''}\n${cols}${tableNotes(t)}`
    }

    const declaredDomains = Array.isArray(schema.domains) ? schema.domains : []
    const liveDomainsAll = declaredDomains.filter(
      d => d?.key && enabledTablesAll.some(t => t.domain === d.key)
    )

    // DOMAIN TRIM — same as the chat path: if the description explicitly names
    // domain(s), scope the schema + table knowledge to them and drop the other
    // businesses, so a "Nova Foods" dashboard isn't fed Silkora tables/metrics.
    // matchNamedDomains is deterministic + tenant-agnostic (derived ONLY from each
    // domain's configured key/label — no hardcoded names) and makes NO LLM call.
    // Empty match (cross-domain / "all companies" / ambiguous) → no trim, full
    // knowledge. dashRules (the rules template) is kept whole — exactly as the
    // chat path leaves its sqlGeneration template untrimmed.
    const namedDomains = matchNamedDomains(description, liveDomainsAll, { isDataName: isStoredName })
    // A role held to some companies is always cut to them, named in the
    // description or not, so the knowledge of the other companies is left out.
    const heldToDomains = limitedRole && (configStore.getRoleAllowedDomains(req.user.role) || []).length > 0
    const trimTo = heldToDomains && !(Array.isArray(namedDomains) && namedDomains.length >= 1)
      ? liveDomainsAll.map(d => d.key)
      : namedDomains
    const trimming = Array.isArray(trimTo) && trimTo.length >= 1
    const enabledTables = trimming
      ? enabledTablesAll.filter(t => trimTo.includes(t.domain) || !t.domain)
      : enabledTablesAll
    const liveDomains = trimming
      ? liveDomainsAll.filter(d => trimTo.includes(d.key))
      : liveDomainsAll
    const isMultiDomain = liveDomains.length >= 2
    if (trimming && tableKnowledge) {
      tableKnowledge = trimTableKnowledgeByDomain(tableKnowledge, trimTo, buildDomainTrimContext(schema))
      console.log(`[Reports] AI dashboard: scoped to domain(s) [${trimTo.join(', ')}] named in description — ${enabledTables.length}/${enabledTablesAll.length} tables kept`)
    }

    if (useAgentKnowledge) {
      try {
        knowledge = knowledgeForPrompt({
          user: req.user,
          text: description,
          tables: enabledTables.map(t => t.name),
          askedDomains: trimming ? trimTo : [],
        })
      } catch (kErr) {
        // The agent's knowledge is an addition; the dashboard still builds without it.
        console.warn('[Reports] AI dashboard: agent knowledge skipped:', kErr.message)
        knowledge = null
      }
    }

    let schemaSummary
    if (isMultiDomain) {
      const sections = []
      for (const d of liveDomains) {
        const dTables = enabledTables.filter(t => t.domain === d.key)
        sections.push(
          `═══ BUSINESS DOMAIN: ${d.key} — ${String(d.label || d.key).trim()} ═══` +
          (d.description ? `\n(${String(d.description).trim()})` : '') +
          `\n\n${dTables.map(renderTable).join('\n\n')}`
        )
      }
      const untagged = enabledTables.filter(
        t => !t.domain || !liveDomains.some(d => d.key === t.domain)
      )
      if (untagged.length > 0) {
        sections.push(
          `═══ UNTAGGED TABLES (domain unknown — avoid unless the description clearly needs them) ═══\n\n` +
          untagged.map(renderTable).join('\n\n')
        )
      }
      schemaSummary = sections.join('\n\n')
    } else {
      schemaSummary = enabledTables.map(renderTable).join('\n\n')
    }

    // Cross-domain routing rules — only injected when the DB holds 2+ businesses.
    const domainRules = isMultiDomain ? `
DOMAIN RULES (CRITICAL — this database holds ${liveDomains.length} SEPARATE businesses):
${liveDomains.map(d => `  - ${d.key}: ${String(d.label || d.key).trim()}`).join('\n')}
- These are independent companies. NEVER join a table from one domain to a table from another — they have no relationship and the result would be meaningless.
- If the description targets ONE business → every visual uses ONLY that domain's tables.
- If the description is group-level / overall / combined / "across companies" / "all companies" → for EACH metric, either (a) make one visual per domain, or (b) UNION ALL the per-domain aggregates into one visual with a literal 'Domain' label column. NEVER pick a single domain's table to represent a company-wide "total".
- The words "company" / "companies" / "business" in the description refer to these business DOMAINS — NOT to any internal company-key column inside a single domain.
- Every visual's SQL must stay within ONE domain's tables, UNLESS it is an explicit UNION ALL across domains as described above.
` : ''

    // Import llmProvider
    let llmProvider
    try {
      const mod = await import('../llmProvider.js')
      llmProvider = mod.default || mod
    } catch (importErr) {
      console.error('[Reports] Failed to import llmProvider:', importErr.message)
      return res.status(500).json({ error: 'Failed to initialize AI service. Please check server configuration.' })
    }

    if (!llmProvider || typeof llmProvider.chat !== 'function') {
      return res.status(500).json({ error: 'AI service is not properly configured (llmProvider.chat is not a function).' })
    }

    const knowledgeBlock = knowledge ? `
CONTEXT
${knowledge.context.map(l => `- ${l}`).join('\n')}
${knowledge.definitions.length ? `
BUSINESS DEFINITIONS (from the business itself, the same ones the chat uses; they override general meanings, your own assumptions and column-name guesses -- where one names a column, a filter or an exclusion, every visual that computes that measure applies it):
${knowledge.definitions.join('\n')}
` : ''}
Each table above may carry "Business rules" (apply every one in any statement on that table), "Documentation", and "Measured facts" (its real date range and stored values: filter only on values shown there, and when a measure is "to date", end it at the latest date the facts show).
` : ''

    const prompt = `You are a SQL Server expert AND Power BI dashboard designer. Given this database schema:

${schemaSummary}
${knowledgeBlock}${domainRules}
${dashRules ? `
DOMAIN RULES & KPI DEFINITIONS (CRITICAL — follow these EXACTLY: per-domain business rules, sales-column mappings, and operational KPI/bucket definitions):
${dashRules}
` : ''}
${tableKnowledge ? `
TABLE KNOWLEDGE — each table states its "Primary metric". For any sales / revenue / amount KPI you MUST aggregate exactly that stated Primary metric column for the table you query; never substitute a different amount column on your own.
${tableKnowledge}
` : ''}
The user wants: "${description}"

FIRST infer from the SCHEMA + TABLE KNOWLEDGE what this data is actually ABOUT — it could be sales, HR/headcount/attrition, support tickets, finance, inventory, operations, logistics, anything — and design KPIs and visuals that fit THAT domain. NEVER assume "sales"; use only the metrics and dimensions that actually exist in this schema, and pick titles/metrics that make sense for this domain (e.g. an HR dashboard shows headcount/attrition/hires, not revenue).

Generate a RICH, DETAILED executive dashboard with 8-12 visuals — never fewer than 8. It must feel deep and analytical, NOT a thin 5-6-tile summary. Compose it like a real BI report:
- 4 KPI cards on top — MANDATORY, the first 4 visuals, all at y:0. Make 3 of them dead-simple headline totals (a single SUM/COUNT/AVG over the full table) so they never fail validation. The 4th card: if the request involves growth / trends / performance / change-over-time AND the data has a date column, the 4th card MUST be a growth / Month-over-Month card (value + change % — a nice up/down trend badge; see KPI Card rules for the exact SQL). Only when a trend genuinely doesn't fit (a static breakdown, or a domain with no time dimension) make the 4th a plain total too.
- 5-8 analytical charts that each ANSWER A DIFFERENT QUESTION and slice the data across whatever dimensions THIS schema actually offers — over time (if a date column exists), and by the real categorical columns present (department, region, product, status, branch, category — use the ones that exist, NOT a fixed list): trends, category breakdowns, TOP-N rankings, share/contribution comparisons, and a distribution/bucket chart when the rules define buckets.
- 1-2 detailed tables (top transactions, or a per-segment breakdown with several columns).
VARY the chart types (line/area = trends, bar/column = comparisons, pie/donut/treemap = share, stackedBar/stackedColumn/combo = multi-series, scatter/heatmap = relationships, gauge = targets). Use DERIVED metrics where meaningful (growth %, contribution %, averages, ratios) — not only raw SUMs. Each visual's "description" must be ONE short sentence (keep JSON compact). Return ONLY a valid JSON array (no markdown, no explanation):
[{
  "type": "bar|column|line|area|pie|donut|table|card|scatter|gauge|funnel|treemap|stackedBar|stackedColumn|combo|heatmap",
  "title": "Visual Title",
  "sqlQuery": "SELECT ... FROM ... GROUP BY ...",
  "fieldBindings": { "axis": [{"table":"TableName","column":"ColName","type":"varchar"}], "values": [{"table":"TableName","column":"ColName","type":"int","aggregation":"SUM"}] },
  "position": { "x": 0, "y": 0, "w": 6, "h": 4 },
  "config": {},
  "description": "Why this visual is useful"
}]

Layout rules (CRITICAL for professional executive-level look):
- Use a 12-column grid system with NO gaps. Stack rows downward (increasing y) to fit ALL 8-12 visuals — keep going past y:7 as needed (e.g. y:0,2,7,12,17...).
- ROW 0 (y:0): 4 KPI cards across the top (each w:3, h:2).
- Next rows: pairs/trios of charts (e.g. w:8 h:5 + w:4 h:5, or three w:4 h:4), then more supporting charts, then 1-2 full-width tables (w:12 h:5) near the bottom.
- ALWAYS start with 4 KPI cards (type: "card") at y:0.
- Ensure each row's widths add up to 12 (no overflow, no unused space), and NO two visuals overlap (unique x/y footprints).

KPI Card rules (cards are MANDATORY — keep them bulletproof):
- At least 3 cards MUST be ONE dead-simple aggregate over the full table returning a single row aliased "value": SELECT SUM([x]) AS value FROM [T] (or AVG/COUNT/MIN/MAX). No subqueries/JOINs/CTEs/window functions and no "SELECT TOP n ..." — a card whose query errors is DROPPED (= a missing KPI).
- The 4th card SHOULD be a GROWTH / period-over-period card whenever the request is about growth / trends / performance / change-over-time AND a date column exists — include exactly one. Omit it ONLY when a trend genuinely doesn't fit the request/domain (static breakdown, or no time dimension); then the 4th is a plain total.
- A growth card returns "value" (the last COMPLETE period's total) and "change" (its % vs the prior period). Use EXACTLY this robust pattern — it ranks periods and skips an incomplete final period, so a last month with only a few days can't show a fake -99%:
    WITH p AS (SELECT <period_expr> AS ym, SUM([metric]) AS m FROM [T] GROUP BY <period_expr>),
         r AS (SELECT ym, m, ROW_NUMBER() OVER (ORDER BY ym DESC) AS rn FROM p)
    SELECT MAX(CASE WHEN rn=2 THEN m END) AS value,
           CASE WHEN MAX(CASE WHEN rn=3 THEN m END)=0 THEN NULL
                ELSE (MAX(CASE WHEN rn=2 THEN m END)-MAX(CASE WHEN rn=3 THEN m END))*100.0/MAX(CASE WHEN rn=3 THEN m END) END AS change
    FROM r WHERE rn<=3
  Use the table's real date column for <period_expr> ([DATEKEY]/100 for a YYYYMMDD integer key, or FORMAT([dt],'yyyy-MM') for a real date) and its primary metric for [metric].
- Titles: fit them to the actual data/domain (a total, a count, an average, and — if used — a period growth %). Do NOT default to sales wording.

SQL RULES (CRITICAL - queries MUST be syntactically valid SQL Server):
- ONLY SELECT queries (never INSERT/UPDATE/DELETE/DROP/ALTER).
- ROW LIMITS — apply TOP correctly for the visual type. Getting this wrong makes the numbers WRONG:
  * KPI cards and ANY single-value aggregate (SUM/COUNT/AVG/MIN/MAX): use NO "TOP" at all. Aggregate the FULL table — the result is one row by nature. NEVER wrap the source table like "(SELECT TOP 1000 * FROM [T])" — that turns the metric into a sample of 1000 rows instead of the real total.
  * Grouped charts (bar/line/area/column/pie/donut with GROUP BY): aggregate the FULL table — GROUP BY already keeps the result small (one row per category/month). For a "top N" chart, put "TOP N" on the OUTER grouped SELECT with ORDER BY, e.g. SELECT TOP 10 [label], SUM([x]) AS value FROM [T] GROUP BY [label] ORDER BY SUM([x]) DESC. NEVER put TOP on the raw table before grouping.
  * Detail tables only (type "table" listing individual raw rows, no GROUP BY): use "SELECT TOP 1000" on the final SELECT so the widget does not pull a huge result set.
- Use proper SQL Server syntax: square brackets for [TableName].[ColumnName]
- Use meaningful column aliases: "label" for categories, "value" for metrics, "change" for trends
- GROUP BY expressions MUST exactly match the corresponding SELECT expressions character-for-character
  WRONG: SELECT DATEFROMPARTS(YEAR(d),MONTH(d),1) AS label ... GROUP BY DATEFROMPARTS(YEAR(d),MONTH(d))
  RIGHT: SELECT DATEFROMPARTS(YEAR(d),MONTH(d),1) AS label ... GROUP BY DATEFROMPARTS(YEAR(d),MONTH(d),1)
- All function calls MUST have the correct number of arguments (e.g., DATEFROMPARTS needs exactly 3: year, month, day)
- For monthly grouping, prefer: FORMAT([DateCol], 'yyyy-MM') AS label ... GROUP BY FORMAT([DateCol], 'yyyy-MM') ORDER BY label
- For yearly grouping, prefer: YEAR([DateCol]) AS label ... GROUP BY YEAR([DateCol]) ORDER BY label
- Never use column aliases in GROUP BY — repeat the full expression
- Never reference aliases in WHERE — use the full expression
- ORDER BY can use aliases (e.g., ORDER BY value DESC)
- Mix chart types: line/area for time trends, bar/column for category comparisons, pie/donut for proportions, table for detailed data
- Double-check every function call has the right argument count before outputting`

    console.log(`[Reports] AI dashboard prompt: ~${Math.ceil(prompt.length / 4)} tokens; agent knowledge ${knowledge ? `on (${knowledge.definitions.length} definitions, notes for ${knowledge.tables.size} tables)` : 'off'}`)

    // Helper: robustly extract JSON array from LLM text
    const extractVisuals = (raw) => {
      let content = typeof raw === 'string' ? raw : (raw?.content || raw)
      if (typeof content !== 'string') {
        if (Array.isArray(content)) return content
        // Handle json_object mode returning { visuals: [...] } or { dashboard: [...] }
        if (content && typeof content === 'object') {
          const vals = Object.values(content)
          const arrVal = vals.find(v => Array.isArray(v))
          if (arrVal && arrVal.length > 0) return arrVal
        }
        throw new Error('LLM response is not a string or array')
      }

      // Strip markdown fences, leading text, byte-order marks
      content = content.replace(/^\uFEFF/, '').replace(/```json\s*/gi, '').replace(/```\s*/gi, '').trim()

      // 1) Direct parse
      try {
        const parsed = JSON.parse(content)
        if (Array.isArray(parsed)) return parsed
        // json_object mode may return { visuals: [...] } or similar wrapper
        if (parsed && typeof parsed === 'object') {
          const vals = Object.values(parsed)
          const arrVal = vals.find(v => Array.isArray(v))
          if (arrVal && arrVal.length > 0) return arrVal
        }
      } catch { }

      // 2) Extract first JSON array [ ... ]
      const arrMatch = content.match(/\[[\s\S]*\]/)
      if (arrMatch) {
        try { return JSON.parse(arrMatch[0]) } catch { }
        // 3) Fix trailing commas before ] or }
        const fixed = arrMatch[0]
          .replace(/,\s*([\]}])/g, '$1')         // remove trailing commas
          .replace(/'/g, '"')                     // single -> double quotes (rare)
        try { return JSON.parse(fixed) } catch { }

        // 4) Try to fix truncated JSON by closing open brackets
        let truncated = arrMatch[0]
        // Count open/close braces and brackets
        const openBraces = (truncated.match(/\{/g) || []).length
        const closeBraces = (truncated.match(/\}/g) || []).length
        const openBrackets = (truncated.match(/\[/g) || []).length
        const closeBrackets = (truncated.match(/\]/g) || []).length
        // Remove any trailing partial object (after last complete })
        const lastBrace = truncated.lastIndexOf('}')
        if (lastBrace > 0) {
          truncated = truncated.substring(0, lastBrace + 1)
          // Close remaining open brackets
          truncated += ']'.repeat(Math.max(0, openBrackets - closeBrackets))
          truncated = truncated.replace(/,\s*([\]}])/g, '$1')
          try { return JSON.parse(truncated) } catch { }
        }
      }

      // 5) Try to find individual JSON objects and build the array
      const objPattern = /\{[^{}]*(?:\{[^{}]*\}[^{}]*)*\}/g
      const objs = content.match(objPattern)
      if (objs && objs.length > 0) {
        const parsed = []
        for (const obj of objs) {
          try { parsed.push(JSON.parse(obj.replace(/,\s*([\]}])/g, '$1'))) } catch { }
        }
        if (parsed.length > 0) return parsed
      }

      throw new Error('Could not extract JSON from LLM response')
    }

    // Retry loop for LLM call (up to 2 retries)
    let visuals = null
    let lastError = null
    let totalUsage = null
    const MAX_ATTEMPTS = 3

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      try {
        console.log(`[Reports] AI generation attempt ${attempt}/${MAX_ATTEMPTS} starting...`)
        const response = await llmProvider.chat([
          { role: 'system', content: 'You are a dashboard design expert. You MUST return ONLY a valid JSON array starting with [ and ending with ]. No markdown code fences. No explanation text before or after. No ```json blocks. Just raw JSON.' },
          { role: 'user', content: prompt }
          // reasoningEffort 'medium' caps the model's hidden "thinking" phase (the
          // uncapped default burned ~12k reasoning tokens / ~2 min → 120s proxy 502).
          // maxTokens 10000 fits the richer 8-12-visual JSON; with domain-trimmed
          // single-domain prompts (~16-19k) the total stays well under the fast
          // provider's context limit.
        ], { maxTokens: 10000, temperature: 0.3, reasoningEffort: 'medium' })

        // Track token usage
        const usage = response.usage || null
        if (usage && usage.total_tokens > 0) {
          totalUsage = usage
          const userId = String(req.user.id || req.user.username)
          safeRecordUsage(
            userId,
            `${FEATURES.AI_DASHBOARD}-${req.params.id}`,
            `${FEATURES.AI_DASHBOARD}-${Date.now()}`,
            usage,
            response.model || 'unknown'
          )
          console.log(`[Reports] AI dashboard generation tracked (attempt ${attempt})`)
        }

        // Parse response
        const rawContent = response.content || response
        const contentLen = typeof rawContent === 'string' ? rawContent.length : 'N/A'
        console.log(`[Reports] AI response length: ${contentLen} chars`)
        if (typeof rawContent === 'string' && rawContent.length < 200) {
          console.log(`[Reports] AI response (short): ${rawContent}`)
        } else if (typeof rawContent === 'string') {
          console.log(`[Reports] AI response preview: ${rawContent.substring(0, 200)}...`)
        }
        visuals = extractVisuals(rawContent)
        if (Array.isArray(visuals) && visuals.length > 0) {
          console.log(`[Reports] AI generation attempt ${attempt} succeeded: ${visuals.length} visuals parsed`)
          break // Success
        }
        throw new Error('Parsed result is not a non-empty array')
      } catch (err) {
        lastError = err
        // Extract the best error message (handle user-friendly error objects from llmProvider)
        const errMsg = err.userMessage || err.message || String(err)
        console.error(`[Reports] AI generation attempt ${attempt}/${MAX_ATTEMPTS} failed:`, errMsg)
        if (attempt < MAX_ATTEMPTS) {
          await new Promise(r => setTimeout(r, 1500 * attempt)) // Increasing backoff
        }
      }
    }

    if (!visuals || !Array.isArray(visuals) || visuals.length === 0) {
      // Return the most helpful error message
      const errMsg = lastError?.userMessage || lastError?.message || 'Unknown error'
      const suggestions = lastError?.suggestions || []
      console.error('[Reports] All AI generation attempts failed:', errMsg)
      return res.status(500).json({
        error: `AI generation failed: ${errMsg}`,
        suggestions
      })
    }

    // Validate SQL safety
    const safeVisuals = visuals.filter(v => {
      if (!v.sqlQuery) return false
      const upper = v.sqlQuery.toUpperCase()
      const dangerous = ['INSERT', 'UPDATE', 'DELETE', 'DROP', 'ALTER', 'CREATE', 'TRUNCATE', 'EXEC']
      if (dangerous.some(kw => upper.includes(kw))) return false
      // Outside what the user's role may read (admin and superadmin are not checked)
      return !reportSqlRefusalFor(req.user, v.sqlQuery)
    })

    // Optimize each visual's SQL the SAME way the chat path optimizes its queries:
    // rewrite the slow per-row FORMAT(... 'yyyy-MM') date bucketing into CLR-free
    // integer math (~15-40x faster, identical result). Pattern-based + guarded by
    // a schema-derived integer-column predicate, so it never alters output. Applied
    // BEFORE validation so the optimized query is what gets run and returned.
    const _intCols = new Set()
    for (const t of (schema.tables || [])) {
      for (const c of (t.columns || [])) {
        if (c?.name && /int/i.test(String(c.type || ''))) _intCols.add(String(c.name).toLowerCase())
      }
    }
    const isDateKeyColumn = (col) => _intCols.has(String(col).toLowerCase())
    for (const v of safeVisuals) {
      if (v && typeof v.sqlQuery === 'string') v.sqlQuery = optimizePeriodFormatting(v.sqlQuery, isDateKeyColumn)
    }

    // Validate each query by RUNNING it. This both catches syntax errors AND
    // gives us the real output columns — so we can derive fieldBindings that
    // actually match the data instead of trusting the LLM's (often wrong) ones.
    let validVisuals = safeVisuals
    try {
      const pool = await getDbPool()
      const validated = await Promise.all(safeVisuals.map(async (v) => {
        // Cap each validation query at the JS level. node-mssql's per-request
        // timeout isn't honored here and the pool's requestTimeout is 3 min, so a
        // heavy aggregate (a growth card's ROW_NUMBER over a big fact table, or a
        // full-history trend) would otherwise run ~40s and drag the whole
        // generation out. Race the query against a timer and cancel it if the
        // timer wins. A query that hits the cap is KEPT (slow != broken) with the
        // LLM's field bindings — only genuine SQL errors (bad column/syntax) drop.
        const VALIDATION_CAP_MS = 12000
        const req = pool.request()
        const qp = req.query(v.sqlQuery)
        qp.catch(() => {}) // swallow the late rejection after a cancel
        let timer = null
        try {
          const result = await Promise.race([
            qp,
            new Promise((_, reject) => {
              timer = setTimeout(() => {
                try { req.cancel() } catch {}
                reject(Object.assign(new Error('validation time cap'), { code: 'VALIDATION_CAP' }))
              }, VALIDATION_CAP_MS)
            })
          ])
          if (timer) clearTimeout(timer)
          const rows = Array.isArray(result.recordset) ? result.recordset : []
          let columns = []
          if (rows.length > 0) {
            columns = Object.keys(rows[0]).map(name => ({
              name, isNumeric: typeof rows[0][name] === 'number'
            }))
          } else if (result.recordset && result.recordset.columns) {
            // 0 rows — fall back to the driver's column metadata
            columns = Object.values(result.recordset.columns).map(c => ({
              name: c.name,
              isNumeric: /int|decimal|numeric|float|real|money|bit/i.test(
                (c.type && (c.type.name || c.type.declaration)) || String(c.type || '')
              )
            }))
          }
          const derived = deriveFieldBindings(columns, v.type)
          return { ...v, fieldBindings: derived || v.fieldBindings, valid: true }
        } catch (sqlErr) {
          if (timer) clearTimeout(timer)
          // Hit the time cap (or a driver timeout) → the query is just SLOW on this
          // data volume, not broken. KEEP the visual (with the LLM's bindings)
          // instead of dropping a real KPI/card — this is why the growth card was
          // vanishing. Only genuine SQL errors get dropped.
          const isCap = sqlErr.code === 'VALIDATION_CAP' || sqlErr.code === 'ETIMEOUT' || /timeout|cancel/i.test(sqlErr.message || '')
          if (isCap) {
            console.warn(`[Reports] AI query validation hit time cap for "${v.title}" — keeping it (slow query, not dropped)`)
            return { ...v, valid: true }
          }
          console.warn(`[Reports] AI query validation failed for "${v.title}": ${sqlErr.message}`)
          return { ...v, valid: false, sqlError: sqlErr.message }
        }
      }))
      validVisuals = validated.filter(v => v.valid)
      const invalidCount = validated.length - validVisuals.length
      if (invalidCount > 0) {
        console.log(`[Reports] AI generation: ${validVisuals.length} valid, ${invalidCount} invalid queries filtered out`)
      }
    } catch (poolErr) {
      console.error('[Reports] Could not validate AI queries (DB pool error):', poolErr.message)
      // Fall through with safety-only filtered visuals
    }

    // If all visuals were filtered out, return a helpful error
    if (validVisuals.length === 0 && safeVisuals.length > 0) {
      return res.status(500).json({
        error: `AI generated ${safeVisuals.length} visuals but all had SQL syntax errors. Please try again with a simpler description.`
      })
    }

    // Deterministic, gap-free 12-column layout — never trust the LLM's grid math.
    validVisuals = normalizeLayout(validVisuals)

    // The browser sees only the billed total, never the actual figures.
    res.json({ success: true, visuals: validVisuals, usage: toClientUsage(totalUsage) })
  } catch (error) {
    console.error('Error in AI generation:', error)
    const errMsg = error.userMessage || error.message || 'AI generation failed'
    res.status(500).json({ error: errMsg, details: error.message })
  }
})

// Extract the real table column that a SELECT alias maps to.
// e.g., "SELECT [CATEGORY_DESC] AS label" → { label: 'CATEGORY_DESC' }
function getAliasToColumnMap(sqlQuery) {
  const map = {}
  const pattern = /\[(\w+)\]\)?\s+AS\s+\[?(\w+)\]?/gi
  let m
  while ((m = pattern.exec(sqlQuery)) !== null) {
    map[m[2].toLowerCase()] = m[1]
  }
  return map
}

// ============================================================
// Apply runtime filters (slicer/cross-filter) to a query.
// Resolves aliases back to real columns via sourceQuery, then applies
// the filter when the target references the column OR uses the same table.
// ============================================================
function applyRuntimeFilters(sqlQuery, filters) {
  if (!filters || filters.length === 0) return sqlQuery

  const upperQuery = sqlQuery.toUpperCase()
  const directConditions = []

  for (const f of filters) {
    if (!f.columnName || !f.values || f.values.length === 0) continue

    const values = f.values.map(v => {
      let str = String(v).replace(/'/g, "''")
      // Normalize ISO dates: '2025-01-05T00:00:00.000Z' → '2025-01-05'
      if (/^\d{4}-\d{2}-\d{2}T/.test(str)) str = str.slice(0, 10)
      return `N'${str}'`
    }).join(', ')

    // Resolve alias → real column via sourceQuery (e.g., 'label' → 'CATEGORY_DESC')
    // If f.columnName is already a real column (e.g., 'DATEKEY'), this is a no-op.
    let realCol = f.columnName
    if (f.sourceQuery) {
      const sourceMap = getAliasToColumnMap(f.sourceQuery)
      realCol = sourceMap[f.columnName.toLowerCase()] || f.columnName
    }

    const escapedCol = realCol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    // Match column with optional brackets: [Order_Date] OR Order_Date (word-boundary)
    const colPattern = new RegExp(`(?:\\[${escapedCol}\\]|\\b${escapedCol}\\b)`, 'i')
    // Match table with optional brackets, as a whole word
    const escapedTable = (f.tableName || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const tablePattern = escapedTable ? new RegExp(`(?:\\[${escapedTable}\\]|\\b${escapedTable}\\b)`, 'i') : null
    const tableInTarget = tablePattern && tablePattern.test(sqlQuery)

    if (colPattern.test(sqlQuery) || tableInTarget) {
      directConditions.push(`[${realCol}] IN (${values})`)
    }
  }

  // Strip trailing semicolons — they break WHERE/AND injection
  let result = sqlQuery.replace(/;\s*$/, '')

  if (directConditions.length > 0) {
    const filterClause = directConditions.join(' AND ')
    const upperResult = result.toUpperCase()
    const groupByIndex = upperResult.indexOf('GROUP BY')
    const orderByIndex = upperResult.indexOf('ORDER BY')
    const optionIndex = upperResult.lastIndexOf('OPTION')
    const whereIndex = upperResult.lastIndexOf('WHERE')

    // Earliest tail clause (GROUP BY / ORDER BY / OPTION) marks where the
    // injected filter must end — anything after this is post-WHERE syntax.
    const tailCandidates = [groupByIndex, orderByIndex, optionIndex].filter(i => i !== -1)
    const tailIndex = tailCandidates.length > 0 ? Math.min(...tailCandidates) : result.length

    if (whereIndex === -1 || whereIndex > tailIndex) {
      result = result.substring(0, tailIndex) + ` WHERE ${filterClause} ` + result.substring(tailIndex)
    } else {
      result = result.substring(0, tailIndex) + ` AND ${filterClause} ` + result.substring(tailIndex)
    }
  }

  return result
}

export default router
