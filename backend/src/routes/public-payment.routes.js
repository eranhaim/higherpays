'use strict';

// Public payment links do not require a HigherPays login. The endpoint starts
// MantaPay's APM page only when the payer opens the link.
const express = require('express');
const { query, withTransaction } = require('../db');
const config = require('../config');
const provider = require('../providers/mantapay');
const { asyncHandler } = require('../lib/http');
const { recordLinkEvent } = require('../services/linkEvents');
const { createLimiter } = require('../lib/rateLimit');
const { publishWorkspaceUpdate } = require('../events/workspaceEvents');
const { log } = require('../lib/log');

const router = express.Router();
const checkoutLimiter = createLimiter({ windowMs: 60_000, max: 10 });

const PAYMENT_UNAVAILABLE_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Payment temporarily unavailable</title>
</head>
<body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0b1424;color:#e6edf6;font-family:system-ui,sans-serif;text-align:center">
<main style="max-width:420px;padding:24px">
<h1 style="font-size:22px;margin:0 0 12px">Payment temporarily unavailable</h1>
<p style="margin:0;color:#9fb0c7;line-height:1.5">The payment page cannot be opened right now. You were not charged. Please try again in a few minutes.</p>
</main>
</body>
</html>`;

// Chat apps fetch a link to draw its preview. Starting MantaPay's checkout for
// them opened an abandoned provider transaction per preview (about 1,000 in
// two days), which counts against the merchant in MantaPay's risk check.
// WhatsApp's fetcher is matched only at the start: its in-app browser sends a
// normal browser user agent.
const LINK_PREVIEW_AGENTS = /TelegramBot|^WhatsApp\/|facebookexternalhit|Twitterbot|Slackbot|Discordbot|LinkPreview/i;

const LINK_PREVIEW_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Secure payment</title>
<meta property="og:title" content="Secure payment">
</head>
<body></body>
</html>`;

router.get('/:reference', checkoutLimiter.middleware((req) => `${req.ip || 'unknown'}:${req.params.reference}`), asyncHandler(async (req, res) => {
  if (LINK_PREVIEW_AGENTS.test(req.get('user-agent') || '')) {
    return res
      .set('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'")
      .type('html')
      .send(LINK_PREVIEW_PAGE);
  }

  const link = await withTransaction(async (c) => {
    const found = (await c.query(
      `SELECT pl.id, pl.workspace_id, pl.amount, pl.checkout_fee, pl.currency, pl.status, pl.expires_at,
            w.merchant_id, w.provider_config_ref, w.webhook_endpoint_id, mo.return_url AS marketplace_return_url
       FROM payment_links pl
       JOIN workspaces w ON w.id = pl.workspace_id
       LEFT JOIN marketplace_orders mo ON mo.payment_link_id=pl.id
      WHERE pl.reference_id = $1 AND pl.archived_at IS NULL AND w.status = 'active'`,
    [req.params.reference])).rows[0];
    if (!found) return null;
    await recordLinkEvent(c, {
      workspaceId: found.workspace_id, linkId: found.id, eventType: 'opened',
      source: 'public_checkout',
    });
    if (found.status === 'active' && found.expires_at && new Date(found.expires_at) < new Date()) {
      await c.query("UPDATE payment_links SET status = 'expired' WHERE id = $1 AND status = 'active'", [found.id]);
      found.status = 'expired';
      found.realtimeUpdated = true;
      await recordLinkEvent(c, {
        workspaceId: found.workspace_id, linkId: found.id, eventType: 'expired',
        source: 'public_checkout', idempotencyKey: 'expired',
      });
    }
    if (found.status === 'active') {
      await recordLinkEvent(c, {
        workspaceId: found.workspace_id, linkId: found.id, eventType: 'checkout_initiated',
        source: 'public_checkout',
      });
    }
    return found;
  });

  if (!link) return res.status(404).json({ error: 'payment_link_not_found' });
  if (link.realtimeUpdated) publishWorkspaceUpdate(link.workspace_id);
  if (link.status !== 'active') {
    return res.status(410).json({ error: 'payment_link_expired' });
  }

  const notificationUrl = config.webhookPublicBase
    ? `${config.webhookPublicBase.replace(/\/$/, '')}/webhooks/payment/${link.webhook_endpoint_id}`
    : undefined;
  let result;
  try {
    result = await provider.apm.startApm({
      merchantId: provider.resolveMerchantId(link),
      hashKey: provider.resolveApiKey(link),
      contentAmount: link.amount,
      checkoutFee: link.checkout_fee,
      currency: link.currency,
      order: req.params.reference,
      notificationUrl,
      returnUrl: link.marketplace_return_url || `${config.appPublicBase}/payment-complete`,
      clientIp: req.ip,
    });
  } catch (e) {
    // The payer opened this link in a browser, so a JSON error is no answer.
    // From 28 Nov MantaPay's servers stopped answering and payers saw
    // {"error":"server_error"} for a day and a half.
    if (e.status && e.status < 500) throw e;
    (req.log || log).error({ err: e.stack || e.message, detail: e.detail, reference: req.params.reference }, 'payment page unavailable');
    return res.status(503)
      .set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'")
      .type('html')
      .send(PAYMENT_UNAVAILABLE_PAGE);
  }
  await recordLinkEvent({ query }, {
    workspaceId: link.workspace_id, linkId: link.id, eventType: 'checkout_redirected',
    source: 'public_checkout',
  });
  res.redirect(302, result.redirect);
}));

module.exports = router;
