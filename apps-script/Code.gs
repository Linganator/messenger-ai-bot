// Google Apps Script for the lead sheet.
// Paste this into the sheet's Apps Script editor (Extensions > Apps Script),
// replacing the old doPost. Then:
//   1. Fill in the three settings below.
//   2. Run testEmail once from the editor and approve the permissions.
//   3. Deploy > Manage deployments > Edit (pencil) > Version: New version > Deploy.
//      Keeping the same deployment keeps the same URL, so GOOGLE_SCRIPT_URL doesn't change.

const SHEET_SECRET = "PASTE-THE-SAME-VALUE-AS-SHEET_SECRET-ON-YOUR-HOST";
const OWNER_EMAIL = "owner@example.com"; // gets an email for every new lead
const ALERT_EMAIL = "you@example.com";   // gets bot error alerts (you, not the client)

const LEADS_TAB = "Bot leads";
const AREA_TAB = "Area interest";

function doPost(e) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) return reply({ ok: false, error: "sheet busy, try again" });
  try {
    const data = JSON.parse(e.postData.contents);
    if (data.secret !== SHEET_SECRET) return reply({ ok: false, error: "bad secret" });

    if (data.type === "alert") {
      MailApp.sendEmail(ALERT_EMAIL, "Bot alert: " + data.subject, data.details || "");
      return reply({ ok: true });
    }

    if (data.type === "area_interest") {
      appendByHeader(AREA_TAB, data.row);
      return reply({ ok: true });
    }

    if (data.type === "lead") {
      appendByHeader(LEADS_TAB, data.row);
      const r = data.row;
      const lines = Object.keys(r).map(function (k) { return k + ": " + r[k]; });
      MailApp.sendEmail(
        OWNER_EMAIL,
        "New lead: " + (r.firstName || "") + " " + (r.lastName || "") + " " + (r.phone || ""),
        "A new lead came in from Messenger. Follow up soon.\n\n" + lines.join("\n")
      );
      return reply({ ok: true });
    }

    return reply({ ok: false, error: "unknown type" });
  } catch (err) {
    return reply({ ok: false, error: String(err) });
  } finally {
    lock.releaseLock();
  }
}

// Writes a row by matching keys to the header row. Creates the tab and any
// missing columns on first use, so it doesn't touch your existing tabs.
function appendByHeader(tabName, row) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(tabName) || ss.insertSheet(tabName);
  let headers = sheet.getLastColumn() > 0
    ? sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0].filter(String)
    : [];
  const newKeys = Object.keys(row).filter(function (k) { return headers.indexOf(k) === -1; });
  if (newKeys.length) {
    sheet.getRange(1, headers.length + 1, 1, newKeys.length).setValues([newKeys]);
    headers = headers.concat(newKeys);
  }
  sheet.appendRow(headers.map(function (h) { return row[h] === undefined ? "" : row[h]; }));
}

function reply(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

// Run once from the editor to approve email permission and check it works.
function testEmail() {
  MailApp.sendEmail(ALERT_EMAIL, "Bot test", "Email alerts work.");
  MailApp.sendEmail(OWNER_EMAIL, "Bot test", "Lead emails work.");
}
