// Google Apps Script for the "Dashboard Data" sheet (Customer Heat dashboard, /heat).
// Paste into that sheet: Extensions -> Apps Script. Deploy -> New deployment -> Web app,
// "Execute as: Me", "Who has access: Anyone within Nutanix Inc".
// Put the resulting /exec URL in HEAT_GSHEET_URL in the VM's .env.

// Tab names in the sheet. Change here if you rename a tab.
const TABS = {
  escalations: 'Escalations Events',
  cases: 'Initial Priority',
  surveys: 'Surveys',
};

function getData() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const out = { updated: new Date().toISOString(), tabs: {} };
  for (const [key, name] of Object.entries(TABS)) {
    const sheet = ss.getSheetByName(name);
    if (!sheet) { out.tabs[key] = { error: 'tab not found: ' + name }; continue; }
    const [headers, ...rows] = sheet.getDataRange().getDisplayValues();
    // rows stay as arrays (not objects) to keep the response small
    out.tabs[key] = { name: name, headers: headers, rows: rows.filter(r => r.some(c => c !== '')) };
  }
  return out;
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

function test() {
  const d = getData();
  for (const [k, t] of Object.entries(d.tabs)) {
    Logger.log(k + ': ' + (t.error || (t.rows.length + ' rows; headers: ' + t.headers.join(' | '))));
  }
}
