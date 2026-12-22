import { marketBlock } from './marketguard.js';
import { marketIndicators } from './indicators.js';
import { computeFeatures, predict, predictRaw, contributions, explain, positionFeatures, FEATURE_INFO, formatFeature, CANDLES_NEEDED, regimeOf, REGIME_LABEL } from './mlmodel.js';
import { askVetoChain, askExitChain, testChain, listModels, writeSummaryChain } from './ai.js';
import { TIMEFRAME_MINUTES, fmtInterval, LIVE_MIN_STAKE_EUR } from './settings.js';
import { cleanSuggestions, currentValues, applySuggestions } from './suggest.js';
import { fetchClosedCandles, fetchPrice, hasTradingKeys, isOrderRefusal, isNetworkError } from './exchange.js';
import { checkEntry } from './risk.js';
import { sample, buffer, exitBias } from './adaptive.js';
import { Bandit } from './bandit.js';
import { analyzeBook, bookProblem } from './orderbook.js';
import { Journal, journalOptionsFromEnv, volRegimeOf, pickIndicators, ruleOf } from './journal.js';
import { MARKET_TF, RISK, LEARN, EXPLORE, explorationOutcome, rewardSummary, onlineCorrection, correctedExpectation, exploreWanted, exploreScore, agentParts, agentForRecipe, allAgentCoins, chooseForRegime, volLoses, assessRisk, riskStake, sizeStake, slippagePct, execSummary, lossStreak } from './agents.js';
import { SAFETY, PUMP, planStopPct, exchangeStopPrice, pumpLevel, stopStatus, compareBalances, issueKey } from './safety.js';
import path from 'node:path';
import { Health, alertMessage } from './health.js';
import { buildUniverse, CANDLE_FETCHES_PER_TICK, REVISIT_MS, UNIVERSE_REFRESH_MS, UNIVERSE_RETRY_MS } from './universe.js';
import { EUR_RATE, venueOf, venueLabel, quoteFor, toVenuePair, liveAllowedOnVenue, venueAccord, checkAccordInput, ACCORD_VENUES, venueCostShift, venueCostPct } from './venue.js';

// Bedragen en koersen in Nederlandse notatie voor meldingen (€ 81,31 / € 0,3455 / −€ 0,36).
const nl = (n, digits, min = digits) => new Intl.NumberFormat('nl-NL', { minimumFractionDigits: min, maximumFractionDigits: digits }).format(n);
const priceDigits = (n) => (Math.abs(n) >= 1000 ? 2 : Math.abs(n) >= 1 ? 4 : 6);
export const fmtEur = (n) => `${n < 0 ? '−' : ''}€ ${nl(Math.abs(n), 2)}`;
export const fmtSigned = (n) => `${n > 0 ? '+' : n < 0 ? '−' : ''}€ ${nl(Math.abs(n), 2)}`;
export const fmtPrice = (n) => `€ ${nl(n, priceDigits(n), 2)}`;
export const fmtPct = (n) => `${n > 0 ? '+' : n < 0 ? '−' : ''}${nl(Math.abs(n), 2)}%`;
const fmtAmount = (n) => nl(n, Math.abs(n) >= 100 ? 2 : Math.abs(n) >= 1 ? 4 : 8, 0);
// Twee uitvoeringen van één verkoop samen (deels uitgevoerde stop-order bij Bitvavo plus de rest).
const combineFills = (a, b) => {
  const amount = (a?.amount ?? 0) + (b?.amount ?? 0);
  return { amount, price: amount > 0 ? ((a?.amount ?? 0) * (a?.price ?? 0) + (b?.amount ?? 0) * (b?.price ?? 0)) / amount : b?.price ?? a?.price,
    costEur: (a?.costEur ?? 0) + (b?.costEur ?? 0), feeEur: (a?.feeEur ?? 0) + (b?.feeEur ?? 0),
    // Beurs in USDT (Bybit): ook de bedragen in de quote-munt optellen (Bitvavo: geen extra velden).
    ...(a?.quote || b?.quote ? { quote: b?.quote ?? a?.quote, eurRate: b?.eurRate ?? a?.eurRate,
      costQuote: (a?.costQuote ?? 0) + (b?.costQuote ?? 0), feeQuote: (a?.feeQuote ?? 0) + (b?.feeQuote ?? 0) } : {}) };
};
const VOL_LABEL = { hoog: 'hoge volatiliteit', normaal: 'normale volatiliteit', laag: 'lage volatiliteit' };

// Eén "tick": loopt alle pairs langs, beheert open posities en beoordeelt nieuwe signalen.
//
// Volgorde per pair:
//   1. Open positie? Dan eerst stop-loss / take-profit / verkoopsignaal. Verkopen gaat
//      NOOIT langs de AI, zodat een AI-fout een stop-loss niet kan blokkeren.
//   2. Geen positie en een koopsignaal? Dan eerst de harde risicoregels, daarna de AI-veto.

// Zoveel live-trades van de AI-trader (met gemiddeld winst) voordat hij live meer dan de kleinste inzet gebruikt.
const LIVE_AGENT_PROVEN = 20;
// #open en #close geven dit terug als er voor die coin al een order loopt (of er al een positie staat).
const BUSY = 'busy';
// AI-trader en strategieën staan allebei uit: dan koopt de bot niets nieuws (bewaken en verkopen gaan door).
export const NO_BUYER_TEXT = 'Koopt niets: de AI-trader en de strategieën staan uit (bewaken en verkopen gaan door)';

// Een order onder het minimum van de beurs. Bitvavo: errorCode 212, "less than the minimum". Bybit (ccxt zet de
// hele JSON in de foutmelding): retCode 170136 "Order quantity lower than the minimum", 170140 "Order value
// exceeded lower limit" / "Transaction amount lower than the minimum"; plus onze eigen controle vooraf in de
// Bybit-broker (err.belowMinimum).
export const belowMinimum = (err) => Boolean(err?.belowMinimum)
  || /errorCode"?\s*:\s*212|less than the minimum|minOrderIn|"retCode"\s*:\s*1701(36|40)\b|quantity lower than the minimum|value exceeded lower limit|amount lower than the minimum/i.test(String(err?.message ?? err ?? ''));

// Kleinste live inzet waarbij de positie bij een daling tot de noodstop (plus fees en wat speling) nog
// minstens het minimum van de beurs waard is, zodat verkopen en de stop-order bij de beurs altijd kunnen.
// minEur: het minimum per order in euro (Bitvavo € 5; Bybit per markt, uit limits van de markt, omgerekend).
export function sellableStake(stopPct, minEur = LIVE_MIN_STAKE_EUR) {
  const stop = Math.min(50, Math.max(0, Number(stopPct) || 10));
  const min = Number(minEur) > 0 ? Number(minEur) : LIVE_MIN_STAKE_EUR;
  return Math.ceil((min * 1.03) / (1 - stop / 100) * 100) / 100;
}

// De beurs weigert de markt zelf (bestaat niet, geschrapt, gepauzeerd): Bitvavo errorCode 205 "market parameter is invalid".
const BAD_PAIR_MS = 6 * 3600000;
export const invalidMarket = (err) => err?.name === "BadSymbol" || err?.constructor?.name === "BadSymbol"
  || /errorCode"?\s*:\s*205\b[^}]*market|market parameter is invalid|does not have market symbol/i.test(String(err?.message ?? err ?? ''));

export class Bot {
  // brokers en stores: { paper, live }. De actieve modus komt uit settings en
  // kan via het dashboard gewisseld worden (zie switchMode).
  constructor({ config, exchange, brokers, stores, settings, secrets, notifier = null, log = console }) {
    this.config = config;
    this.ex = exchange;
    this.brokers = brokers;
    this.stores = stores;
    // Gezondheid: wanneer slaagden de check, de positiecontrole en het contact met Bitvavo (zie health.js).
    this.health = new Health();
    this.settings = settings;
    this.secrets = secrets;
    this.notifier = notifier;
    this.liveBalance = null;
    this.queue = Promise.resolve();
    this.log = log;
    this.lastTickAt = null;
    this.lastError = null;
    this.running = false;
    // Live status voor het dashboard
    this.currentStep = null;
    this.nextTickAt = null;
    this.pairStatus = {};
    this.lastFeatures = {};
    this.thoughts = [];
    this.activity = [];
    // Coins waarvoor nu een koop- of verkooporder loopt: nooit twee orders tegelijk voor dezelfde coin.
    this.ordering = new Set();
    // Omrekenkoers euro per quote-munt van de beurs (Bitvavo: altijd 1; Bybit: USDT/EUR, gezet door de manager).
    this.fx = EUR_RATE;
    this.health.venueName = () => this.venueLabel;
  }

  // ---------- Beurs ----------
  // Bitvavo (euro) of Bybit (USDT, fase 1 alleen paper). Bedragen blijven overal in euro; koersen in de
  // quote-munt van de beurs.
  get venue() {
    return venueOf(this.settings?.exchange);
  }

  get venueLabel() {
    return venueLabel(this.venue);
  }

  // Bybit-website (bybit.com / bybit.eu / bybit.nl), of null op een andere beurs.
  get venueHost() {
    return this.venue === 'bybit' ? this.settings?.bybitHost ?? null : null;
  }

  // Quote-munt van de beurs: EUR op Bitvavo, USDT op bybit.com, USDC op Bybit EU/NL (zie quoteFor).
  get quote() {
    return quoteFor(this.venue, this.venueHost);
  }

  // Coin in de quote van deze beurs en website (SOL/EUR → SOL/USDT of SOL/USDC).
  venuePair(pair) {
    return toVenuePair(pair, this.venue, this.venueHost);
  }

  // BTC als marktcontext voor de AI-trader: BTC/EUR op Bitvavo, BTC/USDT op bybit.com, BTC/USDC op Bybit EU/NL.
  get btcPair() {
    return this.venuePair('BTC/EUR');
  }

  // Euro per quote-munt (synchroon, laatst bekende koers): 1 op Bitvavo, null als hij (nog) onbekend is.
  eurRate() {
    if (this.venue === 'bitvavo') return 1;
    const r = this.fx?.last?.();
    return Number.isFinite(r) && r > 0 ? r : null;
  }

  // Koers in de munt van de beurs: "€ 81,31" op Bitvavo, "95.000,12 USDT" op Bybit.
  fmtQ(n) {
    return this.quote === 'EUR' ? fmtPrice(n) : `${nl(n, priceDigits(n), 2)} ${this.quote}`;
  }

  // Kleinste order op deze markt in de quote-munt van de beurs (bij deze koers). Bitvavo: limits.cost.min van de
  // markt, anders € 5 (zoals altijd). Bybit: het hoogste van limits.cost.min (USDT, anders 5) en limits.amount.min × koers.
  minOrderQuote(pair, price = null) {
    const l = this.ex?.markets?.[pair]?.limits ?? {};
    const cost = Number(l.cost?.min) > 0 ? Number(l.cost.min) : LIVE_MIN_STAKE_EUR;
    if (this.venue === 'bitvavo') return cost;
    const amt = Number(l.amount?.min) > 0 && Number(price) > 0 ? Number(l.amount.min) * Number(price) : 0;
    return Math.max(cost, amt);
  }

  // Zelfde in euro (Bybit: omgerekend met de laatst bekende koers; onbekend: het bedrag zelf, dus voorzichtig hoog).
  minOrderEur(pair, price = null) {
    const q = this.minOrderQuote(pair, price);
    return this.venue === 'bitvavo' ? q : q * (this.eurRate() ?? 1);
  }

  // "€ 5" op Bitvavo, "5 USDT (± € 4,30)" op Bybit.
  #fmtMin(pair, price = null) {
    const q = this.minOrderQuote(pair, price);
    if (this.venue === 'bitvavo') return `€ ${nl(q, 2, 0)}`;
    const r = this.eurRate();
    return `${nl(q, 2, 0)} ${this.quote}${r ? ` (± ${fmtEur(q * r)})` : ''}`;
  }

  // ---------- Live per beurs (centrale check: liveAllowedOnVenue) ----------
  liveAllowed(venue = this.venue) {
    return liveAllowedOnVenue(venue, this.settings);
  }

  // Bybit live op eigen risico: resultaat (na kosten) van alle live trades op deze beurs sinds het akkoord,
  // gesloten + open (open: tegen de laatst bekende koers, na de geschatte verkoopfee). { pnlEur, trades, open }.
  venueRiskLoss(venue = this.venue) {
    const a = venueAccord(venue, this.settings);
    const st = venue === this.venue ? this.stores?.live?.state : null;
    if (!a || !st) return { pnlEur: 0, trades: 0, open: 0 };
    const since = Date.parse(a.at);
    const closed = (st.trades ?? []).filter((t) => Date.parse(t.closedAt) >= since);
    let pnl = closed.reduce((x, t) => x + (t.pnlEur ?? 0), 0);
    const fee = (this.risk.feePct ?? 0) / 100;
    const rate = this.eurRate();
    let open = 0;
    for (const p of Object.values(st.positions ?? {})) {
      if (!p || Date.parse(p.openedAt) < since) continue;
      open++;
      const price = this.livePrices?.[p.pair]?.price ?? this.pairStatus?.[p.pair]?.price;
      if (price != null && rate != null) pnl += p.amount * price * rate * (1 - fee) + (p.stopFill?.costEur ?? 0) - p.costEur;
    }
    return { pnlEur: pnl, trades: closed.length, open };
  }

  // Voor dashboard en dagoverzicht: het akkoord op deze beurs met het resultaat sindsdien (of null).
  venueRiskStatus(venue = this.venue) {
    const a = venueAccord(venue, this.settings);
    if (!a) return null;
    const l = this.venueRiskLoss(venue);
    return { venue, label: venueLabel(venue), maxLossEur: a.maxLossEur, since: a.at, lossEur: +l.pnlEur.toFixed(2), trades: l.trades, open: l.open,
      left: +(a.maxLossEur + l.pnlEur).toFixed(2), stopped: Boolean(a.stoppedAt), stoppedAt: a.stoppedAt ?? null, stopReason: a.stopReason ?? null };
  }

  // Elke check (live, beurs met akkoord): verliesgrens bereikt → akkoord beëindigen (geen nieuwe aankopen), melden;
  // open posities blijven bewaakt en beschermd. Zijn alle live posities dicht, dan terug naar paper.
  #venueLiveWatch() {
    if (this.mode !== 'live' || !ACCORD_VENUES.has(this.venue)) return;
    const a = venueAccord(this.venue, this.settings);
    if (!a) return;
    if (!a.stoppedAt) {
      const { pnlEur, trades } = this.venueRiskLoss();
      if (pnlEur > -a.maxLossEur) return;
      const why = `de verliesgrens van ${fmtEur(a.maxLossEur)} is bereikt (nu ${fmtSigned(pnlEur)} na ${trades} gesloten trade${trades === 1 ? '' : 's'} plus de open posities)`;
      this.settings.stopVenueLive(this.venue, why);
      const open = Object.keys(this.store.state.positions);
      this.#event('warn', null, `Live op ${this.venueLabel} (eigen risico) gestopt: ${why}. Geen nieuwe aankopen; ` +
        (open.length ? `${open.length} open positie(s) worden nog bewaakt en beschermd (${open.join(', ')}); daarna terug naar paper.` : 'terug naar paper.'));
      this.#notify('mode', {
        title: `Live op ${this.venueLabel} gestopt: verliesgrens bereikt`, level: 'warn',
        message: `Live handelen op ${this.venueLabel} op eigen risico is gestopt: ${why}.\n\nJe akkoord is ingetrokken. De bot koopt op ${this.venueLabel} niets meer` +
          (open.length ? `; de open posities (${open.join(', ')}) worden nog gewoon bewaakt en verkocht volgens de regels, daarna gaat hij terug naar paper.` : ' en staat weer op paper.') +
          ` Opnieuw live op ${this.venueLabel} kan alleen met een nieuw akkoord (EIGEN RISICO, nieuwe verliesgrens, wachtwoord).`,
      });
    }
    if (Object.keys(this.store.state.positions).length || this.ordering.size) return;
    this.settings.setMode('paper');
    this.liveBalance = null;
    this.#event('warn', null, `Live op ${this.venueLabel} beëindigd (verliesgrens): geen live posities meer open, terug naar paper.`);
    this.#notify('mode', { title: 'vetobot staat nu op paper', message: `Live op ${this.venueLabel} is beëindigd door de verliesgrens; er worden geen echte orders meer geplaatst.`, level: 'info' });
  }

  // Logt een gebeurtenis én bewaart hem voor het activiteitenlog in het dashboard.
  #event(level, pair, message) {
    const text = pair ? `[${pair}] ${message}` : message;
    (this.log[level] ?? this.log.info).call(this.log, text);
    this.activity.unshift({ at: new Date().toISOString(), level, pair, message });
    this.activity.length = Math.min(this.activity.length, 100);
  }

  // Meldingen gaan op de achtergrond en mogen een check nooit ophouden of laten mislukken.
  #notify(event, payload) {
    if (!this.notifier) return;
    this.notifier.send(event, payload).catch(() => {});
  }

  // Gezondheid nu (voor het dashboard en de bewaking). scheduled: draait de planner van deze bot nog.
  healthStatus({ scheduled = true } = {}) {
    let safety = null;
    try { safety = this.safetyStatus?.() ?? null; } catch { safety = null; }
    const stops = Object.fromEntries((safety?.exchangeStop?.positions ?? []).map((p) => [p.pair, p.status]));
    const live = this.mode === 'live';
    const openPositions = Object.values(this.store.state.positions).map((p) => ({
      pair: p.pair, live, stop: stops[p.pair] ?? null, openedAt: Date.parse(p.openedAt) || 0 }));
    return this.health.assess({
      mode: this.mode, intervalMs: this.checkIntervalMinutes * 60000, watchSeconds: this.risk.watchSeconds,
      running: this.running || Boolean(this.tickQueued), scheduled, halted: this.store.state.halted, openPositions,
      buyBlock: safety?.buyBlock ?? null, uncleanRestart: this.uncleanRestart ?? null,
    });
  }

  // Door de bewaking (manager) elke halve minuut aangeroepen: beoordelen en zo nodig melden.
  // Kritiek over de handelsronde of onbewaakte posities: ook de heartbeat op "fout" (hooguit elke 5 min),
  // zodat een externe monitor (bijv. Healthchecks) het meteen ziet.
  async healthCheck(opts = {}) {
    const r = this.healthStatus(opts);
    for (const a of this.health.alerts(r)) {
      const m = alertMessage(a);
      this.#event(a.kind === 'resolved' ? 'info' : a.problem.level === 'critical' ? 'error' : 'warn', null,
        `${m.title}${a.kind === 'problem' ? `: ${a.problem.detail}` : ''}`);
      await this.#notifyReliable('health', m);
    }
    const hard = r.problems.some((p) => ['loop-hang', 'scheduler', 'positions'].includes(p.key));
    if (hard && this.heartbeatEnabled !== false && Date.now() - (this.healthHeartbeatAt ?? 0) > 5 * 60000) {
      this.healthHeartbeatAt = Date.now();
      this.notifier?.heartbeat(false).catch(() => {});
    }
    return r;
  }

  // Een melding die echt moet aankomen: tot 3 keer proberen. Lukt het niet, dan staat dat op het dashboard.
  async #notifyReliable(event, payload, waits = [5000, 20000]) {
    if (!this.notifier) return false;
    const configured = Boolean(this.notifier.secrets?.get?.('discordWebhook'));
    for (let i = 0; ; i++) {
      let ok = false;
      this.notifier.lastFailure = null;
      try { ok = await this.notifier.send(event, payload); } catch (err) { this.notifier.lastFailure = { at: new Date().toISOString(), error: err.message }; }
      if (ok) { this.health.notifyOk(); return true; }
      if (!configured || !this.notifier.lastFailure) return false; // niet ingesteld of uitgezet: geen fout
      if (i >= waits.length) break;
      await new Promise((r) => setTimeout(r, this.notifyRetryMs ?? waits[i]));
    }
    this.health.notifyFailed(this.notifier.lastFailure?.error ?? 'Discord niet bereikbaar');
    return false;
  }

  #summary(errors) {
    const t = this.tickStats;
    const parts = [`${t.pairs} coin${t.pairs === 1 ? '' : 's'} bekeken`];
    // Alle coins met genoeg volume: de rest had geen nieuwe candle of wacht op zijn beurt (candle-budget).
    if (t.total != null && t.total > t.pairs) parts[0] += ` van ${t.total}${t.waiting ? ` (${t.waiting} wacht${t.waiting === 1 ? '' : 'en'} op hun beurt)` : ''}`;
    if (t.skippedFull) parts.push(`${t.skippedFull} signaal${t.skippedFull === 1 ? '' : 'en'} overgeslagen (alle posities bezet)`);
    if (!t.buySignals && !t.skippedFull) parts.push('geen koopsignaal, AI niet nodig');
    else {
      parts.push(`${t.buySignals} ${t.buySignals === 1 ? 'koopsignaal' : 'koopsignalen'}`);
      if (t.blocked) parts.push(`${t.blocked} geblokkeerd door je limieten`);
      if (t.aiCalls) parts.push(`AI ${t.aiCalls}× gevraagd`);
    }
    if (t.opened) parts.push(`${t.opened} gekocht`);
    if (t.closed) parts.push(`${t.closed} verkocht`);
    if (errors) parts.push(`${errors} fout${errors === 1 ? '' : 'en'}`);
    return parts.join(', ');
  }

  #step(text) {
    this.currentStep = text;
  }

  get mode() {
    return this.settings.mode;
  }

  // ---------- Volgen ----------
  // Een volger koopt en verkoopt mee met de leider (de admin). Strategie, coins, planning en
  // de stop-percentages komen van de leider; bedragen en limieten blijven van de volger zelf.
  get following() {
    return Boolean(this.leader && this.leader !== this && this.settings.follow?.enabled);
  }

  get pairs() {
    // Alle coins met genoeg volume: de zelf samengestelde lijst (nog niet geladen of mislukt: je eigen lijst).
    if (!this.following) return this.allCoins ? this.autoCoins?.pairs ?? this.settings.pairs : this.settings.pairs;
    // Volgen op een andere beurs: dezelfde coins, met de quote van je eigen beurs (SOL/EUR → SOL/USDT).
    return this.leader.venue === this.venue && (this.leader.quote ?? this.quote) === this.quote ? this.leader.pairs : [...new Set(this.leader.pairs.map((p) => this.venuePair(p)))];
  }

  get timeframe() {
    return this.following ? this.leader.timeframe : this.settings.timeframe;
  }

  // ---------- Alle coins met genoeg volume (zie universe.js) ----------
  // Aan als de gebruiker het koos (een volger: als de leider het gebruikt, want dan volgt hij diens lijst).
  get allCoins() {
    if (this.following) return Boolean(this.leader?.allCoins);
    return this.settings.coins?.mode === 'all';
  }

  // Stelt de lijst samen uit alle tickers van de beurs (één verzoek, hooguit eens per uur gedeeld door alle
  // gebruikers; hier ook per bot een uur bewaard, zodat een andere drempel geen nieuw verzoek kost).
  async #refreshCoins() {
    if (this.following || !this.allCoins) return;
    const sel = this.settings.coins;
    const scope = `${this.venue}|${this.venueHost ?? ''}|${this.quote}`;
    const now = Date.now();
    const u = this.autoCoins;
    if (u && u.scope === scope && u.minVolumeEur === sel.minVolumeEur && now < u.nextAt) return;
    try {
      let t = this.allTickers;
      if (!t?.tickers || t.scope !== scope || now - t.at >= UNIVERSE_REFRESH_MS) {
        if (t?.scope === scope && t.failedAt && now - t.failedAt < UNIVERSE_RETRY_MS) throw new Error(t.error);
        try {
          await this.ex.loadMarkets?.();
          const tickers = typeof this.ex.fetchAllTickers === 'function' ? await this.ex.fetchAllTickers() : await this.ex.fetchTickers();
          t = this.allTickers = { scope, at: now, tickers };
        } catch (err) {
          this.allTickers = { ...(t?.scope === scope ? t : {}), scope, failedAt: now, error: err.message };
          throw err;
        }
      }
      const rate = this.quote === 'EUR' ? 1 : await this.fx?.eurPerQuote?.();
      if (!(rate > 0)) throw new Error(`geen ${this.quote}/EUR-koers om het volume in euro te rekenen`);
      const r = buildUniverse({ markets: this.ex.markets, tickers: t.tickers, quote: this.quote, minVolumeEur: sel.minVolumeEur, eurPerQuote: rate });
      const prev = u?.scope === scope && !u.fallback ? u.pairs.length : null;
      this.autoCoins = { scope, minVolumeEur: sel.minVolumeEur, pairs: r.pairs, volumes: r.volumes, total: r.total, at: new Date(t.at).toISOString(),
        nextAt: t.at + UNIVERSE_REFRESH_MS, error: null };
      if (prev !== r.pairs.length) {
        this.#event('info', null, `Alle coins met genoeg volume: ${r.pairs.length} coin${r.pairs.length === 1 ? '' : 's'} op ${this.venueLabel} met minstens ${fmtEur(sel.minVolumeEur)} handel per dag doen mee.`);
      }
    } catch (err) {
      const keep = u && u.scope === scope ? u : null;
      this.autoCoins = { ...(keep ?? { scope, pairs: this.settings.pairs, volumes: {}, total: null, at: null, fallback: true }),
        minVolumeEur: sel.minVolumeEur, nextAt: now + UNIVERSE_RETRY_MS, error: String(err?.message ?? err).slice(0, 200) };
      this.#event('warn', null, `Lijst "alle coins met genoeg volume" bijwerken mislukt: ${err.message}. ${keep && !keep.fallback ? 'De vorige lijst blijft gelden' : 'Zolang gebruik ik je eigen lijst'}; over 10 minuten opnieuw.`);
    }
  }

  // Voor het dashboard: hoeveel en welke coins nu meedoen.
  coinsStatus() {
    const sel = this.settings.coins;
    const u = this.allCoins && !this.following ? this.autoCoins : null;
    const positions = Object.keys(this.store.state.positions);
    const list = this.pairs;
    return { mode: sel.mode, minVolumeEur: sel.minVolumeEur, active: this.allCoins, following: this.following,
      count: list.length, pairs: list.map((p) => ({ pair: p, volumeEur: u?.volumes?.[p] ?? null })),
      // Posities op coins die niet (meer) in de lijst staan: die worden ook bewaakt.
      extraPositions: positions.filter((p) => !list.includes(p)),
      at: u?.at ?? null, nextAt: u?.nextAt ? new Date(u.nextAt).toISOString() : null, error: u?.error ?? null, fallback: Boolean(u?.fallback) };
  }

  setCoins(values) {
    return this.#exclusive(async () => {
      const before = this.settings.coins;
      this.settings.setCoins(values ?? {});
      const sel = this.settings.coins;
      if (before.mode === sel.mode && before.minVolumeEur === sel.minVolumeEur) return sel;
      // Opnieuw samenstellen bij de volgende check (uit de bewaarde tickers: geen nieuw verzoek binnen het uur).
      if (this.autoCoins) this.autoCoins = { ...this.autoCoins, nextAt: 0 };
      this.coinServed = {};
      this.#event('info', null, sel.mode === 'all'
        ? `Coins: alle coins met genoeg volume (minstens ${fmtEur(sel.minVolumeEur)} per dag). De lijst wordt bij de volgende check samengesteld.`
        : `Coins: je eigen lijst (${this.settings.pairs.join(', ')}).`);
      return sel;
    });
  }

  // Gesloten candles. Alle coins: uit de gedeelde cache die pas na een nieuwe candle opnieuw vraagt (zie universe.js);
  // eigen lijst: precies zoals altijd.
  #closed(pair, tf, limit = CANDLES_NEEDED) {
    if (this.allCoins && typeof this.ex.fetchClosedOHLCV === 'function') return this.ex.fetchClosedOHLCV(pair, tf, limit);
    return fetchClosedCandles(this.ex, pair, tf, limit);
  }

  get checkIntervalMinutes() {
    return this.following ? this.leader.checkIntervalMinutes : this.settings.checkIntervalMinutes;
  }

  // Risico-instellingen uit het dashboard, aangevuld met vaste waarden (fee) uit de config.
  get risk() {
    const own = { ...this.config.risk, ...this.settings.risk };
    if (!this.following) return own;
    const l = this.leader.risk;
    return { ...own, stopLossPct: l.stopLossPct, takeProfitPct: l.takeProfitPct, trailingStopPct: l.trailingStopPct,
      atrStopMult: l.atrStopMult, cooldownMinutes: l.cooldownMinutes,
      // De winstgrens bij een uitschieter zoals bij de leider, zodat volgers op hetzelfde moment winst vastzetten.
      pumpTriggerPct: l.pumpTriggerPct, pumpGivebackPct: l.pumpGivebackPct, pumpMinGapPct: l.pumpMinGapPct };
  }

  get strategy() {
    return this.following ? this.leader.strategy : { ...this.config.strategy, ...this.settings.strategy };
  }

  // Een trade van de leider meedoen. Eigen limieten (aantal trades, daglimiet, budget, saldo)
  // gelden gewoon; de AI wordt niet opnieuw gevraagd, die heeft de leider al gevraagd.
  mirror(type, { pair: leaderPair, reason, indicators }) {
    return this.#exclusive(async () => {
      if (!this.following) return;
      // De leider op een andere beurs: dezelfde coin met de quote van je eigen beurs.
      const pair = this.leader?.venue && (this.leader.venue !== this.venue || (this.leader.quote ?? this.quote) !== this.quote) ? this.venuePair(leaderPair) : leaderPair;
      const pos = this.store.state.positions[pair];
      try {
        if (type === 'open' && !pos) {
          const blocked = this.#buyBlockText() ?? checkEntry(this.store, { risk: this.entryRisk() }, this.broker.mode, this.ex, this.liveBalance,
            { pair, openPnlEur: this.openPositionsValue().pnlEur, venueLabel: this.venueLabel });
          if (blocked) {
            this.store.addDecision({ pair, signal: 'buy', outcome: 'blocked', reason: `Volgen: ${blocked}`, indicators });
            await this.#journalDecision(pair, { outcome: 'rejected', stage: 'risicoregels', reason: `Volgen: ${blocked}`, indicators, features: null });
            this.#event('warn', pair, `Trade van ${this.leader.username ?? 'de leider'} niet gevolgd: ${blocked}`);
          } else {
            const opened = await this.#open(pair, `Gevolgd: ${reason}`, indicators);
            const p = opened !== false && opened !== BUSY ? this.store.state.positions[pair] : null;
            if (p) {
              p.followed = true;
              const id = await this.#journalDecision(pair, { outcome: 'accepted', stage: 'approved', reason: `Gevolgd: ${reason}`, indicators, features: null, tradeRef: `${this.broker.mode}:${pair}:${p.openedAt}` });
              if (id != null) p.journalId = id;
            } else if (opened === false) {
              await this.#journalDecision(pair, { outcome: 'rejected', stage: 'not-filled', reason: `Gevolgd: ${reason}`, indicators, features: null });
            }
          }
        } else if (type === 'close' && pos?.followed) {
          await this.#close(pair, `Gevolgd: ${reason}`);
          if (this.pairStatus[pair]) this.pairStatus[pair].inPosition = false;
        }
      } catch (err) {
        this.#event('error', pair, `Volgen mislukt: ${err.message}`);
        this.#notify('errors', { title: `Volgen mislukt voor ${pair}`, message: err.message, level: 'error' });
      } finally {
        this.#step(null);
        this.store.save();
      }
    });
  }

  // Op welke candle per coin het laatste koopsignaal al beoordeeld is. Staat in het state-bestand
  // van de huidige modus, zodat een herstart geen dubbele aankoop op hetzelfde signaal geeft.
  get seenSignals() {
    this.store.state.seenSignals ??= {};
    return this.store.state.seenSignals;
  }

  get broker() {
    return this.brokers[this.mode];
  }

  get store() {
    return this.stores[this.mode];
  }

  // Zelflerend kiezen tussen strategieën: één geheugen voor paper én live, zodat wat hij in
  // paper leerde ook live meetelt.
  get bandit() {
    if (!this._bandit) {
      const dir = this.stores.paper?.file ? path.dirname(this.stores.paper.file) : null;
      this._bandit = new Bandit(dir ? path.join(dir, `bandit${this.#venueSuffix()}.json`) : null);
    }
    return this._bandit;
  }

  // Leerdagboek (learning.db in de map van de gebruiker), pas geopend bij het eerste gebruik.
  get journal() {
    if (this._journal === undefined) {
      const dir = this.stores.paper?.file ? path.dirname(this.stores.paper.file) : null;
      this._journal = new Journal(dir ? path.join(dir, `learning${this.#venueSuffix()}.db`) : null, { ...journalOptionsFromEnv(), ...(this.config.journal ?? {}), log: this.log });
    }
    return this._journal;
  }

  set journal(j) {
    this._journal = j;
  }

  // Eigen bestanden per beurs (bandit, leerdagboek): Bitvavo houdt de oude namen, Bybit krijgt "-bybit".
  #venueSuffix() {
    return this.venue === 'bitvavo' ? '' : `-${this.venue}`;
  }

  // Wat het dagboek leerde, standaard voor de huidige modus.
  learningStats(opts = {}) {
    try {
      return this.journal.stats({ mode: this.mode, ...opts });
    } catch (err) {
      this.#journalError(err);
      return { enabled: false, horizons: [], counts: { decisions: 0, accepted: 0, rejected: 0, labeled: 0, pending: 0, trades: 0 },
        outcomes: { good: 0, bad: 0, correctRejections: 0, missedOpportunities: 0, wrongRejections: 0 }, byAi: [], byPair: [], byRegime: [], byStage: [], recent: [] };
    }
  }

  // Het dagboek is een extraatje: een fout daarin (db op slot, schijf vol) mag kopen en verkopen nooit raken.
  #journalError(err) {
    if (Date.now() - (this.journalErrAt ?? 0) < 60000) return;
    this.journalErrAt = Date.now();
    try { this.log.warn?.(`Leerdagboek: ${err?.message ?? err}`); } catch { /* niets */ }
  }

  // Eén beslissing in het dagboek. d: { outcome, stage, reason, indicators, features, ai, rule, price, book, volRegime, regime, timeframe, kind, tradeRef }.
  // Alleen wat er nu bekend is; de koers daarna komt later in de labels. Geeft het id, of null.
  async #journalDecision(pair, d) {
    try {
      const j = this.journal;
      if (!j?.enabled) return null;
      const ind = d.indicators ?? null;
      const g = ind?.agent ?? null;
      const arm = ind?.mlArm ?? null;
      const lf = this.lastFeatures[pair];
      const features = d.features !== undefined ? d.features : lf && Date.now() - lf.at < 30 * 60000 ? lf.features : null;
      let price = d.price ?? d.book?.mid ?? null;
      if (!(price > 0)) price = (await fetchPrice(this.ex, pair).catch(() => null)) ?? ind?.close ?? null;
      return j.record({
        mode: this.mode, pair, price, outcome: d.outcome, stage: d.stage, reason: d.reason,
        timeframe: d.timeframe ?? g?.timeframe ?? arm?.timeframe ?? this.timeframe,
        kind: d.kind ?? (g?.explore ? 'explore' : g ? 'agent' : arm ? 'arm' : 'rules'),
        features, indicators: pickIndicators(ind, features), book: ind?.book ?? null, ai: d.ai ?? null,
        rule: d.rule ?? ruleOf(ind, d.signalReason ?? null),
        recipe: g?.recipe ?? arm?.key ?? null,
        modelVersion: g?.version ?? (arm ? this.activeArms().find((a) => a.key === arm.key)?.model?.meta?.trainedAt : this.getModel?.()?.meta?.trainedAt) ?? null,
        expectedPct: g ? (g.adjustedPct ?? g.expectedPct) : (arm?.estimatePct ?? null),
        regime: d.regime ?? g?.marketRegime ?? ind?.mlRegime ?? null,
        volRegime: d.volRegime ?? g?.volRegime ?? null,
        tradeRef: d.tradeRef ?? null,
      });
    } catch (err) {
      this.#journalError(err);
      return null;
    }
  }

  #journalTrade(t) {
    try {
      if (this.journal?.enabled) this.journal.recordTrade(t);
    } catch (err) {
      this.#journalError(err);
    }
  }

  // Labels uitrekenen voor beslissingen waarvan een horizon voorbij is: hooguit elke 5 minuten,
  // hooguit 50 per keer, met 5m-candles uit de gedeelde marktdata.
  async #settleJournal() {
    try {
      if (Date.now() - (this.journalSettledAt ?? 0) < 5 * 60000) return;
      this.journalSettledAt = Date.now();
      const j = this.journal;
      if (!j?.enabled) return;
      const r = this.risk;
      await j.settle((pair, since, limit) => this.ex.fetchOHLCV(pair, '5m', since, limit),
        { costPct: (r.feePct ?? 0.25) * 2 + 2 * (r.slippagePct ?? 0), limit: 50 });
    } catch (err) {
      this.#journalError(err);
    }
  }

  // Bevestigde strategieën van de trainer (elke candle-tijd), met hun eigen model.
  activeArms() {
    return (this.getArms?.() ?? []).filter((a) => a.model);
  }

  // Schaduwtrades afrekenen tegen de huidige prijzen.
  async #settleShadows() {
    if (!this.bandit.openShadows()) return;
    const pairs = [...new Set(this.bandit.state.shadows.map((x) => x.pair))];
    const prices = {};
    for (const p of pairs) {
      try { prices[p] = (await this.ex.fetchTicker(p))?.last; } catch { /* volgende keer */ }
    }
    const cost = (this.risk.feePct ?? 0.25) * 2;
    for (const d of this.bandit.settleShadows(prices, cost)) {
      try { this.onFeedback?.({ kind: 'arm', key: d.key, pct: d.pct, shadow: true }); } catch { /* extraatje */ }
      const est = this.bandit.estimate(d.key).mean;
      this.think(`Schaduwtrade afgelopen (${d.why}): strategie ${d.key.replace(/\|/g, ' · ')} had bij ${d.pair} ` +
        `${d.pct >= 0 ? '+' : ''}${d.pct.toFixed(2).replace('.', ',')}% gehaald. Niet echt gedaan, maar ik leer er wel van: ` +
        `mijn verwachting voor deze strategie is nu ${est >= 0 ? '+' : ''}${est.toFixed(2).replace('.', ',')}% per trade.`, d.pair, d.pct > 0 ? 'result' : 'warn');
    }
  }

  // Na elke check waarin de AI-trader keek maar niet kocht: één samenvatting.
  #agentSummary() {
    const notes = this.agentNotes ?? [];
    this.agentNotes = [];
    if (!notes.length) return;
    const best = notes.sort((a, b) => b.q - a.q)[0];
    const f = (v) => `${v >= 0 ? '+' : ''}${v.toFixed(2).replace('.', ',')}%`;
    this.think(`Ik heb ${notes.length} coin${notes.length === 1 ? '' : 's'} bekeken op ${best.tf}: nergens verwacht ik genoeg. ` +
      `Beste kans: ${best.pair} met ${f(best.q)} na kosten (ik koop vanaf ${f(best.thr)}).`, null, 'info');
  }

  // Eens per uur één regel in het activiteitenlog (en de containerlog): wat de AI-trader beoordeelde en
  // waarom hij (niet) kocht. Zo is een stille periode altijd terug te lezen, ook na een herstart.
  agentHourlyLog(now = Date.now()) {
    if (!this.strategy.agentMode || this.following) return null;
    this.agentHourAt ??= now;
    if (now - this.agentHourAt < 3600000) return null;
    const since = this.agentHourAt;
    this.agentHourAt = now;
    const rows = (this.agentWhy ?? []).filter((r) => r.at >= since && r.at <= now);
    const mins = Math.round((now - since) / 60000);
    if (!rows.length) {
      const text = `AI-trader afgelopen ${mins} min: geen enkele candle beoordeeld`;
      this.#event('warn', null, text);
      return text;
    }
    const LABEL = { 'wil kopen': 'wilde kopen', drempel: 'onder de koopdrempel', coin: 'coin niet gekozen', toelating: 'mocht niet (toelating)',
      volatiliteit: 'volatiliteit', risico: 'Risk Agent', verliesreeks: 'pauze na verliesreeks', 'dure uitvoering': 'orders te duur' };
    const counts = {};
    for (const r of rows) counts[r.kind] = (counts[r.kind] ?? 0) + 1;
    const f = (v) => `${v >= 0 ? '+' : ''}${Number(v).toFixed(2).replace('.', ',')}%`;
    const best = rows.filter((r) => Number.isFinite(r.q)).reduce((a, r) => (a == null || r.q > a.q ? r : a), null);
    const text = `AI-trader afgelopen ${mins} min: ${rows.length} candle${rows.length === 1 ? '' : 's'} beoordeeld, ` +
      Object.entries(counts).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${n}× ${LABEL[k] ?? k}`).join(', ') +
      (best ? ` (hoogste verwachting ${f(best.q)}${Number.isFinite(best.thr) ? `, drempel ${f(best.thr)}` : ''})` : '');
    this.#event('info', null, text);
    return text;
  }

  // Na elke check waarin de strategieën gekeken hebben: één samenvatting (waarom wel/geen koop).
  #armSummary() {
    const notes = this.armNotes ?? [];
    this.armNotes = [];
    if (!notes.length) return;
    const want = notes.filter((n) => n.willing > 0);
    if (want.length) return; // die vertellen zelf al wat ze doen
    const closest = notes.filter((n) => n.best).sort((a, b) => (b.best.prob - b.best.min) - (a.best.prob - a.best.min))[0];
    this.think(`Ik heb ${notes.length} coin${notes.length === 1 ? '' : 's'} bekeken met ${this.activeArms().length} strateg${this.activeArms().length === 1 ? 'ie' : 'ieën'}: ` +
      'geen enkele ziet nu genoeg kans.' + (closest ? ` Dichtstbij: ${closest.pair} met ${closest.best.prob.toFixed(0)}% (nodig: ${closest.best.min.toFixed(0)}%).` : '') +
      ` Open schaduwtrades: ${this.bandit.openShadows()}.`, null, 'info');
  }

  // Het model "praat": korte zinnen over wat de bot met het model doet en waarom (dashboard).
  think(text, pair = null, kind = 'info') {
    this.thoughts = [...this.thoughts, { at: new Date().toISOString(), text, pair, kind }].slice(-60);
  }

  static whyText(why, n = 3) {
    return (why ?? []).slice(0, n).map((w) => `${w.label} ${w.text} (${w.effect > 0 ? '+' : ''}${Math.round(w.effect)})`).join(', ');
  }

  // Overzicht voor het dashboard.
  banditSummary() {
    const arms = this.activeArms();
    return {
      on: Boolean(this.strategy.mlBandit), arms: arms.length,
      rows: this.bandit.summary(arms.map((a) => a.key)).map((r) => {
        const a = arms.find((x) => x.key === r.key);
        return a ? { ...r, stage: a.stage ?? 'bevestigd', timeframe: a.timeframe, targetPct: a.targetPct, stopPct: a.stopPct, holdMinutes: a.holdMinutes } : r;
      }),
    };
  }

  // Opslaan direct na een order; een fout hierbij mag de afhandeling van de order niet afbreken.
  #saveNow(pair) {
    try {
      this.store.save();
    } catch (err) {
      this.#event('error', pair, `Opslaan na de order mislukt: ${err.message}`);
    }
  }

  // Zorgt dat een check, een handmatige verkoop en een modus-wissel nooit tegelijk lopen.
  #exclusive(fn) {
    const run = this.queue.then(fn);
    this.queue = run.catch(() => {});
    return run;
  }

  // Alle actieve spotmarkten in de quote van de beurs (Bitvavo: EUR, Bybit: USDT, Bybit EU/NL: USDC) met 24-uursvolume,
  // gecachet voor 10 minuten. Het volume staat in euro (op Bybit omgerekend), de koers in de quote-munt.
  async listMarkets() {
    if (this.marketCache && Date.now() - this.marketCache.at < 10 * 60 * 1000) return this.marketCache.list;
    await this.ex.loadMarkets();
    const quote = this.quote;
    // Niet-euro-quote (Bybit): de euro zelf (EUR/USDT, EUR/USDC) is geen coin om te handelen.
    const eur = Object.values(this.ex.markets).filter((m) => m.quote === quote && m.spot && m.active !== false && (quote === 'EUR' || m.base !== 'EUR'));
    const rate = quote === 'EUR' ? 1 : (await this.fx?.eurPerQuote?.().catch(() => null)) ?? this.eurRate();
    let tickers = {};
    try {
      tickers = await this.ex.fetchTickers(eur.map((m) => m.symbol));
    } catch {
      // Zonder tickers tonen we de markten nog steeds, alleen zonder volume.
    }
    const list = eur
      .map((m) => ({
        pair: m.symbol,
        base: m.base,
        price: tickers[m.symbol]?.last ?? null,
        volumeEur: quote === 'EUR' ? tickers[m.symbol]?.quoteVolume ?? null
          : tickers[m.symbol]?.quoteVolume != null && rate ? tickers[m.symbol].quoteVolume * rate : null,
        change24h: tickers[m.symbol]?.percentage ?? null,
        ...(quote === 'EUR' ? {} : { quote }),
      }))
      .sort((a, b) => (b.volumeEur ?? 0) - (a.volumeEur ?? 0));
    this.marketCache = { at: Date.now(), list };
    return list;
  }

  // Verzamelt de cijfers van de afgelopen 24 uur, laat de AI er een korte analyse bij
  // schrijven en verstuurt het naar Discord. Een AI-fout houdt het overzicht niet tegen.
  async dailySummary() {
    const since = Date.now() - 24 * 3600 * 1000;
    const s = this.store.state;
    const trades = s.trades.filter((t) => new Date(t.closedAt).getTime() >= since);
    const decisions = s.decisions.filter((d) => new Date(d.at).getTime() >= since);
    const pnl = trades.reduce((a, t) => a + t.pnlEur, 0);
    const wins = trades.filter((t) => t.pnlEur > 0).length;
    const positions = Object.values(s.positions).map((p) => {
      const price = this.pairStatus[p.pair]?.price ?? null;
      return { pair: p.pair, entryPrice: p.entryPrice, price, changePct: price ? ((price - p.entryPrice) / p.entryPrice) * 100 : null };
    });
    const count = (o) => decisions.filter((d) => d.outcome === o).length;
    // Echt gekocht (niet alleen goedgekeurd), en waarom kopen mislukte.
    const opened = [...s.trades, ...Object.values(s.positions)].filter((t) => Date.parse(t.openedAt) >= since).length;
    const fails = (s.buyFails ?? []).filter((f) => Date.parse(f.at) >= since);
    const failWhy = Object.entries(fails.reduce((m, f) => ({ ...m, [f.why]: (m[f.why] ?? 0) + 1 }), {}))
      .sort((x, y) => y[1] - x[1]).slice(0, 3);
    const agent = this.strategy.agentMode && !this.following ? this.getAgent?.() : null;
    const data = {
      mode: this.mode,
      periode: 'afgelopen 24 uur',
      saldo: this.mode === 'live' ? this.liveBalance : { paperEur: s.balanceEur, startEur: s.startBalanceEur },
      trades: trades.map((t) => ({ pair: t.pair, pnlEur: +t.pnlEur.toFixed(2), pnlPct: +t.pnlPct.toFixed(2), exit: t.exitReason,
        ...(t.agent ? { recept: t.agent.recipe, marktfase: t.agent.marketRegime } : {}) })),
      resultaatEur: +pnl.toFixed(2),
      openPosities: positions.map((p) => ({ ...p, changePct: p.changePct == null ? null : +p.changePct.toFixed(2) })),
      signalen: { totaal: decisions.length, goedgekeurd: count('approved'), afgewezenDoorAi: count('vetoed'), geblokkeerd: count('blocked'),
        echtGekocht: opened, kopenMislukt: fails.length, redenKopenMislukt: failWhy.map(([why, n]) => `${n}× ${why}`) },
      aiRedenenAfwijzing: decisions.filter((d) => d.outcome === 'vetoed').slice(0, 5).map((d) => `${d.pair}: ${d.reason}`),
      // Alle coins met genoeg volume: alleen de 30 grootste (anders wordt de vraag aan de AI te lang).
      markt: (this.allCoins ? this.pairs.slice(0, 30) : this.pairs).map((p) => {
        const ps = this.pairStatus[p] ?? {};
        return { pair: p, price: ps.price ?? null, trend: ps.trend ?? null, rsi: ps.rsi != null ? +ps.rsi.toFixed(1) : null,
          change24Candles: ps.change24 != null ? +ps.change24.toFixed(2) : null };
      }),
      instellingen: agent
        ? { inzetEur: this.risk.stakeEur, maxOpenTrades: this.risk.maxOpenTrades, daglimietEur: this.risk.maxDailyLossEur, aiControleur: Number(this.strategy.agentVeto ?? 1) === 1 }
        : { ...this.risk, ...this.strategy, timeframe: this.timeframe, checkIntervalMin: this.checkIntervalMinutes },
      aiTrader: agent ? this.#summaryAgent(agent, since) : null,
    };

    let analysis = null;
    let aiError = null;
    let suggestions = [];
    let rationale = null;
    let model = null;
    try {
      const res = await writeSummaryChain(this.aiChain(), data);
      analysis = res?.analysis ?? null;
      model = res?.model ?? null;
      // Met de AI-trader aan nooit voorstellen: die test zijn eigen instellingen.
      suggestions = agent ? [] : cleanSuggestions(res?.suggestions, currentValues(this));
      rationale = suggestions.length ? res?.rationale ?? null : null;
    } catch (err) {
      aiError = err.message;
    }

    const eur = fmtSigned;
    const summary = {
      at: new Date().toISOString(),
      mode: this.mode,
      trades: trades.length,
      wins,
      pnlEur: pnl,
      signals: data.signalen,
      openPositions: positions,
      analysis,
      model,
      aiTrader: Boolean(agent),
      aiError,
      suggestions,
      rationale,
      appliedAt: null,
    };
    s.lastSummary = summary;
    this.store.save();

    const fields = [
      { name: 'Resultaat 24u', value: `${eur(pnl)} uit ${trades.length} trade${trades.length === 1 ? '' : 's'}` },
      { name: 'Winrate', value: trades.length ? `${Math.round((wins / trades.length) * 100)}%` : '–' },
      { name: 'Signalen', value: `${data.signalen.totaal} (✓ ${data.signalen.goedgekeurd} · ✗ ${data.signalen.afgewezenDoorAi} · ⏸ ${data.signalen.geblokkeerd}) · gekocht ${opened}` },
      {
        name: 'Saldo',
        value: this.mode === 'live'
          ? (this.liveBalance ? `${fmtEur(this.liveBalance.eurFree)} vrij` : 'onbekend')
          : `${fmtEur(s.balanceEur)} (paper)`,
      },
    ];
    if (fails.length) {
      fields.push({ name: `Kopen mislukt (${fails.length}×)`, value: failWhy.map(([why, n]) => `${n}× ${why}`).join('\n').slice(0, 1000), inline: false });
    }
    if (positions.length) {
      fields.push({
        name: 'Open posities',
        value: positions.map((p) => `${p.pair} ${p.changePct == null ? '' : fmtPct(p.changePct)}`).join('\n'),
        inline: false,
      });
    }
    if (suggestions.length) {
      fields.push({
        name: 'Voorstel van de AI (niet getest)',
        value: suggestions.map((x) => `${x.label}: ${x.from} → **${x.to}**`).join('\n') +
          (rationale ? `\n_${rationale}_` : '') + '\nDit is een idee van de AI, niet getest op koersen. Overnemen kan op het dashboard.',
        inline: false,
      });
    }
    if (model) fields.push({ name: 'Geschreven door', value: model, inline: false });
    const message = analysis ?? (aiError ? `Geen AI-analyse: ${aiError}` : 'Geen AI ingesteld, dus alleen de cijfers.');
    this.#event('info', null, `Dagoverzicht gemaakt${analysis ? ' met AI-analyse' : ''}`);
    await this.notifier?.send('dailySummary', { title: `Dagoverzicht · ${eur(pnl)}`, message, level: pnl >= 0 ? 'ok' : 'warn', fields });
    return summary;
  }

  // Wat de AI-trader en zijn team de afgelopen 24 uur deden, voor het dagoverzicht.
  #summaryAgent(agent, since) {
    const s = this.store.state;
    const team = this.agentTeam();
    const dayDecisions = s.decisions.filter((d) => new Date(d.at).getTime() >= since);
    const regimes = Object.fromEntries(Object.entries(agent.regimes ?? {}).map(([k, p]) => [k,
      { recept: p.key ?? 'niet handelen', waarom: p.why, voordeelBovenMarktPct: p.edge != null ? +p.edge.toFixed(3) : null, trades: p.trades ?? 0 }]));
    const marktNu = {};
    for (const r of Object.values(team.market)) if (r) marktNu[r] = (marktNu[r] ?? 0) + 1;
    const STAGE = { getest: 'getest: haalde de backtests (dit is GEEN testfase)', bewezen: 'bewezen: haalt alle eisen voor live',
      oefenen: 'oefenen: alleen in paper', geblokkeerd: 'te riskant: handelt niet' };
    const { approved, risky } = this.settings.agentLive;
    const liveRecepten = this.mode !== 'live' ? 'n.v.t. (paper)' : [
      ...approved.map((k) => ({ recept: k, hoe: 'door de eigenaar live toegestaan' })),
      ...Object.entries(risky ?? {}).map(([k, r]) => ({ recept: k, hoe: 'live op eigen risico van de eigenaar', verliesgrensEur: r.maxLossEur,
        resultaatSindsdienEur: +this.agentRiskyLoss(k).pnlEur.toFixed(2) })),
    ];
    return {
      uitleg: 'In live handelt de AI-trader echt met de recepten in liveRecepten. "status" is de beoordeling van het hoofdrecept, geen testfase.',
      status: STAGE[agent.stage] ?? agent.stage, liveRecepten,
      recept: agent.recipeKey ?? null, candleTijd: agent.timeframe, coins: agent.coins ?? [],
      live: agent.live ?? null, receptPerMarktfase: regimes, coinsPerMarktfaseNu: marktNu,
      tegengehoudenDoorRiskAgent: Object.values(this.agentReason ?? {}).filter((r) => /^Risk Agent/.test(r ?? '')).length,
      verliezenOpRij: team.risk.lossStreak,
      uitvoering: team.execution,
      aankopenAiTrader: dayDecisions.filter((d) => d.indicators?.agent && d.outcome === 'approved').length,
    };
  }

  // Neemt (een deel van) het voorstel uit het laatste dagoverzicht over.
  async applySummarySuggestions(keys) {
    const sum = this.store.state.lastSummary;
    if (!sum?.suggestions?.length) throw new Error('Er is geen voorstel om over te nemen');
    // Opnieuw vergelijken met nu: tussendoor kan er al iets zijn aangepast.
    const fresh = cleanSuggestions(Object.fromEntries(sum.suggestions.map((x) => [x.key, x.to])), currentValues(this));
    if (!fresh.length) throw new Error('Deze instellingen staan al zo');
    const applied = await applySuggestions(this, fresh, keys);
    sum.appliedAt = new Date().toISOString();
    sum.appliedKeys = applied.map((x) => x.key);
    this.store.save();
    this.#event('info', null, `AI-voorstel overgenomen: ${applied.map((x) => `${x.label} ${x.from} → ${x.to}`).join(', ')}`);
    return applied;
  }

  // De AI-volgorde: model 1 plus maximaal 4 back-ups, elk met zijn key. Zonder eigen key
  // gebruikt een model de key van een eerder model met dezelfde provider (en base-URL).
  // Staat model 1 op "geen AI", dan is de AI helemaal uit.
  aiChain() {
    const base = { ...this.config.ai, ...this.settings.ai };
    const entries = [{ provider: base.provider, model: base.model, baseUrl: base.baseUrl }, ...(this.settings.ai.fallbacks ?? [])];
    if (entries[0].provider === 'none') return [];
    const keyOf = (i) => this.secrets?.get(i === 0 ? 'aiApiKey' : `aiApiKey${i + 1}`) || '';
    const same = (a, b) => a.provider === b.provider && (a.provider === 'gemini' || a.baseUrl === b.baseUrl);
    return entries.map((e, i) => {
      let apiKey = keyOf(i);
      let keyFrom = apiKey ? i + 1 : null;
      for (let j = 0; !apiKey && j < i; j++) {
        if (same(entries[j], e) && keyOf(j)) {
          apiKey = keyOf(j);
          keyFrom = j + 1;
        }
      }
      return { timeoutMs: base.timeoutMs, failMode: base.failMode, ...e, apiKey, keyFrom, slot: i + 1 };
    });
  }

  // Haalt de modellen op zonder dat je eerst hoeft op te slaan. De key is de nieuw
  // ingevulde key, anders die van het opgeslagen model, anders een key van een model
  // met dezelfde provider.
  async listAiModels({ provider, baseUrl, fromSlot, newKey } = {}) {
    if (!['gemini', 'openai'].includes(provider)) throw new Error('Kies eerst een provider');
    const url = String(baseUrl || 'https://api.groq.com/openai/v1').trim();
    const chain = this.aiChain();
    const same = (c) => c.provider === provider && (provider === 'gemini' || c.baseUrl === url);
    const saved = chain.find((c) => c.slot === Number(fromSlot) && same(c));
    const apiKey = String(newKey ?? '').trim() || saved?.apiKey || chain.find((c) => same(c) && c.apiKey)?.apiKey || '';
    if (!apiKey) throw new Error('Vul eerst een API-key in voor dit model');
    return listModels({ provider, baseUrl: url, apiKey, timeoutMs: this.config.ai.timeoutMs });
  }

  // Test de AI-koppeling met actuele data van de eerste gevolgde coin.
  async testAi() {
    const pair = this.pairs[0];
    const timeframe = this.timeframe;
    let candles = [];
    let indicators = null;
    try {
      candles = await fetchClosedCandles(this.ex, pair, timeframe, 200);
      indicators = marketIndicators(candles);
    } catch {
      // Geen marktdata: test dan met voorbeeldwaarden, het gaat om de verbinding.
    }
    if (!indicators) {
      indicators = { close: 100, emaFast: 101, emaSlow: 100, rsi: 55, change24: 1.5 };
      candles = [];
    }
    const chain = this.aiChain();
    if (!chain.length) throw new Error('Er is geen AI-provider gekozen');
    const results = await testChain(chain, { pair, timeframe, indicators, recentCandles: candles.slice(-24) });
    const ok = results.filter((r) => r.ok).length;
    this.#event(ok ? 'info' : 'warn', null, `AI-test: ${ok} van ${results.length} model(len) werken`);
    return { pair, results };
  }

  setStrategy(values) {
    return this.#exclusive(async () => {
      this.settings.setStrategy(values);
      this.store.state.seenSignals = {};
      this.store.save();
      const s = this.strategy;
      this.#event('info', null, `Strategie: AI-trader ${s.agentMode ? 'aan' : 'uit'}, strategieën ${s.mlBandit ? 'aan' : 'uit'}` +
        (!s.agentMode && !s.mlBandit ? ': de bot koopt niets nieuws (bewaken en verkopen gaan door)' : ''));
    });
  }

  // Herstel de voorkeuren zonder orders te plaatsen, posities te sluiten of leerdata te wissen.
  resetSettings({ scope = 'all', keepAgent = false } = {}) {
    return this.#exclusive(async () => {
      if (this.mode !== 'paper') throw new Error('Instellingen herstellen kan alleen in paper-modus');
      if (Object.values(this.stores).some((st) => Object.keys(st?.state?.positions ?? {}).length)) {
        throw new Error('Wacht tot alle open posities gesloten zijn voordat je de instellingen herstelt');
      }
      if (this.following && ['strategy', 'coins', 'schedule'].includes(scope)) {
        throw new Error('Zet volgen eerst uit om dit onderdeel te herstellen');
      }
      this.settings.resetTradingDefaults({ scope, keepAgent });
      if (['all', 'coins'].includes(scope)) {
        this.autoCoins = null;
        for (const p of Object.keys(this.pairStatus)) if (!this.pairs.includes(p)) delete this.pairStatus[p];
      }
      if (['all', 'coins', 'schedule', 'strategy'].includes(scope)) this.coinServed = {};
      if (['all', 'schedule'].includes(scope)) this.onScheduleChange?.();
      const labels = { all: 'Paper-instellingen', risk: 'Risico-instellingen', strategy: 'Strategie-instellingen',
        coins: 'Coin-instellingen', schedule: 'Planning', notify: 'Meldingsvoorkeuren' };
      this.#event('info', null, `${labels[scope]} hersteld naar standaardwaarden`);
    });
  }

  // Begint het paper-account opnieuw met een nieuw startsaldo.
  resetPaper(startBalanceEur) {
    return this.#exclusive(async () => {
      const n = Number(startBalanceEur);
      if (!Number.isFinite(n) || n < 5 || n > 100000000) throw new Error('Startsaldo moet tussen 5 en 100.000.000 liggen');
      this.stores.paper.reset(Math.round(n * 100) / 100);
      this.#event('warn', null, `Paper-account opnieuw begonnen met ${n.toFixed(2)} EUR`);
    });
  }

  setRisk(values) {
    return this.#exclusive(async () => {
      const stake = Number(values?.stakeEur ?? this.settings.risk.stakeEur);
      if (this.mode === 'live' && stake < LIVE_MIN_STAKE_EUR) {
        throw new Error(`In live is de inzet minimaal € ${LIVE_MIN_STAKE_EUR}; ${this.venueLabel} weigert kleinere orders`);
      }
      this.settings.setRisk(values);
      const r = this.risk;
      this.#event('info', null, `Risico: ${fmtEur(r.stakeEur)} per trade, max ${r.maxOpenTrades} open, ` +
        `stop-loss ${r.stopLossPct}%, take-profit ${r.takeProfitPct}%, daglimiet ${fmtEur(r.maxDailyLossEur)}`);
    });
  }

  // Past candle-tijd en check-interval aan. De timer in index.js luistert via onScheduleChange.
  setSchedule(schedule) {
    return this.#exclusive(async () => {
      this.settings.setSchedule(schedule);
      this.#event('info', null, `Planning: elke ${fmtInterval(this.settings.checkIntervalMinutes)} checken, ${this.settings.timeframe}-candles`);
      this.onScheduleChange?.();
    });
  }

  async setPairs(pairs) {
    const markets = await this.listMarkets();
    await this.#exclusive(async () => {
      const open = Object.keys(this.store.state.positions).filter((p) => !pairs.includes(p));
      if (open.length) {
        throw new Error(`Je kunt ${open.join(', ')} niet weghalen zolang daar een positie open staat`);
      }
      this.settings.setPairs(pairs, new Set(markets.map((m) => m.pair)));
      for (const p of Object.keys(this.pairStatus)) if (!this.settings.pairs.includes(p)) delete this.pairStatus[p];
      this.#event('info', null, `Coins bijgewerkt: ${this.settings.pairs.join(', ')}`);
    });
  }

  // Live koersen voor het dashboard, los van de check. Gecachet zodat meerdere
  // open tabbladen of snelle verversingen Bitvavo niet overbelasten.
  async refreshPrices(pairs, maxAgeMs = 5000) {
    this.livePrices ??= {};
    const stale = pairs.filter((p) => !this.livePrices[p] || Date.now() - this.livePrices[p].at > maxAgeMs);
    if (!stale.length) return this.livePrices;
    if (this.pricesInFlight) return this.pricesInFlight;
    this.pricesInFlight = (async () => {
      try {
        let tickers = {};
        try {
          tickers = await this.ex.fetchTickers(stale);
        } catch {
          for (const p of stale) {
            try {
              tickers[p] = await this.ex.fetchTicker(p);
            } catch {}
          }
        }
        for (const p of stale) {
          const price = tickers[p]?.last ?? tickers[p]?.close;
          if (price) this.livePrices[p] = { price, at: Date.now() };
        }
      } finally {
        this.pricesInFlight = null;
      }
      return this.livePrices;
    })();
    return this.pricesInFlight;
  }

  // Waarde en open winst/verlies van de posities, inclusief de geschatte verkoopfee.
  openPositionsValue() {
    const fee = (this.risk.feePct ?? 0) / 100;
    // Op een beurs in USDT: de waarde in euro met de laatst bekende koers (onbekend: geen waarde). Bitvavo: 1.
    const rate = this.eurRate();
    const list = Object.values(this.store.state.positions).map((p) => {
      const live = this.livePrices?.[p.pair];
      const price = live?.price ?? this.pairStatus[p.pair]?.price ?? null;
      const valueEur = price != null && rate != null ? p.amount * price * rate * (1 - fee) + (p.stopFill?.costEur ?? 0) : null;
      const pnlEur = valueEur != null ? valueEur - p.costEur : null;
      return {
        ...p,
        currentPrice: price,
        priceAt: live ? new Date(live.at).toISOString() : this.pairStatus[p.pair]?.at ?? null,
        valueEur,
        pnlEur,
        pnlPct: pnlEur != null ? (pnlEur / p.costEur) * 100 : null,
        changePct: price != null ? ((price - p.entryPrice) / p.entryPrice) * 100 : null,
      };
    });
    const known = list.filter((p) => p.valueEur != null);
    return {
      positions: list,
      valueEur: known.reduce((a, p) => a + p.valueEur, 0),
      costEur: list.reduce((a, p) => a + p.costEur, 0),
      pnlEur: known.reduce((a, p) => a + p.pnlEur, 0),
      complete: known.length === list.length,
    };
  }

  // Haalt het echte EUR-saldo op bij Bitvavo. Gooit als de keys niet werken.
  // Op Bybit: het USDT-saldo, omgerekend naar euro (eurFree/eurTotal, zodat inzet en controles in euro blijven),
  // met de bedragen in USDT en de koers erbij.
  async refreshLiveBalance() {
    const allowed = this.liveAllowed();
    // Na de verliesgrens (gestopt) blijft het saldo nodig zolang er nog live posities afgebouwd worden.
    if (!allowed.ok && !(allowed.stopped && this.mode === 'live')) throw new Error(allowed.reason);
    if (!hasTradingKeys(this.ex)) {
      this.liveBalance = null;
      throw new Error(`${this.venueLabel}-keys ontbreken, vul ze in bij Instellingen`);
    }
    const bal = await this.ex.fetchBalance();
    if (this.quote === 'EUR') {
      this.liveBalance = { eurFree: bal.EUR?.free ?? 0, eurTotal: bal.EUR?.total ?? 0, at: new Date().toISOString() };
      return this.liveBalance;
    }
    const q = this.quote;
    const rate = await this.fx.eurPerQuote({ allowStale: true });
    const free = Number(bal?.[q]?.free) || 0;
    const total = Number(bal?.[q]?.total) || 0;
    this.liveBalance = { eurFree: free * rate, eurTotal: total * rate, quote: q, quoteFree: free, quoteTotal: total, eurRate: rate, at: new Date().toISOString() };
    return this.liveBalance;
  }

  // Wisselt tussen paper en live. Weigert als er in de huidige modus nog posities open
  // staan, zodat een echte positie nooit onbewaakt achterblijft.
  // Bybit: live alleen met een eigen-risico-akkoord: opts.accord = { confirmText: 'EIGEN RISICO', maxLossEur }
  // (de server controleert ook het wachtwoord). Zonder (geldig) akkoord geweigerd; mislukt de overstap daarna
  // (bijv. keys), dan wordt het akkoord weer ingetrokken. Staat live na de verliesgrens nog aan (afbouwen), dan
  // vervangt een nieuw akkoord het oude.
  switchMode(mode, opts = {}) {
    return this.#exclusive(async () => {
      if (!['paper', 'live'].includes(mode)) throw new Error(`Ongeldige modus "${mode}"`);
      const renew = Boolean(mode === 'live' && this.mode === 'live' && this.liveAllowed().stopped && opts.accord);
      if (mode === this.mode && !renew) return;
      let newAccord = false;
      // Live alleen op een beurs waar live mag (centrale check; Bybit: met akkoord op eigen risico).
      if (mode === 'live') {
        let allowed = this.liveAllowed();
        // Beurs met akkoord: elke overstap naar live (en een vernieuwing na de verliesgrens) is een nieuw akkoord.
        if (allowed.accord && (this.mode !== 'live' || renew)) {
          if (!opts.accord) throw new Error(liveAllowedOnVenue(this.venue).reason);
          const maxLossEur = checkAccordInput(this.venue, opts.accord);
          this.settings.setVenueLive(this.venue, maxLossEur);
          newAccord = true;
          allowed = this.liveAllowed();
        }
        if (!allowed.ok) throw new Error(allowed.reason);
      }
      if (renew) {
        this.#event('warn', null, `Nieuw akkoord voor live op ${this.venueLabel} op eigen risico (verliesgrens ${fmtEur(this.liveAllowed().maxLossEur)}).`);
        return;
      }
      try {
        await this.#switchModeChecked(mode);
      } catch (err) {
        if (newAccord) this.settings.setVenueLive(this.venue, null);
        throw err;
      }
    });
  }

  // De bestaande eisen voor live (geen open posities, minimale inzet, werkende keys), daarna wisselen.
  async #switchModeChecked(mode) {
    const open = Object.keys(this.store.state.positions);
    if (open.length) {
      throw new Error(`Er staan nog ${open.length} positie(s) open in ${this.mode} (${open.join(', ')}). Sluit die eerst.`);
    }
    if (mode === 'live' && this.risk.stakeEur < LIVE_MIN_STAKE_EUR) {
      throw new Error(`Je inzet per trade is € ${this.risk.stakeEur}. Live is minimaal € ${LIVE_MIN_STAKE_EUR} nodig (minimum van ${this.venueLabel}); verhoog eerst je inzet.`);
    }
    if (mode === 'live') {
      this.#step(`${this.venueLabel}-keys testen`);
      try {
        await this.refreshLiveBalance();
      } catch (err) {
        throw new Error(`${this.venueLabel}-keys werken niet: ${err.message}`);
      } finally {
        this.#step(null);
      }
    }
    this.settings.setMode(mode);
    this.#event('warn', null, mode === 'live'
      ? `Overgeschakeld naar LIVE trading${this.venue === 'bitvavo' ? '' : ` op ${this.venueLabel} (op eigen risico)`}. Er worden nu echte orders geplaatst.`
      : 'Overgeschakeld naar paper trading.');
    const acc = mode === 'live' ? venueAccord(this.venue, this.settings) : null;
    this.#notify('mode', mode === 'live'
      ? { title: 'vetobot staat nu op LIVE', message: `Er worden echte orders geplaatst op ${this.venueLabel}.` +
            (acc ? ` Op eigen risico, met een verliesgrens van ${fmtEur(acc.maxLossEur)}: daarna stopt live op ${this.venueLabel} vanzelf.` : ''), level: 'live',
          fields: this.liveBalance ? [{ name: 'Beschikbaar saldo', value: `${fmtEur(this.liveBalance.eurFree)}${this.liveBalance.quote ? ` (${nl(this.liveBalance.quoteFree, 2)} ${this.liveBalance.quote})` : ''}` }] : [] }
      : { title: 'vetobot staat nu op paper', message: 'Er worden geen echte orders meer geplaatst.', level: 'info' });
  }

  // Wisselt van beurs (Bitvavo ↔ Bybit). Alleen zonder open posities (paper én live van de huidige beurs),
  // en live alleen naar een beurs waar live mag. Elke beurs heeft eigen state-bestanden, bandit en leerdagboek
  // (venueRuntime, van de manager), zodat de Bitvavo-geschiedenis intact blijft. Geeft { venue, notice }.
  async switchVenue(venue) {
    // Eerst een lopende check laten afmaken: die rekent met de coins (X/EUR) en verbinding van de huidige beurs.
    if (this.tickPromise) await this.tickPromise.catch(() => {});
    return this.#exclusive(async () => {
      const next = venueOf(venue);
      if (venue !== next) throw new Error(`Onbekende beurs "${venue}"`);
      if (next === this.venue) return { venue: next, notice: null };
      if (this.mode === 'live') {
        const allowed = this.liveAllowed(next);
        if (!allowed.ok) throw new Error(allowed.reason);
      }
      const open = Object.entries(this.stores ?? {}).flatMap(([m, st]) => Object.keys(st?.state?.positions ?? {}).map((p) => `${p} (${m})`));
      if (open.length) {
        throw new Error(`Er staan nog ${open.length} positie(s) open op ${this.venueLabel}: ${open.join(', ')}. Sluit die eerst; daarna kun je van beurs wisselen.`);
      }
      if (this.ordering.size) throw new Error('Er loopt nog een order; probeer het zo opnieuw');
      if (typeof this.venueRuntime !== 'function') throw new Error('Wisselen van beurs is hier niet mogelijk');
      const rt = this.venueRuntime(next);
      for (const st of Object.values(this.stores ?? {})) st?.save?.();
      const notice = this.settings.setExchange(next);
      this.ex = rt.exchange;
      this.brokers = rt.brokers;
      this.stores = rt.stores;
      this.fx = rt.fx ?? EUR_RATE;
      // Alles wat aan de vorige beurs vastzat opnieuw beginnen (koersen, markten, candles, dagboek, bandit).
      try { this._journal?.close?.(); } catch { /* niets aan te doen */ }
      this._journal = undefined;
      this._bandit = undefined;
      this.marketCache = null;
      this.livePrices = {};
      this.pairStatus = {};
      this.lastFeatures = {};
      this.agentTs = {};
      this.marketRegimes = {};
      this.lastArmTs = {};
      this.autoCoins = null;
      this.allTickers = null;
      this.coinServed = {};
      this.liveBalance = null;
      this.lastError = null; // een fout van de vorige beurs hoort niet bij deze
      this.#event('warn', null, `Beurs gewisseld naar ${this.venueLabel}${next === 'bitvavo' ? '' : ` (${this.mode === 'live' ? 'live op eigen risico' : 'paper'}, paren in ${this.quote}, bedragen in euro)`}.${notice ? ` ${notice}` : ''}`);
      return { venue: next, notice };
    });
  }

  // Sluit een positie handmatig vanuit het dashboard.
  closeManual(pair) {
    return this.#exclusive(async () => {
      if (!this.store.state.positions[pair]) throw new Error(`Geen open positie voor ${pair}`);
      try {
        if ((await this.#close(pair, 'Handmatig gesloten')) === BUSY) throw new Error(`Er loopt al een order voor ${pair}`);
        if (this.pairStatus[pair]) this.pairStatus[pair].inPosition = false;
        this.store.save();
        return this.store.state.trades[0];
      } finally {
        this.#step(null);
      }
    });
  }

  // Eén check tegelijk. De check reserveert de bot per coin (niet voor de hele check), zodat
  // instellingen opslaan, paper opnieuw starten of handmatig verkopen tussen twee coins door kan
  // en niet hoeft te wachten tot alle coins bekeken zijn.
  tick() {
    if (this.tickPromise) return this.tickPromise;
    this.tickQueued = true;
    // Al bij het in de wachtrij zetten: wacht de check op iets dat hangt (bijv. een handmatige verkoop),
    // dan ziet de bewaking een hangende handelsronde en niet "geen checks meer" (geen planner-herstart).
    this.health.tickStarted();
    this.tickPromise = this.#tick().finally(() => { this.tickPromise = null; this.tickQueued = false; });
    return this.tickPromise;
  }

  async #tick() {
    // Eerst wachten op wat er al loopt (bijv. een handmatige verkoop), daarna pas beginnen.
    await this.#exclusive(async () => {});
    this.running = true;
    const started = Date.now();
    let errors = 0;
    let firstError = null;
    // Telt per check wat er gebeurde, voor de samenvatting in het activiteitenlog.
    this.tickStats = { pairs: 0, buySignals: 0, aiCalls: 0, blocked: 0, opened: 0, closed: 0 };
    try {
      this.#resetHaltIfNewDay();
      // Directe bijsturing bijwerken met de nieuwste afgesloten trades (en gelabelde afgewezen kansen).
      this.learnCorr = onlineCorrection(this.#learningTrades(), LEARN, this.#labeledRejections());
      this.#agentNotice();
      await this.#refreshCoins();
      // Gevolgde coins plus coins waarin nog een positie open staat, zodat een positie
      // altijd bewaakt blijft, ook als de coin uit de lijst is gehaald.
      // Met de AI-trader aan: ook de coins die hij zelf gekozen heeft (hij zoekt uit waar hij het best handelt).
      const agentCoins = this.strategy.agentMode && !this.following ? allAgentCoins(this.getAgent?.()) : [];
      // Niet-Bitvavo: coins die op deze beurs (website) niet bestaan overslaan, met één melding (zie #knownPairs).
      // Ook coins die de beurs net weigerde als ongeldige markt (bijv. geschrapt) een tijd overslaan.
      const now = Date.now();
      const wanted = (await this.#knownPairs([...new Set([...this.pairs, ...agentCoins])]))
        .filter((p) => !(this.badPairs?.[p] > now));
      const pairs = [...new Set([...wanted, ...Object.keys(this.store.state.positions)])];
      const venueAtStart = this.venue;
      // Alle coins: alleen de coins met nieuwe candles (binnen het candle-budget) plus de posities; de rest later.
      const handle = this.allCoins ? await this.#prefetchAll(pairs) : (await this.#prefetch(pairs), null);
      if (handle) Object.assign(this.tickStats, { total: pairs.length, waiting: handle.waiting });
      // Live: eerst de stand bij Bitvavo (saldo, stop-orders, zo nodig de saldocontrole), pas daarna de coins.
      // Zo beslist een aankoop nooit op een saldo of stop-stand van de vorige check.
      if (this.mode === 'live') errors += await this.#liveChecks();
      for (const pair of pairs) {
        // Tijdens deze check van beurs gewisseld: de rest van de lijst hoort bij de vorige beurs, niet afmaken.
        if (this.venue !== venueAtStart) break;
        if (handle && !handle.pairs.has(pair) && !this.store.state.positions[pair]) continue;
        try {
          await this.#exclusive(() => this.#handlePair(pair));
        } catch (err) {
          // De beurs kent deze markt niet (meer), bijv. geschrapt of gepauzeerd (Bitvavo errorCode 205): geen
          // positie, dan 6 uur overslaan met één melding, en niet als fout van de check tellen (anders steeds
          // "Checks geven steeds fouten" / kritiek door één coin).
          if (!this.store.state.positions[pair] && invalidMarket(err)) {
            (this.badPairs ??= {})[pair] = Date.now() + BAD_PAIR_MS;
            this.#event('warn', pair, `${this.venueLabel} weigert deze coin als ongeldige markt (${err.message}); 6 uur overgeslagen`);
            this.pairStatus[pair] = { ...this.pairStatus[pair], at: new Date().toISOString(), error: `overgeslagen: ongeldige markt bij ${this.venueLabel}` };
            continue;
          }
          errors++;
          firstError ??= `${pair}: ${err.message}`;
          if (isNetworkError(err)) this.health.exchangeFailed(err);
          if (this.store.state.positions[pair]) this.health.positionFailed(pair, err);
          this.#event('error', pair, err.message);
          this.#notify('errors', { title: `Fout bij ${pair}`, message: err.message, level: 'error' });
          this.lastError = { at: new Date().toISOString(), pair, message: err.message };
          this.pairStatus[pair] = { ...this.pairStatus[pair], at: new Date().toISOString(), error: err.message };
        }
      }
      await this.#exclusive(async () => {
        // Nog eens langs de stop-orders: bijv. een stop die vóór een mislukte verkoop werd geannuleerd meteen
        // opnieuw zetten. Kost meestal geen verzoek (elke positie hooguit eens per minuut, plaatsen eens per 10 min).
        await this.#exchangeStopRound();
        await this.#settleExplorations();
        await this.#settleShadows();
        this.#armSummary();
        this.#agentSummary();
        this.agentHourlyLog();
        this.#agentLiveWatch();
        this.#venueLiveWatch();
        this.lastTickAt = new Date().toISOString();
        if (!errors) this.lastError = null;
        this.store.save();
      });
      // Leerdagboek: labels uitrekenen (los van de handel, fouten blijven binnen het dagboek).
      await this.#settleJournal();
      // Bij checks sneller dan elke minuut: rustige checks hooguit één keer per minuut loggen.
      const t = this.tickStats;
      const quiet = !errors && !t.buySignals && !t.opened && !t.closed;
      if (!quiet || this.checkIntervalMinutes >= 1 || Date.now() - (this.lastQuietLog ?? 0) >= 60000) {
        this.#event(errors ? 'warn' : 'info', null, `Check klaar in ${((Date.now() - started) / 1000).toFixed(1)}s: ` +
          this.#summary(errors));
        if (quiet) this.lastQuietLog = Date.now();
      }
      this.health.tickFinished(errors, firstError);
      if (this.heartbeatEnabled !== false) this.notifier?.heartbeat(errors === 0).catch(() => {});
    } catch (err) {
      // Een fout buiten de coins om (bijv. BTC-trend, ophalen van koersen): niet alleen in de console.
      this.health.tickFailed(err);
      if (isNetworkError(err)) this.health.exchangeFailed(err);
      this.lastError = { at: new Date().toISOString(), pair: null, message: err.message };
      this.#event('error', null, `Check mislukt: ${err.message}`);
      throw err;
    } finally {
      this.running = false;
      this.#step(null);
    }
  }

  // ---------- Live: stand bij Bitvavo vóór nieuwe aankopen ----------
  // Saldo ophalen, stop-orders controleren en (bij de eerste check, elke 24 uur, en sneller als er
  // iets mis was) de saldocontrole. Geeft het aantal fouten. Bewaken en verkopen hangen hier niet van af.
  async #liveChecks() {
    let errors = 0;
    let recovered = false;
    await this.#exclusive(async () => {
      this.#step(`Saldo ophalen bij ${this.venueLabel}`);
      // Bitvavo geeft af en toe een losse storing (bijv. 's nachts "errorCode 101"). Pas melden als het
      // 10 minuten aanhoudt, en één keer melden als het weer werkt. Zolang koopt de bot niets nieuws.
      await this.refreshLiveBalance().then(() => {
        this.health.exchangeOk();
        if (this.balanceFail?.notified) {
          this.#notify('errors', { title: `Saldo ophalen bij ${this.venueLabel} werkt weer`, message: `Na ${Math.round((Date.now() - this.balanceFail.since) / 60000)} minuten storing.`, level: 'info' });
        }
        recovered = Boolean(this.balanceFail);
        this.balanceFail = null;
      }).catch((err) => {
        errors++;
        this.health.exchangeFailed(err);
        this.#event('error', null, `Saldo ophalen mislukt: ${err.message}`);
        this.balanceFail ??= { since: Date.now(), notified: false };
        this.balanceFail.error = String(err?.message ?? err).slice(0, 200);
        if (!this.balanceFail.notified && Date.now() - this.balanceFail.since >= 10 * 60000) {
          this.balanceFail.notified = true;
          this.#notify('errors', { title: `Saldo ophalen bij ${this.venueLabel} mislukt`, message: `${err.message}\n\nAl ${Math.round((Date.now() - this.balanceFail.since) / 60000)} minuten. De bot koopt zolang niets nieuws; bewaken en verkopen gaan door.`, level: 'error' });
        }
      });
      // Stop-orders bij Bitvavo controleren (uitgevoerd? opnieuw zetten?) en de saldocontrole als die aan de beurt is.
      await this.#exchangeStopRound();
      // Werkt Bitvavo weer na een storing waarin de saldocontrole mislukte: die meteen opnieuw (niet pas na 10 minuten).
      if (Date.now() >= this.#reconcileDueAt() || (recovered && this.store.state.reconcile?.error)) {
        await this.#reconcile().catch((err) => this.#event('warn', null, `Saldocontrole mislukt: ${err.message}`));
      }
      this.#buyBlockNotice();
    });
    return errors;
  }

  // Wanneer de volgende saldocontrole moet: meteen bij de eerste check of na een onzekere aankoop,
  // na 10 minuten als de vorige mislukte of een positie op Bitvavo miste, anders na 24 uur.
  #reconcileDueAt() {
    if (!this.reconcileRanAt) return 0;
    if (this.buyUncertain && this.reconcileRanAt < this.buyUncertain.at) return 0;
    const r = this.store.state.reconcile;
    const bad = r && (r.error || (r.issues ?? []).some((i) => i.kind === 'mist'));
    return this.reconcileRanAt + (bad ? SAFETY.retryMs : SAFETY.reconcileMs);
  }

  // Redenen om live NU geen nieuwe aankopen te doen (leeg = mag). Alleen voor kopen: bewaken, verkopen
  // en de stop-orders gaan altijd door. Paper: altijd leeg.
  buyBlockReasons() {
    if (this.mode !== 'live') return [];
    const reasons = [];
    // Beurs met eigen-risico-akkoord (Bybit): geen akkoord, gestopt, of de verliesgrens nu al bereikt.
    if (ACCORD_VENUES.has(this.venue)) {
      const allowed = this.liveAllowed();
      if (!allowed.ok) reasons.push(allowed.stopped ? `live op ${this.venueLabel} is gestopt (verliesgrens bereikt)` : `geen akkoord voor live op ${this.venueLabel} op eigen risico`);
      else if (this.venueRiskLoss().pnlEur <= -allowed.maxLossEur) reasons.push(`verliesgrens van ${fmtEur(allowed.maxLossEur)} voor live op ${this.venueLabel} bereikt`);
    }
    if (this.balanceFail) reasons.push(`saldo ophalen bij ${this.venueLabel} mislukt (${this.balanceFail.error ?? 'onbekende fout'})`);
    if (this.buyUncertain) reasons.push(`aankoop van ${this.buyUncertain.pair} onzeker (${this.buyUncertain.error}); eerst de saldocontrole`);
    const r = this.store.state.reconcile;
    if (r?.error) reasons.push(`saldocontrole bij ${this.venueLabel} mislukt (${r.error})`);
    for (const i of r?.issues ?? []) {
      if (i.kind === 'mist' && this.store.state.positions[i.pair]) reasons.push(`saldocontrole: ${i.pair} mist op ${this.venueLabel} (bot ${i.botAmount}, ${this.venueLabel} ${i.exchangeAmount})`);
    }
    // Een positie die een stop-order bij Bitvavo hoort te hebben maar er geen heeft (plaatsen mislukt,
    // geannuleerd, deels uitgevoerd). Onder het minimum van Bitvavo ('overgeslagen') telt niet.
    if (this.exchangeStopEnabled && typeof this.broker.placeStop === 'function') {
      for (const [pair, pos] of Object.entries(this.store.state.positions)) {
        if (!pos || pos.exchangeStop?.orderId || pos.exchangeStop?.skipped || this.ordering.has(pair) || !exchangeStopPrice(pos, this.risk)) continue;
        reasons.push(`${pair} heeft geen werkende stop-order bij ${this.venueLabel}${pos.exchangeStop?.error ? ` (${pos.exchangeStop.error})` : ''}`);
      }
    }
    return reasons;
  }

  #buyBlockText() {
    const r = this.buyBlockReasons();
    return r.length ? `Live-veiligheid, geen nieuwe aankopen: ${r.join('; ')}` : null;
  }

  // Eén regel in het activiteitenlog als nieuwe aankopen geblokkeerd raken of weer mogen.
  #buyBlockNotice() {
    const r = this.buyBlockReasons();
    const key = r.join('|');
    if (key === (this.buyBlockKey ?? '')) return;
    this.buyBlockKey = key;
    if (r.length) this.#event('warn', null, `Live-veiligheid: geen nieuwe aankopen zolang ${r.join('; ')}. Bewaken en verkopen gaan door.`);
    else this.#event('info', null, 'Live-veiligheid: nieuwe aankopen weer toegestaan.');
  }

  #resetHaltIfNewDay() {
    const h = this.store.state.halted;
    if (h && !h.manual && new Date(h.at).toDateString() !== new Date().toDateString()) {
      this.#event('info', null, 'Nieuwe dag, dagelijkse verlieslimiet gereset.');
      this.store.state.halted = null;
    }
  }

  // Haalt koersen en candles van alle coins tegelijk op (maximaal 8 tegelijk), zodat de
  // gedeelde cache gevuld is voordat de coins één voor één beoordeeld worden. Scheelt bij
  // veel coins veel tijd: anders wacht elke coin op zijn eigen verzoek naar Bitvavo.
  // Fouten hier zijn niet erg; dan haalt #handlePair het gewoon zelf op.
  // Op een andere beurs dan Bitvavo (bijv. Bybit EU, waar alleen USDC-paren bestaan): eigen coins en coins van de
  // AI-trader die op deze website geen markt hebben, slaan we over in plaats van elke check een fout per coin te
  // geven. Eén melding in het activiteitenlog per coin (per beurs en website). Posities vallen hier buiten: die
  // blijven altijd bewaakt. Markten (nog) onbekend: de lijst zoals hij is. Bitvavo: precies zoals altijd.
  async #knownPairs(list) {
    if (!list.length) return list;
    try {
      await this.ex.loadMarkets?.();
    } catch {
      return list;
    }
    const markets = this.ex.markets;
    if (!markets || !Object.keys(markets).length) return list;
    // Bitvavo: alleen markten die echt niet (meer) bestaan of niet actief zijn; de rest zoals altijd.
    const known = (p) => markets[p] && markets[p].active !== false;
    const missing = list.filter((p) => !known(p));
    if (!missing.length) return list;
    const scope = `${this.venue}|${this.venueHost ?? ''}`;
    if (this.missingPairs?.scope !== scope) this.missingPairs = { scope, seen: new Set() };
    const fresh = missing.filter((p) => !this.missingPairs.seen.has(p));
    if (fresh.length) {
      for (const p of fresh) this.missingPairs.seen.add(p);
      const site = this.venueHost ? ` (${this.venueHost})` : '';
      this.#event('warn', null, `${fresh.length === 1 ? 'Deze coin bestaat' : 'Deze coins bestaan'} niet op ${this.venueLabel}${site} (paren in ${this.quote}) en ${fresh.length === 1 ? 'wordt' : 'worden'} overgeslagen: ${fresh.join(', ')}.`);
    }
    return list.filter(known);
  }

  async #prefetch(pairs) {
    if (pairs.length < 2) return;
    this.#step(`Koersen en candles van ${pairs.length} coins ophalen`);
    const strategy = this.strategy;
    const need = CANDLES_NEEDED;
    const timeframe = this.timeframe;
    if (typeof this.ex.fetchTickers === 'function') await this.ex.fetchTickers(pairs).catch(() => {});
    const queue = [...pairs];
    const worker = async () => {
      while (queue.length) {
        const pair = queue.shift();
        // Zelfde parameters als fetchClosedCandles, zodat het in de cache dezelfde sleutel is.
        await this.ex.fetchOHLCV(pair, timeframe, undefined, need + 1).catch(() => {});
      }
    };
    await Promise.all(Array.from({ length: Math.min(8, pairs.length) }, worker));
    // AI-trader: ook zijn candles (eigen candle-tijden, 1h voor de Market Agent, BTC) tegelijk
    // ophalen, maar alleen als er sinds de vorige keer een nieuwe candle gesloten is.
    const main = strategy.agentMode && !this.following ? this.getAgent?.() : null;
    if (!main) return;
    const tfs = [...new Set(agentParts(main).map((a) => a.timeframe).filter(Boolean))];
    const jobs = [];
    const now = Date.now();
    for (const tf of tfs) {
      const tfMs = (this.ex.parseTimeframe?.(tf) ?? 900) * 1000;
      const due = pairs.filter((p) => { const seen = this.agentTs?.[`${p}|${tf}`]; return !seen || now >= seen + 2 * tfMs; });
      const btcPair = this.btcPair;
      if (due.length) jobs.push([btcPair, tf], ...due.filter((p) => p !== btcPair).map((p) => [p, tf]));
    }
    for (const p of pairs) if (!this.marketRegimes?.[p] || now - this.marketRegimes[p].at >= 5 * 60000) jobs.push([p, MARKET_TF]);
    const work = async () => {
      while (jobs.length) {
        const [p, tf] = jobs.shift();
        await this.ex.fetchOHLCV(p, tf, undefined, CANDLES_NEEDED + 1).catch(() => {});
      }
    };
    await Promise.all(Array.from({ length: Math.min(8, jobs.length) }, work));
  }

  // Alle coins met genoeg volume: per check alleen wat nodig is. Per coin de candle-sleutels die deze check gebruikt
  // (candle-tijd, marktfase 1h als die aan de beurt is, candle-tijden van de AI-trader of strategieën als daar een
  // nieuwe candle kan zijn, plus BTC). Ontbreekt er iets in de cache, dan ophalen binnen het candle-budget
  // (gedeeld door alle gebruikers); past het niet, dan wacht de coin op een volgende check (wie het langst wacht
  // eerst). Een coin wordt beoordeeld als er iets nieuws in de cache staat, of minstens elke REVISIT_MS.
  // Posities altijd. Geeft { pairs: Set, waiting }.
  async #prefetchAll(pairs) {
    const positions = this.store.state.positions;
    const posPairs = pairs.filter((p) => positions[p]);
    // Koersen alleen voor de posities (bewaken even snel als altijd); de andere coins beslissen op candles.
    if (posPairs.length && typeof this.ex.fetchTickers === 'function') await this.ex.fetchTickers(posPairs).catch(() => {});
    const freshAt = (q, tf, n) => this.ex.closedFreshAt(q, tf, n);
    if (typeof this.ex.closedFreshAt !== 'function' || typeof this.ex.fetchClosedOHLCV !== 'function') return { pairs: new Set(pairs), waiting: 0 };
    this.#step(`Candles van ${pairs.length} coins bijwerken`);
    const need = CANDLES_NEEDED;
    const strategy = this.strategy;
    const main = strategy.agentMode && !this.following ? this.getAgent?.() : null;
    const agentTfs = main ? [...new Set(agentParts(main).map((a) => a.timeframe).filter(Boolean))] : [];
    const armTfs = !main && strategy.mlBandit && !this.following ? [...new Set(this.activeArms().map((a) => a.timeframe).filter(Boolean))] : [];
    const tfMs = (tf) => (this.ex.parseTimeframe?.(tf) ?? 900) * 1000;
    const now = Date.now();
    const served = (this.coinServed ??= {});
    const btc = this.btcPair;
    const order = pairs.filter((p) => !positions[p]).sort((a, b) => (served[a] ?? 0) - (served[b] ?? 0));
    const planned = new Set();
    const jobs = [];
    const chosen = [];
    let left = Math.min(CANDLE_FETCHES_PER_TICK, this.ex.candleBudgetLeft?.() ?? CANDLE_FETCHES_PER_TICK);
    let waiting = 0;
    for (const p of order) {
      const keys = [[p, this.timeframe]];
      // Marktfase (1h): altijd meenemen; de cache vraagt pas opnieuw na een nieuwe 1h-candle, gespreid per coin.
      if (main) keys.push([p, MARKET_TF]);
      for (const tf of agentTfs) {
        const seen = this.agentTs?.[`${p}|${tf}`];
        if (!seen || now >= seen + 2 * tfMs(tf)) keys.push([p, tf], [btc, tf]);
      }
      for (const tf of armTfs) {
        const seen = this.lastArmTs?.[`${p}|${tf}`];
        if (!seen || now >= seen + 2 * tfMs(tf)) keys.push([p, tf], [btc, tf]);
      }
      const ats = keys.map(([q, tf]) => freshAt(q, tf, need));
      const missing = [...new Set(keys.filter((_, i) => !ats[i]).map(([q, tf]) => `${q}|${tf}`))].filter((k) => !planned.has(k));
      if (missing.length > left) {
        waiting++;
        continue;
      }
      left -= missing.length;
      for (const k of missing) {
        planned.add(k);
        const i = k.lastIndexOf('|');
        jobs.push([k.slice(0, i), k.slice(i + 1)]);
      }
      const changed = ats.some((at) => at && at > (served[p] ?? 0));
      if (missing.length || changed || !served[p] || now - served[p] >= REVISIT_MS) chosen.push(p);
    }
    if (jobs.length) {
      this.ex.takeCandleBudget?.(jobs.length);
      const queue = [...jobs];
      const work = async () => {
        while (queue.length) {
          const [q, tf] = queue.shift();
          await this.ex.fetchClosedOHLCV(q, tf, need, { reserved: true }).catch(() => {});
        }
      };
      await Promise.all(Array.from({ length: Math.min(8, jobs.length) }, work));
    }
    const doneAt = Date.now();
    for (const p of chosen) served[p] = doneAt;
    return { pairs: new Set([...chosen, ...posPairs]), waiting };
  }

  async #handlePair(pair) {
    this.tickStats && this.tickStats.pairs++;
    const strategy = this.strategy;
    const risk = this.risk;
    const timeframe = this.timeframe;
    const position = this.store.state.positions[pair];

    // 1. Open positie beheren
    let positionChangePct = null;
    if (position) {
      this.#step(`${pair}: positie controleren`);
      const price = await fetchPrice(this.ex, pair);
      this.health.positionChecked(pair);
      this.health.exchangeOk();
      positionChangePct = ((price - position.entryPrice) / position.entryPrice) * 100;
      if (await this.#manageExit(pair, position, price, risk)) return;
      // Positie van de AI-trader: hij beslist zelf wanneer hij verkoopt.
      if (position.agent && (await this.#agentExit(pair, position, price))) return;
    }

    this.#step(`${pair}: candles ophalen`);
    const candles = await this.#closed(pair, timeframe, CANDLES_NEEDED);
    const lastCandleTs = candles.at(-1)?.[0];
    // Alleen een beschrijving van de markt (Markt nu, AI-controleur, dagboek); kopen beslissen de
    // AI-trader of de zelflerende strategieën.
    const marketInd = marketIndicators(candles);
    let result = { signal: 'none', reason: marketInd ? NO_BUYER_TEXT : 'Te weinig data', indicators: marketInd };
    const agent = strategy.agentMode && !this.following ? this.getAgent?.() : null;
    const allArms = !agent && strategy.mlBandit && !position && !this.following ? this.activeArms() : [];
    if (agent && !position) {
      const a = await this.#agentSignal(pair, agent);
      result = a.buy
        ? { ...result, signal: 'buy', armSignal: true, reason: a.reason, agentTalk: a.talk,
          indicators: { ...result.indicators, mlProb: null, mlWhy: a.why, agent: a.plan, mlRegime: a.regime } }
        : { ...result, signal: 'none', armSignal: true, reason: a.reason };
    } else if (agent && position) {
      // Zit de verkenner op deze coin, dan kan de AI-trader hier niet kopen (één positie per coin).
      this.busyAt ??= {};
      if (position.explore && Date.now() - (this.busyAt[pair] ?? 0) > 15 * 60000) { this.busyAt[pair] = Date.now(); this.#whyNot('coin bezet door verkenner'); }
      result = { ...result, signal: 'none', armSignal: true, reason: position.agent ? (this.agentHold?.[pair] ?? 'AI-trader houdt vast') : 'Positie open: bewaakt door stop-loss, take-profit en trailing stop' };
    } else if (allArms.length) {
      const a = await this.#armSignal(pair, allArms);
      result = a.buy
        ? { ...result, signal: 'buy', armSignal: true, reason: a.reason,
          indicators: { ...result.indicators, mlProb: a.prob, mlWhy: a.why, mlArm: a.plan, mlRegime: a.regime } }
        : { ...result, signal: 'none', armSignal: true, reason: a.reason };
    } else if (position) {
      result = { ...result, reason: 'Positie open: bewaakt door stop-loss, take-profit en trailing stop' };
    } else if (strategy.agentMode && !this.following) {
      result = { ...result, reason: 'AI-trader staat aan, maar er is nog geen AI-trader van de leerserver: niets kopen' };
    } else if (strategy.mlBandit && !this.following) {
      result = { ...result, reason: 'Strategieën staan aan, maar er is nog geen actieve strategie van de leerserver: niets kopen' };
    }
    const ind = result.indicators;
    this.pairStatus[pair] = {
      at: new Date().toISOString(),
      price: ind?.close ?? null,
      rsi: ind?.rsi ?? null,
      adx: ind?.adx ?? null,
      trend: ind ? (ind.emaFast > ind.emaSlow ? 'up' : 'down') : null,
      change24: ind?.change24 ?? null,
      signal: result.signal,
      reason: this.following ? 'Volgt de leider' : result.reason,
      candleAt: lastCandleTs ? new Date(lastCandleTs).toISOString() : null,
      inPosition: Boolean(position),
      positionChangePct,
      error: null,
    };

    if (this.following) {
      // Volger: koopt en verkoopt alleen mee met de leider (zie mirror). Heeft de leider een
      // gevolgde positie niet meer (bijv. gemist tijdens een herstart), dan alsnog verkopen.
      if (position?.followed && !this.leader.store.state.positions[pair]) {
        await this.#close(pair, 'Gevolgd: leider heeft deze positie niet meer');
        this.pairStatus[pair].inPosition = false;
      }
      return;
    }

    // Een open positie verkoopt via stop-loss, take-profit, trailing stop, maximale duur, de
    // AI-winstcheck of de AI-trader (hierboven); hier valt niets meer te beslissen.
    if (position) return;

    if (result.signal !== 'buy') return;

    // Alle posities bezet: stil overslaan. Geen AI, geen regel bij AI-signalen, en het
    // signaal niet als beoordeeld markeren.
    // De verkenner (alleen paper) heeft een eigen plek naast de gewone trades.
    const exploring = Boolean(result.indicators?.agent?.explore);
    const openCount = Object.values(this.store.state.positions).filter((p) => !p?.explore).length;
    if (!exploring && openCount >= this.risk.maxOpenTrades) {
      this.pairStatus[pair] = { ...this.pairStatus[pair], reason: `Koopsignaal, maar alle ${this.risk.maxOpenTrades} posities zijn bezet` };
      if (this.tickStats) this.tickStats.skippedFull = (this.tickStats.skippedFull ?? 0) + 1;
      return;
    }

    // Hetzelfde signaal (dezelfde candle) niet twee keer beoordelen.
    const signalKey = lastCandleTs;
    if (this.seenSignals[pair] === signalKey) return;
    this.seenSignals[pair] = signalKey;
    if (this.tickStats) this.tickStats.buySignals++;
    this.#event('info', pair, `Koopsignaal: ${result.reason}`);

    const liveBlock = this.#buyBlockText();
    const blocked = liveBlock ?? checkEntry(this.store, { risk: this.entryRisk() }, this.broker.mode, this.ex, this.liveBalance,
      { pair, openPnlEur: this.openPositionsValue().pnlEur, explore: exploring, venueLabel: this.venueLabel });
    if (liveBlock) this.pairStatus[pair] = { ...this.pairStatus[pair], reason: `Koopsignaal, maar: ${liveBlock}` };
    // Volatiliteitsregime uit de candles die er al zijn (voor het leerdagboek).
    const volRegime = result.indicators?.agent?.volRegime ?? volRegimeOf(candles);
    if (blocked) {
      if (this.tickStats) this.tickStats.blocked++;
      this.store.addDecision({ pair, signal: 'buy', outcome: 'blocked', reason: blocked, indicators: result.indicators });
      await this.#journalDecision(pair, { outcome: 'rejected', stage: 'risicoregels', reason: blocked, indicators: result.indicators, volRegime, signalReason: result.reason });
      this.#event('warn', pair, `Geblokkeerd door risicoregels: ${blocked}`);
      if (result.agentTalk) this.#agentChat(pair, 'buy', 'blocked', [...result.agentTalk, Bot.say('risk', 'Risicoregels', `Niet kopen: ${blocked}.`, 'reject')]);
      if (result.indicators?.agent && !exploring) this.#whyNot('risicoregels');
      return;
    }

    // Orderboek-check: niet instappen als het verschil bied/laat of de kosten van je aankoop in
    // het boek te groot zijn. Werkt ook in paper (het orderboek is openbaar).
    let book = null;
    let bookError = null;
    try {
      this.#step(`${pair}: orderboek bekijken`);
      // Met de inzet die deze trade echt krijgt (de Risk Agent en de verkenner kopen kleiner).
      const ga = result.indicators?.agent;
      const base = this.entryRisk().stakeEur;
      const planned = ga ? (ga.explore ? Math.min(base, LIVE_MIN_STAKE_EUR) : riskStake(Math.max(base, ga.sizeEur ?? 0), ga.stakeFactor ?? 1)) : base;
      const raw = await this.ex.fetchOrderBook?.(pair, 50);
      // Het orderboek staat in de quote-munt van de beurs: de inzet (euro) daarnaar omrekenen (Bitvavo: gelijk).
      const toQuote = (eur) => (this.venue === 'bitvavo' ? eur : eur / (this.eurRate() ?? 1));
      book = analyzeBook(raw, toQuote(planned));
      // Te dun voor de grotere inzet van de AI-trader? Dan met jouw gewone inzet.
      if (ga?.sizeEur && bookProblem(book, { maxSpreadPct: risk.maxSpreadPct ?? 0, maxBookCostPct: risk.maxBookCostPct ?? 0 })) {
        const small = analyzeBook(raw, toQuote(riskStake(base, ga.stakeFactor ?? 1)));
        if (!bookProblem(small, { maxSpreadPct: risk.maxSpreadPct ?? 0, maxBookCostPct: risk.maxBookCostPct ?? 0 })) {
          result.agentTalk?.push(Bot.say('risk', 'Orderboek-check', `Voor ${fmtEur(ga.sizeEur)} is het orderboek te dun; ik zet ${fmtEur(base)} in.`));
          delete ga.sizeEur;
          delete ga.sizeFactor;
          book = small;
        }
      }
    } catch (err) {
      book = null; // geen boek: in paper niet blokkeren
      bookError = err;
    }
    if (book && result.indicators) {
      result.indicators.book = { spreadPct: +book.spreadPct.toFixed(3), buyCostPct: book.buyCostPct != null ? +book.buyCostPct.toFixed(3) : null,
        buyersShare: book.buyersShare != null ? +book.buyersShare.toFixed(3) : null, depthBidEur: Math.round(book.depthBidEur), depthAskEur: Math.round(book.depthAskEur) };
    }
    // Live nooit blind kopen: kan het orderboek niet bekeken worden, dan niet kopen. Paper blijft zoals het was.
    let thin = !book && this.broker.mode === 'live'
      ? `Orderboek niet beschikbaar: in live koop ik niet blind${bookError ? ` (${bookError.message})` : ''}`
      : bookProblem(book, { maxSpreadPct: risk.maxSpreadPct ?? 0, maxBookCostPct: risk.maxBookCostPct ?? 0 });
    if (!thin && result.indicators?.agent && process.env.VETOBOT_MARKET_GUARD === '1') {
      thin = await marketBlock({ pair, btc: this.btcPair, eth: this.venuePair('ETH/EUR'), book,
        open: Object.keys(this.store.state.positions), fetch: p => this.#closed(p, '1h', 50) });
    }
    if (thin) {
      if (this.tickStats) this.tickStats.blocked++;
      this.store.addDecision({ pair, signal: 'buy', outcome: 'blocked', reason: thin, indicators: result.indicators });
      await this.#journalDecision(pair, { outcome: 'rejected', stage: 'orderboek', reason: thin, indicators: result.indicators, book, volRegime, signalReason: result.reason });
      this.#event('warn', pair, thin);
      if (result.agentTalk) this.#agentChat(pair, 'buy', 'blocked', [...result.agentTalk, Bot.say('risk', 'Orderboek-check', `Niet kopen: ${thin}.`, 'reject')]);
      if (result.indicators?.agent && !exploring) this.#whyNot('orderboek');
      if (result.indicators?.mlProb != null) this.think(`Ik wilde kopen, maar ${thin.charAt(0).toLowerCase()}${thin.slice(1)}.`, pair, 'warn');
      return;
    }

    const g = result.indicators?.agent;
    const agentPlan = g ? { stopLossPct: g.safetyStopPct, takeProfitPct: 0, maxHoldMinutes: g.maxHoldMinutes } : null;
    // AI-trader zonder AI-controleur: de AI-trader beslist dan helemaal zelf.
    // De verkenner vraagt de AI-controleur niets: hij koopt juist om te leren.
    const skipVeto = Boolean(g) && (exploring || Number(this.strategy.agentVeto ?? 1) === 0);
    if (!skipVeto) this.#step(`${pair}: AI om oordeel vragen`);
    if (this.tickStats && this.settings.ai.provider !== 'none' && !skipVeto) this.tickStats.aiCalls++;
    const ask = skipVeto
      ? async () => ({ decision: 'approve', reason: 'De AI-trader beslist zelf (AI-controleur staat uit voor de AI-trader)', provider: 'AI-trader' })
      : askVetoChain;
    const veto = await ask(this.aiChain(), this.settings.ai.failMode ?? this.config.ai.failMode, {
      pair,
      timeframe,
      indicators: result.indicators,
      recentCandles: candles.slice(-24),
      extra: {
        // Hoe de laatste trades van de bot in deze coin afliepen.
        recentTrades: this.store.state.trades.filter((t) => t.pair === pair).slice(0, 5)
          .map((t) => ({ pnlPct: +t.pnlPct.toFixed(2), exit: t.exitReason, closedAt: t.closedAt })),
        // Zodat de AI kan inschatten of de verwachte winst de kosten en het risico waard is.
        plan: this.#tradePlan(result.indicators?.mlArm ?? agentPlan),
        risk: this.#aiRisk(result.indicators?.mlArm ?? agentPlan),
        filters: this.#aiFilters(),
        aiHistory: this.#aiHistory(pair),
        setupStats: this.#setupStats(),
        // Winstkans van de gekozen zelflerende strategie (alleen bij strategieën, niet bij de AI-trader).
        ml: result.indicators?.mlProb != null && result.indicators.mlArm ? { prob: result.indicators.mlProb, regime: result.indicators.mlRegime, why: result.indicators.mlWhy,
          meta: { ...(this.getModel?.()?.meta ?? {}), targetPct: result.indicators.mlArm.takeProfitPct, stopPct: result.indicators.mlArm.stopLossPct, metrics: (this.activeArms().find((a) => a.key === result.indicators.mlArm.key)?.model?.meta?.metrics) ?? null },
          arm: result.indicators.mlArm } : null,
        signalReason: result.reason,
        agentSignal: Boolean(result.indicators?.agent),
        book: result.indicators?.book ?? null,
        // Hoe de AI en het model het samen deden (van de trainer): wie had gelijk?
        teamwork: result.indicators?.mlProb != null ? this.getTeamwork?.() ?? null : null,
      },
    });
    // Het oordeel van de AI naar de trainer, die later uitrekent hoe het signaal afliep. Zo zie
    // je (en de AI) wie het vaker bij het rechte eind heeft: het model of de AI.
    const lf = this.lastFeatures[pair];
    if (lf && !veto.error && result.indicators?.mlProb != null) {
      try {
        this.onFeedback?.({ kind: 'signal', pair, timeframe: lf.timeframe, ts: lf.ts, prob: lf.prob, features: lf.features,
          aiDecision: veto.decision === 'approve' ? 'approve' : 'reject', returnPct: 0 });
      } catch {
        // extraatje
      }
    }

    this.store.addDecision({
      pair,
      signal: 'buy',
      outcome: veto.decision === 'approve' ? 'approved' : 'vetoed',
      reason: veto.reason,
      provider: veto.provider,
      aiError: Boolean(veto.error),
      strategyReason: result.reason,
      indicators: result.indicators,
    });
    // Voor het leerdagboek: wat de AI zei (niets als de AI-trader zelf besliste), en de kenmerken van nu
    // (#open ruimt die op).
    const jAi = skipVeto || veto.provider === 'none' ? null : { provider: veto.provider ?? null, decision: veto.decision === 'approve' ? 'approve' : 'reject', reason: veto.reason ?? null, error: Boolean(veto.error) };
    const jBase = { indicators: result.indicators, book, volRegime, ai: jAi, signalReason: result.reason,
      features: lf && Date.now() - lf.at < 30 * 60000 ? lf.features : null };
    if (veto.decision !== 'approve') await this.#journalDecision(pair, { ...jBase, outcome: 'rejected', stage: 'ai-veto', reason: veto.reason });
    this.#event(veto.decision === 'approve' ? 'info' : 'warn', pair,
      `AI (${veto.provider}) ${veto.decision === 'approve' ? 'keurt goed' : 'wijst af'}: ${veto.reason}`);
    if (result.indicators?.mlProb != null) {
      this.think(veto.decision === 'approve'
        ? `De AI is het met me eens en keurt de aankoop goed: "${veto.reason}"`
        : `De AI is het niet met me eens (ik gaf ${result.indicators.mlProb.toFixed(0)}%) en wijst af: "${veto.reason}". Later reken ik uit wie gelijk had.`,
      pair, veto.decision === 'approve' ? 'result' : 'warn');
    }
    const errList = (list) => list.map((x) => `**${x.slot}. ${x.label}**: ${x.error}`).join('\n');
    if (veto.error && veto.chainErrors) {
      this.#notify('aiFailed', {
        title: 'Alle AI-modellen faalden',
        message: `${errList(veto.chainErrors)}\n\nHet koopsignaal voor ${pair} is ${veto.decision === 'approve' ? 'doorgelaten' : 'afgewezen'} volgens je fail-mode.`,
        level: 'error',
      });
    } else if (veto.fallbackErrors?.length) {
      this.#notify('aiFallback', {
        title: `Back-up nam het over: ${veto.provider}`,
        message: errList(veto.fallbackErrors),
        level: 'warn',
      });
    }
    if (veto.decision !== 'approve' && !veto.error) {
      this.#notify('aiVeto', { title: `${pair}: koopsignaal afgewezen`, message: veto.reason, level: 'warn' });
    }

    if (result.indicators?.agent && !exploring && veto.decision !== 'approve') this.#whyNot('AI-controleur');
    let chat = null;
    if (result.agentTalk) {
      const ctl = exploring ? []
        : skipVeto
        ? [Bot.say('controleur', 'AI-controleur', 'Staat uit voor de AI-trader: de AI-trader beslist zelf.')]
        : [{ role: 'controleur', label: 'AI-controleur', model: veto.provider ?? 'AI', ms: 0, text: veto.reason, decision: veto.decision === 'approve' ? 'approve' : 'reject' }];
      chat = this.#agentChat(pair, exploring ? 'explore' : 'buy', veto.decision === 'approve' ? 'approved' : 'vetoed', [...result.agentTalk, ...ctl]);
    }
    if (veto.decision === 'approve') {
      // Goedgekeurd is nog niet gekocht: mislukt het kopen, dan bewaren we waarom (dagoverzicht, AI-chat).
      const fail = (why) => {
        const list = (this.store.state.buyFails ??= []);
        list.unshift({ at: new Date().toISOString(), pair, why: String(why).slice(0, 200), agent: Boolean(result.indicators?.agent) });
        list.length = Math.min(list.length, 200);
      };
      let opened;
      try {
        opened = await this.#open(pair, result.reason, result.indicators);
      } catch (err) {
        await this.#journalDecision(pair, { ...jBase, outcome: 'rejected', stage: 'error', reason: `Kopen mislukt: ${err.message}` });
        fail(err.message);
        if (chat) {
          chat.outcome = 'notFilled';
          chat.talk.push(Bot.say('execution', 'Execution Agent', `Niet gekocht: ${err.message}`, 'reject'));
        }
        throw err;
      }
      if (opened === false) fail('limietorder niet gevuld binnen de wachttijd');
      const bought = opened !== false && opened !== BUSY ? this.store.state.positions[pair] : null;
      if (bought) {
        const id = await this.#journalDecision(pair, { ...jBase, outcome: 'accepted', stage: 'approved', reason: veto.reason });
        if (id != null) {
          bought.journalId = id;
          try { this.journal.linkTrade(id, `${this.broker.mode}:${pair}:${bought.openedAt}`); } catch (err) { this.#journalError(err); }
        }
      } else {
        await this.#journalDecision(pair, { ...jBase, outcome: 'rejected', stage: opened === BUSY ? 'error' : 'not-filled',
          reason: opened === BUSY ? 'Er liep al een order voor deze coin' : 'Limietorder niet gevuld binnen de wachttijd' });
      }
      if (opened === BUSY) return;
      if (chat) {
        const pos = opened !== false ? this.store.state.positions[pair] : null;
        const ex = this.store.state.execLog?.[0];
        chat.outcome = pos ? 'bought' : 'notFilled';
        chat.talk.push(Bot.say('execution', 'Execution Agent', pos
          ? `Gekocht: ${fmtEur(pos.costEur)} op ${this.fmtQ(pos.entryPrice)}${ex?.pair === pair && ex.side === 'buy' ? `, ${ex.slipPct >= 0 ? `${ex.slipPct.toFixed(2).replace('.', ',')}% duurder` : `${(-ex.slipPct).toFixed(2).replace('.', ',')}% goedkoper`} dan de koers vlak ervoor` : ''}.`
          : 'Niet gekocht: de order werd niet gevuld.'));
      }
    }
  }

  // ---------- Winst herinvesteren ----------
  // De inzet per trade groeit mee met de gerealiseerde winst in de huidige modus:
  // inzet = je ingestelde inzet + (winst × herinvesteer-% ÷ max. open trades).
  // Verlies haalt de extra inzet weer weg, maar de inzet komt nooit onder je eigen ingestelde inzet.
  stakeInfo(risk = this.risk) {
    const base = Number(risk.stakeEur) || 0;
    const pct = Number(risk.reinvestPct) || 0;
    const profitEur = this.store.state.trades.reduce((a, t) => a + (t.pnlEur ?? 0), 0);
    let extra = pct > 0 && profitEur > 0 ? (profitEur * pct) / 100 / Math.max(1, risk.maxOpenTrades) : 0;
    let effective = base + extra;
    const capped = risk.maxStakeEur > 0 && effective > risk.maxStakeEur;
    if (capped) effective = Math.max(base, risk.maxStakeEur);
    effective = Math.floor(effective * 100) / 100;
    extra = Math.max(0, effective - base);
    return { base, effective, extra, profitEur, pct, capped };
  }

  // Risico-instellingen voor een nieuwe aankoop, met de (eventueel gegroeide) inzet.
  entryRisk() {
    const risk = this.risk;
    return { ...risk, stakeEur: this.stakeInfo(risk).effective };
  }

  // ---------- De AI-trader ----------
  // Mag de AI-trader nu echt handelen? Bewezen: overal. Getest: in paper (live pas na bewijs in
  // de praktijk). Oefenen: alleen in paper als proefstrategieën dat mogen.
  // Live alleen als de leerserver zegt dat ALLE eisen gehaald zijn (agent.liveCheck) én de eigenaar
  // dit recept daarna zelf live heeft toegestaan.
  agentAllowed(agent) {
    if (agent.stage === 'geblokkeerd') return false;
    if (this.mode === 'live') return !agent.cacheUnverified && ((this.agentLiveReady(agent) && this.settings.agentLive.approved.includes(agent.recipeKey)) || this.agentRiskyActive(agent));
    return agent.stage === 'getest' || agent.stage === 'bewezen' || (agent.stage === 'oefenen' && this.strategy.mlTrialPaper !== 0);
  }

  // Verschil in de verwachting door de kosten van deze beurs (Bitvavo: 0, zoals altijd).
  venueCostShift(agent, pair) {
    return this.venue === 'bitvavo' ? 0 : venueCostShift(agent, pair, this.venue, this.risk?.slippagePct ?? 0);
  }

  agentLiveReady(agent) {
    return Boolean(agent?.liveCheck?.allMet) && agent.stage !== 'geblokkeerd' && !agent.cacheUnverified;
  }

  // Kiest de AI-trader zelf de inzet, en leveren zijn grotere inzetten meer op dan jouw gewone inzet?
  sizingSummary() {
    const r = this.entryRisk();
    const own = this.store.state.trades.filter((t) => t.agent && !t.agent.explore).slice(0, 300);
    const group = (list) => ({ trades: list.length, avgPct: list.length ? +(list.reduce((a, t) => a + (t.pnlPct ?? 0), 0) / list.length).toFixed(3) : null,
      pnlEur: +list.reduce((a, t) => a + (t.pnlEur ?? 0), 0).toFixed(2) });
    return { on: Number(this.strategy.agentSizing ?? 1) === 1, baseEur: r.stakeEur, maxEur: r.maxStakeEur ?? 0, mode: this.mode,
      bigger: group(own.filter((t) => (t.agent.sizeFactor ?? 0) > 0)), normal: group(own.filter((t) => !((t.agent.sizeFactor ?? 0) > 0))) };
  }

  // Live op eigen risico mag alleen voor recepten die de backtests haalden (getest of betrouwbaar).
  agentRiskyStage(agent) {
    return !agent?.cacheUnverified && (agent?.stage === 'getest' || agent?.stage === 'bewezen');
  }

  // Live winst/verlies van een recept sinds je het op eigen risico live zette (gesloten + open, na kosten).
  agentRiskyLoss(recipeKey) {
    const r = this.settings.agentLive.risky?.[recipeKey];
    const st = this.stores?.live?.state;
    if (!r || !st) return { pnlEur: 0, trades: 0 };
    const since = Date.parse(r.at);
    const closed = (st.trades ?? []).filter((t) => t.agent?.recipe === recipeKey && Date.parse(t.closedAt) >= since);
    let pnl = closed.reduce((a, t) => a + (t.pnlEur ?? 0), 0);
    const fee = (this.risk.feePct ?? 0) / 100;
    for (const p of Object.values(st.positions ?? {})) {
      if (p.agent?.recipe !== recipeKey || Date.parse(p.openedAt) < since) continue;
      const price = this.livePrices?.[p.pair]?.price ?? this.pairStatus?.[p.pair]?.price;
      const rate = this.eurRate();
      if (price != null && rate != null) pnl += p.amount * price * rate * (1 - fee) + (p.stopFill?.costEur ?? 0) - p.costEur;
    }
    return { pnlEur: pnl, trades: closed.length };
  }

  // Waarom mag dit recept live niet handelen? Met de naam van het recept, zodat je ziet welk recept het is.
  #liveBlockedWhy(agent) {
    const key = agent.recipeKey ?? '–';
    if (agent.cacheUnverified) return 'wacht op bevestiging van het geladen recept door de leerserver';
    const r = this.settings.agentLive.risky?.[agent.recipeKey];
    if (r && !this.agentRiskyStage(agent)) return `recept ${key} staat op "${agent.stage}"; op eigen risico mag alleen een getest of betrouwbaar recept`;
    if (r) return `recept ${key} heeft de verliesgrens van € ${r.maxLossEur.toFixed(2)} bereikt`;
    if (this.agentLiveReady(agent)) return `live handel ik met recept ${key} pas als je het zelf live toestaat (pagina Trainer)`;
    return `live handel ik met recept ${key} pas als het alle eisen voor live haalt, of als je het op eigen risico live zet (pagina Trainer)`;
  }

  agentRiskyActive(agent) {
    const r = this.settings.agentLive.risky?.[agent?.recipeKey];
    if (!r || !this.agentRiskyStage(agent)) return false;
    return this.agentRiskyLoss(agent.recipeKey).pnlEur > -r.maxLossEur;
  }

  // Valt een eis weg terwijl de AI-trader live mocht: niet meer live handelen, akkoord intrekken en melden.
  #agentLiveWatch() {
    const main = this.strategy.agentMode && !this.following ? this.getAgent?.() : null;
    if (!main || this.mode !== 'live') return;
    for (const a of agentParts(main)) {
      if (a.cacheUnverified) continue; // toestemming bewaren totdat de trainer het recept opnieuw heeft bevestigd
      const risky = this.settings.agentLive.risky?.[a.recipeKey];
      if (risky) {
        const { pnlEur, trades } = this.agentRiskyLoss(a.recipeKey);
        const why = pnlEur <= -risky.maxLossEur ? `de verliesgrens van € ${risky.maxLossEur.toFixed(2)} is bereikt (nu ${pnlEur.toFixed(2)} euro na ${trades} trades)`
          : !this.agentRiskyStage(a) ? `het recept staat nu op "${a.stage}" en haalt de backtests niet meer` : null;
        if (why) {
          this.settings.setAgentLiveRisky(a.recipeKey, null);
          this.#event('warn', null, `AI-trader ${a.recipeKey}: live op eigen risico gestopt, ${why}`);
          this.#notify('mode', {
            title: 'AI-trader op eigen risico gestopt',
            message: `Recept ${a.recipeKey} handelt niet meer live: ${why}.\n\nHij koopt live niets meer (open posities worden nog gewoon bewaakt). ` +
              'Je kunt hem op de pagina Trainer opnieuw op eigen risico live zetten, met een nieuwe verliesgrens.',
            level: 'warn',
          });
        }
      }
      if (!this.settings.agentLive.approved.includes(a.recipeKey) || this.agentLiveReady(a)) continue;
      this.settings.setAgentLive(a.recipeKey, false);
      const missing = (a.liveCheck?.checks ?? []).filter((c) => !c.ok).map((c) => `${c.label} (nu: ${c.now})`);
      this.#event('warn', null, `AI-trader ${a.recipeKey}: niet meer live, een eis voor live wordt niet meer gehaald`);
      this.#notify('mode', {
        title: 'AI-trader handelt niet meer live',
        message: `Recept ${a.recipeKey} haalt niet meer alle eisen voor live:\n${missing.join('\n') || 'onbekend'}\n\n` +
          'Hij koopt live niets meer (open posities worden nog gewoon bewaakt) en blijft in paper leren. Je akkoord is ingetrokken; ' +
          'als alle eisen weer gehaald zijn, kun je hem op de pagina Trainer opnieuw live toestaan.',
        level: 'warn',
      });
    }
  }

  // Uitleg bij een regressiemodel: bijdrage per kenmerk in procentpunt verwachte winst.
  static explainReg(model, features, top = 4) {
    try {
      const { contrib } = contributions(model, features);
      return model.features.map((key, j) => ({ key, label: FEATURE_INFO[key]?.[0] ?? ({ posPnlPct: 'winst/verlies nu', posCandles: 'candles in de trade', posMaxPct: 'hoogste winst tot nu toe', posDrawPct: 'terugval vanaf de top' })[key] ?? key,
        text: features?.[key] == null ? 'onbekend' : (key.startsWith('pos') ? `${features[key].toFixed(2)}${key === 'posCandles' ? '' : '%'}` : formatFeature(key, features[key])), effect: +contrib[j].toFixed(2) }))
        .filter((x) => Math.abs(x.effect) >= 0.02).sort((a, b) => Math.abs(b.effect) - Math.abs(a.effect)).slice(0, top);
    } catch {
      return [];
    }
  }

  async #agentFeatures(pair, tf) {
    const candles = await this.#closed(pair, tf, CANDLES_NEEDED).catch(() => null);
    const ts = candles?.at(-1)?.[0];
    if (!ts) return null;
    const btc = pair === this.btcPair ? candles : await this.#closed(this.btcPair, tf, CANDLES_NEEDED).catch(() => null);
    const f = computeFeatures(candles, { btc, micro: this.getMicro?.(pair) });
    return f ? { f, ts, candles, close: candles.at(-1)[4], volRegime: volRegimeOf(candles) } : null;
  }

  // Market Agent: marktfase van deze coin op 1h-candles (zelfde berekening als de leerserver).
  // Bewaard tot er een nieuw 1h-candle gesloten is.
  async #marketRegime(pair) {
    this.marketRegimes ??= {};
    const c = this.marketRegimes[pair];
    if (c && Date.now() - c.at < 5 * 60000) return c.regime;
    const candles = await this.#closed(pair, MARKET_TF, CANDLES_NEEDED).catch(() => null);
    const f = candles?.length ? computeFeatures(candles, {}) : null;
    const regime = f ? regimeOf(f) : null;
    const score = f?.htfTrendPct != null && f?.atrPct ? f.htfTrendPct / f.atrPct : null;
    this.marketRegimes[pair] = { regime, score, at: Date.now() };
    return regime;
  }

  // Overleg van de AI-trader (voor de pagina AI-chat): elk onderdeel zegt wat het zag en besloot.
  #agentChat(pair, kind, outcome, talk) {
    const chat = { at: new Date().toISOString(), pair, kind, outcome, talk };
    const list = (this.store.state.agentChats ??= []);
    list.unshift(chat);
    list.length = Math.min(list.length, 150);
    return chat;
  }

  static say(role, label, text, decision = null) {
    return { role, label, model: 'vetobot', ms: 0, text, ...(decision ? { decision } : {}) };
  }

  // Strategy Agent: welke AI-trader past bij de marktfase van deze coin.
  // Koopdrempel van een recept, met jouw eigen bijstelling (Instellingen → AI-trader & AI). Nooit onder 0%.
  agentThreshold(agent) {
    const base = Number(agent?.threshold) || 0;
    const adj = Number(this.strategy.agentThrAdjust) || 0;
    return Math.max(0, base + adj);
  }

  // Uitleg bij een bijgestelde drempel, bijv. " (recept +0,50%, door jou −0,20)".
  #thrNote(agent) {
    const adj = Number(this.strategy.agentThrAdjust) || 0;
    if (!adj) return '';
    const nl = (v) => `${v >= 0 ? '+' : '−'}${Math.abs(v).toFixed(2).replace('.', ',')}`;
    return ` (recept ${nl(Number(agent?.threshold) || 0)}%, door jou ${nl(adj)})`;
  }

  async #agentSignal(pair, main) {
    const regime = await this.#marketRegime(pair);
    const choice = chooseForRegime(main, regime);
    if (process.env.VETOBOT_MARKET_GUARD === '1' && choice.why === 'pauze') choice.agent = null;
    this.agentChoice ??= {};
    this.agentChoice[pair] = { regime, recipe: choice.agent?.recipeKey ?? null, why: choice.why };
    const pc = (v) => `${v >= 0 ? '+' : ''}${Number(v).toFixed(2).replace('.', ',')}%`;
    const sc = this.marketRegimes?.[pair]?.score;
    const talk = [
      Bot.say('market', 'Market Agent', regime
        ? `${pair} zit in een ${REGIME_LABEL[regime]}${sc != null ? ` (trend ${sc >= 0 ? '+' : ''}${sc.toFixed(1).replace('.', ',')}× de normale beweging, 1h-candles)` : ''}.`
        : `De marktfase van ${pair} kon ik niet bepalen; de Strategy Agent valt terug op het hoofdrecept.`),
      Bot.say('strategy', 'Strategy Agent', !choice.agent
        ? `In een ${REGIME_LABEL[regime] ?? regime} handel ik niet: daar deed het hoofdrecept het slechter dan de markt (${pc(choice.edge ?? 0)} per trade over ${choice.trades} trades) en geen ander recept beter.`
        : choice.why === 'best'
          ? `In een ${REGIME_LABEL[regime]} gebruik ik recept ${choice.agent.recipeKey}: daar het best, ${pc(choice.edge)} per trade beter dan de markt over ${choice.trades} trades.`
          : choice.why === 'pauze'
            ? `Geen recept versloeg de markt in deze fase. Ik probeer het hoofdrecept ${choice.agent.recipeKey ?? ''} alleen boven de koopdrempel, met halve inzet.`
            : `Ik gebruik het hoofdrecept ${choice.agent.recipeKey ?? ''}: voor deze marktfase is nog te weinig bewijs.`,
      !choice.agent ? 'reject' : null),
    ];
    if (!choice.agent && process.env.VETOBOT_MARKET_GUARD !== '1' && this.#exploring(main)) return this.#agentBuy(pair, main, regime, choice, talk, { explore: 'pauze' });
    if (!choice.agent) {
      const reason = `Strategy Agent: in een ${REGIME_LABEL[regime] ?? regime} handel ik niet, daar deed geen recept het beter dan de markt`;
      (this.agentReason ??= {})[pair] = reason;
      // In het overleg alleen als het hoofdrecept hier wél had willen kopen (hooguit één keer per uur per coin).
      this.pauseChatAt ??= {};
      if (Date.now() - (this.pauseChatAt[pair] ?? 0) > 3600000) {
        this.pauseChatAt[pair] = Date.now();
        const x = await this.#agentFeatures(pair, main.timeframe).catch(() => null);
        const q = x ? predictRaw(main.entry, x.f) + this.venueCostShift(main, pair) : null;
        if (q != null && q > this.agentThreshold(main)) {
          talk.splice(1, 0, Bot.say('aitrader', 'AI-trader', `Ik zou kopen: ik verwacht ${pc(q)} na kosten (drempel ${pc(this.agentThreshold(main))}).`));
          this.#agentChat(pair, 'buy', 'blocked', talk);
          await this.#journalAgent(pair, main, regime, x, q, q, 'pauze', reason);
        }
      }
      return { buy: false, reason };
    }
    // Live: mag het recept voor deze fase niet live handelen, maar een ander recept wel (door jou
    // toegestaan of op eigen risico), dan gebruikt hij dat recept (het hoofdrecept als dat mag).
    let agent = choice.agent;
    if (this.mode === 'live' && !this.agentAllowed(agent)) {
      const alt = agentParts(main).find((p) => p !== agent && p.recipeKey !== agent.recipeKey && this.agentAllowed(p));
      if (alt) {
        talk.push(Bot.say('strategy', 'Strategy Agent', `Recept ${agent.recipeKey ?? '–'} mag live niet handelen; ik gebruik recept ${alt.recipeKey} dat live mag` +
          `${this.settings.agentLive.risky?.[alt.recipeKey] ? ' (op eigen risico)' : ''}.`));
        agent = alt;
        this.agentChoice[pair] = { ...this.agentChoice[pair], recipe: alt.recipeKey, why: 'live' };
      }
    }
    // Handelt het gekozen recept deze coin niet, maar een ander toegestaan recept wel (bijv. een recept dat je
    // live op eigen risico zette), dan dat recept. Anders bleven die recepten ongebruikt op hun eigen coins.
    const trades = (p) => !Array.isArray(p?.coins) || !p.coins.length || p.coins.includes(pair);
    if (!trades(agent)) {
      const others = agentParts(main).filter((p) => p && p !== agent && p.recipeKey !== agent.recipeKey && trades(p) && this.agentAllowed(p));
      const alt = others.find((p) => p.coins?.includes(pair)) ?? others[0];
      if (alt) {
        talk.push(Bot.say('strategy', 'Strategy Agent', `Recept ${agent.recipeKey ?? '–'} handelt ${pair} niet; ik gebruik recept ${alt.recipeKey ?? '–'}, dat deze coin wel handelt` +
          `${this.mode === 'live' && this.settings.agentLive.risky?.[alt.recipeKey] ? ' (live op eigen risico)' : ''}.`));
        agent = alt;
        this.agentChoice[pair] = { ...this.agentChoice[pair], recipe: alt.recipeKey ?? null, why: 'coin' };
      }
    }
    return this.#agentBuy(pair, agent, regime, choice, talk);
  }

  // Afgewezen kans van de AI-trader in het leerdagboek (toelating, Risk Agent, Strategy-pauze).
  #journalAgent(pair, agent, regime, x, qModel, q, stage, reason) {
    return this.#journalDecision(pair, {
      kind: 'agent', outcome: 'rejected', stage, reason, timeframe: agent.timeframe, features: x?.f ?? null, regime: regime ?? null, volRegime: x?.volRegime ?? null,
      indicators: { agent: { recipe: agent.recipeKey ?? null, version: agent.meta?.trainedAt ?? null, timeframe: agent.timeframe,
        expectedPct: Number.isFinite(qModel) ? +qModel.toFixed(3) : null, adjustedPct: Number.isFinite(q) ? +q.toFixed(3) : null, threshold: x?.threshold ?? this.agentThreshold(agent), marketRegime: regime ?? null } },
    });
  }

  // Waarom koopt de AI-trader (niet)? Per beoordeelde candle één reden, de laatste 24 uur.
  #whyNot(kind, q = null, thr = null) {
    if (!kind) return;
    const list = (this.agentWhy ??= []);
    list.push({ at: Date.now(), kind, q, thr });
    const cut = Date.now() - 24 * 3600000;
    while (list.length && (list[0].at < cut || list.length > 5000)) list.shift();
  }

  agentWhySummary() {
    const cut = Date.now() - 24 * 3600000;
    const rows = (this.agentWhy ?? []).filter((r) => r.at >= cut);
    const counts = {};
    for (const r of rows) counts[r.kind] = (counts[r.kind] ?? 0) + 1;
    const below = rows.filter((r) => r.kind === 'drempel' && Number.isFinite(r.q));
    const best = below.reduce((a, r) => (a == null || r.q > a.q ? r : a), null);
    return { total: rows.length, counts, bestBelow: best ? { q: +best.q.toFixed(3), thr: best.thr } : null,
      avgGap: below.length ? +(below.reduce((a, r) => a + (r.thr - r.q), 0) / below.length).toFixed(3) : null };
  }

  // Verkenner: alleen paper, als hij aan staat, en niet met een te riskant recept.
  #exploring(agent) {
    return exploreWanted({ mode: this.mode, enabled: Number(this.strategy.agentExplore ?? 1) === 1 }) && agent?.stage !== 'geblokkeerd';
  }

  // De verkenner volgt een virtuele kans die de AI-trader laat liggen, zonder saldo of orderplek.
  // vooral dicht bij de koopdrempel, waar hij nog weinig weet en waar de echte uitkomsten beter waren
  // dan verwacht; wat bewezen slecht is slaat hij over. Geeft null als hij deze kans laat liggen.
  async #exploreBuy(pair, agent, regime, x, q, talk, why) {
    const tf = agent.timeframe;
    const tfMs = (this.ex.parseTimeframe?.(tf) ?? 900) * 1000;
    const open = (this.store.state.explorations ??= []);
    if (open.length >= EXPLORE.maxOpen || open.filter((p) => p.pair === pair).length >= EXPLORE.maxPerMarket) return null;
    if (open.some((p) => p.pair === pair && p.timeframe === tf && p.entryTs === x.ts)) return null;
    const nl = (v, d = 2) => `${v >= 0 ? '+' : ''}${v.toFixed(d).replace('.', ',')}`;
    const sc = exploreScore({ q, thr: this.agentThreshold(agent), pair, regime, corr: this.learnCorr });
    if (sc.skip || (this.exploreRand ?? Math.random)() >= sc.p) {
      (this.exploreSkips ??= {})[sc.skip ? 'bewezen slecht' : 'weinig te leren'] = ((this.exploreSkips ?? {})[sc.skip ? 'bewezen slecht' : 'weinig te leren'] ?? 0) + 1;
      return null;
    }
    const pc = (v) => `${Math.round(v * 100)}%`;
    const learnTxt = sc.parts ? ` Leerwaarde ${pc(sc.p)}: ${sc.parts.near > 0.5 ? 'dicht bij de koopdrempel' : 'verder van de drempel'}, ` +
      `${sc.parts.cell ? `${sc.parts.cell} eerdere trades in deze coin en fase` : 'nog nooit in deze coin en fase'}` +
      `${sc.parts.optimism > 0 ? ', en echte uitkomsten hier waren beter dan verwacht' : ''}.` : '';
    const because = { drempel: `de AI-trader verwacht ${nl(q)}%, onder zijn drempel van ${nl(this.agentThreshold(agent))}%`, coin: 'de AI-trader handelt deze coin normaal niet',
      pauze: 'de Strategy Agent handelt in deze marktfase niet', toelating: 'de AI-trader mag hier nu zelf niet kopen', risico: 'de Risk Agent hield de AI-trader tegen' }[why] ?? why;
    const price = await fetchPrice(this.ex, pair).catch(() => null);
    if (!(price > 0)) return null;
    const at = Date.now();
    const modelKey = `${agent.recipeKey ?? tf}|${agent.meta?.trainedAt ?? 'current'}`;
    (this.store.state.explorationModels ??= {})[modelKey] ??= agent.exit;
    const slippage = Math.max(0, this.risk.slippagePct ?? 0);
    open.push({ pair, timeframe: tf, tfMs, entryTs: x.ts, lastTs: x.ts, features: x.f,
      at, openedAt: new Date(at).toISOString(), signalPrice: price, entryPrice: price * (1 + slippage / 100),
      highest: price * (1 + slippage / 100), feePct: this.risk.feePct ?? 0, slippagePct: slippage,
      safetyStopPct: agent.safetyStopPct, maxHoldCandles: agent.maxHoldCandles,
      minHoldCandles: Math.max(1, Number(agent.minHoldCandles) || 1), exitMarginPct: Math.max(0, Number(agent.exitMarginPct) || 0),
      modelKey, recipe: agent.recipeKey ?? null, version: agent.meta?.trainedAt ?? null,
      expectedPct: x.qModel ?? q, marketRegime: regime, exploreWhy: why });
    const jid = await this.#journalDecision(pair, { kind: 'explore', outcome: 'accepted', stage: 'approved', reason: `Verkenner: ${because}`, price,
      timeframe: tf, features: x.f, regime: regime ?? null, volRegime: x.volRegime ?? null,
      indicators: { agent: { explore: true, exploreWhy: why, recipe: agent.recipeKey ?? null, version: agent.meta?.trainedAt ?? null, timeframe: tf,
        expectedPct: +(x.qModel ?? q).toFixed(3), adjustedPct: +q.toFixed(3), threshold: this.agentThreshold(agent), marketRegime: regime ?? null } } });
    if (jid != null) open.at(-1).journalId = jid;
    talk.push(Bot.say('explore', 'Verkenner', `Ik volg ${pair} virtueel om te leren: ${because}${x.adjTxt ?? ''}.${learnTxt} Geen saldo of handelsplek nodig; kosten tellen mee.`, 'approve'));
    this.#agentChat(pair, 'explore', 'virtual', talk);
    return { buy: false, reason: `Virtuele verkenning (${tf}): ${because}` };
  }

  #learningTrades() {
    return [...this.store.state.trades, ...(this.store.state.explorationTrades ?? [])]
      .sort((left, right) => Date.parse(right.closedAt) - Date.parse(left.closedAt));
  }

  // Afgewezen kansen van de AI-trader met een label dat al vaststaat (gemiste kansen en terechte
  // afwijzingen), voor de directe bijsturing. Hooguit elke 5 minuten uit het dagboek; fouten blijven daar.
  #labeledRejections() {
    const now = Date.now();
    const c = this.rejCache;
    if (c && c.mode === this.mode && now - c.at < 5 * 60000) return c.rows;
    let rows = [];
    try {
      const j = this.journal;
      if (j?.enabled && typeof j.labeledRejections === 'function') {
        // Gemiddelde houdtijd per recept (eindtest van de leerserver), om de passende horizon te kiezen.
        const hold = {};
        for (const a of agentParts(this.getAgent?.())) {
          const held = Number(a?.meta?.report?.test?.avgHeld);
          const tfMin = TIMEFRAME_MINUTES[a?.timeframe];
          if (a?.recipeKey && held > 0 && tfMin) hold[a.recipeKey] = held * tfMin;
        }
        rows = j.labeledRejections({ mode: this.mode, days: 60, limit: LEARN.window, now, holdMinutes: (recipe) => hold[recipe] ?? null });
      }
    } catch (err) {
      this.#journalError(err);
      rows = [];
    }
    this.rejCache = { at: now, mode: this.mode, rows };
    return rows;
  }

  async #settleExplorations() {
    if (this.mode !== 'paper' || this.following) return 0;
    const open = this.store.state.explorations ?? [];
    const prices = new Map();
    const pendingPairs = [...new Set(open.map((position) => position.pair))];
    const fetchNext = async () => {
      while (pendingPairs.length) {
        const pair = pendingPairs.shift();
        prices.set(pair, await fetchPrice(this.ex, pair).catch(() => null));
      }
    };
    await Promise.all(Array.from({ length: Math.min(8, pendingPairs.length) }, fetchNext));
    const features = new Map();
    const remaining = [];
    let closed = 0;
    for (const position of open) {
      const { pair, timeframe } = position;
      const price = prices.get(pair);
      if (!(price > 0)) { remaining.push(position); continue; }
      position.highest = Math.max(position.highest, price);
      position.lowest = Math.min(position.lowest ?? position.entryPrice, price);
      let outcome = explorationOutcome(position, { price });
      if (!outcome && Date.now() >= position.lastTs + 2 * position.tfMs) {
        const key = `${pair}|${timeframe}`;
        if (!features.has(key)) features.set(key, await this.#agentFeatures(pair, timeframe));
        const x = features.get(key);
        const model = this.store.state.explorationModels?.[position.modelKey];
        if (x && x.ts !== position.lastTs && model) {
          position.lastTs = x.ts;
          const held = Math.max(0, Math.round((Date.now() - position.at) / position.tfMs));
          const pf = positionFeatures(position.entryPrice, x.close, position.highest, held);
          outcome = explorationOutcome(position, { price, exitValue: predictRaw(model, { ...x.f, ...pf }) });
        }
      }
      if (!outcome) { remaining.push(position); continue; }
      const agent = { recipe: position.recipe, version: position.version, explore: true, virtual: true,
        exploreWhy: position.exploreWhy, expectedPct: position.expectedPct, marketRegime: position.marketRegime };
      const trades = (this.store.state.explorationTrades ??= []);
      trades.unshift({ pair, openedAt: position.openedAt, closedAt: outcome.closedAt,
        pnlPct: outcome.pct, pnlEur: outcome.pct * LIVE_MIN_STAKE_EUR / 100, agent });
      trades.length = Math.min(trades.length, 1000);
      this.#journalTrade({ decisionId: position.journalId ?? null, mode: 'paper', pair, openedAt: position.openedAt, closedAt: outcome.closedAt,
        entryPrice: position.entryPrice, exitPrice: outcome.exitPrice, costEur: LIVE_MIN_STAKE_EUR, pnlPct: outcome.pct, pnlEur: outcome.pct * LIVE_MIN_STAKE_EUR / 100,
        entrySlipPct: position.slippagePct, exitSlipPct: position.slippagePct,
        mfePct: (position.highest / position.entryPrice - 1) * 100, maePct: ((position.lowest ?? position.entryPrice) / position.entryPrice - 1) * 100,
        exitReason: outcome.reason, recipe: position.recipe, regime: position.marketRegime ?? null });
      try {
        this.onFeedback?.({ kind: 'agentTrade', pair, timeframe, recipe: position.recipe, pct: outcome.pct,
          version: position.version, features: position.features, mode: 'paper', entryTs: position.entryTs,
          openedAt: position.openedAt, closedAt: outcome.closedAt, marketRegime: position.marketRegime,
          costPct: outcome.costPct, explore: true, virtual: true, expectedPct: position.expectedPct });
      } catch { /* extraatje */ }
      closed++;
    }
    this.store.state.explorations = remaining;
    const used = new Set(remaining.map((p) => p.modelKey));
    for (const key of Object.keys(this.store.state.explorationModels ?? {})) {
      if (!used.has(key)) delete this.store.state.explorationModels[key];
    }
    if (closed) this.learnCorr = onlineCorrection(this.#learningTrades(), LEARN, this.#labeledRejections());
    return closed;
  }

  async #agentBuy(pair, agent, regime, choice, talk = [], opts = {}) {
    const tf = agent.timeframe;
    this.agentTs ??= {};
    const key = `${pair}|${tf}`;
    const tfMs = (this.ex.parseTimeframe?.(tf) ?? 900) * 1000;
    const seen = this.agentTs[key];
    if (seen && Date.now() < seen + 2 * tfMs) return { buy: false, reason: this.agentReason?.[pair] ?? `AI-trader: wacht op de volgende ${tf}-candle` };
    const x = await this.#agentFeatures(pair, tf);
    if (!x || this.agentTs[key] === x.ts) return { buy: false, reason: this.agentReason?.[pair] ?? `AI-trader: wacht op de volgende ${tf}-candle` };
    this.agentTs[key] = x.ts;
    // Directe bijsturing: het model plus wat de eigen trades (ook van de verkenner) tot nu toe leerden.
    // Op een andere beurs (Bybit) met de kosten van die beurs in plaats van die van Bitvavo (zie venueCostShift).
    const shift = this.venueCostShift(agent, pair);
    const qModel = predictRaw(agent.entry, x.f) + shift;
    const trainedAt = agent.meta?.trainedAt;
    let corr = this.learnCorr;
    if (agent.recipeKey && trainedAt) {
      if (this.correctionSource !== this.learnCorr || !this.versionCorrections) {
        this.correctionSource = this.learnCorr;
        this.versionCorrections = new Map();
      }
      const id = JSON.stringify([this.venue, this.mode, agent.recipeKey, trainedAt]);
      if (!this.versionCorrections.has(id)) {
        const trades = this.#learningTrades().filter((t) => t.agent?.recipe === agent.recipeKey &&
          t.agent.version === trainedAt && (!t.mode || t.mode === this.mode));
        const missed = this.#labeledRejections().filter((t) => t.recipe === agent.recipeKey && t.version === trainedAt);
        this.versionCorrections.set(id, onlineCorrection(trades, LEARN, missed));
      }
      corr = this.versionCorrections.get(id);
    }
    const { q, adj } = correctedExpectation(qModel, pair, corr);
    const adaptive = this.mode === 'paper' && process.env.VETOBOT_ADAPTIVE === '1';
    const extra = adaptive ? buffer(sample(this.store.state.trades, agent.recipeKey, trainedAt, this.venue, Date.now())) : 0;
    const threshold = this.agentThreshold(agent) + extra;
    x.threshold = threshold;
    const nl = (v, d = 2) => `${v >= 0 ? '+' : ''}${v.toFixed(d).replace('.', ',')}`;
    const adjTxt = (Math.abs(adj) >= 0.005 ? ` (model ${nl(qModel)}%, ${adj > 0 ? 'bijgestuurd omhoog' : 'bijgestuurd omlaag'} met ${nl(adj)} door eigen trades)` : '') +
      (Math.abs(shift) >= 0.005 ? ` (met de kosten van ${this.venueLabel}: ${nl(venueCostPct(agent, pair, this.venue, this.risk.slippagePct)).replace('+', '')}% per ronde)` : '');
    x.qModel = qModel;
    x.adjTxt = adjTxt;
    this.agentReason ??= {};
    const explore = this.#exploring(agent);
    if (opts.explore) {
      // Strategy-pauze, maar het recept wilde wel kopen: een echte (afgewezen) kans.
      if (opts.explore === 'pauze' && q > threshold) {
        await this.#journalAgent(pair, agent, regime, x, qModel, q, 'pauze', `Strategy Agent: in een ${REGIME_LABEL[regime] ?? regime} handel ik niet, daar deed geen recept het beter dan de markt`);
      }
      return (await this.#exploreBuy(pair, agent, regime, x, q, talk, opts.explore))
        ?? { buy: false, reason: `Strategy Agent: in een ${REGIME_LABEL[regime] ?? regime} handel ik niet (de verkenner liet deze kans ook liggen)` };
    }
    if (!opts.explore) this.#whyNot(Array.isArray(agent.coins) && agent.coins.length && !agent.coins.includes(pair) ? 'coin' : q <= threshold ? 'drempel' : null, q, threshold);
    if (Array.isArray(agent.coins) && agent.coins.length && !agent.coins.includes(pair)) {
      const e = explore ? await this.#exploreBuy(pair, agent, regime, x, q, talk, 'coin') : null;
      if (e) return e;
      const reason = 'AI-trader handelt deze coin niet: in zijn test verloor hij hier geld';
      this.agentReason[pair] = reason;
      return { buy: false, reason };
    }
    if (q <= threshold) {
      const e = explore ? await this.#exploreBuy(pair, agent, regime, x, q, talk, 'drempel') : null;
      if (e) return e;
      const reason = `AI-trader (${tf}): verwacht ${nl(q)}% na kosten${adjTxt}, ik koop pas boven ${nl(threshold)}%${this.#thrNote(agent)}`;
      this.agentReason[pair] = reason;
      if (adaptive && q >= threshold - .25) {
        this.lastNearMiss ??= new Map();
        const key = JSON.stringify([this.venue, pair, agent.recipeKey, trainedAt]);
        if (this.lastNearMiss.get(key) !== x.ts) {
          this.lastNearMiss.set(key, x.ts);
          await this.#journalAgent(pair, agent, regime, x, qModel, q, 'drempel', reason);
        }
      }
      (this.agentNotes ??= []).push({ pair, q, thr: threshold, tf });
      return { buy: false, reason };
    }
    const why = Bot.explainReg(agent.entry, x.f);
    const whyTxt = why.length ? ` Vooral door: ${why.slice(0, 3).map((w) => `${w.label} ${w.text} (${w.effect > 0 ? '+' : ''}${w.effect.toFixed(2).replace('.', ',')})`).join(', ')}.` : '';
    talk.push(Bot.say('aitrader', 'AI-trader', `Ik wil ${pair} kopen: ik verwacht ${nl(q)}% na kosten${x.adjTxt} (ik koop vanaf ${nl(threshold)}%${this.#thrNote(agent)}, ${tf}-candles).${whyTxt}`));
    if (!this.agentAllowed(agent)) {
      const blocked = agent.stage === 'geblokkeerd';
      const why = blocked ? 'mijn recept is te riskant (te diepe terugval in de test), daar handel ik niet mee'
        : this.mode === 'live' ? this.#liveBlockedWhy(agent)
          : 'oefenen in paper staat uit';
      this.#whyNot('toelating', q, threshold);
      const reason = `AI-trader (${tf}): ik zie een kans (${nl(q)}% verwacht), maar ${why}`;
      this.agentReason[pair] = reason;
      this.think(`Ik zie een kans bij ${pair}: ik verwacht ${nl(q)}% na kosten.${whyTxt} Maar ${why}.`, pair, 'info');
      talk.push(Bot.say('gate', 'Toelating', `Niet kopen: ${why}.`, 'reject'));
      await this.#journalAgent(pair, agent, regime, x, qModel, q, 'toelating', reason);
      const e = explore ? await this.#exploreBuy(pair, agent, regime, x, q, talk, 'toelating') : null;
      if (e) return e;
      this.#agentChat(pair, 'buy', 'blocked', talk);
      return { buy: false, reason };
    }
    // Strategy Agent, volatiliteit: verloor dit recept in de eindtest aantoonbaar in de huidige
    // volatiliteit van deze coin, dan niet kopen (of een ander toegestaan recept dat daar niet verliest).
    // Zonder volStats (oudere leerserver) of zonder bekend volatiliteitsregime: gewoon doorgaan.
    const vol = x.volRegime;
    const volLoss = Number(this.strategy.agentVolGuard ?? 1) === 1 && vol ? volLoses(agent, vol) : null;
    if (volLoss) {
      const tried = [...(opts.volTried ?? []), agent.recipeKey ?? null];
      const lossTxt = `${volLoss.trades} trades, gem. ${volLoss.avgPct < 0 ? '−' : ''}${Math.abs(volLoss.avgPct).toFixed(2).replace('.', ',')}%`;
      const alt = agentParts(this.getAgent?.()).find((p) => p && p !== agent && !tried.includes(p.recipeKey ?? null)
        && this.agentAllowed(p) && !volLoses(p, vol));
      if (alt) {
        talk.push(Bot.say('strategy', 'Strategy Agent', `In ${VOL_LABEL[vol]} verloor recept ${agent.recipeKey ?? '–'} in de eindtest (${lossTxt}); ` +
          `ik gebruik recept ${alt.recipeKey ?? '–'}, dat daar niet verliest${alt.volStats?.[vol]?.trades ? ` (${alt.volStats[vol].trades} trades, gem. ${nl(Number(alt.volStats[vol].avgPct) || 0)}%)` : ''}.`));
        this.agentChoice ??= {};
        this.agentChoice[pair] = { ...this.agentChoice[pair], recipe: alt.recipeKey ?? null, why: 'volatiliteit' };
        // Zelfde candle opnieuw beoordelen met het andere recept.
        if (alt.timeframe === tf) delete this.agentTs[key];
        return this.#agentBuy(pair, alt, regime, { ...choice, why: 'volatiliteit' }, talk, { ...opts, volTried: tried });
      }
      this.#whyNot('volatiliteit', q, threshold);
      const reason = `Strategy Agent: in ${VOL_LABEL[vol]} verloor dit recept (${lossTxt})`;
      this.agentReason[pair] = reason;
      this.think(`Ik zie een kans bij ${pair} (${nl(q)}% verwacht), maar in ${VOL_LABEL[vol]} verloor dit recept in de eindtest (${lossTxt}). Ik koop niet.`, pair, 'warn');
      talk.push(Bot.say('strategy', 'Strategy Agent', `Niet kopen: ${pair} zit in ${VOL_LABEL[vol]}, en daar verloor recept ${agent.recipeKey ?? '–'} in de eindtest (${lossTxt}). Geen ander toegestaan recept dat daar niet verliest.`, 'reject'));
      await this.#journalAgent(pair, agent, regime, x, qModel, q, 'pauze', reason);
      const e = explore ? await this.#exploreBuy(pair, agent, regime, x, q, talk, 'pauze') : null;
      if (e) return e;
      this.#agentChat(pair, 'buy', 'blocked', talk);
      return { buy: false, reason };
    }
    // Risk Agent: is deze trade verantwoord, en met welke inzet?
    // Pauze na verliezen op rij: jouw instelling (0 = nooit), anders de standaard van de Risk Agent.
    const ls = Number(this.strategy.agentLossStreak);
    const ph = Number(this.strategy.agentPauseHours);
    const rules = { ...RISK, lossStreak: Number.isFinite(ls) ? ls : RISK.lossStreak, pauseHours: ph > 0 ? ph : RISK.pauseHours };
    const risk = assessRisk({ pair, trades: this.store.state.trades, choice, execLog: this.store.state.execLog ?? [], mode: this.mode, rules });
    // Live met "nooit kleiner dan mijn inzet": de Risk Agent halveert niet (blokkeren mag hij wel).
    if (!risk.block && this.mode === 'live' && Number(this.strategy.agentLiveSmallStart ?? 1) === 0 && risk.stakeFactor > 0 && risk.stakeFactor < 1) {
      risk.stakeFactor = 1;
      risk.notes = risk.notes.filter((n) => !/^halve inzet/.test(n)).concat('je eigen inzet (kleiner kopen staat bij jou uit)');
    }
    if (risk.block) {
      this.#whyNot(risk.kind ?? 'risico', q, threshold);
      const reason = `Risk Agent: ${risk.block}`;
      this.agentReason[pair] = reason;
      this.think(`Ik zie een kans bij ${pair} (${nl(q)}% verwacht), maar de Risk Agent houdt me tegen: ${risk.block}.`, pair, 'warn');
      talk.push(Bot.say('risk', 'Risk Agent', `Niet kopen: ${risk.block}.`, 'reject'));
      await this.#journalAgent(pair, agent, regime, x, qModel, q, 'risk', reason);
      const e = explore ? await this.#exploreBuy(pair, agent, regime, x, q, talk, 'risico') : null;
      if (e) return e;
      this.#agentChat(pair, 'buy', 'blocked', talk);
      return { buy: false, reason };
    }
    this.agentReason[pair] = null;
    this.#whyNot('wil kopen', q, threshold);
    talk.push(Bot.say('risk', 'Risk Agent', `Akkoord. ${risk.notes.length ? `${risk.notes.join('; ')}. ` : 'Volle inzet. '}` +
      `${lossStreak(this.store.state.trades)} verlies(zen) op rij van de AI-trader; geen pauze nodig.`, 'approve'));
    // Hoeveel zet hij in? Tussen jouw inzet en je maximale inzet, naar vertrouwen.
    const er = this.entryRisk();
    const size = Number(this.strategy.agentSizing ?? 1) === 1 && er.maxStakeEur > er.stakeEur && (risk.stakeFactor ?? 1) >= 1
      ? sizeStake({ base: er.stakeEur, max: er.maxStakeEur, q, threshold: threshold, choiceWhy: choice?.why, trades: this.store.state.trades })
      : null;
    if (size) {
      talk.push(Bot.say('risk', 'Inzet', `Ik zet ${fmtEur(size.stake)} in (jouw inzet ${fmtEur(er.stakeEur)}, maximaal ${fmtEur(er.maxStakeEur)}): ${size.notes.join('; ')}.`));
    }
    this.lastFeatures[pair] = { ts: x.ts, timeframe: tf, features: x.f, prob: null, at: Date.now() };
    const phase = regime ? ` Markt: ${REGIME_LABEL[regime]}${choice?.why === 'best' ? ', en dit recept doet het daar het best' : ''}.` : '';
    this.think(`Ik koop ${pair}: ik verwacht ${nl(q)}% na kosten${adjTxt} (ik koop vanaf ${nl(threshold)}%).${whyTxt}${phase}` +
      `${risk.notes.length ? ` Risk Agent: ${risk.notes.join('; ')}.` : ''} Wanneer ik verkoop beslis ik zelf, elke ${tf}-candle opnieuw.`, pair, 'doing');
    return {
      buy: true, why, regime: regime ?? regimeOf(x.f), talk,
      reason: `AI-trader (${tf}): verwacht ${nl(q)}% na kosten (drempel ${nl(threshold)}%)`,
      plan: { timeframe: tf, recipe: agent.recipeKey ?? null, expectedPct: +(x.qModel ?? q).toFixed(3), adjustedPct: +q.toFixed(3), version: agent.meta?.trainedAt ?? null, safetyStopPct: agent.safetyStopPct,
        maxHoldMinutes: agent.maxHoldCandles * tfMs / 60000, entryClose: x.close, marketRegime: regime, stakeFactor: risk.stakeFactor,
        threshold: threshold, volRegime: x.volRegime ?? null,
        ...(size && size.stake > er.stakeEur ? { sizeEur: size.stake, sizeFactor: size.factor } : {}) },
    };
  }

  // Elke nieuwe candle: is vasthouden nog de moeite waard? Zo niet: verkopen.
  async #agentExit(pair, position, price) {
    const a = position.agent;
    // Verkopen met dezelfde AI-trader (recept) die kocht.
    const agent = a.exitSnapshot ?? agentForRecipe(this.getAgent?.(), a.recipe);
    if (!agent || !this.strategy.agentMode) return false;
    position.highest = Math.max(position.highest ?? position.entryPrice, price);
    position.lowest = Math.min(position.lowest ?? position.entryPrice, price);
    // Uitschieter: de winstgrens beslist over verkopen, niet het model (noodstop en maximale duur blijven werken).
    const pump = pumpLevel(position, this.risk);
    if (pump != null) {
      (this.agentHold ??= {})[pair] = `Uitschieter: de winstgrens verkoopt (onder ${this.fmtQ(pump)}), het model van de AI-trader niet`;
      return false;
    }
    const tf = a.timeframe;
    const tfMs = (this.ex.parseTimeframe?.(tf) ?? 900) * 1000;
    if (a.lastTs && Date.now() < a.lastTs + 2 * tfMs) return false;
    const x = await this.#agentFeatures(pair, tf);
    if (!x || a.lastTs === x.ts) return false;
    a.lastTs = x.ts;
    const held = Math.max(0, Math.round((Date.now() - new Date(position.openedAt).getTime()) / tfMs));
    const pf = positionFeatures(position.entryPrice, x.close, position.highest, held);
    const cutoff = Math.min(Date.now(), x.ts + tfMs);
    const bias = this.mode === 'paper' && process.env.VETOBOT_ADAPTIVE === '1'
      ? exitBias(sample(this.store.state.trades, a.recipe, a.version, this.venue, cutoff), pair, x.candles, tfMs, cutoff) : 0;
    const q = predictRaw(agent.exit, { ...x.f, ...pf }) + bias;
    const nl = (v, d = 2) => `${v >= 0 ? '+' : ''}${v.toFixed(d).replace('.', ',')}`;
    // Geduld uit het recept (zelf uitgezocht op de leerserver): minstens zoveel candles vasthouden,
    // en pas verkopen als de verwachting van langer vasthouden onder -marge % zakt. De noodstop werkt altijd.
    const minHold = Math.max(1, Number(agent.minHoldCandles) || 1);
    const margin = Math.max(0, Number(agent.exitMarginPct) || 0);
    if (held < minHold) {
      (this.agentHold ??= {})[pair] = `AI-trader houdt vast: minstens ${minHold} candles (nu ${held}), verwacht nog ${nl(q)}%`;
      return false;
    }
    if (q >= -margin) {
      (this.agentHold ??= {})[pair] = `AI-trader houdt vast: verwacht nog ${nl(q)}% (nu ${nl(pf.posPnlPct)}%)${margin ? `, verkoopt pas onder ${nl(-margin)}%` : ''}`;
      return false;
    }
    const why = Bot.explainReg(agent.exit, { ...x.f, ...pf }, 3);
    this.think(`Ik verkoop ${pair}: van langer vasthouden verwacht ik ${nl(q)}%, dus ik neem nu ${nl(pf.posPnlPct)}%.` +
      (why.length ? ` Vooral door: ${why.map((w) => `${w.label} ${w.text}`).join(', ')}.` : ''), pair, 'doing');
    await this.#close(pair, `AI-trader verkoopt: vasthouden levert naar verwachting ${nl(q)}% op`);
    const t = this.store.state.trades[0];
    const ex = this.store.state.execLog?.[0];
    this.#agentChat(pair, position.explore ? 'exploreSell' : 'sell', 'sold', [
      Bot.say('aitrader', 'AI-trader', `Ik verkoop ${pair} (recept ${a.recipe ?? '–'}): van langer vasthouden verwacht ik ${nl(q)}%, nu sta ik op ${nl(pf.posPnlPct)}%.` +
        (why.length ? ` Vooral door: ${why.map((w) => `${w.label} ${w.text}`).join(', ')}.` : '')),
      ...(ex?.pair === pair && ex.side === 'sell' ? [Bot.say('execution', 'Execution Agent', `Verkocht op ${this.fmtQ(ex.price)}, ${ex.slipPct >= 0 ? `${ex.slipPct.toFixed(2).replace('.', ',')}% slechter` : `${(-ex.slipPct).toFixed(2).replace('.', ',')}% beter`} dan de koers vlak ervoor.`)] : []),
      ...(t?.pair === pair ? [Bot.say('result', 'Resultaat', `${nl(t.pnlPct)}% (${fmtSigned(t.pnlEur)}) na kosten; bij het kopen verwachtte ik ${nl(a.expectedPct ?? 0)}%.`, t.pnlEur >= 0 ? 'approve' : 'reject')] : []),
    ]);
    return true;
  }

  // Zelflerend kiezen. Per candle-tijd van de strategieën: zodra daar een nieuwe candle gesloten
  // is, rekent elk model van die candle-tijd de winstkans uit. Strategieën boven hun eigen drempel
  // "willen" kopen; de bandit kiest daaruit op basis van de beloningen tot nu toe.
  async #armSignal(pair, arms) {
    this.lastArmTs ??= {};
    this.lastArmReason ??= {};
    const willing = [];
    let best = null;
    let evaluated = 0;
    for (const tf of [...new Set(arms.map((x) => x.timeframe))]) {
      // Pas weer ophalen als er een nieuwe candle gesloten kan zijn (scheelt verzoeken bij Bitvavo).
      const seen = this.lastArmTs[`${pair}|${tf}`];
      const tfMs = (this.ex.parseTimeframe?.(tf) ?? 300) * 1000;
      if (seen && Date.now() < seen + 2 * tfMs) continue;
      const candles = await this.#closed(pair, tf, CANDLES_NEEDED).catch(() => null);
      const ts = candles?.at(-1)?.[0];
      if (!ts || this.lastArmTs[`${pair}|${tf}`] === ts) continue; // deze candle al bekeken
      this.lastArmTs[`${pair}|${tf}`] = ts;
      (this.lastArmClose ??= {})[`${pair}|${tf}`] = candles.at(-1)[4];
      const btc = pair === this.btcPair ? candles : await this.#closed(this.btcPair, tf, CANDLES_NEEDED).catch(() => null);
      const f = computeFeatures(candles, { btc, micro: this.getMicro?.(pair) });
      if (!f) continue;
      evaluated++;
      for (const a of arms.filter((x) => x.timeframe === tf)) {
        let prob = null;
        try { prob = predict(a.model, f) * 100; } catch { prob = null; }
        if (prob == null) continue;
        const min = (a.minProb ?? 0.5) * 100;
        const x = { a, prob, min, f, ts, tf };
        if (prob >= min) willing.push(x);
        if (!best || prob - min > best.prob - best.min) best = x;
      }
    }
    if (!evaluated) return { buy: false, reason: this.lastArmReason[pair] ?? 'Zelflerend: wacht op een nieuwe candle' };
    // Elke strategie die wil kopen krijgt een schaduwtrade: daar leert de bandit ook van.
    for (const x of willing) {
      const entry = x.f && this.lastArmClose?.[`${pair}|${x.tf}`];
      if (entry) this.bandit.addShadow({ key: x.a.key, pair, entry, at: Date.now(), targetPct: x.a.targetPct, stopPct: x.a.stopPct, holdMinutes: x.a.holdMinutes });
    }
    // Voor de samenvatting na deze check.
    this.armNotes ??= [];
    this.armNotes.push({ pair, willing: willing.length, best });
    const hold = (m) => (m >= 60 ? `${+(m / 60).toFixed(1)} uur` : `${m} min`);
    const name = (a) => `${a.timeframe} +${a.targetPct}% / −${a.stopPct}%, max ${hold(a.holdMinutes)}`;
    if (!willing.length) {
      const reason = `Zelflerend: geen van de ${arms.length} strategieën ziet nu een kans` +
        (best ? ` (dichtstbij: ${name(best.a)}, ${best.prob.toFixed(0)}% bij minimaal ${best.min.toFixed(0)}%)` : '');
      this.lastArmReason[pair] = reason;
      return { buy: false, reason };
    }
    // Wie mag echt kopen? Bevestigde strategieën altijd; proefstrategieën alleen in paper (als
    // dat aan staat); verkenning nooit (alleen schaduwtrades).
    const mayTrade = (a) => !a.stage || a.stage === 'bevestigd' || (a.stage === 'proef' && this.mode === 'paper' && this.strategy.mlTrialPaper !== 0);
    const traders = willing.filter((x) => mayTrade(x.a));
    if (!traders.length) {
      const names = willing.map((x) => `${name(x.a)} (${x.a.stage})`).join('; ');
      const reason = `Zelflerend: ${willing.length === 1 ? 'een strategie' : `${willing.length} strategieën`} wil kopen, maar alleen als oefening: ${names}. Ik volg het als schaduwtrade.`;
      this.lastArmReason[pair] = reason;
      this.think(`${willing.length === 1 ? 'Een kandidaat-strategie' : `${willing.length} kandidaat-strategieën`} ziet een kans: ${names}. ` +
        `${this.mode === 'live' ? 'Live' : 'Hiermee'} koop ik nog niet echt, maar ik volg ze als schaduwtrade en leer van de uitkomst.`, pair, 'doing');
      return { buy: false, reason };
    }
    const choice = this.bandit.pick(traders.map((x) => x.a.key));
    const w = traders.find((x) => x.a.key === choice.key);
    this.lastFeatures[pair] = { ts: w.ts, timeframe: w.tf, features: w.f, prob: w.prob, at: Date.now() };
    let why = [];
    try {
      why = explain(w.a.model, w.f).map((x) => ({ key: x.key, label: x.label, text: x.text, effect: +x.effect.toFixed(1) }));
    } catch {
      why = [];
    }
    const reason = `Zelflerend: strategie ${name(w.a)} ziet ${w.prob.toFixed(0)}% kans (min. ${w.min.toFixed(0)}%)` +
      (w.a.stage && w.a.stage !== 'bevestigd' ? ` [${w.a.stage}]` : '') +
      (traders.length > 1 ? `, gekozen uit ${traders.length} die wilden kopen` : '');
    this.lastArmReason[pair] = null;
    const nl = (v, d = 2) => v.toFixed(d).replace('.', ',');
    this.think(`${traders.length > 1 ? `${traders.length} strategieën willen kopen. Ik kies` : 'Eén strategie wil kopen:'} ${name(w.a)}${w.a.stage && w.a.stage !== 'bevestigd' ? ` (${w.a.stage}, paper)` : ''}, ${nl(w.prob, 0)}% kans` +
      ` (verwachte beloning ${choice.mean >= 0 ? '+' : ''}${nl(choice.mean)}% per trade, na ${this.bandit.stats(w.a.key).trades} trades).` +
      (why.length ? ` Vooral door: ${Bot.whyText(why)}.` : '') + ' Nu vraag ik de AI om een tweede mening.', pair, 'doing');
    return {
      buy: true, prob: w.prob, why, reason, regime: regimeOf(w.f),
      plan: { key: w.a.key, timeframe: w.tf, stopLossPct: w.a.stopPct, takeProfitPct: w.a.targetPct, maxHoldMinutes: w.a.holdMinutes,
        minProb: w.min, estimatePct: +choice.mean.toFixed(3), options: traders.length, stage: w.a.stage ?? 'bevestigd' },
    };
  }

  // ---------- Gegevens voor de AI ----------
  // Kosten van een volledige ronde in %, met limietorders en (in paper) slippage.
  #roundCostPct() {
    const r = this.risk;
    const slip = this.mode === 'paper' ? (r.slippagePct ?? 0) : 0;
    return r.limitOrders ? (r.makerFeePct ?? r.feePct ?? 0) + (r.feePct ?? 0) + slip : ((r.feePct ?? 0) + slip) * 2;
  }

  // Stop, take-profit en kosten als getallen, zodat de AI exact in R kan rekenen.
  #aiRisk(plan = null) {
    const r = plan ? { ...this.risk, stopLossPct: plan.stopLossPct, takeProfitPct: plan.takeProfitPct, atrStopMult: 0, trailingStopPct: 0 } : this.risk;
    return {
      stopLossPct: r.stopLossPct, atrStopMult: r.atrStopMult, takeProfitPct: r.takeProfitPct,
      trailingStopPct: r.trailingStopPct, aiExitMinPct: r.aiExitMinPct, roundCostPct: this.#roundCostPct(),
    };
  }

  // Grenzen voor de harde filters van de AI-controleur (vast op 'normaal').
  #aiFilters() {
    return { label: 'normaal', adxMin: 18, volMin: 0.6, rsiMax: 75, atrMax: 3.5, greensMax: 5, costRMax: 0.5, evMinR: 0.15, chopHard: true, btcHard: false };
  }

  // Eerdere AI-beslissingen in deze coin met hoe het afliep, voor de feedback-lus.
  #aiHistory(pair) {
    const trades = this.store.state.trades.filter((t) => t.pair === pair);
    return this.store.state.decisions
      .filter((d) => d.pair === pair && (d.outcome === 'approved' || d.outcome === 'vetoed') && !d.aiError)
      .slice(0, 6)
      .map((d) => {
        if (d.outcome !== 'approved') return { decision: 'reject', reason: d.reason };
        // De trade die na deze goedkeuring geopend werd.
        const t = trades.find((x) => x.openedAt && Date.parse(x.openedAt) >= Date.parse(d.at) - 60000 && Date.parse(x.openedAt) - Date.parse(d.at) < 10 * 60000);
        const open = this.store.state.positions[pair];
        const outcome = t ? (t.pnlEur > 0 ? 'winst' : 'verlies') : open && Date.parse(open.openedAt) >= Date.parse(d.at) - 60000 ? 'staat nog open' : 'niet gekocht';
        return { decision: 'approve', reason: d.reason, outcome, resultPct: t ? t.pnlPct : null };
      });
  }

  // Winrate en gemiddelde R van de strategie over alle coins (laatste 50 trades).
  #setupStats() {
    const t = this.store.state.trades.slice(0, 50).filter((x) => Number.isFinite(x.pnlPct));
    if (t.length < 5) return null;
    const stop = this.risk.stopLossPct > 0 ? this.risk.stopLossPct : null;
    const avgPct = t.reduce((a, x) => a + x.pnlPct, 0) / t.length;
    return { trades: t.length, winRate: (t.filter((x) => x.pnlPct > 0).length / t.length) * 100, avgR: stop ? avgPct / stop : null };
  }

  // Korte omschrijving van fees, stops en uitstap, voor de AI.
  #tradePlan(plan = null) {
    // Met een gekozen strategie (zelflerend): die stop, dat doel en die duur, geen ATR/trailing.
    const r = plan ? { ...this.risk, stopLossPct: plan.stopLossPct, takeProfitPct: plan.takeProfitPct, maxHoldMinutes: plan.maxHoldMinutes, atrStopMult: 0, trailingStopPct: 0 } : this.risk;
    const pctTxt = (v) => `${parseFloat(Number(v).toFixed(2))}%`;
    // Met limietorders: kopen tegen maker-fee, verkopen deels maker (winst nemen) en deels taker (stops).
    const fees = r.limitOrders
      ? (r.makerFeePct ?? r.feePct ?? 0) + (r.feePct ?? 0) + (this.mode === 'paper' ? (r.slippagePct ?? 0) : 0)
      : (r.feePct ?? 0) * 2 + (this.mode === 'paper' ? (r.slippagePct ?? 0) * 2 : 0);
    const parts = [`kosten per ronde (kopen + verkopen) ± ${pctTxt(fees)}`];
    parts.push(r.atrStopMult > 0 ? `stop-loss ${r.atrStopMult}× ATR` : r.stopLossPct > 0 ? `stop-loss −${pctTxt(r.stopLossPct)}` : 'geen stop-loss');
    if (r.takeProfitPct > 0) parts.push(`take-profit +${pctTxt(r.takeProfitPct)}`);
    if (r.trailingStopPct > 0) parts.push(`trailing stop ${pctTxt(r.trailingStopPct)} onder de top`);
    if (r.aiExitMinPct > 0) parts.push(`winst nemen vanaf ± +${pctTxt(r.aiExitMinPct)} als het momentum afneemt`);
    return parts.join(', ');
  }

  // Limietorder gebruiken? Alleen als het aan staat; stop-losses en handmatig sluiten altijd market.
  #orderOpts(reason = null) {
    const r = this.risk;
    if (!r.limitOrders) return {};
    // 2 = alleen bij winst nemen; kopen gaat dan direct met een market order.
    if (r.limitOrders === 2 && !reason) return {};
    if (reason && /^(Stop-loss|ATR-stop|Trailing stop|Winst vastgezet|Handmatig)/.test(reason)) return {};
    return { limit: true, waitSec: r.limitWaitSec > 0 ? r.limitWaitSec : 20 };
  }

  // Geen dubbele orders: loopt er voor deze coin al een order, of staat er al een positie, dan niets doen.
  async #open(pair, reason, indicators = null) {
    // De bot sluit af (update/herstart): geen nieuwe aankopen meer beginnen.
    if (this.shuttingDown) {
      this.#event('warn', pair, 'Niet gekocht: de bot sluit af');
      return BUSY;
    }
    if (this.ordering.has(pair) || this.store.state.positions[pair]) {
      this.#event('warn', pair, 'Niet gekocht: er loopt al een order of er staat al een positie voor deze coin');
      return BUSY;
    }
    // Harde limieten nog één keer vlak voor de order, wat de AI ook besliste: noodstop/daglimiet en het maximum aantal trades.
    const hard = this.store.state.halted ? `Handel gepauzeerd: ${this.store.state.halted.reason}`
      : !indicators?.agent?.explore && Object.values(this.store.state.positions).filter((p) => !p?.explore).length >= this.risk.maxOpenTrades
        ? `Maximum van ${this.risk.maxOpenTrades} open trades bereikt` : this.#buyBlockText();
    if (hard) {
      this.#event('warn', pair, `Niet gekocht: ${hard}`);
      return BUSY;
    }
    this.ordering.add(pair);
    try {
      return await this.#placeBuy(pair, reason, indicators);
    } catch (err) {
      // Live en geen duidelijke weigering (time-out, verbinding weg, order niet gevuld): misschien is er bij
      // Bitvavo wél gekocht, zonder positie in de bot. Niets nieuws kopen tot de saldocontrole (volgende check).
      if (this.broker.mode === 'live' && !this.store.state.positions[pair] && !isOrderRefusal(err)) {
        this.buyUncertain = { pair, at: Date.now(), error: String(err?.message ?? err).slice(0, 200) };
        this.#event('warn', pair, `Aankoop onzeker: ${this.buyUncertain.error}. Geen nieuwe aankopen tot de saldocontrole bij de volgende check.`);
      }
      throw err;
    } finally {
      this.ordering.delete(pair);
    }
  }

  async #placeBuy(pair, reason, indicators) {
    this.#step(`${pair}: kopen`);
    const stakeInfo = this.stakeInfo();
    // Risk Agent: bij weinig bewijs een kleinere inzet.
    const sized = indicators?.agent?.sizeEur > stakeInfo.effective ? indicators.agent.sizeEur : 0;
    let stake = riskStake(Math.max(stakeInfo.effective, sized), indicators?.agent?.stakeFactor ?? 1);
    // Een grotere inzet van de AI-trader nooit boven wat er vrij is (saldo en budgetplafond).
    if (sized) {
      const r = this.risk;
      const free = this.broker.mode === 'live' ? (this.liveBalance?.eurFree ?? stake) * 0.99 : this.store.state.balanceEur;
      const inUse = Object.values(this.store.state.positions).reduce((x, p) => x + (p.costEur ?? 0), 0);
      const budget = this.broker.mode === 'live' && r.liveBudgetEur > 0 ? r.liveBudgetEur - inUse : Infinity;
      stake = Math.max(Math.min(stake, stakeInfo.effective), Math.floor(Math.min(stake, free, budget) * 100) / 100);
    }
    // Harde grens: nooit boven je maximale inzet (of je eigen inzet als die hoger is), wat de AI-trader ook kiest.
    if (this.risk.maxStakeEur > 0) stake = Math.min(stake, Math.max(stakeInfo.effective, this.risk.maxStakeEur));
    // De verkenner koopt altijd met de kleinste inzet.
    if (indicators?.agent?.explore) stake = Math.min(stake, LIVE_MIN_STAKE_EUR);
    // Live begint de AI-trader met de kleinste inzet, tot hij live 20 trades met gemiddeld winst heeft.
    // Op eigen risico geldt altijd je eigen inzet; de kleinste start is ook uit te zetten.
    if (this.broker.mode === 'live' && indicators?.agent && !this.settings.agentLive.risky?.[indicators.agent.recipe]
      && Number(this.strategy.agentLiveSmallStart ?? 1) === 1) {
      const lt = this.store.state.trades.filter((t) => t.agent);
      const avg = lt.length ? lt.reduce((x, t) => x + (t.pnlPct ?? 0), 0) / lt.length : 0;
      if (lt.length < LIVE_AGENT_PROVEN || avg <= 0) stake = Math.min(stake, LIVE_MIN_STAKE_EUR);
    }
    // Uit ("nooit kleiner dan mijn inzet"): live nooit onder je eigen inzet kopen, ook niet als de Risk Agent bij
    // weinig bewijs de inzet wil halveren. Je maximale inzet en het vrije saldo blijven de bovengrens.
    if (this.broker.mode === 'live' && indicators?.agent && !indicators.agent.explore
      && Number(this.strategy.agentLiveSmallStart ?? 1) === 0 && stake < stakeInfo.effective) {
      stake = stakeInfo.effective;
    }
    // Live: nooit zo klein kopen dat de positie na een daling tot de noodstop onder het minimum van Bitvavo
    // (€ 5 per order) zakt. Anders kan hij niet meer verkocht worden en krijgt hij ook geen stop bij Bitvavo.
    let sellableNote = '';
    if (this.broker.mode === 'live') {
      const stopPct = Number(indicators?.agent?.safetyStopPct) > 0 ? indicators.agent.safetyStopPct : this.risk.stopLossPct;
      // Bitvavo: € 5 (zoals altijd). Andere beurs: het minimum van deze markt (limits.cost.min / limits.amount.min) in euro.
      const px = this.venue === 'bitvavo' ? null : await fetchPrice(this.ex, pair).catch(() => null);
      const floor = this.venue === 'bitvavo' ? sellableStake(stopPct) : sellableStake(stopPct, this.minOrderEur(pair, px));
      if (stake < floor) {
        sellableNote = `, inzet verhoogd van ${fmtEur(stake)} naar ${fmtEur(floor)} zodat hij bij de noodstop nog boven het minimum van ${this.venueLabel} blijft`;
        stake = floor;
      }
    }
    const opts = this.#orderOpts();
    if (opts.limit) this.#step(`${pair}: limietorder, wacht max. ${opts.waitSec} sec op vulling`);
    const expected = await fetchPrice(this.ex, pair).catch(() => null);
    const fill = await this.broker.buy(pair, stake, opts);
    if (!fill) {
      this.#event('info', pair, `Limietorder niet gevuld binnen ${opts.waitSec} sec: de koers liep weg, aankoop overgeslagen`);
      return false;
    }
    if (this.tickStats) this.tickStats.opened++;
    this.#execution(pair, 'buy', expected, fill);
    if (this.broker.mode === 'paper') this.store.state.balanceEur -= fill.costEur;
    // Live: het saldo pas aan het eind van de ronde opnieuw ophalen; tot dan zelf bijhouden, anders
    // denkt een tweede aankoop in dezelfde ronde dat het geld er nog is (en weigert Bitvavo de order).
    else if (this.liveBalance) {
      this.liveBalance.eurFree = Math.max(0, this.liveBalance.eurFree - fill.costEur);
      // Ook het totaal (de portefeuille is totaal + posities): anders telde een aankoop dubbel tot de volgende saldo-ophaling.
      if (Number.isFinite(this.liveBalance.eurTotal)) this.liveBalance.eurTotal = Math.max(0, this.liveBalance.eurTotal - fill.costEur);
      if (this.liveBalance.quote && Number.isFinite(fill.costQuote)) this.liveBalance.quoteFree = Math.max(0, this.liveBalance.quoteFree - fill.costQuote);
    }
    this.store.state.positions[pair] = {
      pair,
      openedAt: new Date().toISOString(),
      entryPrice: fill.price,
      amount: fill.amount,
      costEur: fill.costEur,
      entryFeeEur: fill.feeEur,
      reason,
      highest: fill.price,
      lowest: fill.price,
      atrAtEntry: indicators?.atr ?? null,
      entrySlipPct: slippagePct('buy', indicators?.agent?.entryClose ?? expected, fill.price),
      // Beurs in USDT: ook wat de aankoop in USDT kostte en tegen welke koers naar euro is omgerekend.
      ...(fill.quote ? { venue: this.venue, quote: fill.quote, costQuote: fill.costQuote, entryFeeQuote: fill.feeQuote, entryEurRate: fill.eurRate } : {}),
    };
    // AI-trader: hij beslist zelf wanneer hij verkoopt; alleen de noodstop en maximale duur als vangnet.
    if (indicators?.agent) {
      const g = indicators.agent;
      this.store.state.positions[pair].agent = { timeframe: g.timeframe, version: g.version, expectedPct: g.expectedPct, adjustedPct: g.adjustedPct, recipe: g.recipe ?? null,
        marketRegime: g.marketRegime ?? null, ...(g.sizeFactor != null ? { sizeFactor: g.sizeFactor } : {}), ...(g.explore ? { explore: true, exploreWhy: g.exploreWhy ?? null } : {}) };
      const source = agentForRecipe(this.getAgent?.(), g.recipe);
      if (source?.exit && source.recipeKey === g.recipe && source.meta?.trainedAt === g.version) {
        this.store.state.positions[pair].agent.exitSnapshot = {
          exit: source.exit, minHoldCandles: source.minHoldCandles, exitMarginPct: source.exitMarginPct,
        };
      }
      if (g.explore) this.store.state.positions[pair].explore = true;
      this.store.state.positions[pair].plan = { key: null, stopLossPct: g.safetyStopPct, takeProfitPct: 0, maxHoldMinutes: g.maxHoldMinutes };
    }
    // Zelflerend gekozen strategie: eigen stop, doel en duur voor deze trade.
    if (indicators?.mlArm) {
      const a = indicators.mlArm;
      this.store.state.positions[pair].plan = { key: a.key, stopLossPct: a.stopLossPct, takeProfitPct: a.takeProfitPct, maxHoldMinutes: a.maxHoldMinutes };
    }
    // Kenmerken van het signaal bewaren (hooguit 30 min oud), voor de feedback naar de trainer.
    const lf = this.lastFeatures[pair];
    if (lf && Date.now() - lf.at < 30 * 60 * 1000 && lf.timeframe) {
      this.store.state.positions[pair].ml = { ts: lf.ts, timeframe: lf.timeframe, features: lf.features, prob: lf.prob };
    }
    delete this.lastFeatures[pair];
    // Live: meteen een stop-order bij Bitvavo zelf op de noodstop (mislukt dat, dan blijft de positie gewoon bewaakt).
    await this.#placeExchangeStop(pair, this.store.state.positions[pair]);
    // Meteen opslaan: na een crash later in de check mag een echte positie niet verloren gaan.
    this.#saveNow(pair);
    this.#event('info', pair, `Gekocht:${fmtAmount(fill.amount)} @ ${this.fmtQ(fill.price)} (${this.broker.mode}${fill.limit ? `, limietorder${fill.partial ? ', deels gevuld' : ''}` : ''})` +
      (stakeInfo.extra > 0 ? `, inzet ${fmtEur(stake)} waarvan ${fmtEur(stakeInfo.extra)} herinvesteerde winst` : '') +
      (stake < stakeInfo.effective ? `, inzet verlaagd naar ${fmtEur(stake)} door de Risk Agent` : '') + sellableNote);
    // Volgers laten meedoen (alleen gezet op de bot van de leider).
    this.onTrade?.('open', { pair, reason, indicators });
    this.#notify('trades', {
      title: `Gekocht: ${pair}`,
      message: reason,
      level: this.broker.mode === 'live' ? 'live' : 'info',
      fields: [
        { name: 'Koers', value: this.fmtQ(fill.price) },
        { name: 'Inzet', value: fmtEur(fill.costEur) },
        { name: 'Hoeveelheid', value: `${fmtAmount(fill.amount)} ${pair.split('/')[0]}` },
      ],
    });
  }

  // Stop-loss, ATR-stop, trailing stop en take-profit op de actuele koers. Geeft de reden
  // terug als de positie gesloten moet worden, anders null. Werkt het hoogste punt bij.
  #exitReason(position, price, risk) {
    // Positie geopend met een zelflerend gekozen strategie: die regels gelden voor deze trade.
    if (position.plan) {
      risk = { ...risk, stopLossPct: planStopPct(position, this.risk) ?? 0, takeProfitPct: position.plan.takeProfitPct,
        maxHoldMinutes: position.plan.maxHoldMinutes, atrStopMult: 0, trailingStopPct: 0 };
    }
    const changePct = ((price - position.entryPrice) / position.entryPrice) * 100;
    position.highest = Math.max(position.highest ?? position.entryPrice, price);
    position.lowest = Math.min(position.lowest ?? position.entryPrice, price);
    const fromTop = ((price - position.highest) / position.highest) * 100;
    // ATR-stop vervangt de vaste stop-loss als hij aan staat én bij de aankoop een ATR bekend was.
    const atrStop = risk.atrStopMult > 0 && position.atrAtEntry ? position.entryPrice - risk.atrStopMult * position.atrAtEntry : null;
    // 0 = uit
    // Maximale tijd in een positie: daarna verkopen, ook zonder signaal (0 = uit).
    const heldMin = position.openedAt ? (Date.now() - Date.parse(position.openedAt)) / 60000 : 0;
    const timeUp = risk.maxHoldMinutes > 0 && heldMin >= risk.maxHoldMinutes;
    // Uitschieter: meeschuivende winstgrens (alleen AI-trader, zie safety.js).
    const pump = this.#pumpUpdate(position, risk);
    return atrStop != null && price <= atrStop ? `ATR-stop (${changePct.toFixed(2)}%, stop op ${this.fmtQ(atrStop)})`
      : atrStop == null && risk.stopLossPct > 0 && changePct <= -risk.stopLossPct ? `Stop-loss (${changePct.toFixed(2)}%)`
      : risk.trailingStopPct > 0 && fromTop <= -risk.trailingStopPct ? `Trailing stop (${fromTop.toFixed(2)}% vanaf top ${this.fmtQ(position.highest)}, resultaat ${changePct.toFixed(2)}%)`
      : pump != null && price <= pump ? `Winst vastgezet bij uitschieter (top ${fmtPct(position.pump.topPct)}, nu ${fmtPct(changePct)})`
      : risk.takeProfitPct > 0 && changePct >= risk.takeProfitPct ? `Take-profit (${changePct.toFixed(2)}%)`
      : timeUp ? `Tijdslimiet: ${Math.round(heldMin)} min in de positie (resultaat ${changePct.toFixed(2)}%)` : null;
  }

  // Uitschieter: winstgrens bijwerken (aanzetten vanaf pumpTriggerPct winst, daarna alleen omhoog).
  // Geeft het niveau, of null als hij niet aan staat (of uit staat in de instellingen).
  #pumpUpdate(position, risk) {
    const lvl = pumpLevel(position, risk);
    if (lvl == null) return null;
    const entry = position.entryPrice;
    const topPct = +((position.highest / entry - 1) * 100).toFixed(3);
    const levelPct = +((lvl / entry - 1) * 100).toFixed(3);
    if (!position.pump) {
      position.pump = { since: new Date().toISOString(), level: lvl, topPct, levelPct };
      this.#event('info', position.pair ?? null, `Uitschieter: ${fmtPct(topPct)} winst, de winstgrens staat aan. De bot verkoopt als de koers onder ` +
        `${this.fmtQ(lvl)} (${fmtPct(levelPct)}) zakt; die grens schuift mee omhoog met de top. Het model van de AI-trader verkoopt zolang niet zelf.`);
    } else Object.assign(position.pump, { level: lvl, topPct, levelPct });
    return lvl;
  }

  // Regels eerst, daarna eventueel de AI (winst nemen). Geeft true als de positie is gesloten.
  async #manageExit(pair, position, price, risk) {
    if (!(Number.isFinite(price) && price > 0)) return false; // geen koers: niets beslissen
    const exit = this.#exitReason(position, price, risk) ?? (await this.#aiExit(pair, position, price, risk));
    // Live met winstgrens: de stop bij Bitvavo mee omhoog (kan de positie sluiten als die stop intussen afging).
    if (!exit) return position.pump || position.agent ? this.#raisePumpStop(pair, position, price) : false;
    if ((await this.#close(pair, exit)) === BUSY) return false;
    this.pairStatus[pair] = {
      ...this.pairStatus[pair], at: new Date().toISOString(), price, signal: 'sell',
      reason: exit, inPosition: false, positionChangePct: null, error: null,
    };
    return true;
  }

  // AI laten beslissen of de winst nu genomen moet worden. Alleen boven de ingestelde winst,
  // hooguit eens per zoveel minuten per positie, en niet voor volgers (die verkopen mee met de leider).
  // Geeft de verkoopreden terug, of null.
  async #aiExit(pair, position, price, risk) {
    if (this.following || !(risk.aiExitMinPct > 0)) return null;
    // Posities van de AI-trader: hij beslist zelf wanneer hij verkoopt (de noodstop en de maximale
    // duur zijn het vangnet). De AI-winstcheck is voor de overige posities (zelflerende strategieën, oudere posities).
    if (position.agent) return null;
    const changePct = ((price - position.entryPrice) / position.entryPrice) * 100;
    if (!Number.isFinite(changePct) || changePct < risk.aiExitMinPct) return null;
    const chain = this.aiChain();
    if (!chain.some((c) => c.apiKey)) return null;
    const everyMs = (risk.aiExitEveryMin > 0 ? risk.aiExitEveryMin : 3) * 60000;
    if (position.aiExit?.at && Date.now() - Date.parse(position.aiExit.at) < everyMs) return null;
    position.aiExit = { at: new Date().toISOString(), decision: null, reason: null };
    this.#step(`${pair}: AI vragen of de winst genomen moet worden`);
    const timeframe = this.timeframe;
    const candles = await fetchClosedCandles(this.ex, pair, timeframe, 60, { includeOpen: true }).catch(() => []);
    const ind = candles.length ? marketIndicators(candles) : null;
    if (this.tickStats) this.tickStats.aiCalls++;
    const r = await askExitChain(chain, { pair, timeframe, position, price, indicators: ind, recentCandles: candles.slice(-12), feePct: risk.feePct, risk: this.#aiRisk() });
    if (r.error) {
      this.#event('warn', pair, `AI-winstcheck mislukt, de regels blijven gelden: ${r.reason}`);
      return null;
    }
    position.aiExit = { at: position.aiExit.at, decision: r.decision, reason: r.reason, provider: r.provider };
    this.store.save();
    if (r.decision === 'sell') return `AI neemt winst (${changePct.toFixed(2)}%): ${r.reason}`;
    this.#event('info', pair, `AI houdt vast bij ${changePct.toFixed(2)}% winst: ${r.reason}`);
    return null;
  }

  // Snelle bewaking van open posities tussen de checks door: alleen koersen ophalen en
  // stops, take-profit en de AI-winstcheck toepassen. Slaat over als er al een check loopt.
  async watchPositions() {
    if (this.running || this.watching || this.tickQueued) return 0;
    if (!Object.keys(this.store.state.positions).length && !(this.mode === 'paper' && this.store.state.explorations?.length)) return 0;
    this.watching = true;
    let closed = 0;
    try {
      await this.#exclusive(async () => {
        const risk = this.risk;
        const exploring = this.mode === 'paper' && Boolean(this.store.state.explorations?.length);
        let changed = exploring;
        let failed = 0;
        let firstError = null;
        for (const pair of Object.keys(this.store.state.positions)) {
          const position = this.store.state.positions[pair];
          if (!position) continue;
          try {
            const price = await fetchPrice(this.ex, pair);
            this.health.positionChecked(pair);
            this.health.exchangeOk();
            // Een nieuw hoogste punt (voor de trailing stop) moet bewaard blijven.
            if (price > (position.highest ?? position.entryPrice)) changed = true;
            // Net zo het laagste punt (voor de MAE in het leerdagboek).
            if (price < (position.lowest ?? position.entryPrice)) changed = true;
            if (await this.#manageExit(pair, position, price, risk)) {
              closed++;
              changed = true;
              continue;
            }
            this.pairStatus[pair] = {
              ...this.pairStatus[pair], pair, price, inPosition: true,
              positionChangePct: ((price - position.entryPrice) / position.entryPrice) * 100,
            };
          } catch (err) {
            failed++;
            firstError ??= `${pair}: ${err.message}`;
            this.health.positionFailed(pair, err);
            if (isNetworkError(err)) this.health.exchangeFailed(err);
            this.#event('error', pair, `Positie bewaken: ${err.message}`);
          }
        }
        this.health.watchFinished(failed, firstError);
        await this.#settleExplorations();
        // Alleen opslaan als er iets veranderde (verkoop, nieuw hoogste punt, AI-winstcheck).
        if (changed) this.store.save();
      });
    } finally {
      this.watching = false;
      if (!this.running) this.#step(null);
    }
    return closed;
  }

  // Execution Agent: hoe goed werd de order uitgevoerd? Prijs t.o.v. de koers vlak ervoor.
  #execution(pair, side, expected, fill) {
    const slip = slippagePct(side, expected, fill?.price);
    if (slip == null) return;
    const log = (this.store.state.execLog ??= []);
    log.unshift({ at: new Date().toISOString(), pair, side, mode: this.broker.mode, expected, price: fill.price, slipPct: +slip.toFixed(4),
      limit: Boolean(fill.limit), partial: Boolean(fill.partial) });
    log.length = Math.min(log.length, 100);
    if (slip > 0.3) {
      this.think(`Execution Agent: mijn ${side === 'buy' ? 'aankoop' : 'verkoop'} van ${pair} kwam ${slip.toFixed(2).replace('.', ',')}% slechter uit dan de koers vlak ervoor.`, pair, 'warn');
    }
  }

  // Wat het team achter de AI-trader nu ziet en doet, voor het dashboard.
  agentTeam() {
    const trades = this.#learningTrades();
    const streak = lossStreak(this.store.state.trades);
    return {
      market: Object.fromEntries(Object.entries(this.marketRegimes ?? {}).map(([p, x]) => [p, x.regime])),
      choice: this.agentChoice ?? {},
      risk: { lossStreak: streak, rules: RISK },
      execution: execSummary(this.store.state.execLog ?? []),
      rewards: rewardSummary(trades),
      whyNot: this.agentWhySummary(),
      learning: (() => {
        const c = this.learnCorr ?? onlineCorrection(trades);
        const coins = Object.entries(c.coins).filter(([, x]) => Math.abs(x.adj) >= 0.01).sort((a, b) => Math.abs(b[1].adj) - Math.abs(a[1].adj)).slice(0, 5)
          .map(([pair, x]) => ({ pair, n: x.n, adj: +x.adj.toFixed(3) }));
        return { trades: c.trades, rejected: c.rejected ?? 0, edges: LEARN.edges, bins: c.bins.map((b) => ({ n: b.n, adj: +b.adj.toFixed(3) })), coins };
      })(),
      explorer: (() => {
        const ex = trades.filter((t) => t.agent?.explore);
        const open = Object.values(this.store.state.positions).filter((p) => p?.explore).length + (this.store.state.explorations?.length ?? 0);
        // Per soort verkennen: hoe liep het af, en vergeleken met wat de AI-trader verwachtte?
        const byWhy = {};
        for (const t of ex) {
          const w = (byWhy[t.agent.exploreWhy ?? 'onbekend'] ??= { n: 0, sum: 0, exp: 0, nExp: 0 });
          w.n++;
          w.sum += t.pnlPct ?? 0;
          if (Number.isFinite(t.agent.expectedPct)) { w.exp += t.pnlPct - t.agent.expectedPct; w.nExp++; }
        }
        const kinds = Object.entries(byWhy).map(([why, w]) => ({ why, n: w.n, avgPct: +(w.sum / w.n).toFixed(3), vsExpected: w.nExp ? +(w.exp / w.nExp).toFixed(3) : null }));
        return { on: this.#exploring(this.getAgent?.()), trades: ex.length, open, wins: ex.filter((t) => t.pnlEur > 0).length,
          avgPct: ex.length ? +(ex.reduce((a, t) => a + (t.pnlPct ?? 0), 0) / ex.length).toFixed(3) : null, kinds, skipped: this.exploreSkips ?? {} };
      })(),
    };
  }

  // Geen tweede verkoop van dezelfde positie: loopt er al een order voor deze coin (of is er geen positie), dan niets doen.
  async #close(pair, reason) {
    const pos = this.store.state.positions[pair];
    if (!pos || this.ordering.has(pair)) return BUSY;
    this.ordering.add(pair);
    try {
      return await this.#placeSell(pair, reason, pos);
    } finally {
      this.ordering.delete(pair);
    }
  }

  // ---------- Stop-loss bij Bitvavo zelf (alleen live) ----------
  // Na elke live aankoop zet de bot een stop-order bij Bitvavo op de noodstop van de positie, zodat
  // die ook beschermd is als de bot offline is. Vóór elke eigen verkoop annuleert hij die order weer.
  get exchangeStopEnabled() {
    return this.mode === 'live' && Number(this.risk.exchangeStop ?? 1) === 1;
  }

  async #placeExchangeStop(pair, pos, { raisedFrom = null } = {}) {
    if (!pos || pos.exchangeStop?.orderId || this.broker.mode !== 'live' || !this.exchangeStopEnabled) return;
    if (typeof this.broker.placeStop !== 'function') return;
    const stopPrice = exchangeStopPrice(pos, this.risk);
    if (!stopPrice) return; // geen noodstop ingesteld: ook geen stop bij Bitvavo
    const prev = pos.exchangeStop ?? {};
    const now = new Date().toISOString();
    try {
      this.#step(`${pair}: stop-order bij ${this.venueLabel} zetten`);
      // Gaf de vorige poging een fout, dan kan de order toch bij Bitvavo staan (time-out, antwoord verloren).
      // Eerst zoeken en die overnemen: een tweede stop-order zou dezelfde coins nog eens reserveren.
      // Ook op de vorige stopprijs zoeken: de winstgrens (uitschieter) kan intussen hoger liggen dan de verloren order.
      const find = prev.error && typeof this.broker.findStop === 'function';
      const found = find ? (await this.broker.findStop(pair, pos.amount, stopPrice))
        ?? (prev.stopPrice > 0 && prev.stopPrice !== stopPrice ? await this.broker.findStop(pair, pos.amount, prev.stopPrice) : null) : null;
      const r = found ?? await this.broker.placeStop(pair, pos.amount, stopPrice);
      if (r?.skipped) {
        pos.exchangeStop = { orderId: null, stopPrice, placedAt: null, skipped: r.skipped, attemptAt: now };
        this.#event('warn', pair, `Geen stop-order bij ${this.venueLabel} gezet: ${r.skipped}. De bot bewaakt de noodstop zelf.`);
        return;
      }
      pos.exchangeStop = { orderId: r.orderId, stopPrice: r.stopPrice ?? stopPrice, amount: r.amount ?? pos.amount, placedAt: now };
      this.#event(found ? 'warn' : 'info', pair, found ? `Bestaande stop-order bij ${this.venueLabel} teruggevonden en overgenomen (order ${r.orderId}, ${this.fmtQ(pos.exchangeStop.stopPrice)}); geen tweede gezet`
        : raisedFrom ? `Uitschieter: stop bij ${this.venueLabel} omhoog geschoven van ${this.fmtQ(raisedFrom)} naar ${this.fmtQ(pos.exchangeStop.stopPrice)} (order ${r.orderId})`
        : `Stop-order bij ${this.venueLabel} gezet op ${this.fmtQ(pos.exchangeStop.stopPrice)} (order ${r.orderId})`);
    } catch (err) {
      const msg = String(err?.message ?? err).slice(0, 300);
      pos.exchangeStop = { orderId: null, stopPrice, placedAt: null, error: msg, attemptAt: now, attempts: (prev.attempts ?? 0) + 1, notified: Boolean(prev.notified) };
      this.#event('error', pair, `Stop-order bij ${this.venueLabel} zetten mislukt: ${msg}. De bot bewaakt de noodstop zelf en probeert het over 10 minuten opnieuw.`);
      if (!prev.notified) {
        pos.exchangeStop.notified = true;
        this.#notify('errors', { title: `Stop-order bij ${this.venueLabel} mislukt: ${pair}`, level: 'error',
          message: `${msg}\n\nDe positie blijft open en wordt door de bot zelf bewaakt (noodstop op ${this.fmtQ(stopPrice)}). ` +
            'Hij probeert de stop-order elke 10 minuten opnieuw te zetten; je krijgt hier voor deze positie geen nieuwe melding van.' });
      }
    }
  }

  // Stop-order annuleren vóór een eigen verkoop. Geeft de stand ({ state, filled, fill }) als de
  // stop (deels) was uitgevoerd, anders null. Is niet zeker dat hij weg is, dan een fout: niet verkopen.
  async #releaseExchangeStop(pair, pos) {
    const id = pos.exchangeStop?.orderId;
    if (!id || typeof this.broker.cancelStop !== 'function') return null;
    this.#step(`${pair}: stop-order bij ${this.venueLabel} annuleren`);
    let st;
    try {
      st = await this.broker.cancelStop(pair, id);
    } catch (err) {
      throw new Error(`Niet verkocht: de stop-order bij ${this.venueLabel} kon niet geannuleerd worden (${err.message}). Hij blijft de positie beschermen.`);
    }
    // Geannuleerd: mislukt de verkoop hierna, dan zet de volgende check meteen een nieuwe stop-order.
    pos.exchangeStop = { ...pos.exchangeStop, orderId: null, canceledAt: new Date().toISOString(), lastOrderId: id, attemptAt: null, error: null };
    return st?.filled > 0 ? st : null;
  }

  // Uitschieter (live): de stop bij Bitvavo meeschuiven naar de winstgrens, zodat de winst ook vastligt als de
  // bot offline is. Alleen omhoog, pas vanaf PUMP.stopStepPct boven de huidige stop en hooguit eens per
  // PUMP.stopEveryMs per positie. Vervangen = eerst de oude stop veilig annuleren (zoals vóór een eigen verkoop):
  // was hij intussen (deels) uitgevoerd, dan die uitvoering vastleggen en niet dubbel verkopen; daarna een nieuwe
  // stop op het nieuwe niveau. Mislukt iets, dan bewaakt de bot de winstgrens zelf en probeert het later opnieuw.
  // Geeft true als de positie hierdoor is afgesloten.
  async #raisePumpStop(pair, pos, price) {
    if (this.broker.mode !== 'live' || !this.exchangeStopEnabled || this.ordering.has(pair)) return false;
    if (typeof this.broker.placeStop !== 'function' || typeof this.broker.cancelStop !== 'function') return false;
    const level = exchangeStopPrice(pos, this.risk);
    const s = pos.exchangeStop ?? {};
    const now = Date.now();
    // Omhoog schuiven bij een uitschieter, of als je eigen (strakkere) stop-loss nu geldt voor deze positie.
    if (!(level > 0) || !(level < price) || s.skipped) return false;
    const lastRaise = pos.pump ? pos.pump.stopAt : pos.stopRaisedAt;
    if (lastRaise && now - Date.parse(lastRaise) < PUMP.stopEveryMs) return false;
    if (!s.orderId) {
      // Geen werkende stop (bijv. vervangen mislukte): sneller opnieuw dan de gewone 10 minuten.
      if (!pos.pump || (!s.error && !s.canceledAt)) return false;
      pos.pump.stopAt = new Date(now).toISOString();
      await this.#placeExchangeStop(pair, pos);
      this.#saveNow(pair);
      return false;
    }
    const cur = Number(s.stopPrice) || 0;
    if (cur > 0 && level < cur * (1 + PUMP.stopStepPct / 100)) return false;
    // Onder het minimum van Bitvavo zou de nieuwe stop niet geplaatst worden: dan de huidige laten staan.
    const minCost = this.minOrderQuote(pair, level);
    if (pos.amount * level < minCost) return false;
    if (pos.pump) pos.pump.stopAt = new Date(now).toISOString();
    else pos.stopRaisedAt = new Date(now).toISOString();
    const stopAmt = s.amount ?? pos.amount;
    this.ordering.add(pair);
    try {
      let done;
      try {
        done = await this.#releaseExchangeStop(pair, pos);
      } catch (err) {
        // Annuleren niet zeker gelukt: de oude stop blijft staan en beschermt; over een minuut opnieuw.
        this.#event('warn', pair, `Uitschieter: stop bij ${this.venueLabel} niet omhoog geschoven (${err.message}). De bot bewaakt de winstgrens zelf.`);
        return false;
      }
      if (done?.fill && done.filled >= stopAmt * SAFETY.filledShare) {
        // De oude stop ging af vlak voor het annuleren: de positie is al verkocht. Afsluiten met die uitvoering.
        this.#event('warn', pair, `De stop-order bij ${this.venueLabel} was al uitgevoerd tijdens het omhoog schuiven; de positie wordt afgesloten met die verkoop`);
        await this.#placeSell(pair, `Stop-loss bij ${this.venueLabel}`, pos, { fill: done.fill, expected: cur || null });
        this.pairStatus[pair] = { ...this.pairStatus[pair], at: new Date().toISOString(), price, signal: 'sell', reason: `Stop-loss bij ${this.venueLabel}`, inPosition: false, positionChangePct: null, error: null };
        return true;
      }
      if (done?.fill) {
        // Deels uitgevoerd: die coins zijn echt verkocht (zoals bij #onStopState); de nieuwe stop dekt de rest.
        pos.stopFill = combineFills(pos.stopFill, done.fill);
        pos.amount = Math.max(0, pos.amount - done.filled);
        this.#event('warn', pair, `De stop-order bij ${this.venueLabel} was deels uitgevoerd (${fmtAmount(done.filled)}); de bot rekent verder met de rest (${fmtAmount(pos.amount)})`);
      }
      await this.#placeExchangeStop(pair, pos, { raisedFrom: cur || null });
      return false;
    } finally {
      this.ordering.delete(pair);
      if (this.store.state.positions[pair]) this.#saveNow(pair);
    }
  }

  // De stop-order bij Bitvavo is uitgevoerd terwijl de bot de positie nog open had: afsluiten met die uitvoering.
  async #closeFromExchangeStop(pair, pos, fill) {
    if (!pos || this.ordering.has(pair)) return BUSY;
    this.ordering.add(pair);
    try {
      this.#event('warn', pair, `De stop-order bij ${this.venueLabel} is uitgevoerd; de positie wordt afgesloten met die verkoop`);
      await this.#placeSell(pair, `Stop-loss bij ${this.venueLabel}`, pos, { fill, expected: pos.exchangeStop?.stopPrice ?? null });
      if (this.pairStatus[pair]) this.pairStatus[pair] = { ...this.pairStatus[pair], inPosition: false, signal: 'sell', reason: `Stop-loss bij ${this.venueLabel}`, positionChangePct: null };
      return true;
    } finally {
      this.ordering.delete(pair);
    }
  }

  // Wat te doen met de stand van een stop-order. Geeft true als de positie is afgesloten.
  async #onStopState(pair, pos, st) {
    const s = pos.exchangeStop;
    if (st.state === 'filled' && st.fill && st.filled >= (s?.amount ?? pos.amount) * SAFETY.filledShare) {
      return (await this.#closeFromExchangeStop(pair, pos, st.fill)) === true;
    }
    if (st.state === 'open') return false;
    // Weg zonder (volledige) uitvoering: geannuleerd of verlopen bij Bitvavo, of maar deels uitgevoerd.
    const partial = st.filled > 0;
    const why = partial ? `de stop-order ${s.orderId} is bij ${this.venueLabel} maar deels uitgevoerd (${fmtAmount(st.filled)} van ${fmtAmount(s.amount ?? pos.amount)})`
      : `de stop-order ${s.orderId} staat niet meer open bij ${this.venueLabel} (geannuleerd of verlopen)`;
    const Why = `${why.charAt(0).toUpperCase()}${why.slice(1)}`;
    // Deels uitgevoerd (bijv. Bitvavo annuleerde de rest door marktbescherming): die coins zijn echt verkocht.
    // De positie houdt alleen de rest, de opbrengst gaat mee in de trade bij het sluiten. Zonder dit verkocht de bot
    // later de hele oude hoeveelheid (Bitvavo weigert: te weinig saldo, of eigen coins van de gebruiker gaan mee) en
    // bleef de rest zonder stop-order. In beide gevallen over 10 minuten een nieuwe stop-order (voor de rest).
    if (partial && st.fill) {
      pos.stopFill = combineFills(pos.stopFill, st.fill);
      pos.amount = Math.max(0, pos.amount - st.filled);
    }
    pos.exchangeStop = { orderId: null, stopPrice: s.stopPrice, placedAt: null, lastOrderId: s.orderId, attemptAt: new Date().toISOString(),
      error: partial ? `${why}; de rest (${fmtAmount(pos.amount)}) heeft nog geen stop-order` : why, notified: true };
    this.#event('warn', pair, Why);
    this.#notify('errors', { title: `Stop-order bij ${this.venueLabel}: ${pair}`, level: 'warn',
      message: `${Why}. De positie staat nog open in de bot en wordt door de bot zelf bewaakt.` +
        (partial ? ` De bot rekent verder met de rest (${fmtAmount(pos.amount)}) en zet daar over 10 minuten een nieuwe stop-order voor; controleer het bij ${this.venueLabel}.`
          : ' Hij probeert over 10 minuten een nieuwe stop-order te zetten.') });
    return false;
  }

  // Elke check (live): uitgevoerde stop-orders opmerken (hooguit elke minuut per positie) en
  // mislukte stop-orders opnieuw proberen (hooguit elke 10 minuten).
  async #exchangeStopRound() {
    if (this.broker.mode !== 'live') return;
    const now = Date.now();
    this.stopCheckedAt ??= {};
    for (const [pair, pos] of Object.entries(this.store.state.positions)) {
      if (!pos || this.ordering.has(pair)) continue;
      const s = pos.exchangeStop;
      try {
        if (s?.orderId) {
          if (typeof this.broker.fetchStop !== 'function' || now - (this.stopCheckedAt[pair] ?? 0) < SAFETY.checkMs) continue;
          this.stopCheckedAt[pair] = now;
          await this.#onStopState(pair, pos, await this.broker.fetchStop(pair, s.orderId));
        } else if (!s?.skipped && (!s?.attemptAt || now - Date.parse(s.attemptAt) >= SAFETY.retryMs)) {
          await this.#placeExchangeStop(pair, pos);
        }
      } catch (err) {
        this.#event('warn', pair, `Stop-order bij ${this.venueLabel} controleren mislukt: ${err.message}`);
      }
    }
  }

  // ---------- Saldocontrole (alleen live) ----------
  // Bij de eerste check in live en daarna elke 24 uur: klopt wat de bot denkt te hebben met het saldo
  // op Bitvavo? Alleen melden; nooit iets kopen of verkopen op basis hiervan. Eén uitzondering: is
  // de coin van een positie helemaal weg én is de stop-order bij Bitvavo aantoonbaar uitgevoerd, dan
  // sluit de bot die positie af met die uitvoering.
  reconcile() {
    return this.#exclusive(() => this.#reconcile());
  }

  async #reconcile() {
    if (this.mode !== 'live') return null;
    this.reconcileRanAt = Date.now();
    const prev = this.store.state.reconcile ?? null;
    let result;
    try {
      if (!hasTradingKeys(this.ex)) throw new Error(`${this.venueLabel}-keys ontbreken`);
      this.#step(`Saldocontrole bij ${this.venueLabel}`);
      const balance = await this.ex.fetchBalance();
      let openStops = null;
      // Bybit: de stop-orders (TP/SL) staan niet in de gewone lijst met open orders; de broker vraagt beide op.
      if (typeof this.broker.openOrderIds === 'function') {
        try {
          openStops = await this.broker.openOrderIds();
        } catch {
          openStops = null;
        }
      } else if (typeof this.ex.fetchOpenOrders === 'function') {
        try {
          openStops = new Set((await this.ex.fetchOpenOrders()).map((o) => String(o.id)));
        } catch {
          openStops = null; // onbekend: dan niet op open orders controleren
        }
      }
      const markets = this.ex.markets ?? {};
      // Koersen in de quote-munt van de beurs (Bitvavo: euro, Bybit: USDT): van coins zonder positie (voor hun
      // waarde) en van de posities zelf.
      const q = this.quote;
      const curs = Object.entries(balance?.total ?? {}).filter(([c, v]) => c !== 'EUR' && c !== q && Number(v) > 0).map(([c]) => `${c}/${q}`);
      const want = [...new Set([...curs.filter((p) => !Object.keys(markets).length || markets[p]), ...Object.keys(this.store.state.positions)])].slice(0, 60);
      const prices = {};
      if (want.length) {
        let t = {};
        try { t = (await this.ex.fetchTickers?.(want)) ?? {}; } catch { /* per coin hieronder */ }
        for (const p of want) {
          const v = t?.[p]?.last ?? (await fetchPrice(this.ex, p).catch(() => null));
          if (v > 0) prices[p] = v;
        }
      }
      let issues = compareBalances({ positions: this.store.state.positions, balance, prices, markets, precisionMode: this.ex.precisionMode,
        openStops, stopOn: this.exchangeStopEnabled, ...(this.venue === 'bitvavo' ? {} : { quote: q, label: this.venueLabel, eurRate: this.eurRate() ?? 0 }) });
      // De uitzondering: coin helemaal weg en de stop-order aantoonbaar uitgevoerd → afsluiten.
      const closed = [];
      for (const i of issues.filter((x) => x.kind === 'mist' && x.gone)) {
        const pos = this.store.state.positions[i.pair];
        const id = pos?.exchangeStop?.orderId;
        if (!id || typeof this.broker.fetchStop !== 'function') continue;
        try {
          const st = await this.broker.fetchStop(i.pair, id);
          if (st.state === 'filled' && (await this.#onStopState(i.pair, pos, st))) closed.push(i.pair);
        } catch (err) {
          i.note += ` (stop-order ophalen mislukt: ${err.message})`;
        }
      }
      if (closed.length) issues = issues.filter((x) => !closed.includes(x.pair));
      result = { at: new Date().toISOString(), ok: issues.length === 0, issues: issues.map(({ gone, ...i }) => i), ...(closed.length ? { closed } : {}) };
    } catch (err) {
      result = { at: new Date().toISOString(), ok: false, issues: [], error: String(err?.message ?? err).slice(0, 300) };
    }
    this.store.state.reconcile = result;
    // Een geslaagde saldocontrole na een onzekere aankoop: de stand is weer bekend (eventuele coins zonder
    // positie staan hierboven als 'extra' en worden gemeld).
    if (!result.error && this.buyUncertain && this.reconcileRanAt >= this.buyUncertain.at) this.buyUncertain = null;
    this.store.save();
    // Alleen melden wat nieuw mis is.
    const seen = new Set((prev?.issues ?? []).map(issueKey));
    const fresh = result.issues.filter((i) => !seen.has(issueKey(i)));
    const label = { mist: `mist op ${this.venueLabel}`, extra: `extra op ${this.venueLabel}`, 'stop-mist': 'geen stop-order' };
    if (fresh.length) {
      this.#event('warn', null, `Saldocontrole: ${fresh.map((i) => `${i.pair} ${label[i.kind] ?? i.kind}`).join(', ')}`);
      this.#notify('errors', { title: `Saldocontrole: afwijking bij ${this.venueLabel}`, level: 'warn',
        message: `${fresh.map((i) => `**${i.pair}** (${label[i.kind] ?? i.kind}): ${i.note} Bot: ${i.botAmount}, ${this.venueLabel}: ${i.exchangeAmount}.`).join('\n')}\n\n` +
          `De bot koopt of verkoopt hier niets voor; controleer het zelf bij ${this.venueLabel}.` });
    } else if (result.error && result.error !== prev?.error) {
      this.#event('warn', null, `Saldocontrole mislukt: ${result.error}`);
      this.#notify('errors', { title: `Saldocontrole bij ${this.venueLabel} mislukt`, message: result.error, level: 'warn' });
    }
    if (result.closed?.length) this.#event('info', null, `Saldocontrole: ${result.closed.join(', ')} afgesloten (de stop-order bij ${this.venueLabel} was uitgevoerd)`);
    return result;
  }

  // Stand van de veiligheid voor het dashboard: stop-orders bij Bitvavo en de laatste saldocontrole.
  safetyStatus() {
    const live = this.mode === 'live';
    const enabled = this.exchangeStopEnabled;
    const next = !live ? null : new Date(Math.max(this.#reconcileDueAt(), Date.now())).toISOString();
    const reasons = this.buyBlockReasons();
    return {
      mode: this.mode,
      venue: this.venue,
      venueLabel: this.venueLabel,
      quote: this.quote,
      // Bybit live op eigen risico: verliesgrens en resultaat sinds het akkoord (anders null).
      venueRisk: this.venueRiskStatus(),
      exchangeStop: { enabled, positions: Object.values(this.store.state.positions).filter(Boolean).map((p) => stopStatus(p, { live, enabled })) },
      reconcile: this.store.state.reconcile ?? null,
      nextReconcileAt: next,
      buyBlock: { blocked: reasons.length > 0, reasons },
    };
  }

  // De leerserver viel automatisch terug op het vorige model (proefperiode mislukt): één keer melden per notice.at.
  #agentNotice() {
    if (this.following) return;
    const n = this.getAgent?.()?.notice;
    if (n?.kind !== 'probation-failed' || !n.at) return;
    const stores = Object.values(this.stores ?? {}).filter((s) => s?.state);
    if (stores.some((s) => s.state.agentNoticeAt === n.at)) return;
    for (const s of stores) {
      s.state.agentNoticeAt = n.at;
      try { s.save(); } catch { /* volgende keer */ }
    }
    const what = `Het nieuwe model${n.version ? ` (${n.version})` : ''} haalde de proefperiode niet; de leerserver gebruikt weer ${n.restoredVersion ? `model ${n.restoredVersion}` : 'het vorige model'}.`;
    this.#event('warn', null, `AI-trader: nieuw model teruggedraaid. ${what}${n.reason ? ` Reden: ${n.reason}` : ''}`);
    this.#notify('strategy', { title: 'AI-trader: nieuw model teruggedraaid', level: 'warn', message: `${n.reason ?? 'Geen reden opgegeven.'}\n\n${what}` });
  }

  // given: { fill, expected } als de verkoop al gebeurd is (de stop-order bij Bitvavo werd uitgevoerd).
  async #placeSell(pair, reason, pos, given = null) {
    this.#step(`${pair}: verkopen`);
    let fill = given?.fill ?? null;
    let expected = given?.expected ?? null;
    if (!fill) {
      // Eerst de stop-order bij Bitvavo weg (die reserveert de coins). Was hij al uitgevoerd, dan
      // is de positie al verkocht: afsluiten met die uitvoering en NIET nog eens verkopen.
      const stopAmt = pos.exchangeStop?.amount ?? pos.amount;
      const stopPx = pos.exchangeStop?.stopPrice ?? null;
      const done = await this.#releaseExchangeStop(pair, pos);
      if (done?.fill && done.filled >= stopAmt * SAFETY.filledShare) {
        this.#event('warn', pair, `De stop-order bij ${this.venueLabel} was al uitgevoerd; niet nog eens verkocht (bedoeld: ${reason})`);
        fill = done.fill;
        expected = stopPx;
        reason = `Stop-loss bij ${this.venueLabel}`;
      } else {
        const opts = this.#orderOpts(reason);
        if (opts.limit) this.#step(`${pair}: limietorder verkopen, wacht max. ${opts.waitSec} sec`);
        expected = await fetchPrice(this.ex, pair).catch(() => null);
        // Deels uitgevoerde stop: die coins zijn echt verkocht. Meteen vastleggen (zoals #onStopState), zodat
        // het niet verloren gaat als de verkoop hieronder mislukt; dan alleen de rest nog verkopen.
        if (done?.fill) {
          pos.stopFill = combineFills(pos.stopFill, done.fill);
          pos.amount = Math.max(0, pos.amount - done.filled);
        }
        let sold;
        try {
          sold = await this.broker.sell(pair, pos.amount, opts);
        } catch (err) {
          // Bitvavo weigert orders onder het minimum (€ 5): de positie is te weinig waard geworden om te
          // verkopen. Duidelijk melden (één keer per positie) en blijven bewaken; zodra de waarde weer boven
          // het minimum komt, lukt het verkopen bij de volgende poging.
          if (this.broker.mode === 'live' && belowMinimum(err)) {
            const rate = this.eurRate();
            const value = expected && rate ? pos.amount * expected * rate : null;
            const minText = this.venue === 'bitvavo' ? `€ ${LIVE_MIN_STAKE_EUR}` : this.#fmtMin(pair, expected);
            const msg = `Kan ${pair} niet verkopen: de positie is ${value != null ? fmtEur(value) : 'te weinig'} waard, onder het minimum van ${this.venueLabel} (${minText}). ` +
              `De bot blijft hem bewaken en verkoopt zodra de waarde weer boven het minimum komt; je kunt ook in de ${this.venueLabel}-app bijkopen en daarna verkopen.`;
            if (!pos.belowMinNotified) {
              pos.belowMinNotified = new Date().toISOString();
              this.#saveNow(pair);
              this.#notify('errors', { title: `${pair} te klein om te verkopen`, message: msg, level: 'error' });
            }
            throw new Error(msg);
          }
          throw err;
        }
        // Live maar deels uitgevoerd (bijv. Bitvavo annuleerde de rest door marktbescherming): de positie houdt
        // de rest, zodat die bewaakt blijft en een nieuwe stop-order krijgt. Te weinig over om te verkopen: dicht.
        const left = pos.amount - (Number(sold?.amount) || 0);
        const minCost = this.minOrderQuote(pair, sold?.price || expected || 0);
        if (this.broker.mode === 'live' && left > pos.amount * (1 - SAFETY.filledShare) && left * (sold?.price || expected || 0) >= minCost) {
          pos.stopFill = combineFills(pos.stopFill, sold);
          pos.amount = left;
          this.#saveNow(pair);
          throw new Error(`Maar deels verkocht bij ${this.venueLabel} (${fmtAmount(sold?.amount ?? 0)}); de rest (${fmtAmount(left)}) blijft open en bewaakt`);
        }
        fill = sold;
      }
    }
    if (this.tickStats) this.tickStats.closed++;
    this.#execution(pair, 'sell', expected, fill);
    // Eerder deels uitgevoerde stop-order bij Bitvavo: die opbrengst hoort bij deze trade.
    if (pos.stopFill) fill = combineFills(pos.stopFill, fill);
    const pnlEur = fill.costEur - pos.costEur;
    // Werkelijke kosten van deze ronde in %: fees plus de gemeten afwijking bij kopen en verkopen.
    const sellSlip = slippagePct('sell', expected, fill.price);
    const tradeCost = pos.costEur > 0
      ? +(((pos.entryFeeEur ?? 0) + (fill.feeEur ?? 0)) / pos.costEur * 100 + Math.max(0, pos.entrySlipPct ?? 0) + Math.max(0, sellSlip ?? 0)).toFixed(4)
      : null;
    if (this.broker.mode === 'paper') this.store.state.balanceEur += fill.costEur;
    else if (this.liveBalance && !given) {
      // Alleen bij een eigen verkoop optellen. Een stop-order bij de beurs (given) kan al afgegaan zijn vóór de
      // laatste saldo-ophaling; dan zit de opbrengst al in het saldo en telde hij dubbel ("soms extra vrij").
      // Het saldo wordt bij de volgende check toch opnieuw opgehaald.
      this.liveBalance.eurFree += fill.costEur;
      if (Number.isFinite(this.liveBalance.eurTotal)) this.liveBalance.eurTotal += fill.costEur;
      if (this.liveBalance.quote && Number.isFinite(fill.costQuote)) this.liveBalance.quoteFree += fill.costQuote;
    }
    // Grootste koerswinst en -verlies tijdens de trade (MFE/MAE), in % van de instapkoers.
    const mfePct = pos.entryPrice > 0 ? +(((pos.highest ?? pos.entryPrice) / pos.entryPrice - 1) * 100).toFixed(3) : null;
    const maePct = pos.entryPrice > 0 ? +(((pos.lowest ?? pos.entryPrice) / pos.entryPrice - 1) * 100).toFixed(3) : null;
    delete this.store.state.positions[pair];
    this.store.state.lastExit ??= {};
    this.store.state.lastExit[pair] = new Date().toISOString();
    this.store.addTrade({
      pair,
      mode: this.broker.mode,
      openedAt: pos.openedAt,
      closedAt: new Date().toISOString(),
      entryPrice: pos.entryPrice,
      exitPrice: fill.price,
      amount: pos.amount + (pos.stopFill?.amount ?? 0),
      pnlEur,
      pnlPct: (pnlEur / pos.costEur) * 100,
      costEur: pos.costEur,
      feesEur: (pos.entryFeeEur ?? 0) + (fill.feeEur ?? 0),
      entryReason: pos.reason,
      exitReason: reason,
      costPct: tradeCost,
      mfePct,
      maePct,
      ...(pos.quote || fill.quote ? { venue: pos.venue ?? this.venue, quote: pos.quote ?? fill.quote, costQuote: pos.costQuote ?? null, proceedsQuote: fill.costQuote ?? null,
        entryEurRate: pos.entryEurRate ?? null, exitEurRate: fill.eurRate ?? null } : {}),
      ...(pos.agent ? { agent: { recipe: pos.agent.recipe ?? null, version: pos.agent.version, adjustedPct: pos.agent.adjustedPct, marketRegime: pos.agent.marketRegime ?? null, expectedPct: pos.agent.expectedPct ?? null,
        ...(pos.agent.sizeFactor != null ? { sizeFactor: pos.agent.sizeFactor } : {}),
        ...(pos.agent.explore ? { explore: true, exploreWhy: pos.agent.exploreWhy ?? null } : {}) } } : {}),
    });
    const how = fill.limitFallback ? (fill.limit ? ', limietorder deels gevuld, rest market' : ', limietorder niet gevuld, market') : fill.limit ? ', limietorder' : '';
    this.#event(pnlEur >= 0 ? 'info' : 'warn', pair, `Verkocht @ ${this.fmtQ(fill.price)}, resultaat ${fmtSigned(pnlEur)} (${reason}${how})`);
    // Meteen opslaan: na een crash mag een verkochte positie niet terugkomen (dan zou hij nog eens verkopen).
    this.#saveNow(pair);
    this.#journalTrade({ decisionId: pos.journalId ?? null, mode: this.broker.mode, pair, openedAt: pos.openedAt, closedAt: Date.now(),
      entryPrice: pos.entryPrice, exitPrice: fill.price, costEur: pos.costEur, feesEur: (pos.entryFeeEur ?? 0) + (fill.feeEur ?? 0),
      entrySlipPct: pos.entrySlipPct ?? null, exitSlipPct: sellSlip ?? null, pnlEur, pnlPct: (pnlEur / pos.costEur) * 100, mfePct, maePct,
      exitReason: reason, recipe: pos.agent?.recipe ?? pos.plan?.key ?? null, regime: pos.agent?.marketRegime ?? null });
    this.onTrade?.('close', { pair, reason });
    // AI-trader: echte uitkomst terug naar de trainer (leren + bewijs in de praktijk).
    if (pos.agent && !/^Handmatig/.test(reason)) {
      const pct = (pnlEur / pos.costEur) * 100;
      try {
        this.onFeedback?.({ kind: 'agentTrade', pair, timeframe: pos.agent.timeframe, recipe: pos.agent.recipe ?? null, pct, version: pos.agent.version,
          features: pos.ml?.features ?? null, mode: this.broker.mode, entryTs: pos.ml?.ts ?? Date.parse(pos.openedAt),
          openedAt: pos.openedAt, closedAt: new Date().toISOString(), marketRegime: pos.agent.marketRegime ?? null, costPct: tradeCost,
          execution: { slots: Number(this.risk.maxOpenTrades), cooldown: Number(this.risk.cooldownMinutes ?? 0), adjust: Number(this.strategy.agentThrAdjust ?? 0), stop: Number(this.risk.agentOwnStop ?? 1) ? Number(this.risk.stopLossPct ?? 0) : 0,
            trigger: Number(this.risk.pumpTriggerPct ?? 3), give: Number(this.risk.pumpGivebackPct ?? 30), gap: Number(this.risk.pumpMinGapPct ?? 1) },
          explore: Boolean(pos.agent.explore), expectedPct: pos.agent.expectedPct ?? null });
      } catch { /* extraatje */ }
      this.think(`Trade ${pair} afgesloten met ${pct >= 0 ? '+' : ''}${pct.toFixed(2).replace('.', ',')}% (verwacht bij aankoop: ` +
        `${pos.agent.expectedPct >= 0 ? '+' : ''}${String(pos.agent.expectedPct).replace('.', ',')}%). ${pct > 0 ? 'Een beloning' : 'Een straf'}; ` +
        'deze uitkomst gaat mee in mijn volgende leerronde.', pair, pct > 0 ? 'result' : 'warn');
    }
    // Beloning voor de gekozen strategie: de echte winst of het verlies in % (na kosten).
    if (pos.plan?.key && !/^Handmatig/.test(reason)) {
      const pct = (pnlEur / pos.costEur) * 100;
      this.bandit.reward(pos.plan.key, pct);
      try { this.onFeedback?.({ kind: 'arm', key: pos.plan.key, pct, shadow: false }); } catch { /* extraatje */ }
      this.#event('info', pair, `Beloning voor strategie ${pos.plan.key.replace(/\|/g, ' · ')}: ${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%`);
      const est = this.bandit.estimate(pos.plan.key).mean;
      const st = this.bandit.stats(pos.plan.key);
      this.think(`Trade gesloten met ${pct >= 0 ? '+' : ''}${pct.toFixed(2).replace('.', ',')}% (${reason}). ` +
        (pct > 0 ? 'Dat is een beloning: ' : 'Dat is een straf: ') +
        `ik ga strategie ${pos.plan.key.replace(/\|/g, ' · ')} ${pct > 0 ? 'vaker' : 'minder vaak'} kiezen. ` +
        `Mijn verwachting voor deze strategie is nu ${est >= 0 ? '+' : ''}${est.toFixed(2).replace('.', ',')}% per trade (na ${st.trades} trades).`,
      pair, pct > 0 ? 'result' : 'warn');
    }
    // Echte uitkomst naar de trainer (winst/verlies na kosten), zodat het model van eigen trades leert.
    if (pos.ml) {
      try {
        this.onFeedback?.({ pair, ...pos.ml, returnPct: (pnlEur / pos.costEur) * 100, exitReason: reason, mode: this.broker.mode, arm: pos.plan?.key ?? null });
      } catch {
        // Feedback is een extraatje; nooit een verkoop laten mislukken.
      }
    }
    const isStop = reason.startsWith('Stop-loss');
    this.#notify(isStop ? 'stoploss' : 'trades', {
      title: `${isStop ? 'Stop-loss' : 'Verkocht'}: ${pair}`,
      message: reason,
      level: pnlEur >= 0 ? 'ok' : 'warn',
      fields: [
        { name: 'Resultaat', value: `${fmtSigned(pnlEur)} (${fmtPct((pnlEur / pos.costEur) * 100)})` },
        { name: 'In → uit', value: `${this.fmtQ(pos.entryPrice)} → ${this.fmtQ(fill.price)}` },
      ],
    });

    const today = this.store.realizedTodayEur();
    if (this.risk.maxDailyLossEur > 0 && today <= -this.risk.maxDailyLossEur && !this.store.state.halted) {
      this.store.state.halted = { at: new Date().toISOString(), reason: `Dagverlies ${today.toFixed(2)} EUR` };
      this.#event('warn', null, 'Dagelijkse verlieslimiet bereikt. Geen nieuwe trades tot morgen.');
      this.#notify('dailyLimit', {
        title: 'Dagelijkse verlieslimiet bereikt',
        message: `Verlies vandaag: ${fmtEur(today)}. Geen nieuwe trades tot morgen; open posities worden nog bewaakt.`,
        level: 'error',
      });
    }
  }
}
