// ============================================================
// LeadListExtras.gs - two extras for the Messages tab
// 1. Manually added leads that have no 10-digit phone number
// 2. Phone numbers whose lead was deleted in Insightly (their threads
//    are hidden in the app; no messages are erased)
// ============================================================
const SEEN_LEADS_KEY = 'SEEN_LEAD_PHONES';
const HIDDEN_LEADS_KEY = 'HIDDEN_LEAD_PHONES';
const NO_PHONE_LOOKBACK_DAYS = 14;
const MAX_DELETIONS_PER_RUN = 50;

// Script properties hold about 9 KB each, so maps are saved in pieces
function saveBigMap_(key, map) {
  const props = PropertiesService.getScriptProperties();
  const text = JSON.stringify(map);
  const count = Math.ceil(text.length / 8000);
  const values = {};
  for (let i = 0; i < count; i++) values[key + '_' + i] = text.slice(i * 8000, (i + 1) * 8000);
  values[key + '_n'] = String(count);
  props.setProperties(values);
}

function loadBigMap_(key) {
  const props = PropertiesService.getScriptProperties();
  const count = Number(props.getProperty(key + '_n'));
  if (!count) return null;
  let text = '';
  for (let i = 0; i < count; i++) text += props.getProperty(key + '_' + i);
  return JSON.parse(text);
}

function leadPhoneMap_(index) {
  const map = {};
  index.forEach(e => (e.p || []).forEach(d => { if (d.length === 10) map[d] = e.id; }));
  return map;
}

/**
 * Pure logic, kept separate so it can be tested.
 * seen/hidden: { phoneDigits: leadId }. statusOf(leadId) returns the HTTP code.
 * A number is hidden only when it has left the lead list AND Insightly
 * says its lead no longer exists (404).
 */
function findDeletedLeadPhones_(seen, current, hidden, statusOf) {
  const nextSeen = Object.assign({}, current);
  const nextHidden = Object.assign({}, hidden);
  Object.keys(current).forEach(d => delete nextHidden[d]); // back on a lead: show again

  const gone = Object.keys(seen).filter(d => !current[d]);
  // A short or broken download must never hide threads
  if (gone.length > MAX_DELETIONS_PER_RUN) return { seen: seen, hidden: nextHidden, skipped: gone.length };

  gone.forEach(d => {
    const code = statusOf(seen[d]);
    if (code === 404) nextHidden[d] = seen[d];
    else if (code !== 200) nextSeen[d] = seen[d]; // could not tell; check again next time
  });
  return { seen: nextSeen, hidden: nextHidden, skipped: 0 };
}

function insightlyLeadStatus_(leadId) {
  return UrlFetchApp.fetch(getInsightlyBaseUrl_() + '/Leads/' + leadId, {
    method: 'get',
    headers: { Authorization: getInsightlyAuthHeader_() },
    muteHttpExceptions: true
  }).getResponseCode();
}

/** Runs on the 10-minute lead refresh */
function updateHiddenLeadPhones_(index) {
  try {
    const current = leadPhoneMap_(index);
    const seen = loadBigMap_(SEEN_LEADS_KEY);
    if (!seen) { saveBigMap_(SEEN_LEADS_KEY, current); return; } // first run: just remember
    const result = findDeletedLeadPhones_(seen, current, loadBigMap_(HIDDEN_LEADS_KEY) || {}, insightlyLeadStatus_);
    if (result.skipped) debugLog_('Deleted-lead check skipped: ' + result.skipped + ' numbers missing at once.');
    saveBigMap_(SEEN_LEADS_KEY, result.seen);
    saveBigMap_(HIDDEN_LEADS_KEY, result.hidden);
  } catch (err) {
    debugLog_('Deleted-lead check error: ' + err);
  }
}

/** Manually added leads with no 10-digit phone, newest first */
function noPhoneManualLeads_(index, now) {
  const cutoff = now - NO_PHONE_LOOKBACK_DAYS * 24 * 60 * 60 * 1000;
  return index
    .filter(e => e.m && !(e.p || []).some(d => d.length === 10) && e.t &&
      new Date(e.t.replace(' ', 'T') + 'Z').getTime() >= cutoff)
    .sort((a, b) => b.t.localeCompare(a.t))
    .map(e => ({ leadId: e.id, name: e.n || '(no name)', eventDate: formatInsightlyDate_(e.d), venue: e.v || '' }));
}

function handleGetLeadListExtras() {
  let out;
  try {
    out = {
      success: true,
      noPhoneLeads: noPhoneManualLeads_(getInsightlyIndex_(), Date.now()),
      hiddenPhones: Object.keys(loadBigMap_(HIDDEN_LEADS_KEY) || {}),
      flags: intakeFlags_()
    };
  } catch (err) {
    debugLog_('Lead list extras error: ' + err);
    out = { success: false };
  }
  return ContentService.createTextOutput(JSON.stringify(out)).setMimeType(ContentService.MimeType.JSON);
}

/** Run from the editor (look only): how Insightly answers for a deleted test lead */
function testDeletedLeadCheck() {
  [82963580, 82966804, 82966889].forEach(id => Logger.log('Lead ' + id + ' -> ' + insightlyLeadStatus_(id)));
}

/** Threads with no matching lead and no reply, newest first */
function unmatchedThreads_() {
  const current = leadPhoneMap_(buildInsightlyIndex_());
  const token = getFirestoreAccessToken_();
  const threads = {};
  let pageToken = '';
  do {
    const result = JSON.parse(UrlFetchApp.fetch('https://firestore.googleapis.com/v1/projects/' + FIRESTORE_PROJECT_ID +
      '/databases/(default)/documents/messages?pageSize=300' + (pageToken ? '&pageToken=' + encodeURIComponent(pageToken) : ''),
      { headers: { Authorization: 'Bearer ' + token } }).getContentText());
    (result.documents || []).forEach(doc => {
      const f = doc.fields || {};
      const text = name => (f[name] && (f[name].stringValue || f[name].timestampValue)) || '';
      if ((text('channel') || 'sms') !== 'sms') return;
      const out = text('direction') === 'outbound';
      const digits = normalizePhoneDigits_(out ? text('to') : text('from'));
      if (!digits) return;
      const t = threads[digits] || (threads[digits] = { replied: false, last: '', preview: '' });
      if (!out && text('body').trim()) t.replied = true;
      if (text('timestamp') >= t.last) { t.last = text('timestamp'); t.preview = text('body').slice(0, 40); }
    });
    pageToken = result.nextPageToken;
  } while (pageToken);
  const list = Object.keys(threads).filter(d => !current[d] && !threads[d].replied)
    .sort((a, b) => threads[b].last.localeCompare(threads[a].last));
  return { total: Object.keys(threads).length, list: list.map(d => ({ digits: d, last: threads[d].last, preview: threads[d].preview })) };
}

/** Run from the editor (look only): threads with no matching lead and no reply */
function listUnmatchedThreads() {
  const r = unmatchedThreads_();
  Logger.log(r.list.length + ' of ' + r.total + ' threads have no lead and no reply');
  r.list.forEach(t => Logger.log(t.digits + ' | ' + t.last.slice(0, 10) + ' | ' + t.preview));
}

/** One-time, run from the editor: hide the test threads (same list as above; erases nothing) */
function hideTestThreads() {
  const isTest = p => /^(Hi (TEST|FirstName|Garrysof|Viktor|David|brandy)!|Test reply from)/.test(p);
  const picks = unmatchedThreads_().list.filter(t => isTest(t.preview));
  if (picks.length !== 8) { Logger.log('Expected 8 threads, found ' + picks.length + '. Nothing changed.'); return; }
  const hidden = loadBigMap_(HIDDEN_LEADS_KEY) || {};
  picks.forEach(t => { hidden[t.digits] = 0; });
  saveBigMap_(HIDDEN_LEADS_KEY, hidden);
  picks.forEach(t => Logger.log('Hidden: ' + t.preview));
}

/** One-time, run from the editor: hide recent unmatched follow-up threads (erases nothing) */
function hideNudgedThreads() {
  const picks = unmatchedThreads_().list.filter(t => t.last >= '2026-12-29' && /^Hi .*Just a quick nudge/.test(t.preview));
  if (picks.length !== 3) { Logger.log('Expected 3 threads, found ' + picks.length + '. Nothing changed.'); return; }
  const hidden = loadBigMap_(HIDDEN_LEADS_KEY) || {};
  picks.forEach(t => { hidden[t.digits] = 0; });
  saveBigMap_(HIDDEN_LEADS_KEY, hidden);
  picks.forEach(t => Logger.log('Hidden: ' + t.preview));
}

/** Run from the editor (look only): deleted-lead responses and the newest leads */
function testLeadListChecks() {
  testDeletedLeadCheck();
  const index = buildInsightlyIndex_();
  index.slice().sort((a, b) => b.id - a.id).slice(0, 5).forEach(e => Logger.log('Newest: ' + e.n +
    ' | added manually: ' + (e.m ? 'yes' : 'no') + ' | 10-digit phone: ' + (e.p.some(d => d.length === 10) ? 'yes' : 'no') + ' | created: ' + (e.t || '')));
  Logger.log('No-phone list: ' + noPhoneManualLeads_(index, Date.now()).map(x => x.name).join(', '));
}
