import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Settings } from '../src/settings.js';

const defaults = { liveTrading: false, pairs: ['BTC/EUR'], timeframe: '5m', checkIntervalMinutes: 1,
  ai: { provider: 'openai', model: 'm', baseUrl: '', failMode: 'reject' }, risk: { stakeEur: 5, maxOpenTrades: 3 }, strategy: {} };

test('alle instellingen blijven na een herstart behouden', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vetobot-set-'));
  const a = new Settings(dir, defaults);
  a.setAi({ provider: 'openai', model: 'openai/gpt-oss-120b', baseUrl: 'https://api.groq.com/openai/v1', failMode: 'approve',
    fallbacks: [{ provider: 'openai', model: 'qwen/qwen3.8-27b' }] });
  a.setStrategy({ agentMode: 1, agentVeto: 0, mlBandit: 1, agentExplore: 1 });
  a.setRisk({ limitOrders: 2, maxHoldMinutes: 60, reinvestPct: 50, watchSeconds: 10 });
  a.setFollow(true);
  a.setAgentLive('test-recept',true);
  a.setAgentLiveRisky('test-risico',25);
  // "Herstart": nieuwe instantie die van schijf leest
  const b = new Settings(dir, defaults);
  assert.equal(b.ai.failMode, 'approve');
  assert.equal(b.ai.model, 'openai/gpt-oss-120b');
  assert.equal(b.ai.fallbacks[0].model, 'qwen/qwen3.8-27b');
  assert.equal(b.strategy.agentMode, 1);
  assert.equal(b.strategy.agentVeto, 0);
  assert.equal(b.strategy.mlBandit, 1);
  assert.equal(b.risk.limitOrders, 2);
  assert.equal(b.risk.maxHoldMinutes, 60);
  assert.equal(b.follow.enabled, true);
  // Alles wat opgeslagen is, wordt ook weer ingelezen
  assert.deepEqual(b.data.ai, a.data.ai);
  assert.deepEqual(b.data.strategy, a.data.strategy);
  assert.deepEqual(b.data.risk, a.data.risk);
  assert.deepEqual(b.agentLive, a.agentLive);
  b.setFollow(false); // een latere opslag mag de selectie ook niet wissen
  assert.deepEqual(new Settings(dir,defaults).agentLive,a.agentLive);
});

test('standaardinstellingen herstellen behoudt koppelingen, live-akkoorden en leerhistorie na herstart', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vetobot-reset-'));
  try {
    const a = new Settings(dir, defaults);
    const fresh = new Settings(dir, defaults);
    a.setAi({ provider: 'openai', model: 'test-model', baseUrl: 'https://example.test/v1', failMode: 'approve',
      fallbacks: [{ provider: 'openai', model: 'test-fallback' }] });
    a.setStrategy({ agentMode: 1, agentThrAdjust: -1 });
    a.setRisk({ stakeEur: 20, maxOpenTrades: 1 });
    a.setSchedule({ timeframe: '15m', checkIntervalMinutes: 2 });
    a.setPairs(['ETH/EUR'], new Set(['ETH/EUR']));
    a.setCoins({ mode: 'all', minVolumeEur: 200000 });
    a.setFollow(true);
    a.setNotify({ summaryTime: '12:00', events: {}, discordUserId: '000000000000000' });
    a.setAgentLiveRisky('test-recipe', 25);
    a.setVenueLive('bybit', 50);
    a.setLearnCheck({ weekSent: '2026-W50' });
    a.markSummarySent('2026-12-01');
    const before = structuredClone(a.data);
    a.resetTradingDefaults();
    const b = new Settings(dir, defaults);
    for (const k of ['risk', 'strategy', 'pairs', 'timeframe', 'checkIntervalMinutes', 'follow']) assert.deepEqual(b.data[k], fresh.data[k], k);
    assert.deepEqual(b.coins, fresh.coins);
    assert.equal(b.notify.summaryTime, fresh.notify.summaryTime);
    assert.deepEqual(b.notify.events, fresh.notify.events);
    assert.equal(b.notify.discordUserId, before.notify.discordUserId);
    for (const k of ['ai', 'agentLive', 'venueLive', 'learnCheck', 'summaryLastSent', 'mode']) assert.deepEqual(b.data[k], before[k], k);
    b.resetTradingDefaults({ keepAgent: true });
    assert.equal(new Settings(dir, defaults).strategy.agentMode, 1);
    b.setMode('live');
    assert.throws(() => b.resetTradingDefaults(), /paper-modus/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('reset per onderdeel wijzigt uitsluitend dat onderdeel en blijft na herstart behouden', () => {
  const keysForScope = {
    risk: ['risk'], strategy: ['strategy'], schedule: ['timeframe', 'checkIntervalMinutes'],
    coins: ['pairs', 'coins', 'venuePairs'], notify: ['notify'],
  };
  for (const [scope, keys] of Object.entries(keysForScope)) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vetobot-scope-'));
    try {
      const a = new Settings(dir, defaults);
      a.setStrategy({ agentMode: 1, agentThrAdjust: -1 });
      a.setRisk({ stakeEur: 20 });
      a.setSchedule({ timeframe: '15m', checkIntervalMinutes: 2 });
      a.setPairs(['ETH/EUR'], new Set(['ETH/EUR']));
      a.setCoins({ mode: 'all', minVolumeEur: 200000 });
      a.setNotify({ summaryTime: '12:00', events: {} });
      a.setFollow(true);
      const before = structuredClone(a.data);
      a.resetTradingDefaults({ scope });
      const fresh = new Settings(dir, defaults);
      const restarted = new Settings(dir, defaults);
      for (const k of Object.keys(before)) {
        if (keys.includes(k)) {
          assert.deepEqual(restarted.data[k], k === 'coins' ? fresh.coins : fresh.data[k], scope + ': ' + k);
        } else {
          assert.deepEqual(restarted.data[k], before[k], scope + ': ' + k);
        }
      }
      const after = structuredClone(restarted.data);
      for (const bad of ['unknown', null, [], '__proto__']) {
        assert.throws(() => restarted.resetTradingDefaults({ scope: bad }), /Onbekend onderdeel/);
        assert.deepEqual(restarted.data, after);
      }
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }
});
