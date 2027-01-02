// What someone puts in their own Google Sheet, so that Wingpost can read it and write in it, without
// showing it to everyone: it runs there as they, at an address only they and Wingpost know.

/** That address. Null for any other words. */
export const inScript = (link: string) =>
  /^https:\/\/script\.google\.com\/(?:a\/(?:macros\/)?[\w.-]+\/)?(?:macros\/)?s\/[\w-]{20,}\/exec$/.exec(
    link.trim(),
  )?.[0] ?? null

export const SHEET_SCRIPT = `// Lets Wingpost read this spreadsheet, and mark the rows whose posts are out.
const sheet = SpreadsheetApp.getActiveSpreadsheet()
const answer = (it) => ContentService.createTextOutput(JSON.stringify(it))

function doGet(e) {
  const id = e.parameter.file
  // A photo or video in your Google Drive, only if a cell here has its link.
  if (id) {
    if (!sheet.createTextFinder(id).findNext()) return answer({})
    const it = DriveApp.getFileById(id).getBlob()
    return answer({ name: it.getName(), type: it.getContentType(), file: Utilities.base64Encode(it.getBytes()) })
  }
  const url = 'https://docs.google.com/spreadsheets/d/' + sheet.getId() + '/export?format=xlsx'
  const headers = { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() }
  const file = UrlFetchApp.fetch(url, { headers: headers }).getContent()
  return answer({ name: sheet.getName(), file: Utilities.base64Encode(file) })
}

function doPost(e) {
  const asked = JSON.parse(e.postData.contents)
  const tab = sheet.getSheetByName(asked.tab)
  const failed = []
  for (const cell of asked.cells) {
    const range = tab.getRange(cell.row, cell.column)
    // A list to pick from takes its own words first. It may refuse others.
    const rule = range.getDataValidation()
    const listed = rule ? rule.getCriteriaValues().flat().map(String) : []
    const words = cell.words.filter((w) => listed.includes(w)).concat(cell.words)
    const isSet = words.some((w) => {
      try {
        range.setValue(w)
        SpreadsheetApp.flush()
        return true
      } catch (no) {
        return false
      }
    })
    if (!isSet) failed.push(cell)
  }
  return answer({ ok: !failed.length })
}
`
