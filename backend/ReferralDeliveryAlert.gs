/**
 * REFERRAL DELIVERY ALERT
 * Twilio accepting a WhatsApp referral does NOT mean it was delivered;
 * WhatsApp can reject it a moment later. Twilio reports the final result
 * to the web app (the StatusCallback set in Referrals.gs). When a
 * referral to a bandleader fails or is undelivered, this:
 *   1. flips that bandleader's status to "failed" in the app
 *   2. sends the admin a push notification
 *
 * Optional Script Property: TWILIO_STATUS_CALLBACK_URL
 * (the web app /exec URL). If it is not set, the script uses its own URL.
 */

function getReferralStatusCallbackUrl_() {
  const fromProps = PropertiesService.getScriptProperties().getProperty('TWILIO_STATUS_CALLBACK_URL');
  return fromProps || ScriptApp.getService().getUrl();
}

function getAdminPushToken_() {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(PUSH_TOKENS_SHEET_NAME);
  if (!sheet) return null;
  const values = sheet.getDataRange().getValues();
  for (let i = 1; i < values.length; i++) {
    if ((values[i][1] || '').toString().toLowerCase() === ADMIN_PUSH_EMAIL.toLowerCase()) {
      return values[i][2] || null;
    }
  }
  return null;
}

/**
 * Called from doPost() for every Twilio delivery report. Only acts on
 * failures for messages that belong to a referral. Always answers
 * Twilio with an empty OK so it never retries.
 */
function handleReferralStatusCallback_(params) {
  const ok = ContentService.createTextOutput('OK').setMimeType(ContentService.MimeType.TEXT);
  const status = (params.MessageStatus || '').toString().toLowerCase();
  if (status !== 'failed' && status !== 'undelivered') return ok;

  try {
    const sid = params.MessageSid;
    const errorCode = params.ErrorCode || 'unknown';

    // The delivery report can arrive a moment before the recipient record
    // is saved, so wait briefly and retry a few times before giving up.
    let match = null;
    for (let attempt = 0; attempt < 3 && !match; attempt++) {
      if (attempt > 0) Utilities.sleep(3000);
      match = fetchAllReferralRecipients_().find(r => r.sentMessageSid === sid) || null;
    }
    if (!match) return ok; // not a referral message (or not found)

    // Only change recipients still waiting; never overwrite a real reply.
    if (match.status !== 'pending') return ok;

    updateReferralRecipientInFirestore_(match.id, {
      status: 'failed',
      responseText: 'WhatsApp delivery failed (error ' + errorCode + ')'
    });
    debugLog_('Referral delivery FAILED for ' + match.name + ' (' + match.phone + '), Twilio error ' + errorCode);

    try {
      const token = getAdminPushToken_();
      if (token) {
        sendPushToToken_(
          token,
          'Referral NOT delivered',
          (match.name || match.phone) + ' did not receive the referral (error ' + errorCode + '). Check the Referrals section.',
          { view: 'messages' }
        );
      }
    } catch (pushErr) {
      debugLog_('Referral failure push failed: ' + pushErr);
    }
  } catch (err) {
    debugLog_('ERROR handling referral status callback: ' + err.toString());
  }
  return ok;
}
