import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMonitoring } from '../src/monitoring.js';
import fs from 'node:fs';
import vm from 'node:vm';

test('monitoring: trainer snapshot caches reads and projects fields, even with sensitive errors', async () => {
  const confidential = 'SECRET_DO_NOT_EXPOSE';
  const ctx = { bot: { store: { state: { balanceEur: 20, positions: {}, trades: [] } }, mode: 'paper', venue: 'bitvavo',
    risk: {}, strategy: {}, openPositionsValue: () => ({ complete: true, positions: [], valueEur: 0 }),
    healthStatus: () => ({ level: 'degraded', problems: [{ key: 'scheduler', level: 'degraded', detail: confidential }] }),
    agentWhySummary: () => ({ counts: {} }), lastError: confidential }, settings: { agentLive: {} }, secrets: confidential };
  let calls = 0;
  const manager = { get: id => id === 'owner' ? ctx : null, trainerAccess: () => ({ token: confidential }), feedbackQueue: [],
    ml: { feedbackError: confidential }, trainerRequest: async (route, options) => {
      assert.equal(route, '/status'); assert.equal(options, undefined); calls++;
      return { data: { config: { secret: confidential }, agent: { rounds: 42, tried: 3, possible: 10, config: { efficient: true, token: confidential }, costs: { configured: 0.4 }, progress: { text: confidential } } } };
    },
    learningRegistry: async () => ({ available: true, active: 7, forward: { status: 'waiting', error: confidential, active: 7 },
      versions: [{ version: 8, decision:'rollback', restoredVersion:7, reason:confidential }, { version: 7, active: true, reason: confidential, metrics: { test: { avgPct: 0.2, secret: confidential } } }] }),
    learnCheck: async () => ({ verdict: { key: 'learning', detail: confidential }, checks: [{ key: 'training', status: 'warn', text: confidential }] }) };
  const get = createMonitoring({ users: { admin: { id: 'owner' } }, manager });
  const [a,b] = await Promise.all([get(), get()]);
  assert.equal(calls, 1);
  assert.equal(a.trainer.agent.rounds, 42);
  assert.equal(b.trainer.active, 7);
  assert.equal(a.trainer.forward.incomplete, true);
  assert.equal(a.trainer.versions[0].test.avgPct, 0.2);
  assert.equal(a.trainer.versions.length, 1);
  assert.deepEqual(a.trainer.rollbacks, [{ version:8, restoredVersion:7, at:null }]);
  assert.equal(a.learning.checks[0].status, 'warn');
  assert.equal(a.health.problems[0].key, 'scheduler');
  assert.ok(!JSON.stringify(a).includes(confidential));
  await get();
  assert.equal(calls, 1);
  manager.get = () => null;
  assert.equal((await get()).available, false);
});

test('monitoring overview contains only read and own logout operations and safe DOM output', () => {
  const html = fs.readFileSync(new URL('../public/monitor.html', import.meta.url), 'utf8');
  const js = html.match(/<script type="module">([\s\S]*?)<\/script>/)[1];
  assert.doesNotThrow(() => new vm.Script(js));
  assert.deepEqual([...js.matchAll(/fetch\('([^']+)'/g)].map(m=>m[1]).sort(), ['/api/auth/logout','/api/monitoring']);
  assert.ok(!js.includes('innerHTML'));
});
