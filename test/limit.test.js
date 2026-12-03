import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PaperBroker, LiveBroker, orderTiming } from '../src/exchange.js';

// Geen echte wachttijden in tests; tijdens het "wachten" kan de koers veranderen.
let onWait = null;
orderTiming.sleep = async () => { onWait?.(); };
orderTiming.pollMs = 0;

test('paper: limiet-koop tegen maker-fee als de koers niet wegloopt', async () => {
  const ex = { price: 100, async fetchTicker() { return { last: this.price }; } };
  const b = new PaperBroker(ex, 0.25, 0.1, 0.15);
  onWait = () => { ex.price = 100.02; };
  const f = await b.buy('X/EUR', 50, { limit: true, waitSec: 20 });
  assert.equal(f.price, 100);
  assert.equal(f.feeEur, 50 * 0.0015);
  assert.equal(f.limit, true);
});

test('paper: limiet-koop gaat niet door als de koers omhoog wegloopt', async () => {
  const ex = { price: 100, async fetchTicker() { return { last: this.price }; } };
  const b = new PaperBroker(ex, 0.25, 0.1, 0.15);
  onWait = () => { ex.price = 100.5; };
  assert.equal(await b.buy('X/EUR', 50, { limit: true }), null);
});

test('paper: limiet-verkoop niet gevuld → alsnog market met taker-fee', async () => {
  const ex = { price: 100, async fetchTicker() { return { last: this.price }; } };
  const b = new PaperBroker(ex, 0.25, 0, 0.15);
  onWait = () => { ex.price = 99; };
  const f = await b.sell('X/EUR', 1, { limit: true });
  assert.equal(f.price, 99);
  assert.equal(f.limitFallback, true);
  assert.ok(Math.abs(f.feeEur - 99 * 0.0025) < 1e-9);
});

// Nep-Bitvavo voor orders: script bepaalt wat er met een limietorder gebeurt.
function fakeLive({ fillLimit = 'none' } = {}) {
  const calls = [];
  const orders = {};
  let n = 0;
  return {
    calls,
    apiKey: 'k', secret: 's', has: {},
    async loadMarkets() {},
    priceToPrecision: (_p, v) => v,
    amountToPrecision: (_p, v) => Math.round(v * 1e6) / 1e6,
    async fetchTicker() { return { bid: 99.9, ask: 100.1, last: 100 }; },
    async createOrder(pair, type, side, amount, price, params) {
      calls.push(['create', type, side, amount, price, params?.postOnly ?? false]);
      const id = `o${++n}`;
      orders[id] = { id, status: 'open', amount, price, filled: 0, cost: 0 };
      // Half gevuld direct bij het plaatsen (de rest blijft open staan).
      if (fillLimit === 'half') Object.assign(orders[id], { filled: amount / 2, average: price, cost: (amount / 2) * price, fee: { currency: 'EUR', cost: 0.01 } });
      return orders[id];
    },
    async fetchOrder(id) {
      const o = orders[id];
      if (o.status === 'open') {
        if (fillLimit === 'full') Object.assign(o, { status: 'closed', filled: o.amount, average: o.price, cost: o.amount * o.price, fee: { currency: 'EUR', cost: o.amount * o.price * 0.0015 } });
      }
      return o;
    },
    async cancelOrder(id) { calls.push(['cancel', id]); if (orders[id].status === 'open') orders[id].status = 'canceled'; },
    async createMarketOrder(pair, side, amount) {
      calls.push(['market', side, amount]);
      return { id: 'm', status: 'closed', filled: amount, average: 99.5, cost: amount * 99.5, fee: { currency: 'EUR', cost: amount * 99.5 * 0.0025 } };
    },
  };
}

test('live: limiet-koop post-only op de biedprijs, gevuld tegen maker-fee', async () => {
  const ex = fakeLive({ fillLimit: 'full' });
  const f = await new LiveBroker(ex).buy('X/EUR', 50, { limit: true, waitSec: 5 });
  assert.deepEqual(ex.calls[0].slice(0, 3), ['create', 'limit', 'buy']);
  assert.equal(ex.calls[0][4], 99.9, 'op de biedprijs');
  assert.equal(ex.calls[0][5], true, 'post-only');
  assert.equal(f.limit, true);
  // Betaald = order + maker-fee (net als in paper telt de fee mee in de kosten).
  assert.ok(Math.abs(f.costEur - 50 * 1.0015) < 0.01, f.costEur);
  assert.ok(f.feeEur > 0.07);
});

test('live: limiet-koop niet gevuld → geannuleerd, geen aankoop', async () => {
  const ex = fakeLive({ fillLimit: 'none' });
  assert.equal(await new LiveBroker(ex).buy('X/EUR', 50, { limit: true, waitSec: 0 }), null);
  assert.ok(ex.calls.some((c) => c[0] === 'cancel'));
  assert.ok(!ex.calls.some((c) => c[0] === 'market'), 'geen market-aankoop');
});

test('live: limiet-verkoop half gevuld → rest met market, samen één resultaat', async () => {
  const ex = fakeLive({ fillLimit: 'half' });
  const f = await new LiveBroker(ex).sell('X/EUR', 2, { limit: true, waitSec: 0 });
  assert.ok(ex.calls.some((c) => c[0] === 'cancel'));
  assert.deepEqual(ex.calls.find((c) => c[0] === 'market'), ['market', 'sell', 1]);
  assert.equal(f.amount, 2);
  // Netto ontvangen: opbrengst min de fees van beide delen.
  assert.ok(Math.abs(f.costEur - (100.1 + 99.5 - 0.01 - 99.5 * 0.0025)) < 1e-9, f.costEur);
  assert.ok(Math.abs(f.price - (100.1 + 99.5) / 2) < 1e-9);
  assert.equal(f.limitFallback, true);
});

test('live: stop-loss en gewone orders blijven market', async () => {
  const ex = fakeLive();
  ex.has = { createMarketBuyOrderWithCost: false };
  await new LiveBroker(ex).sell('X/EUR', 1);
  assert.deepEqual(ex.calls.map((c) => c[0]), ['market']);
});

test('live: fees tellen mee in winst/verlies, net als in paper', async () => {
  const ex = fakeLive();
  ex.has = { createMarketBuyOrderWithCost: false };
  const b = new LiveBroker(ex);
  const sell = await b.sell('X/EUR', 1);
  assert.ok(Math.abs(sell.costEur - 99.5 * (1 - 0.0025)) < 1e-9, 'verkopen: netto na fee');
  assert.ok(Math.abs(sell.feeEur - 99.5 * 0.0025) < 1e-9);
});

test('live: fee in de coin zelf gaat van de gekochte hoeveelheid af', async () => {
  const ex = fakeLive();
  ex.has = { createMarketBuyOrderWithCost: true };
  ex.createMarketBuyOrderWithCost = async () => ({ id: 'b', status: 'closed', filled: 0.5, average: 100, cost: 50, fee: { currency: 'X', cost: 0.001 } });
  const f = await new LiveBroker(ex).buy('X/EUR', 50);
  assert.ok(Math.abs(f.amount - 0.499) < 1e-12, 'zoveel kun je later echt verkopen');
  assert.equal(f.costEur, 50);
  assert.ok(Math.abs(f.feeEur - 0.1) < 1e-9);
});

test('live: Bitvavo-verbinding heeft een operatorId (anders weigert ccxt elke order)', async () => {
  const { createExchange, OPERATOR_ID } = await import('../src/exchange.js');
  const ex = createExchange({ get: () => '', onChange: () => {} });
  assert.ok(OPERATOR_ID > 0);
  assert.equal(ex.handleOptionAndParams({}, 'createOrder', 'operatorId')[0], OPERATOR_ID);
  assert.equal(ex.handleOptionAndParams({}, 'cancelOrder', 'operatorId')[0], OPERATOR_ID);
  // Een echte ccxt-orderaanvraag: zonder operatorId gooide dit 'requires an operatorId'.
  ex.setMarkets([{ id: 'BTC-EUR', symbol: 'BTC/EUR', base: 'BTC', quote: 'EUR', baseId: 'BTC', quoteId: 'EUR', type: 'spot', spot: true, active: true,
    precision: { amount: 0.00000001, price: 1 }, limits: { amount: {}, price: {}, cost: {} } }]);
  const req = ex.createOrderRequest('BTC/EUR', 'limit', 'buy', 0.001, 50000, { postOnly: true });
  assert.equal(req.operatorId, OPERATOR_ID);
});

test('live: een echte fout bij een limiet-koop wordt niet verstopt als "niet gevuld"', async () => {
  const ccxt = (await import('ccxt')).default;
  const ex = fakeLive({ fillLimit: 'full' });
  ex.createOrder = async () => { throw new ccxt.ArgumentsRequired('bitvavo createOrder() requires an operatorId'); };
  await assert.rejects(new LiveBroker(ex).buy('X/EUR', 50, { limit: true, waitSec: 0 }), /operatorId/);
  ex.createOrder = async () => { throw new ccxt.InvalidOrder('post-only order would take liquidity'); };
  assert.equal(await new LiveBroker(ex).buy('X/EUR', 50, { limit: true, waitSec: 0 }), null, 'geweigerde post-only: niet gevuld');
});

// Review live: verbinding valt weg terwijl de limietorder al bij Bitvavo staat.
test('live: limiet-verkoop, verbinding weg tijdens het wachten (order half gevuld) → eerst annuleren, alleen de rest met market', async () => {
  const ccxt = (await import('ccxt')).default;
  const ex = fakeLive({ fillLimit: 'half' });
  const fo = ex.fetchOrder.bind(ex);
  let n = 0;
  ex.fetchOrder = async (id) => { if (n++ === 0) throw new ccxt.RequestTimeout('timed out'); return fo(id); };
  const f = await new LiveBroker(ex).sell('X/EUR', 2, { limit: true, waitSec: 5 });
  assert.ok(ex.calls.some((c) => c[0] === 'cancel'), 'limietorder geannuleerd');
  assert.deepEqual(ex.calls.find((c) => c[0] === 'market'), ['market', 'sell', 1], 'alleen de rest, niet nog eens alles');
  assert.equal(f.amount, 2);
});

test('live: limiet-verkoop, stand van de limietorder onbekend → fout, geen market-verkoop erachteraan', async () => {
  const ccxt = (await import('ccxt')).default;
  const ex = fakeLive({ fillLimit: 'half' });
  ex.fetchOrder = async () => { throw new ccxt.RequestTimeout('timed out'); };
  await assert.rejects(new LiveBroker(ex).sell('X/EUR', 2, { limit: true, waitSec: 5 }), /timed out/);
  assert.ok(ex.calls.some((c) => c[0] === 'cancel'));
  assert.ok(!ex.calls.some((c) => c[0] === 'market'), 'geen tweede verkoop');
});

test('live: limiet-koop, verbinding weg tijdens het wachten → limietorder geannuleerd (blijft niet open staan)', async () => {
  const ccxt = (await import('ccxt')).default;
  const ex = fakeLive({ fillLimit: 'none' });
  const fo = ex.fetchOrder.bind(ex);
  let n = 0;
  ex.fetchOrder = async (id) => { if (n++ === 0) throw new ccxt.RequestTimeout('timed out'); return fo(id); };
  assert.equal(await new LiveBroker(ex).buy('X/EUR', 50, { limit: true, waitSec: 5 }), null);
  assert.ok(ex.calls.some((c) => c[0] === 'cancel'), 'limietorder geannuleerd');
  ex.fetchOrder = async () => { throw new ccxt.RequestTimeout('timed out'); };
  await assert.rejects(new LiveBroker(ex).buy('X/EUR', 50, { limit: true, waitSec: 5 }), /timed out/);
  assert.equal(ex.calls.filter((c) => c[0] === 'cancel').length, 2, 'ook bij onbekende stand eerst annuleren');
});

test('live: limietorder onbekend bij Bitvavo (errorCode 240) → stand uit de handelsgeschiedenis: niet gevuld = geen aankoop, gevuld = echte fill', async () => {
  const ccxt = (await import('ccxt')).default;
  const notFound = () => new ccxt.OrderNotFound('bitvavo {"errorCode":240,"error":"No active order found."}');
  // Niet gevuld: geen trades voor deze order → gewoon "niet gekocht", geen fout.
  const ex = fakeLive({ fillLimit: 'none' });
  ex.fetchOrder = async () => { throw notFound(); };
  ex.cancelOrder = async () => { throw notFound(); };
  ex.fetchMyTrades = async () => [{ order: 'iets-anders', amount: 1, cost: 10, price: 10 }];
  assert.equal(await new LiveBroker(ex).buy('X/EUR', 50, { limit: true, waitSec: 5 }), null);
  // Wel gevuld: trades van precies deze order → een echte fill met hoeveelheid, prijs en fee.
  const ex2 = fakeLive({ fillLimit: 'none' });
  let id = null;
  const co = ex2.createOrder.bind(ex2);
  ex2.createOrder = async (...a) => { const o = await co(...a); id = o.id; return o; };
  ex2.fetchOrder = async () => { throw notFound(); };
  ex2.cancelOrder = async () => { throw notFound(); };
  ex2.fetchMyTrades = async () => [{ order: id, amount: 2, cost: 20, price: 10, fee: { currency: 'EUR', cost: 0.03 } }];
  const fill = await new LiveBroker(ex2).buy('X/EUR', 50, { limit: true, waitSec: 5 });
  assert.ok(fill, 'gevuld');
  assert.equal(fill.amount, 2);
  assert.equal(fill.price, 10);
  assert.ok(Math.abs(fill.costEur - 20.03) < 1e-9);
  // Ook de geschiedenis onbereikbaar: dan blijft het "onbekend" (bot blokkeert aankopen tot de saldocontrole).
  ex2.fetchMyTrades = async () => { throw new ccxt.RequestTimeout('timed out'); };
  await assert.rejects(new LiveBroker(ex2).buy('X/EUR', 50, { limit: true, waitSec: 5 }), /stand onbekend/);
});
