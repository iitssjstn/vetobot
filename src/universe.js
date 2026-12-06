// "Alle coins met genoeg volume": de bot stelt zelf de coinlijst samen uit alle actieve spotmarkten in de
// quote van de beurs (Bitvavo: EUR; Bybit: USDT op bybit.com, USDC op Bybit EU/NL), met een 24-uursvolume
// (omgerekend naar euro) van minstens de drempel van de gebruiker.
//
// Verzoeken naar de beurs (Bitvavo: 1000 weight per minuut per IP, gedeeld door alle gebruikers):
// - de lijst: één fetchTickers-verzoek voor alle markten (Bitvavo: weight 25), hooguit eens per uur, gedeeld
//   door alle gebruikers (SharedMarket.fetchAllTickers);
// - candles: per coin en candle-tijd pas opnieuw als er een nieuwe candle gesloten kan zijn, gespreid over
//   een venster na de candle-grens (SharedMarket.fetchClosedOHLCV), en per minuut nooit meer dan
//   CANDLE_BUDGET_PER_MIN candle-verzoeken voor alle gebruikers samen; wat niet past, schuift door naar de
//   volgende check (Bot.#prefetchAll). Open posities tellen niet mee in die grens en worden altijd bewaakt.
// Zie README ("Alle coins met genoeg volume") voor de berekening per minuut bij 300 coins.

export const COIN_MODES = ['own', 'all'];
export const DEFAULT_MIN_VOLUME_EUR = 100000;
export const MIN_VOLUME_LIMITS = [1000, 1000000000];
// Hoe vaak de lijst (alle tickers in één verzoek) opnieuw wordt opgehaald; na een mislukte poging eerder.
export const UNIVERSE_REFRESH_MS = 60 * 60000;
export const UNIVERSE_RETRY_MS = 10 * 60000;
// Veiligheidsgrens: nooit meer coins dan dit (de grootste op volume), ook als de drempel laag staat.
export const MAX_AUTO_PAIRS = 400;
// Candle-verzoeken per minuut (alle gebruikers in "alle coins" samen) en per check.
export const CANDLE_BUDGET_PER_MIN = 400;
export const CANDLE_FETCHES_PER_TICK = 150;
// Een coin zonder nieuwe candles wordt toch elke zoveel minuten opnieuw beoordeeld (marktfase van de Market Agent).
export const REVISIT_MS = 5 * 60000;

// Venster na een candle-grens waarover de coins hun nieuwe candles ophalen: een kwart van de candle-tijd,
// hooguit 5 minuten (1m: 15 s, 5m: 75 s, 15m: 3¾ min, 1h en langer: 5 min).
export const spreadMs = (tfMs) => Math.max(0, Math.min(tfMs / 4, 5 * 60000));
// Na de grens nog even wachten tot de beurs de candle heeft afgesloten.
export const SETTLE_MS = 3000;

// Vaste, gelijkmatig verdeelde vertraging per coin en candle-tijd (FNV-1a), zodat niet alle coins tegelijk vragen.
export function jitterMs(pair, tf, tfMs) {
  const s = `${pair}|${tf}`;
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  const w = spreadMs(tfMs);
  return w > 0 ? h % Math.floor(w) : 0;
}

// Tot wanneer candles die om fetchedAt opgehaald zijn bruikbaar blijven: tot de volgende candle-grens plus de
// spreiding van deze coin. Ontbrak de laatst gesloten candle nog (de beurs was nog niet zover), dan binnen de
// eerste minuut na de grens snel opnieuw proberen (na 15 s).
export function closedExpiry(pair, tf, tfMs, fetchedAt, candles) {
  const boundary = Math.floor(fetchedAt / tfMs) * tfMs;
  const lastTs = Array.isArray(candles) && candles.length ? candles.at(-1)?.[0] : null;
  if (lastTs != null && lastTs < boundary - tfMs && fetchedAt - boundary < 60000) return fetchedAt + 15000;
  return boundary + tfMs + SETTLE_MS + jitterMs(pair, tf, tfMs);
}

// Volume van een ticker in euro: quoteVolume (of baseVolume × koers) × euro per quote-munt.
export function volumeEurOf(ticker, eurPerQuote = 1) {
  if (!ticker) return null;
  const ok = (v) => Number.isFinite(Number(v)) && Number(v) >= 0;
  let qv = ok(ticker.quoteVolume) && ticker.quoteVolume !== null ? Number(ticker.quoteVolume) : null;
  if (qv == null) {
    const px = [ticker.vwap, ticker.last, ticker.close].find((v) => Number.isFinite(Number(v)) && Number(v) > 0 && v !== null);
    if (ok(ticker.baseVolume) && ticker.baseVolume !== null && px != null) qv = Number(ticker.baseVolume) * Number(px);
  }
  return qv == null || !(Number(eurPerQuote) > 0) ? null : qv * Number(eurPerQuote);
}

// Markten die meedoen: actieve spotmarkten in de quote (op een niet-euro-beurs niet de euro zelf).
export function quoteMarkets(markets, quote) {
  return Object.values(markets ?? {}).filter((m) => m && m.quote === quote && m.spot !== false && m.active !== false && (quote === 'EUR' || m.base !== 'EUR'));
}

// De lijst: markten in de quote met een 24u-volume in euro ≥ minVolumeEur, grootste eerst, hooguit max.
// Geeft { pairs, volumes } (volume in euro per coin, voor het dashboard).
export function buildUniverse({ markets, tickers, quote, minVolumeEur = DEFAULT_MIN_VOLUME_EUR, eurPerQuote = 1, max = MAX_AUTO_PAIRS }) {
  const rows = [];
  for (const m of quoteMarkets(markets, quote)) {
    const v = volumeEurOf(tickers?.[m.symbol], eurPerQuote);
    if (v != null && v >= minVolumeEur) rows.push([m.symbol, v]);
  }
  rows.sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  const kept = rows.slice(0, max);
  return { pairs: kept.map((r) => r[0]), volumes: Object.fromEntries(kept.map(([p, v]) => [p, Math.round(v)])), total: rows.length };
}
