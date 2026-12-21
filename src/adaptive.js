// Experimentele paperregels. Alleen bekende uitkomsten van dezelfde modelversie.
export function sample(trades, recipe, version, venue, now) {
  if (!recipe || !version) return [];
  return trades.filter(t => t.mode === 'paper' && !t.virtual && !t.agent?.explore &&
    (t.venue ?? 'bitvavo') === venue && t.agent?.recipe === recipe && t.agent.version === version &&
    Date.parse(t.closedAt) <= now && Number.isFinite(t.pnlPct));
}

export function buffer(rows) {
  const values = rows.filter(t => Number.isFinite(t.agent.expectedPct))
    .map(t => t.pnlPct - t.agent.expectedPct);
  const n = values.length;
  if (n < 12) return 0;
  const mean = values.reduce((a,b) => a+b,0)/n;
  return Math.min(.25, Math.sqrt(values.reduce((a,v) => a+(v-mean)**2,0)/(n*(n-1))));
}

// Vergelijk de slotkoers van de eerste volledige candle na verkoop met die twee
// candles later. Geen transactiekosten op deze koersverandering of fictieve fills.
export function exitBias(rows, pair, candles, ms, cutoff) {
  const prices = new Map(candles.filter(r => r[0]+ms <= cutoff).map(r => [r[0],r[4]]));
  const outcomes = new Map();
  for (const t of rows) {
    if (t.pair !== pair || !t.exitReason?.startsWith('AI-trader verkoopt')) continue;
    const start = Math.ceil(Date.parse(t.closedAt)/ms)*ms;
    const p = [0,1,2].map(i => prices.get(start+i*ms));
    if (p.every(v => Number.isFinite(v) && v>0)) outcomes.set(start, Math.max(-1,Math.min(1,100*(p[2]/p[0]-1))));
  }
  let sum = 0, n = 0, next = -Infinity;
  for (const start of [...outcomes.keys()].sort((a,b)=>a-b)) {
    if (start < next) continue;
    next = start+3*ms;
    sum += outcomes.get(start);
    n++;
  }
  return n < 8 ? 0 : .1*sum/n;
}
