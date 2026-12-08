'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const { app, pool } = require('../helpers/setup');
const { createTenant, createAccount } = require('../helpers/tenant');
const { endpointFor, buildPaidPayload, postWebhook, newTransId } = require('../helpers/webhook');

// 28 Nov: MantaPay's servers stopped answering and payers saw
// {"error":"server_error"} in their browser.
test('a payer sees a readable page when the payment provider is unavailable', async () => {
  const t = await createTenant(app);
  const account = await createAccount(app, t);
  const link = (await request(app).post(`/workspaces/${t.workspaceId}/links`).set(t.authHeaders)
    .send({ accountId: account.id, type: 'single_use', amount: 25, currency: 'EUR' }).expect(201)).body;
  const { apm } = require('../../src/providers/mantapay');
  const startApm = apm.startApm;
  apm.startApm = async () => { throw Object.assign(new Error('mantapay_apm_failed'), { status: 502 }); };
  try {
    const res = await request(app).get(`/pay/${link.referenceId}`).expect(503);
    assert.match(res.headers['content-type'], /text\/html/);
    assert.match(res.text, /Payment temporarily unavailable/);
  } finally {
    apm.startApm = startApm;
  }
});

test('a chat app drawing a link preview does not start a MantaPay checkout', async () => {
  const t = await createTenant(app);
  const account = await createAccount(app, t);
  const link = (await request(app).post(`/workspaces/${t.workspaceId}/links`).set(t.authHeaders)
    .send({ accountId: account.id, type: 'single_use', amount: 25, currency: 'EUR' }).expect(201)).body;
  const { apm } = require('../../src/providers/mantapay');
  const startApm = apm.startApm;
  let started = 0;
  apm.startApm = async () => { started += 1; return { redirect: 'https://provider.example/pay' }; };
  try {
    for (const agent of ['TelegramBot (like TwitterBot)', 'WhatsApp/2.23.20.0 A', 'Mozilla/5.0 (compatible; LinkPreview/1.0)']) {
      const res = await request(app).get(`/pay/${link.referenceId}`).set('User-Agent', agent).expect(200);
      assert.match(res.text, /Secure payment/);
    }
    assert.equal(started, 0);
    await request(app).get(`/pay/${link.referenceId}`)
      .set('User-Agent', 'Mozilla/5.0 (Linux; Android 10; K) Chrome/158.0.0.0 Mobile Safari/537.36')
      .expect(302);
    assert.equal(started, 1);
  } finally {
    apm.startApm = startApm;
  }
});

test('a single-use link carries its HigherPays order in the public URL and has a deadline', async () => {
  const t = await createTenant(app);
  const account = await createAccount(app, t);
  const res = await request(app).post(`/workspaces/${t.workspaceId}/links`).set(t.authHeaders)
    .send({ accountId: account.id, type: 'single_use', amount: 25, currency: 'EUR' }).expect(201);
  assert.equal(res.body.status, 'active');
  assert.match(res.body.referenceId, /^HP-[2-9A-HJKMNP-TV-Z]{4}-[2-9A-HJKMNP-TV-Z]{4}-[2-9A-HJKMNP-TV-Z]{4}$/);
  assert.equal(new URL(res.body.checkoutUrl).pathname, `/pay/${res.body.referenceId}`);
  const config = require('../../src/config');
  const minutes = (new Date(res.body.expiresAt) - Date.now()) / 60000;
  assert.ok(minutes > config.linkTtlMinutes - 1 && minutes <= config.linkTtlMinutes,
    `expires in ~${config.linkTtlMinutes}m, got ${minutes}`);
});

test('the link list reports the provider outcome and summaries use all matching rows without replacing lifecycle status', async () => {
  const t = await createTenant(app, { checkoutFee: 2 });
  const account = await createAccount(app, t);
  const create = (type, amount) => request(app).post(`/workspaces/${t.workspaceId}/links`).set(t.authHeaders)
    .send({ accountId: account.id, type, amount, currency: 'EUR' }).expect(201).then((res) => res.body);
  const reusable = await create('reusable', 40);
  await create('single_use', 20);
  const endpoint = await endpointFor(t.workspaceId);
  const transactionIds = [newTransId(), newTransId()];
  for (const transId of transactionIds) {
    await postWebhook(app, endpoint, buildPaidPayload({
      reference: reusable.referenceId,
      transId,
      amount: 40,
    })).expect(200);
  }

  const list = (await request(app).get(`/workspaces/${t.workspaceId}/links?q=${transactionIds[1]}`)
    .set(t.authHeaders).expect(200)).body;
  assert.equal(list.items.length, 1);
  assert.equal(list.items[0].status, 'active');
  assert.equal(list.items[0].providerOutcome.status, 'approved');
  assert.equal(list.items[0].providerOutcome.replyCode, '000');
  assert.equal(list.items[0].providerOutcome.replyDescription, 'Approved');
  assert.ok(transactionIds.includes(list.items[0].providerOutcome.transactionId));

  const summary = (await request(app).get(`/workspaces/${t.workspaceId}/links/summary`)
    .set(t.authHeaders).expect(200)).body;
  assert.equal(summary.totalLinks, 2);
  assert.equal(summary.paidLinks, 1);
  assert.equal(summary.successfulPayments, 2);
  assert.equal(summary.grossSales, 80);
  assert.ok(summary.netAfterFees < summary.grossSales);

  const approved = (await request(app).get(`/workspaces/${t.workspaceId}/links/summary?providerStatus=approved`)
    .set(t.authHeaders).expect(200)).body;
  assert.equal(approved.totalLinks, 1);
});

test('a reusable link has no deadline', async () => {
  const t = await createTenant(app);
  const account = await createAccount(app, t);
  const res = await request(app).post(`/workspaces/${t.workspaceId}/links`).set(t.authHeaders)
    .send({ accountId: account.id, type: 'reusable', amount: 25, currency: 'EUR' }).expect(201);
  assert.equal(res.body.expiresAt, null);
});

test('existing ord references remain valid public lookup keys and searchable orders', async () => {
  const t = await createTenant(app);
  const account = await createAccount(app, t);
  const link = (await request(app).post(`/workspaces/${t.workspaceId}/links`).set(t.authHeaders)
    .send({ accountId: account.id, type: 'single_use', amount: 25, currency: 'EUR' }).expect(201)).body;
  const legacyReference = `ord_${Date.now().toString(16)}`;
  await request(app).post(`/workspaces/${t.workspaceId}/links/${link.id}/cancel`).set(t.authHeaders).expect(200);
  await pool.query('UPDATE payment_links SET reference_id = $2 WHERE id = $1', [link.id, legacyReference]);

  await request(app).get(`/pay/${legacyReference}`).expect(410);
  const found = (await request(app).get(`/workspaces/${t.workspaceId}/links?q=${legacyReference}`)
    .set(t.authHeaders).expect(200)).body.items;
  assert.equal(found.length, 1);
  assert.equal(found[0].referenceId, legacyReference);
});

test('type is required, the provider minimum is enforced, and an unknown account is 404', async () => {
  const t = await createTenant(app);
  const account = await createAccount(app, t);
  await request(app).post(`/workspaces/${t.workspaceId}/links`).set(t.authHeaders)
    .send({ accountId: account.id, amount: 25, currency: 'EUR' }).expect(400);
  await request(app).post(`/workspaces/${t.workspaceId}/links`).set(t.authHeaders)
    .send({ accountId: account.id, type: 'single_use', amount: 1, currency: 'EUR' }).expect(400);
  await request(app).post(`/workspaces/${t.workspaceId}/links`).set(t.authHeaders)
    .send({ accountId: '00000000-0000-0000-0000-000000000000', type: 'single_use', amount: 25, currency: 'EUR' }).expect(404);
});

test('link amount must be numeric finite cents within workspace bounds', async () => {
  const t = await createTenant(app);
  const account = await createAccount(app, t);
  const path = `/workspaces/${t.workspaceId}/links`;
  const base = { accountId: account.id, type: 'single_use', currency: 'EUR' };

  await request(app).post(path).set(t.authHeaders).send({ ...base, amount: '25' }).expect(400);
  await request(app).post(path).set(t.authHeaders).send({ ...base, amount: 25.001 }).expect(400);
  await request(app).post(path).set(t.authHeaders)
    .set('Content-Type', 'application/json')
    .send(`{"accountId":"${account.id}","type":"single_use","amount":1e400,"currency":"EUR"}`)
    .expect(400);

  await request(app).patch(`/workspaces/${t.workspaceId}/link-limits`).set(t.authHeaders)
    .send({ minLinkAmount: 10, maxLinkAmount: 20 }).expect(200);
  await request(app).post(path).set(t.authHeaders).send({ ...base, amount: 9 }).expect(400);
  await request(app).post(path).set(t.authHeaders).send({ ...base, amount: 21 }).expect(400);
  await request(app).post(path).set(t.authHeaders).send({ ...base, amount: 10 }).expect(201);
});

test('a paused account takes no new links', async () => {
  const t = await createTenant(app);
  const account = await createAccount(app, t);
  await request(app).patch(`/workspaces/${t.workspaceId}/accounts/${account.id}`).set(t.authHeaders).send({ status: 'paused' }).expect(200);
  await request(app).post(`/workspaces/${t.workspaceId}/links`).set(t.authHeaders)
    .send({ accountId: account.id, type: 'single_use', amount: 25, currency: 'EUR' }).expect(404);
});

test('an active link can be cancelled once; filters are applied server-side', async () => {
  const t = await createTenant(app);
  const account = await createAccount(app, t);
  const make = (amount, type = 'single_use') => request(app).post(`/workspaces/${t.workspaceId}/links`).set(t.authHeaders)
    .send({ accountId: account.id, type, amount, currency: 'EUR' }).expect(201).then((r) => r.body);
  const a = await make(10);
  await make(20, 'reusable');
  await make(30);

  await request(app).post(`/workspaces/${t.workspaceId}/links/${a.id}/cancel`).set(t.authHeaders).expect(200);
  await request(app).post(`/workspaces/${t.workspaceId}/links/${a.id}/cancel`).set(t.authHeaders).expect(404);

  const active = (await request(app).get(`/workspaces/${t.workspaceId}/links?status=active`).set(t.authHeaders).expect(200)).body.items;
  assert.equal(active.length, 2);
  const reusable = (await request(app).get(`/workspaces/${t.workspaceId}/links?type=reusable`).set(t.authHeaders).expect(200)).body.items;
  assert.equal(reusable.length, 1);
  const big = (await request(app).get(`/workspaces/${t.workspaceId}/links?min=25`).set(t.authHeaders).expect(200)).body.items;
  assert.deepEqual(big.map((l) => l.amount), [30]);
});

test('link operations keep an idempotent timeline, notes, archives, and price bands', async () => {
  const t = await createTenant(app);
  const account = await createAccount(app, t);
  const make = async (amount) => (await request(app)
    .post(`/workspaces/${t.workspaceId}/links`).set(t.authHeaders)
    .send({ accountId: account.id, type: 'single_use', amount, currency: 'EUR', description: 'Initial note' })
    .expect(201)).body;
  const links = [];
  for (const amount of [25, 50, 100, 200, 500]) links.push(await make(amount));

  const first = links[0];
  await request(app).patch(`/workspaces/${t.workspaceId}/links/${first.id}/note`)
    .set(t.authHeaders).send({ description: 'Internal follow-up' }).expect(200);
  await request(app).post(`/workspaces/${t.workspaceId}/links/${first.id}/cancel`)
    .set(t.authHeaders).expect(200);
  await request(app).get(`/pay/${first.referenceId}`).expect(410);

  const detail = (await request(app).get(`/workspaces/${t.workspaceId}/links/${first.id}`)
    .set(t.authHeaders).expect(200)).body;
  assert.equal(detail.description, 'Internal follow-up');
  assert.equal(detail.openCount, 1);
  assert.ok(detail.firstOpenedAt);
  assert.deepEqual(detail.events.map((event) => event.type), ['created', 'cancelled', 'opened']);

  await request(app).post(`/workspaces/${t.workspaceId}/links/${first.id}/archive`)
    .set(t.authHeaders).expect(200);
  const defaultList = (await request(app).get(`/workspaces/${t.workspaceId}/links`)
    .set(t.authHeaders).expect(200)).body.items;
  assert.equal(defaultList.some((link) => link.id === first.id), false);
  const withArchived = (await request(app).get(`/workspaces/${t.workspaceId}/links?showArchived=true`)
    .set(t.authHeaders).expect(200)).body.items;
  assert.equal(withArchived.some((link) => link.id === first.id), true);

  // The summary reports money, not inventory, so an archived link leaves it
  // even when the list beside it is asked to show archived rows.
  const summary = (await request(app).get(`/workspaces/${t.workspaceId}/links/summary?showArchived=true`)
    .set(t.authHeaders).expect(200)).body;
  assert.deepEqual(summary.priceBands.map((band) => band.count), [0, 1, 1, 1, 1]);

  await request(app).post(`/workspaces/${t.workspaceId}/links/${first.id}/reactivate`)
    .set(t.authHeaders).expect(200);
  const restored = (await request(app).get(`/workspaces/${t.workspaceId}/links/summary`)
    .set(t.authHeaders).expect(200)).body;
  assert.deepEqual(restored.priceBands.map((band) => band.count), [1, 1, 1, 1, 1]);
});

// The Links page builds its range the same way the Payments page does, so the
// same malformed bound reached the same timestamptz cast.
test('a link date filter that is not a date is refused rather than crashing', async () => {
  const t = await createTenant(app);
  const base = `/workspaces/${t.workspaceId}/links`;

  for (const path of [base, `${base}/summary`]) {
    const refused = await request(app)
      .get(`${path}?to=${encodeURIComponent('2026-10-13T20:59:59.999ZT23:59:59.999')}`)
      .set(t.authHeaders).expect(400);
    assert.deepEqual(refused.body.fields, ['to']);
  }

  await request(app).get(`${base}?from=2026-10-01T00:00:00.000Z`).set(t.authHeaders).expect(200);
});
