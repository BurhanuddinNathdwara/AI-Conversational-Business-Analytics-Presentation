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
