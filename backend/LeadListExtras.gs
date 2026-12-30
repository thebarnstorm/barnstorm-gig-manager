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
      hiddenPhones: Object.keys(loadBigMap_(HIDDEN_LEADS_KEY) || {})
    };
  } catch (err) {
    debugLog_('Lead list extras error: ' + err);
    out = { success: false };
  }
  return ContentService.createTextOutput(JSON.stringify(out)).setMimeType(ContentService.MimeType.JSON);
}
