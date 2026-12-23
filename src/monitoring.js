// Monitoring deelt uitsluitend deze expliciete projectie van de beheerder.
// Geen ruwe logs, foutmeldingen, API-configuratie, journal-features of order-ID's.
const num = (x) => Number.isFinite(x) ? x : null;
const numbers = (obj, keys) => Object.fromEntries(keys.map(k => [k, num(obj?.[k])]));
const flag = (x) => typeof x === 'boolean' ? x : null;
const token = (x) => typeof x === 'string' && /^[a-zA-Z0-9._|/+:-]{1,120}$/.test(x) ? x : null;
const date = x => { if (typeof x !== 'number' && typeof x !== 'string') return null; const d = new Date(x); return Number.isFinite(d.getTime()) ? d.toISOString() : null; };
const list = (x) => Array.isArray(x) ? x : [];
const avg = (xs) => xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
const summary = (trades, virtual = false) => {
  const valid = trades.filter(t => Number.isFinite(t.pnlPct));
  const predicted = valid.filter(t => Number.isFinite(t.agent?.expectedPct));
  return { trades: trades.length, avgPct: avg(valid.map(t => t.pnlPct)), winRate: valid.length ? 100 * valid.filter(t => t.pnlPct > 0).length / valid.length : null,
    realizedEur: virtual ? null : trades.reduce((a,t) => a + (num(t.pnlEur) ?? 0), 0),
    measuredCostPct: avg(valid.map(t => t.costPct).filter(Number.isFinite)),
    expectedPct: avg(predicted.map(t => t.agent.expectedPct)),
    predictionError: avg(predicted.map(t => Math.abs(t.pnlPct - t.agent.expectedPct))) };
};
const tradeRow = t => ({ pair: token(t.pair), closedAt: date(t.closedAt), who: t.agent?.explore ? 'verkenner' : t.agent ? 'AI-trader' : 'strategie',
  ...numbers(t, ['pnlPct','pnlEur','costPct','feesEur']), expectedPct: num(t.agent?.expectedPct), recipe: token(t.agent?.recipe) });
const testMetrics = m => numbers(m, ['trades','avgPct','winRate','profitFactor','maxDrawdownPct','edge']);
const comparison = f => f ? { active: num(f.active), status: token(f.status), start: date(f.start), end: date(f.end), incomplete: Boolean(f.error),
  challengers: list(f.keys ?? (f.key ? [f.key] : [])).map(token).filter(Boolean),
  passed: flag(f.result?.passed), lowerDelta: num(f.result?.lowerDelta) } : null;
const version = v => ({ version: num(v.version), active: Boolean(v.active), at: date(v.at), recipe: token(v.publishedKey ?? v.recipeKey),
  decision: token(v.decision), test: testMetrics(v.metrics?.test),
  probation: v.probation ? { status: token(v.probation.status), ...numbers(v.probation, ['trades','need','avgPct']) } : null });

export function monitoringSnapshot(ctx) {
  const { bot, settings } = ctx;
  const s = bot.store.state;
  const trades = list(s.trades);
  const actual = trades.filter(t => !t.virtual);
  const agentTrades = actual.filter(t => t.agent && !t.agent.explore);
  const explorer = [...trades.filter(t => t.virtual), ...list(s.explorationTrades)];
  const legacyExplorer = actual.filter(t => t.agent?.explore);
  const open = bot.openPositionsValue();
  const a = bot.getAgent?.();
  const health = bot.healthStatus({ scheduled: Boolean(ctx.timer) });
  const why = bot.agentWhySummary();
  const risk = bot.risk;
  return {
    at: new Date().toISOString(), mode: token(bot.mode), exchange: token(bot.venue), running: Boolean(bot.running),
    lastTickAt: date(bot.lastTickAt), nextTickAt: date(bot.nextTickAt), checkIntervalMinutes: num(bot.checkIntervalMinutes),
    health: { level: token(health.level), lastTickOkAt: date(health.lastTickOkAt), lastWatchOkAt: date(health.lastWatchOkAt), consecutiveErrors: num(health.consecutiveErrors), problems: list(health.problems).map(p => ({ key: token(p.key), level: token(p.level) })) },
    balanceEur: bot.mode === 'live' ? num(bot.liveBalance?.eurFree) : num(s.balanceEur),
    portfolioEur: open.complete && Number.isFinite(bot.mode === 'live' ? bot.liveBalance?.eurTotal : s.balanceEur)
      ? (bot.mode === 'live' ? bot.liveBalance.eurTotal : s.balanceEur) + open.valueEur : null,
    allTrades: summary(actual), agentTrades: summary(agentTrades), explorer: summary(explorer, true), legacyExplorer: summary(legacyExplorer),
    agentLast24h: summary(agentTrades.filter(t => Date.parse(t.closedAt) >= Date.now() - 86400000)),
    positions: list(open.positions).map(p => ({ pair: token(p.pair), openedAt: date(p.openedAt), ...numbers(p, ['costEur','valueEur','pnlEur','pnlPct']) })),
    trades: actual.slice(0,100).map(tradeRow),
    signals: list(s.decisions).slice(0,100).map(d => ({ pair: token(d.pair), at: date(d.at), outcome: token(d.outcome), aiError: Boolean(d.aiError),
      ...numbers(d.indicators?.agent, ['expectedPct','adjustedPct','threshold']), rsi: num(d.indicators?.rsi), price: num(d.indicators?.close) })),
    settings: { timeframe: token(bot.timeframe), pairs: list(bot.pairs).map(token).filter(Boolean),
      ...numbers(risk, ['stakeEur','maxOpenTrades','maxDailyLossEur','stopLossPct','takeProfitPct','feePct','makerFeePct','slippagePct','watchSeconds','agentOwnStop']),
      ...numbers(bot.strategy, ['agentMode','agentThrAdjust','agentVeto','agentExplore']),
      liveApproved: list(settings.agentLive?.approved).length, liveRisky: Object.keys(settings.agentLive?.risky ?? {}).length },
    model: a ? { recipe: token(a.recipeKey), timeframe: token(a.timeframe), stage: token(a.stage), trainedAt: date(a.meta?.trainedAt),
      costPct: num(a.costPct), threshold: num(bot.agentThreshold(a)), coins: list(a.coins).map(token).filter(Boolean) } : null,
    whyNot: { total: num(why.total), counts: Object.entries(why.counts ?? {}).map(([kind,count]) => ({ kind: token(kind.replaceAll(' ','_')), count: num(count) })),
      bestBelow: numbers(why.bestBelow, ['q','thr']), avgGap: num(why.avgGap) },
  };
}

export function createMonitoring({ users, manager }) {
  // Gedeeld tussen monitoringaccounts; status ophalen verandert geen trainer/model.
  let cached = null, pending = null;
  const readTrainer = async () => {
    if (cached && Date.now() - cached.at < 60000) return cached.value;
    if (!pending) pending = (async () => {
      const configured = Boolean(manager.trainerAccess());
      const status = configured ? await manager.trainerRequest('/status').then(r => r.data).catch(() => null) : null;
      const registry = configured ? await manager.learningRegistry().catch(() => null) : null;
      const a = status?.agent;
      const result = { configured, available: Boolean(status), registryAvailable: Boolean(registry?.available),
        agent: a ? { enabled: flag(a.enabled), busy: flag(a.busy), ...numbers(a,['rounds','tried','possible']), nextAt: date(a.nextAt),
          hours: list(a.hours).map(num).filter(x => x !== null), timeframes: list(a.config?.timeframes).map(token).filter(Boolean),
          efficient: flag(a.config?.efficient), parallel: flag(a.config?.parallel), labEvery: num(a.config?.labEvery),
          cost: numbers(a.costs,['configured','default']), historicalCalibration: numbers(a.historicalCalibration,['expectedPct','actualPct','stressAvgPct','n']),
          recipes: list(a.recipes).slice(0,30).map(r => ({ key: token(r.key), status: token(r.status), validation: numbers(r.score,['avg','tested','trades','edge','drawdown']), test: testMetrics(r.last?.test) })) } : null,
        active: num(registry?.active), pinned: num(registry?.pinned), forward: comparison(registry?.forward), lastForward: comparison(registry?.lastForward),
        versions: list(registry?.versions).filter(v => v.active || v.version === registry.active || v.decision === 'promoted').sort((a,b) => Number(Boolean(b.active || b.version === registry.active))-Number(Boolean(a.active || a.version === registry.active)) || b.version-a.version).slice(0,15).map(version),
        rollbacks: list(registry?.versions).filter(v => v.decision === 'rollback').sort((a,b) => b.version-a.version).slice(0,15)
          .map(v => ({ version: num(v.version), restoredVersion: num(v.restoredVersion), at: date(v.at) })),
        feedbackQueued: num(manager.feedbackQueue?.length), feedbackError: Boolean(manager.ml?.feedbackError), feedbackSentAt: date(manager.ml?.feedbackSentAt) };
      cached = { at: Date.now(), value: result };
      return result;
    })().finally(() => { pending = null; });
    return pending;
  };
  return async () => {
    const owner = users.admin;
    const ctx = owner && !owner.disabled && manager.get(owner.id);
    // Niet zelf starten als de bot uit staat.
    if (!ctx) return { available: false, at: new Date().toISOString() };
    const [trainer, learning] = await Promise.all([readTrainer(), manager.learnCheck(owner.id).catch(() => null)]);
    return { available: true, ...monitoringSnapshot(ctx), trainer,
      learning: learning ? { verdict: token(learning.verdict?.key), checks: list(learning.checks).map(c => ({ key: token(c.key), status: token(c.status) })) } : null };
  };
}
