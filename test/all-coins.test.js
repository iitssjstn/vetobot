import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Bot } from '../src/bot.js';
import { PaperBroker, SharedMarket, userExchange } from '../src/exchange.js';
import { Store } from '../src/store.js';
import { Settings } from '../src/settings.js';
import { HEALTH } from '../src/health.js';
import { buildUniverse, volumeEurOf, closedExpiry, jitterMs, spreadMs, CANDLE_BUDGET_PER_MIN, DEFAULT_MIN_VOLUME_EUR } from '../src/universe.js';

// "Alle coins met genoeg volume". Geen netwerk: een nep-beurs die elk verzoek telt (met het gewicht dat
// Bitvavo rekent: candles 1, alle tickers in één keer 25) en een eigen klok.

const quiet = { info() {}, warn() {}, error() {} };
const TF = { '1m': 60, '5m': 300, '15m': 900, '30m': 1800, '1h': 3600, '4h': 14400, '1d': 86400 };
const T0 = Date.parse('2026-12-01T00:00:07Z');

// Eigen klok voor Date.now (de bot, de gedeelde cache en de gezondheid lezen allemaal Date.now).
function useClock(t0 = T0) {
  const real = Date.now;
  const c = { t: t0, add(ms) { c.t += ms; }, restore() { Date.now = real; } };
  Date.now = () => c.t;
  return c;
}

// n coins C0/EUR … met aflopend volume (C0 het grootste), plus BTC/EUR. volumes: eigen volume per coin.
function countingExchange({ n = 300, quote = 'EUR', volumeOf = (i) => 5e6 / (i + 1), latencyMs = 0, clock = null, extra = {} } = {}) {
  const coins = [...Array(n)].map((_, i) => `C${i}/${quote}`);
  const all = [`BTC/${quote}`, ...coins];
  const markets = Object.fromEntries(all.map((p) => [p, { symbol: p, base: p.split('/')[0], quote, spot: true, active: true }]));
  Object.assign(markets, extra);
  const ex = {
    log: [], // [tijd, soort, gewicht]
    markets,
    parseTimeframe: (tf) => TF[tf],
    async loadMarkets() { return markets; },
    async fetchOHLCV(pair, tf, _since, limit) {
      this.log.push([Date.now(), 'ohlcv', 1, pair, tf]);
      if (latencyMs && clock) clock.add(latencyMs);
      this.onFetch?.();
      const ms = TF[tf] * 1000;
      const open = Math.floor(Date.now() / ms) * ms;
      const seed = pair.length + pair.charCodeAt(1);
      return [...Array(limit)].map((_, i) => {
        const ts = open - (limit - 1 - i) * ms;
        const px = 100 + Math.sin(ts / ms / 3 + seed) * 0.4;
        return [ts, px, px * 1.001, px * 0.999, px, 10];
      });
    },
    async fetchTickers(symbols) {
      // Bitvavo: ook met een lijst één verzoek voor alle markten (weight 25).
      this.log.push([Date.now(), symbols ? 'tickers' : 'alltickers', 25]);
      const list = symbols ?? all;
      return Object.fromEntries(list.filter((p) => markets[p]).map((p) => {
        const i = p.startsWith('BTC/') ? -1 : Number(p.slice(1, p.indexOf('/')));
        return [p, { symbol: p, last: 100, quoteVolume: i < 0 ? 9e7 : volumeOf(i), percentage: 0 }];
      }));
    },
    async fetchTicker(p) {
      this.log.push([Date.now(), 'ticker', 1, p]);
      return { last: 100 };
    },
  };
  return ex;
}

function makeBot({ ex, coins = { mode: 'all', minVolumeEur: DEFAULT_MIN_VOLUME_EUR }, timeframe = '5m', exchange = null, shared = true, saved = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vetobot-allcoins-'));
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ ...(coins ? { coins } : {}), ...(exchange ? { exchange } : {}), ...saved }));
  const risk = { stakeEur: 25, maxOpenTrades: 2, stopLossPct: 50, takeProfitPct: 50, maxDailyLossEur: 100, feePct: 0.25 };
  const settings = new Settings(dir, { liveTrading: false, pairs: ['BTC/EUR'], timeframe, checkIntervalMinutes: 10 / 60, risk, strategy: {}, ai: { provider: 'none', model: '', baseUrl: '' } });
  const sm = shared ? new SharedMarket(ex) : null;
  const market = shared ? userExchange(sm, { async loadMarkets() { return {}; } }) : ex;
  const stores = { paper: new Store(dir, 'paper', 500), live: new Store(dir, 'live', 500) };
  const live = { mode: 'live', buy: async () => { throw new Error('geen echte orders in tests'); } };
  const bot = new Bot({ config: { timeframe, strategy: {}, risk, ai: { provider: 'none', failMode: 'reject' } }, exchange: market, settings, stores, log: quiet,
    brokers: { paper: new PaperBroker(market, 0.25), live } });
  bot.heartbeatEnabled = false;
  return { bot, settings, dir, shared: sm, ex };
}

// Hoogste gewicht in een minuut (glijdend venster, stappen van 1 s) en het gemiddelde per minuut.
function perMinute(log, from, to) {
  const rows = log.filter(([t]) => t >= from && t < to);
  let max = 0;
  for (let s = from; s + 60000 <= to; s += 1000) {
    const w = rows.reduce((a, [t, , g]) => a + (t >= s && t < s + 60000 ? g : 0), 0);
    if (w > max) max = w;
  }
  const total = rows.reduce((a, r) => a + r[2], 0);
  return { max, avg: total / ((to - from) / 60000), total };
}

// ---------- De lijst samenstellen ----------
test('alle coins: volumefilter, alleen actieve spotmarkten in de quote, grootste eerst', () => {
  const markets = {
    'A/EUR': { symbol: 'A/EUR', base: 'A', quote: 'EUR', spot: true, active: true },
    'B/EUR': { symbol: 'B/EUR', base: 'B', quote: 'EUR', spot: true, active: true },
    'C/EUR': { symbol: 'C/EUR', base: 'C', quote: 'EUR', spot: true, active: false },
    'D/BTC': { symbol: 'D/BTC', base: 'D', quote: 'BTC', spot: true, active: true },
    'E/EUR': { symbol: 'E/EUR', base: 'E', quote: 'EUR', spot: true, active: true },
    'F/EUR': { symbol: 'F/EUR', base: 'F', quote: 'EUR', spot: true, active: true },
  };
  const tickers = {
    'A/EUR': { quoteVolume: 150000 }, 'B/EUR': { quoteVolume: 99999 }, 'C/EUR': { quoteVolume: 1e9 }, 'D/BTC': { quoteVolume: 1e9 },
    'E/EUR': { quoteVolume: 2e6 },
    // Geen quoteVolume: basisvolume × koers (2000 × 60 = 120.000).
    'F/EUR': { baseVolume: 2000, last: 60 },
  };
  const r = buildUniverse({ markets, tickers, quote: 'EUR', minVolumeEur: 100000 });
  assert.deepEqual(r.pairs, ['E/EUR', 'A/EUR', 'F/EUR']);
  assert.equal(r.volumes['F/EUR'], 120000);
  assert.equal(volumeEurOf({ quoteVolume: 10 }, 0.5), 5);
  assert.equal(volumeEurOf(null), null);
  // Een maximum: de grootste blijven.
  assert.deepEqual(buildUniverse({ markets, tickers, quote: 'EUR', minVolumeEur: 1, max: 2 }).pairs, ['E/EUR', 'A/EUR']);
});

test('alle coins op Bybit: volume in USDT omgerekend naar euro, de euro zelf doet niet mee', async () => {
  // Drempel € 100.000 bij 0,9 euro per USDT: 110.000 USDT = € 99.000 (net niet), 120.000 USDT = € 108.000 (wel).
  const volumes = [5e6, 120000, 110000];
  const ex = countingExchange({ n: 3, quote: 'USDT', volumeOf: (i) => volumes[i],
    extra: { 'EUR/USDT': { symbol: 'EUR/USDT', base: 'EUR', quote: 'USDT', spot: true, active: true }, 'C0/USDC': { symbol: 'C0/USDC', base: 'C0', quote: 'USDC', spot: true, active: true } } });
  const { bot } = makeBot({ ex, exchange: 'bybit' });
  bot.fx = { quote: 'USDT', async eurPerQuote() { return 0.9; }, last: () => 0.9, info: () => ({}) };
  assert.equal(bot.quote, 'USDT');
  await bot.tick();
  assert.deepEqual(bot.pairs, ['BTC/USDT', 'C0/USDT', 'C1/USDT']);
  const st = bot.coinsStatus();
  assert.equal(st.count, 3);
  assert.equal(st.pairs.find((p) => p.pair === 'C1/USDT').volumeEur, 108000);
});

test('alle coins: drempel uit de instellingen, verversen hooguit eens per uur (ook bij een andere drempel)', async () => {
  const clock = useClock();
  try {
    const ex = countingExchange({ n: 20, volumeOf: (i) => (20 - i) * 10000 }); // C0 200.000 … C19 10.000
    const { bot } = makeBot({ ex });
    await bot.tick();
    assert.equal(bot.pairs.length, 1 + 11, 'BTC plus C0..C10 (≥ € 100.000)');
    // Andere drempel binnen het uur: nieuwe lijst uit de bewaarde tickers, geen nieuw verzoek.
    await bot.setCoins({ minVolumeEur: 150000 });
    clock.add(10000);
    await bot.tick();
    assert.equal(bot.pairs.length, 1 + 6);
    const calls = () => ex.log.filter((r) => r[1] === 'alltickers').length;
    assert.equal(calls(), 1);
    for (let i = 0; i < 6 * 60; i++) { clock.add(10000); await bot.tick(); } // een uur checks elke 10 s
    assert.equal(calls(), 2, 'na een uur één keer opnieuw');
    for (let i = 0; i < 6 * 30; i++) { clock.add(10000); await bot.tick(); }
    assert.equal(calls(), 2, 'niet vaker dan eens per uur');
    // De gedeelde verbinding bewaart de tickers ook een uur: een tweede gebruiker vraagt niets extra.
    assert.ok(bot.coinsStatus().at);
  } finally {
    clock.restore();
  }
});

test('alle coins: een open positie blijft meedoen en wordt elke check bewaakt, ook onder de drempel', async () => {
  const clock = useClock();
  try {
    const ex = countingExchange({ n: 30, volumeOf: (i) => (i === 29 ? 500 : 1e6) });
    const { bot } = makeBot({ ex });
    bot.store.state.positions['C29/EUR'] = { pair: 'C29/EUR', openedAt: new Date().toISOString(), entryPrice: 100, amount: 0.1, costEur: 10, entryFeeEur: 0, highest: 100, lowest: 100 };
    await bot.tick();
    assert.ok(!bot.pairs.includes('C29/EUR'), 'C29 zit niet in de lijst (te weinig volume)');
    assert.ok(bot.coinsStatus().extraPositions.includes('C29/EUR'));
    for (let i = 0; i < 12; i++) {
      clock.add(10000);
      await bot.tick();
      assert.equal(bot.health.s.positions['C29/EUR']?.okAt, Date.now(), `positie gecontroleerd in check ${i}`);
    }
    // Koersen alleen voor de posities: elke check (bewaken even snel als altijd).
    assert.ok(ex.log.filter((r) => r[1] === 'tickers').length >= 12);
  } finally {
    clock.restore();
  }
});

test('oude settings zonder coinkeuze: eigen lijst, precies zoals altijd (geen lijst-verzoek, gewone candles)', async () => {
  const ex = countingExchange({ n: 5 });
  const { bot, settings, dir } = makeBot({ ex, coins: null });
  assert.deepEqual(settings.coins, { mode: 'own', minVolumeEur: 100000 });
  assert.equal(bot.allCoins, false);
  await bot.tick();
  assert.deepEqual(bot.pairs, ['BTC/EUR']);
  assert.equal(ex.log.filter((r) => r[1] === 'alltickers').length, 0);
  settings.setRisk({ stakeEur: 20 });
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8')).coins, undefined, 'settings.json krijgt geen nieuw veld');
  // Onzin in het bestand: eigen lijst en de standaarddrempel.
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ coins: { mode: 'x', minVolumeEur: -5 } }));
  assert.deepEqual(new Settings(dir, { liveTrading: false, ai: {} }).coins, { mode: 'own', minVolumeEur: 100000 });
  assert.throws(() => settings.setCoins({ mode: 'all', minVolumeEur: 10 }), /dagvolume/);
  assert.throws(() => settings.setCoins({ mode: 'alles' }), /Onbekende/);
  settings.setCoins({ mode: 'all', minVolumeEur: 250000 });
  assert.deepEqual(new Settings(dir, { liveTrading: false, ai: {} }).coins, { mode: 'all', minVolumeEur: 250000 });
});

test('candles van "alle coins": pas na een nieuwe candle opnieuw, gespreid, nooit een half gevulde candle', async () => {
  const clock = useClock(Date.parse('2026-12-01T00:04:59Z'));
  try {
    const ex = countingExchange({ n: 1 });
    const sm = new SharedMarket(ex);
    const a = await sm.fetchClosedOHLCV('C0/EUR', '5m', 10);
    assert.equal(a.at(-1)[0], Date.parse('2026-11-30T23:55:00Z'), 'de lopende candle (00:00) valt weg');
    clock.add(2000); // 00:05:01: de candle van 00:00 is nu gesloten, maar de beurs krijgt eerst nog even (SETTLE + spreiding)
    const b = await sm.fetchClosedOHLCV('C0/EUR', '5m', 10);
    assert.equal(b, a, 'nog uit de cache: geen half gevulde 00:00-candle als gesloten');
    assert.equal(ex.log.length, 1);
    clock.t = Date.parse('2026-12-01T00:05:00Z') + 3000 + jitterMs('C0/EUR', '5m', 300000);
    const c = await sm.fetchClosedOHLCV('C0/EUR', '5m', 10);
    assert.equal(c.at(-1)[0], Date.parse('2026-12-01T00:00:00Z'));
    assert.equal(ex.log.length, 2);
    // Spreiding: binnen een kwart van de candle-tijd (5m: 75 s), verschillend per coin.
    const js = [...Array(300)].map((_, i) => jitterMs(`C${i}/EUR`, '5m', 300000));
    assert.ok(Math.max(...js) < spreadMs(300000) && spreadMs(300000) === 75000);
    assert.ok(new Set(js.map((j) => Math.floor(j / 15000))).size === 5, 'over het hele venster verdeeld');
    // Ontbrak de laatst gesloten candle nog: snel opnieuw (15 s), alleen in de eerste minuut na de grens.
    const t = Date.parse('2026-12-01T00:05:04Z');
    assert.equal(closedExpiry('X', '5m', 300000, t, [[Date.parse('2026-11-30T23:55:00Z')]]), t + 15000);
  } finally {
    clock.restore();
  }
});

// ---------- Rate limit bij 300 coins ----------
async function simulate({ minutes, timeframe = '5m', agent = true, latencyMs = 0, users = 1 }) {
  const clock = useClock();
  try {
    const ex = countingExchange({ n: 300, volumeOf: () => 1e6, latencyMs, clock });
    const sm = new SharedMarket(ex);
    const bots = [];
    for (let u = 0; u < users; u++) {
      const { bot } = makeBot({ ex, timeframe, shared: false });
      // Alle gebruikers via dezelfde gedeelde verbinding (zoals in BotManager).
      bot.ex = userExchange(sm, { async loadMarkets() { return {}; } });
      if (agent) {
        const fx = JSON.parse(fs.readFileSync(new URL('./fixtures/agent-parity.json', import.meta.url), 'utf8'));
        // Een recept dat nooit wil kopen (drempel hoog), op 15m-candles: de AI-trader kijkt wel naar alle coins.
        const a = { ...fx.agent, stage: 'getest', recipeKey: 'R', threshold: 99 };
        await bot.setStrategy({ agentMode: 1, agentVeto: 0, agentExplore: 0 });
        bot.getAgent = () => a;
      }
      bots.push(bot);
    }
    const durations = [];
    let hang = false;
    let checkedDuring = 0;
    // Tijdens een check (midden in de verzoeken) kijken wat de gezondheidsbewaking ziet.
    const ctx = (running) => ({ mode: 'paper', intervalMs: 10000, watchSeconds: 10, running, scheduled: true, halted: null, openPositions: [], buyBlock: null });
    ex.onFetch = () => {
      for (const b of bots) {
        if (!b.running) continue;
        checkedDuring++;
        if (b.health.assess(ctx(true)).problems.some((p) => p.key === 'loop-hang')) hang = true;
      }
    };
    const end = clock.t + minutes * 60000;
    while (clock.t < end) {
      const start = clock.t;
      for (const bot of bots) {
        const t0 = clock.t;
        await bot.tick();
        durations.push(clock.t - t0);
        if (bot.health.assess(ctx(false)).problems.some((p) => p.key === 'loop-hang')) hang = true;
      }
      clock.t = Math.max(clock.t, start + 10000);
    }
    return { ex, bots, durations, hang, checkedDuring, from: T0, to: end };
  } finally {
    clock.restore();
  }
}

test('300 coins, checks elke 10 s, AI-trader op 15m + marktfase 1h: ruim onder de limiet van Bitvavo', async (t) => {
  const r = await simulate({ minutes: 75 });
  const all = perMinute(r.ex.log, r.from, r.to);
  // Na het opwarmen (eerste 10 minuten): de gewone stand.
  const steady = perMinute(r.ex.log, r.from + 10 * 60000, r.to);
  t.diagnostic(`300 coins: hoogste ${all.max} weight/min (opwarmen inbegrepen), daarna hoogste ${steady.max}, gemiddeld ${steady.avg.toFixed(0)} per minuut`);
  // Bitvavo: 1000 weight per minuut per IP, gedeeld door alle gebruikers. Vaste grens hier: 450
  // (candle-budget 400 + het lijst-verzoek van 25 + marge).
  assert.ok(all.max <= CANDLE_BUDGET_PER_MIN + 50, `hoogste ${all.max} per minuut`);
  assert.ok(steady.avg < 150, `gemiddeld ${steady.avg}`);
  // Elke coin is beoordeeld (niemand blijft eeuwig wachten), en recent.
  const bot = r.bots[0];
  for (const p of bot.pairs) assert.ok(bot.pairStatus[p]?.at, `${p} beoordeeld`);
  // Een check duurt kort (geen nep-vertraging: alleen rekenwerk).
  assert.ok(!r.hang);
});

test('300 coins, drie gebruikers met "alle coins": samen nog steeds onder dezelfde grens (gedeelde cache en budget)', async (t) => {
  const r = await simulate({ minutes: 20, users: 3 });
  const all = perMinute(r.ex.log, r.from, r.to);
  t.diagnostic(`3 gebruikers × 300 coins: hoogste ${all.max} weight/min`);
  assert.ok(all.max <= CANDLE_BUDGET_PER_MIN + 50, `hoogste ${all.max} per minuut`);
});

test('300 coins met een trage beurs (0,3 s per verzoek): geen check van minuten, geen vals hang-alarm', async (t) => {
  const r = await simulate({ minutes: 15, latencyMs: 300 });
  const longest = Math.max(...r.durations);
  t.diagnostic(`langste check ${(longest / 1000).toFixed(1)} s`);
  // Per check hooguit 150 candle-verzoeken: 150 × 0,3 s = 45 s, ver onder de hang-grens van 5 minuten.
  assert.ok(longest <= 60000, `langste check ${longest} ms`);
  assert.ok(longest < HEALTH.hangMinMs);
  assert.ok(r.checkedDuring > 100, 'ook midden in de checks gekeken');
  assert.equal(r.hang, false);
});

test('AI-trader met "alle coins": coins buiten zijn recept blijven "coin niet gekozen" (koopregels ongewijzigd)', async () => {
  const clock = useClock();
  try {
    const ex = countingExchange({ n: 20, volumeOf: () => 1e6 });
    const { bot } = makeBot({ ex, timeframe: '15m' });
    const fx = JSON.parse(fs.readFileSync(new URL('./fixtures/agent-parity.json', import.meta.url), 'utf8'));
    // Wil altijd kopen, maar handelt alleen C3.
    const a = { ...fx.agent, stage: 'getest', recipeKey: 'R', coins: ['C3/EUR'], entry: { ...fx.agent.entry, init: fx.agent.entry.init + 50 }, exit: { ...fx.agent.exit, init: fx.agent.exit.init + 50 } };
    await bot.setStrategy({ agentMode: 1, agentVeto: 0, agentExplore: 0 });
    bot.getAgent = () => a;
    for (let i = 0; i < 6; i++) { await bot.tick(); clock.add(10000); }
    assert.deepEqual(Object.keys(bot.store.state.positions), ['C3/EUR']);
    assert.match(bot.pairStatus['C5/EUR'].reason, /handelt deze coin niet/);
  } finally {
    clock.restore();
  }
});
