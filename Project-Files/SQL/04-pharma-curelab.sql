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
