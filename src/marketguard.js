const hour = 3600000;
function returns(rows, end) {
  const close = new Map(rows.map(r => [r[0], r[4]]));
  const result = [];
  for (let t = end; t > end - 48 * hour; t -= hour) {
    const a = close.get(t), b = close.get(t - hour);
    if (![a,b].every(v => Number.isFinite(v) && v > 0)) throw Error('onvolledige uurdata');
    result.push(a / b - 1);
  }
  return result;
}

function centered(xs) {
  const mean = xs.reduce((a,b) => a+b, 0) / xs.length;
  return xs.map(x => x - mean);
}
function correlation(x,y) {
  const a = centered(x), b = centered(y);
  const norm = Math.hypot(...a) * Math.hypot(...b);
  return norm ? a.reduce((s,v,i) => s + v*b[i], 0) / norm : null;
}

// Alleen voor nieuwe AI-aankopen. De bestaande orderboekcontrole heeft voorrang.
export async function marketBlock({pair, btc, eth, open, book, fetch, now = Date.now()}) {
  if (!Number.isFinite(book?.buyersShare)) return 'Koopdruk onbekend';
  if (book.buyersShare < .2) return 'Minder dan 20% koopvolume rond de marktprijs';
  const end = Math.floor(now / hour) * hour - hour;
  const series = new Map();
  async function get(p) {
    if (!series.has(p)) series.set(p, returns(await fetch(p), end));
    return series.get(p);
  }
  try {
    for (const p of [btc,eth]) {
      if ((await get(p))[0] <= -.03) return p + ' daalde minstens 3% in het laatste gesloten uur';
    }
    for (const p of open) {
      const r = correlation(await get(pair), await get(p));
      if (r == null) return 'Correlatie onbekend voor ' + p;
      if (r >= .85) return 'Sterke samenhang met open positie ' + p + ' (' + r.toFixed(2) + ')';
    }
    return null;
  } catch {
    return 'Marktcontrole mist actuele uurdata';
  }
}
