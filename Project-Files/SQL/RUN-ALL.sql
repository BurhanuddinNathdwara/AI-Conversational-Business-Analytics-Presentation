/* BusinessAnalytics business DB - ALL FIVE scripts in one, EGYPT data (01 calendar, 02 FMCG, 03 textile, 04 pharma, 05 cement).
   Run in SSMS with one Execute. Takes several minutes. Re-runnable (rebuilds every demo table).
   Every part stops by itself (SET NOEXEC ON) if the window is not in BusinessAnalytics. */
SET NOEXEC OFF;
GO

PRINT N'===== 01-calendar.sql ====='
GO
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


PRINT N'===== 02-fmcg-nova-foods.sql ====='
GO
/* =====================================================================
   BusinessAnalytics business DB  --  step 2 of 5: FMCG domain (Nova Foods, EGYPT)
   ---------------------------------------------------------------------
   Synthetic FMCG distribution data, 1 Jan 2024 to today:
     company -> distributor (PRIMARY sales, weekly)
     distributor -> shop    (SECONDARY sales, one invoice per productive call)
     DSR route visits (scheduled / visited / productive), distributor stock
     (month end), monthly primary targets per distributor and brand.

   Run AFTER 01-calendar.sql. Re-runnable: drops and rebuilds
   every FMCG_* table and VW_FMCG_* view, nothing else.
   Takes a few minutes (about 0.7M visits, 1.5M+ secondary lines).
   ===================================================================== */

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
-- Old FMCG_* tables are dropped in their own batch first: the main batch below is
-- compiled before it runs, and an old table with old column names fails that compile.
DECLARE @drop0 NVARCHAR(MAX) = N'';
SELECT @drop0 += N'DROP VIEW dbo.' + QUOTENAME(name) + N';' FROM sys.views WHERE name LIKE N'VW[_]FMCG[_]%';
SELECT @drop0 += N'DROP TABLE dbo.' + QUOTENAME(name) + N';' FROM sys.tables WHERE name LIKE N'FMCG[_]%';
EXEC sp_executesql @drop0;
GO
SET NOCOUNT ON;

IF OBJECT_ID(N'dbo.DIM_CALENDAR') IS NULL
BEGIN
  RAISERROR(N'DIM_CALENDAR is missing - run 01-calendar.sql first.', 16, 1);
  RETURN;
END

DECLARE @drop NVARCHAR(MAX) = N'';
SELECT @drop += N'DROP VIEW dbo.' + QUOTENAME(name) + N';' FROM sys.views WHERE name LIKE N'VW[_]FMCG[_]%';
SELECT @drop += N'DROP TABLE dbo.' + QUOTENAME(name) + N';' FROM sys.tables WHERE name LIKE N'FMCG[_]%';
EXEC sp_executesql @drop;

DECLARE @Start DATE = '2024-01-01';
DECLARE @End   DATE = CAST(GETDATE() AS DATE);
DECLARE @CurMonth DATE = DATEFROMPARTS(YEAR(@End), MONTH(@End), 1);

IF OBJECT_ID('tempdb..#n') IS NOT NULL DROP TABLE #n;
SELECT TOP (20000) CAST(ROW_NUMBER() OVER (ORDER BY (SELECT NULL)) - 1 AS INT) AS n
INTO #n FROM sys.all_columns a CROSS JOIN sys.all_columns b;
CREATE UNIQUE CLUSTERED INDEX ix_n ON #n(n);

/* ---------------------------------------------------------------- dims */
CREATE TABLE dbo.FMCG_DIM_PRODUCT (
  ProductId               INT           NOT NULL PRIMARY KEY,
  SKUCode                 VARCHAR(10)   NOT NULL,
  SKUName                 NVARCHAR(80)  NOT NULL,
  Brand                   NVARCHAR(40)  NOT NULL,
  Category                NVARCHAR(30)  NOT NULL,
  PackSize                NVARCHAR(30)  NOT NULL,
  UnitsPerCarton          INT           NOT NULL,
  TradePricePerCartonEGP  DECIMAL(12,2) NOT NULL,  -- company price to distributor, Jan 2024 list
  RetailPricePerUnitEGP   DECIMAL(10,2) NOT NULL,  -- consumer price, Jan 2024 list
  LaunchDate              DATE          NOT NULL,
  SalesWeight             INT           NOT NULL
);
INSERT dbo.FMCG_DIM_PRODUCT VALUES
 ( 1,'NF-BS01',N'Crunchy Bites Small Pack',  N'Crunchy Bites',N'Biscuits',     N'EGP 5 pack',         48,  206,  5,'2018-01-01',9),
 ( 2,'NF-BS02',N'Crunchy Bites Medium Pack', N'Crunchy Bites',N'Biscuits',     N'EGP 10 pack',        24,  206, 10,'2018-01-01',6),
 ( 3,'NF-BS03',N'Crunchy Bites Family Pack', N'Crunchy Bites',N'Biscuits',     N'EGP 35 pack',        12,  361, 35,'2018-01-01',3),
 ( 4,'NF-BS04',N'Nova Marie Snack Pack',     N'Nova Marie',   N'Biscuits',     N'EGP 5 pack',         48,  206,  5,'2018-01-01',6),
 ( 5,'NF-BS05',N'Nova Marie Family Pack',    N'Nova Marie',   N'Biscuits',     N'EGP 25 pack',        12,  258, 25,'2018-01-01',3),
 ( 6,'NF-BS06',N'Choco Lava Cookies Small',  N'Choco Lava',   N'Biscuits',     N'EGP 7 pack',         48,  289,  7,'2019-01-01',7),
 ( 7,'NF-BS07',N'Choco Lava Cookies Box',    N'Choco Lava',   N'Biscuits',     N'EGP 45 box',         12,  464, 45,'2024-09-01',2),
 ( 8,'NF-CF01',N'Fizzy Pops Lollipop Jar',   N'Fizzy Pops',   N'Confectionery',N'Jar of 50',          12,  774, 75,'2018-01-01',4),
 ( 9,'NF-CF02',N'Toffeeto Milk Toffee Pouch',N'Toffeeto',     N'Confectionery',N'Pouch of 100',       20, 1032, 60,'2018-01-01',4),
 (10,'NF-CF03',N'Toffeeto Eclair Pouch',     N'Toffeeto',     N'Confectionery',N'Pouch of 100',       20, 1204, 70,'2018-01-01',3),
 (11,'NF-CF04',N'Bubblo Bubble Gum Box',     N'Bubblo',       N'Confectionery',N'Box of 100',         24, 1032, 50,'2018-01-01',3),
 (12,'NF-SN01',N'Zesty Chips Cheese',        N'Zesty Chips',  N'Snacks',       N'EGP 5 pack',         48,  206,  5,'2018-01-01',7),
 (13,'NF-SN02',N'Zesty Chips Salted',        N'Zesty Chips',  N'Snacks',       N'EGP 5 pack',         48,  206,  5,'2018-01-01',5),
 (14,'NF-SN03',N'Zesty Chips Family Pack',   N'Zesty Chips',  N'Snacks',       N'EGP 20 pack',        24,  413, 20,'2018-01-01',3),
 (15,'NF-SN04',N'Crispo Mixed Nuts 150g',    N'Crispo',       N'Snacks',       N'150g',               30, 1161, 45,'2018-01-01',3),
 (16,'NF-SN05',N'Crispo Roasted Seeds 150g', N'Crispo',       N'Snacks',       N'150g',               30,  903, 35,'2018-01-01',2),
 (17,'NF-BV01',N'FreshSip Mango 200ml',      N'FreshSip',     N'Beverages',    N'200ml',              24,  206, 10,'2018-01-01',8),
 (18,'NF-BV02',N'FreshSip Guava 200ml',      N'FreshSip',     N'Beverages',    N'200ml',              24,  206, 10,'2018-01-01',5),
 (19,'NF-BV03',N'FreshSip Mango 1 Litre',    N'FreshSip',     N'Beverages',    N'1 litre',            12,  413, 40,'2018-01-01',3),
 (20,'NF-BV04',N'FreshSip Orange 1 Litre',   N'FreshSip',     N'Beverages',    N'1 litre',            12,  413, 40,'2018-01-01',2),
 (21,'NF-TE01',N'Golden Leaf Tea 40g',       N'Golden Leaf',  N'Tea',          N'40g pack',           48,  619, 15,'2018-01-01',4),
 (22,'NF-TE02',N'Golden Leaf Tea 250g',      N'Golden Leaf',  N'Tea',          N'250g pack',          24, 1754, 85,'2018-01-01',4),
 (23,'NF-TE03',N'Golden Leaf Tea Bags 100s', N'Golden Leaf',  N'Tea',          N'Box of 100 bags',    12, 1238,120,'2018-01-01',2),
 (24,'NF-SC01',N'Tangy Ketchup 340g',        N'Tangy',        N'Sauces',       N'340g bottle',        24,  619, 30,'2018-01-01',3),
 (25,'NF-SC02',N'Tangy Ketchup Sachets',     N'Tangy',        N'Sauces',       N'Box of 100 sachets', 10,  645, 75,'2018-01-01',2),
 (26,'NF-SC03',N'Tangy Chilli Ketchup 340g', N'Tangy',        N'Sauces',       N'340g bottle',        24,  660, 32,'2025-03-01',2);

CREATE TABLE dbo.FMCG_DIM_DISTRIBUTOR (
  DistributorId    INT          NOT NULL PRIMARY KEY,
  DistributorCode  VARCHAR(10)  NOT NULL,
  DistributorName  NVARCHAR(60) NOT NULL,
  City             NVARCHAR(40) NOT NULL,
  Region           NVARCHAR(40) NOT NULL,
  Zone             NVARCHAR(10) NOT NULL,   -- North / South
  StartDate        DATE         NOT NULL
);
INSERT dbo.FMCG_DIM_DISTRIBUTOR VALUES
 ( 1,'D-CAI01',N'Nasr City Distribution Co.',  N'Cairo',     N'Greater Cairo', N'North','2019-01-01'),
 ( 2,'D-CAI02',N'Maadi Trading House',         N'Cairo',     N'Greater Cairo', N'North','2019-01-01'),
 ( 3,'D-GIZ01',N'Giza Food Distributors',      N'Giza',      N'Greater Cairo', N'North','2019-01-01'),
 ( 4,'D-ALX01',N'Alexandria Sales Company',    N'Alexandria',N'Alexandria',    N'North','2019-01-01'),
 ( 5,'D-TNT01',N'Tanta Delta Distribution',    N'Tanta',     N'Delta',         N'North','2020-01-01'),
 ( 6,'D-MAN01',N'Mansoura Trading Co.',        N'Mansoura',  N'Delta',         N'North','2019-01-01'),
 ( 7,'D-ZAG01',N'Zagazig Distributors',        N'Zagazig',   N'Delta',         N'North','2020-01-01'),
 ( 8,'D-ISM01',N'Canal Distribution Ismailia', N'Ismailia',  N'Canal',         N'North','2019-01-01'),
 ( 9,'D-SUZ01',N'Suez Trading Agency',         N'Suez',      N'Canal',         N'North','2024-07-01'),
 (10,'D-MIN01',N'Minya Sales Corporation',     N'Minya',     N'Upper Egypt',   N'South','2020-01-01'),
 (11,'D-AST01',N'Assiut Distribution Network', N'Assiut',    N'Upper Egypt',   N'South','2019-01-01'),
 (12,'D-SHG01',N'Sohag and Qena Traders',      N'Sohag',     N'Upper Egypt',   N'South','2021-01-01');

-- 3 DSRs (order bookers) per distributor.
CREATE TABLE dbo.FMCG_DIM_DSR (
  DSRId          INT          NOT NULL PRIMARY KEY,
  DSRCode        VARCHAR(10)  NOT NULL,
  DSRName        NVARCHAR(60) NOT NULL,
  DistributorId  INT          NOT NULL,
  JoinDate       DATE         NOT NULL
);
INSERT dbo.FMCG_DIM_DSR
SELECT n + 1,
       CONCAT('DSR-', RIGHT(CONCAT('000', n + 1), 3)),
       CONCAT(CHOOSE(1 + n % 12, N'Ahmed',N'Mohamed',N'Mahmoud',N'Mostafa',N'Youssef',N'Omar',N'Karim',N'Hassan',N'Tarek',N'Amr',N'Khaled',N'Islam'),
              N' ',
              CHOOSE(1 + (n / 12) % 6, N'Abdelrahman',N'Ibrahim',N'El-Sayed',N'Fathy',N'Mansour',N'Salem')),
       n / 3 + 1,
       DATEADD(DAY, (n * 37) % 900, '2020-01-01')
FROM #n WHERE n < 36;

-- 132 shops per DSR: 22 on each route day, Monday to Saturday.
CREATE TABLE dbo.FMCG_DIM_OUTLET (
  OutletId       INT          NOT NULL PRIMARY KEY,
  OutletCode     VARCHAR(12)  NOT NULL,
  OutletName     NVARCHAR(80) NOT NULL,
  Channel        NVARCHAR(30) NOT NULL,
  DistributorId  INT          NOT NULL,
  DSRId          INT          NOT NULL,
  RouteDay       TINYINT      NOT NULL,   -- WeekdayNo of the route day: Saturday (6) to Thursday (4), never Friday (5)
  RouteDayName   VARCHAR(10)  NOT NULL,
  City           NVARCHAR(40) NOT NULL,
  ActiveFrom     DATE         NOT NULL
);
INSERT dbo.FMCG_DIM_OUTLET
SELECT x.n + 1,
       CONCAT('OUT-', RIGHT(CONCAT('00000', x.n + 1), 5)),
       CONCAT(CHOOSE(1 + (x.n * 13) % 20, N'El Nour',N'El Salam',N'El Amal',N'El Hayah',N'Bab El Kheir',N'El Rahma',N'Masr',
                     N'El Baraka',N'El Shams',N'El Tawheed',N'El Nasr',N'El Sharq',N'El Gomhoreya',N'El Wady',N'Ahl El Kheir',N'Abu Ali',N'El Hagg Mahmoud',
                     N'El Fath',N'Nile',N'Sinai'),
              N' ',
              CASE x.ch WHEN N'Grocery (Bakala)' THEN N'Grocery' WHEN N'Mini Market' THEN N'Mini Market'
                        WHEN N'Kiosk' THEN N'Kiosk' WHEN N'Bakery' THEN N'Bakery'
                        WHEN N'Wholesale' THEN N'Wholesale' ELSE N'Hypermarket' END,
              N' ', x.n + 1),
       x.ch,
       x.dsr / 3 + 1,
       x.dsr + 1,
       CHOOSE(x.rd, 6, 7, 1, 2, 3, 4),   -- route days Saturday to Thursday
       CHOOSE(x.rd, 'Saturday','Sunday','Monday','Tuesday','Wednesday','Thursday'),
       d.City,
       CASE WHEN x.n % 25 = 0 THEN DATEADD(DAY, (x.n * 7) % 700, '2024-03-01') ELSE '2022-01-01' END
FROM (
  SELECT n, n / 132 AS dsr, (n % 132) / 22 + 1 AS rd,
         CASE WHEN (n * 7) % 20 < 11 THEN N'Grocery (Bakala)'
              WHEN (n * 7) % 20 < 15 THEN N'Mini Market'
              WHEN (n * 7) % 20 < 17 THEN N'Kiosk'
              WHEN (n * 7) % 20 < 18 THEN N'Bakery'
              WHEN (n * 7) % 20 < 19 THEN N'Wholesale'
              ELSE N'Modern Trade' END AS ch
  FROM #n WHERE n < 36 * 132
) x
JOIN dbo.FMCG_DIM_DISTRIBUTOR d ON d.DistributorId = x.dsr / 3 + 1;

/* ---------------------------------------------------------- DSR visits */
-- Every working day each DSR is scheduled on that day's route.
IF OBJECT_ID('tempdb..#v') IS NOT NULL DROP TABLE #v;
SELECT c.CalendarDate AS VisitDate, c.MonthNo, DATEDIFF(MONTH, @Start, c.CalendarDate) AS mi,
       o.OutletId, o.DSRId, o.DistributorId, o.Channel,
       CAST(ABS(CHECKSUM(NEWID()) % 1000000) AS FLOAT) / 1000000.0 AS r1,
       CAST(ABS(CHECKSUM(NEWID()) % 1000000) AS FLOAT) / 1000000.0 AS r2,
       CAST(ABS(CHECKSUM(NEWID()) % 1000000) AS FLOAT) / 1000000.0 AS r3
INTO #v
FROM dbo.DIM_CALENDAR c
JOIN dbo.FMCG_DIM_OUTLET o      ON o.RouteDay = c.WeekdayNo AND c.CalendarDate >= o.ActiveFrom
JOIN dbo.FMCG_DIM_DISTRIBUTOR d ON d.DistributorId = o.DistributorId AND c.CalendarDate >= d.StartDate
WHERE c.CalendarDate BETWEEN @Start AND @End AND c.IsWorkingDay = 1;

IF OBJECT_ID('tempdb..#v2') IS NOT NULL DROP TABLE #v2;
SELECT v.*,
       CASE WHEN v.r1 < 0.93 THEN 1 ELSE 0 END AS IsVisited,
       CASE WHEN v.r1 < 0.93 AND v.r2 < (0.60 + 0.07 * v.mi / 36.0
              + 0.5 * (CHOOSE(v.MonthNo, 0.95,0.95,1.05,1.00,1.05,1.12,1.10,1.05,1.00,0.98,0.95,1.00) - 1)
              + CASE v.Channel WHEN N'Wholesale' THEN 0.10 WHEN N'Modern Trade' THEN 0.15 WHEN N'Kiosk' THEN -0.10 ELSE 0 END)
            THEN 1 ELSE 0 END AS IsProductive
INTO #v2 FROM #v v;

CREATE TABLE dbo.FMCG_FACT_DSR_VISITS (
  VisitId        INT IDENTITY(1,1) PRIMARY KEY,
  VisitDate      DATE        NOT NULL,
  DistributorId  INT         NOT NULL,
  DSRId          INT         NOT NULL,
  OutletId       INT         NOT NULL,
  IsScheduled    BIT         NOT NULL,   -- always 1: the shop was on that day's route
  IsVisited      BIT         NOT NULL,
  IsProductive   BIT         NOT NULL,   -- an order (invoice) was taken
  InvoiceNo      VARCHAR(20) NULL
);
INSERT dbo.FMCG_FACT_DSR_VISITS (VisitDate, DistributorId, DSRId, OutletId, IsScheduled, IsVisited, IsProductive, InvoiceNo)
SELECT VisitDate, DistributorId, DSRId, OutletId, 1, IsVisited, IsProductive,
       CASE WHEN IsProductive = 1 THEN CONCAT('SI', CONVERT(CHAR(6), VisitDate, 12), RIGHT(CONCAT('0000', OutletId), 5)) END
FROM #v2;

/* ----------------------------------------------------- secondary sales */
-- Product mix per calendar month (juices up in summer, tea up in winter).
IF OBJECT_ID('tempdb..#pw') IS NOT NULL DROP TABLE #pw;
SELECT m.MonthNo, p.ProductId,
       SUM(w.w) OVER (PARTITION BY m.MonthNo ORDER BY p.ProductId ROWS UNBOUNDED PRECEDING) - w.w AS cLo,
       SUM(w.w) OVER (PARTITION BY m.MonthNo ORDER BY p.ProductId ROWS UNBOUNDED PRECEDING) AS cHi,
       SUM(w.w) OVER (PARTITION BY m.MonthNo) AS tot
INTO #pw
FROM (SELECT n + 1 AS MonthNo FROM #n WHERE n < 12) m
CROSS JOIN dbo.FMCG_DIM_PRODUCT p
CROSS APPLY (SELECT CAST(ROUND(p.SalesWeight * 10 *
       CASE WHEN p.Category = N'Beverages' AND m.MonthNo IN (5,6,7,8)   THEN 1.6
            WHEN p.Category = N'Beverages' AND m.MonthNo IN (12,1,2)    THEN 0.6
            WHEN p.Category = N'Tea'       AND m.MonthNo IN (11,12,1,2) THEN 1.4
            WHEN p.Category = N'Tea'       AND m.MonthNo IN (6,7,8)     THEN 0.8
            ELSE 1.0 END, 0) AS INT) AS w) w;

IF OBJECT_ID('tempdb..#sl') IS NOT NULL DROP TABLE #sl;
SELECT v.VisitDate, v.MonthNo, v.OutletId, v.DSRId, v.DistributorId, v.Channel, n.n AS LineIdx,
       CAST(ABS(CHECKSUM(NEWID()) % 1000000) AS FLOAT) / 1000000.0 AS rp,
       CAST(ABS(CHECKSUM(NEWID()) % 1000000) AS FLOAT) / 1000000.0 AS rq,
       CAST(ABS(CHECKSUM(NEWID()) % 1000000) AS FLOAT) / 1000000.0 AS rd
INTO #sl
FROM #v2 v
JOIN #n n ON n.n < 1 + FLOOR(POWER(v.r3, 1.25) * 6.99 * (0.9 + 0.15 * v.mi / 36.0))
                 + CASE WHEN v.Channel IN (N'Wholesale', N'Modern Trade') THEN 2 ELSE 0 END
WHERE v.IsProductive = 1;

IF OBJECT_ID('tempdb..#sl2') IS NOT NULL DROP TABLE #sl2;
SELECT s.*,
       -- a SKU not launched yet on that day is replaced by its older sibling
       CASE WHEN p0.LaunchDate > s.VisitDate THEN p0.ProductId - 1 ELSE p0.ProductId END AS ProductId
INTO #sl2
FROM #sl s
JOIN #pw pw ON pw.MonthNo = s.MonthNo
           AND FLOOR(s.rp * pw.tot) >= pw.cLo AND FLOOR(s.rp * pw.tot) < pw.cHi
JOIN dbo.FMCG_DIM_PRODUCT p0 ON p0.ProductId = pw.ProductId;

CREATE TABLE dbo.FMCG_FACT_SECONDARY_SALES (
  SecondaryLineId  INT IDENTITY(1,1) PRIMARY KEY,
  InvoiceNo        VARCHAR(20)   NOT NULL,   -- one invoice = one productive call
  InvoiceDate      DATE          NOT NULL,
  DistributorId    INT           NOT NULL,
  DSRId            INT           NOT NULL,
  OutletId         INT           NOT NULL,
  ProductId        INT           NOT NULL,
  Units            INT           NOT NULL,
  Cartons          DECIMAL(12,3) NOT NULL,
  GrossValueEGP    DECIMAL(14,2) NOT NULL,
  DiscountEGP      DECIMAL(14,2) NOT NULL,
  NetValueEGP      DECIMAL(14,2) NOT NULL
);
INSERT dbo.FMCG_FACT_SECONDARY_SALES (InvoiceNo, InvoiceDate, DistributorId, DSRId, OutletId, ProductId, Units, Cartons, GrossValueEGP, DiscountEGP, NetValueEGP)
SELECT CONCAT('SI', CONVERT(CHAR(6), g.VisitDate, 12), RIGHT(CONCAT('0000', g.OutletId), 5)),
       g.VisitDate, g.DistributorId, g.DSRId, g.OutletId, g.ProductId,
       g.Units,
       CAST(g.Units * 1.0 / p.UnitsPerCarton AS DECIMAL(12,3)),
       v.Gross,
       CAST(CASE WHEN g.rd < 0.25 THEN v.Gross * 0.03 ELSE 0 END AS DECIMAL(14,2)),
       v.Gross - CAST(CASE WHEN g.rd < 0.25 THEN v.Gross * 0.03 ELSE 0 END AS DECIMAL(14,2))
FROM (
  SELECT s.VisitDate, s.OutletId, s.DSRId, s.DistributorId, s.ProductId, MAX(s.rd) AS rd,
         SUM(CAST(CEILING(p.UnitsPerCarton * (0.15 + 0.85 * POWER(s.rq, 1.8))
              * CASE s.Channel WHEN N'Wholesale' THEN 3.5 WHEN N'Modern Trade' THEN 2.0 WHEN N'Kiosk' THEN 0.5 ELSE 1.0 END) AS INT)) AS Units
  FROM #sl2 s JOIN dbo.FMCG_DIM_PRODUCT p ON p.ProductId = s.ProductId
  GROUP BY s.VisitDate, s.OutletId, s.DSRId, s.DistributorId, s.ProductId
) g
JOIN dbo.FMCG_DIM_PRODUCT p ON p.ProductId = g.ProductId
CROSS APPLY (SELECT CAST(g.Units * p.TradePricePerCartonEGP / p.UnitsPerCarton * 1.05
       * CASE WHEN g.VisitDate >= '2026-01-01' THEN 1.65 WHEN g.VisitDate >= '2025-07-01' THEN 1.55 WHEN g.VisitDate >= '2025-01-01' THEN 1.45
              WHEN g.VisitDate >= '2024-04-01' THEN 1.30 ELSE 1.00 END AS DECIMAL(14,2)) AS Gross) v;

CREATE INDEX ix_fmcg_sec_date ON dbo.FMCG_FACT_SECONDARY_SALES (InvoiceDate) INCLUDE (DistributorId, DSRId, ProductId, Cartons, NetValueEGP);

/* ------------------------------------------------------- primary sales */
-- Weekly company -> distributor invoices, following what the distributor
-- sold on. Distributors buy ahead of each price rise (April 2024, January 2025,
-- July 2025, January 2026) and buy less the month after.
IF OBJECT_ID('tempdb..#wk') IS NOT NULL DROP TABLE #wk;
SELECT DistributorId, ProductId,
       DATEADD(DAY, -(DATEDIFF(DAY, '19000101', InvoiceDate) % 7), InvoiceDate) AS WeekStart,
       SUM(Cartons) AS SecCartons
INTO #wk
FROM dbo.FMCG_FACT_SECONDARY_SALES
GROUP BY DistributorId, ProductId, DATEADD(DAY, -(DATEDIFF(DAY, '19000101', InvoiceDate) % 7), InvoiceDate);

CREATE TABLE dbo.FMCG_FACT_PRIMARY_SALES (
  PrimaryLineId     INT IDENTITY(1,1) PRIMARY KEY,
  InvoiceNo         VARCHAR(24)   NOT NULL,
  InvoiceDate       DATE          NOT NULL,
  DistributorId     INT           NOT NULL,
  ProductId         INT           NOT NULL,
  Cartons           DECIMAL(12,2) NOT NULL,
  GrossValueEGP     DECIMAL(16,2) NOT NULL,
  TradeDiscountEGP  DECIMAL(16,2) NOT NULL,
  NetValueEGP       DECIMAL(16,2) NOT NULL
);
INSERT dbo.FMCG_FACT_PRIMARY_SALES (InvoiceNo, InvoiceDate, DistributorId, ProductId, Cartons, GrossValueEGP, TradeDiscountEGP, NetValueEGP)
SELECT CONCAT('PI-', d.DistributorCode, '-', CONVERT(CHAR(6), w.WeekStart, 12)),
       w.WeekStart, w.DistributorId, w.ProductId, q.Cartons,
       a.Gross, a.Disc, a.Gross - a.Disc
FROM (SELECT *, CAST(ABS(CHECKSUM(NEWID()) % 1000000) AS FLOAT) / 1000000.0 AS r1,
                CAST(ABS(CHECKSUM(NEWID()) % 1000000) AS FLOAT) / 1000000.0 AS r2
      FROM #wk) w
JOIN dbo.FMCG_DIM_DISTRIBUTOR d ON d.DistributorId = w.DistributorId
JOIN dbo.FMCG_DIM_PRODUCT p     ON p.ProductId = w.ProductId
CROSS APPLY (SELECT CAST(CEILING(w.SecCartons * (0.92 + 0.22 * w.r1)
       * CASE WHEN CONVERT(CHAR(7), w.WeekStart, 120) IN ('2024-03','2024-12','2025-06','2025-12') THEN 1.20
              WHEN CONVERT(CHAR(7), w.WeekStart, 120) IN ('2024-04','2025-01','2025-07','2026-01') THEN 0.85
              ELSE 1.0 END) AS DECIMAL(12,2)) AS Cartons) q
CROSS APPLY (SELECT CAST(q.Cartons * p.TradePricePerCartonEGP
       * CASE WHEN w.WeekStart >= '2026-01-01' THEN 1.65 WHEN w.WeekStart >= '2025-07-01' THEN 1.55 WHEN w.WeekStart >= '2025-01-01' THEN 1.45
              WHEN w.WeekStart >= '2024-04-01' THEN 1.30 ELSE 1.00 END AS DECIMAL(16,2)) AS Gross) g0
CROSS APPLY (SELECT g0.Gross AS Gross, CAST(CASE WHEN w.r2 < 0.30 THEN g0.Gross * 0.02 ELSE 0 END AS DECIMAL(16,2)) AS Disc) a
WHERE q.Cartons > 0;

CREATE INDEX ix_fmcg_pri_date ON dbo.FMCG_FACT_PRIMARY_SALES (InvoiceDate) INCLUDE (DistributorId, ProductId, Cartons, NetValueEGP);

/* -------------------------------------------------- distributor stock */
IF OBJECT_ID('tempdb..#snap') IS NOT NULL DROP TABLE #snap;
SELECT CalendarDate AS SnapshotDate INTO #snap
FROM dbo.DIM_CALENDAR
WHERE CalendarDate = EOMONTH(CalendarDate) AND CalendarDate BETWEEN @Start AND @End
UNION SELECT @End WHERE @End <> EOMONTH(@End);

CREATE TABLE dbo.FMCG_FACT_DISTRIBUTOR_STOCK (
  SnapshotDate    DATE          NOT NULL,   -- month end (and today for the running month)
  DistributorId   INT           NOT NULL,
  ProductId       INT           NOT NULL,
  ClosingCartons  DECIMAL(12,2) NOT NULL,
  StockValueEGP   DECIMAL(16,2) NOT NULL,
  PRIMARY KEY (SnapshotDate, DistributorId, ProductId)
);
INSERT dbo.FMCG_FACT_DISTRIBUTOR_STOCK
SELECT x.SnapshotDate, x.DistributorId, x.ProductId, x.Cartons,
       CAST(x.Cartons * p.TradePricePerCartonEGP
            * CASE WHEN x.SnapshotDate >= '2026-01-01' THEN 1.65 WHEN x.SnapshotDate >= '2025-07-01' THEN 1.55 WHEN x.SnapshotDate >= '2025-01-01' THEN 1.45
                   WHEN x.SnapshotDate >= '2024-04-01' THEN 1.30 ELSE 1.00 END AS DECIMAL(16,2))
FROM (
  SELECT sn.SnapshotDate, s.DistributorId, s.ProductId,
         CAST(SUM(s.Cartons) / NULLIF(MAX(wd.WorkDays), 0)
              * (6 + 18 * (CAST(ABS(CHECKSUM(NEWID()) % 1000000) AS FLOAT) / 1000000.0)) AS DECIMAL(12,2)) AS Cartons
  FROM #snap sn
  JOIN dbo.FMCG_FACT_SECONDARY_SALES s
    ON s.InvoiceDate BETWEEN DATEFROMPARTS(YEAR(sn.SnapshotDate), MONTH(sn.SnapshotDate), 1) AND sn.SnapshotDate
  CROSS APPLY (SELECT COUNT(*) AS WorkDays FROM dbo.DIM_CALENDAR c
               WHERE c.IsWorkingDay = 1
                 AND c.CalendarDate BETWEEN DATEFROMPARTS(YEAR(sn.SnapshotDate), MONTH(sn.SnapshotDate), 1) AND sn.SnapshotDate) wd
  GROUP BY sn.SnapshotDate, s.DistributorId, s.ProductId
) x
JOIN dbo.FMCG_DIM_PRODUCT p ON p.ProductId = x.ProductId
WHERE x.Cartons > 0;

/* ------------------------------------------------------------- targets */
-- Monthly PRIMARY targets per distributor and brand. Past months are set
-- near what was achieved (roughly 85-110% achievement); the running and
-- future months are last year's same month + 12%.
IF OBJECT_ID('tempdb..#pa') IS NOT NULL DROP TABLE #pa;
SELECT DATEFROMPARTS(YEAR(s.InvoiceDate), MONTH(s.InvoiceDate), 1) AS M, s.DistributorId, p.Brand,
       SUM(s.Cartons) AS Ctn, SUM(s.NetValueEGP) AS Val
INTO #pa
FROM dbo.FMCG_FACT_PRIMARY_SALES s JOIN dbo.FMCG_DIM_PRODUCT p ON p.ProductId = s.ProductId
GROUP BY DATEFROMPARTS(YEAR(s.InvoiceDate), MONTH(s.InvoiceDate), 1), s.DistributorId, p.Brand;

CREATE TABLE dbo.FMCG_FACT_TARGETS (
  TargetMonth     DATE          NOT NULL,   -- first day of the month
  YearMonth       CHAR(7)       NOT NULL,
  DistributorId   INT           NOT NULL,
  Brand           NVARCHAR(40)  NOT NULL,
  TargetCartons   DECIMAL(12,2) NOT NULL,
  TargetValueEGP  DECIMAL(16,2) NOT NULL,
  PRIMARY KEY (TargetMonth, DistributorId, Brand)
);
INSERT dbo.FMCG_FACT_TARGETS
SELECT t.M, CONVERT(CHAR(7), t.M, 120), t.DistributorId, t.Brand,
       CAST(t.BaseCtn * t.f AS DECIMAL(12,2)), CAST(t.BaseVal * t.f AS DECIMAL(16,2))
FROM (
  SELECT m.M, db.DistributorId, db.Brand,
         CASE WHEN m.M < @CurMonth THEN a.Ctn ELSE ly.Ctn END AS BaseCtn,
         CASE WHEN m.M < @CurMonth THEN a.Val ELSE ly.Val END AS BaseVal,
         CASE WHEN m.M < @CurMonth THEN 0.90 + 0.28 * r.r ELSE 1.12 * (0.97 + 0.08 * r.r) END AS f
  FROM (SELECT DISTINCT MonthStart AS M FROM dbo.DIM_CALENDAR) m
  CROSS JOIN (SELECT DISTINCT d.DistributorId, p.Brand FROM dbo.FMCG_DIM_DISTRIBUTOR d CROSS JOIN dbo.FMCG_DIM_PRODUCT p) db
  CROSS APPLY (SELECT CAST(ABS(CHECKSUM(NEWID()) % 1000000) AS FLOAT) / 1000000.0 AS r) r
  LEFT JOIN #pa a  ON a.M = m.M AND a.DistributorId = db.DistributorId AND a.Brand = db.Brand
  LEFT JOIN #pa ly ON ly.M = DATEADD(YEAR, -1, m.M) AND ly.DistributorId = db.DistributorId AND ly.Brand = db.Brand
) t
WHERE t.BaseCtn IS NOT NULL;

/* --------------------------------------------------------------- views */
EXEC (N'CREATE VIEW dbo.VW_FMCG_SECONDARY_SALES AS
SELECT s.SecondaryLineId, s.InvoiceNo, s.InvoiceDate, c.[Year], c.MonthNo, c.[MonthName], c.YearMonth, c.FiscalYear,
       d.DistributorCode, d.DistributorName, d.City, d.Region, d.Zone,
       r.DSRCode, r.DSRName, o.OutletCode, o.OutletName, o.Channel,
       p.SKUCode, p.SKUName, p.Brand, p.Category, p.PackSize,
       s.Units, s.Cartons, s.GrossValueEGP, s.DiscountEGP, s.NetValueEGP
FROM dbo.FMCG_FACT_SECONDARY_SALES s
JOIN dbo.DIM_CALENDAR c         ON c.CalendarDate = s.InvoiceDate
JOIN dbo.FMCG_DIM_DISTRIBUTOR d ON d.DistributorId = s.DistributorId
JOIN dbo.FMCG_DIM_DSR r         ON r.DSRId = s.DSRId
JOIN dbo.FMCG_DIM_OUTLET o      ON o.OutletId = s.OutletId
JOIN dbo.FMCG_DIM_PRODUCT p     ON p.ProductId = s.ProductId');

EXEC (N'CREATE VIEW dbo.VW_FMCG_PRIMARY_SALES AS
SELECT s.PrimaryLineId, s.InvoiceNo, s.InvoiceDate, c.[Year], c.MonthNo, c.[MonthName], c.YearMonth, c.FiscalYear,
       d.DistributorCode, d.DistributorName, d.City, d.Region, d.Zone,
       p.SKUCode, p.SKUName, p.Brand, p.Category, p.PackSize,
       s.Cartons, s.GrossValueEGP, s.TradeDiscountEGP, s.NetValueEGP
FROM dbo.FMCG_FACT_PRIMARY_SALES s
JOIN dbo.DIM_CALENDAR c         ON c.CalendarDate = s.InvoiceDate
JOIN dbo.FMCG_DIM_DISTRIBUTOR d ON d.DistributorId = s.DistributorId
JOIN dbo.FMCG_DIM_PRODUCT p     ON p.ProductId = s.ProductId');

EXEC (N'CREATE VIEW dbo.VW_FMCG_DSR_VISITS AS
SELECT v.VisitId, v.VisitDate, c.[Year], c.MonthNo, c.[MonthName], c.YearMonth,
       d.DistributorCode, d.DistributorName, d.Region, d.Zone,
       r.DSRCode, r.DSRName, o.OutletCode, o.OutletName, o.Channel, o.RouteDayName,
       v.IsScheduled, v.IsVisited, v.IsProductive, v.InvoiceNo
FROM dbo.FMCG_FACT_DSR_VISITS v
JOIN dbo.DIM_CALENDAR c         ON c.CalendarDate = v.VisitDate
JOIN dbo.FMCG_DIM_DISTRIBUTOR d ON d.DistributorId = v.DistributorId
JOIN dbo.FMCG_DIM_DSR r         ON r.DSRId = v.DSRId
JOIN dbo.FMCG_DIM_OUTLET o      ON o.OutletId = v.OutletId');

EXEC (N'CREATE VIEW dbo.VW_FMCG_DISTRIBUTOR_STOCK AS
SELECT s.SnapshotDate, d.DistributorCode, d.DistributorName, d.Region, d.Zone,
       p.SKUCode, p.SKUName, p.Brand, p.Category, s.ClosingCartons, s.StockValueEGP
FROM dbo.FMCG_FACT_DISTRIBUTOR_STOCK s
JOIN dbo.FMCG_DIM_DISTRIBUTOR d ON d.DistributorId = s.DistributorId
JOIN dbo.FMCG_DIM_PRODUCT p     ON p.ProductId = s.ProductId');

EXEC (N'CREATE VIEW dbo.VW_FMCG_TARGETS AS
SELECT t.TargetMonth, t.YearMonth, d.DistributorCode, d.DistributorName, d.Region, d.Zone,
       t.Brand, t.TargetCartons, t.TargetValueEGP
FROM dbo.FMCG_FACT_TARGETS t
JOIN dbo.FMCG_DIM_DISTRIBUTOR d ON d.DistributorId = t.DistributorId');

/* --------------------------------------------------------------- check */
SELECT 'FMCG secondary' AS What, YEAR(InvoiceDate) AS [Year], COUNT(*) AS [Rows],
       SUM(Cartons) AS Cartons, SUM(NetValueEGP) AS NetValueEGP
FROM dbo.FMCG_FACT_SECONDARY_SALES GROUP BY YEAR(InvoiceDate)
UNION ALL
SELECT 'FMCG primary', YEAR(InvoiceDate), COUNT(*), SUM(Cartons), SUM(NetValueEGP)
FROM dbo.FMCG_FACT_PRIMARY_SALES GROUP BY YEAR(InvoiceDate)
ORDER BY 1, 2;
GO


PRINT N'===== 03-textile-silkora.sql ====='
GO
/* =====================================================================
   BusinessAnalytics business DB  --  step 3 of 5: TEXTILE domain (Silkora Textiles, EGYPT)
   ---------------------------------------------------------------------
   Synthetic data for a vertically integrated mill (spinning, weaving,
   processing, stitching), 1 Jan 2024 to today:
     sales orders and their shipments / invoices (export in USD, local in
     EGP, both converted), shift-wise machine production, quality
     inspection, raw-material purchases, month-end inventory, energy use,
     monthly sales targets per salesperson.

   Run AFTER 01-calendar.sql. Re-runnable: drops and rebuilds
   every TEX_* table and VW_TEX_* view, nothing else.
   ===================================================================== */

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
-- Old TEX_* tables are dropped in their own batch first: the main batch below is
-- compiled before it runs, and an old table with old column names fails that compile.
DECLARE @drop0 NVARCHAR(MAX) = N'';
SELECT @drop0 += N'DROP VIEW dbo.' + QUOTENAME(name) + N';' FROM sys.views WHERE name LIKE N'VW[_]TEX[_]%';
SELECT @drop0 += N'DROP TABLE dbo.' + QUOTENAME(name) + N';' FROM sys.tables WHERE name LIKE N'TEX[_]%';
EXEC sp_executesql @drop0;
GO
SET NOCOUNT ON;

IF OBJECT_ID(N'dbo.DIM_CALENDAR') IS NULL
BEGIN
  RAISERROR(N'DIM_CALENDAR is missing - run 01-calendar.sql first.', 16, 1);
  RETURN;
END

DECLARE @drop NVARCHAR(MAX) = N'';
SELECT @drop += N'DROP VIEW dbo.' + QUOTENAME(name) + N';' FROM sys.views WHERE name LIKE N'VW[_]TEX[_]%';
SELECT @drop += N'DROP TABLE dbo.' + QUOTENAME(name) + N';' FROM sys.tables WHERE name LIKE N'TEX[_]%';
EXEC sp_executesql @drop;

DECLARE @Start      DATE = '2024-01-01';
DECLARE @End        DATE = CAST(GETDATE() AS DATE);
DECLARE @CurMonth   DATE = DATEFROMPARTS(YEAR(@End), MONTH(@End), 1);
DECLARE @OrderStart DATE = '2023-10-15';   -- orders start earlier so January 2024 has shipments; pre-2024 rows are removed

IF OBJECT_ID('tempdb..#n') IS NOT NULL DROP TABLE #n;
SELECT TOP (20000) CAST(ROW_NUMBER() OVER (ORDER BY (SELECT NULL)) - 1 AS INT) AS n
INTO #n FROM sys.all_columns a CROSS JOIN sys.all_columns b;
CREATE UNIQUE CLUSTERED INDEX ix_n ON #n(n);

/* ---------------------------------------------------------------- dims */
CREATE TABLE dbo.TEX_DIM_UNIT (
  UnitId      INT          NOT NULL PRIMARY KEY,
  UnitName    NVARCHAR(60) NOT NULL,
  Department  NVARCHAR(30) NOT NULL,
  City        NVARCHAR(40) NOT NULL,
  OutputUom   VARCHAR(5)   NOT NULL
);
INSERT dbo.TEX_DIM_UNIT VALUES
 (1,N'Spinning Unit 1',  N'Spinning',  N'El Mahalla El Kubra','KG'),
 (2,N'Weaving Unit 2',   N'Weaving',   N'El Mahalla El Kubra','MTR'),
 (3,N'Processing Unit 3',N'Processing',N'Kafr El Dawar','MTR'),
 (4,N'Stitching Unit 4', N'Stitching', N'10th of Ramadan City','PCS');

CREATE TABLE dbo.TEX_DIM_MACHINE (
  MachineId         INT           NOT NULL PRIMARY KEY,
  MachineCode       VARCHAR(10)   NOT NULL,
  MachineName       NVARCHAR(60)  NOT NULL,
  UnitId            INT           NOT NULL,
  MachineType       NVARCHAR(40)  NOT NULL,
  CapacityPerShift  DECIMAL(12,2) NOT NULL,   -- rated output in one 8-hour shift
  Uom               VARCHAR(5)    NOT NULL,
  InstallYear       INT           NOT NULL
);
INSERT dbo.TEX_DIM_MACHINE
SELECT n + 1, CONCAT('RF-', RIGHT(CONCAT('00', n + 1), 2)), CONCAT(N'Ring Frame ', n + 1), 1, N'Ring Frame', 180, 'KG', 2012 + n % 10
FROM #n WHERE n < 24
UNION ALL
SELECT 25 + n, CONCAT('LM-', RIGHT(CONCAT('000', n + 1), 3)), CONCAT(N'Air-Jet Loom ', n + 1), 2, N'Air-Jet Loom', 210, 'MTR', 2014 + n % 9
FROM #n WHERE n < 40
UNION ALL
SELECT 65 + n, CONCAT('PR-', RIGHT(CONCAT('0', n + 1), 2)),
       CHOOSE(n + 1, N'Dyeing Range 1',N'Dyeing Range 2',N'Rotary Printer 1',N'Rotary Printer 2',N'Bleaching Range',N'Stenter 1',N'Stenter 2',N'Sanforizer'),
       3,
       CHOOSE(n + 1, N'Continuous Dyeing Range',N'Continuous Dyeing Range',N'Rotary Printing',N'Rotary Printing',N'Bleaching Range',N'Stenter',N'Stenter',N'Sanforizing'),
       7500, 'MTR', 2015 + n % 8
FROM #n WHERE n < 8
UNION ALL
SELECT 73 + n, CONCAT('ST-', RIGHT(CONCAT('0', n + 1), 2)), CONCAT(N'Stitching Line ', n + 1), 4, N'Stitching Line', 900, 'PCS', 2016 + n % 8
FROM #n WHERE n < 24;

CREATE TABLE dbo.TEX_DIM_PRODUCT (
  ProductId        INT           NOT NULL PRIMARY KEY,
  ProductCode      VARCHAR(10)   NOT NULL,
  ProductName      NVARCHAR(80)  NOT NULL,
  Category         NVARCHAR(30)  NOT NULL,   -- Yarn / Greige Fabric / Finished Fabric / Home Textile / Garments
  SubCategory      NVARCHAR(40)  NOT NULL,
  Uom              VARCHAR(5)    NOT NULL,
  UnitId           INT           NOT NULL,   -- unit that makes it
  MarketType       VARCHAR(10)   NOT NULL,   -- Export / Local / Both
  ListPriceUSD     DECIMAL(10,2) NOT NULL,   -- per Uom, Jan 2024
  StdCostUSD       DECIMAL(10,2) NOT NULL,
  MinOrderQty      INT           NOT NULL,
  MaxOrderQty      INT           NOT NULL,
  LeadTimeMinDays  INT           NOT NULL,
  LeadTimeMaxDays  INT           NOT NULL,
  SalesWeight      INT           NOT NULL
);
INSERT dbo.TEX_DIM_PRODUCT
SELECT v.Id, v.Code, v.Name, v.Cat, v.Sub, k.Uom, k.UnitId, v.Mkt, v.Price, CAST(v.Price * k.CostRatio AS DECIMAL(10,2)),
       k.MinQ, k.MaxQ, k.LMin, k.LMax, v.W
FROM (VALUES
 ( 1,'Y-20CD', N'Cotton Yarn 20s Carded',         N'Yarn',           N'Carded Yarn',  'Both',   2.60,5),
 ( 2,'Y-30CD', N'Cotton Yarn 30s Carded',         N'Yarn',           N'Carded Yarn',  'Both',   2.90,6),
 ( 3,'Y-30CM', N'Cotton Yarn 30s Combed',         N'Yarn',           N'Combed Yarn',  'Both',   3.20,6),
 ( 4,'Y-40CM', N'Egyptian Cotton Yarn 40s Combed',N'Yarn',          N'Combed Yarn',  'Both',   3.60,5),
 ( 5,'Y-60CP', N'Giza ELS Cotton Yarn 60s Compact',N'Yarn',         N'Compact Yarn', 'Export', 4.40,3),
 ( 6,'Y-PC30', N'PC Blend Yarn 30s (52/48)',      N'Yarn',           N'Blended Yarn', 'Both',   2.50,4),
 ( 7,'Y-CVC30',N'CVC Yarn 30s (60/40)',           N'Yarn',           N'Blended Yarn', 'Both',   2.70,4),
 ( 8,'Y-OE10', N'Open End Yarn 10s',              N'Yarn',           N'Open End Yarn','Local',  1.90,4),
 ( 9,'Y-SL16', N'Slub Yarn 16s',                  N'Yarn',           N'Fancy Yarn',   'Both',   2.80,2),
 (10,'G-POP',  N'Greige Poplin 133x72',           N'Greige Fabric',  N'Poplin',       'Both',   0.95,6),
 (11,'G-TWL',  N'Greige Twill 3/1',               N'Greige Fabric',  N'Twill',        'Both',   1.15,5),
 (12,'G-CAN',  N'Greige Canvas 10oz',             N'Greige Fabric',  N'Canvas',       'Both',   1.60,3),
 (13,'G-SAT',  N'Greige Sateen 300TC',            N'Greige Fabric',  N'Sateen',       'Both',   1.85,4),
 (14,'G-DEN',  N'Greige Denim 12oz',              N'Greige Fabric',  N'Denim',        'Both',   2.10,3),
 (15,'G-VOL',  N'Greige Voile 60x60',             N'Greige Fabric',  N'Voile',        'Local',  0.85,4),
 (16,'G-DRL',  N'Greige Drill 108x56',            N'Greige Fabric',  N'Drill',        'Both',   1.25,3),
 (17,'F-PPD',  N'Dyed Poplin',                    N'Finished Fabric',N'Dyed',         'Both',   1.55,5),
 (18,'F-PPP',  N'Printed Poplin',                 N'Finished Fabric',N'Printed',      'Both',   1.80,4),
 (19,'F-TWD',  N'Dyed Twill (Workwear)',          N'Finished Fabric',N'Dyed',         'Export', 1.95,4),
 (20,'F-STW',  N'Bleached Sateen White 300TC',    N'Finished Fabric',N'Bleached',     'Export', 2.60,4),
 (21,'F-STP',  N'Printed Sateen 300TC',           N'Finished Fabric',N'Printed',      'Export', 2.90,3),
 (22,'F-CND',  N'Dyed Canvas',                    N'Finished Fabric',N'Dyed',         'Export', 2.40,2),
 (23,'F-LWN',  N'Printed Galabeya Fabric',        N'Finished Fabric',N'Printed',      'Local',  1.70,6),
 (24,'F-KHD',  N'Dyed Cotton Uniform Fabric',     N'Finished Fabric',N'Dyed',         'Local',  1.40,4),
 (25,'F-CMB',  N'Dyed Cotton Sheeting',           N'Finished Fabric',N'Dyed',         'Local',  1.35,3),
 (26,'H-BSK',  N'Bed Sheet Set King 300TC',       N'Home Textile',   N'Bed Linen',    'Export',18.50,6),
 (27,'H-BSQ',  N'Bed Sheet Set Queen 300TC',      N'Home Textile',   N'Bed Linen',    'Export',15.80,6),
 (28,'H-DCV',  N'Duvet Cover Set',                N'Home Textile',   N'Bed Linen',    'Export',21.00,4),
 (29,'H-PLC',  N'Pillow Case Pair',               N'Home Textile',   N'Bed Linen',    'Export', 4.20,5),
 (30,'H-BTW',  N'Bath Towel 600GSM',              N'Home Textile',   N'Towels',       'Export', 6.40,5),
 (31,'H-HTW',  N'Hand Towel 500GSM',              N'Home Textile',   N'Towels',       'Export', 2.60,4),
 (32,'H-KTW',  N'Kitchen Towel Pack (3)',         N'Home Textile',   N'Kitchen Linen','Export', 3.10,3),
 (33,'H-BRB',  N'Bath Robe',                      N'Home Textile',   N'Towels',       'Export',14.50,2),
 (34,'H-CRT',  N'Curtain Panel Pair',             N'Home Textile',   N'Curtains',     'Export',12.80,2),
 (35,'A-TSH',  N'Basic T-Shirt',                  N'Garments',       N'Knitwear',     'Export', 3.20,6),
 (36,'A-POL',  N'Polo Shirt',                     N'Garments',       N'Knitwear',     'Export', 5.40,4),
 (37,'A-HOD',  N'Fleece Hoodie',                  N'Garments',       N'Knitwear',     'Export', 9.80,3),
 (38,'A-CHN',  N'Chino Trouser',                  N'Garments',       N'Woven Bottoms','Export', 8.60,3),
 (39,'A-JNS',  N'Denim Jeans 5-Pocket',           N'Garments',       N'Denim',        'Export',10.50,4),
 (40,'A-WKW',  N'Workwear Coverall',              N'Garments',       N'Workwear',     'Export',13.20,3),
 (41,'A-SCR',  N'Medical Scrub Set',              N'Garments',       N'Workwear',     'Export', 7.90,3)
) v(Id, Code, Name, Cat, Sub, Mkt, Price, W)
JOIN (VALUES
 (N'Yarn',           'KG', 1, 0.82, 1500, 18000, 15, 35),
 (N'Greige Fabric',  'MTR',2, 0.80, 3000, 25000, 25, 45),
 (N'Finished Fabric','MTR',3, 0.75, 2000, 20000, 35, 60),
 (N'Home Textile',   'PCS',4, 0.70,  800,  9000, 45, 80),
 (N'Garments',       'PCS',4, 0.72, 1000, 12000, 50, 90)
) k(Cat, Uom, UnitId, CostRatio, MinQ, MaxQ, LMin, LMax) ON k.Cat = v.Cat;

CREATE TABLE dbo.TEX_DIM_SALESPERSON (
  SalespersonId  INT          NOT NULL PRIMARY KEY,
  SalespersonName NVARCHAR(60) NOT NULL,
  SalesTeam      NVARCHAR(40) NOT NULL
);
INSERT dbo.TEX_DIM_SALESPERSON VALUES
 ( 1,N'Ahmed Fawzy',    N'Export - Europe'),
 ( 2,N'Nourhan Adel',   N'Export - Europe'),
 ( 3,N'Karim Mansour',  N'Export - Europe'),
 ( 4,N'Dina Samir',     N'Export - Americas'),
 ( 5,N'Omar Hegazy',    N'Export - Americas'),
 ( 6,N'Mariam Lotfy',   N'Export - Asia and Middle East'),
 ( 7,N'Tarek Zaki',     N'Export - Asia and Middle East'),
 ( 8,N'Salma Ramzy',    N'Export - Asia and Middle East'),
 ( 9,N'Hany Shawky',    N'Local - Delta'),
 (10,N'Rania Fouad',    N'Local - Cairo'),
 (11,N'Sherif Gamal',   N'Local - Alexandria and Canal'),
 (12,N'Yasmin Nabil',   N'Local - Alexandria and Canal');

CREATE TABLE dbo.TEX_DIM_CUSTOMER (
  CustomerId     INT          NOT NULL PRIMARY KEY,
  CustomerCode   VARCHAR(10)  NOT NULL,
  CustomerName   NVARCHAR(80) NOT NULL,
  Country        NVARCHAR(40) NOT NULL,
  City           NVARCHAR(40) NOT NULL,
  Region         NVARCHAR(40) NOT NULL,
  Market         VARCHAR(10)  NOT NULL,   -- Export / Local
  Segment        NVARCHAR(40) NOT NULL,
  CreditDays     INT          NOT NULL,
  SalespersonId  INT          NOT NULL,
  SalesWeight    INT          NOT NULL
);
INSERT dbo.TEX_DIM_CUSTOMER (CustomerId, CustomerCode, CustomerName, Country, City, Region, Market, Segment, CreditDays, SalespersonId, SalesWeight)
SELECT Id, CONCAT('TC', RIGHT(CONCAT('000', Id), 3)), Nm, Ctry, City, Rgn, Mkt, Seg, Cr, Sp, W
FROM (VALUES
 ( 1,N'Northgate Home Textiles Ltd',      N'United Kingdom',N'Manchester',  N'Europe',        'Export',N'Retailer',            60,1,8),
 ( 2,N'Bluewater Linen House',            N'United Kingdom',N'London',      N'Europe',        'Export',N'Hospitality',         45,1,5),
 ( 3,N'Kessler Heimtextil GmbH',          N'Germany',       N'Hamburg',     N'Europe',        'Export',N'Importer',            60,1,7),
 ( 4,N'Rhein Apparel Handels GmbH',       N'Germany',       N'Cologne',     N'Europe',        'Export',N'Brand',               90,1,5),
 ( 5,N'Van Dijk Textiel BV',              N'Netherlands',   N'Rotterdam',   N'Europe',        'Export',N'Importer',            60,2,6),
 ( 6,N'Hollandse Workwear BV',            N'Netherlands',   N'Utrecht',     N'Europe',        'Export',N'Workwear Distributor',45,2,4),
 ( 7,N'Casa Lumbre Textil SL',            N'Spain',         N'Valencia',    N'Europe',        'Export',N'Retailer',            60,2,5),
 ( 8,N'Tessuti Moretti Srl',              N'Italy',         N'Prato',       N'Europe',        'Export',N'Importer',            90,2,4),
 ( 9,N'Maison Lavande SARL',              N'France',        N'Lyon',        N'Europe',        'Export',N'Retailer',            60,3,4),
 (10,N'Nordljus Hem AB',                  N'Sweden',        N'Gothenburg',  N'Europe',        'Export',N'Retailer',            45,3,6),
 (11,N'Fjordline Textiles ApS',           N'Denmark',       N'Aarhus',      N'Europe',        'Export',N'Brand',               60,3,3),
 (12,N'Brabant Hotel Supplies NV',        N'Belgium',       N'Antwerp',     N'Europe',        'Export',N'Hospitality',         45,3,3),
 (13,N'Wisla Tekstylia Sp z o.o.',        N'Poland',        N'Lodz',        N'Europe',        'Export',N'Importer',            60,1,3),
 (14,N'Albion Workwear Ltd',              N'United Kingdom',N'Leeds',       N'Europe',        'Export',N'Workwear Distributor',45,2,3),
 (15,N'Edelweiss Wohnen AG',              N'Switzerland',   N'Zurich',      N'Europe',        'Export',N'Retailer',            60,3,2),
 (16,N'Porto Atlantico Texteis Lda',      N'Portugal',      N'Porto',       N'Europe',        'Export',N'Importer',            60,2,2),
 (17,N'Riverton Home Goods Inc',          N'United States', N'New York',    N'North America', 'Export',N'Retailer',            60,4,9),
 (18,N'Lone Prairie Apparel LLC',         N'United States', N'Dallas',      N'North America', 'Export',N'Brand',               90,4,6),
 (19,N'Pacific Crest Linens Inc',         N'United States', N'Los Angeles', N'North America', 'Export',N'Hospitality',         45,4,5),
 (20,N'Keystone Uniform Supply Co',       N'United States', N'Philadelphia',N'North America', 'Export',N'Workwear Distributor',60,4,5),
 (21,N'Harborview Bath and Bed Inc',      N'United States', N'Atlanta',     N'North America', 'Export',N'Retailer',            60,5,6),
 (22,N'Great Lakes Textile Importers',    N'United States', N'Chicago',     N'North America', 'Export',N'Importer',            60,5,4),
 (23,N'CarePoint Scrubs LLC',             N'United States', N'Miami',       N'North America', 'Export',N'Brand',               45,5,4),
 (24,N'Maple Leaf Home Inc',              N'Canada',        N'Toronto',     N'North America', 'Export',N'Retailer',            60,5,4),
 (25,N'Rocky Ridge Outfitters Ltd',       N'Canada',        N'Calgary',     N'North America', 'Export',N'Brand',               60,4,2),
 (26,N'Sierra Madre Textiles SA de CV',   N'Mexico',        N'Monterrey',   N'Latin America', 'Export',N'Importer',            60,5,2),
 (27,N'Copacabana Lar Ltda',              N'Brazil',        N'Sao Paulo',   N'Latin America', 'Export',N'Retailer',            90,5,2),
 (28,N'Andes Hogar SpA',                  N'Chile',         N'Santiago',    N'Latin America', 'Export',N'Retailer',            60,4,2),
 (29,N'Al Waha Hospitality Supplies LLC', N'United Arab Emirates',N'Dubai', N'Middle East',   'Export',N'Hospitality',         45,6,5),
 (30,N'Desert Rose Trading LLC',          N'United Arab Emirates',N'Sharjah',N'Middle East',  'Export',N'Importer',            30,6,4),
 (31,N'Najd Home Furnishing Co',          N'Saudi Arabia',  N'Riyadh',      N'Middle East',   'Export',N'Retailer',            45,6,4),
 (32,N'Gulf Uniform Factory WLL',         N'Qatar',         N'Doha',        N'Middle East',   'Export',N'Workwear Distributor',45,6,2),
 (33,N'Sakura Living KK',                 N'Japan',         N'Osaka',       N'East Asia',     'Export',N'Retailer',            60,7,4),
 (34,N'Shenzhen Hengtai Textile Co Ltd',  N'China',         N'Shenzhen',    N'East Asia',     'Export',N'Importer',            30,7,6),
 (35,N'Ningbo Ruifeng Trading Co Ltd',    N'China',         N'Ningbo',      N'East Asia',     'Export',N'Importer',            30,7,4),
 (36,N'Bosphorus Tekstil AS',             N'Turkey',        N'Istanbul',    N'Middle East',   'Export',N'Importer',            45,7,4),
 (37,N'Lanka Weave Exports Pvt Ltd',      N'Sri Lanka',     N'Colombo',     N'South Asia',    'Export',N'Garment Manufacturer',30,8,3),
 (38,N'Dhaka Knit Composite Ltd',         N'Bangladesh',    N'Dhaka',       N'South Asia',    'Export',N'Garment Manufacturer',30,8,5),
 (39,N'Saigon Garment Link Co Ltd',       N'Vietnam',       N'Ho Chi Minh City',N'East Asia', 'Export',N'Garment Manufacturer',45,8,3),
 (40,N'Southern Cross Homewares Pty Ltd', N'Australia',     N'Sydney',      N'Oceania',       'Export',N'Retailer',            60,8,4),
 (41,N'Mahalla Weaving Company',          N'Egypt',         N'El Mahalla El Kubra',N'Egypt - Delta','Local',N'Weaving Mill',       30, 9,6),
 (42,N'Delta Fabrics Trading',            N'Egypt',         N'Tanta',       N'Egypt - Delta',   'Local',N'Wholesaler',           30, 9,5),
 (43,N'Nile Apparel Manufacturing',       N'Egypt',         N'10th of Ramadan City',N'Egypt - Cairo','Local',N'Garment Manufacturer',45,10,5),
 (44,N'Cairo Home Linen',                 N'Egypt',         N'Cairo',       N'Egypt - Cairo',   'Local',N'Retail Brand',         30,10,5),
 (45,N'Obour Sportswear Co.',             N'Egypt',         N'El Obour City',N'Egypt - Cairo',  'Local',N'Garment Manufacturer', 45,10,3),
 (46,N'Shubra Textile Traders',           N'Egypt',         N'Shubra El Kheima',N'Egypt - Cairo','Local',N'Wholesaler',          15,10,3),
 (47,N'Mansoura Cotton Traders',          N'Egypt',         N'Mansoura',    N'Egypt - Delta',   'Local',N'Wholesaler',           15, 9,3),
 (48,N'Sadat City Knitwear',              N'Egypt',         N'Sadat City',  N'Egypt - Delta',   'Local',N'Garment Manufacturer', 30, 9,4),
 (49,N'Zamalek Home Fashion',             N'Egypt',         N'Cairo',       N'Egypt - Cairo',   'Local',N'Retail Brand',         30,10,3),
 (50,N'Giza Uniforms Factory',            N'Egypt',         N'Giza',        N'Egypt - Cairo',   'Local',N'Garment Manufacturer', 30,10,2),
 (51,N'El Azhar Fabrics Wholesale',       N'Egypt',         N'Cairo',       N'Egypt - Cairo',   'Local',N'Wholesaler',           15,10,4),
 (52,N'Heliopolis Fashion Co.',           N'Egypt',         N'Cairo',       N'Egypt - Cairo',   'Local',N'Retail Brand',         30,10,3),
 (53,N'Alexandria Weaving Traders',       N'Egypt',         N'Alexandria',  N'Egypt - Alexandria and Canal','Local',N'Weaving Mill',30,11,5),
 (54,N'Borg El Arab Denim Works',         N'Egypt',         N'Borg El Arab',N'Egypt - Alexandria and Canal','Local',N'Garment Manufacturer',45,11,4),
 (55,N'Mansheya Cloth Market Traders',    N'Egypt',         N'Alexandria',  N'Egypt - Alexandria and Canal','Local',N'Wholesaler',15,11,4),
 (56,N'Damietta Furnishings',             N'Egypt',         N'Damietta',    N'Egypt - Alexandria and Canal','Local',N'Wholesaler',15,12,2),
 (57,N'Port Said Apparel Co.',            N'Egypt',         N'Port Said',   N'Egypt - Alexandria and Canal','Local',N'Garment Manufacturer',30,12,3),
 (58,N'Kafr El Dawar Home Textiles',      N'Egypt',         N'Kafr El Dawar',N'Egypt - Alexandria and Canal','Local',N'Retail Brand',30,12,3),
 (59,N'Suez Fabric Traders',              N'Egypt',         N'Suez',        N'Egypt - Alexandria and Canal','Local',N'Wholesaler',15,12,2),
 (60,N'Ismailia Knits Co.',               N'Egypt',         N'Ismailia',    N'Egypt - Alexandria and Canal','Local',N'Garment Manufacturer',30,11,3)
) v(Id, Nm, Ctry, City, Rgn, Mkt, Seg, Cr, Sp, W);

CREATE TABLE dbo.TEX_DIM_RAW_MATERIAL (
  MaterialId     INT           NOT NULL PRIMARY KEY,
  MaterialName   NVARCHAR(60)  NOT NULL,
  MaterialType   NVARCHAR(30)  NOT NULL,
  Uom            VARCHAR(5)    NOT NULL,
  IsImported     BIT           NOT NULL,
  BaseRateEGP    DECIMAL(12,2) NOT NULL,   -- per KG, Jan 2024
  MinPOQty       INT           NOT NULL,
  MaxPOQty       INT           NOT NULL,
  PurchaseWeight INT           NOT NULL
);
INSERT dbo.TEX_DIM_RAW_MATERIAL VALUES
 ( 1,N'Egyptian Cotton - Giza Long Staple',N'Cotton',           'KG',0, 140, 20000,120000,10),
 ( 2,N'Upland Cotton - Imported (USA)',   N'Cotton',            'KG',1, 115, 50000,200000, 4),
 ( 3,N'Upland Cotton - Imported (Greece)',N'Cotton',            'KG',1, 110, 50000,200000, 3),
 ( 4,N'Polyester Staple Fibre',           N'Synthetic Fibre',   'KG',0,  75, 10000, 60000, 4),
 ( 5,N'Viscose Staple Fibre',             N'Synthetic Fibre',   'KG',1,  90, 10000, 50000, 2),
 ( 6,N'Reactive Dyes',                    N'Dyes and Chemicals','KG',1, 560,   500,  5000, 3),
 ( 7,N'Disperse Dyes',                    N'Dyes and Chemicals','KG',1, 640,   300,  3000, 2),
 ( 8,N'Textile Auxiliaries',              N'Dyes and Chemicals','KG',0, 125,  2000, 15000, 3),
 ( 9,N'Packing Material',                 N'Packing',           'KG',0,  40,  3000, 20000, 3),
 (10,N'Sewing Thread',                    N'Accessories',       'KG',0, 360,   500,  4000, 2);

CREATE TABLE dbo.TEX_DIM_SUPPLIER (
  SupplierId    INT          NOT NULL PRIMARY KEY,
  SupplierName  NVARCHAR(80) NOT NULL,
  Country       NVARCHAR(40) NOT NULL,
  City          NVARCHAR(40) NOT NULL,
  MaterialId    INT          NOT NULL   -- what it supplies
);
INSERT dbo.TEX_DIM_SUPPLIER VALUES
 ( 1,N'Delta Cotton Ginning Co.',          N'Egypt',        N'Kafr El Sheikh', 1),
 ( 2,N'Upper Egypt Ginners',               N'Egypt',        N'Minya',          1),
 ( 3,N'Fayoum Cotton Traders',             N'Egypt',        N'Fayoum',         1),
 ( 4,N'Gulf Coast Cotton Merchants Inc',   N'United States',N'Memphis',        2),
 ( 5,N'Delta Fibre Trading LLC',           N'United States',N'Houston',        2),
 ( 6,N'Thessaly Cotton Exports SA',        N'Greece',       N'Larissa',        3),
 ( 7,N'Suez Polyester Industries',         N'Egypt',        N'Suez',           4),
 ( 8,N'Egyptian Synthetic Fibres Co.',     N'Egypt',        N'Alexandria',     4),
 ( 9,N'Java Viscose Trading Pte Ltd',      N'Singapore',    N'Singapore',      5),
 (10,N'Rhine Colour Chemicals GmbH',       N'Germany',      N'Frankfurt',      6),
 (11,N'Zhejiang Huacai Dyestuff Co Ltd',   N'China',        N'Hangzhou',       7),
 (12,N'Nile Chemicals Co.',                N'Egypt',        N'Cairo',          8),
 (13,N'Borg El Arab Chem Traders',         N'Egypt',        N'Alexandria',     8),
 (14,N'Sadat City Packaging',              N'Egypt',        N'Sadat City',     9),
 (15,N'Alex Corrugated Boxes',             N'Egypt',        N'Alexandria',     9),
 (16,N'Cairo Thread Industries',           N'Egypt',        N'Cairo',         10);

/* -------------------------------------------------------- day calendar */
-- Export textile season: strong August to November, weak around Eid and in February.
IF OBJECT_ID('tempdb..#cal') IS NOT NULL DROP TABLE #cal;
SELECT x.d, x.mi, MONTH(x.d) AS MonthNo,
       ISNULL(CAST(c.IsWorkingDay AS INT), CASE WHEN DATEDIFF(DAY, '19000101', x.d) % 7 = 4 THEN 0 ELSE 1 END) AS working,   -- Friday off
       ISNULL(c.UsdEgpRate, 30.90) AS fx,
       CAST(ROUND(22 * CHOOSE(MONTH(x.d), 0.95,0.90,1.00,0.95,1.00,0.92,1.05,1.15,1.20,1.15,1.05,0.95)
                     * (1 + 0.0075 * x.mi)
                     * (0.75 + 0.5 * (CAST(ABS(CHECKSUM(NEWID()) % 1000000) AS FLOAT) / 1000000.0)), 0) AS INT) AS lines
INTO #cal
FROM (SELECT DATEADD(DAY, n, @OrderStart) AS d, DATEDIFF(MONTH, @Start, DATEADD(DAY, n, @OrderStart)) AS mi
      FROM #n WHERE n <= DATEDIFF(DAY, @OrderStart, @End)) x
LEFT JOIN dbo.DIM_CALENDAR c ON c.CalendarDate = x.d;
CREATE UNIQUE CLUSTERED INDEX ix_cal ON #cal(d);

/* --------------------------------------------------- orders and sales */
IF OBJECT_ID('tempdb..#cw') IS NOT NULL DROP TABLE #cw;
SELECT CustomerId, Market,
       SUM(SalesWeight) OVER (PARTITION BY Market ORDER BY CustomerId ROWS UNBOUNDED PRECEDING) - SalesWeight AS cLo,
       SUM(SalesWeight) OVER (PARTITION BY Market ORDER BY CustomerId ROWS UNBOUNDED PRECEDING) AS cHi,
       SUM(SalesWeight) OVER (PARTITION BY Market) AS tot
INTO #cw FROM dbo.TEX_DIM_CUSTOMER;

IF OBJECT_ID('tempdb..#pw') IS NOT NULL DROP TABLE #pw;
SELECT ProductId, Market,
       SUM(SalesWeight) OVER (PARTITION BY Market ORDER BY ProductId ROWS UNBOUNDED PRECEDING) - SalesWeight AS cLo,
       SUM(SalesWeight) OVER (PARTITION BY Market ORDER BY ProductId ROWS UNBOUNDED PRECEDING) AS cHi,
       SUM(SalesWeight) OVER (PARTITION BY Market) AS tot
INTO #pw
FROM (SELECT ProductId, SalesWeight, 'Export' AS Market FROM dbo.TEX_DIM_PRODUCT WHERE MarketType IN ('Export','Both')
      UNION ALL
      SELECT ProductId, SalesWeight, 'Local' FROM dbo.TEX_DIM_PRODUCT WHERE MarketType IN ('Local','Both')) p;

IF OBJECT_ID('tempdb..#ol') IS NOT NULL DROP TABLE #ol;
SELECT c.d AS OrderDate, c.mi, c.fx, n.n AS LineIdx,
       CAST(ABS(CHECKSUM(NEWID()) % 1000000) AS FLOAT) / 1000000.0 AS r1,
       CAST(ABS(CHECKSUM(NEWID()) % 1000000) AS FLOAT) / 1000000.0 AS r2,
       CAST(ABS(CHECKSUM(NEWID()) % 1000000) AS FLOAT) / 1000000.0 AS r3,
       CAST(ABS(CHECKSUM(NEWID()) % 1000000) AS FLOAT) / 1000000.0 AS r4,
       CAST(ABS(CHECKSUM(NEWID()) % 1000000) AS FLOAT) / 1000000.0 AS r5,
       CAST(ABS(CHECKSUM(NEWID()) % 1000000) AS FLOAT) / 1000000.0 AS r6,
       CAST(ABS(CHECKSUM(NEWID()) % 1000000) AS FLOAT) / 1000000.0 AS r7,
       CAST(ABS(CHECKSUM(NEWID()) % 1000000) AS FLOAT) / 1000000.0 AS r8,
       CAST(ABS(CHECKSUM(NEWID()) % 1000000) AS FLOAT) / 1000000.0 AS r9,
       CAST(ABS(CHECKSUM(NEWID()) % 1000000) AS FLOAT) / 1000000.0 AS r10,
       CAST(ABS(CHECKSUM(NEWID()) % 1000000) AS FLOAT) / 1000000.0 AS r11,
       CAST(ABS(CHECKSUM(NEWID()) % 1000000) AS FLOAT) / 1000000.0 AS r12,
       CAST(ABS(CHECKSUM(NEWID()) % 1000000) AS FLOAT) / 1000000.0 AS r13,
       CAST(ABS(CHECKSUM(NEWID()) % 1000000) AS FLOAT) / 1000000.0 AS r14
INTO #ol
FROM #cal c JOIN #n n ON n.n < c.lines
WHERE c.working = 1;

IF OBJECT_ID('tempdb..#o') IS NOT NULL DROP TABLE #o;
SELECT o.*, m.Market, cw.CustomerId, pw.ProductId,
       cu.SalespersonId, cu.CreditDays, p.Category, p.Uom, p.StdCostUSD,
       q.OrderQty, pr.UnitPriceUSD,
       DATEADD(DAY, p.LeadTimeMinDays + CAST((p.LeadTimeMaxDays - p.LeadTimeMinDays) * 0.65 AS INT), o.OrderDate) AS DueDate,
       CASE WHEN DATEDIFF(DAY, '19000101', s.ps0) % 7 = 4 THEN DATEADD(DAY, 1, s.ps0) ELSE s.ps0 END AS PlannedShip,   -- no shipping on Friday
       CASE WHEN o.r7 < 0.03 THEN 1 ELSE 0 END AS IsCancelled,
       CASE WHEN o.r8 < 0.12 THEN 0.95 + 0.05 * (o.r8 / 0.12) ELSE 1.0 END AS ShipPct
INTO #o
FROM #ol o
CROSS APPLY (SELECT CASE WHEN o.r1 < 0.70 THEN 'Export' ELSE 'Local' END AS Market) m
JOIN #cw cw ON cw.Market = m.Market AND FLOOR(o.r2 * cw.tot) >= cw.cLo AND FLOOR(o.r2 * cw.tot) < cw.cHi
JOIN #pw pw ON pw.Market = m.Market AND FLOOR(o.r3 * pw.tot) >= pw.cLo AND FLOOR(o.r3 * pw.tot) < pw.cHi
JOIN dbo.TEX_DIM_CUSTOMER cu ON cu.CustomerId = cw.CustomerId
JOIN dbo.TEX_DIM_PRODUCT p   ON p.ProductId = pw.ProductId
CROSS APPLY (SELECT CAST(ROUND((p.MinOrderQty + (p.MaxOrderQty - p.MinOrderQty) * POWER(o.r4, 1.5)) / 50.0, 0) * 50 AS DECIMAL(14,2)) AS OrderQty) q
CROSS APPLY (SELECT CAST(p.ListPriceUSD * (1 + 0.035 * o.mi / 12.0) * (0.92 + 0.16 * o.r5) AS DECIMAL(10,4)) AS UnitPriceUSD) pr
-- delivery gets a little more punctual over time
CROSS APPLY (SELECT DATEADD(DAY, p.LeadTimeMinDays + CAST((p.LeadTimeMaxDays - p.LeadTimeMinDays) * POWER(o.r6, 2) * 1.1
                                  * (1 - 0.08 * CASE WHEN o.mi > 0 THEN o.mi ELSE 0 END / 36.0) AS INT), o.OrderDate) AS ps0) s;

CREATE TABLE dbo.TEX_FACT_SALES_ORDERS (
  OrderLineId    INT IDENTITY(1,1) PRIMARY KEY,
  OrderNo        VARCHAR(20)   NOT NULL,
  OrderDate      DATE          NOT NULL,
  CustomerId     INT           NOT NULL,
  ProductId      INT           NOT NULL,
  SalespersonId  INT           NOT NULL,
  Market         VARCHAR(10)   NOT NULL,   -- Export / Local
  OrderQty       DECIMAL(14,2) NOT NULL,
  Uom            VARCHAR(5)    NOT NULL,
  UnitPriceUSD   DECIMAL(10,4) NOT NULL,
  OrderValueUSD  DECIMAL(16,2) NOT NULL,
  ExchangeRate   DECIMAL(10,4) NOT NULL,   -- USD to EGP on the order date
  OrderValueEGP  DECIMAL(18,2) NOT NULL,
  DueDate        DATE          NOT NULL,   -- promised ship date
  ShipDate       DATE          NULL,       -- filled once shipped
  ShippedQty     DECIMAL(14,2) NULL,
  DelayDays      INT           NULL,       -- days shipped after DueDate (0 = on time)
  OrderStatus    VARCHAR(20)   NOT NULL    -- Confirmed / In Production / Shipped / Cancelled
);
INSERT dbo.TEX_FACT_SALES_ORDERS (OrderNo, OrderDate, CustomerId, ProductId, SalespersonId, Market, OrderQty, Uom, UnitPriceUSD,
       OrderValueUSD, ExchangeRate, OrderValueEGP, DueDate, ShipDate, ShippedQty, DelayDays, OrderStatus)
SELECT CONCAT('SO-', CONVERT(CHAR(6), o.OrderDate, 12), '-', RIGHT(CONCAT('00', o.LineIdx + 1), 3)),
       o.OrderDate, o.CustomerId, o.ProductId, o.SalespersonId, o.Market, o.OrderQty, o.Uom, o.UnitPriceUSD,
       CAST(o.OrderQty * o.UnitPriceUSD AS DECIMAL(16,2)), o.fx, CAST(o.OrderQty * o.UnitPriceUSD * o.fx AS DECIMAL(18,2)),
       o.DueDate,
       CASE WHEN st.S = 'Shipped' THEN o.PlannedShip END,
       CASE WHEN st.S = 'Shipped' THEN CAST(o.OrderQty * o.ShipPct AS DECIMAL(14,2)) END,
       CASE WHEN st.S = 'Shipped' THEN CASE WHEN o.PlannedShip > o.DueDate THEN DATEDIFF(DAY, o.DueDate, o.PlannedShip) ELSE 0 END END,
       st.S
FROM #o o
CROSS APPLY (SELECT CASE WHEN o.IsCancelled = 1 THEN 'Cancelled'
                         WHEN o.PlannedShip <= @End THEN 'Shipped'
                         WHEN DATEDIFF(DAY, o.OrderDate, @End) > 7 THEN 'In Production'
                         ELSE 'Confirmed' END AS S) st
WHERE o.OrderDate >= @Start;

CREATE TABLE dbo.TEX_FACT_SALES (
  SalesLineId          INT IDENTITY(1,1) PRIMARY KEY,
  InvoiceNo            VARCHAR(20)   NOT NULL,
  InvoiceDate          DATE          NOT NULL,   -- = ship date
  OrderNo              VARCHAR(20)   NOT NULL,
  CustomerId           INT           NOT NULL,
  ProductId            INT           NOT NULL,
  SalespersonId        INT           NOT NULL,
  Market               VARCHAR(10)   NOT NULL,
  Currency             CHAR(3)       NOT NULL,   -- USD for export, EGP for local
  Qty                  DECIMAL(14,2) NOT NULL,
  Uom                  VARCHAR(5)    NOT NULL,
  UnitPriceUSD         DECIMAL(10,4) NOT NULL,
  GrossAmountUSD       DECIMAL(16,2) NOT NULL,
  DiscountUSD          DECIMAL(16,2) NOT NULL,
  NetAmountUSD         DECIMAL(16,2) NOT NULL,
  ExchangeRate         DECIMAL(10,4) NOT NULL,   -- USD to EGP on the invoice date
  NetAmountEGP         DECIMAL(18,2) NOT NULL,
  CostEGP              DECIMAL(18,2) NOT NULL,
  GrossProfitEGP       DECIMAL(18,2) NOT NULL,
  ShipmentMode         VARCHAR(10)   NOT NULL,   -- Sea / Air / Road
  PortOfLoading        NVARCHAR(40)  NOT NULL,
  PaymentDueDate       DATE          NOT NULL,
  PaymentStatus        VARCHAR(10)   NOT NULL,   -- Received / Pending / Overdue
  PaymentReceivedDate  DATE          NULL
);
INSERT dbo.TEX_FACT_SALES (InvoiceNo, InvoiceDate, OrderNo, CustomerId, ProductId, SalespersonId, Market, Currency, Qty, Uom,
       UnitPriceUSD, GrossAmountUSD, DiscountUSD, NetAmountUSD, ExchangeRate, NetAmountEGP, CostEGP, GrossProfitEGP,
       ShipmentMode, PortOfLoading, PaymentDueDate, PaymentStatus, PaymentReceivedDate)
SELECT CONCAT('INV-', CONVERT(CHAR(6), o.PlannedShip, 12), '-',
              RIGHT(CONCAT('00', ROW_NUMBER() OVER (PARTITION BY o.PlannedShip ORDER BY o.OrderDate, o.LineIdx)), 3)),
       o.PlannedShip,
       CONCAT('SO-', CONVERT(CHAR(6), o.OrderDate, 12), '-', RIGHT(CONCAT('00', o.LineIdx + 1), 3)),
       o.CustomerId, o.ProductId, o.SalespersonId, o.Market,
       CASE WHEN o.Market = 'Export' THEN 'USD' ELSE 'EGP' END,
       a.Qty, o.Uom, o.UnitPriceUSD, a.Gross, a.Disc, a.Gross - a.Disc, ci.fx,
       b.NetEGP, b.CostEGP, b.NetEGP - b.CostEGP,
       sm.Mode,
       CASE WHEN sm.Mode = 'Road' THEN N'Mill Gate El Mahalla'
            WHEN sm.Mode = 'Air'  THEN N'Cairo Airport'
            WHEN o.r14 < 0.6      THEN N'Alexandria Port'
            ELSE N'Damietta Port' END,
       pay.Due, pay.Status,
       CASE WHEN pay.Status <> 'Received' THEN NULL
            WHEN pay.Due <= @End THEN
              CASE WHEN DATEADD(DAY, CAST(-5 + 25 * o.r12 AS INT), pay.Due) > @End THEN @End
                   WHEN DATEADD(DAY, CAST(-5 + 25 * o.r12 AS INT), pay.Due) < o.PlannedShip THEN o.PlannedShip
                   ELSE DATEADD(DAY, CAST(-5 + 25 * o.r12 AS INT), pay.Due) END
            ELSE DATEADD(DAY, CAST(DATEDIFF(DAY, o.PlannedShip, @End) * o.r12 AS INT), o.PlannedShip) END
FROM #o o
JOIN #cal ci ON ci.d = o.PlannedShip
CROSS APPLY (SELECT CAST(o.OrderQty * o.ShipPct AS DECIMAL(14,2)) AS Qty) q
CROSS APPLY (SELECT q.Qty AS Qty,
                    CAST(q.Qty * o.UnitPriceUSD AS DECIMAL(16,2)) AS Gross,
                    CAST(q.Qty * o.UnitPriceUSD *
                         CASE WHEN o.Market = 'Export' THEN CASE WHEN o.r9 < 0.4 THEN o.r9 / 0.4 * 0.03 ELSE 0 END
                              ELSE CASE WHEN o.r9 < 0.5 THEN o.r9 / 0.5 * 0.05 ELSE 0 END END AS DECIMAL(16,2)) AS Disc) a
CROSS APPLY (SELECT CAST((a.Gross - a.Disc) * ci.fx AS DECIMAL(18,2)) AS NetEGP,
                    CAST(a.Qty * o.StdCostUSD * (1 + 0.03 * ci.mi / 12.0) * ci.fx * (0.95 + 0.10 * o.r11) AS DECIMAL(18,2)) AS CostEGP) b
CROSS APPLY (SELECT CASE WHEN o.Market = 'Local' THEN 'Road'
                         WHEN o.r13 < CASE WHEN o.Category = N'Garments' THEN 0.30 ELSE 0.12 END THEN 'Air'
                         ELSE 'Sea' END AS Mode) sm
CROSS APPLY (SELECT DATEADD(DAY, o.CreditDays, o.PlannedShip) AS Due) d0
CROSS APPLY (SELECT d0.Due AS Due,
                    CASE WHEN d0.Due <= @End
                         THEN CASE WHEN o.r10 < CASE WHEN DATEDIFF(DAY, d0.Due, @End) > 120 THEN 0.995 ELSE 0.90 END
                                   THEN 'Received' ELSE 'Overdue' END
                         ELSE CASE WHEN o.r10 < 0.10 THEN 'Received' ELSE 'Pending' END END AS Status) pay
WHERE o.IsCancelled = 0 AND o.PlannedShip BETWEEN @Start AND @End;

CREATE INDEX ix_tex_sales_date ON dbo.TEX_FACT_SALES (InvoiceDate) INCLUDE (CustomerId, ProductId, SalespersonId, NetAmountUSD, NetAmountEGP);
CREATE INDEX ix_tex_orders_date ON dbo.TEX_FACT_SALES_ORDERS (OrderDate) INCLUDE (CustomerId, ProductId, OrderValueUSD, OrderStatus);

/* ---------------------------------------------------------- production */
IF OBJECT_ID('tempdb..#up') IS NOT NULL DROP TABLE #up;
SELECT ProductId, UnitId,
       ROW_NUMBER() OVER (PARTITION BY UnitId ORDER BY ProductId) - 1 AS rn,
       COUNT(*) OVER (PARTITION BY UnitId) AS cnt
INTO #up FROM dbo.TEX_DIM_PRODUCT;

IF OBJECT_ID('tempdb..#pr') IS NOT NULL DROP TABLE #pr;
SELECT c.CalendarDate AS d, c.MonthNo, DATEDIFF(MONTH, @Start, c.CalendarDate) AS mi,
       m.MachineId, m.UnitId, m.CapacityPerShift AS Cap, m.Uom, s.ShiftCode,
       CAST(ABS(CHECKSUM(NEWID()) % 1000000) AS FLOAT) / 1000000.0 AS r1,
       CAST(ABS(CHECKSUM(NEWID()) % 1000000) AS FLOAT) / 1000000.0 AS r2,
       CAST(ABS(CHECKSUM(NEWID()) % 1000000) AS FLOAT) / 1000000.0 AS r3,
       CAST(ABS(CHECKSUM(NEWID()) % 1000000) AS FLOAT) / 1000000.0 AS r4,
       CAST(ABS(CHECKSUM(NEWID()) % 1000000) AS FLOAT) / 1000000.0 AS r5
INTO #pr
FROM dbo.DIM_CALENDAR c
CROSS JOIN dbo.TEX_DIM_MACHINE m
CROSS JOIN (VALUES ('A'), ('B'), ('C')) s(ShiftCode)
WHERE c.CalendarDate BETWEEN @Start AND @End AND c.IsWorkingDay = 1;

CREATE TABLE dbo.TEX_FACT_PRODUCTION (
  ProductionId     INT IDENTITY(1,1) PRIMARY KEY,
  ProductionDate   DATE          NOT NULL,
  ShiftCode        CHAR(1)       NOT NULL,   -- A / B / C (C = night)
  UnitId           INT           NOT NULL,
  MachineId        INT           NOT NULL,
  ProductId        INT           NOT NULL,
  PlannedQty       DECIMAL(12,2) NOT NULL,   -- rated capacity for the shift
  ActualQty        DECIMAL(12,2) NOT NULL,
  Uom              VARCHAR(5)    NOT NULL,
  EfficiencyPct    DECIMAL(6,2)  NOT NULL,   -- ActualQty / PlannedQty * 100
  RunMinutes       INT           NOT NULL,
  DowntimeMinutes  INT           NOT NULL,
  DowntimeReason   NVARCHAR(40)  NULL,
  WastageQty       DECIMAL(12,2) NOT NULL
);
INSERT dbo.TEX_FACT_PRODUCTION (ProductionDate, ShiftCode, UnitId, MachineId, ProductId, PlannedQty, ActualQty, Uom,
       EfficiencyPct, RunMinutes, DowntimeMinutes, DowntimeReason, WastageQty)
SELECT pr.d, pr.ShiftCode, pr.UnitId, pr.MachineId, up.ProductId, pr.Cap, b.Act, pr.Uom,
       CAST(b.Act * 100.0 / pr.Cap AS DECIMAL(6,2)),
       480 - a.dt, a.dt, a.reason,
       CAST(b.Act * CASE pr.UnitId WHEN 1 THEN 0.07 + 0.03 * pr.r5 WHEN 2 THEN 0.015 + 0.015 * pr.r5
                                   WHEN 3 THEN 0.02 + 0.02 * pr.r5 ELSE 0.01 + 0.015 * pr.r5 END AS DECIMAL(12,2))
FROM #pr pr
JOIN #up up ON up.UnitId = pr.UnitId AND up.rn = (pr.MachineId * 7 + pr.mi + 12) % up.cnt
CROSS APPLY (SELECT
   CASE WHEN pr.r2 < 0.05 THEN 60 + CAST(240 * pr.r3 AS INT)
        WHEN pr.r2 < 0.09 AND pr.MonthNo IN (6,7,8) THEN 60 + CAST(120 * pr.r3 AS INT)
        ELSE CAST(30 * pr.r3 * pr.r3 AS INT) END AS dt,
   CASE WHEN pr.r2 < 0.05 THEN CHOOSE(1 + CAST(FLOOR(pr.r4 * 5) AS INT),
                                      N'Mechanical Breakdown',N'Electrical Fault',N'Material Shortage',N'Changeover',N'No Operator')
        WHEN pr.r2 < 0.09 AND pr.MonthNo IN (6,7,8) THEN N'Power Outage'
        WHEN CAST(30 * pr.r3 * pr.r3 AS INT) >= 15 THEN N'Minor Stoppage' END AS reason,
   CASE pr.UnitId WHEN 1 THEN 0.93 WHEN 2 THEN 0.86 WHEN 3 THEN 0.81 ELSE 0.79 END
     + 0.008 * pr.mi / 12.0
     - CASE WHEN pr.ShiftCode = 'C' THEN 0.03 ELSE 0 END
     + (pr.r1 - 0.5) * 0.10 AS e0) a
CROSS APPLY (SELECT CAST(pr.Cap * CASE WHEN a.e0 > 0.99 THEN 0.99 ELSE a.e0 END * (480 - a.dt) / 480.0 AS DECIMAL(12,2)) AS Act) b;

CREATE INDEX ix_tex_prod_date ON dbo.TEX_FACT_PRODUCTION (ProductionDate) INCLUDE (UnitId, MachineId, ProductId, PlannedQty, ActualQty, WastageQty);

/* ------------------------------------------------------------- quality */
IF OBJECT_ID('tempdb..#q') IS NOT NULL DROP TABLE #q;
SELECT ProductionDate AS d, UnitId, ProductId, Uom, SUM(ActualQty) AS Insp,
       DATEDIFF(MONTH, @Start, ProductionDate) AS mi,
       CAST(ABS(CHECKSUM(NEWID()) % 1000000) AS FLOAT) / 1000000.0 AS r1,
       CAST(ABS(CHECKSUM(NEWID()) % 1000000) AS FLOAT) / 1000000.0 AS r2,
       CAST(ABS(CHECKSUM(NEWID()) % 1000000) AS FLOAT) / 1000000.0 AS r3
INTO #q
FROM dbo.TEX_FACT_PRODUCTION
GROUP BY ProductionDate, UnitId, ProductId, Uom;

CREATE TABLE dbo.TEX_FACT_QUALITY (
  InspectionId    INT IDENTITY(1,1) PRIMARY KEY,
  InspectionDate  DATE          NOT NULL,
  UnitId          INT           NOT NULL,
  ProductId       INT           NOT NULL,
  InspectedQty    DECIMAL(14,2) NOT NULL,
  PassedQty       DECIMAL(14,2) NOT NULL,   -- A grade
  SecondGradeQty  DECIMAL(14,2) NOT NULL,   -- B grade, sold at a discount
  RejectedQty     DECIMAL(14,2) NOT NULL,
  Uom             VARCHAR(5)    NOT NULL,
  TopDefect       NVARCHAR(40)  NOT NULL
);
INSERT dbo.TEX_FACT_QUALITY (InspectionDate, UnitId, ProductId, InspectedQty, PassedQty, SecondGradeQty, RejectedQty, Uom, TopDefect)
SELECT q.d, q.UnitId, q.ProductId, q.Insp, q.Insp - x.Sec - x.Rej, x.Sec, x.Rej, q.Uom,
       CASE q.UnitId
         WHEN 1 THEN CHOOSE(1 + CAST(FLOOR(q.r3 * 4) AS INT), N'Neps',N'Thick and Thin Places',N'Hairiness',N'Count Variation')
         WHEN 2 THEN CHOOSE(1 + CAST(FLOOR(q.r3 * 4) AS INT), N'Broken Ends',N'Missing Picks',N'Starting Marks',N'Oil Stains')
         WHEN 3 THEN CHOOSE(1 + CAST(FLOOR(q.r3 * 4) AS INT), N'Shade Variation',N'Print Misregistration',N'Uneven Dyeing',N'Crease Marks')
         ELSE        CHOOSE(1 + CAST(FLOOR(q.r3 * 4) AS INT), N'Open Seam',N'Measurement Out',N'Stain',N'Broken Stitch') END
FROM #q q
CROSS APPLY (SELECT CAST(q.Insp * (0.012 + 0.02 * q.r1) * (1 - 0.06 * q.mi / 12.0) AS DECIMAL(14,2)) AS Rej,
                    CAST(q.Insp * (0.01 + 0.04 * q.r2) AS DECIMAL(14,2)) AS Sec) x;

/* ----------------------------------------------------------- purchases */
IF OBJECT_ID('tempdb..#mw') IS NOT NULL DROP TABLE #mw;
SELECT MaterialId,
       SUM(PurchaseWeight) OVER (ORDER BY MaterialId ROWS UNBOUNDED PRECEDING) - PurchaseWeight AS cLo,
       SUM(PurchaseWeight) OVER (ORDER BY MaterialId ROWS UNBOUNDED PRECEDING) AS cHi,
       SUM(PurchaseWeight) OVER () AS tot
INTO #mw FROM dbo.TEX_DIM_RAW_MATERIAL;

IF OBJECT_ID('tempdb..#sm') IS NOT NULL DROP TABLE #sm;
SELECT SupplierId, MaterialId,
       ROW_NUMBER() OVER (PARTITION BY MaterialId ORDER BY SupplierId) - 1 AS rn,
       COUNT(*) OVER (PARTITION BY MaterialId) AS cnt
INTO #sm FROM dbo.TEX_DIM_SUPPLIER;

IF OBJECT_ID('tempdb..#po') IS NOT NULL DROP TABLE #po;
SELECT c.CalendarDate AS d, c.MonthNo, DATEDIFF(MONTH, @Start, c.CalendarDate) AS mi, n.n AS LineIdx,
       CAST(ABS(CHECKSUM(NEWID()) % 1000000) AS FLOAT) / 1000000.0 AS r1,
       CAST(ABS(CHECKSUM(NEWID()) % 1000000) AS FLOAT) / 1000000.0 AS r2,
       CAST(ABS(CHECKSUM(NEWID()) % 1000000) AS FLOAT) / 1000000.0 AS r3,
       CAST(ABS(CHECKSUM(NEWID()) % 1000000) AS FLOAT) / 1000000.0 AS r4,
       CAST(ABS(CHECKSUM(NEWID()) % 1000000) AS FLOAT) / 1000000.0 AS r5
INTO #po
FROM dbo.DIM_CALENDAR c
JOIN #n n ON n.n < 3 + (DATEDIFF(DAY, '19000101', c.CalendarDate) % 5)
WHERE c.CalendarDate BETWEEN @Start AND @End AND c.IsWorkingDay = 1;

CREATE TABLE dbo.TEX_FACT_PURCHASES (
  PurchaseId           INT IDENTITY(1,1) PRIMARY KEY,
  PONumber             VARCHAR(20)   NOT NULL,
  PODate               DATE          NOT NULL,
  SupplierId           INT           NOT NULL,
  MaterialId           INT           NOT NULL,
  QtyKg                DECIMAL(14,2) NOT NULL,
  RatePerKgEGP         DECIMAL(12,2) NOT NULL,
  AmountEGP            DECIMAL(18,2) NOT NULL,
  ExpectedReceiptDate  DATE          NOT NULL,
  ReceivedDate         DATE          NULL,
  POStatus             VARCHAR(12)   NOT NULL   -- Received / In Transit / Open
);
INSERT dbo.TEX_FACT_PURCHASES (PONumber, PODate, SupplierId, MaterialId, QtyKg, RatePerKgEGP, AmountEGP, ExpectedReceiptDate, ReceivedDate, POStatus)
SELECT CONCAT('PO-', CONVERT(CHAR(6), p.d, 12), '-', RIGHT(CONCAT('0', p.LineIdx + 1), 2)),
       p.d, sm.SupplierId, mw.MaterialId, a.Qty, a.Rate, CAST(a.Qty * a.Rate AS DECIMAL(18,2)), a.Exp,
       CASE WHEN a.Exp <= @End THEN a.Exp END,
       CASE WHEN a.Exp <= @End THEN 'Received' WHEN m.IsImported = 1 THEN 'In Transit' ELSE 'Open' END
FROM #po p
JOIN #mw mw ON FLOOR(p.r1 * mw.tot) >= mw.cLo AND FLOOR(p.r1 * mw.tot) < mw.cHi
JOIN dbo.TEX_DIM_RAW_MATERIAL m ON m.MaterialId = mw.MaterialId
JOIN #sm sm ON sm.MaterialId = mw.MaterialId AND sm.rn = CAST(FLOOR(p.r2 * sm.cnt) AS INT)
CROSS APPLY (SELECT
   CAST(ROUND((m.MinPOQty + (m.MaxPOQty - m.MinPOQty) * p.r3) / 100.0, 0) * 100 AS DECIMAL(14,2)) AS Qty,
   -- cotton is cheaper after the September harvest and dearer before it
   CAST(m.BaseRateEGP * (1 + 0.10 * p.mi / 12.0) * CASE WHEN p.d >= '2024-03-06' THEN 1.35 ELSE 1.0 END
        * CASE WHEN m.MaterialType = N'Cotton' AND p.MonthNo IN (9,10,11,12,1) THEN 0.94
               WHEN m.MaterialType = N'Cotton' AND p.MonthNo IN (5,6,7,8) THEN 1.07 ELSE 1.0 END
        * (0.95 + 0.10 * p.r4) AS DECIMAL(12,2)) AS Rate,
   DATEADD(DAY, CASE WHEN m.IsImported = 1 THEN 25 + CAST(30 * p.r5 AS INT) ELSE 3 + CAST(10 * p.r5 AS INT) END, p.d) AS Exp) a;

/* ----------------------------------------------------------- inventory */
IF OBJECT_ID('tempdb..#snap') IS NOT NULL DROP TABLE #snap;
SELECT CalendarDate AS SnapshotDate, DATEDIFF(MONTH, @Start, CalendarDate) AS mi INTO #snap
FROM dbo.DIM_CALENDAR
WHERE CalendarDate = EOMONTH(CalendarDate) AND CalendarDate BETWEEN @Start AND @End
UNION SELECT @End, DATEDIFF(MONTH, @Start, @End) WHERE @End <> EOMONTH(@End);

IF OBJECT_ID('tempdb..#inv') IS NOT NULL DROP TABLE #inv;
SELECT s.SnapshotDate, 'Raw Material' AS ItemType, m.MaterialId AS ItemId, CONCAT('RM-', m.MaterialId) AS ItemCode,
       m.MaterialName AS ItemName, m.MaterialType AS Category, m.Uom,
       CAST((m.MinPOQty + m.MaxPOQty) / 2.0 * 3 * (0.7 + 0.6 * (CAST(ABS(CHECKSUM(NEWID()) % 1000000) AS FLOAT) / 1000000.0))
            * (1 + 0.0075 * s.mi) AS DECIMAL(14,2)) AS Qty,
       CAST(m.BaseRateEGP * (1 + 0.10 * s.mi / 12.0) * CASE WHEN s.SnapshotDate >= '2024-03-06' THEN 1.35 ELSE 1.0 END AS DECIMAL(12,2)) AS UnitCost
INTO #inv
FROM #snap s CROSS JOIN dbo.TEX_DIM_RAW_MATERIAL m
UNION ALL
SELECT s.SnapshotDate, 'Finished Goods', p.ProductId, p.ProductCode, p.ProductName, p.Category, p.Uom,
       CAST((p.MinOrderQty + p.MaxOrderQty) / 2.0 * 2 * (0.6 + 0.8 * (CAST(ABS(CHECKSUM(NEWID()) % 1000000) AS FLOAT) / 1000000.0))
            * (1 + 0.0075 * s.mi) AS DECIMAL(14,2)),
       CAST(p.StdCostUSD * (1 + 0.03 * s.mi / 12.0) * ISNULL(c.UsdEgpRate, 30.90) AS DECIMAL(12,2))
FROM #snap s CROSS JOIN dbo.TEX_DIM_PRODUCT p
LEFT JOIN dbo.DIM_CALENDAR c ON c.CalendarDate = s.SnapshotDate;

CREATE TABLE dbo.TEX_FACT_INVENTORY (
  SnapshotDate   DATE          NOT NULL,   -- month end (and today for the running month)
  ItemType       VARCHAR(20)   NOT NULL,   -- Raw Material / Finished Goods
  ItemId         INT           NOT NULL,   -- MaterialId or ProductId, by ItemType
  ItemCode       VARCHAR(12)   NOT NULL,
  ItemName       NVARCHAR(80)  NOT NULL,
  Category       NVARCHAR(30)  NOT NULL,
  Uom            VARCHAR(5)    NOT NULL,
  ClosingQty     DECIMAL(14,2) NOT NULL,
  UnitCostEGP    DECIMAL(12,2) NOT NULL,
  StockValueEGP  DECIMAL(18,2) NOT NULL
);
INSERT dbo.TEX_FACT_INVENTORY
SELECT SnapshotDate, ItemType, ItemId, ItemCode, ItemName, Category, Uom, Qty, UnitCost, CAST(Qty * UnitCost AS DECIMAL(18,2))
FROM #inv;

/* ------------------------------------------------------------- targets */
IF OBJECT_ID('tempdb..#sa') IS NOT NULL DROP TABLE #sa;
SELECT DATEFROMPARTS(YEAR(InvoiceDate), MONTH(InvoiceDate), 1) AS M, SalespersonId, SUM(NetAmountUSD) AS Usd
INTO #sa FROM dbo.TEX_FACT_SALES
GROUP BY DATEFROMPARTS(YEAR(InvoiceDate), MONTH(InvoiceDate), 1), SalespersonId;

CREATE TABLE dbo.TEX_FACT_TARGETS (
  TargetMonth    DATE          NOT NULL,   -- first day of the month
  YearMonth      CHAR(7)       NOT NULL,
  SalespersonId  INT           NOT NULL,
  TargetUSD      DECIMAL(16,2) NOT NULL,   -- target on NetAmountUSD of TEX_FACT_SALES
  PRIMARY KEY (TargetMonth, SalespersonId)
);
INSERT dbo.TEX_FACT_TARGETS
SELECT t.M, CONVERT(CHAR(7), t.M, 120), t.SalespersonId, CAST(t.Base * t.f AS DECIMAL(16,2))
FROM (
  SELECT m.M, sp.SalespersonId,
         CASE WHEN m.M < @CurMonth THEN a.Usd ELSE ly.Usd END AS Base,
         CASE WHEN m.M < @CurMonth THEN 0.88 + 0.30 * r.r ELSE 1.12 * (0.97 + 0.08 * r.r) END AS f
  FROM (SELECT DISTINCT MonthStart AS M FROM dbo.DIM_CALENDAR) m
  CROSS JOIN dbo.TEX_DIM_SALESPERSON sp
  CROSS APPLY (SELECT CAST(ABS(CHECKSUM(NEWID()) % 1000000) AS FLOAT) / 1000000.0 AS r) r
  LEFT JOIN #sa a  ON a.M = m.M AND a.SalespersonId = sp.SalespersonId
  LEFT JOIN #sa ly ON ly.M = DATEADD(YEAR, -1, m.M) AND ly.SalespersonId = sp.SalespersonId
) t
WHERE t.Base IS NOT NULL;

/* -------------------------------------------------------------- energy */
IF OBJECT_ID('tempdb..#en') IS NOT NULL DROP TABLE #en;
SELECT c.CalendarDate AS d, c.[Year], c.MonthNo, c.IsWorkingDay, DATEDIFF(MONTH, @Start, c.CalendarDate) AS mi, u.UnitId,
       CAST(ABS(CHECKSUM(NEWID()) % 1000000) AS FLOAT) / 1000000.0 AS r1,
       CAST(ABS(CHECKSUM(NEWID()) % 1000000) AS FLOAT) / 1000000.0 AS r2
INTO #en
FROM dbo.DIM_CALENDAR c CROSS JOIN dbo.TEX_DIM_UNIT u
WHERE c.CalendarDate BETWEEN @Start AND @End;

IF OBJECT_ID('tempdb..#en2') IS NOT NULL DROP TABLE #en2;
SELECT e.d, e.UnitId, e.[Year], e.MonthNo,
       CAST(CASE e.UnitId WHEN 1 THEN 95000 WHEN 2 THEN 60000 WHEN 3 THEN 45000 ELSE 12000 END
            * CASE WHEN e.IsWorkingDay = 1 THEN 1.0 ELSE 0.15 END
            * CASE WHEN e.MonthNo BETWEEN 5 AND 9 THEN 1.08 ELSE 1.0 END
            * (0.9 + 0.2 * e.r1) * (1 + 0.03 * e.mi / 12.0) AS DECIMAL(14,2)) AS Kwh,
       CAST(CASE e.UnitId WHEN 1 THEN 150 WHEN 2 THEN 60 WHEN 3 THEN 950 ELSE 20 END
            * CASE WHEN e.IsWorkingDay = 1 THEN 1.0 ELSE 0.10 END
            * (0.9 + 0.2 * e.r2) AS DECIMAL(12,2)) AS Gas
INTO #en2 FROM #en e;

CREATE TABLE dbo.TEX_FACT_ENERGY (
  EnergyDate          DATE          NOT NULL,
  UnitId              INT           NOT NULL,
  ElectricityKWh      DECIMAL(14,2) NOT NULL,
  GasMMBTU            DECIMAL(12,2) NOT NULL,
  ElectricityCostEGP  DECIMAL(16,2) NOT NULL,
  GasCostEGP          DECIMAL(16,2) NOT NULL,
  TotalEnergyCostEGP  DECIMAL(16,2) NOT NULL,
  PRIMARY KEY (EnergyDate, UnitId)
);
INSERT dbo.TEX_FACT_ENERGY
SELECT e.d, e.UnitId, e.Kwh, e.Gas, x.Ec, x.Gc, x.Ec + x.Gc
FROM #en2 e
CROSS APPLY (SELECT
   CAST(e.Kwh * (CASE WHEN e.[Year] = 2024 THEN 1.80 WHEN e.[Year] = 2025 THEN 2.30 ELSE 2.50 END
                 + CASE WHEN e.MonthNo BETWEEN 6 AND 8 THEN 0.10 ELSE 0 END) AS DECIMAL(16,2)) AS Ec,
   CAST(e.Gas * CASE WHEN e.[Year] = 2024 THEN 450 WHEN e.[Year] = 2025 THEN 560 ELSE 600 END AS DECIMAL(16,2)) AS Gc) x;

/* --------------------------------------------------------------- views */
EXEC (N'CREATE VIEW dbo.VW_TEX_SALES AS
SELECT s.SalesLineId, s.InvoiceNo, s.InvoiceDate, c.[Year], c.MonthNo, c.[MonthName], c.YearMonth, c.FiscalYear,
       s.OrderNo, cu.CustomerCode, cu.CustomerName, cu.Country, cu.Region, cu.Segment, s.Market, s.Currency,
       sp.SalespersonName, sp.SalesTeam,
       p.ProductCode, p.ProductName, p.Category, p.SubCategory,
       s.Qty, s.Uom, s.UnitPriceUSD, s.GrossAmountUSD, s.DiscountUSD, s.NetAmountUSD, s.ExchangeRate,
       s.NetAmountEGP, s.CostEGP, s.GrossProfitEGP, s.ShipmentMode, s.PortOfLoading,
       s.PaymentDueDate, s.PaymentStatus, s.PaymentReceivedDate
FROM dbo.TEX_FACT_SALES s
JOIN dbo.DIM_CALENDAR c        ON c.CalendarDate = s.InvoiceDate
JOIN dbo.TEX_DIM_CUSTOMER cu   ON cu.CustomerId = s.CustomerId
JOIN dbo.TEX_DIM_SALESPERSON sp ON sp.SalespersonId = s.SalespersonId
JOIN dbo.TEX_DIM_PRODUCT p     ON p.ProductId = s.ProductId');

EXEC (N'CREATE VIEW dbo.VW_TEX_SALES_ORDERS AS
SELECT o.OrderLineId, o.OrderNo, o.OrderDate, c.[Year], c.MonthNo, c.[MonthName], c.YearMonth, c.FiscalYear,
       cu.CustomerCode, cu.CustomerName, cu.Country, cu.Region, o.Market, sp.SalespersonName, sp.SalesTeam,
       p.ProductCode, p.ProductName, p.Category, p.SubCategory,
       o.OrderQty, o.Uom, o.UnitPriceUSD, o.OrderValueUSD, o.ExchangeRate, o.OrderValueEGP,
       o.DueDate, o.ShipDate, o.ShippedQty, o.DelayDays, o.OrderStatus
FROM dbo.TEX_FACT_SALES_ORDERS o
JOIN dbo.DIM_CALENDAR c        ON c.CalendarDate = o.OrderDate
JOIN dbo.TEX_DIM_CUSTOMER cu   ON cu.CustomerId = o.CustomerId
JOIN dbo.TEX_DIM_SALESPERSON sp ON sp.SalespersonId = o.SalespersonId
JOIN dbo.TEX_DIM_PRODUCT p     ON p.ProductId = o.ProductId');

EXEC (N'CREATE VIEW dbo.VW_TEX_PRODUCTION AS
SELECT pr.ProductionId, pr.ProductionDate, c.[Year], c.MonthNo, c.[MonthName], c.YearMonth, pr.ShiftCode,
       u.UnitName, u.Department, m.MachineCode, m.MachineName, m.MachineType,
       p.ProductCode, p.ProductName, p.Category,
       pr.PlannedQty, pr.ActualQty, pr.Uom, pr.EfficiencyPct, pr.RunMinutes, pr.DowntimeMinutes, pr.DowntimeReason, pr.WastageQty
FROM dbo.TEX_FACT_PRODUCTION pr
JOIN dbo.DIM_CALENDAR c   ON c.CalendarDate = pr.ProductionDate
JOIN dbo.TEX_DIM_UNIT u   ON u.UnitId = pr.UnitId
JOIN dbo.TEX_DIM_MACHINE m ON m.MachineId = pr.MachineId
JOIN dbo.TEX_DIM_PRODUCT p ON p.ProductId = pr.ProductId');

EXEC (N'CREATE VIEW dbo.VW_TEX_QUALITY AS
SELECT q.InspectionId, q.InspectionDate, c.[Year], c.MonthNo, c.[MonthName], c.YearMonth,
       u.UnitName, u.Department, p.ProductCode, p.ProductName, p.Category,
       q.InspectedQty, q.PassedQty, q.SecondGradeQty, q.RejectedQty, q.Uom, q.TopDefect
FROM dbo.TEX_FACT_QUALITY q
JOIN dbo.DIM_CALENDAR c   ON c.CalendarDate = q.InspectionDate
JOIN dbo.TEX_DIM_UNIT u   ON u.UnitId = q.UnitId
JOIN dbo.TEX_DIM_PRODUCT p ON p.ProductId = q.ProductId');

EXEC (N'CREATE VIEW dbo.VW_TEX_PURCHASES AS
SELECT po.PurchaseId, po.PONumber, po.PODate, c.[Year], c.MonthNo, c.[MonthName], c.YearMonth,
       s.SupplierName, s.Country AS SupplierCountry, m.MaterialName, m.MaterialType, m.IsImported,
       po.QtyKg, po.RatePerKgEGP, po.AmountEGP, po.ExpectedReceiptDate, po.ReceivedDate, po.POStatus
FROM dbo.TEX_FACT_PURCHASES po
JOIN dbo.DIM_CALENDAR c         ON c.CalendarDate = po.PODate
JOIN dbo.TEX_DIM_SUPPLIER s     ON s.SupplierId = po.SupplierId
JOIN dbo.TEX_DIM_RAW_MATERIAL m ON m.MaterialId = po.MaterialId');

EXEC (N'CREATE VIEW dbo.VW_TEX_INVENTORY AS
SELECT SnapshotDate, ItemType, ItemCode, ItemName, Category, Uom, ClosingQty, UnitCostEGP, StockValueEGP
FROM dbo.TEX_FACT_INVENTORY');

EXEC (N'CREATE VIEW dbo.VW_TEX_TARGETS AS
SELECT t.TargetMonth, t.YearMonth, sp.SalespersonName, sp.SalesTeam, t.TargetUSD
FROM dbo.TEX_FACT_TARGETS t
JOIN dbo.TEX_DIM_SALESPERSON sp ON sp.SalespersonId = t.SalespersonId');

EXEC (N'CREATE VIEW dbo.VW_TEX_ENERGY AS
SELECT e.EnergyDate, c.[Year], c.MonthNo, c.[MonthName], c.YearMonth, u.UnitName, u.Department,
       e.ElectricityKWh, e.GasMMBTU, e.ElectricityCostEGP, e.GasCostEGP, e.TotalEnergyCostEGP
FROM dbo.TEX_FACT_ENERGY e
JOIN dbo.DIM_CALENDAR c ON c.CalendarDate = e.EnergyDate
JOIN dbo.TEX_DIM_UNIT u ON u.UnitId = e.UnitId');

/* --------------------------------------------------------------- check */
SELECT 'TEX sales' AS What, YEAR(InvoiceDate) AS [Year], COUNT(*) AS [Rows], SUM(NetAmountUSD) AS NetUSD, SUM(NetAmountEGP) AS NetEGP
FROM dbo.TEX_FACT_SALES GROUP BY YEAR(InvoiceDate)
UNION ALL
SELECT 'TEX production', YEAR(ProductionDate), COUNT(*), NULL, NULL
FROM dbo.TEX_FACT_PRODUCTION GROUP BY YEAR(ProductionDate)
ORDER BY 1, 2;
GO


PRINT N'===== 04-pharma-curelab.sql ====='
GO
/* =====================================================================
   BusinessAnalytics business DB  --  step 4 of 5: PHARMA domain (Curelab Pharma, EGYPT)
   ---------------------------------------------------------------------
   Synthetic pharmaceutical data, 1 Jan 2024 to today:
     distributor sales to pharmacies / hospitals (paid units, bonus units,
     discount), medical-rep doctor calls, batch production with QC,
     batch-wise month-end stock (for near-expiry), expiry / damage returns,
     monthly sales targets per medical rep.

   Run AFTER 01-calendar.sql. Re-runnable: drops and rebuilds
   every PHA_* table and VW_PHA_* view, nothing else.
   ===================================================================== */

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
-- Old PHA_* tables are dropped in their own batch first: the main batch below is
-- compiled before it runs, and an old table with old column names fails that compile.
DECLARE @drop0 NVARCHAR(MAX) = N'';
SELECT @drop0 += N'DROP VIEW dbo.' + QUOTENAME(name) + N';' FROM sys.views WHERE name LIKE N'VW[_]PHA[_]%';
SELECT @drop0 += N'DROP TABLE dbo.' + QUOTENAME(name) + N';' FROM sys.tables WHERE name LIKE N'PHA[_]%';
EXEC sp_executesql @drop0;
GO
SET NOCOUNT ON;

IF OBJECT_ID(N'dbo.DIM_CALENDAR') IS NULL
BEGIN
  RAISERROR(N'DIM_CALENDAR is missing - run 01-calendar.sql first.', 16, 1);
  RETURN;
END

DECLARE @drop NVARCHAR(MAX) = N'';
SELECT @drop += N'DROP VIEW dbo.' + QUOTENAME(name) + N';' FROM sys.views WHERE name LIKE N'VW[_]PHA[_]%';
SELECT @drop += N'DROP TABLE dbo.' + QUOTENAME(name) + N';' FROM sys.tables WHERE name LIKE N'PHA[_]%';
EXEC sp_executesql @drop;

DECLARE @Start    DATE = '2024-01-01';
DECLARE @End      DATE = CAST(GETDATE() AS DATE);
DECLARE @CurMonth DATE = DATEFROMPARTS(YEAR(@End), MONTH(@End), 1);

IF OBJECT_ID('tempdb..#n') IS NOT NULL DROP TABLE #n;
SELECT TOP (20000) CAST(ROW_NUMBER() OVER (ORDER BY (SELECT NULL)) - 1 AS INT) AS n
INTO #n FROM sys.all_columns a CROSS JOIN sys.all_columns b;
CREATE UNIQUE CLUSTERED INDEX ix_n ON #n(n);

/* ---------------------------------------------------------------- dims */
CREATE TABLE dbo.PHA_DIM_PRODUCT (
  ProductId        INT           NOT NULL PRIMARY KEY,
  ProductCode      VARCHAR(10)   NOT NULL,
  BrandName        NVARCHAR(60)  NOT NULL,
  Molecule         NVARCHAR(60)  NOT NULL,
  Strength         NVARCHAR(30)  NOT NULL,
  DosageForm       NVARCHAR(20)  NOT NULL,   -- Tablet / Capsule / Syrup / Injection / Inhaler
  PackSize         NVARCHAR(20)  NOT NULL,
  TherapeuticArea  NVARCHAR(30)  NOT NULL,
  TradePriceEGP    DECIMAL(10,2) NOT NULL,   -- price per pack to the trade, Jan 2024
  RetailPriceEGP   DECIMAL(10,2) NOT NULL,   -- consumer price per pack, Jan 2024
  StdCostEGP       DECIMAL(10,2) NOT NULL,   -- manufacturing cost per pack
  ShelfLifeMonths  INT           NOT NULL,
  ProductionLine   NVARCHAR(30)  NOT NULL,
  SalesWeight      INT           NOT NULL
);
INSERT dbo.PHA_DIM_PRODUCT
SELECT v.Id, v.Code, v.Brand, v.Mol, v.Str, v.Form, v.Pack, v.Ta, v.Tp,
       CAST(v.Tp * 1.15 AS DECIMAL(10,2)), CAST(v.Tp * 0.42 AS DECIMAL(10,2)), v.Life,
       CASE v.Form WHEN N'Tablet' THEN N'Tablet Line' WHEN N'Capsule' THEN N'Capsule Line'
                   WHEN N'Syrup' THEN N'Liquid Line' WHEN N'Injection' THEN N'Injectable Line' ELSE N'Inhaler Line' END,
       v.W
FROM (VALUES
 ( 1,'CL-AMX5',N'Curamox 500mg',        N'Amoxicillin',             N'500mg',        N'Capsule',  N'20s',    N'Anti-infective',  45,36,8),
 ( 2,'CL-AMXS',N'Curamox Suspension',   N'Amoxicillin',             N'250mg/5ml',    N'Syrup',    N'100ml',  N'Anti-infective',  28,24,6),
 ( 3,'CL-AZI5',N'Azicure 500mg',        N'Azithromycin',            N'500mg',        N'Tablet',   N'3s',     N'Anti-infective',  75,36,6),
 ( 4,'CL-CFX4',N'Ceficure 400mg',       N'Cefixime',                N'400mg',        N'Capsule',  N'5s',     N'Anti-infective',  95,24,5),
 ( 5,'CL-LVO5',N'Levocure 500mg',       N'Levofloxacin',            N'500mg',        N'Tablet',   N'7s',     N'Anti-infective',  70,36,4),
 ( 6,'CL-PNL5',N'Painol 500mg',         N'Paracetamol',             N'500mg',        N'Tablet',   N'20s',    N'Analgesic',       30,36,9),
 ( 7,'CL-PNLS',N'Painol Syrup',         N'Paracetamol',             N'120mg/5ml',    N'Syrup',    N'100ml',  N'Analgesic',       22,24,7),
 ( 8,'CL-FLX5',N'Flexidol 50mg',        N'Diclofenac Sodium',       N'50mg',         N'Tablet',   N'20s',    N'Analgesic',       25,36,5),
 ( 9,'CL-GST2',N'Gastrocure 20mg',      N'Omeprazole',              N'20mg',         N'Capsule',  N'14s',    N'Gastro',          48,24,7),
 (10,'CL-GSTI',N'Gastrocure IV 40mg',   N'Omeprazole',              N'40mg vial',    N'Injection',N'1 vial', N'Gastro',          65,24,3),
 (11,'CL-ESO4',N'Esocure 40mg',         N'Esomeprazole',            N'40mg',         N'Tablet',   N'14s',    N'Gastro',          85,36,5),
 (12,'CL-GLU5',N'Glucura 500mg',        N'Metformin',               N'500mg',        N'Tablet',   N'50s',    N'Diabetes',        35,36,6),
 (13,'CL-GLUP',N'Glucura Plus 50/500',  N'Sitagliptin + Metformin', N'50/500mg',     N'Tablet',   N'28s',    N'Diabetes',       210,24,4),
 (14,'CL-LNG5',N'Linacure 5mg',         N'Linagliptin',             N'5mg',          N'Tablet',   N'30s',    N'Diabetes',       290,36,3),
 (15,'CL-BSP5',N'Cardiolol 5mg',        N'Bisoprolol',              N'5mg',          N'Tablet',   N'30s',    N'Cardiovascular',  60,36,4),
 (16,'CL-AML5',N'Amlocure 5mg',         N'Amlodipine',              N'5mg',          N'Tablet',   N'30s',    N'Cardiovascular',  45,36,5),
 (17,'CL-ATR2',N'Atorcure 20mg',        N'Atorvastatin',            N'20mg',         N'Tablet',   N'30s',    N'Cardiovascular',  90,24,5),
 (18,'CL-LOS5',N'Losacure 50mg',        N'Losartan Potassium',      N'50mg',         N'Tablet',   N'30s',    N'Cardiovascular',  55,36,4),
 (19,'CL-SAL1',N'Respicure Inhaler',    N'Salbutamol',              N'100mcg',       N'Inhaler',  N'200 doses',N'Respiratory',   95,24,4),
 (20,'CL-MNT1',N'Montecure 10mg',       N'Montelukast',             N'10mg',         N'Tablet',   N'14s',    N'Respiratory',    110,36,4),
 (21,'CL-CGX1',N'Coughex Syrup',        N'Dextromethorphan',        N'15mg/5ml',     N'Syrup',    N'120ml',  N'Respiratory',     30,24,6),
 (22,'CL-VD3C',N'Vitacure D3',          N'Cholecalciferol',         N'200000 IU',    N'Capsule',  N'1s',     N'Nutrition',       40,24,5),
 (23,'CL-FERS',N'Ferocure Syrup',       N'Iron Polymaltose',        N'50mg/5ml',     N'Syrup',    N'120ml',  N'Nutrition',       45,24,3),
 (24,'CL-CAL6',N'Calcicure',            N'Calcium + Vitamin D3',    N'600mg/400IU',  N'Tablet',   N'30s',    N'Nutrition',       60,36,4)
) v(Id, Code, Brand, Mol, Str, Form, Pack, Ta, Tp, Life, W);

CREATE TABLE dbo.PHA_DIM_DISTRIBUTOR (
  DistributorId    INT          NOT NULL PRIMARY KEY,
  DistributorCode  VARCHAR(10)  NOT NULL,
  DistributorName  NVARCHAR(60) NOT NULL,
  City             NVARCHAR(40) NOT NULL,
  Region           NVARCHAR(30) NOT NULL
);
INSERT dbo.PHA_DIM_DISTRIBUTOR VALUES
 ( 1,'PD-CAI',N'Cairo Pharma Distribution',    N'Cairo',      N'Greater Cairo'),
 ( 2,'PD-ALX',N'Alexandria Medical Supply',    N'Alexandria', N'Alexandria'),
 ( 3,'PD-GIZ',N'Giza Health Distributors',     N'Giza',       N'Greater Cairo'),
 ( 4,'PD-TNT',N'Delta Pharma Services',        N'Tanta',      N'Delta'),
 ( 5,'PD-MAN',N'Mansoura Medical Co.',         N'Mansoura',   N'Delta'),
 ( 6,'PD-ISM',N'Canal Pharma Ismailia',        N'Ismailia',   N'Canal'),
 ( 7,'PD-AST',N'Assiut Medical Distributors',  N'Assiut',     N'Upper Egypt'),
 ( 8,'PD-ZAG',N'Zagazig Health Traders',       N'Zagazig',    N'Delta'),
 ( 9,'PD-SHG',N'Sohag Pharma Agency',          N'Sohag',      N'Upper Egypt'),
 (10,'PD-MIN',N'Minya Medical Supply',         N'Minya',      N'Upper Egypt');

-- 3 medical reps per distributor city; every third rep is in the specialty team.
CREATE TABLE dbo.PHA_DIM_MEDREP (
  RepId          INT          NOT NULL PRIMARY KEY,
  RepCode        VARCHAR(10)  NOT NULL,
  RepName        NVARCHAR(60) NOT NULL,
  Territory      NVARCHAR(60) NOT NULL,
  City           NVARCHAR(40) NOT NULL,
  Region         NVARCHAR(30) NOT NULL,
  Team           NVARCHAR(30) NOT NULL,   -- General Team / Specialty Team
  ManagerName    NVARCHAR(60) NOT NULL,
  DistributorId  INT          NOT NULL
);
INSERT dbo.PHA_DIM_MEDREP
SELECT n + 1, CONCAT('MR-', RIGHT(CONCAT('00', n + 1), 3)),
       CONCAT(CHOOSE(1 + n % 10, N'Mostafa',N'Nada',N'Ahmed',N'Heba',N'Mohamed',N'Aya',N'Kareem',N'Reem',N'Bassem',N'Sara'), N' ',
              CHOOSE(1 + (n / 10) % 3, N'El-Masry',N'Hamdy',N'Saeed')),
       CONCAT(d.City, N' ', CHOOSE(1 + n % 3, N'East', N'West', N'Central')),
       d.City, d.Region,
       CASE WHEN n % 3 = 2 THEN N'Specialty Team' ELSE N'General Team' END,
       CASE d.Region WHEN N'Alexandria' THEN N'Mona El-Sherif' WHEN N'Delta' THEN N'Waleed Hamdy' WHEN N'Canal' THEN N'Waleed Hamdy'
                     WHEN N'Upper Egypt' THEN N'Ayman Soliman' ELSE N'Hossam Abdelaziz' END,
       d.DistributorId
FROM #n JOIN dbo.PHA_DIM_DISTRIBUTOR d ON d.DistributorId = n / 3 + 1
WHERE n < 30;

-- 20 doctors per rep.
CREATE TABLE dbo.PHA_DIM_DOCTOR (
  DoctorId      INT          NOT NULL PRIMARY KEY,
  DoctorCode    VARCHAR(10)  NOT NULL,
  DoctorName    NVARCHAR(60) NOT NULL,
  Specialty     NVARCHAR(40) NOT NULL,
  Category      CHAR(1)      NOT NULL,   -- A = high prescriber, B, C
  PracticeType  NVARCHAR(20) NOT NULL,   -- Hospital / Private Clinic
  City          NVARCHAR(40) NOT NULL,
  RepId         INT          NOT NULL
);
INSERT dbo.PHA_DIM_DOCTOR
SELECT x.n + 1, CONCAT('DR-', RIGHT(CONCAT('000', x.n + 1), 4)),
       CONCAT(N'Dr. ', CHOOSE(1 + x.n % 20, N'Ahmed',N'Amira',N'Hossam',N'Ghada',N'Hesham',N'Iman',N'Walid',N'Hanan',N'Mohamed',N'Nermeen',
                                            N'Osama',N'Rasha',N'Sameh',N'Sahar',N'Tamer',N'Abeer',N'Wael',N'Yasmine',N'Ziad',N'Doaa'),
              N' ', CHOOSE(1 + (x.n / 20) % 15, N'Abdelaziz',N'Badawy',N'Darwish',N'Farag',N'Gaber',N'Helmy',N'Kamel',N'Lotfy',
                                              N'Mahmoud',N'Nasser',N'Ragab',N'Sabry',N'Shaker',N'Tawfik',N'Zaki')),
       CASE WHEN r.Team = N'Specialty Team'
            THEN CHOOSE(1 + x.n % 4, N'Cardiologist',N'Diabetologist',N'Gastroenterologist',N'Pulmonologist')
            ELSE CHOOSE(1 + x.n % 8, N'General Practitioner',N'General Practitioner',N'General Practitioner',N'General Practitioner',
                                     N'Pediatrician',N'Gynecologist',N'ENT Specialist',N'Orthopedic Surgeon') END,
       CASE WHEN x.n % 10 < 2 THEN 'A' WHEN x.n % 10 < 5 THEN 'B' ELSE 'C' END,
       CASE WHEN x.n % 4 = 0 THEN N'Hospital' ELSE N'Private Clinic' END,
       r.City, r.RepId
FROM (SELECT n FROM #n WHERE n < 600) x
JOIN dbo.PHA_DIM_MEDREP r ON r.RepId = x.n / 20 + 1;

-- 300 trade customers: pharmacies, wholesalers, hospitals, institutions.
CREATE TABLE dbo.PHA_DIM_CUSTOMER (
  CustomerId     INT          NOT NULL PRIMARY KEY,
  CustomerCode   VARCHAR(10)  NOT NULL,
  CustomerName   NVARCHAR(80) NOT NULL,
  CustomerType   NVARCHAR(30) NOT NULL,   -- Retail Pharmacy / Wholesaler / Hospital / Institution
  City           NVARCHAR(40) NOT NULL,
  DistributorId  INT          NOT NULL,
  RepId          INT          NOT NULL,   -- rep credited with this customer's sales
  SalesWeight    INT          NOT NULL
);
INSERT dbo.PHA_DIM_CUSTOMER
SELECT x.n + 1, CONCAT('PC-', RIGHT(CONCAT('00', x.n + 1), 3)),
       CASE x.t
         WHEN N'Retail Pharmacy' THEN CONCAT(x.pre, CASE WHEN x.n % 2 = 0 THEN N' Pharmacy' ELSE N' Drug Store' END, N' ', x.n + 1)
         WHEN N'Wholesaler'      THEN CONCAT(x.pre, N' Medicine Wholesalers ', x.n + 1)
         WHEN N'Hospital'        THEN CONCAT(x.pre, N' Hospital ', d.City)
         ELSE CONCAT(d.City, N' Health Directorate ', x.n + 1) END,
       x.t, d.City, d.DistributorId,
       (d.DistributorId - 1) * 3 + (x.n / 10) % 3 + 1,
       CASE x.t WHEN N'Retail Pharmacy' THEN 1 WHEN N'Wholesaler' THEN 4 WHEN N'Hospital' THEN 3 ELSE 2 END
FROM (
  SELECT n,
         CASE WHEN n % 15 < 10 THEN N'Retail Pharmacy' WHEN n % 15 < 12 THEN N'Wholesaler'
              WHEN n % 15 < 14 THEN N'Hospital' ELSE N'Institution' END AS t,
         CHOOSE(1 + (n * 7) % 16, N'El Shefa',N'El Hayah',N'Dawaa',N'Care',N'Seha',N'Life',N'Health Plus',N'El Nour',
                                  N'Masr',N'El Rahma',N'Al Salam',N'Nile',N'El Amal',N'Family',N'Green',N'Prime') AS pre
  FROM #n WHERE n < 300
) x
JOIN dbo.PHA_DIM_DISTRIBUTOR d ON d.DistributorId = x.n % 10 + 1;

/* --------------------------------------------------------------- sales */
-- Therapy seasons: respiratory up in winter, anti-infectives in the monsoon
-- and in winter, gastro in summer.
IF OBJECT_ID('tempdb..#pw') IS NOT NULL DROP TABLE #pw;
SELECT m.MonthNo, p.ProductId,
       SUM(w.w) OVER (PARTITION BY m.MonthNo ORDER BY p.ProductId ROWS UNBOUNDED PRECEDING) - w.w AS cLo,
       SUM(w.w) OVER (PARTITION BY m.MonthNo ORDER BY p.ProductId ROWS UNBOUNDED PRECEDING) AS cHi,
       SUM(w.w) OVER (PARTITION BY m.MonthNo) AS tot
INTO #pw
FROM (SELECT n + 1 AS MonthNo FROM #n WHERE n < 12) m
CROSS JOIN dbo.PHA_DIM_PRODUCT p
CROSS APPLY (SELECT CAST(ROUND(p.SalesWeight * 10 *
       CASE WHEN p.TherapeuticArea = N'Respiratory'    AND m.MonthNo IN (11,12,1,2) THEN 1.5
            WHEN p.TherapeuticArea = N'Respiratory'    AND m.MonthNo IN (5,6,7,8)   THEN 0.7
            WHEN p.TherapeuticArea = N'Anti-infective' AND m.MonthNo IN (7,8,9)     THEN 1.3
            WHEN p.TherapeuticArea = N'Anti-infective' AND m.MonthNo IN (12,1)      THEN 1.2
            WHEN p.TherapeuticArea = N'Gastro'         AND m.MonthNo IN (5,6,7,8)   THEN 1.25
            ELSE 1.0 END, 0) AS INT) AS w) w;

IF OBJECT_ID('tempdb..#cw') IS NOT NULL DROP TABLE #cw;
SELECT CustomerId,
       SUM(SalesWeight) OVER (ORDER BY CustomerId ROWS UNBOUNDED PRECEDING) - SalesWeight AS cLo,
       SUM(SalesWeight) OVER (ORDER BY CustomerId ROWS UNBOUNDED PRECEDING) AS cHi,
       SUM(SalesWeight) OVER () AS tot
INTO #cw FROM dbo.PHA_DIM_CUSTOMER;

-- Lines per day are stored first, so the random count is drawn once per day.
IF OBJECT_ID('tempdb..#day') IS NOT NULL DROP TABLE #day;
SELECT c.CalendarDate, c.MonthNo,
       CAST(ROUND(300 * CHOOSE(c.MonthNo, 1.05,1.00,1.00,0.95,1.00,1.00,1.05,1.08,1.05,1.00,1.02,1.05)
                      * (1 + 0.01 * DATEDIFF(MONTH, @Start, c.CalendarDate))
                      * (0.8 + 0.4 * (CAST(ABS(CHECKSUM(NEWID()) % 1000000) AS FLOAT) / 1000000.0)), 0) AS INT) AS lines
INTO #day
FROM dbo.DIM_CALENDAR c
WHERE c.CalendarDate BETWEEN @Start AND @End AND c.IsWorkingDay = 1;

IF OBJECT_ID('tempdb..#sl') IS NOT NULL DROP TABLE #sl;
SELECT c.CalendarDate AS d, c.MonthNo, DATEDIFF(MONTH, @Start, c.CalendarDate) AS mi, n.n AS LineIdx,
       CAST(ABS(CHECKSUM(NEWID()) % 1000000) AS FLOAT) / 1000000.0 AS r1,
       CAST(ABS(CHECKSUM(NEWID()) % 1000000) AS FLOAT) / 1000000.0 AS r2,
       CAST(ABS(CHECKSUM(NEWID()) % 1000000) AS FLOAT) / 1000000.0 AS r3,
       CAST(ABS(CHECKSUM(NEWID()) % 1000000) AS FLOAT) / 1000000.0 AS r4,
       CAST(ABS(CHECKSUM(NEWID()) % 1000000) AS FLOAT) / 1000000.0 AS r5
INTO #sl
FROM #day c
JOIN #n n ON n.n < c.lines;

CREATE TABLE dbo.PHA_FACT_SALES (
  SalesLineId    INT IDENTITY(1,1) PRIMARY KEY,
  InvoiceNo      VARCHAR(20)   NOT NULL,
  InvoiceDate    DATE          NOT NULL,
  DistributorId  INT           NOT NULL,
  CustomerId     INT           NOT NULL,
  RepId          INT           NOT NULL,
  ProductId      INT           NOT NULL,
  PaidUnits      INT           NOT NULL,   -- packs charged
  BonusUnits     INT           NOT NULL,   -- free packs on a scheme (e.g. 10+1), no value
  GrossValueEGP  DECIMAL(14,2) NOT NULL,   -- PaidUnits * trade price
  DiscountEGP    DECIMAL(14,2) NOT NULL,
  NetValueEGP    DECIMAL(14,2) NOT NULL
);
INSERT dbo.PHA_FACT_SALES (InvoiceNo, InvoiceDate, DistributorId, CustomerId, RepId, ProductId, PaidUnits, BonusUnits, GrossValueEGP, DiscountEGP, NetValueEGP)
SELECT CONCAT('PH-', CONVERT(CHAR(6), s.d, 12), '-', RIGHT(CONCAT('00', s.LineIdx + 1), 3)),
       s.d, cu.DistributorId, cu.CustomerId, cu.RepId, pw.ProductId,
       u.Paid,
       CASE WHEN s.r5 < 0.30 THEN u.Paid / 10 ELSE 0 END,
       g.Gross, g.Disc, g.Gross - g.Disc
FROM #sl s
JOIN #cw cw ON FLOOR(s.r1 * cw.tot) >= cw.cLo AND FLOOR(s.r1 * cw.tot) < cw.cHi
JOIN dbo.PHA_DIM_CUSTOMER cu ON cu.CustomerId = cw.CustomerId
JOIN #pw pw ON pw.MonthNo = s.MonthNo AND FLOOR(s.r2 * pw.tot) >= pw.cLo AND FLOOR(s.r2 * pw.tot) < pw.cHi
JOIN dbo.PHA_DIM_PRODUCT p ON p.ProductId = pw.ProductId
CROSS APPLY (SELECT CAST(CASE cu.CustomerType WHEN N'Retail Pharmacy' THEN 5 + 55 * s.r3
                                              WHEN N'Wholesaler' THEN 50 + 550 * s.r3
                                              WHEN N'Hospital' THEN 20 + 280 * s.r3
                                              ELSE 50 + 350 * s.r3 END AS INT) AS Paid) u
CROSS APPLY (SELECT CAST(u.Paid * p.TradePriceEGP
                         * CASE WHEN s.d >= '2026-01-01' THEN 1.55 WHEN s.d >= '2025-01-01' THEN 1.45
                                WHEN s.d >= '2024-06-01' THEN 1.30 ELSE 1.00 END AS DECIMAL(14,2)) AS Gross0) g0
CROSS APPLY (SELECT g0.Gross0 AS Gross,
                    CAST(g0.Gross0 * CASE cu.CustomerType WHEN N'Hospital' THEN 0.05 + 0.07 * s.r4
                                                          WHEN N'Institution' THEN 0.05 + 0.07 * s.r4
                                                          WHEN N'Wholesaler' THEN 0.02 + 0.02 * s.r4
                                                          ELSE 0.02 * s.r4 END AS DECIMAL(14,2)) AS Disc) g;

CREATE INDEX ix_pha_sales_date ON dbo.PHA_FACT_SALES (InvoiceDate) INCLUDE (DistributorId, CustomerId, RepId, ProductId, PaidUnits, NetValueEGP);

/* -------------------------------------------------------- doctor calls */
IF OBJECT_ID('tempdb..#rd') IS NOT NULL DROP TABLE #rd;
SELECT DoctorId, RepId,
       SUM(w) OVER (PARTITION BY RepId ORDER BY DoctorId ROWS UNBOUNDED PRECEDING) - w AS cLo,
       SUM(w) OVER (PARTITION BY RepId ORDER BY DoctorId ROWS UNBOUNDED PRECEDING) AS cHi,
       SUM(w) OVER (PARTITION BY RepId) AS tot
INTO #rd
FROM (SELECT DoctorId, RepId, CASE Category WHEN 'A' THEN 3 WHEN 'B' THEN 2 ELSE 1 END AS w FROM dbo.PHA_DIM_DOCTOR) d;

-- Calls per rep-day stored first (about 4% of rep-days are leave / meetings).
IF OBJECT_ID('tempdb..#repday') IS NOT NULL DROP TABLE #repday;
SELECT c.CalendarDate AS d, r.RepId,
       CASE WHEN (CAST(ABS(CHECKSUM(NEWID()) % 1000000) AS FLOAT) / 1000000.0) < 0.04 THEN 0
            ELSE 8 + ABS(CHECKSUM(NEWID()) % 5) END AS calls
INTO #repday
FROM dbo.DIM_CALENDAR c CROSS JOIN dbo.PHA_DIM_MEDREP r
WHERE c.CalendarDate BETWEEN @Start AND @End AND c.IsWorkingDay = 1;

IF OBJECT_ID('tempdb..#c') IS NOT NULL DROP TABLE #c;
SELECT x.d, x.RepId, n.n AS CallIdx,
       CAST(ABS(CHECKSUM(NEWID()) % 1000000) AS FLOAT) / 1000000.0 AS r1,
       CAST(ABS(CHECKSUM(NEWID()) % 1000000) AS FLOAT) / 1000000.0 AS r2,
       CAST(ABS(CHECKSUM(NEWID()) % 1000000) AS FLOAT) / 1000000.0 AS r3,
       CAST(ABS(CHECKSUM(NEWID()) % 1000000) AS FLOAT) / 1000000.0 AS r4,
       CAST(ABS(CHECKSUM(NEWID()) % 1000000) AS FLOAT) / 1000000.0 AS r5
INTO #c
FROM #repday x
JOIN #n n ON n.n < x.calls;

CREATE TABLE dbo.PHA_FACT_DOCTOR_CALLS (
  CallId            INT IDENTITY(1,1) PRIMARY KEY,
  CallDate          DATE         NOT NULL,
  RepId             INT          NOT NULL,
  DoctorId          INT          NOT NULL,
  CallType          VARCHAR(10)  NOT NULL,   -- Planned / Unplanned
  CallShift         VARCHAR(10)  NOT NULL,   -- Morning (hospital) / Evening (clinic)
  ProductsDetailed  INT          NOT NULL,   -- brands discussed in the call
  SampleUnits       INT          NOT NULL    -- free sample packs left
);
INSERT dbo.PHA_FACT_DOCTOR_CALLS (CallDate, RepId, DoctorId, CallType, CallShift, ProductsDetailed, SampleUnits)
SELECT c.d, c.RepId, rd.DoctorId,
       CASE WHEN c.r2 < 0.85 THEN 'Planned' ELSE 'Unplanned' END,
       CASE WHEN c.r3 < 0.40 THEN 'Morning' ELSE 'Evening' END,
       1 + CAST(FLOOR(c.r4 * 3) AS INT),
       CAST(FLOOR(c.r5 * 11) AS INT)
FROM #c c
JOIN #rd rd ON rd.RepId = c.RepId AND FLOOR(c.r1 * rd.tot) >= rd.cLo AND FLOOR(c.r1 * rd.tot) < rd.cHi;

CREATE INDEX ix_pha_calls_date ON dbo.PHA_FACT_DOCTOR_CALLS (CallDate) INCLUDE (RepId, DoctorId);

/* ---------------------------------------------------- batch production */
IF OBJECT_ID('tempdb..#bw') IS NOT NULL DROP TABLE #bw;
SELECT ProductId,
       SUM(SalesWeight) OVER (ORDER BY ProductId ROWS UNBOUNDED PRECEDING) - SalesWeight AS cLo,
       SUM(SalesWeight) OVER (ORDER BY ProductId ROWS UNBOUNDED PRECEDING) AS cHi,
       SUM(SalesWeight) OVER () AS tot
INTO #bw FROM dbo.PHA_DIM_PRODUCT;

-- Batches start in Oct 2023 so stock on hand in early 2024 has a history.
IF OBJECT_ID('tempdb..#b') IS NOT NULL DROP TABLE #b;
SELECT x.d, n.n AS BatchIdx, DATEDIFF(MONTH, @Start, x.d) AS mi,
       CAST(ABS(CHECKSUM(NEWID()) % 1000000) AS FLOAT) / 1000000.0 AS r1,
       CAST(ABS(CHECKSUM(NEWID()) % 1000000) AS FLOAT) / 1000000.0 AS r2,
       CAST(ABS(CHECKSUM(NEWID()) % 1000000) AS FLOAT) / 1000000.0 AS r3,
       CAST(ABS(CHECKSUM(NEWID()) % 1000000) AS FLOAT) / 1000000.0 AS r4,
       CAST(ABS(CHECKSUM(NEWID()) % 1000000) AS FLOAT) / 1000000.0 AS r5,
       CAST(ABS(CHECKSUM(NEWID()) % 1000000) AS FLOAT) / 1000000.0 AS r6,
       CAST(ABS(CHECKSUM(NEWID()) % 1000000) AS FLOAT) / 1000000.0 AS r7
INTO #b
FROM (SELECT DATEADD(DAY, n, '2023-10-01') AS d FROM #n WHERE n <= DATEDIFF(DAY, '2023-10-01', @End)) x
JOIN #n n ON n.n < 3
WHERE DATEDIFF(DAY, '19000101', x.d) % 7 <> 4;   -- no production on Friday

CREATE TABLE dbo.PHA_FACT_BATCH_PRODUCTION (
  BatchId          INT IDENTITY(1,1) PRIMARY KEY,
  BatchNo          VARCHAR(24)   NOT NULL,
  ProductId        INT           NOT NULL,
  ProductionLine   NVARCHAR(30)  NOT NULL,
  MfgDate          DATE          NOT NULL,
  ExpiryDate       DATE          NOT NULL,
  TheoreticalQty   INT           NOT NULL,   -- packs the batch should give
  ActualQty        INT           NOT NULL,   -- packs it gave
  YieldPct         DECIMAL(6,2)  NOT NULL,   -- ActualQty / TheoreticalQty * 100
  QCStatus         VARCHAR(10)   NOT NULL,   -- Passed / Rework / Failed
  QCReleaseDate    DATE          NULL,       -- NULL when Failed
  SellOutMonths    DECIMAL(5,1)  NOT NULL    -- (demo helper) how fast the batch sells
);
INSERT dbo.PHA_FACT_BATCH_PRODUCTION (BatchNo, ProductId, ProductionLine, MfgDate, ExpiryDate, TheoreticalQty, ActualQty, YieldPct, QCStatus, QCReleaseDate, SellOutMonths)
SELECT CONCAT(p.ProductCode, '-', CONVERT(CHAR(6), b.d, 12), '-', b.BatchIdx + 1),
       p.ProductId, p.ProductionLine, b.d, DATEADD(MONTH, p.ShelfLifeMonths, b.d),
       t.Theo, CAST(t.Theo * y.Yld AS INT), CAST(y.Yld * 100 AS DECIMAL(6,2)),
       q.St,
       CASE WHEN q.St = 'Failed' THEN NULL ELSE DATEADD(DAY, 5 + CAST(7 * b.r6 AS INT) + CASE WHEN q.St = 'Rework' THEN 10 ELSE 0 END, b.d) END,
       -- most batches sell out in 4-12 months; 6% are slow movers and sit until expiry
       CASE WHEN b.r7 < 0.06 THEN 40.0 ELSE CAST(4 + 8 * b.r7 AS DECIMAL(5,1)) END
FROM #b b
JOIN #bw bw ON FLOOR(b.r1 * bw.tot) >= bw.cLo AND FLOOR(b.r1 * bw.tot) < bw.cHi
JOIN dbo.PHA_DIM_PRODUCT p ON p.ProductId = bw.ProductId
CROSS APPLY (SELECT CAST(CASE p.DosageForm WHEN N'Tablet' THEN 40000 + 40000 * b.r2 WHEN N'Capsule' THEN 40000 + 40000 * b.r2
                                           WHEN N'Syrup' THEN 15000 + 15000 * b.r2 WHEN N'Injection' THEN 10000 + 10000 * b.r2
                                           ELSE 8000 + 7000 * b.r2 END AS INT) AS Theo) t
CROSS APPLY (SELECT CASE WHEN b.r3 < 0.05 THEN 0.85 + 0.07 * b.r4
                         ELSE 0.95 + 0.04 * b.r4 + 0.005 * CASE WHEN b.mi > 0 THEN b.mi ELSE 0 END / 36.0 END AS Yld) y
CROSS APPLY (SELECT CASE WHEN b.r5 < 0.015 THEN 'Failed' WHEN b.r5 < 0.04 THEN 'Rework' ELSE 'Passed' END AS St) q;

/* ------------------------------------------------- batch-wise stock */
IF OBJECT_ID('tempdb..#snap') IS NOT NULL DROP TABLE #snap;
SELECT CalendarDate AS SnapshotDate INTO #snap
FROM dbo.DIM_CALENDAR
WHERE CalendarDate = EOMONTH(CalendarDate) AND CalendarDate BETWEEN @Start AND @End
UNION SELECT @End WHERE @End <> EOMONTH(@End);

CREATE TABLE dbo.PHA_FACT_STOCK (
  SnapshotDate   DATE          NOT NULL,   -- month end (and today for the running month)
  ProductId      INT           NOT NULL,
  BatchNo        VARCHAR(24)   NOT NULL,
  MfgDate        DATE          NOT NULL,
  ExpiryDate     DATE          NOT NULL,
  DaysToExpiry   INT           NOT NULL,   -- from SnapshotDate
  UnitsOnHand    INT           NOT NULL,
  StockValueEGP  DECIMAL(16,2) NOT NULL    -- at standard cost
);
INSERT dbo.PHA_FACT_STOCK
SELECT s.SnapshotDate, b.ProductId, b.BatchNo, b.MfgDate, b.ExpiryDate,
       DATEDIFF(DAY, s.SnapshotDate, b.ExpiryDate), u.Units, CAST(u.Units * p.StdCostEGP AS DECIMAL(16,2))
FROM #snap s
JOIN dbo.PHA_FACT_BATCH_PRODUCTION b
  ON b.QCStatus <> 'Failed' AND b.QCReleaseDate <= s.SnapshotDate AND b.ExpiryDate > s.SnapshotDate
JOIN dbo.PHA_DIM_PRODUCT p ON p.ProductId = b.ProductId
CROSS APPLY (SELECT CAST(b.ActualQty * (1 - DATEDIFF(DAY, b.MfgDate, s.SnapshotDate) / 30.4 / b.SellOutMonths) AS INT) AS Units0) u0
CROSS APPLY (SELECT CASE WHEN b.SellOutMonths >= 40 AND u0.Units0 < b.ActualQty * 0.08
                         THEN CAST(b.ActualQty * 0.08 AS INT) ELSE u0.Units0 END AS Units) u
WHERE u.Units > 0;

/* ------------------------------------------------------------ returns */
IF OBJECT_ID('tempdb..#rt') IS NOT NULL DROP TABLE #rt;
SELECT c.CalendarDate AS d, n.n AS Idx,
       CAST(ABS(CHECKSUM(NEWID()) % 1000000) AS FLOAT) / 1000000.0 AS r1,
       CAST(ABS(CHECKSUM(NEWID()) % 1000000) AS FLOAT) / 1000000.0 AS r2,
       CAST(ABS(CHECKSUM(NEWID()) % 1000000) AS FLOAT) / 1000000.0 AS r3,
       CAST(ABS(CHECKSUM(NEWID()) % 1000000) AS FLOAT) / 1000000.0 AS r4
INTO #rt
FROM dbo.DIM_CALENDAR c JOIN #n n ON n.n < 4
WHERE c.CalendarDate BETWEEN @Start AND @End AND c.IsWorkingDay = 1;

CREATE TABLE dbo.PHA_FACT_RETURNS (
  ReturnId       INT IDENTITY(1,1) PRIMARY KEY,
  ReturnNo       VARCHAR(20)   NOT NULL,
  ReturnDate     DATE          NOT NULL,
  DistributorId  INT           NOT NULL,
  CustomerId     INT           NOT NULL,
  ProductId      INT           NOT NULL,
  Units          INT           NOT NULL,
  ValueEGP       DECIMAL(14,2) NOT NULL,   -- at trade price
  ReturnReason   NVARCHAR(20)  NOT NULL    -- Expired / Near Expiry / Damaged / Recall
);
INSERT dbo.PHA_FACT_RETURNS (ReturnNo, ReturnDate, DistributorId, CustomerId, ProductId, Units, ValueEGP, ReturnReason)
SELECT CONCAT('RT-', CONVERT(CHAR(6), r.d, 12), '-', r.Idx + 1), r.d, cu.DistributorId, cu.CustomerId, pr.ProductId, u.Units,
       CAST(u.Units * p.TradePriceEGP
            * CASE WHEN r.d >= '2026-01-01' THEN 1.55 WHEN r.d >= '2025-01-01' THEN 1.45
                   WHEN r.d >= '2024-06-01' THEN 1.30 ELSE 1.00 END AS DECIMAL(14,2)),
       pr.Reason
FROM #rt r
JOIN #cw cw ON FLOOR(r.r1 * cw.tot) >= cw.cLo AND FLOOR(r.r1 * cw.tot) < cw.cHi
JOIN dbo.PHA_DIM_CUSTOMER cu ON cu.CustomerId = cw.CustomerId
-- a recall of Coughex Syrup in March 2025 shows up as a spike in returns
CROSS APPLY (SELECT CASE WHEN r.d BETWEEN '2025-03-03' AND '2025-03-31' AND r.Idx = 0 THEN 21
                         ELSE 1 + CAST(FLOOR(r.r2 * 24) AS INT) END AS ProductId,
                    CASE WHEN r.d BETWEEN '2025-03-03' AND '2025-03-31' AND r.Idx = 0 THEN N'Recall'
                         WHEN r.r3 < 0.47 THEN N'Expired' WHEN r.r3 < 0.73 THEN N'Near Expiry' ELSE N'Damaged' END AS Reason) pr
JOIN dbo.PHA_DIM_PRODUCT p ON p.ProductId = pr.ProductId
CROSS APPLY (SELECT CASE WHEN pr.Reason = N'Recall' THEN 300 + CAST(500 * r.r4 AS INT) ELSE 20 + CAST(180 * r.r4 AS INT) END AS Units) u;

/* ------------------------------------------------------------- targets */
IF OBJECT_ID('tempdb..#sa') IS NOT NULL DROP TABLE #sa;
SELECT DATEFROMPARTS(YEAR(InvoiceDate), MONTH(InvoiceDate), 1) AS M, RepId, SUM(NetValueEGP) AS Val
INTO #sa FROM dbo.PHA_FACT_SALES
GROUP BY DATEFROMPARTS(YEAR(InvoiceDate), MONTH(InvoiceDate), 1), RepId;

CREATE TABLE dbo.PHA_FACT_TARGETS (
  TargetMonth     DATE          NOT NULL,   -- first day of the month
  YearMonth       CHAR(7)       NOT NULL,
  RepId           INT           NOT NULL,
  TargetValueEGP  DECIMAL(16,2) NOT NULL,   -- target on NetValueEGP of PHA_FACT_SALES
  PRIMARY KEY (TargetMonth, RepId)
);
INSERT dbo.PHA_FACT_TARGETS
SELECT t.M, CONVERT(CHAR(7), t.M, 120), t.RepId, CAST(t.Base * t.f AS DECIMAL(16,2))
FROM (
  SELECT m.M, rp.RepId,
         CASE WHEN m.M < @CurMonth THEN a.Val ELSE ly.Val END AS Base,
         CASE WHEN m.M < @CurMonth THEN 0.90 + 0.25 * r.r ELSE 1.14 * (0.97 + 0.08 * r.r) END AS f
  FROM (SELECT DISTINCT MonthStart AS M FROM dbo.DIM_CALENDAR) m
  CROSS JOIN dbo.PHA_DIM_MEDREP rp
  CROSS APPLY (SELECT CAST(ABS(CHECKSUM(NEWID()) % 1000000) AS FLOAT) / 1000000.0 AS r) r
  LEFT JOIN #sa a  ON a.M = m.M AND a.RepId = rp.RepId
  LEFT JOIN #sa ly ON ly.M = DATEADD(YEAR, -1, m.M) AND ly.RepId = rp.RepId
) t
WHERE t.Base IS NOT NULL;

/* --------------------------------------------------------------- views */
EXEC (N'CREATE VIEW dbo.VW_PHA_SALES AS
SELECT s.SalesLineId, s.InvoiceNo, s.InvoiceDate, c.[Year], c.MonthNo, c.[MonthName], c.YearMonth, c.FiscalYear,
       d.DistributorCode, d.DistributorName, d.City, d.Region,
       cu.CustomerCode, cu.CustomerName, cu.CustomerType,
       r.RepCode, r.RepName, r.Territory, r.Team, r.ManagerName,
       p.ProductCode, p.BrandName, p.Molecule, p.Strength, p.DosageForm, p.PackSize, p.TherapeuticArea,
       s.PaidUnits, s.BonusUnits, s.GrossValueEGP, s.DiscountEGP, s.NetValueEGP
FROM dbo.PHA_FACT_SALES s
JOIN dbo.DIM_CALENDAR c        ON c.CalendarDate = s.InvoiceDate
JOIN dbo.PHA_DIM_DISTRIBUTOR d ON d.DistributorId = s.DistributorId
JOIN dbo.PHA_DIM_CUSTOMER cu   ON cu.CustomerId = s.CustomerId
JOIN dbo.PHA_DIM_MEDREP r      ON r.RepId = s.RepId
JOIN dbo.PHA_DIM_PRODUCT p     ON p.ProductId = s.ProductId');

EXEC (N'CREATE VIEW dbo.VW_PHA_DOCTOR_CALLS AS
SELECT dc.CallId, dc.CallDate, c.[Year], c.MonthNo, c.[MonthName], c.YearMonth,
       r.RepCode, r.RepName, r.Territory, r.City, r.Region, r.Team, r.ManagerName,
       d.DoctorCode, d.DoctorName, d.Specialty, d.Category AS DoctorCategory, d.PracticeType,
       dc.CallType, dc.CallShift, dc.ProductsDetailed, dc.SampleUnits
FROM dbo.PHA_FACT_DOCTOR_CALLS dc
JOIN dbo.DIM_CALENDAR c   ON c.CalendarDate = dc.CallDate
JOIN dbo.PHA_DIM_MEDREP r ON r.RepId = dc.RepId
JOIN dbo.PHA_DIM_DOCTOR d ON d.DoctorId = dc.DoctorId');

EXEC (N'CREATE VIEW dbo.VW_PHA_BATCH_PRODUCTION AS
SELECT b.BatchId, b.BatchNo, b.MfgDate, c.[Year], c.MonthNo, c.[MonthName], c.YearMonth, b.ExpiryDate,
       p.ProductCode, p.BrandName, p.DosageForm, p.TherapeuticArea, b.ProductionLine,
       b.TheoreticalQty, b.ActualQty, b.YieldPct, b.QCStatus, b.QCReleaseDate
FROM dbo.PHA_FACT_BATCH_PRODUCTION b
JOIN dbo.DIM_CALENDAR c    ON c.CalendarDate = b.MfgDate
JOIN dbo.PHA_DIM_PRODUCT p ON p.ProductId = b.ProductId');

EXEC (N'CREATE VIEW dbo.VW_PHA_STOCK AS
SELECT s.SnapshotDate, p.ProductCode, p.BrandName, p.DosageForm, p.TherapeuticArea,
       s.BatchNo, s.MfgDate, s.ExpiryDate, s.DaysToExpiry, s.UnitsOnHand, s.StockValueEGP
FROM dbo.PHA_FACT_STOCK s
JOIN dbo.PHA_DIM_PRODUCT p ON p.ProductId = s.ProductId');

EXEC (N'CREATE VIEW dbo.VW_PHA_RETURNS AS
SELECT rt.ReturnId, rt.ReturnNo, rt.ReturnDate, c.[Year], c.MonthNo, c.[MonthName], c.YearMonth,
       d.DistributorName, d.Region, cu.CustomerName, cu.CustomerType,
       p.ProductCode, p.BrandName, p.TherapeuticArea, rt.Units, rt.ValueEGP, rt.ReturnReason
FROM dbo.PHA_FACT_RETURNS rt
JOIN dbo.DIM_CALENDAR c        ON c.CalendarDate = rt.ReturnDate
JOIN dbo.PHA_DIM_DISTRIBUTOR d ON d.DistributorId = rt.DistributorId
JOIN dbo.PHA_DIM_CUSTOMER cu   ON cu.CustomerId = rt.CustomerId
JOIN dbo.PHA_DIM_PRODUCT p     ON p.ProductId = rt.ProductId');

EXEC (N'CREATE VIEW dbo.VW_PHA_TARGETS AS
SELECT t.TargetMonth, t.YearMonth, r.RepCode, r.RepName, r.Territory, r.Region, r.Team, r.ManagerName, t.TargetValueEGP
FROM dbo.PHA_FACT_TARGETS t
JOIN dbo.PHA_DIM_MEDREP r ON r.RepId = t.RepId');

/* --------------------------------------------------------------- check */
SELECT 'PHA sales' AS What, YEAR(InvoiceDate) AS [Year], COUNT(*) AS [Rows], SUM(NetValueEGP) AS NetValueEGP
FROM dbo.PHA_FACT_SALES GROUP BY YEAR(InvoiceDate)
UNION ALL
SELECT 'PHA doctor calls', YEAR(CallDate), COUNT(*), NULL FROM dbo.PHA_FACT_DOCTOR_CALLS GROUP BY YEAR(CallDate)
ORDER BY 1, 2;
GO


PRINT N'===== 05-cement-granite.sql ====='
GO
/* =====================================================================
   BusinessAnalytics business DB  --  step 5 of 5: CEMENT domain (Granite Cement, EGYPT)
   ---------------------------------------------------------------------
   Synthetic data for two cement plants, 1 Jan 2024 to today:
     truck-wise dispatches to dealers, bulk customers and export buyers
     (bags, tonnes, 14% VAT, freight, discount, net retention, in EGP),
     daily kiln / cement production with fuel and power, monthly dispatch
     targets per plant and market.

   Run AFTER 01-calendar.sql. Re-runnable: drops and rebuilds
   every CEM_* table and VW_CEM_* view, nothing else.
   ===================================================================== */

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
-- Old CEM_* tables are dropped in their own batch first: the main batch below is
-- compiled before it runs, and an old table with old column names fails that compile.
DECLARE @drop0 NVARCHAR(MAX) = N'';
SELECT @drop0 += N'DROP VIEW dbo.' + QUOTENAME(name) + N';' FROM sys.views WHERE name LIKE N'VW[_]CEM[_]%';
SELECT @drop0 += N'DROP TABLE dbo.' + QUOTENAME(name) + N';' FROM sys.tables WHERE name LIKE N'CEM[_]%';
EXEC sp_executesql @drop0;
GO
SET NOCOUNT ON;

IF OBJECT_ID(N'dbo.DIM_CALENDAR') IS NULL
BEGIN
  RAISERROR(N'DIM_CALENDAR is missing - run 01-calendar.sql first.', 16, 1);
  RETURN;
END

DECLARE @drop NVARCHAR(MAX) = N'';
SELECT @drop += N'DROP VIEW dbo.' + QUOTENAME(name) + N';' FROM sys.views WHERE name LIKE N'VW[_]CEM[_]%';
SELECT @drop += N'DROP TABLE dbo.' + QUOTENAME(name) + N';' FROM sys.tables WHERE name LIKE N'CEM[_]%';
EXEC sp_executesql @drop;

DECLARE @Start    DATE = '2024-01-01';
DECLARE @End      DATE = CAST(GETDATE() AS DATE);
DECLARE @CurMonth DATE = DATEFROMPARTS(YEAR(@End), MONTH(@End), 1);

IF OBJECT_ID('tempdb..#n') IS NOT NULL DROP TABLE #n;
SELECT TOP (20000) CAST(ROW_NUMBER() OVER (ORDER BY (SELECT NULL)) - 1 AS INT) AS n
INTO #n FROM sys.all_columns a CROSS JOIN sys.all_columns b;
CREATE UNIQUE CLUSTERED INDEX ix_n ON #n(n);

/* ---------------------------------------------------------------- dims */
CREATE TABLE dbo.CEM_DIM_PLANT (
  PlantId                INT          NOT NULL PRIMARY KEY,
  PlantName              NVARCHAR(60) NOT NULL,
  Location               NVARCHAR(40) NOT NULL,
  Zone                   NVARCHAR(10) NOT NULL,   -- North / South
  KilnCount              INT          NOT NULL,
  ClinkerCapacityTPD     INT          NOT NULL,   -- tonnes per day, all kilns
  CementCapacityTPD      INT          NOT NULL,
  MaintenanceMonth       TINYINT      NOT NULL    -- month of the yearly kiln shutdown
);
INSERT dbo.CEM_DIM_PLANT VALUES
 (1, N'Granite North Plant', N'Ain Sokhna (Suez)', N'North', 2, 7000, 7350, 2),
 (2, N'Granite South Plant', N'Beni Suef',         N'South', 1, 5000, 5250, 7);

CREATE TABLE dbo.CEM_DIM_PRODUCT (
  ProductId          INT           NOT NULL PRIMARY KEY,
  ProductCode        VARCHAR(12)   NOT NULL,
  ProductName        NVARCHAR(60)  NOT NULL,
  CementType         NVARCHAR(30)  NOT NULL,   -- OPC / SRC / Composite (PCC)
  PackType           NVARCHAR(10)  NOT NULL,   -- Bag / Bulk
  Market             NVARCHAR(10)  NOT NULL,   -- Local / Export
  BasePricePerTonneEGP DECIMAL(12,2) NOT NULL, -- Jan 2024; local prices include 14% VAT; export = USD 40 at 30.90
  ClinkerFactor      DECIMAL(4,2)  NOT NULL    -- tonnes of clinker in one tonne of this cement
);
INSERT dbo.CEM_DIM_PRODUCT VALUES
 (1,'GC-OPC-BAG',N'Granite OPC 42.5 (50 kg bag)',     N'OPC',             N'Bag', N'Local', 2200, 0.92),
 (2,'GC-SRC-BAG',N'Granite SRC (50 kg bag)',          N'SRC',             N'Bag', N'Local', 2350, 0.93),
 (3,'GC-PCC-BAG',N'Granite Composite (50 kg bag)',    N'Composite (PCC)', N'Bag', N'Local', 2050, 0.72),
 (4,'GC-OPC-BLK',N'Granite OPC Bulk',                 N'OPC',             N'Bulk',N'Local', 2100, 0.92),
 (5,'GC-OPC-EXP',N'Granite OPC Export (50 kg bag)',   N'OPC',             N'Bag', N'Export',1236, 0.92);

CREATE TABLE dbo.CEM_DIM_CUSTOMER (
  CustomerId      INT           NOT NULL PRIMARY KEY,
  CustomerCode    VARCHAR(10)   NOT NULL,
  CustomerName    NVARCHAR(80)  NOT NULL,
  CustomerType    NVARCHAR(20)  NOT NULL,   -- Dealer / Bulk - RMC / Bulk - Builder / Export
  City            NVARCHAR(40)  NOT NULL,
  Country         NVARCHAR(40)  NOT NULL,
  Region          NVARCHAR(20)  NOT NULL,   -- North / South / Export
  PlantId         INT           NOT NULL,   -- plant that serves it
  CreditLimitEGP  DECIMAL(16,2) NOT NULL,
  SalesWeight     INT           NOT NULL
);
-- 120 dealers: 70 served by the North plant, 50 by the South plant.
INSERT dbo.CEM_DIM_CUSTOMER
SELECT x.n + 1, CONCAT('CD-', RIGHT(CONCAT('00', x.n + 1), 3)),
       CONCAT(CHOOSE(1 + (x.n * 7) % 15, N'El Nasr',N'Misr',N'El Ahram',N'Star',N'El Salam',N'United',N'Royal',N'Five Star',
                                       N'El Amal',N'El Fath',N'Nile',N'El Wadi',N'Sinai',N'El Delta',N'El Saeed'),
              N' ', CHOOSE(1 + x.n % 3, N'Cement Traders', N'Building Materials', N'Cement Agency'), N' ', x.City),
       N'Dealer', x.City, N'Egypt', CASE WHEN x.n < 70 THEN N'North' ELSE N'South' END,
       CASE WHEN x.n < 70 THEN 1 ELSE 2 END,
       1000000 + 200000 * (x.n % 10),
       1 + x.n % 5
FROM (SELECT n,
             CASE WHEN n < 70 THEN CHOOSE(1 + n % 10, N'Cairo',N'Giza',N'Suez',N'Ismailia',N'Port Said',
                                                     N'Alexandria',N'Tanta',N'Mansoura',N'Zagazig',N'10th of Ramadan City')
                  ELSE CHOOSE(1 + n % 8, N'Beni Suef',N'Minya',N'Assiut',N'Sohag',N'Qena',N'Luxor',N'Aswan',N'Fayoum') END AS City
      FROM #n WHERE n < 120) x;

INSERT dbo.CEM_DIM_CUSTOMER VALUES
 (121,'CB-121',N'New Capital Ready Mix',           N'Bulk - RMC',    N'New Administrative Capital',N'Egypt',N'North', 1, 8000000, 6),
 (122,'CB-122',N'Nile Concrete Solutions',         N'Bulk - RMC',    N'Cairo',     N'Egypt',      N'North', 1, 7000000, 6),
 (123,'CB-123',N'Delta Infrastructure Contractors',N'Bulk - Builder',N'Tanta',     N'Egypt',      N'North', 1, 6000000, 5),
 (124,'CB-124',N'Canal Highway Construction',      N'Bulk - Builder',N'Ismailia',  N'Egypt',      N'North', 1, 6000000, 5),
 (125,'CB-125',N'Sheikh Zayed Ready Mix',          N'Bulk - RMC',    N'Giza',      N'Egypt',      N'North', 1, 5000000, 4),
 (126,'CB-126',N'Alamein Coastal Developers',      N'Bulk - Builder',N'El Alamein',N'Egypt',      N'North', 1, 6000000, 4),
 (127,'CB-127',N'Upper Egypt Ready Mix',           N'Bulk - RMC',    N'Assiut',    N'Egypt',      N'South', 2, 8000000, 6),
 (128,'CB-128',N'Saeed Builders',                  N'Bulk - Builder',N'Sohag',     N'Egypt',      N'South', 2, 7000000, 5),
 (129,'CB-129',N'Minya Concrete Works',            N'Bulk - RMC',    N'Minya',     N'Egypt',      N'South', 2, 5000000, 4),
 (130,'CB-130',N'Luxor Infrastructure Co.',        N'Bulk - Builder',N'Luxor',     N'Egypt',      N'South', 2, 6000000, 4),
 (131,'CB-131',N'Aswan Riverside Developers',      N'Bulk - Builder',N'Aswan',     N'Egypt',      N'South', 2, 4000000, 3),
 (132,'CB-132',N'National Roads Joint Venture',    N'Bulk - Builder',N'Suez',      N'Egypt',      N'North', 1,10000000, 5),
 (133,'CE-133',N'Benghazi Building Supplies',      N'Export',        N'Benghazi',  N'Libya',      N'Export',1,       0, 5),
 (134,'CE-134',N'Tripoli Cement Traders',          N'Export',        N'Tripoli',   N'Libya',      N'Export',1,       0, 4),
 (135,'CE-135',N'Tema Cement Importers',           N'Export',        N'Tema',      N'Ghana',      N'Export',1,       0, 4),
 (136,'CE-136',N'Abidjan Construction Supplies',   N'Export',        N'Abidjan',   N'Cote d''Ivoire',N'Export',1,    0, 3),
 (137,'CE-137',N'Mombasa Cement Distributors',     N'Export',        N'Mombasa',   N'Kenya',      N'Export',1,       0, 3),
 (138,'CE-138',N'Port Sudan Building Materials',   N'Export',        N'Port Sudan',N'Sudan',      N'Export',2,       0, 6),
 (139,'CE-139',N'Khartoum Cement Traders',         N'Export',        N'Khartoum',  N'Sudan',      N'Export',2,       0, 4),
 (140,'CE-140',N'Wadi Halfa Construction Trading', N'Export',        N'Wadi Halfa',N'Sudan',      N'Export',2,       0, 2);

/* ---------------------------------------------------------- dispatches */
IF OBJECT_ID('tempdb..#cw') IS NOT NULL DROP TABLE #cw;
SELECT CustomerId, PlantId,
       SUM(SalesWeight) OVER (PARTITION BY PlantId ORDER BY CustomerId ROWS UNBOUNDED PRECEDING) - SalesWeight AS cLo,
       SUM(SalesWeight) OVER (PARTITION BY PlantId ORDER BY CustomerId ROWS UNBOUNDED PRECEDING) AS cHi,
       SUM(SalesWeight) OVER (PARTITION BY PlantId) AS tot
INTO #cw FROM dbo.CEM_DIM_CUSTOMER;

-- Trucks per plant per day. Construction slows in the summer heat (July-August)
-- and around Eid; Fridays run at half pace. Plants run every day.
IF OBJECT_ID('tempdb..#day') IS NOT NULL DROP TABLE #day;
SELECT c.CalendarDate AS d, c.MonthNo, DATEDIFF(MONTH, @Start, c.CalendarDate) AS mi, pl.PlantId,
       CAST(ROUND(CASE pl.PlantId WHEN 1 THEN 5400 ELSE 4900 END
                  * CHOOSE(c.MonthNo, 1.00,1.05,0.95,0.95,1.05,0.95,0.85,0.85,0.95,1.08,1.10,1.08)
                  * (1 + 0.004 * DATEDIFF(MONTH, @Start, c.CalendarDate))
                  * CASE WHEN c.HolidayName LIKE N'Eid%' OR c.HolidayName = N'Arafat Day' THEN 0.15
                         WHEN c.HolidayName IS NOT NULL THEN 0.60
                         WHEN c.WeekdayNo = 5 THEN 0.50 ELSE 1.0 END
                  * (0.85 + 0.30 * (CAST(ABS(CHECKSUM(NEWID()) % 1000000) AS FLOAT) / 1000000.0)) / 32.0, 0) AS INT) AS trucks
INTO #day
FROM dbo.DIM_CALENDAR c CROSS JOIN dbo.CEM_DIM_PLANT pl
WHERE c.CalendarDate BETWEEN @Start AND @End;

IF OBJECT_ID('tempdb..#t') IS NOT NULL DROP TABLE #t;
SELECT d.d, d.MonthNo, d.mi, d.PlantId, n.n AS TruckIdx,
       CAST(ABS(CHECKSUM(NEWID()) % 1000000) AS FLOAT) / 1000000.0 AS r1,
       CAST(ABS(CHECKSUM(NEWID()) % 1000000) AS FLOAT) / 1000000.0 AS r2,
       CAST(ABS(CHECKSUM(NEWID()) % 1000000) AS FLOAT) / 1000000.0 AS r3,
       CAST(ABS(CHECKSUM(NEWID()) % 1000000) AS FLOAT) / 1000000.0 AS r4,
       CAST(ABS(CHECKSUM(NEWID()) % 1000000) AS FLOAT) / 1000000.0 AS r5,
       CAST(ABS(CHECKSUM(NEWID()) % 1000000) AS FLOAT) / 1000000.0 AS r6
INTO #t
FROM #day d JOIN #n n ON n.n < d.trucks;

IF OBJECT_ID('tempdb..#t2') IS NOT NULL DROP TABLE #t2;
SELECT t.*, cu.CustomerId, cu.CustomerType,
       -- composite cement gains share over time (lower clinker, lower cost)
       CASE WHEN cu.CustomerType = N'Export' THEN 5
            WHEN cu.CustomerType LIKE N'Bulk%' THEN 4
            WHEN t.r2 < 0.62 - 0.10 * t.mi / 36.0 THEN 1
            WHEN t.r2 < 0.75 - 0.10 * t.mi / 36.0 THEN 2
            ELSE 3 END AS ProductId,
       CASE WHEN cu.CustomerType LIKE N'Bulk%' THEN CAST(30 + 15 * t.r3 AS DECIMAL(10,2))
            ELSE CAST(ROUND((20 + 20 * t.r3) * 20, 0) / 20.0 AS DECIMAL(10,2)) END AS Tonnes
INTO #t2
FROM #t t
JOIN #cw cw ON cw.PlantId = t.PlantId AND FLOOR(t.r1 * cw.tot) >= cw.cLo AND FLOOR(t.r1 * cw.tot) < cw.cHi
JOIN dbo.CEM_DIM_CUSTOMER cu ON cu.CustomerId = cw.CustomerId;

CREATE TABLE dbo.CEM_FACT_DISPATCH (
  DispatchId        INT IDENTITY(1,1) PRIMARY KEY,
  DeliveryNo        VARCHAR(20)   NOT NULL,
  DispatchDate      DATE          NOT NULL,
  PlantId           INT           NOT NULL,
  CustomerId        INT           NOT NULL,
  ProductId         INT           NOT NULL,
  Bags              INT           NOT NULL,   -- 50 kg bags, 0 for bulk
  Tonnes            DECIMAL(10,2) NOT NULL,
  TransportMode     NVARCHAR(20)  NOT NULL,   -- Truck / Trailer / Bulker / Trailer to Port
  IsDelivered       BIT           NOT NULL,   -- 1 = company pays freight to site, 0 = ex-factory
  GrossValueEGP     DECIMAL(16,2) NOT NULL,   -- invoice value in EGP; local prices include 14% VAT
  VATEGP            DECIMAL(16,2) NOT NULL,   -- 14% VAT inside the local price, 0 on export
  FreightEGP        DECIMAL(16,2) NOT NULL,
  DiscountEGP       DECIMAL(16,2) NOT NULL,
  NetRetentionEGP   DECIMAL(16,2) NOT NULL    -- Gross - VAT - Freight - Discount
);
INSERT dbo.CEM_FACT_DISPATCH (DeliveryNo, DispatchDate, PlantId, CustomerId, ProductId, Bags, Tonnes, TransportMode, IsDelivered,
       GrossValueEGP, VATEGP, FreightEGP, DiscountEGP, NetRetentionEGP)
SELECT CONCAT('DN', t.PlantId, '-', CONVERT(CHAR(6), t.d, 12), '-', RIGHT(CONCAT('00', t.TruckIdx + 1), 3)),
       t.d, t.PlantId, t.CustomerId, t.ProductId,
       CASE WHEN p.PackType = N'Bag' THEN CAST(t.Tonnes * 20 AS INT) ELSE 0 END,
       t.Tonnes,
       -- North plant exports by sea through Ain Sokhna; South plant exports by road to Sudan
       CASE WHEN t.CustomerType = N'Export' AND t.PlantId = 1 THEN N'Trailer to Port'
            WHEN p.PackType = N'Bulk' THEN N'Bulker'
            WHEN t.Tonnes >= 30 THEN N'Trailer' ELSE N'Truck' END,
       dl.Dlv,
       g.Gross, g.Vat, g.Frt, g.Disc,
       g.Gross - g.Vat - g.Frt - g.Disc
FROM #t2 t
JOIN dbo.CEM_DIM_PRODUCT p ON p.ProductId = t.ProductId
JOIN dbo.DIM_CALENDAR cal ON cal.CalendarDate = t.d
CROSS APPLY (SELECT CASE WHEN t.CustomerType LIKE N'Bulk%' THEN 1
                         WHEN t.CustomerType = N'Export' THEN 0
                         WHEN t.r4 < 0.50 THEN 1 ELSE 0 END AS Dlv) dl
-- Local prices step up after the March 2024 float and again each January;
-- export is priced in USD (40 per tonne, rising slowly) at the day's rate.
CROSS APPLY (SELECT CAST(CASE WHEN p.Market = N'Export'
                              THEN t.Tonnes * 40.0 * (1 + 0.02 * t.mi / 12.0) * cal.UsdEgpRate
                              ELSE t.Tonnes * p.BasePricePerTonneEGP
                                   * CASE WHEN t.d >= '2026-01-01' THEN 1.85 WHEN t.d >= '2025-01-01' THEN 1.75
                                          WHEN t.d >= '2024-03-06' THEN 1.40 ELSE 1.00 END END
                         * (0.98 + 0.04 * t.r5) AS DECIMAL(16,2)) AS Gross0) g0
CROSS APPLY (SELECT g0.Gross0 AS Gross,
                    CAST(CASE WHEN p.Market = N'Export' THEN 0 ELSE g0.Gross0 * 14 / 114.0 END AS DECIMAL(16,2)) AS Vat,
                    CAST(CASE WHEN t.CustomerType = N'Export' AND t.PlantId = 1 THEN t.Tonnes * 120
                              WHEN t.CustomerType = N'Export' THEN 0
                              WHEN dl.Dlv = 1 THEN t.Tonnes * (80 + 170 * t.r6) ELSE 0 END AS DECIMAL(16,2)) AS Frt,
                    CAST(CASE WHEN t.CustomerType = N'Dealer' THEN t.Tonnes * 20 * (3 * t.r6)
                              WHEN t.CustomerType LIKE N'Bulk%' THEN g0.Gross0 * 0.02 ELSE 0 END AS DECIMAL(16,2)) AS Disc) g;

CREATE INDEX ix_cem_disp_date ON dbo.CEM_FACT_DISPATCH (DispatchDate) INCLUDE (PlantId, CustomerId, ProductId, Tonnes, NetRetentionEGP);

/* ---------------------------------------------------------- production */
IF OBJECT_ID('tempdb..#dd') IS NOT NULL DROP TABLE #dd;
SELECT d.DispatchDate AS d, d.PlantId, SUM(d.Tonnes) AS Tonnes,
       SUM(d.Tonnes * p.ClinkerFactor) / NULLIF(SUM(d.Tonnes), 0) AS MixCF
INTO #dd
FROM dbo.CEM_FACT_DISPATCH d JOIN dbo.CEM_DIM_PRODUCT p ON p.ProductId = d.ProductId
GROUP BY d.DispatchDate, d.PlantId;

IF OBJECT_ID('tempdb..#pd') IS NOT NULL DROP TABLE #pd;
SELECT c.CalendarDate AS d, c.[Year], c.MonthNo, DATEDIFF(MONTH, @Start, c.CalendarDate) AS mi,
       pl.PlantId, pl.KilnCount, pl.ClinkerCapacityTPD, pl.MaintenanceMonth,
       ISNULL(dd.Tonnes, 0) AS DispTonnes, ISNULL(dd.MixCF, 0.88) AS MixCF,
       CAST(ABS(CHECKSUM(NEWID()) % 1000000) AS FLOAT) / 1000000.0 AS r1,
       CAST(ABS(CHECKSUM(NEWID()) % 1000000) AS FLOAT) / 1000000.0 AS r2,
       CAST(ABS(CHECKSUM(NEWID()) % 1000000) AS FLOAT) / 1000000.0 AS r3,
       CAST(ABS(CHECKSUM(NEWID()) % 1000000) AS FLOAT) / 1000000.0 AS r4,
       CAST(ABS(CHECKSUM(NEWID()) % 1000000) AS FLOAT) / 1000000.0 AS r5,
       CAST(ABS(CHECKSUM(NEWID()) % 1000000) AS FLOAT) / 1000000.0 AS r6,
       CAST(ABS(CHECKSUM(NEWID()) % 1000000) AS FLOAT) / 1000000.0 AS r7
INTO #pd
FROM dbo.DIM_CALENDAR c CROSS JOIN dbo.CEM_DIM_PLANT pl
LEFT JOIN #dd dd ON dd.d = c.CalendarDate AND dd.PlantId = pl.PlantId
WHERE c.CalendarDate BETWEEN @Start AND @End;

IF OBJECT_ID('tempdb..#pd2') IS NOT NULL DROP TABLE #pd2;
SELECT p.*,
       24 * p.KilnCount AS AvailH,
       CAST(CASE WHEN h.RawH < 0 THEN 0 ELSE h.RawH END AS DECIMAL(6,2)) AS RunH,
       CASE WHEN p.MonthNo = p.MaintenanceMonth AND DAY(p.d) <= 15 THEN N'Annual Maintenance'
            WHEN p.r1 < 0.06 THEN CHOOSE(1 + CAST(FLOOR(p.r3 * 4) AS INT), N'Kiln Feed Trip', N'Cooler Fault', N'Power Trip', N'Refractory Hot Spot')
            END AS StopReason
INTO #pd2
FROM #pd p
-- yearly shutdown of one kiln for the first 15 days of the plant's maintenance
-- month (the South plant has one kiln, so it stops), plus a few random trips
CROSS APPLY (SELECT 24.0 * p.KilnCount
                    - CASE WHEN p.MonthNo = p.MaintenanceMonth AND DAY(p.d) <= 15 THEN 24 ELSE 0 END
                    - CASE WHEN p.r1 < 0.06 THEN 2 + 8 * p.r2 ELSE 0.5 * p.r2 END AS RawH) h;

CREATE TABLE dbo.CEM_FACT_PRODUCTION (
  ProductionDate      DATE          NOT NULL,
  PlantId             INT           NOT NULL,
  KilnAvailableHours  DECIMAL(6,2)  NOT NULL,   -- 24 x number of kilns
  KilnRunningHours    DECIMAL(6,2)  NOT NULL,
  KilnStoppageReason  NVARCHAR(40)  NULL,
  ClinkerProducedT    DECIMAL(12,2) NOT NULL,
  CementProducedT     DECIMAL(12,2) NOT NULL,
  ClinkerConsumedT    DECIMAL(12,2) NOT NULL,   -- clinker ground into cement
  PowerKWh            DECIMAL(14,2) NOT NULL,
  CoalConsumedT       DECIMAL(12,2) NOT NULL,
  CoalCostEGP         DECIMAL(16,2) NOT NULL,
  PowerCostEGP        DECIMAL(16,2) NOT NULL,
  PRIMARY KEY (ProductionDate, PlantId)
);
INSERT dbo.CEM_FACT_PRODUCTION
SELECT p.d, p.PlantId, p.AvailH, p.RunH, p.StopReason, x.Clk, x.Cem,
       CAST(x.Cem * p.MixCF * (0.99 + 0.02 * p.r6) AS DECIMAL(12,2)),
       x.Kwh, x.Coal,
       CAST(x.Coal * CASE WHEN p.[Year] = 2024 THEN 5500 WHEN p.[Year] = 2025 THEN 6200 ELSE 6000 END * (0.95 + 0.10 * p.r7) AS DECIMAL(16,2)),
       -- waste-heat recovery and solar bring the blended power rate down
       CAST(x.Kwh * CASE WHEN p.[Year] = 2024 THEN 1.90 WHEN p.[Year] = 2025 THEN 2.40 ELSE 2.30 END AS DECIMAL(16,2))
FROM #pd2 p
CROSS APPLY (SELECT
   CAST(p.ClinkerCapacityTPD * p.RunH / p.AvailH * (0.96 + 0.07 * p.r4) AS DECIMAL(12,2)) AS Clk,
   CAST(p.DispTonnes * (0.95 + 0.10 * p.r5) AS DECIMAL(12,2)) AS Cem) c0
CROSS APPLY (SELECT c0.Clk AS Clk, c0.Cem AS Cem,
   CAST(c0.Cem * (100 - 6 * p.mi / 36.0 + 8 * (p.r6 - 0.5)) AS DECIMAL(14,2)) AS Kwh,
   CAST(c0.Clk * (0.12 + 0.01 * p.r2) AS DECIMAL(12,2)) AS Coal) x;

/* ------------------------------------------------------------- targets */
IF OBJECT_ID('tempdb..#sa') IS NOT NULL DROP TABLE #sa;
SELECT DATEFROMPARTS(YEAR(d.DispatchDate), MONTH(d.DispatchDate), 1) AS M, d.PlantId, p.Market, SUM(d.Tonnes) AS T
INTO #sa
FROM dbo.CEM_FACT_DISPATCH d JOIN dbo.CEM_DIM_PRODUCT p ON p.ProductId = d.ProductId
GROUP BY DATEFROMPARTS(YEAR(d.DispatchDate), MONTH(d.DispatchDate), 1), d.PlantId, p.Market;

CREATE TABLE dbo.CEM_FACT_TARGETS (
  TargetMonth   DATE          NOT NULL,   -- first day of the month
  YearMonth     CHAR(7)       NOT NULL,
  PlantId       INT           NOT NULL,
  Market        NVARCHAR(10)  NOT NULL,   -- Local / Export
  TargetTonnes  DECIMAL(12,2) NOT NULL,   -- target on Tonnes of CEM_FACT_DISPATCH
  PRIMARY KEY (TargetMonth, PlantId, Market)
);
INSERT dbo.CEM_FACT_TARGETS
SELECT t.M, CONVERT(CHAR(7), t.M, 120), t.PlantId, t.Market, CAST(t.Base * t.f AS DECIMAL(12,2))
FROM (
  SELECT m.M, pm.PlantId, pm.Market,
         CASE WHEN m.M < @CurMonth THEN a.T ELSE ly.T END AS Base,
         CASE WHEN m.M < @CurMonth THEN 0.92 + 0.20 * r.r ELSE 1.06 * (0.97 + 0.08 * r.r) END AS f
  FROM (SELECT DISTINCT MonthStart AS M FROM dbo.DIM_CALENDAR) m
  CROSS JOIN (SELECT DISTINCT pl.PlantId, p.Market FROM dbo.CEM_DIM_PLANT pl CROSS JOIN dbo.CEM_DIM_PRODUCT p) pm
  CROSS APPLY (SELECT CAST(ABS(CHECKSUM(NEWID()) % 1000000) AS FLOAT) / 1000000.0 AS r) r
  LEFT JOIN #sa a  ON a.M = m.M AND a.PlantId = pm.PlantId AND a.Market = pm.Market
  LEFT JOIN #sa ly ON ly.M = DATEADD(YEAR, -1, m.M) AND ly.PlantId = pm.PlantId AND ly.Market = pm.Market
) t
WHERE t.Base IS NOT NULL;

/* --------------------------------------------------------------- views */
EXEC (N'CREATE VIEW dbo.VW_CEM_DISPATCH AS
SELECT d.DispatchId, d.DeliveryNo, d.DispatchDate, c.[Year], c.MonthNo, c.[MonthName], c.YearMonth, c.FiscalYear,
       pl.PlantName, pl.Zone AS PlantZone,
       cu.CustomerCode, cu.CustomerName, cu.CustomerType, cu.City, cu.Country, cu.Region,
       p.ProductCode, p.ProductName, p.CementType, p.PackType, p.Market,
       d.Bags, d.Tonnes, d.TransportMode, d.IsDelivered,
       d.GrossValueEGP, d.VATEGP, d.FreightEGP, d.DiscountEGP, d.NetRetentionEGP
FROM dbo.CEM_FACT_DISPATCH d
JOIN dbo.DIM_CALENDAR c      ON c.CalendarDate = d.DispatchDate
JOIN dbo.CEM_DIM_PLANT pl    ON pl.PlantId = d.PlantId
JOIN dbo.CEM_DIM_CUSTOMER cu ON cu.CustomerId = d.CustomerId
JOIN dbo.CEM_DIM_PRODUCT p   ON p.ProductId = d.ProductId');

EXEC (N'CREATE VIEW dbo.VW_CEM_PRODUCTION AS
SELECT pr.ProductionDate, c.[Year], c.MonthNo, c.[MonthName], c.YearMonth, c.FiscalYear,
       pl.PlantName, pl.Zone AS PlantZone, pl.ClinkerCapacityTPD, pl.CementCapacityTPD,
       pr.KilnAvailableHours, pr.KilnRunningHours, pr.KilnStoppageReason,
       pr.ClinkerProducedT, pr.CementProducedT, pr.ClinkerConsumedT,
       pr.PowerKWh, pr.CoalConsumedT, pr.CoalCostEGP, pr.PowerCostEGP
FROM dbo.CEM_FACT_PRODUCTION pr
JOIN dbo.DIM_CALENDAR c   ON c.CalendarDate = pr.ProductionDate
JOIN dbo.CEM_DIM_PLANT pl ON pl.PlantId = pr.PlantId');

EXEC (N'CREATE VIEW dbo.VW_CEM_TARGETS AS
SELECT t.TargetMonth, t.YearMonth, pl.PlantName, pl.Zone AS PlantZone, t.Market, t.TargetTonnes
FROM dbo.CEM_FACT_TARGETS t
JOIN dbo.CEM_DIM_PLANT pl ON pl.PlantId = t.PlantId');

/* --------------------------------------------------------------- check */
SELECT 'CEM dispatch' AS What, YEAR(DispatchDate) AS [Year], COUNT(*) AS [Rows], SUM(Tonnes) AS Tonnes, SUM(NetRetentionEGP) AS NetRetentionEGP
FROM dbo.CEM_FACT_DISPATCH GROUP BY YEAR(DispatchDate)
ORDER BY 1, 2;
GO

