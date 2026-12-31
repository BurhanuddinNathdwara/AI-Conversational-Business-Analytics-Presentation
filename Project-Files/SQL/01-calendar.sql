/* =====================================================================
   BusinessAnalytics business DB  --  step 1 of 5: database + shared calendar (EGYPT)
   ---------------------------------------------------------------------
   Run in SSMS. Creates the business DB if it is missing
   and the shared calendar DIM_CALENDAR (1 Jan 2024 to 31 Dec of the
   current year). The four domain scripts (02..05) read the working days,
   holidays and the USD/EGP rate from this table, so run this one FIRST.

   Re-runnable: drops and rebuilds DIM_CALENDAR only.
   All data is synthetic, for demos only.
   ===================================================================== */

IF DB_ID(N'BusinessAnalytics') IS NULL
  CREATE DATABASE [BusinessAnalytics];
GO
USE [BusinessAnalytics];
GO
-- Stop unless this window really is in BusinessAnalytics (for example when the database
-- could not be created). Without this the script would run in whatever
-- database the window was pointing at. NOEXEC stays on for every later batch.
IF DB_NAME() <> N'BusinessAnalytics'
BEGIN
  RAISERROR(N'Not in database BusinessAnalytics - stopping. Nothing was changed.', 16, 1);
  SET NOEXEC ON;
END
GO
-- Temp tables left by an earlier script in this window would be bound with their old columns.
IF OBJECT_ID('tempdb..#n') IS NOT NULL DROP TABLE #n;
IF OBJECT_ID('tempdb..#v') IS NOT NULL DROP TABLE #v;
IF OBJECT_ID('tempdb..#v2') IS NOT NULL DROP TABLE #v2;
IF OBJECT_ID('tempdb..#pw') IS NOT NULL DROP TABLE #pw;
IF OBJECT_ID('tempdb..#sl') IS NOT NULL DROP TABLE #sl;
IF OBJECT_ID('tempdb..#sl2') IS NOT NULL DROP TABLE #sl2;
IF OBJECT_ID('tempdb..#wk') IS NOT NULL DROP TABLE #wk;
IF OBJECT_ID('tempdb..#snap') IS NOT NULL DROP TABLE #snap;
IF OBJECT_ID('tempdb..#pa') IS NOT NULL DROP TABLE #pa;
IF OBJECT_ID('tempdb..#cal') IS NOT NULL DROP TABLE #cal;
IF OBJECT_ID('tempdb..#cw') IS NOT NULL DROP TABLE #cw;
IF OBJECT_ID('tempdb..#ol') IS NOT NULL DROP TABLE #ol;
IF OBJECT_ID('tempdb..#o') IS NOT NULL DROP TABLE #o;
IF OBJECT_ID('tempdb..#up') IS NOT NULL DROP TABLE #up;
IF OBJECT_ID('tempdb..#pr') IS NOT NULL DROP TABLE #pr;
IF OBJECT_ID('tempdb..#q') IS NOT NULL DROP TABLE #q;
IF OBJECT_ID('tempdb..#mw') IS NOT NULL DROP TABLE #mw;
IF OBJECT_ID('tempdb..#sm') IS NOT NULL DROP TABLE #sm;
IF OBJECT_ID('tempdb..#po') IS NOT NULL DROP TABLE #po;
IF OBJECT_ID('tempdb..#inv') IS NOT NULL DROP TABLE #inv;
IF OBJECT_ID('tempdb..#sa') IS NOT NULL DROP TABLE #sa;
IF OBJECT_ID('tempdb..#en') IS NOT NULL DROP TABLE #en;
IF OBJECT_ID('tempdb..#en2') IS NOT NULL DROP TABLE #en2;
IF OBJECT_ID('tempdb..#day') IS NOT NULL DROP TABLE #day;
IF OBJECT_ID('tempdb..#rd') IS NOT NULL DROP TABLE #rd;
IF OBJECT_ID('tempdb..#repday') IS NOT NULL DROP TABLE #repday;
IF OBJECT_ID('tempdb..#c') IS NOT NULL DROP TABLE #c;
IF OBJECT_ID('tempdb..#bw') IS NOT NULL DROP TABLE #bw;
IF OBJECT_ID('tempdb..#b') IS NOT NULL DROP TABLE #b;
IF OBJECT_ID('tempdb..#rt') IS NOT NULL DROP TABLE #rt;
IF OBJECT_ID('tempdb..#t') IS NOT NULL DROP TABLE #t;
IF OBJECT_ID('tempdb..#t2') IS NOT NULL DROP TABLE #t2;
IF OBJECT_ID('tempdb..#dd') IS NOT NULL DROP TABLE #dd;
IF OBJECT_ID('tempdb..#pd') IS NOT NULL DROP TABLE #pd;
IF OBJECT_ID('tempdb..#pd2') IS NOT NULL DROP TABLE #pd2;
GO
SET NOCOUNT ON;

IF OBJECT_ID(N'dbo.DIM_CALENDAR') IS NOT NULL DROP TABLE dbo.DIM_CALENDAR;

CREATE TABLE dbo.DIM_CALENDAR (
  CalendarDate   DATE         NOT NULL PRIMARY KEY,
  DateKey        INT          NOT NULL,   -- 20240131
  [Year]         INT          NOT NULL,
  QuarterNo      TINYINT      NOT NULL,
  QuarterName    VARCHAR(7)   NOT NULL,   -- 2024-Q1
  MonthNo        TINYINT      NOT NULL,
  [MonthName]    VARCHAR(10)  NOT NULL,
  YearMonth      CHAR(7)      NOT NULL,   -- 2024-01
  MonthStart     DATE         NOT NULL,
  WeekdayNo      TINYINT      NOT NULL,   -- 1 = Monday ... 5 = Friday ... 7 = Sunday
  WeekdayName    VARCHAR(10)  NOT NULL,
  IsWorkingDay   BIT          NOT NULL,   -- 0 on Fridays and Egyptian public holidays
  HolidayName    NVARCHAR(50) NULL,
  FiscalYear     VARCHAR(9)   NOT NULL,   -- FY2025 (January to December)
  FiscalMonthNo  TINYINT      NOT NULL,   -- January = 1 ... December = 12
  UsdEgpRate     DECIMAL(10,4) NOT NULL   -- USD to EGP on that day
);

-- Egyptian public holidays (Islamic holiday dates are approximate).
DECLARE @hol TABLE (d DATE PRIMARY KEY, nm NVARCHAR(50));
INSERT @hol VALUES
 ('2024-01-07',N'Coptic Christmas'),('2024-01-25',N'Revolution Day (25 January)'),
 ('2024-04-10',N'Eid al-Fitr'),('2024-04-11',N'Eid al-Fitr'),('2024-04-12',N'Eid al-Fitr'),
 ('2024-04-25',N'Sinai Liberation Day'),('2024-05-01',N'Labour Day'),('2024-05-06',N'Sham El-Nessim'),
 ('2024-06-15',N'Arafat Day'),('2024-06-16',N'Eid al-Adha'),('2024-06-17',N'Eid al-Adha'),('2024-06-18',N'Eid al-Adha'),
 ('2024-06-30',N'June 30 Revolution'),('2024-07-07',N'Islamic New Year'),('2024-07-23',N'Revolution Day (23 July)'),
 ('2024-09-15',N'Prophet''s Birthday'),('2024-10-06',N'Armed Forces Day'),
 ('2025-01-07',N'Coptic Christmas'),('2025-01-25',N'Revolution Day (25 January)'),
 ('2025-03-30',N'Eid al-Fitr'),('2025-03-31',N'Eid al-Fitr'),('2025-04-01',N'Eid al-Fitr'),
 ('2025-04-21',N'Sham El-Nessim'),('2025-04-25',N'Sinai Liberation Day'),('2025-05-01',N'Labour Day'),
 ('2025-06-05',N'Arafat Day'),('2025-06-06',N'Eid al-Adha'),('2025-06-07',N'Eid al-Adha'),('2025-06-08',N'Eid al-Adha'),
 ('2025-06-26',N'Islamic New Year'),('2025-06-30',N'June 30 Revolution'),('2025-07-23',N'Revolution Day (23 July)'),
 ('2025-09-04',N'Prophet''s Birthday'),('2025-10-06',N'Armed Forces Day'),
 ('2026-01-07',N'Coptic Christmas'),('2026-01-25',N'Revolution Day (25 January)'),
 ('2026-03-20',N'Eid al-Fitr'),('2026-03-21',N'Eid al-Fitr'),('2026-03-22',N'Eid al-Fitr'),
 ('2026-04-13',N'Sham El-Nessim'),('2026-04-25',N'Sinai Liberation Day'),('2026-05-01',N'Labour Day'),
 ('2026-05-26',N'Arafat Day'),('2026-05-27',N'Eid al-Adha'),('2026-05-28',N'Eid al-Adha'),('2026-05-29',N'Eid al-Adha'),
 ('2026-06-16',N'Islamic New Year'),('2026-06-30',N'June 30 Revolution'),('2026-07-23',N'Revolution Day (23 July)'),
 ('2026-08-25',N'Prophet''s Birthday'),('2026-10-06',N'Armed Forces Day');

DECLARE @Start DATE = '2024-01-01';
DECLARE @DimEnd DATE = DATEFROMPARTS(YEAR(GETDATE()), 12, 31);

;WITH n AS (
  SELECT TOP (DATEDIFF(DAY, @Start, @DimEnd) + 1)
         CAST(ROW_NUMBER() OVER (ORDER BY (SELECT NULL)) - 1 AS INT) AS i
  FROM sys.all_columns a CROSS JOIN sys.all_columns b
)
INSERT dbo.DIM_CALENDAR
SELECT x.d,
       YEAR(x.d) * 10000 + MONTH(x.d) * 100 + DAY(x.d),
       YEAR(x.d),
       DATEPART(QUARTER, x.d),
       CONCAT(YEAR(x.d), '-Q', DATEPART(QUARTER, x.d)),
       MONTH(x.d),
       CHOOSE(MONTH(x.d), 'January','February','March','April','May','June','July',
                          'August','September','October','November','December'),
       CONVERT(CHAR(7), x.d, 120),
       DATEFROMPARTS(YEAR(x.d), MONTH(x.d), 1),
       x.wd,
       CHOOSE(x.wd, 'Monday','Tuesday','Wednesday','Thursday','Friday','Saturday','Sunday'),
       CASE WHEN x.wd = 5 OR h.d IS NOT NULL THEN 0 ELSE 1 END,   -- Friday off
       h.nm,
       CONCAT('FY', YEAR(x.d)),                                   -- fiscal year = calendar year
       MONTH(x.d),
       -- EGP floated on 6 March 2024: about 30.9 before, about 47-51 after
       CAST(CASE WHEN x.d < '2024-03-06'
                 THEN 30.90 + 0.02 * SIN(DATEDIFF(DAY, @Start, x.d) / 5.0)
                 ELSE 47.20 + 0.09 * DATEDIFF(MONTH, '2024-03-01', x.d)
                            + 0.80 * SIN(DATEDIFF(DAY, @Start, x.d) / 23.0)
                            + 0.25 * SIN(DATEDIFF(DAY, @Start, x.d) / 5.0) END AS DECIMAL(10,4))
FROM n
CROSS APPLY (SELECT DATEADD(DAY, n.i, @Start) AS d) d0
CROSS APPLY (SELECT d0.d AS d, DATEDIFF(DAY, '19000101', d0.d) % 7 + 1 AS wd) x
LEFT JOIN @hol h ON h.d = x.d;

SELECT MIN(CalendarDate) AS FirstDay, MAX(CalendarDate) AS LastDay,
       SUM(CAST(IsWorkingDay AS INT)) AS WorkingDays
FROM dbo.DIM_CALENDAR;
GO
