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
