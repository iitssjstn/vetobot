import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Users } from '../src/users.js';
import { BotManager } from '../src/manager.js';
import { SharedMarket } from '../src/exchange.js';
import { createApp } from '../src/server.js';

const PW = 'synthetic-fixture-only';
const quiet = { info() {}, warn() {}, error() {} };

// Draait het echte dashboard op een willekeurige poort, met nep-marktdata.
async function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vetobot-srv-'));
  const config = {
    dataDir: dir, liveTrading: false, pairs: ['BTC/EUR'], timeframe: '1h', checkIntervalMinutes: 15,
    paper: { startBalanceEur: 500 },
    risk: { stakeEur: 25, maxOpenTrades: 2, stopLossPct: 0, takeProfitPct: 0, maxDailyLossEur: 0, feePct: 0, cooldownMinutes: 0, slippagePct: 0 },
    strategy: {},
    ai: { provider: 'none', model: '', baseUrl: '', failMode: 'reject', timeoutMs: 1000 },
  };
  const ex = {
    markets: Object.fromEntries(['BTC/EUR', 'ETH/EUR', 'SOL/EUR', 'ADA/EUR'].map((p) => [p, { symbol: p, base: p.split('/')[0], quote: 'EUR', spot: true }])),
    parseTimeframe: () => 3600,
    async loadMarkets() { return this.markets; },
    async fetchOHLCV() { return []; },
    async fetchTicker() { return { last: 100 }; },
    async fetchTickers(ps) { return Object.fromEntries(ps.map((p) => [p, { last: 100 }])); },
  };
  const users = new Users(dir);
  const manager = new BotManager({ config, users, log: quiet, shared: new SharedMarket(ex), makePrivateExchange: () => ({}) });
  const server = createApp({ users, manager, log: quiet }).listen(0);
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  // Kleine client met eigen cookie per "browser".
  const client = () => {
    let cookie = '';
    const call = async (method, url, body) => {
      const res = await fetch(base + url, {
        method,
        headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const set = res.headers.get('set-cookie');
      if (set) cookie = set.split(';')[0].endsWith('=') ? '' : set.split(';')[0];
      return { status: res.status, body: await res.json().catch(() => null) };
    };
    return { get: (u) => call('GET', u), post: (u, b = {}) => call('POST', u, b) };
  };
  const close = () => { manager.stopAll(); server.close(); };
  return { users, manager, client, close, base };
}

test('herstel-API vereist bevestiging en bewaart API-sleutels en AI-configuratie', async () => {
  const { users, manager, client, close } = await setup();
  try {
    assert.equal((await client().post('/api/settings/reset', { confirm: true })).status, 401);
    const admin = client();
    assert.equal((await admin.post('/api/auth/setup', { username: 'testaccount', password: PW, code: users.setupCode })).status, 200);
    const { settings, secrets } = manager.get(users.list()[0].id);
    settings.setAi({ provider: 'openai', model: 'test-model', baseUrl: 'https://example.test/v1' });
    secrets.update({ bitvavoApiKey: 'fake-test-key' });
    settings.setRisk({ stakeEur: 10 });
    assert.equal((await admin.post('/api/settings/reset', { confirm: false })).status, 400);
    assert.equal(settings.risk.stakeEur, 10);
    settings.setStrategy({ agentMode: 0, agentThrAdjust: -0.5 });
    const before = structuredClone(settings.data);
    assert.equal((await admin.post('/api/settings/reset', { confirm: true, scope: 'unknown' })).status, 400);
    assert.deepEqual(settings.data, before);
    const { bot } = manager.get(users.list()[0].id);
    let scheduled = 0;
    bot.onScheduleChange = () => { scheduled++; };
    assert.equal((await admin.post('/api/settings/reset', { confirm: true, scope: 'risk', keepAgent: true })).status, 200);
    assert.equal(settings.risk.stakeEur, 25);
    for (const k of Object.keys(before).filter(k => k !== 'risk')) assert.deepEqual(settings.data[k], before[k], k);
    assert.equal(scheduled, 0);
    settings.setSchedule({ timeframe: '15m', checkIntervalMinutes: 2 });
    assert.equal((await admin.post('/api/settings/reset', { confirm: true, scope: 'schedule' })).status, 200);
    assert.equal(settings.timeframe, '1h');
    assert.equal(scheduled, 1);
    // De volledige reset blijft ook werken zonder scope (oude clients).
    assert.equal((await admin.post('/api/settings/reset', { confirm: true, keepAgent: true })).status, 200);
    assert.equal(settings.risk.stakeEur, 25);
    assert.equal(settings.strategy.agentMode, 1);
    assert.equal(settings.ai.model, 'test-model');
    assert.equal(secrets.get('bitvavoApiKey'), 'fake-test-key');
    settings.setMode('live');
    assert.equal((await admin.post('/api/settings/reset', { confirm: true })).status, 400);
  } finally { close(); }
});
