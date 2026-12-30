// ============================================================
// AdsData.gs - numbers for the admin-only "Ads" tab (view only)
// Spend comes from the "Barnstorm Ads Data" sheet (filled daily by Windsor).
// Leads are counted from Insightly. No names or contact details are sent.
// ============================================================
const ADS_SHEET_ID = '1DpHlKj9BxyhQxIhJJoZ0RNlEz38W7uMRZPZa5rHQzrE';
const ADS_LEADS_CACHE_KEY = 'ads_leads_v1';
const ADS_TIME_ZONE = 'America/New_York';
// First full day on which website leads carry the ad tags
const ADS_TRACKING_START = '2026-12-29';

function adsDay_(date) {
  return Utilities.formatDate(date, ADS_TIME_ZONE, 'yyyy-MM-dd');
}

// Which ad platform sent a lead, using only proof saved on the lead itself
function adsPlatformFromDescription_(text) {
  const d = String(text || '');
  const source = d.match(/Source:\s*([^\/|]*)\/\s*([^\/|]*)\//i);
  const src = source ? source[1].trim().toLowerCase() : '';
  const medium = source ? source[2].trim().toLowerCase() : '';
  const paid = /paid|cpc|ppc/.test(medium);
  if (paid && /google/.test(src)) return 'google';
  if (paid && /meta|facebook|instagram|^ig$/.test(src)) return 'meta';
  if (paid && /tiktok/.test(src)) return 'tiktok';
  if (/google=[^\s|]+/.test(d)) return 'google';
  if (/tiktok=[^\s|]+/.test(d)) return 'tiktok';
  return 'none'; // a meta click ID alone also appears on unpaid links
}

// Tracking can sit in the "Traffic Source" and "Click IDs" lead fields (new)
// or at the end of the message (old). Returns it in the old one-line shape.
function adsTrackingText_(l) {
  const traffic = String(getCustomFieldValue_(l.CUSTOMFIELDS, 'Traffic_Source__c') || '').trim();
  const clicks = String(getCustomFieldValue_(l.CUSTOMFIELDS, 'Click_IDs__c') || '').trim();
  const message = String(l.LEAD_DESCRIPTION || '');
  const oldSource = (message.match(/\| Source:([^|]*)/) || [])[1] || '';
  const oldClicks = (message.match(/\| Click IDs:(.*)/) || [])[1] || '';
  if (!traffic && !clicks && !oldSource && !oldClicks) return '';
  return 'Source: ' + (traffic || oldSource.trim()) + ' | Click IDs: ' + (clicks || oldClicks.trim());
}

function isWebsiteFormLead_(l) {
  return l.TITLE === 'cf_629' || l.ORGANISATION_NAME === 'cf_629' || adsTrackingText_(l) !== '';
}

// Called by buildInsightlyIndex_ so no extra Insightly requests are needed
function saveAdsLeadSummary_(allLeads) {
  const oldest = adsDay_(new Date(Date.now() - 100 * 24 * 60 * 60 * 1000));
  const rows = [];
  allLeads.forEach(l => {
    if (!l.DATE_CREATED_UTC || !isWebsiteFormLead_(l)) return;
    if ((String(l.LEAD_DESCRIPTION || '') + adsTrackingText_(l)).indexOf('Tracking test') !== -1) return;
    const created = new Date(String(l.DATE_CREATED_UTC).replace(' ', 'T') + 'Z');
    if (isNaN(created.getTime())) return;
    const day = adsDay_(created);
    if (day >= oldest) rows.push([day, adsPlatformFromDescription_(adsTrackingText_(l))]);
  });
  CacheService.getScriptCache().put(ADS_LEADS_CACHE_KEY, JSON.stringify(rows), 21600);
}

function readAdsSpend_() {
  const sheet = SpreadsheetApp.openById(ADS_SHEET_ID).getSheetByName('Ads');
  const values = sheet.getDataRange().getValues();
  const header = values.shift().map(String);
  const col = name => header.indexOf(name);
  const text = (row, name) => col(name) === -1 ? '' : String(row[col(name)] || '');
  const num = (row, name) => col(name) === -1 ? 0 : Number(row[col(name)]) || 0;
  return values.map(row => {
    const rawDate = row[col('date')];
    const source = (row[col('datasource')] + ' ' + row[col('source')]).toLowerCase();
    return {
      day: rawDate instanceof Date ? adsDay_(new Date(rawDate.getTime() + 12 * 3600 * 1000)) : String(rawDate),
      platform: /google/.test(source) ? 'google' : /tiktok/.test(source) ? 'tiktok' :
        /facebook|meta|instagram/.test(source) ? 'meta' : 'other',
      spend: num(row, 'spend'),
      clicks: num(row, 'clicks'),
      linkClicks: text(row, 'link_clicks') === '' ? null : num(row, 'link_clicks'),
      impressions: num(row, 'impressions'),
      campaign: text(row, 'campaign'),
      adId: text(row, 'ad_id'),
      adName: text(row, 'ad_name')
    };
  });
}

// One compact row per ad per day for the charts:
// [day, platform, campaign, adId, adName, spend, clicks, impressions]
// Meta "clicks" means link clicks, so they compare fairly with the others.
function adsChartRows_(spendRows, from) {
  return spendRows.filter(r => r.day >= from && r.platform !== 'other').map(r => [
    r.day, r.platform, r.campaign, r.adId, String(r.adName || '').slice(0, 60), r.spend,
    r.platform === 'meta' && r.linkClicks !== null ? r.linkClicks : r.clicks, r.impressions
  ]);
}

function handleGetAdsData() {
  let out;
  try {
    const cache = CacheService.getScriptCache();
    let cached = cache.get(ADS_LEADS_CACHE_KEY);
    if (!cached) {
      buildInsightlyIndex_();
      cached = cache.get(ADS_LEADS_CACHE_KEY);
    }
    const daysAgo = n => adsDay_(new Date(Date.now() - n * 24 * 60 * 60 * 1000));
    const spendRows = readAdsSpend_();
    const leadRows = JSON.parse(cached || '[]');
    out = summarizeAds_(spendRows, leadRows, daysAgo(7), daysAgo(1), ADS_TRACKING_START);
    out.today = daysAgo(0);
    out.adRows = adsChartRows_(spendRows, daysAgo(95));
    out.leadRows = leadRows;
    out.success = true;
  } catch (err) {
    debugLog_('Ads data error: ' + err);
    out = { success: false, error: 'Could not load ads data' };
  }
  return ContentService.createTextOutput(JSON.stringify(out)).setMimeType(ContentService.MimeType.JSON);
}

// Pure math, kept separate so it can be tested
function summarizeAds_(spendRows, leadRows, from, to, trackingStart) {
  const inRange = day => day >= from && day <= to;
  const tracked = day => inRange(day) && day >= trackingStart;
  const names = ['google', 'meta', 'tiktok'];
  const platforms = {};
  names.forEach(p => { platforms[p] = { spend: 0, trackedSpend: 0, leads: 0, lastDay: '' }; });
  spendRows.forEach(r => {
    const p = platforms[r.platform];
    if (!p) return;
    if (r.day > p.lastDay) p.lastDay = r.day;
    if (inRange(r.day)) p.spend += r.spend;
    if (tracked(r.day)) p.trackedSpend += r.spend;
  });
  let websiteLeads = 0;
  leadRows.forEach(row => {
    if (inRange(row[0])) websiteLeads++;
    if (tracked(row[0]) && platforms[row[1]]) platforms[row[1]].leads++;
  });
  const spend = names.reduce((sum, p) => sum + platforms[p].spend, 0);
  return { from: from, to: to, trackingStart: trackingStart, spend: spend, websiteLeads: websiteLeads, platforms: platforms };
}
