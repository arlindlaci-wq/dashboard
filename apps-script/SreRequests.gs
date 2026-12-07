// Google Apps Script for the "SRE_Priority_Assistance_Request" sheet (SRE priority requests to EE).
// Paste into that sheet: Extensions -> Apps Script. Deploy -> New deployment -> Web app,
// "Execute as: Me", "Who has access: Anyone within Nutanix Inc".
// Put the resulting /exec URL in SRE_GSHEET_URL in the server's .env.

const TAB_GID = 0;          // the tab with the requests (gid=0 in the sheet URL)
const MAX_CELL = 3000;      // long cells (environment details, troubleshooting) are cut to this many characters

function getData() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = ss.getSheets().find(s => s.getSheetId() === TAB_GID) || ss.getSheets()[0];
  const [headers, ...rows] = sheet.getDataRange().getDisplayValues();
  const clip = (c) => (c.length > MAX_CELL ? c.slice(0, MAX_CELL) + ' …' : c);
  return {
    updated: new Date().toISOString(),
    name: sheet.getName(),
    headers: headers.map(h => h.replace(/\s+/g, ' ').trim()),
    // rows stay as arrays (not objects) to keep the response small
    rows: rows.filter(r => r.some(c => c !== '')).map(r => r.map(clip)),
  };
}

function doGet(e) {
  const body = JSON.stringify(getData());
  const cb = e && e.parameter && e.parameter.callback;
  if (cb && /^[A-Za-z_$][\w$.]*$/.test(cb)) {
    // body is passed as a string; the page JSON.parses it (much faster for big sheets)
    return ContentService.createTextOutput(cb + '(' + JSON.stringify(body) + ')')
      .setMimeType(ContentService.MimeType.JAVASCRIPT);
  }
  return ContentService.createTextOutput(body).setMimeType(ContentService.MimeType.JSON);
}

// Run this from the editor to check it works (doGet can't be run from the editor).
function test() {
  const d = getData();
  Logger.log(d.name + ': ' + d.rows.length + ' rows');
  Logger.log('headers: ' + d.headers.join(' | '));
  Logger.log('first row: ' + JSON.stringify(d.rows[0]).slice(0, 500));
}
