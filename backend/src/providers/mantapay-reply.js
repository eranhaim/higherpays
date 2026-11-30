'use strict';

// MantaPay uses different casing on its webhook, status, and Search responses.
// These are the documented names observed in those three response shapes —
// except the last, which marks wording of our own and must stay
// distinguishable from anything the provider actually said.
const DECLINE_SOURCE = {
  webhookSigned: 'mantapay_webhook_signed',
  webhook: 'mantapay_webhook',
  status: 'mantapay_status',
  rawPayload: 'stored_raw_payload',
  derivedNoProviderText: 'derived_no_provider_text',
};

// MantaPay describes most declines in `reply_desc`, but on some reply codes it
// sends that field EMPTY — every production `017` arrives as `reply_desc: ""`,
// and its status lookup answers blank too. The provider documents no meaning
// for those codes, so we cannot name a cause without inventing one. State the
// truth instead: a code with no explanation behind it.
const UNSPECIFIED_DECLINE_REASON = 'The payment provider declined the payment without giving a reason';

// MantaPay's own wording for a reply code, as its notifications sent it in
// production. A code can also arrive with no text (its status lookup, or a
// notification with an empty reply_desc): on 28 Nov one customer's four
// "5059" declines showed "Suspected fraud" once and no reason three times.
// Left out: 017 (MantaPay never sent text for it), 005 (its text is a raw
// JSON error) and 5096 (sent as both "Declined" and "System error").
const MANTAPAY_REPLY_TEXT = {
  '007': 'Internal server error.',
  '3000': 'Input data error',
  '503': 'Merchant unauthorized to process this type of payment method in this currency or this country',
  '521': 'Unable to complete transaction (communication failure)',
  '562': 'Risk Rejected',
  '5000': 'General bank decline',
  '5001': 'Refer to Issuer',
  '5004': 'Pick up card (no fraud)',
  '5005': 'Do not honor',
  '5006': 'Payment could not be authorised',
  '5008': 'Reattempt not permitted',
  '5014': 'Invalid Card Number',
  '5016': 'Invalid Cardholder Name',
  '5019': 'Re enter',
  '5051': 'Insufficient Funds',
  '5053': 'Wrong expiration date',
  '5054': 'Expired Card',
  '5057': 'Transaction not permitted - Card',
  '5059': 'Suspected fraud',
  '5061': 'Exceeds withdrawal amount limit(s) / Withdrawal amount limit exceeded',
  '5062': 'Invalid service code, restricted',
  '5063': 'Security Violation',
  '5079': 'Blocked, first used',
  '5082': 'Negative online CAM, dCVV, iCVV, CVV, or CAVV results or Offline PIN authentication interrupted',
  '5099': 'Expired payment',
  '5220': 'Authentication Failed by Card Issuer',
  '5221': 'Authentication is Unavailable at the current time',
  '5222': 'Payment attempt failed or cancelled',
  '5223': 'Rejected authentication by the issuer',
  '5227': 'DSecure SCA Required',
  '6000': 'Payment method not supported',
  '6200': 'Method not available',
  '6400': "Attempt limit of phone's validation has been exceeded",
};

// MantaPay sometimes sends its template unfilled: reply_desc "@replyDesc@"
// reached staff as the reason for 15 declines in one week of November.
const UNFILLED_PLACEHOLDER = /^@[A-Za-z_]+@$/;

function providerText(value) {
  if (value == null) return null;
  const text = String(value).trim();
  return text && !UNFILLED_PLACEHOLDER.test(text) ? text : null;
}

function readReplyCode(payload) {
  return providerText(
    payload?.reply_code
    ?? payload?.replyCode
    ?? payload?.Reply
    ?? payload?.ReplyCode,
  );
}

function readReplyDescription(payload) {
  return providerText(
    payload?.reply_desc
    ?? payload?.replyDesc
    ?? payload?.ReplyDesc
    ?? payload?.ReplyDescription,
  );
}

function declineFields(status, {
  code = null,
  reason = null,
  codeSource = null,
  reasonSource = null,
} = {}) {
  if (status !== 'declined') {
    return {
      code: null,
      reason: null,
      codeSource: null,
      reasonSource: null,
    };
  }

  const normalizedCode = providerText(code);
  const normalizedReason = providerText(reason);
  // A declined attempt always carries a readable reason: staff asked why a
  // payment failed, and a bare reply code does not answer that.
  return {
    code: normalizedCode,
    reason: normalizedReason || MANTAPAY_REPLY_TEXT[normalizedCode] || UNSPECIFIED_DECLINE_REASON,
    codeSource: normalizedCode ? codeSource : null,
    reasonSource: normalizedReason ? reasonSource : DECLINE_SOURCE.derivedNoProviderText,
  };
}

module.exports = {
  DECLINE_SOURCE,
  UNSPECIFIED_DECLINE_REASON,
  providerText,
  readReplyCode,
  readReplyDescription,
  declineFields,
};
