// Google Apps Script for the "Dashboard Data" sheet (Customer Heat dashboard, /heat).
// Paste into that sheet: Extensions -> Apps Script. Deploy -> New deployment -> Web app,
// "Execute as: Me", "Who has access: Anyone within Nutanix Inc".
// Put the resulting /exec URL in HEAT_GSHEET_URL in the VM's .env.
// (After changing this code: Deploy -> Manage deployments -> edit -> Version: New version,
//  so the same /exec URL serves the new code.)
//
// Big tabs (100k+ rows) are sent in pages, and only the columns the dashboard uses:
//   ?meta=1                 -> tab names, kept headers and row counts
//   ?tab=cases&page=0       -> rows 0 .. PAGE_SIZE-1 of that tab (kept columns only)
//   (no parameters)         -> everything at once (old behaviour; slow for big sheets)

// Tab names in the sheet. Change here if you rename a tab.
const TABS = {
  escalations: 'Escalations Events',
  cases: 'Initial Priority',
  surveys: 'Surveys',
};

// Columns the dashboard reads, matched on the header text. Other columns are not sent.
const KEEP = {
  escalations: /case number|event ?time|created date|account name|region|case owner/i,
  cases: /account name|opened|created|^age|priority|subregion|case number/i,
  surveys: /case number|survey number|account name|region|comment|opened|date|likelihood|nps|overall|satisf|score/i,
};

const PAGE_SIZE = 25000;

function sheetOf_(key) {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(TABS[key]);
  if (!sheet) throw new Error('tab not found: ' + TABS[key]);
  return sheet;
}

// Header row + the indexes (0-based) of the columns we keep.
function columns_(sheet, key) {
  const width = sheet.getLastColumn();
  const headers = sheet.getRange(1, 1, 1, width).getDisplayValues()[0].map(h => String(h).replace(/\s+/g, ' ').trim());
  const keep = headers.map((h, i) => (h && KEEP[key].test(h) ? i : -1)).filter(i => i >= 0);
  return { headers: headers, keep: keep };
}

// Raw values are much faster to read than display values; dates are sent as "yyyy-MM-dd HH:mm".
// (Plain JavaScript formatting: Utilities.formatDate is far too slow for 100k cells.
//  The time zone is the script's: Project Settings -> Time zone; keep it the same as the sheet's.)
const pad_ = (n) => (n < 10 ? '0' : '') + n;
function cell_(v) {
  if (v instanceof Date) {
    return v.getFullYear() + '-' + pad_(v.getMonth() + 1) + '-' + pad_(v.getDate()) + ' ' + pad_(v.getHours()) + ':' + pad_(v.getMinutes());
  }
  return v === null || v === undefined ? '' : String(v);
}

function meta_() {
  const out = { meta: true, pageSize: PAGE_SIZE, updated: new Date().toISOString(), tabs: {} };
  for (const key of Object.keys(TABS)) {
    try {
      const sheet = sheetOf_(key);
      const c = columns_(sheet, key);
      out.tabs[key] = { name: TABS[key], headers: c.keep.map(i => c.headers[i]), rows: Math.max(0, sheet.getLastRow() - 1) };
    } catch (e) {
      out.tabs[key] = { error: e.message };
    }
  }
  return out;
}

function page_(key, page, timing) {
  const sheet = sheetOf_(key);
  const c = columns_(sheet, key);
  const total = Math.max(0, sheet.getLastRow() - 1);
  const start = page * PAGE_SIZE;
  const n = Math.min(PAGE_SIZE, total - start);
  if (n <= 0) return { tab: key, page: page, rows: [] };
  // read each kept column on its own (a few narrow reads beat one very wide one)
  const t0 = Date.now();
  const colsData = c.keep.map(i => sheet.getRange(2 + start, i + 1, n, 1).getValues());
  const t1 = Date.now();
  const rows = [];
  const w = colsData.length;
  for (let r = 0; r < n; r++) {
    const row = new Array(w);
    let any = false;
    for (let k = 0; k < w; k++) { const v = cell_(colsData[k][r][0]); row[k] = v; if (v !== '') any = true; }
    if (any) rows.push(row);
  }
  if (timing) timing.read = t1 - t0, timing.convert = Date.now() - t1;
  return { tab: key, page: page, rows: rows };
}

function all_() {
  const out = { updated: new Date().toISOString(), tabs: {} };
  const m = meta_();
  for (const key of Object.keys(TABS)) {
    if (m.tabs[key].error) { out.tabs[key] = m.tabs[key]; continue; }
    let rows = [];
    for (let p = 0; p * PAGE_SIZE < m.tabs[key].rows; p++) rows = rows.concat(page_(key, p).rows);
    out.tabs[key] = { name: TABS[key], headers: m.tabs[key].headers, rows: rows };
  }
  return out;
}

function doGet(e) {
  const p = (e && e.parameter) || {};
  let data;
  try {
    if (p.meta) data = meta_();
    else if (p.tab) {
      if (!TABS[p.tab]) throw new Error('unknown tab: ' + p.tab);
      data = page_(p.tab, Math.max(0, parseInt(p.page, 10) || 0));
    } else data = all_();
  } catch (err) {
    data = { error: err.message };
  }
  const body = JSON.stringify(data);
  const cb = p.callback;
  if (cb && /^[A-Za-z_$][\w$.]*$/.test(cb)) {
    // body is passed as a string; the page JSON.parses it (much faster for big sheets)
    return ContentService.createTextOutput(cb + '(' + JSON.stringify(body) + ')')
      .setMimeType(ContentService.MimeType.JAVASCRIPT);
  }
  return ContentService.createTextOutput(body).setMimeType(ContentService.MimeType.JSON);
}

// Run from the editor to check it works (doGet can't be run from the editor).
function test() {
  const m = meta_();
  for (const [k, t] of Object.entries(m.tabs)) {
    Logger.log(k + ': ' + (t.error || (t.rows + ' rows; kept columns: ' + t.headers.join(' | '))));
  }
  const t0 = Date.now(), timing = {};
  const p = page_('cases', 0, timing);
  Logger.log('cases page 0: ' + p.rows.length + ' rows in ' + (Date.now() - t0) + ' ms (reading ' + timing.read +
    ' ms, converting ' + timing.convert + ' ms); first row: ' + JSON.stringify(p.rows[0]));
  Logger.log('time zones: script ' + Session.getScriptTimeZone() + ', sheet ' + SpreadsheetApp.getActiveSpreadsheet().getSpreadsheetTimeZone());
}
