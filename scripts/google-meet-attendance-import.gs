/**
 * Statistics Lover — Google Meet attendance report importer.
 *
 * Configure Apps Script project properties:
 * SUPABASE_FUNCTION_URL = https://<project-ref>.supabase.co/functions/v1/google-meet-attendance-import
 * IMPORT_SECRET = same value as Supabase Edge Function secret GOOGLE_MEET_ATTENDANCE_IMPORT_SECRET
 * ATTENDANCE_REPORT_FOLDER_ID = Drive folder ID containing Meet attendance report spreadsheets
 *
 * Rename each report spreadsheet to:
 * SL-ATTENDANCE-<lecture UUID> - <meeting title>
 * Then move it into the configured folder. This trigger scans every 5 minutes.
 */

function installStatisticsLoverAttendanceTrigger() {
  var handler = 'importStatisticsLoverMeetAttendanceReports';
  ScriptApp.getProjectTriggers().forEach(function (trigger) {
    if (trigger.getHandlerFunction() === handler) ScriptApp.deleteTrigger(trigger);
  });
  ScriptApp.newTrigger(handler).timeBased().everyMinutes(5).create();
}

function importStatisticsLoverMeetAttendanceReports() {
  var props = PropertiesService.getScriptProperties();
  var endpoint = props.getProperty('SUPABASE_FUNCTION_URL');
  var secret = props.getProperty('IMPORT_SECRET');
  var folderId = props.getProperty('ATTENDANCE_REPORT_FOLDER_ID');
  if (!endpoint || !secret || !folderId) {
    throw new Error('Set SUPABASE_FUNCTION_URL, IMPORT_SECRET and ATTENDANCE_REPORT_FOLDER_ID in Script Properties.');
  }

  var folder = DriveApp.getFolderById(folderId);
  var files = folder.getFilesByType(MimeType.GOOGLE_SHEETS);
  while (files.hasNext()) {
    var file = files.next();
    var match = file.getName().match(/^SL-ATTENDANCE-([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})(?:\s|$)/i);
    if (!match) continue;
    var processedKey = 'IMPORTED_REPORT_' + file.getId();
    if (props.getProperty(processedKey)) continue;

    var spreadsheet = SpreadsheetApp.openById(file.getId());
    var sheet = spreadsheet.getSheets()[0];
    var values = sheet.getDataRange().getValues();
    if (!values || values.length < 2) continue;

    var headers = values[0].map(normalizeAttendanceHeader_);
    var emailIndex = findAttendanceHeader_(headers, ['email', 'participantemail']);
    var joinedIndex = findAttendanceHeader_(headers, ['timejoined', 'joinedat', 'firstjoined']);
    var durationIndex = findAttendanceHeader_(headers, ['duration', 'callduration', 'timeincall']);
    if (emailIndex < 0 || joinedIndex < 0 || durationIndex < 0) {
      throw new Error('Attendance report is missing Email, Time joined or Duration columns: ' + file.getName());
    }

    var timezone = spreadsheet.getSpreadsheetTimeZone() || Session.getScriptTimeZone();
    var participants = [];
    for (var i = 1; i < values.length; i++) {
      var row = values[i];
      var email = String(row[emailIndex] || '').trim().toLowerCase();
      var joinedAt = attendanceDateToIso_(row[joinedIndex]);
      var durationSeconds = attendanceDurationToSeconds_(row[durationIndex], timezone);
      if (!email || !joinedAt || durationSeconds === null) continue;
      participants.push({ email: email, joined_at: joinedAt, duration_seconds: durationSeconds });
    }

    var response = UrlFetchApp.fetch(endpoint, {
      method: 'post', contentType: 'application/json',
      headers: { 'x-statistics-lover-secret': secret },
      payload: JSON.stringify({ lecture_id: match[1], report_id: file.getId(), participants: participants }),
      muteHttpExceptions: true
    });
    var status = response.getResponseCode();
    if (status < 200 || status >= 300) {
      throw new Error('Statistics Lover import failed (' + status + '): ' + response.getContentText());
    }
    props.setProperty(processedKey, new Date().toISOString());
    Logger.log('Imported ' + file.getName() + ': ' + response.getContentText());
  }
}

function normalizeAttendanceHeader_(value) {
  return String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

function findAttendanceHeader_(headers, accepted) {
  for (var i = 0; i < headers.length; i++) {
    if (accepted.indexOf(headers[i]) !== -1) return i;
  }
  return -1;
}

function attendanceDateToIso_(value) {
  if (value instanceof Date && !isNaN(value.getTime())) return value.toISOString();
  if (typeof value === 'string' && value.trim()) {
    var parsed = new Date(value);
    if (!isNaN(parsed.getTime())) return parsed.toISOString();
  }
  return null;
}

function attendanceDurationToSeconds_(value, timezone) {
  if (value instanceof Date && !isNaN(value.getTime())) {
    return parseClockDuration_(Utilities.formatDate(value, timezone, 'HH:mm:ss'));
  }
  if (typeof value === 'number' && isFinite(value)) {
    return Math.max(0, Math.round(value >= 1 ? value : value * 86400));
  }
  if (typeof value === 'string') {
    var clock = parseClockDuration_(value.trim());
    if (clock !== null) return clock;
    var seconds = Number(value.trim());
    if (isFinite(seconds) && seconds >= 0) return Math.round(seconds);
  }
  return null;
}

function parseClockDuration_(value) {
  var match = String(value).match(/^(\d+):([0-5]\d):([0-5]\d)$/);
  if (!match) return null;
  return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
}
