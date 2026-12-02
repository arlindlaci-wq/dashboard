// Google Apps Script that exposes one tab of the assistance-requests sheet as JSON.
// Paste into the sheet: Extensions -> Apps Script. Deploy -> New deployment -> Web app,
// "Execute as: Me", "Who has access: Anyone within Nutanix Inc".
// Put the resulting /exec URL in GSHEET_URL in the VM's .env.

const SHEET_ID = '1dkTGvzGygnSr4Ix40DB_Gt_Du-XDYFOw2hh2mIL38Xk';
const TAB_GID = 1453739062;

function getData() {
  const sheet = SpreadsheetApp.openById(SHEET_ID).getSheets()
    .find(s => s.getSheetId() === TAB_GID);
  if (!sheet) return { error: 'tab not found' };
  const [headers, ...rows] = sheet.getDataRange().getDisplayValues();
  return {
    tab: sheet.getName(),
    updated: new Date().toISOString(),
    headers: headers,
    rows: rows.filter(r => r.some(c => c !== ''))
              .map(r => Object.fromEntries(headers.map((h, i) => [h, r[i]])))
  };
}

function doGet(e) {
  const body = JSON.stringify(getData());
  const cb = e && e.parameter && e.parameter.callback;
  if (cb && /^[A-Za-z_$][\w$.]*$/.test(cb)) {
    // JSONP: lets the dashboard page load the data using the viewer's Google login
    // body is passed as a string; the page JSON.parses it (much faster for big sheets)
    return ContentService.createTextOutput(cb + '(' + JSON.stringify(body) + ')')
      .setMimeType(ContentService.MimeType.JAVASCRIPT);
  }
  return ContentService.createTextOutput(body).setMimeType(ContentService.MimeType.JSON);
}

function test() {
  Logger.log(JSON.stringify(getData()).slice(0, 800));
}
