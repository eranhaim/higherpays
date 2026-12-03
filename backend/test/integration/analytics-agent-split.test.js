'use strict';
// An agency asked to see how one chatter's sales split across the creators
// they sell for, with the links they made and how many of them were paid.
const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const { app } = require('../helpers/setup');
const { createTenant, createAccount, createAgent, assignAgent } = require('../helpers/tenant');
const { paySale } = require('../helpers/webhook');

// 8% PSP + 5% margin, no fixed fee: a 100 sale leaves 87 to distribute.
const RATES = { feeModel: 'flat', pspRatePct: 8, marginRatePct: 5, pspFixedFee: 0 };

const report = (t, headers, query = '') =>
  request(app).get(`/workspaces/${t.workspaceId}/analytics${query}`).set(headers).expect(200).then((r) => r.body);

async function setup() {
  const t = await createTenant(app, RATES);
  const ava = await createAccount(app, t, { name: `Ava ${Date.now()}` });
  const bea = await createAccount(app, t, { name: `Bea ${Date.now()}` });
  const agent = await createAgent(app, t);
  const otherAgent = await createAgent(app, t);
  for (const account of [ava, bea]) {
    await assignAgent(app, t, account.id, agent.id);
    await assignAgent(app, t, account.id, otherAgent.id);
  }
  await paySale(app, t, ava, 100, { headers: agent.headers });
  await paySale(app, t, ava, 100, { headers: agent.headers });
  await paySale(app, t, bea, 300, { headers: agent.headers });
  // A link nobody paid: it counts as created, not as converted.
  await request(app).post(`/workspaces/${t.workspaceId}/links`).set(agent.headers)
    .send({ accountId: bea.id, type: 'single_use', amount: 50, currency: 'EUR' }).expect(201);
  // Another agent's sale must not reach this agent's split.
  await paySale(app, t, ava, 50, { headers: otherAgent.headers });
  return { t, ava, bea, agent };
}

test("an admin sees one agent's sales split by account", async () => {
  const { t, ava, bea, agent } = await setup();
  const body = await report(t, t.authHeaders, `?agentId=${agent.id}`);

  assert.deepEqual(body.accounts.map((r) => [r.accountId, r.revenue, r.sales, r.sharePct, r.linksCreated, r.conversionPct]), [
    [bea.id, 300, 1, 60, 2, 50],
    [ava.id, 200, 2, 40, 2, 100],
  ]);
  assert.equal(typeof body.accounts[0].accountPayout, 'number');

  const leaderboard = await report(t, t.authHeaders);
  const row = leaderboard.agents.find((r) => r.agentId === agent.id);
  assert.equal(row.linksCreated, 4);
  assert.equal(row.conversionPct, 75);
});

test('an agent sees their own split on a net basis, without payouts', async () => {
  const { t, ava, bea, agent } = await setup();
  const body = await report(t, agent.headers);

  assert.deepEqual(body.agents, []);
  assert.deepEqual(body.accounts.map((r) => [r.accountId, r.revenue, r.sales, r.linksCreated]), [
    [bea.id, 261, 1, 2],
    [ava.id, 174, 2, 2],
  ]);
  for (const row of body.accounts) {
    assert.equal('accountPayout' in row, false);
    assert.equal('agencyProfit' in row, false);
  }
});

test('an account owner gets no split table', async () => {
  const { t, ava } = await setup();
  const body = await report(t, ava.ownerHeaders);
  assert.deepEqual(body.accounts, []);
});
