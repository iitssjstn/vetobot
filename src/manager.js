import fs from 'node:fs';
import path from 'node:path';
import { createExchange, createSharedMarket, PaperBroker, LiveBroker, BlockedLiveBroker, SharedMarket, userExchange } from './exchange.js';
import { BybitLiveBroker } from './bybit-broker.js';
import { EUR_RATE, QuoteRate, venueOf, venueLabel, venueAgent, quoteFor, liveAllowedOnVenue, toVenuePair, toBasePair, venueCostShift } from './venue.js';
import { Store } from './store.js';
import { SecretStore } from './secrets.js';
import { Settings } from './settings.js';
import { Bot } from './bot.js';
import { Notifier } from './notify.js';
import { validateModel, validateAgent } from './mlmodel.js';
import { activeAgent, allAgentCoins } from './agents.js';
import { evaluate as evaluateLearning, learnAlerts, weeklyDue, weeklyMessage, alertMessage, LEARN_CHECK } from './learncheck.js';
import { collectVenueCompare, compareDue, compareAlert, compareAlertMessage, compareWeeklyLine, VENUE_COMPARE } from './venuecompare.js';

// Beheert één bot per gebruiker.
//
// Elke gebruiker heeft een eigen map data/users/<id>/ met instellingen, paper- en live-state
// en versleutelde keys (met een eigen sleutel, afgeleid van data/master.key). Marktdata
// komt uit één gedeelde cache. De admin is de "leider": gebruikers die volgen aanzetten,
// kopen en verkopen mee met de trades van de admin.

const LEGACY_FILES = ['settings.json', 'state-paper.json', 'state-live.json'];

// Feedback met de beurs erbij: Bitvavo onveranderd, een andere beurs met venue (en de coin zoals op die beurs).
export function feedbackFor(trade, venue) {
  const v = venueOf(venue);
  return v === 'bitvavo' || !trade || typeof trade !== 'object' ? trade : { ...trade, venue: v };
}

export class BotManager {
  // shared: gedeelde marktdata van Bitvavo; sharedVenues: die van andere beurzen ({ bybit }), anders bij het
  // eerste gebruik aangemaakt. makePrivateExchange(secrets, venue): eigen verbinding (keys) per beurs.
  constructor({ config, users, log = console, shared = null, sharedVenues = {}, makePrivateExchange = createExchange }) {
    this.config = config;
    this.users = users;
    this.log = log;
    this.shared = shared ?? new SharedMarket();
    this.sharedVenues = { ...sharedVenues, bitvavo: this.shared };
    this.rates = {};
    this.makePrivateExchange = makePrivateExchange;
    this.contexts = new Map();
    this.root = config.dataDir;
    // Eigen voorspelmodel van de trainer (gedeeld door alle bots, ingesteld door de admin).
    this.ml = { model: null, etag: null, fetchedAt: null, error: null };
    this.#loadCachedModel();
    this.#loadCachedAgent();
  }

  // ---------- Eigen model (trainer op de VPS) ----------
  #modelFile() {
    return path.join(this.root, 'ml-model.json');
  }

  // ---------- Feedback: echte trades naar de trainer ----------
  // Trades wachten in een wachtrij (op schijf), zodat er niets verloren gaat als de trainer
  // even onbereikbaar is. Maximaal 2000; daarboven vallen de oudste af.
  #feedbackFile() {
    return path.join(this.root, 'ml-feedback-queue.json');
  }

  get feedbackQueue() {
    if (!this._fbQueue) {
      try {
        this._fbQueue = JSON.parse(fs.readFileSync(this.#feedbackFile(), 'utf8'));
        if (!Array.isArray(this._fbQueue)) this._fbQueue = [];
      } catch {
        this._fbQueue = [];
      }
    }
    return this._fbQueue;
  }

  #saveFeedbackQueue() {
    try {
      fs.writeFileSync(this.#feedbackFile(), JSON.stringify(this._fbQueue));
    } catch {
      // Niet erg; dan staan ze alleen in het geheugen.
    }
  }

  queueFeedback(trade) {
    const q = this.feedbackQueue;
    q.push(trade);
    if (q.length > 2000) q.splice(0, q.length - 2000);
    this.#saveFeedbackQueue();
    return this.flushFeedback();
  }

  async flushFeedback() {
    if (this._flushing || !this.feedbackQueue.length || !this.trainerAccess()) return;
    this._flushing = true;
    try {
      while (this.feedbackQueue.length) {
        const batch = this.feedbackQueue.slice(0, 200);
        await this.trainerRequest('/feedback', { method: 'POST', body: { trades: batch } });
        this.feedbackQueue.splice(0, batch.length);
        this.#saveFeedbackQueue();
        this.ml.feedbackSentAt = new Date().toISOString();
      }
      this.ml.feedbackError = null;
      this.ml.feedbackErrorSince = null;
    } catch (err) {
      this.ml.feedbackError = err.message; // volgende keer opnieuw
      this.ml.feedbackErrorSince ??= new Date().toISOString(); // voor "Leert hij echt?": hoe lang al
    } finally {
      this._flushing = false;
    }
  }

  #loadCachedModel() {
    try {
      const m = JSON.parse(fs.readFileSync(this.#modelFile(), 'utf8'));
      if (!validateModel(m)) this.ml.model = m;
    } catch {
      // Nog geen model; geen probleem.
    }
  }

  #agentFile() {
    return path.join(this.root, 'ai-agent-cache.json');
  }

  #agentPacket(data, fromCache = false) {
    if (validateAgent(data)) return null;
    const mark = (p) => ({ ...p, cacheUnverified: fromCache });
    const main = mark(data);
    delete main.extrasAll; // alleen de gevalideerde extra's gebruiken
    main.regimes = Object.fromEntries(Object.entries(data.regimes ?? {}).map(([reg, p]) =>
      [reg, p?.agent && validateAgent(p.agent)
        ? { ...p, key: main.recipeKey ?? null, why: 'weinig bewijs', agent: undefined }
        : p?.agent ? { ...p, agent: mark(p.agent) } : p]));
    main.extras = (Array.isArray(data.extras) ? data.extras : [])
      .filter((p) => p?.recipeKey && !validateAgent(p)).map(mark);
    return main;
  }

  #loadCachedAgent() {
    try {
      const cached = JSON.parse(fs.readFileSync(this.#agentFile(), 'utf8'));
      const main = cached.version === 1 ? this.#agentPacket(cached.agent, true) : null;
      if (!main) return;
      this.ml.agent = main;
      // Ook na een herstart het laatst bekende geselecteerde recept kunnen tonen en verkopen.
      // Nooit een ETag overnemen: nieuwe live-aankopen vereisen een verse bevestiging.
      this.ml.liveParts = new Map([main, ...Object.values(main.regimes).map((p) => p?.agent), ...main.extras]
        .filter((p) => p?.recipeKey).map((p) => [p.recipeKey, p]));
    } catch { /* Geen bruikbare cache: wacht op de leerserver. */ }
  }

  #saveCachedAgent(agent) {
    const file = this.#agentFile(), tmp = file + '.tmp';
    try {
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, agent }));
      fs.renameSync(tmp, file);
    } catch (err) {
      this.log.warn(`AI-trader cache opslaan mislukt: ${err.message}`);
      try { fs.rmSync(tmp, { force: true }); } catch { /* oude cache blijft heel */ }
    }
  }

  // Adres en code van de trainer, uit de versleutelde keys van de admin.
  trainerAccess() {
    const admin = this.users.admin;
    const ctx = admin && this.contexts.get(admin.id);
    const url = ctx?.secrets.get('trainerUrl')?.replace(/\/+$/, '');
    const token = ctx?.secrets.get('trainerToken');
    return url && token ? { url, token } : null;
  }

  // Praat met de trainer. Gooit bij fouten een leesbare melding.
  async trainerRequest(pathname, { method = 'GET', body, etag } = {}) {
    const access = this.trainerAccess();
    if (!access) throw new Error('Vul eerst het adres en de code van de trainer in');
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 15000);
    try {
      const res = await (this.fetchImpl ?? fetch)(access.url + pathname, {
        method,
        signal: ctrl.signal,
        headers: { Authorization: `Bearer ${access.token}`, 'Content-Type': 'application/json', ...(etag ? { 'If-None-Match': etag } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
      if (res.status === 304) return { notModified: true };
      const data = await res.json().catch(() => ({}));
      if (res.status === 401) throw new Error('De trainer weigert de code; controleer hem (staat in de logs van de trainer)');
      if (!res.ok) throw new Error(data.error || `Trainer antwoordt met HTTP ${res.status}`);
      return { data, etag: res.headers.get('etag') };
    } catch (err) {
      if (err.name === 'AbortError') throw new Error('De trainer reageert niet (time-out)');
      if (/fetch failed|ECONNREFUSED|ENOTFOUND/.test(err.message)) throw new Error('Kan de trainer niet bereiken; klopt het adres en draait hij?');
      throw err;
    } finally {
      clearTimeout(t);
    }
  }

  // Haalt het nieuwste model op (alleen als het veranderd is). Fouten zijn niet erg: het vorige
  // model blijft gewoon in gebruik.
  // Strategieën (met hun eigen model en rol) voor het zelflerend kiezen. Elke 5 minuten; met
  // ETag, dus als er niets veranderd is kost het bijna niets.
  async refreshArms() {
    if (!this.trainerAccess()) return;
    const arms = await this.trainerRequest('/arms.json', { etag: this.ml.armsEtag }).catch(() => null);
    if (arms && !arms.notModified && Array.isArray(arms.data?.arms)) {
      this.ml.arms = arms.data.arms.filter((a) => a?.model && !validateModel(a.model));
      this.ml.armsEtag = arms.etag;
    }
  }

  // De AI-trader van de trainer (elke 5 minuten, met ETag).
  async refreshAgent() {
    if (this.agentRefresh) {
      this.agentRefreshAgain = true;
      return this.agentRefresh;
    }
    const run = async () => {
      do {
        this.agentRefreshAgain = false;
        await this.#refreshAgentOnce();
      } while (this.agentRefreshAgain);
    };
    this.agentRefresh = run();
    try { await this.agentRefresh; }
    finally { this.agentRefresh = null; }
  }

  async #refreshAgentOnce() {
    if (!this.trainerAccess()) return;
    // De recepten die iemand live heeft gezet (toegestaan of op eigen risico) altijd meevragen, zodat
    // ze niet wegvallen als het plan per marktfase of de top van de leerserver verandert.
    const keep = [...new Set([...this.contexts.values()].flatMap(({ settings }) => {
      const l = settings.agentLive;
      return [...l.approved, ...Object.keys(l.risky ?? {})];
    }))].sort();
    const q = keep.length ? `?keep=${encodeURIComponent(keep.join(','))}` : '';
    if (q !== this.ml.agentKeep) this.ml.agentEtag = null; // andere vraag: niet op de oude ETag vertrouwen
    this.ml.agentKeep = q;
    const r = await this.trainerRequest(`/agent.json${q}`, { etag: this.ml.agentEtag }).catch(() => null);
    const data = r && !r.notModified ? this.#agentPacket(r.data) : null;
    if (data) {
      // Een live gezet recept mag nooit uit beeld verdwijnen (dan kun je het ook niet intrekken, en
      // verkoopt de bot zijn posities met het hoofdrecept). Laatst bekende versie onthouden en gebruiken
      // als de leerserver hem even niet meestuurt.
      this.ml.liveParts ??= new Map();
      const present = new Map([data, ...Object.values(data.regimes ?? {}).map((p) => p?.agent), ...data.extras]
        .filter((p) => p?.recipeKey).map((p) => [p.recipeKey, p]));
      for (const k of keep) {
        if (present.has(k)) this.ml.liveParts.set(k, present.get(k));
        else if (this.ml.liveParts.has(k)) data.extras.push({ ...this.ml.liveParts.get(k), extra: true, stale: true });
      }
      for (const k of [...this.ml.liveParts.keys()]) if (!keep.includes(k)) this.ml.liveParts.delete(k);
      const before = this.ml.agent;
      this.ml.agent = data;
      this.ml.agentEtag = r.etag;
      this.#saveCachedAgent(data);
      if (before?.meta?.trainedAt !== data.meta?.trainedAt) this.log.info(`AI-trader bijgewerkt: ${data.timeframe}, ${data.stage}`);
    }
  }

  // Modelversies van de leerserver voor de pagina Learning (één minuut bewaard).
  async learningRegistry() {
    if (!this.trainerAccess()) return { available: false, reason: 'Geen leerserver gekoppeld' };
    if (this.learningCache && Date.now() - this.learningCache.at < 60000) return this.learningCache.data;
    const r = await this.trainerRequest('/registry');
    const data = { available: true, ...r.data };
    this.learningCache = { at: Date.now(), data };
    return data;
  }

  // ---------- "Leert hij echt?" (src/learncheck.js) ----------
  // Gegevens van de leerserver: de telling (/learnstats) en het modelregister (/registry). Vijf minuten
  // bewaard; fouten komen als reden terug (dan wordt een controle ⚠️), nooit als exceptie.
  // Per beurs: Bitvavo /learnstats (zoals altijd), een andere beurs /learnstats?venue=… (alleen de trades die de
  // leerserver van die beurs ontving). Een oudere leerserver zonder telling per beurs: geen telling (⚠️).
  async #learnTrainerData(venue = 'bitvavo') {
    if (!this.trainerAccess()) return { configured: false };
    const v = venueOf(venue);
    const c = this.learnCheckCache;
    if (c && (c.venue ?? 'bitvavo') === v && Date.now() - c.at < LEARN_CHECK.cacheMinutes * 60000) return c.data;
    const [stats, registry] = await Promise.all([
      this.trainerRequest(v === 'bitvavo' ? '/learnstats' : `/learnstats?venue=${v}`).then((r) => {
        if (v !== 'bitvavo' && r.data?.venue !== v) return { error: `de leerserver telt nog geen trades per beurs (werk hem bij)` };
        return { data: r.data };
      }).catch((err) => ({ error: err.message })),
      this.learningRegistry().then((data) => ({ data })).catch((err) => ({ error: err.message })),
    ]);
    const data = { configured: true, stats: stats.data ?? null, statsError: stats.error ?? null, registry: registry.data ?? null, registryError: registry.error ?? null };
    this.learnCheckCache = { at: Date.now(), venue: v, data };
    return data;
  }

  // Alle zes controles voor één gebruiker: de leerserver is gedeeld, de trades zijn van die gebruiker
  // (paper en live samen). Geen secrets in het antwoord.
  async learnCheck(userId, now = Date.now()) {
    const ctx = this.contexts.get(userId);
    if (!ctx) throw new Error('Geen bot voor deze gebruiker');
    // Per actieve beurs: de trades van die beurs (Bitvavo: ctx.stores, zoals altijd) en wat de leerserver
    // van die beurs ontving.
    const venue = venueOf(ctx.bot?.venue ?? ctx.settings?.exchange);
    const trainer = await this.#learnTrainerData(venue);
    const src = venue === 'bitvavo' ? ctx.stores : ctx.venues?.[venue]?.stores ?? {};
    const stores = Object.entries(src ?? {}).filter(([, st]) => st?.state);
    return evaluateLearning({
      now, trainer, venue,
      feedback: { queued: this.feedbackQueue.length, error: this.ml.feedbackError ?? null, errorSince: this.ml.feedbackErrorSince ?? null, sentAt: this.ml.feedbackSentAt ?? null },
      trades: stores.flatMap(([mode, st]) => (st.state.trades ?? []).map((t) => (t.mode ? t : { ...t, mode }))),
      virtualTrades: stores.flatMap(([, st]) => (st.state.explorationTrades ?? []).map((t) => ({ ...t, virtual: true }))),
    });
  }

  // Meldingen (alleen het admin-account: de leerserver is van de admin en alleen die kan er iets aan doen):
  // direct bij een controle die ❌ wordt (één keer per overgang, opnieuw na herstel of na 7 dagen) en een
  // weekoverzicht op maandag vanaf de tijd van het dagoverzicht. Toestand in de instellingen, dus een herstart
  // stuurt niets dubbel. Loopt los van de handel; fouten alleen in het log.
  async checkLearning(now = new Date()) {
    if (this._learnBusy) return null;
    const admin = this.users.admin;
    const ctx = admin && this.contexts.get(admin.id);
    if (!ctx) return null;
    const s = ctx.settings;
    if (!s.notify.events.learning) return null;
    this._learnBusy = true;
    try {
      const result = await this.learnCheck(admin.id, now.getTime());
      const lc = s.learnCheck ?? { alerts: {} };
      const { send, state } = learnAlerts(lc.alerts, result.checks, now.getTime());
      const week = weeklyDue(now, s.notify.summaryTime, lc.weekSent);
      s.setLearnCheck({ alerts: state, ...(week ? { weekSent: week } : {}) });
      for (const c of send) {
        this.log.warn(`Leert hij echt? ${c.title}: ${c.text}`);
        await ctx.notifier?.send('learning', alertMessage(c)).catch(() => {});
      }
      if (week) {
        const msg = weeklyMessage(result);
        // Bitvavo ↔ Bybit: het laatste oordeel als regel erbij (alleen als er al een vergelijking is).
        const vc = compareWeeklyLine(this.venueCompareCached(admin.id));
        if (vc) msg.message += `\n\n${vc}`;
        await ctx.notifier?.send('learning', msg).catch(() => {});
      }
      return { result, sent: send.map((c) => c.key), weekly: week };
    } catch (err) {
      this.log.error(`Leercontrole mislukt: ${err.message}`);
      return null;
    } finally {
      this._learnBusy = false;
    }
  }

  // ---------- Bitvavo ↔ Bybit (src/venuecompare.js) ----------
  // Vergelijkt per gebruiker de marktdata van Bitvavo met die van de gekozen Bybit-website (ook als hij nu op
  // Bitvavo handelt: alleen publieke data, geen keys) en wat de AI-trader op beide ziet. Draait op de achtergrond
  // (eigen timer, nooit in de check), hooguit eens per 6 uur per gebruiker; candles komen via de gedeelde
  // publieke verbindingen (sharedFor) met een eigen cache van 30 minuten, zodat gebruikers op dezelfde website
  // de verzoeken delen. Het resultaat staat in <gebruiker>/venue-compare.json (na een herstart meteen zichtbaar).
  #vcFile(ctx) {
    return path.join(ctx.dir, 'venue-compare.json');
  }

  venueCompareCached(userId) {
    const ctx = this.contexts.get(userId);
    if (!ctx) return null;
    if (ctx.venueCompare === undefined) {
      try { ctx.venueCompare = JSON.parse(fs.readFileSync(this.#vcFile(ctx), 'utf8')); } catch { ctx.venueCompare = null; }
    }
    return ctx.venueCompare;
  }

  // Wat de uitkomst bepaalt buiten de markt: website, AI-trader (versie), drempelbijstelling en coins.
  #vcInput(ctx) {
    const { settings } = ctx;
    const host = settings.bybitHost;
    const raw = this.ml.agent ?? null;
    const { approved, risky } = settings.agentLive;
    const agent = raw ? activeAgent(raw, (k) => approved.includes(k) || Boolean(risky?.[k])) : null;
    const bybitPairs = settings.pairsFor('bybit');
    const coins = [...new Set([...allAgentCoins(agent).map(toBasePair), ...(settings.pairs ?? []).map(toBasePair), ...bybitPairs.map(toBasePair)])].sort();
    const thrAdjust = Number(settings.strategy?.agentThrAdjust) || 0;
    const sig = [host, raw?.recipeKey ?? '', raw?.meta?.trainedAt ?? '', thrAdjust, coins.join(',')].join('|');
    return { host, agent, coins, bybitPairs, thrAdjust, sig };
  }

  // Candles via de gedeelde publieke verbinding van een beurs (en website), 30 minuten bewaard voor iedereen.
  #vcCandles(venue, host = null) {
    this.vcCandleCache ??= new Map();
    const shared = this.sharedFor(venue, host);
    const key = `${venue}|${venue === 'bybit' ? host ?? 'bybit.com' : ''}`;
    const ttl = VENUE_COMPARE.candleCacheMinutes * 60000;
    return async (pair, tf, limit) => {
      const k = `${key}|${pair}|${tf}|${limit}`;
      const hit = this.vcCandleCache.get(k);
      if (hit && Date.now() - hit.at < ttl) return hit.value;
      const value = await shared.fetchOHLCV(pair, tf, undefined, limit);
      for (const [kk, v] of this.vcCandleCache) if (Date.now() - v.at > ttl) this.vcCandleCache.delete(kk);
      this.vcCandleCache.set(k, { at: Date.now(), value });
      this.vcFetches = (this.vcFetches ?? 0) + 1;
      return value;
    };
  }

  // Trades van de AI-trader per beurs (paper en live). Bybit: uit de geladen stores, of alleen-lezen uit de
  // bestanden (geen stores aanmaken voor iemand die nooit op Bybit handelde).
  #vcTrades(ctx) {
    const of = (stores) => Object.entries(stores ?? {}).flatMap(([mode, st]) => (st?.state?.trades ?? []).map((t) => (t.mode ? t : { ...t, mode })));
    const bitvavo = of(ctx.stores);
    if (ctx.venues?.bybit?.stores) return { bitvavo, bybit: of(ctx.venues.bybit.stores) };
    const bybit = [];
    for (const mode of ['paper', 'live']) {
      try {
        const st = JSON.parse(fs.readFileSync(path.join(ctx.dir, `state-${mode}-bybit.json`), 'utf8'));
        bybit.push(...(st.trades ?? []).map((t) => (t.mode ? t : { ...t, mode })));
      } catch { /* geen Bybit-trades */ }
    }
    return { bitvavo, bybit };
  }

  // Opnieuw vergelijken (als het mag volgens compareDue). manual: de knop "Opnieuw vergelijken" (hooguit eens per
  // 15 minuten; te vroeg geeft een fout met de wachttijd). Fouten bij het ophalen komen als ⚠️ in het resultaat;
  // een onverwachte fout alleen in het log. Raakt de handel niet (eigen timer, geen locks van de bot).
  async refreshVenueCompare(userId, { manual = false, now = Date.now() } = {}) {
    const ctx = this.contexts.get(userId);
    if (!ctx) throw new Error('Geen bot voor deze gebruiker');
    if (ctx.vcBusy) return ctx.vcBusy;
    const input = this.#vcInput(ctx);
    const prev = this.venueCompareCached(userId);
    const due = compareDue(prev, now, { manual, sig: input.sig });
    if (!due.due) {
      if (manual) throw new Error(`Net vergeleken; opnieuw kan over ${due.waitMinutes} min (hooguit eens per ${VENUE_COMPARE.manualMinMinutes} minuten)`);
      return prev;
    }
    const { host } = input;
    const slippage = Number(ctx.settings.risk?.slippagePct) || 0;
    const job = (async () => {
      try {
        const result = await collectVenueCompare({
          coins: input.coins, bybitPairs: input.bybitPairs, agent: input.agent, thrAdjust: input.thrAdjust, host, quote: quoteFor('bybit', host),
          bitvavo: { loadMarkets: () => this.sharedFor('bitvavo').loadMarkets(), fetchCandles: this.#vcCandles('bitvavo'), toVenue: (p) => p },
          bybit: { loadMarkets: () => this.sharedFor('bybit', host).loadMarkets(), fetchCandles: this.#vcCandles('bybit', host), toVenue: (p) => toVenuePair(p, 'bybit', host) },
          eurPerQuote: () => this.rateFor('bybit', host).eurPerQuote({ allowStale: true }),
          costShift: (part, pair) => venueCostShift(part, toVenuePair(pair, 'bybit', host), 'bybit', slippage),
          trades: this.#vcTrades(ctx),
          ...(this.vcSleep ? { sleep: this.vcSleep } : {}),
          spacingMs: this.vcSpacingMs ?? VENUE_COMPARE.spacingMs,
          now: this.vcNow ?? (() => Date.now()),
        });
        result.sig = input.sig;
        result.manual = manual;
        ctx.venueCompare = result;
        try { fs.writeFileSync(this.#vcFile(ctx), JSON.stringify(result)); } catch { /* dan alleen in het geheugen */ }
        this.log.info(`Bitvavo ↔ Bybit (${ctx.user.username}): ${result.verdict.text} (${result.coins.length} coins, hooguit ${result.requests} verzoeken)`);
        await this.#venueCompareAlert(ctx, result).catch((err) => this.log.error(`Melding Bitvavo ↔ Bybit mislukt: ${err.message}`));
        return result;
      } catch (err) {
        this.log.error(`Bitvavo ↔ Bybit vergelijken mislukt (${ctx.user.username}): ${err.message}`);
        return prev;
      } finally {
        ctx.vcBusy = null;
      }
    })();
    ctx.vcBusy = job;
    return job;
  }

  // Melding (alleen het admin-account, meldingsoort learning): direct als het totaaloordeel ❌ wordt, één keer
  // per overgang. De toestand staat in de instellingen (learnCheck.venueCompare), dus een herstart stuurt niets dubbel.
  async #venueCompareAlert(ctx, result) {
    if (ctx.user.role !== 'admin') return false;
    const s = ctx.settings;
    const { send, state } = compareAlert(s.learnCheck?.venueCompare ?? {}, result);
    s.setLearnCheck({ venueCompare: state });
    if (!send || !s.notify.events.learning) return false;
    this.log.warn(`Bitvavo ↔ Bybit: ${result.verdict.text} (${result.verdict.detail})`);
    await ctx.notifier?.send('learning', compareAlertMessage(result)).catch(() => {});
    return true;
  }

  // Voor GET /api/venue-compare: het laatste resultaat (meteen, zonder te wachten), of het nog bezig is en wanneer
  // de volgende vergelijking komt. Alleen als de achtergrondplanner draait (startAll), start een verouderd
  // resultaat hier ook een nieuwe ronde (zonder erop te wachten).
  venueCompare(userId, now = Date.now()) {
    const ctx = this.contexts.get(userId);
    if (!ctx) throw new Error('Geen bot voor deze gebruiker');
    const input = this.#vcInput(ctx);
    const prev = this.venueCompareCached(userId);
    const due = compareDue(prev, now, { sig: input.sig });
    if (due.due && this.vcTimer && !ctx.vcBusy) this.refreshVenueCompare(userId).catch(() => {});
    const manual = compareDue(prev, now, { manual: true });
    return { ...(prev ?? { pending: true }), busy: Boolean(ctx.vcBusy), host: prev?.host ?? input.host, quote: prev?.quote ?? quoteFor('bybit', input.host),
      stale: Boolean(prev && prev.sig !== input.sig), venue: venueOf(ctx.settings.exchange), refreshInMinutes: manual.due ? 0 : manual.waitMinutes,
      nextAutoMinutes: due.due ? 0 : due.waitMinutes, thresholds: VENUE_COMPARE };
  }

  // De knop "Opnieuw vergelijken": controleert de throttle meteen (te vroeg: fout met de wachttijd) en rekent op
  // de achtergrond; het dashboard haalt daarna het resultaat op.
  startVenueCompare(userId, now = Date.now()) {
    const ctx = this.contexts.get(userId);
    if (!ctx) throw new Error('Geen bot voor deze gebruiker');
    if (ctx.vcBusy) return { started: false, busy: true };
    const due = compareDue(this.venueCompareCached(userId), now, { manual: true });
    if (!due.due) throw new Error(`Net vergeleken; opnieuw kan over ${due.waitMinutes} min (hooguit eens per ${VENUE_COMPARE.manualMinMinutes} minuten)`);
    this.refreshVenueCompare(userId, { manual: true, now }).catch(() => {});
    return { started: true, busy: true };
  }

  // Achtergrondplanner: gebruikers één voor één (nooit tegelijk), elk alleen als zijn resultaat verouderd is.
  async checkVenueCompare() {
    if (this._vcRunning) return;
    this._vcRunning = true;
    try {
      for (const ctx of [...this.contexts.values()]) {
        if (this.contexts.get(ctx.user.id) !== ctx) continue;
        await this.refreshVenueCompare(ctx.user.id).catch((err) => this.log.error(`Bitvavo ↔ Bybit (${ctx.user.username}): ${err.message}`));
      }
    } finally {
      this._vcRunning = false;
    }
  }

  async refreshMicro() {
    if (!this.ml.model?.meta?.micro || !this.trainerAccess()) return;
    const r = await this.trainerRequest('/micro/latest').catch(() => null);
    if (r?.data?.features) this.ml.micro = { features: r.data.features, at: Date.now() };
  }

  async refreshModel() {
    if (!this.trainerAccess()) return this.ml;
    try {
      const r = await this.trainerRequest('/model.json', { etag: this.ml.etag });
      if (!r.notModified) {
        const problem = validateModel(r.data);
        if (problem) throw new Error(problem);
        this.ml.model = r.data;
        this.ml.etag = r.etag;
        fs.writeFileSync(this.#modelFile(), JSON.stringify(r.data));
        this.log.info(`Eigen model bijgewerkt (getraind ${r.data.meta?.trainedAt ?? 'onbekend'})`);
        await this.#autoApplyStrategy(r.data).catch((err) => this.log.error(`Strategie overnemen mislukt: ${err.message}`));
      }
      await this.refreshArms();
      await this.refreshAgent();
      // Scorebord van AI + model (wie had gelijk bij de laatste signalen).
      this.ml.teamwork = (await this.trainerRequest('/teamwork').catch(() => null))?.data ?? this.ml.teamwork ?? null;
      this.ml.error = null;
    } catch (err) {
      this.ml.error = err.message;
    }
    this.ml.fetchedAt = new Date().toISOString();
    return this.ml;
  }

  // De trainer vond een nieuwe beste strategie en trainde er een model op ("automatisch
  // overstappen" aan). Zet de admin-bot op die strategie: candle-tijd, stop, winstdoel, maximale
  // duur en minimale modelkans. Volgers volgen de admin vanzelf. Elke strategie maar één keer,
  // zodat je hem daarna zelf nog kunt aanpassen.
  #appliedFile() {
    return path.join(this.root, 'ml-applied.json');
  }

  async #autoApplyStrategy(model) {
    const s = model?.meta?.strategy;
    if (!s?.autoApply || !s.key) return false;
    let applied = {};
    try { applied = JSON.parse(fs.readFileSync(this.#appliedFile(), 'utf8')); } catch { applied = {}; }
    if (applied.key === s.key) return false;
    const admin = this.users.admin;
    const ctx = admin && this.contexts.get(admin.id);
    if (!ctx) return false;
    const { bot } = ctx;
    const before = { timeframe: bot.timeframe, stopLossPct: bot.risk.stopLossPct, takeProfitPct: bot.risk.takeProfitPct, maxHoldMinutes: bot.risk.maxHoldMinutes };
    if (s.timeframe !== bot.timeframe) await bot.setSchedule({ timeframe: s.timeframe, checkIntervalMinutes: bot.checkIntervalMinutes });
    await bot.setRisk({ stopLossPct: s.stopPct, takeProfitPct: s.targetPct, maxHoldMinutes: s.holdMinutes });
    fs.writeFileSync(this.#appliedFile(), JSON.stringify({ key: s.key, at: new Date().toISOString(), before }));
    this.ml.appliedStrategy = { key: s.key, at: new Date().toISOString() };
    const hold = s.holdMinutes >= 60 ? `${s.holdMinutes / 60} uur` : `${s.holdMinutes} min`;
    const text = `${s.timeframe}-candles, winstdoel +${s.targetPct}%, stop −${s.stopPct}%, maximaal ${hold}`;
    this.log.warn(`Automatisch overgestapt op de beste strategie van de trainer: ${text}`);
    ctx.notifier?.send('strategy', {
      title: 'Nieuwe strategie van de trainer',
      message: `De trainer vond een betere strategie en de bot is overgestapt: ${text}. Dit is getest op het verleden; geen garantie voor de toekomst.`,
      level: 'info',
    }).catch(() => {});
    return true;
  }

  dirOf(userId) {
    return path.join(this.root, 'users', userId);
  }

  // ---------- Beurzen ----------
  // Eén publieke verbinding per beurs voor alle gebruikers (rate limit per IP, korte cache).
  // Bybit: per website (bybit.com, bybit.eu, bybit.nl) een eigen verbinding; bybit.com onder de gewone sleutel.
  #venueKey(v, host) {
    return v === 'bybit' && host && host !== 'bybit.com' ? `${v}|${host}` : v;
  }

  sharedFor(venue, host = null) {
    const v = venueOf(venue);
    const key = this.#venueKey(v, host);
    this.sharedVenues[key] ??= createSharedMarket(v, key === v ? null : host);
    return this.sharedVenues[key];
  }

  // Omrekenkoers euro per quote-munt, gedeeld door alle gebruikers op die beurs. Bitvavo: altijd 1.
  // Bybit per website: USDT/EUR op bybit.com, USDC/EUR op Bybit EU/NL (quoteFor).
  rateFor(venue, host = null) {
    const v = venueOf(venue);
    if (v === 'bitvavo') return EUR_RATE;
    const key = this.#venueKey(v, host);
    this.rates[key] ??= new QuoteRate(this.sharedFor(v, host), v, { host });
    return this.rates[key];
  }

  // Alles van één gebruiker op één beurs: verbinding, brokers en eigen state-bestanden. Bitvavo precies zoals
  // altijd (state-paper.json, state-live.json, LiveBroker). Bybit: paper in USDT met omrekenen naar euro,
  // eigen bestanden (state-paper-bybit.json, state-live-bybit.json) en live alleen op eigen risico (fase 2).
  #venueRuntime(ctx, venue) {
    const v = venueOf(venue);
    if (ctx.venues[v]) return ctx.venues[v];
    const { dir, settings, secrets } = ctx;
    // Bybit: de website (bybit.com / bybit.eu / bybit.nl) volgt de instelling, ook na wijzigen.
    const host = () => settings.bybitHost;
    const privateEx = this.makePrivateExchange(secrets, v, { hostname: host });
    const exchange = userExchange(v === 'bybit' ? () => this.sharedFor(v, host()) : this.sharedFor(v), privateEx);
    const fx = v === 'bybit'
      ? new Proxy({}, { get: (_, prop) => { const r = this.rateFor(v, host()); const val = r[prop]; return typeof val === 'function' ? val.bind(r) : val; } })
      : this.rateFor(v);
    const brokers = {
      paper: new PaperBroker(exchange, () => settings.risk.feePct, () => settings.risk.slippagePct, () => settings.risk.makerFeePct, v === 'bitvavo' ? null : fx),
      // Bybit live: echte orders in USDT, maar alleen als liveAllowedOnVenue het toestaat (eigen-risico-akkoord);
      // de bot schakelt zonder akkoord nooit naar live, en zonder live gebruikt hij deze broker niet.
      live: v === 'bitvavo' ? new LiveBroker(exchange) : v === 'bybit' ? new BybitLiveBroker(exchange, fx, { allowed: () => liveAllowedOnVenue(v, settings) }) : new BlockedLiveBroker(v),
    };
    const stores = {
      paper: new Store(dir, 'paper', this.config.paper.startBalanceEur, v),
      live: new Store(dir, 'live', this.config.paper.startBalanceEur, v),
    };
    ctx.venues[v] = { venue: v, privateEx, exchange, brokers, stores, fx };
    return ctx.venues[v];
  }

  // Keys van een beurs testen door het saldo op te halen (alleen lezen, nooit handelen). Voor Bitvavo op de
  // actieve beurs doet de bot dat zelf (refreshLiveBalance); dit is voor de andere gevallen (o.a. Bybit).
  // Andere Bybit-website kiezen. Niet terwijl je live op Bybit staat of er Bybit-posities open staan
  // (die horen bij het account op de oude website).
  setBybitHost(userId, host) {
    const ctx = this.contexts.get(userId);
    if (!ctx) throw new Error('Geen bot voor deze gebruiker');
    if (host === ctx.settings.bybitHost) return host;
    const { bot, settings } = ctx;
    if (bot.venue === 'bybit' && bot.mode === 'live') throw new Error('Schakel eerst terug naar paper voordat je een andere Bybit-website kiest');
    const rt = ctx.venues?.bybit;
    const open = rt ? Object.values(rt.stores ?? {}).flatMap((st) => Object.keys(st?.state?.positions ?? {})) : [];
    if (open.length) throw new Error(`Er staan nog posities open op Bybit (${open.join(', ')}); sluit die eerst`);
    settings.setBybitHost(host);
    if (rt?.privateEx) { rt.privateEx.markets = undefined; rt.privateEx.marketsLoading = undefined; }
    // Andere website = mogelijk andere quote (USDT op bybit.com, USDC op Bybit EU/NL): marktlijst, saldo, het
    // AI-trader-recept (coins in de nieuwe quote, via de sleutel in getAgent) en de meldingen over ontbrekende coins opnieuw.
    if (bot.venue === 'bybit') { bot.marketCache = null; bot.liveBalance = null; bot.lastError = null; bot.missingPairs = null; }
    return settings.bybitHost;
  }

  async testKeys(userId, venue) {
    const ctx = this.contexts.get(userId);
    if (!ctx) throw new Error('Geen bot voor deze gebruiker');
    const v = venueOf(venue);
    const { privateEx } = this.#venueRuntime(ctx, v);
    if (!privateEx?.apiKey || !privateEx?.secret) throw new Error(`${venueLabel(v)}-keys ontbreken, vul ze in bij Instellingen`);
    if (typeof privateEx.fetchBalance !== 'function') throw new Error(`Keys testen bij ${venueLabel(v)} is niet mogelijk`);
    let bal;
    try {
      bal = await privateEx.fetchBalance();
    } catch (err) {
      throw new Error(`${venueLabel(v)}-keys werken niet: ${err.message}`);
    }
    const pick = (c) => ({ free: Number(bal?.[c]?.free) || 0, total: Number(bal?.[c]?.total) || 0 });
    // Saldo in de quote van deze website (USDT op bybit.com, USDC op Bybit EU/NL) plus EUR. USDT blijft er altijd
    // bij (zoals altijd); quote zegt welke de bot gebruikt.
    const host = v === 'bybit' ? ctx.settings.bybitHost : null;
    const quote = quoteFor(v, host);
    const balances = { EUR: pick('EUR'), USDT: pick('USDT'), ...(quote !== 'EUR' && quote !== 'USDT' ? { [quote]: pick(quote) } : {}) };
    // Het quote-saldo ook in euro (laatst bekende of verse koers); geen koers: null (alleen ter informatie).
    let eurPerQuote = null;
    if (quote !== 'EUR') {
      try { eurPerQuote = await this.rateFor(v, host).eurPerQuote({ allowStale: true }); } catch { eurPerQuote = null; }
    }
    return { venue: v, label: venueLabel(v), quote, eurPerQuote, quoteFreeEur: eurPerQuote ? balances[quote].free * eurPerQuote : null,
      balances, at: new Date().toISOString() };
  }

  // Zet de data van vóór meerdere gebruikers (direct in data/) over naar de map van de admin.
  migrateLegacy(adminId) {
    const dir = this.dirOf(adminId);
    if (fs.existsSync(dir)) return false;
    const legacy = LEGACY_FILES.filter((f) => fs.existsSync(path.join(this.root, f)));
    const oldSecrets = path.join(this.root, 'secrets.enc');
    if (!legacy.length && !fs.existsSync(oldSecrets)) return false;
    fs.mkdirSync(dir, { recursive: true });
    for (const f of legacy) fs.renameSync(path.join(this.root, f), path.join(dir, f));
    if (fs.existsSync(oldSecrets)) {
      const old = new SecretStore(this.root);
      const fresh = new SecretStore(dir, { keyDir: this.root, scope: adminId });
      fresh.update({ ...old.values });
      fs.renameSync(oldSecrets, `${oldSecrets}.migrated`);
    }
    this.log.info(`Bestaande data overgezet naar het admin-account (${legacy.join(', ')}${fs.existsSync(`${oldSecrets}.migrated`) ? ', keys' : ''}).`);
    return true;
  }

  get leaderBot() {
    const admin = this.users.admin;
    return admin ? this.contexts.get(admin.id)?.bot ?? null : null;
  }

  // Maakt (eenmalig) de bot en alles eromheen voor een gebruiker.
  ensure(user) {
    if (user.role === 'monitor') throw new Error('Een monitoringaccount heeft geen handelsbot');
    if (this.contexts.has(user.id)) return this.contexts.get(user.id);
    const dir = this.dirOf(user.id);
    // Nieuwe gebruikers beginnen altijd in paper, ongeacht LIVE_TRADING in de compose.
    const settings = new Settings(dir, user.role === 'admin' ? this.config : { ...this.config, liveTrading: false });
    const secrets = new SecretStore(dir, { keyDir: this.root, scope: user.id });
    // Per beurs eigen verbinding, brokers en state-bestanden (ctx.venues). ctx.exchange/brokers/stores blijven
    // die van Bitvavo ("Leert hij echt?" kiest zelf de stores van de actieve beurs, zie learnCheck); de bot gebruikt
    // die van de gekozen beurs.
    const ctx0 = { dir, settings, secrets, venues: {} };
    const bv = this.#venueRuntime(ctx0, 'bitvavo');
    const { exchange, brokers, stores } = bv;
    const active = this.#venueRuntime(ctx0, settings.exchange);
    const notifier = new Notifier({ secrets, settings });
    const bot = new Bot({ config: this.config, exchange: active.exchange, brokers: active.brokers, stores: active.stores, settings, secrets, notifier });
    bot.fx = active.fx;
    bot.venueRuntime = (v) => this.#venueRuntime(ctx0, v);
    bot.userId = user.id;
    bot.uncleanRestart = this.uncleanRestart ?? null;
    bot.username = user.username;
    // De heartbeat gaat over de server, dus alleen de admin stuurt hem.
    bot.heartbeatEnabled = user.role === 'admin';
    bot.getModel = () => this.ml.model;
    bot.getTeamwork = () => this.ml.teamwork ?? null;
    bot.getArms = () => this.ml.arms ?? [];
    // Orderboek-kenmerken komen van Bitvavo: op een andere beurs niet gebruiken.
    bot.getMicro = (pair) => (bot.venue === 'bitvavo' ? this.ml.micro?.features?.[pair] ?? null : null);
    // Extra recepten van de leerserver gebruikt de bot alleen live, en alleen als je ze zelf live
    // toestond of op eigen risico live zette. Onthouden zolang er niets verandert.
    let memo = null;
    bot.getAgent = () => {
      const raw = this.ml.agent ?? null;
      if (!raw) return null;
      const { approved, risky } = settings.agentLive;
      const sig = `${bot.mode}|${bot.venue}|${bot.venueHost ?? ''}|${approved.join(',')}|${Object.keys(risky ?? {}).join(',')}`;
      if (memo?.raw !== raw || memo.sig !== sig) {
        const active = (k) => bot.mode === 'live' && (approved.includes(k) || Boolean(risky?.[k]));
        // Coins van de leerserver (X/EUR) naar de beurs vertalen (Bybit: X/USDT, op Bybit EU/NL X/USDC); Bitvavo ongewijzigd.
        memo = { raw, sig, agent: venueAgent(activeAgent(raw, active), bot.venue, bot.venueHost) };
      }
      return memo.agent;
    };
    // Feedback naar de leerserver. Bitvavo precies als altijd (zonder 'venue'). Een andere beurs (fase 3) met
    // venue: 'bybit': de leerserver bewaart die trades apart (eigen livecheck en kosten per beurs) en gebruikt
    // ze niet voor de Bitvavo-training, -promotie of -proefperiode.
    bot.onFeedback = (trade) => {
      this.queueFeedback(feedbackFor(trade, bot.venue)).catch(() => {});
    };
    const ctx = Object.assign(ctx0, { user, exchange, brokers, stores, notifier, bot, timer: null, watchTimer: null, privateEx: bv.privateEx });
    this.contexts.set(user.id, ctx);
    this.#wire();
    return ctx;
  }

  get(userId) {
    return this.contexts.get(userId) ?? null;
  }

  // Koppelt de leider aan alle volgers. Opnieuw aanroepen is veilig.
  #wire() {
    const leader = this.leaderBot;
    for (const ctx of this.contexts.values()) {
      ctx.bot.leader = ctx.user.role === 'admin' ? null : leader;
    }
    if (leader) {
      leader.onTrade = (type, payload) => {
        for (const ctx of this.contexts.values()) {
          if (ctx.bot === leader || !ctx.bot.following) continue;
          ctx.bot.mirror(type, payload).catch((err) => this.log.error(`Volgen (${ctx.user.username}): ${err.message}`));
        }
      };
    }
  }

  // ---------- Planning per gebruiker ----------
  #schedule(ctx) {
    clearTimeout(ctx.timer);
    const ms = Math.max(10000, ctx.bot.checkIntervalMinutes * 60 * 1000);
    ctx.bot.nextTickAt = new Date(Date.now() + ms).toISOString();
    ctx.timer = setTimeout(() => this.#run(ctx), ms);
  }

  #run(ctx) {
    this.#schedule(ctx);
    return ctx.bot.tick().catch((err) => this.log.error(`Tick mislukt (${ctx.user.username}):`, err));
  }

  // Snelle bewaking van open posities tussen de checks door (stops, take-profit, AI-winstcheck).
  // Het interval wordt elke keer opnieuw gelezen, zodat een wijziging in het dashboard direct geldt.
  #watch(ctx) {
    clearTimeout(ctx.watchTimer);
    const sec = Number(ctx.bot.risk.watchSeconds) || 0;
    // 0 = uit: dan alleen bij de gewone check. Toch elke 30 sec kijken of het weer aan staat.
    const wait = sec > 0 ? Math.max(5, sec) * 1000 : 30000;
    ctx.watchTimer = setTimeout(async () => {
      if (sec > 0) await ctx.bot.watchPositions().catch((err) => this.log.error(`Bewaken mislukt (${ctx.user.username}):`, err));
      if (this.contexts.get(ctx.user.id) === ctx) this.#watch(ctx);
    }, wait);
  }

  // Bewaking van de bots zelf (elke 30 sec): hangt de handelsronde, lopen de checks nog, worden de
  // open posities nog gecontroleerd, is Bitvavo bereikbaar? Meldt via Discord (zonder spam) en herstelt
  // wat veilig kan: een planner die niet meer loopt opnieuw starten. Een hangende check wordt nooit
  // afgebroken (een lopende order zou dan dubbel kunnen gaan); dan alleen melden.
  async checkHealth() {
    for (const ctx of [...this.contexts.values()]) {
      try {
        if (this.contexts.get(ctx.user.id) !== ctx) continue;
        const r = await ctx.bot.healthCheck({ scheduled: Boolean(ctx.timer) });
        // Intussen gestopt (uitgeschakeld/verwijderd)? Dan niet opnieuw inplannen.
        if (this.contexts.get(ctx.user.id) !== ctx) continue;
        if (r.problems.some((p) => p.key === 'scheduler') && !ctx.bot.running) {
          this.log.warn(`Planner van ${ctx.user.username} liep niet meer; opnieuw gestart`);
          ctx.bot.health.recovered('planner opnieuw gestart (er draaiden geen checks meer)');
          this.#run(ctx);
          this.#watch(ctx);
        }
      } catch (err) {
        this.log.error(`Gezondheidscontrole mislukt (${ctx.user.username}):`, err);
      }
    }
  }

  // Een onverwachte fout in het proces (niet opgevangen promise of exception): bij elke bot vastleggen
  // en melden (hooguit eens per 10 minuten), zodat het niet alleen in de console staat.
  reportProcessError(kind, err) {
    const text = `${kind}: ${err?.message ?? err}`.slice(0, 500);
    this.log.error(`Onverwachte fout (${kind}):`, err);
    const now = Date.now();
    const notify = now - (this.lastProcessAlert ?? 0) > 10 * 60000;
    if (notify) this.lastProcessAlert = now;
    for (const ctx of this.contexts.values()) {
      ctx.bot.health.error('proces', text);
      if (notify) {
        ctx.notifier.send('health', {
          title: '🔴 Kritiek: onverwachte fout in vetobot',
          message: `${text}\n\nDe bot draait nog (of wordt door Docker opnieuw gestart). Open posities: ${Object.keys(ctx.bot.store.state.positions).length}. Kijk op het dashboard of de checks weer lopen.`,
          level: 'error',
        }).catch(() => {});
      }
    }
  }

  start(user) {
    if (user.role === 'monitor') return null;
    const ctx = this.ensure(user);
    ctx.bot.onScheduleChange = () => this.#schedule(ctx);
    ctx.bot.runNow = () => this.#run(ctx);
    this.#run(ctx);
    this.#watch(ctx);
    return ctx;
  }

  startAll() {
    const admin = this.users.admin;
    if (admin) this.migrateLegacy(admin.id);
    for (const u of this.users.data.users) if (!u.disabled && u.role !== 'monitor') this.start(u);
    // Dagoverzicht: elke minuut per gebruiker kijken of het tijd is.
    clearInterval(this.summaryTimer);
    this.summaryTimer = setInterval(() => this.checkSummaries(), 60 * 1000);
    clearInterval(this.healthTimer);
    this.healthTimer = setInterval(() => { this.checkHealth().catch(() => {}); }, 30 * 1000);
    // "Leert hij echt?": meldingen en het weekoverzicht, elke 5 minuten (los van de handel).
    clearInterval(this.learnTimer);
    this.learnTimer = setInterval(() => { this.checkLearning().catch(() => {}); }, LEARN_CHECK.cacheMinutes * 60 * 1000);
    // Bitvavo ↔ Bybit: elke 10 minuten kijken wie een verouderde vergelijking heeft (hooguit eens per 6 uur per
    // gebruiker); de eerste keer 2 minuten na de start, zodat het opstarten van de bots voorgaat.
    clearInterval(this.vcTimer);
    clearTimeout(this.vcStartTimer);
    this.vcTimer = setInterval(() => { this.checkVenueCompare().catch(() => {}); }, 10 * 60 * 1000);
    this.vcStartTimer = setTimeout(() => { this.checkVenueCompare().catch(() => {}); }, 2 * 60 * 1000);
    // Eigen model: bij de start en daarna elk half uur kijken of er een nieuwe is.
    clearInterval(this.modelTimer);
    clearInterval(this.microTimer);
    clearInterval(this.armsTimer);
    clearInterval(this.agentRetryTimer);
    this.refreshModel();
    this.modelTimer = setInterval(() => { this.refreshModel(); this.flushFeedback(); }, 30 * 60 * 1000);
    // Orderboek-kenmerken van de trainer, elke minuut, maar alleen als het model ze gebruikt.
    this.microTimer = setInterval(() => this.refreshMicro(), 60 * 1000);
    this.armsTimer = setInterval(() => { this.refreshArms().catch(() => {}); this.refreshAgent().catch(() => {}); }, 5 * 60 * 1000);
    this.refreshAgent().catch(() => {});
    this.agentRetryTimer = setInterval(() => {
      if (!this.ml.agent || this.ml.agent.cacheUnverified) this.refreshAgent().catch(() => {});
    }, 30 * 1000);
    this.flushFeedback();
  }

  checkSummaries(now = new Date()) {
    const pad = (n) => String(n).padStart(2, '0');
    const hhmm = `${pad(now.getHours())}:${pad(now.getMinutes())}`;
    const today = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
    const sent = [];
    for (const ctx of this.contexts.values()) {
      const s = ctx.settings;
      if (!s.notify.events.dailySummary || hhmm < s.notify.summaryTime || s.data.summaryLastSent === today) continue;
      s.markSummarySent(today);
      sent.push(ctx.user.id);
      ctx.bot.dailySummary().catch((err) => this.log.error(`Dagoverzicht mislukt (${ctx.user.username}):`, err));
    }
    return sent;
  }

  stop(userId) {
    const ctx = this.contexts.get(userId);
    if (!ctx) return;
    clearTimeout(ctx.timer);
    clearTimeout(ctx.watchTimer);
    for (const rt of Object.values(ctx.venues ?? { bitvavo: { stores: ctx.stores } })) {
      rt.stores.paper.save();
      rt.stores.live.save();
    }
    // Het leerdagboek (SQLite) netjes dicht, zodat de map veilig verplaatst kan worden.
    try { ctx.bot._journal?.close?.(); } catch { /* niets aan te doen */ }
    this.contexts.delete(userId);
    this.#wire();
  }

  // Verwijderen: bot stoppen en de map opzij zetten (niet wissen), zodat er niets
  // onherroepelijk verdwijnt.
  archive(userId) {
    this.stop(userId);
    const dir = this.dirOf(userId);
    if (!fs.existsSync(dir)) return;
    const target = path.join(this.root, 'users', '_verwijderd', `${userId}-${Date.now()}`);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.renameSync(dir, target);
  }

  // Netjes afsluiten (update/herstart): eerst niets nieuws meer starten, dan wachten tot lopende checks en
  // orders klaar zijn (anders kan een order bij de beurs gelukt zijn zonder dat de positie is opgeslagen),
  // dan pas alles stoppen en opslaan. Hooguit waitMs; daarna toch stoppen.
  async shutdown(waitMs = 8000) {
    for (const ctx of this.contexts.values()) {
      clearTimeout(ctx.timer);
      clearTimeout(ctx.watchTimer);
      ctx.timer = null;
      ctx.watchTimer = null;
      ctx.bot.shuttingDown = true;
    }
    const busy = () => [...this.contexts.values()].some(({ bot }) => bot.tickPromise || bot.ordering?.size || bot.watching);
    const until = Date.now() + waitMs;
    const idle = Promise.all([...this.contexts.values()].map(({ bot }) =>
      Promise.allSettled([bot.tickPromise, bot.queue].filter(Boolean))));
    await Promise.race([idle, new Promise((r) => setTimeout(r, waitMs))]);
    while (busy() && Date.now() < until) await new Promise((r) => setTimeout(r, 100));
    const left = [...this.contexts.values()].filter(({ bot }) => bot.ordering?.size).map(({ bot }) => [...bot.ordering].join(', '));
    if (left.length) this.log.warn(`Afsluiten terwijl er nog een order liep (${left.join('; ')}); controleer de saldocontrole na de start`);
    this.stopAll();
  }

  stopAll() {
    clearInterval(this.summaryTimer);
    clearInterval(this.healthTimer);
    clearInterval(this.learnTimer);
    clearInterval(this.vcTimer);
    clearTimeout(this.vcStartTimer);
    this.vcTimer = null;
    clearInterval(this.modelTimer);
    clearInterval(this.microTimer);
    clearInterval(this.armsTimer);
    clearInterval(this.agentRetryTimer);
    for (const id of [...this.contexts.keys()]) this.stop(id);
  }

  // Overzicht voor de adminpagina, zonder keys.
  overview() {
    return this.users.list().map((u) => {
      const ctx = this.contexts.get(u.id);
      const b = ctx?.bot;
      const st = b?.store.state;
      return {
        ...u,
        running: Boolean(ctx),
        mode: ctx?.settings.mode ?? null,
        exchange: ctx?.settings.exchange ?? null,
        following: Boolean(b?.following),
        openPositions: st ? Object.keys(st.positions).length : 0,
        trades: st?.trades.length ?? 0,
        realizedEur: st ? st.trades.reduce((a, t) => a + t.pnlEur, 0) : 0,
        lastTickAt: b?.lastTickAt ?? null,
        bitvavoKeysSet: ctx ? Boolean(ctx.secrets.get('bitvavoApiKey') && ctx.secrets.get('bitvavoApiSecret')) : false,
      };
    });
  }
}
