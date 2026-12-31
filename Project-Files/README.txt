AI-Powered Conversational Business Analytics Platform
Project file: SQL scripts that build the project database
==========================================================

Members
  Burhanuddin       2412416
  Mohammed Faizan   2412430
  Tahir             2412452

What these scripts do
  They create the business database of the project on Microsoft SQL Server:
  42 tables, 22 views and 8 covering indexes, filled with synthetic data for
  four companies from 1 January 2024 up to the day the script is run.
  No real company data is used.

Files (folder SQL)
  01-calendar.sql           shared calendar table (working days, holidays, USD/EGP rate)
  02-fmcg-nova-foods.sql    Nova Foods, FMCG distribution        9 tables, 5 views
  03-textile-silkora.sql    Silkora Textiles, textile mill      15 tables, 8 views
  04-pharma-curelab.sql     Curelab Pharma, pharmaceuticals     11 tables, 6 views
  05-cement-granite.sql     Granite Cement, cement               6 tables, 3 views
  RUN-ALL.sql               the five scripts above in one file

Files (folder Code)
  The main source files of the application that works on this database.
  They are a selection, not the whole application, so they do not run on their own.
  db.js                      SQL Server connection pool, read-only check, query timeout, parallel statements
  sqlTableGuard.js           checks that the SQL the AI wrote reads only the allowed tables and views
  llm.js                     turns a question into one SQL query and the result into a written answer
  reports.js                 report builder API: one query per chart, 5-minute cache, slicer filters
  EnhancedReportBuilder.jsx  report builder screen: fields, visuals and slicers (React)

How to run
  1. Open SQL Server Management Studio and connect to the server.
  2. Either run RUN-ALL.sql, or run 01 first and then 02 to 05 in any order.
     The first script creates the database BusinessAnalytics if it is missing.
  The FMCG script takes a few minutes because it creates over 2 million rows.
  Each script can be run again: it drops and rebuilds only its own tables and views.
  Each script stops without changing anything if it is not in the BusinessAnalytics database.

What to look at in the scripts
  Tables     CREATE TABLE ... DIM_ tables (master data) and FACT_ tables (transactions)
  Keys       PRIMARY KEY on 40 tables (IDENTITY keys and composite keys)
  Indexes    CREATE INDEX ... (date column) INCLUDE (...) on the largest fact tables
  Views      CREATE VIEW VW_... at the end of each company script
  Loading    set-based INSERT ... SELECT with a numbers table, window functions and CROSS APPLY

Example query on a view
  SELECT TOP 5 DistributorName, SUM(NetValueEGP) AS NetSales
  FROM dbo.VW_FMCG_SECONDARY_SALES
  WHERE InvoiceDate BETWEEN '2026-09-01' AND '2026-09-30'
  GROUP BY DistributorName
  ORDER BY NetSales DESC;
