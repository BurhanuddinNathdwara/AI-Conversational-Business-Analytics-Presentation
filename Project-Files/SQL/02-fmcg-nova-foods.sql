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
