# Portfolio Tracker - Project Notes

## Overview
A web-based portfolio tracking system that monitors stock positions and provides real-time updates on portfolio performance.

## Server Configuration

### Hosting Details
- **Server Location**: Mac mini on local network
- **IP Address**: 192.168.1.218
- **Port**: 3000
- **Access URL**: http://192.168.1.218:3000
- **Project Directory**: /Users/davestudio/portfolio-tracker

### Process Management
- **Process Manager**: PM2
- **Service Name**: portfolio-tracker
- **Auto-start**: Enabled (configured to start on Mac mini reboot)
- **Main Server File**: server.js

### PM2 Commands
```bash
pm2 status                          # Check server status
pm2 logs portfolio-tracker          # View server logs
pm2 restart portfolio-tracker       # Restart the server
pm2 stop portfolio-tracker          # Stop the server
pm2 start portfolio-tracker         # Start the server
pm2 save                            # Save current PM2 process list
```

## Project Structure

### Key Files
- `server.js` - Main Express server
- `public/index.html` - Main dashboard page
- `public/portfolio.html` - Portfolio details page
- `public/styles.css` - Shared styles
- `package.json` - Node.js dependencies

### Data Files
- `data/portfolio.csv` - Portfolio positions data
  - Format: Symbol, Quantity, Avg Cost, Current Price
  - Example: AAPL,100,150.00,175.50

## Features

### Dashboard (index.html)
- Total portfolio value display
- Total gain/loss calculation
- Percentage gain/loss
- Real-time stock price updates
- Top gainers and losers
- Sector allocation chart

### Portfolio Page (portfolio.html)
- Detailed position-by-position breakdown
- Individual stock gains/losses
- Current market values
- Price change indicators
- Sortable columns

## API Endpoints

### GET /api/portfolio
Returns complete portfolio data including:
- All positions with current prices
- Total portfolio value
- Total gain/loss
- Individual position metrics

Response format:
```json
{
  "positions": [...],
  "totalValue": 12345.67,
  "totalGain": 1234.56,
  "totalGainPercent": 10.5
}
```

## Setup Instructions (for reference)

### Initial Setup
1. Install dependencies: `npm install`
2. Ensure `data/portfolio.csv` exists with position data
3. Start server: `node server.js`

### Production Setup (Already Completed)
1. Install PM2: `sudo npm install -g pm2`
2. Start with PM2: `pm2 start server.js --name portfolio-tracker`
3. Configure auto-start: `pm2 startup` (follow provided command)
4. Save configuration: `pm2 save`

## Notes
- Server accessible from any device on the local network
- Mac mini must remain powered on for server availability
- PM2 ensures server restarts automatically after Mac mini reboots
- Stock price updates happen in real-time via API calls from the browser

## Report relay

Each report run writes a per-report copy, `data/last-report-<slug>.txt`
(e.g. `last-report-mum-report.txt`), alongside the shared `last-report.txt`,
which is overwritten by whichever report ran last. The per-report plaintext
files are gitignored and are never committed to the public repo. When
`PT_REPORTS_PASSPHRASE` is set in `.env`, an AES-256-GCM encrypted copy
(`.txt.enc`, base64 of salt || iv || tag || ciphertext, scrypt key) is
written alongside it.

A launchd job (`scripts/push-reports.sh`, installed by
`scripts/install-report-push.sh`, every 15 minutes) pushes the snapshots to
GitHub for Muse to relay. Two deployments, chosen at install time:
`private` copies the plaintext files into the private
`dwea/portfolio-reports` repo; `encrypted` commits the ciphertext files to
this repo and syncs the passphrase to the private repo as `passphrase.txt`.
The private repo is needed in both modes. Muse checks the repo at 7 PM
Vancouver and previews any new Mum Report to Dave before it goes to Sheila
by iMessage.
## Schedule Times Are Market Time

Report schedule times (`weekdays-at-10`, etc.) are in market time,
America/Toronto, and both schedulers (server.js node-cron and the runner CLI)
interpret them in that timezone. This keeps every report at the same point in
the trading day year-round: BC no longer changes its clocks, but Eastern
still does. In BC wall-clock terms the reports therefore run an hour later in
winter than in summer (e.g. the "30 minutes after the open" report is at
7:00 AM BC in summer, 8:00 AM BC in winter).

Snapshot dates are market (ET) dates too (`src/market-time.ts`), not UTC —
a Saturday-evening capture in BC is Saturday's history point.

## Extended-hours and weekend pricing

US stocks trade 23 hours a day on weekdays (Nasdaq/NYSE Arca overnight
session 9:00 PM-4:00 AM ET since Dec 6, 2026, one-hour pause 8:00-9:00 PM)
and through the weekend on Bruce ATS (Fri 8:00 PM-Mon 4:00 AM ET since
Dec 11, 2026). Yahoo's `regularMarketPrice` freezes at the 4:00 PM close and
does not show any of that; the live full-day price is in `fulldayPrice`
(plus `preMarketPrice`/`postMarketPrice` in those sessions), which must be
requested by name — it is not in yahoo-finance2's schema.
`selectQuotePrice` in `src/calculator.ts` picks the latest session price and
the change base: prior close on the regular session's own ET day, last
regular close once the ET date has rolled past it (overnight, pre-market,
weekend), so weekend change reads against Friday's close and TSX holdings
read unchanged on weekends. A latest price more than 30% from the regular
close is treated as bad data and ignored.

Daily tracking includes weekends: `getHistory` no longer drops
Saturday/Sunday rows, and server.js captures a silent snapshot for every
enabled report Saturday and Sunday at 17:00 ET (`runner.ts snapshot`, no
report sent, no last-report files). Viewing the charts on a weekend also
refreshes that day's point with live quotes, as on weekdays. Weekend prices
can be thin ATS prints; they are recorded as Yahoo shows them.

## Chart benchmarks

Interactive charts can overlay dashed benchmark lines so an account's Total
line can be read against the market: S&P 500, TSX Composite, Nasdaq-100,
and global equity, toggleable with chips above the chart (S&P 500 and TSX
on by default). They show in % Change mode as index return since the first
chart date, and in $ Change mode as what the account's starting total would
have gained in the index; Total Value mode hides them.

Benchmarks are CAD-listed ETF proxies using Yahoo adjusted closes
(`src/benchmarks.ts`: VFV.TO, XIC.TO, QQC.TO, XEQT.TO), not raw index
levels. Adjusted close includes reinvested distributions, so a
dividend-heavy portfolio is not compared against a price-only index, and
CAD pricing carries the same currency effect the accounts show. History is
fetched from Yahoo for the chart window and cached in memory for 6 hours;
a benchmark failure drops that line instead of failing the chart view.
Benchmark closes are forward-filled across weekends and holidays to the
snapshot dates and rebased to the first chart date.

## Market status pill

The top bar in `public/index.html` shows a market-status pill
(`MarketStatus`, in the top-bar actions, so it is visible on the Portfolios
list and in the editor). It is computed in the browser from the viewer's
clock, in America/Toronto, the same market-time convention as the schedules.
The TSX side is regular session only (9:30 AM-4:00 PM ET, Mon-Fri; early
closes end 1:00 PM ET). The US side is session-aware: pre-market, regular,
post-market, the 8:00-9:00 PM pause, overnight, and weekend trading.

When both markets are in the regular session together it shows one line
("Markets open · Closes in 3h 12m"). Otherwise it shows both segments
("US weekend trading · ends Mon 4 AM | TSX closed · opens Mon 9:30 AM").
It refreshes every 30 seconds.

Holidays and early closes live in `MARKET_HOLIDAYS_US` and
`MARKET_HOLIDAYS_TSX` in `public/index.html`, checked against the NYSE and
TMX calendars in Nov 2026 and covering 2026-2027. Extend the tables each
year; a date past the tables is treated as a regular weekday. The logic is
pure functions (`exchangeStatus`, `usSessionStatus`, `etParts`,
`marketSegment`) with no network dependency, so a Yahoo outage cannot break
it.

## Config auto-sync to GitHub

The GitHub repo is the shared source of truth for holdings (Muse reads
report configs from GitHub; there is no inbound access to the mini).
server.js therefore commits and pushes `reports/*.json` on every config
save or delete, plus a catch-up sync at startup for edits made while the
server was down. Production instance only (port 3000); sync failures log
as `[ConfigSync]` and never fail the save. If a push is rejected because
main moved (merged PR), it rebases the config commit and retries once.
Runtime files are never staged, and `reports/.preview-temp.json` is
gitignored. Commit message matches Dave's convention: "Update holdings
and cash balances".
