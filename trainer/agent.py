"""De AI-trader: een lerende agent die zelf uitzoekt wanneer hij koopt en wanneer hij verkoopt.

Geen vaste winstdoelen, stops of looptijden. De agent kijkt naar de markt en naar zijn eigen
positie, kiest een actie, en krijgt als enige beloning de winst of het verlies in % na kosten.

Hoe hij leert (reinforcement learning, "fitted Q-iteration"):
  1. Verkopen leren. Voor posities op allerlei momenten in het verleden leert hij de waarde van
     "nog een candle vasthouden": de koersverandering van die candle plus de waarde van de beste
     keuze daarna (vasthouden of verkopen). Dat herhaalt hij een aantal keer, zodat hij steeds
     verder vooruit leert kijken. Verkopen heeft waarde 0 (je hebt wat je hebt).
     -> Hij verkoopt zodra de verwachte waarde van vasthouden onder 0 komt.
  2. Kopen leren. Voor elk moment in het verleden speelt hij een aankoop na met zijn eigen
     verkoopgedrag uit stap 1, inclusief kosten. Daarop leert hij de waarde van "nu kopen".
     -> Hij koopt als die verwachte waarde boven een drempel ligt.
  3. Eerlijk testen. De koersgeschiedenis wordt in de tijd gesplitst: 70% leren, 15% om de
     koopdrempel te kiezen, 15% als eindtest die hij nooit eerder zag. Daar handelt hij als
     in het echt (één positie per coin, kosten, veiligheidsstop) en wordt vergeleken met
     "niets doen" en "kopen en vasthouden".

Modellen: HistGradientBoostingRegressor (snel, werkt zonder GPU), geëxporteerd als dezelfde
JSON-bomen die de bot in JavaScript uitrekent.
"""
import math
from execution import net_return, stop_fill
import hashlib
import json
import random
import time

import numpy as np

import featcache
import resources
import market as market_agent
from features import FEATURES, WARMUP, context

POS_FEATURES = ['posPnlPct', 'posCandles', 'posMaxPct', 'posDrawPct']
TF_MIN = {'1m': 1, '5m': 5, '15m': 15, '30m': 30, '1h': 60, '2h': 120, '4h': 240}
DEFAULT_TIMEFRAMES = ['15m', '30m', '1h', '5m']


def _fit(X, y, w=None, seed=7, depth=4, leaf=200, iters=120):
    from sklearn.ensemble import HistGradientBoostingRegressor
    m = HistGradientBoostingRegressor(max_iter=iters, max_depth=depth, learning_rate=0.08, min_samples_leaf=leaf,
                                      l2_regularization=1.0, random_state=seed)
    with resources.fit_guard():  # nooit twee trainingen tegelijk; warning-instellingen heel houden
        m.fit(X, y, sample_weight=w)
    return m


def export_reg(model, features, medians):
    """HistGradientBoostingRegressor -> JSON-bomen voor src/mlmodel.js (kind gbdt-reg).
    Uitkomst = init + som van de bladwaarden (de leersnelheid zit al in de bladen)."""
    trees = []
    for pred in model._predictors:
        nodes = pred[0].nodes
        trees.append({
            'f': [int(n['feature_idx']) if not n['is_leaf'] else -2 for n in nodes],
            't': [float(n['num_threshold']) if not n['is_leaf'] else -2.0 for n in nodes],
            'l': [int(n['left']) if not n['is_leaf'] else -1 for n in nodes],
            'r': [int(n['right']) if not n['is_leaf'] else -1 for n in nodes],
            'v': [float(n['value']) for n in nodes],
            'n': [float(n['count']) for n in nodes],
        })
    return {'version': 1, 'kind': 'gbdt-reg', 'features': features, 'init': float(np.ravel(model._baseline_prediction)[0]),
            'learningRate': 1.0, 'medians': medians, 'trees': trees}


def predict_reg_json(m, row):
    total = 0.0
    for t in m['trees']:
        n = 0
        while t['l'][n] != -1:
            n = t['l'][n] if row[t['f'][n]] <= t['t'][n] else t['r'][n]
        total += t['v'][n]
    return m['init'] + m['learningRate'] * total


def _medians(X):
    med = []
    for j in range(X.shape[1]):
        col = X[:, j]
        col = col[~np.isnan(col)]
        med.append(float(np.median(col)) if len(col) else 0.0)
    return med


def _impute(X, med):
    X = X.copy()
    for j, m in enumerate(med):
        bad = np.isnan(X[:, j])
        if bad.any():
            X[bad, j] = m
    return X


def pos_state(entry, price, hmax, h):
    """Kenmerken van de eigen positie: winst nu, hoe lang al, beste stand, terugval vanaf de top."""
    pnl = (price / entry - 1) * 100
    mx = (hmax / entry - 1) * 100
    return [pnl, float(h), mx, mx - pnl]


class Market:
    """Kenmerken van één coin, vooraf uitgerekend (rij per candle; NaN als onbekend)."""

    def __init__(self, pair, candles, ctx, tf=None, cache_dir=None):
        self.pair = pair
        self.c = candles
        # Met opslag (alleen als de BTC-kenmerken er zijn) hoeft alleen het nieuwe stuk uitgerekend.
        self.X = featcache.matrix(pair, tf, candles, ctx, cache_dir if ctx is not None and tf else None)
        self.open = np.array([x[1] for x in candles], dtype=float)
        self.close = np.array([x[4] for x in candles], dtype=float)
        self.high = np.array([x[2] for x in candles], dtype=float)
        self.low = np.array([x[3] for x in candles], dtype=float)
        self.valid = ~np.isnan(self.X[:, 0])
        self.tf_ms = TF_MIN[tf] * 60000 if tf in TF_MIN else int(candles[1][0] - candles[0][0]) if len(candles) > 1 else 0


def _split(n, gap=0):
    """Leren, validatie en eindtest in de tijd na elkaar, met een buffer van gap candles (de
    maximale duur van een trade) tussen de delen: een trade aan het eind van het ene deel loopt
    dan nooit door in het volgende."""
    a, b = int(n * 0.70), int(n * 0.85)
    return (WARMUP, a), (a + gap, b), (b + gap, n)


def _time_split(markets, gap=0, fa=0.70, fb=0.85, test=True):
    """Zoals _split, maar voor alle coins op dezelfde KALENDERTIJD: de grenzen komen van de coin met
    de langste geschiedenis en worden per coin op tijdstip teruggezocht. Een coin met minder
    geschiedenis (later genoteerd, of een gat) leert dan niet in de periode die voor de andere coins
    al de validatie of de eindtest is; de hele markt beweegt samen, dus dat zou lekken.
    Coins met dezelfde candles krijgen precies dezelfde splitsing als met _split.
    test=False (eerdere periodes): de eindtest is leeg, de validatie begint direct na de buffer."""
    ref = max(markets, key=lambda m: len(m.c))
    rts = _times(ref)
    n_ref = len(rts)
    ra, rb = int(n_ref * fa), int(n_ref * fb)
    ta, tb = int(rts[min(ra, n_ref - 1)]), int(rts[min(rb, n_ref - 1)])
    for mk in markets:
        ts = _times(mk)
        n = len(ts)
        if mk is ref:
            a, b = ra, rb
        else:
            # Eerste candle op of na de grens: alles daarvoor ligt vóór de grens.
            a, b = int(np.searchsorted(ts, ta, side='left')), int(np.searchsorted(ts, tb, side='left'))
        if test:
            mk.split = ((WARMUP, a), (min(n, a + gap), b), (min(n, b + gap), n))
        else:
            mk.split = ((WARMUP, a), (min(n, a + gap), b), (b, b))
    return markets


MAX_EXIT_ROWS = 250_000   # plafond voor het aantal leervoorbeelden bij verkopen (geheugen)
MAX_ENTRY_ROWS = 300_000  # en bij kopen


def _eligible(mk, lo, hi, H, step=1):
    """Signaal plus de hele uitvoerhorizon moet binnen dit deel en zonder koersgaten liggen."""
    idx = np.arange(lo, max(lo, hi - H - 1), step, dtype=int)
    if not len(idx):
        return []
    if getattr(mk, 'tf_ms', 0):
        ts = _times(mk)
        broken = np.r_[0, np.cumsum(np.diff(ts) != mk.tf_ms)]
        idx = idx[broken[idx + H + 1] == broken[idx]]
    return idx[mk.valid[idx]].tolist()


def _pos_block(entry, price, hmax, h):
    """pos_state voor veel rijen tegelijk (numpy)."""
    pnl = (price / entry - 1) * 100
    mx = (hmax / entry - 1) * 100
    return np.column_stack([pnl, h.astype(float), mx, mx - pnl])


def _step_for(markets, part_len, step, per_row, cap):
    """Grotere stap als er anders meer dan cap voorbeelden zouden komen."""
    est = sum(max(0, part_len(mk)) for mk in markets) / step * per_row
    return step if est <= cap else int(math.ceil(step * est / cap))


def learn_exit(markets, H, rnd, say, iters=5, per_entry=6, step=3, fit_kw=None, pol=(1, 0.0), safety_stop=10):
    """Stap 1: de waarde van vasthouden leren (fitted Q-iteration).
    Elk voorbeeld: positie geopend op candle i, nu h candles later.
    Per coin als numpy-blok opgebouwd en met een plafond, zodat het geheugen niet meegroeit met
    het aantal dagen en coins."""
    step = _step_for(markets, lambda mk: mk.split[0][1] - H - 2 - mk.split[0][0], step, min(per_entry, H - 1), MAX_EXIT_ROWS)
    S, S2, R, last, held = [], [], [], [], []
    for mk in markets:
        lo, hi = mk.split[0]
        ts, es, hs_, rm, rm2 = [], [], [], [], []
        for i in _eligible(mk, lo, hi, H, step):
            entry = mk.open[i + 1]
            hs = sorted(rnd.sample(range(1, H), min(per_entry, H - 1)))
            run_max = entry
            floor = entry * (1 - safety_stop / 100)
            j_prev = i + 1
            for h in hs:
                t = i + h
                if j_prev <= t:
                    if mk.low[j_prev:t + 1].min() <= floor:
                        break  # positie was al gestopt: geen fictieve Q-toestand na verkoop
                    run_max = max(run_max, mk.high[j_prev:t + 1].max())
                j_prev = t + 1
                if not (mk.valid[t] and mk.valid[t + 1]):
                    continue
                ts.append(t)
                es.append(entry)
                hs_.append(h)
                rm.append(run_max)
                rm2.append(max(run_max, mk.high[t + 1]))
        if not ts:
            continue
        t, e, h, r1, r2 = np.array(ts), np.array(es), np.array(hs_), np.array(rm), np.array(rm2)
        p, p2 = mk.close[t], mk.close[t + 1]
        S.append(np.hstack([mk.X[t], _pos_block(e, p, r1, h)]))
        S2.append(np.hstack([mk.X[t + 1], _pos_block(e, p2, r2, h + 1)]))
        floor = e * (1 - safety_stop / 100)
        stopped = mk.low[t + 1] <= floor
        next_price = np.where(stopped, stop_fill(mk.open[t + 1], floor), mk.open[t + 2])
        R.append((next_price - mk.open[t + 1]) / e * 100)
        last.append((h + 1 >= H) | stopped)
        held.append(h + 1)
    if not S:
        return None, None
    S, S2, R, last, held = np.vstack(S), np.vstack(S2), np.concatenate(R), np.concatenate(last), np.concatenate(held)
    if len(S) < 2000:
        return None, None
    med = _medians(S)
    S, S2 = _impute(S, med), _impute(S2, med)
    q2 = np.zeros(len(S))
    model = None
    for k in range(iters):
        # Waarde van de volgende stap volgens het geduld uit het recept: binnen de minimale duur moet
        # hij vasthouden (q2); daarna houdt hij vast zolang q2 >= -marge, anders verkoopt hij (0).
        nxt = np.where(held < pol[0], q2, np.where(q2 >= -pol[1], q2, 0.0))
        y = R + np.where(last, 0.0, nxt)
        model = _fit(S, y, seed=7 + k, **(fit_kw or {}))
        q2 = model.predict(S2)
        say(k)
    return model, med


_WHY = ('einde data', 'veiligheidsstop', 'zelf verkocht', 'maximale duur')


def simulate_exits(mk, idx, exit_model, exit_med, H, safety_stop, pol=(1, 0.0)):
    """Speel aankopen op candles idx na met het geleerde verkoopgedrag. Geeft per aankoop
    (rendement % zonder kosten, aantal candles, reden). Alle aankopen tegelijk per stap (numpy)."""
    m = len(idx)
    if not m:
        return []
    idx = np.asarray(idx, dtype=np.int64)
    n = len(mk.c)
    opens = mk.open
    entry = opens[idx + 1]
    runmax = entry.copy()
    ret = np.zeros(m)
    held = np.zeros(m, dtype=np.int64)
    why = np.full(m, -1, dtype=np.int64)
    active = np.arange(m)
    min_hold = max(1, pol[0])
    for h in range(1, H + 1):
        if not len(active):
            break
        t = idx[active] + h
        floor = entry[active] * (1 - safety_stop / 100)
        stop = mk.low[t] <= floor
        if stop.any():
            a = active[stop]
            ret[a] = (stop_fill(opens[t[stop]], floor[stop]) / entry[a] - 1) * 100
            held[a], why[a] = h, 1
            active, t = active[~stop], t[~stop]
        if not len(active):
            break
        runmax[active] = np.maximum(runmax[active], mk.high[t])
        end = t >= n - 1
        if end.any():
            a = active[end]
            ret[a] = (mk.close[t[end]] / entry[a] - 1) * 100
            held[a], why[a] = h, 0
            active, t = active[~end], t[~end]
        if not len(active):
            break
        if h == H:
            sell = np.ones(len(active), dtype=bool)
        elif h >= min_hold:
            rows = np.hstack([mk.X[t], _pos_block(entry[active], mk.close[t], runmax[active], np.full(len(active), h))])
            sell = exit_model.predict(_impute(rows, exit_med)) < -pol[1]
        else:
            continue
        if sell.any():
            a = active[sell]
            ret[a] = (opens[t[sell] + 1] / entry[a] - 1) * 100
            held[a], why[a] = h + 1, 3 if h == H else 2
            active = active[~sell]
    return [(float(r), int(d), _WHY[w]) for r, d, w in zip(ret, held, why)]


def learn_entry(markets, exit_model, exit_med, H, cost, safety_stop, step=2, extra=None, fit_kw=None, pol=(1, 0.0)):
    """Stap 2: de waarde van "nu kopen" leren: nagespeeld met het eigen verkoopgedrag, na kosten."""
    X, y, w = [], [], []
    step = _step_for(markets, lambda mk: mk.split[0][1] - H - 2 - mk.split[0][0], step, 1, MAX_ENTRY_ROWS)
    for mk in markets:
        lo, hi = mk.split[0]
        idx = _eligible(mk, lo, hi, H, step)
        if not idx:
            continue
        res = simulate_exits(mk, idx, exit_model, exit_med, H, safety_stop, pol)
        for i, r in zip(idx, res):
            X.append(mk.X[i])
            y.append(net_return(r[0], getattr(mk, 'cost', cost)))
            w.append(1.0)
    nf = len(FEATURES)
    for row, ret, *weights in extra or []:
        # Echte trades (feedback van de bot): een resultaat dat geen getal is (NaN/inf) of een rij
        # met een verkeerd aantal kenmerken overslaan; inf in een kenmerk telt als onbekend (mediaan).
        # Anders loopt de training vast of leert hij van onzin.
        try:
            ret = float(ret)
            row = np.asarray(row, dtype=float)
            wt = float(weights[0]) if weights else 3.0
        except (TypeError, ValueError):
            continue
        if not math.isfinite(ret) or row.shape != (nf,) or not (math.isfinite(wt) and wt > 0):
            continue
        X.append(np.where(np.isinf(row), np.nan, row))
        y.append(ret)
        w.append(wt)
    if len(X) < 1500:
        return None, None
    X = np.array(X, dtype=float)
    med = _medians(X)
    return _fit(_impute(X, med), np.array(y), np.array(w), **(fit_kw or {})), med


def _part_outcomes(mk, part, entry_model, entry_med, exit_model, exit_med, H, safety_stop, pol=(1, 0.0)):
    """Voor één coin en één periode: verwachte waarde per candle en de uitkomst als hij daar
    zou kopen (in één keer uitgerekend, zodat drempels snel te vergelijken zijn)."""
    lo, hi = mk.split[part]
    cand = _eligible(mk, lo, hi, H)
    if not cand:
        return {}, lo, hi
    q = entry_model.predict(_impute(mk.X[cand], entry_med))
    idx = [i for i, v in zip(cand, q) if v > 0]
    res = simulate_exits(mk, idx, exit_model, exit_med, H, safety_stop, pol) if idx else []
    qmap = dict(zip(cand, q))
    return {i: (qmap[i], r) for i, r in zip(idx, res)}, lo, hi


def _times(mk):
    """Tijdstippen van de candles als numpy-array (zuinig: 8 bytes per candle)."""
    if getattr(mk, 'ts', None) is None:
        mk.ts = np.fromiter((x[0] for x in mk.c), dtype=np.int64, count=len(mk.c))
    return mk.ts


def _find(ts, t):
    j = int(np.searchsorted(ts, t))
    return j if j < len(ts) and ts[j] == t else None


def market_move(bench, t0, t1, *, open_entry=False, open_exit=False):
    """Wat de markt deed tussen twee tijdstippen: gemiddelde koersverandering (%) van alle coins
    die op beide momenten een candle hebben. None als geen enkele coin dat heeft."""
    moves = []
    for m in bench:
        ts = _times(m)
        a, b = _find(ts, t0), _find(ts, t1)
        if a is not None and b is not None:
            start = (m.open if open_entry else m.close)[a]
            end = (m.open if open_exit else m.close)[b]
            if start > 0:
                moves.append((end / start - 1) * 100)
    return sum(moves) / len(moves) if moves else None


def portfolio(trades, markets, slots=2, start=100.0, accepted=None):
    """Een echte portefeuille door de tijd: startvermogen, hooguit `slots` trades tegelijk, elke
    nieuwe trade krijgt een gelijk deel van het vermogen (vermogen / slots, nooit meer dan het vrije
    geld). Trades van alle coins op echte tijd door elkaar; is alles bezet, dan wordt een trade
    overgeslagen. Het vermogen wordt elke candle gewaardeerd tegen de koers van dat moment, dus ook
    verlies tijdens een trade telt mee in de terugval.
    trades: [{'pair', 'i' (candle van kopen), 'held' (candles), 'ret' (% na kosten), 'mkt' (% markt)}].
    Geeft returnPct, excessPct (resultaat boven de markt tijdens de trades), maxDrawdownPct (% van
    het vermogen), underwaterDays (langste periode onder de top), taken en skipped."""
    if not trades:
        return {'returnPct': 0.0, 'excessPct': 0.0, 'maxDrawdownPct': 0.0, 'underwaterDays': 0.0, 'taken': 0, 'skipped': 0}
    mks = {m.pair: m for m in markets}
    for m in mks.values():
        _times(m)
    entries = sorted(trades, key=lambda t: (int(mks[t['pair']].ts[t.get('fill', t['i'])]), t['pair']))
    grid = sorted({int(mks[t['pair']].ts[j]) for t in trades
                   for j in range(t.get('fill', t['i']), min(t['i'] + max(1, t['held']), len(mks[t['pair']].ts) - 1) + 1)})
    cash, excess, open_, k = start, 0.0, [], 0
    peak, dd, taken, skipped = start, 0.0, 0, 0
    under_since, under_max = None, 0
    for now in grid:
        # Eerst verkopen wat nu afloopt, dan kopen.
        keep = []
        for p in open_:
            if p['exit_ts'] < now or (p['exit_ts'] == now and not p['intrabar']):
                cash += p['alloc'] * (1 + p['ret'] / 100)
                if p['mkt'] is not None:
                    excess += p['alloc'] * (p['ret'] - p['mkt']) / 100
            else:
                keep.append(p)
        open_ = keep
        while k < len(entries) and int(mks[entries[k]['pair']].ts[entries[k].get('fill', entries[k]['i'])]) <= now:
            t = entries[k]
            k += 1
            if len(open_) >= slots or any(p['pair'] == t['pair'] for p in open_):
                skipped += 1
                continue
            m = mks[t['pair']]
            alloc = cash / (slots - len(open_))
            if alloc <= 0:
                skipped += 1
                continue
            end = min(t['i'] + max(1, t['held']), len(m.ts) - 1)
            cash -= alloc
            open_.append({'pair': t['pair'], 'm': m, 'i': t.get('fill', t['i']), 'fill_price': m.open[t['fill']] if 'fill' in t else m.close[t['i']], 'cost': t.get('cost', 0), 'intrabar': t.get('why') == 'veiligheidsstop', 'alloc': alloc, 'ret': t['ret'], 'mkt': t.get('mkt'),
                          'exit_ts': int(m.ts[end])})
            if accepted is not None:
                accepted.append(t)
            taken += 1
        # Stops binnen de candle volgen pas na alle aankopen aan de open.
        keep = []
        for p in open_:
            if p['exit_ts'] <= now:
                cash += p['alloc'] * (1 + p['ret'] / 100)
                if p['mkt'] is not None:
                    excess += p['alloc'] * (p['ret'] - p['mkt']) / 100
            else:
                keep.append(p)
        open_ = keep
        equity = cash + sum(_value(p, now) for p in open_)
        if equity >= peak:
            peak = equity
            if under_since is not None:
                under_max = max(under_max, now - under_since)
            under_since = None
        else:
            dd = max(dd, (peak - equity) / peak * 100)
            under_since = now if under_since is None else under_since
    for p in open_:
        cash += p['alloc'] * (1 + p['ret'] / 100)
        if p['mkt'] is not None:
            excess += p['alloc'] * (p['ret'] - p['mkt']) / 100
    if under_since is not None:
        under_max = max(under_max, grid[-1] - under_since)
    return {'returnPct': (cash / start - 1) * 100, 'excessPct': excess / start * 100, 'maxDrawdownPct': dd,
            'underwaterDays': round(under_max / 86_400_000, 1), 'taken': taken, 'skipped': skipped}


def _value(p, now):
    """Waarde van een open positie op tijdstip now (slotkoers van die candle)."""
    m = p['m']
    j = int(np.searchsorted(m.ts, now, side='right')) - 1
    j = max(p['i'], min(j, len(m.close) - 1))
    return p['alloc'] * (1 + net_return((m.close[j] / p['fill_price'] - 1) * 100, p['cost']) / 100)


def _by_regime(trades):
    """Resultaat per marktfase bij het kopen (voor de Strategy Agent): aantal trades, gemiddeld
    resultaat, voordeel boven de markt, aandeel met winst en de winstfactor."""
    out = {}
    for reg in {t['reg'] for t in trades if t.get('reg')}:
        ts = [t for t in trades if t.get('reg') == reg]
        cmp = [t for t in ts if t['mkt'] is not None]
        out[reg] = {'trades': len(ts), 'avgPct': sum(t['ret'] for t in ts) / len(ts),
                    'edgePct': sum(t['ret'] - t['mkt'] for t in cmp) / len(cmp) if cmp else None,
                    'winRate': sum(1 for t in ts if t['ret'] > 0) / len(ts) * 100,
                    'profitFactor': profit_factor([t['ret'] for t in ts])}
    return out


# ---------- Uitgebreidere beoordeling van de trades ----------
# Volatiliteit bij het instappen (moet precies zo als in de bot): de ATR in % op het instapmoment
# gedeeld door de mediaan van de ATR in % van dezelfde coin over de VOORGAANDE VOL_WINDOW candles
# (alleen verleden: het instapcandle zelf telt niet mee in de mediaan, latere candles nooit).
# Verhouding > VOL_HIGH: 'hoog', < VOL_LOW: 'laag', anders 'normaal'. Met minder dan VOL_MIN_CANDLES
# bekende waarden in dat venster is de volatiliteit onbekend (de trade telt dan niet mee per fase).
VOL_WINDOW = 500
VOL_HIGH = 1.5
VOL_LOW = 0.67
VOL_MIN_CANDLES = 100
VOL_REGIMES = ['hoog', 'normaal', 'laag']
ATR_COL = FEATURES.index('atrPct')


def vol_ratio(atr, i, window=VOL_WINDOW, min_n=VOL_MIN_CANDLES):
    """ATR% op candle i gedeeld door de mediaan van ATR% over candles [i - window, i - 1].
    atr: reeks ATR% per candle (NaN/None = onbekend). Gebruikt niets van na candle i.
    None als onbekend (te weinig geschiedenis, geen ATR op i, mediaan 0)."""
    if i is None or i < 0 or i >= len(atr):
        return None
    now = atr[i]
    if now is None or not math.isfinite(float(now)):
        return None
    past = np.asarray(atr[max(0, i - window):i], dtype=float)
    past = past[np.isfinite(past)]
    if len(past) < min_n:
        return None
    med = float(np.median(past))
    return float(now) / med if med > 0 else None


def vol_regime(ratio):
    """'hoog' / 'normaal' / 'laag' bij een volatiliteitsverhouding, None als die onbekend is."""
    if ratio is None:
        return None
    return 'hoog' if ratio > VOL_HIGH else 'laag' if ratio < VOL_LOW else 'normaal'


def profit_factor(rets):
    """Som van de winsten gedeeld door de som van de verliezen (absoluut). None zonder verlies."""
    loss = -sum(r for r in rets if r < 0)
    return sum(r for r in rets if r > 0) / loss if loss > 0 else None


def trade_metrics(rets):
    """Extra cijfers over de trade-rendementen (% na kosten, per trade):
    - netReturnPct: SAMENGESTELD rendement, alsof elke trade na elkaar het hele vermogen inzet:
      (product van (1 + r/100) - 1) x 100. Een theoretisch maximum, NIET haalbaar (trades lopen
      tegelijk en de bot zet een vaste inzet in); het realistische rendement is portfolio.returnPct;
    - profitFactor: som winst / |som verlies| (None als er geen verlies is);
    - sharpe: gemiddelde / standaardafwijking (steekproef) van de trade-rendementen, per trade en
      niet op jaarbasis (None bij minder dan 2 trades of als alle trades even groot zijn);
    - stdPct: die standaardafwijking zelf (None bij minder dan 2 trades), voor de statistische toets
      van de poortwachter;
    - avgWinPct / avgLossPct: gemiddelde winnende en verliezende trade (None als die er niet zijn);
    - grossWinPct / grossLossPct: som winst en |som verlies| (om over rondes op te tellen)."""
    rets = [float(r) for r in rets]
    n = len(rets)
    wins = [r for r in rets if r > 0]
    losses = [r for r in rets if r < 0]
    growth = 1.0
    for r in rets:
        growth *= max(0.0, 1 + r / 100)
    sharpe = sd = None
    if n >= 2:
        mean = sum(rets) / n
        sd = math.sqrt(sum((r - mean) ** 2 for r in rets) / (n - 1))
        sharpe = mean / sd if sd > 1e-12 else None
    return {'netReturnPct': (growth - 1) * 100 if n else 0.0, 'profitFactor': profit_factor(rets), 'sharpe': sharpe, 'stdPct': sd,
            'avgWinPct': sum(wins) / len(wins) if wins else None, 'avgLossPct': sum(losses) / len(losses) if losses else None,
            'grossWinPct': sum(wins), 'grossLossPct': -sum(losses)}


def _by_volatility(trades):
    """Resultaat per volatiliteit bij het kopen ('hoog' / 'normaal' / 'laag'), met het voordeel boven
    de markt (edgePct, None als de marktbeweging van geen enkele trade bekend is)."""
    out = {}
    for reg in VOL_REGIMES:
        ts = [t for t in trades if t.get('vol') == reg]
        if ts:
            cmp = [t for t in ts if t.get('mkt') is not None]
            out[reg] = {'trades': len(ts), 'avgPct': sum(t['ret'] for t in ts) / len(ts),
                        'winRate': sum(1 for t in ts if t['ret'] > 0) / len(ts) * 100,
                        'profitFactor': profit_factor([t['ret'] for t in ts]),
                        'edgePct': sum(t['ret'] - t['mkt'] for t in cmp) / len(cmp) if cmp else None}
    return out


def _atr_series(mk):
    """ATR% per candle van een coin (uit de kenmerken), of None als die er niet zijn."""
    X = getattr(mk, 'X', None)
    if X is None or getattr(X, 'ndim', 0) != 2 or X.shape[1] <= ATR_COL:
        return None
    return X[:, ATR_COL]


def entry_vol_regime(mk, i):
    """Volatiliteit van coin mk bij instappen op candle i (zie vol_ratio)."""
    atr = _atr_series(mk)
    return vol_regime(vol_ratio(atr, i)) if atr is not None else None


def calibration(trades):
    """Out-of-sample voorspelfout, alleen uitgevoerde trades. Geen bijstelling op de eindtest."""
    rows = [(t['expected'], t['ret']) for t in trades if 'expected' in t]
    if not rows:
        return None
    q, actual = np.asarray(rows).T
    return {'n': len(rows), 'expectedPct': float(q.mean()), 'actualPct': float(actual.mean()),
            'biasPct': float((actual - q).mean()), 'maePct': float(np.abs(actual - q).mean()),
            'stressAvgPct': float(np.mean(net_return(actual, .2)))}


def backtest(markets, part, entry_model, entry_med, exit_model, exit_med, H, cost, safety_stop, thresholds, cache=None, bench=None, regimes=None, slots=2, pol=(1, 0.0)):
    """Handelen zoals in het echt op een deel van de tijd (1 = validatie, 2 = eindtest):
    één positie per coin, kopen als de verwachte waarde > drempel, verkopen met het geleerde
    gedrag. Geeft per drempel het resultaat, ook vergeleken met de markt (bench: de coins waarmee
    vergeleken wordt, standaard dezelfde) tijdens precies dezelfde trades. Met regimes (Market
    Agent) ook per marktfase bij het kopen."""
    if cache is None:
        cache = {}
    bench = bench or markets
    out = {}
    for thr in thresholds:
        trades, bh = [], []
        for mk in markets:
            key = (mk.pair, part)
            if key not in cache:
                cache[key] = _part_outcomes(mk, part, entry_model, entry_med, exit_model, exit_med, H, safety_stop, pol)
            oc, lo, hi = cache[key]
            if hi - lo < 10:
                continue
            c_mk = getattr(mk, 'cost', cost)
            bh.append(net_return((mk.close[hi - 1] / mk.close[lo] - 1) * 100, c_mk))
            i = lo
            while i < hi - 1:
                o = oc.get(i)
                if o and o[0] > thr:
                    ret, held, why = o[1]
                    end = min(i + held, len(mk.c) - 1)
                    # Voor een stop is het exacte intrabar-moment onbekend; slotkoers is
                    # een benadering voor het marktvergelijkingscijfer.
                    mkt = market_move(bench, int(mk.c[i + 1][0]), int(mk.c[end][0]),
                                      open_entry=True, open_exit=why not in ('veiligheidsstop', 'einde data'))
                    reg = regimes.at(mk.pair, int(mk.c[i][0]) + mk.tf_ms) if regimes else None
                    trades.append({'pair': mk.pair, 'i': i, 'fill': i + 1, 'ret': net_return(ret, c_mk), 'held': held, 'why': why, 'mkt': mkt, 'reg': reg, 'cost': c_mk, 'expected': o[0],
                                   'vol': entry_vol_regime(mk, i)})
                    i += max(1, held)
                else:
                    i += 1
        executed = []
        # Risico: de terugval van een echte portefeuille (zoveel trades tegelijk als de bot, op echte
        # tijd, ook verlies tijdens een trade), in % van het vermogen.
        pf = portfolio(trades, markets, slots, accepted=executed)
        trades = executed
        n = len(trades)
        total = sum(t['ret'] for t in trades)
        dd = pf['maxDrawdownPct']
        # Vergelijken met meedobberen: wat de markt tijdens elke trade deed, en het voordeel daarboven.
        cmp = [t for t in trades if t['mkt'] is not None]
        out[thr] = {
            'marketPct': sum(t['mkt'] for t in cmp) / len(cmp) if cmp else None,
            'edgePct': sum(t['ret'] - t['mkt'] for t in cmp) / len(cmp) if cmp else None,
            'beatMarketRate': sum(1 for t in cmp if t['ret'] > t['mkt']) / len(cmp) * 100 if cmp else None,
            'maxDrawdownPct': dd, 'portfolio': pf, 'worstPct': min((t['ret'] for t in trades), default=None),
            'trades': n, 'avgPct': total / n if n else None, 'totalPct': total,
            'winRate': sum(1 for t in trades if t['ret'] > 0) / n * 100 if n else None,
            'avgHeld': sum(t['held'] for t in trades) / n if n else None,
            'buyHoldPct': sum(bh) / len(bh) if bh else None,
            'exits': {k: sum(1 for t in trades if t['why'] == k) for k in ('zelf verkocht', 'veiligheidsstop', 'maximale duur', 'einde data')},
            'byRegime': _by_regime(trades),
            # Uitgebreidere beoordeling (zie trade_metrics) en het resultaat per volatiliteit.
            **trade_metrics([t['ret'] for t in trades]),
            'byVolatility': _by_volatility(trades),
            'calibration': calibration(trades),
            'byPair': {p: {'trades': sum(1 for t in trades if t['pair'] == p), 'totalPct': sum(t['ret'] for t in trades if t['pair'] == p)}
                       for p in {t['pair'] for t in trades}},
        }
    return out


RECIPE_DEFAULT = {'timeframe': '15m', 'holdDays': 2, 'depth': 4, 'leaf': 200, 'look': 5, 'minHold': 1, 'margin': 0.0}
MIN_TEST_AVG = 0.1     # gemiddeld minstens zoveel % per trade in de eindtest
MIN_TEST_TRADES = 30   # en minstens zoveel trades, anders kan het toeval zijn


def recipe_text(r):
    """Een recept in gewone taal."""
    import thoughts as T
    depth = {3: 'eenvoudig', 4: 'gemiddeld', 6: 'uitgebreid'}.get(r['depth'], str(r['depth']))
    txt = (f"{r['timeframe']}-candles, hooguit {T.hold(int(r['holdDays'] * 1440))} vasthouden, {depth} model, "
           f"{r['look']} stappen vooruitkijken")
    if r.get('minHold', 1) != 1:
        txt += f", minstens {r['minHold']} candles vasthouden"
    if r.get('margin', 0) != 0:
        txt += f", verkopen pas onder -{r['margin']:g}%".replace('.', ',')
    return txt


THRESHOLDS = (0.0, 0.1, 0.2, 0.3, 0.5, 0.8, 1.2)
# Eerdere periodes: leren tot fractie a van de geschiedenis, testen op a..b (met buffer). De gewone
# validatie (0,70..0,85) is de laatste periode; de eindtest (0,85..1) blijft de controle.
FOLDS = ((0.40, 0.55), (0.55, 0.70))


def _before(extra, ts):
    """Echte trades die helemaal vóór tijdstip ts liggen (anders lekt de testperiode in het leren)."""
    return [(row, ret, t[2]) if len(t) > 2 else (row, ret) for row, ret, *t in extra
            if t and t[0] and t[0] < ts and (len(t) < 2 or (t[1] and t[0] <= t[1] < ts))]


def _fold(markets, a, b, H, rnd, recipe, fit_kw, pol, cost, safety, extra, regimes, slots):
    """Eén eerdere periode: leer op [begin, a], test op [a + buffer, b]. Geeft het resultaat per
    koopdrempel, of None als er te weinig data is."""
    saved = [mk.split for mk in markets]
    try:
        # Op kalendertijd, net als de gewone splitsing (zie _time_split).
        _time_split(markets, H, a, b, test=False)
        exit_model, exit_med = learn_exit(markets, H, rnd, lambda k: None, iters=recipe['look'], fit_kw=fit_kw, pol=pol, safety_stop=safety)
        if exit_model is None:
            return None
        start = min(int(mk.c[min(mk.split[1][0], len(mk.c) - 1)][0]) for mk in markets)
        entry_model, entry_med = learn_entry(markets, exit_model, exit_med, H, cost, safety, extra=_before(extra, start), fit_kw=fit_kw, pol=pol)
        if entry_model is None:
            return None
        return backtest(markets, 1, entry_model, entry_med, exit_model, exit_med, H, cost, safety, THRESHOLDS,
                        bench=markets, regimes=regimes, slots=slots, pol=pol)
    finally:
        for mk, sp in zip(markets, saved):
            mk.split = sp


def input_id(markets, recipe, safety, slots, extra, folds):
    """Hetzelfde recept op dezelfde invoer levert geen onafhankelijk nieuw bewijs."""
    digest = hashlib.sha256()
    digest.update(json.dumps(['next-open-v1', FEATURES, recipe, safety, slots, extra, folds], sort_keys=True).encode())
    for m in markets:
        digest.update(json.dumps([m.pair, m.cost, len(m.c)]).encode())
        digest.update(np.asarray(m.c, dtype='<f8').tobytes())
        digest.update(np.asarray(m.X, dtype='<f8').tobytes())
    return digest.hexdigest()


def threshold_score(folds, thr):
    """Netto portefeuilleresultaat telt, niet de som van honderden overlappende trades.
    Straf een slechte periode en hoge terugval; een niet-handelen benchmark verdient 0."""
    rows = [f['vals'][thr] for f in folds]
    returns = [(r.get('portfolio') or {}).get('returnPct', r['totalPct']) for r in rows]
    risk = max((r.get('maxDrawdownPct') or 0 for r in rows), default=0)
    return sum(returns) + min(0, min(returns)) - .25 * risk


def train_agent(cfg, recipe, fetch, pairs, log=print, progress=None, extra=None, seed=1):
    """Train een AI-trader volgens een recept (candle-tijd, maximale duur, modelgrootte, hoe ver
    vooruitkijken). Kiest zelf de koopdrempel én de coins (op de validatie), en test daarna eerlijk.
    Geeft (agent_json_of_None, rapport)."""
    if isinstance(recipe, str):
        recipe = {**RECIPE_DEFAULT, 'timeframe': recipe}
    recipe = {**RECIPE_DEFAULT, **recipe}
    tf = recipe['timeframe']
    step = progress or (lambda *a: None)
    started = time.time()
    rnd = random.Random(seed)
    cost = float(cfg['costPct'])
    safety = float((cfg.get('agent') or {}).get('safetyStopPct') or 10)
    slots = int((cfg.get('agent') or {}).get('maxOpen') or 2)
    # Geduld bij verkopen: minimaal vasthouden (candles) en verkoopmarge (%), zoekt hij zelf uit.
    pol = (int(recipe.get('minHold', 1)), float(recipe.get('margin', 0.0)))
    H = int(min(400, max(12, recipe['holdDays'] * 1440 // TF_MIN.get(tf, 15))))
    fit_kw = {'depth': recipe['depth'], 'leaf': recipe['leaf']}
    step('agent', 0, 5, f'AI-trader {tf}: koersen klaarzetten')
    try:
        ctx = context(fetch('BTC/EUR', tf, int(cfg['days'])))
    except Exception:
        ctx = None
    markets = []
    for pair in pairs:
        try:
            c = fetch(pair, tf, int(cfg['days']))
        except Exception as e:
            log(f'AI-trader: {pair} {tf} ophalen mislukt: {e}')
            continue
        if len(c) < WARMUP + 6 * H:
            continue
        try:
            prices = np.asarray(c, dtype=float)
            if (prices.ndim != 2 or prices.shape[1] < 6 or not np.isfinite(prices).all()
                    or np.any(prices[:, 1:5] <= 0) or np.any(np.diff(prices[:, 0]) <= 0)
                    or np.any(prices[:, 2] < np.maximum(prices[:, 1], prices[:, 4]))
                    or np.any(prices[:, 3] > np.minimum(prices[:, 1], prices[:, 4]))):
                raise ValueError('ongeldige OHLCV')
        except (ValueError, TypeError):
            log(f'AI-trader: {pair} {tf} ongeldige koersen, overgeslagen')
            continue
        mk = Market(pair, c, ctx, tf, cfg.get('featureCache'))
        # Werkelijke kosten van deze coin (gemeten door de bot), anders de ingestelde kosten.
        mk.cost = float((cfg.get('costs') or {}).get(pair, cost))
        markets.append(mk)
    base = {'timeframe': tf, 'recipe': recipe, 'ok': False, 'executionVersion': 'next-open-v1'}
    if len(markets) < 1:
        return None, {**base, 'reason': 'Te weinig koersen voor dit recept'}
    # Leren, validatie en eindtest voor alle coins op dezelfde kalendertijd (geen lek via een coin
    # met minder geschiedenis).
    _time_split(markets, H)
    val_start = min(int(mk.c[min(mk.split[1][0], len(mk.c) - 1)][0]) for mk in markets)
    extra_all = extra or []
    extra = _before(extra_all, val_start)
    fingerprint = input_id(markets, recipe, safety, slots, extra or [], cfg.get('folds', True))
    if fingerprint == cfg.get('previousInput'):
        return None, {**base, 'duplicate': True, 'reason': 'De trainingsdata zijn ongewijzigd'}
    base['inputId'] = fingerprint
    step('agent', 1, 5, f'AI-trader {tf}: leren wanneer verkopen')
    exit_model, exit_med = learn_exit(markets, H, rnd, lambda k: step('agent', 1, 5, f"AI-trader {tf}: verkopen leren, stap {k + 1}/{recipe['look']}"),
                                      iters=recipe['look'], fit_kw=fit_kw, pol=pol, safety_stop=safety)
    if exit_model is None:
        return None, {**base, 'reason': 'Te weinig voorbeelden om verkopen te leren'}
    step('agent', 2, 5, f'AI-trader {tf}: leren wanneer kopen')
    # Echte trades van de bot alleen als ze vóór de validatie liggen: anders lekt de eindtest
    # (die altijd de nieuwste periode is) in het leren.
    entry_model, entry_med = learn_entry(markets, exit_model, exit_med, H, cost, safety, extra=extra, fit_kw=fit_kw, pol=pol)
    if entry_model is None:
        return None, {**base, 'reason': 'Te weinig voorbeelden om kopen te leren'}
    step('agent', 3, 5, f'AI-trader {tf}: koopdrempel en coins kiezen')
    # Koopdrempel kiezen op de validatieperiode (niet op de eindtest). Het resultaat op de validatie
    # (alle coins) is ook waarop recepten gekozen en gerangschikt worden; de eindtest is alleen de
    # controle (goed genoeg: ja of nee).
    regimes = market_agent.build(fetch, [m.pair for m in markets], int(cfg['days']), log=log, cache_dir=cfg.get('featureCache'))
    vals = backtest(markets, 1, entry_model, entry_med, exit_model, exit_med, H, cost, safety, THRESHOLDS,
                    bench=markets, regimes=regimes, slots=slots, pol=pol)
    # Eerdere periodes (walk-forward): hetzelfde recept opnieuw geleerd op een korter stuk verleden en
    # getest op de periode erna. Werkt een recept in meerdere periodes, dan is het minder vaak toeval.
    ref = max(markets, key=lambda m: len(m.c))
    when = lambda i: time.strftime('%Y-%m-%d %H:%M', time.gmtime(ref.c[min(i, len(ref.c) - 1)][0] / 1000))
    folds = []
    # Alleen de moeite waard als het recept op de gewone validatie al winst maakt; anders valt het
    # toch af en sparen we de rekentijd voor het volgende recept.
    promising = any(v['trades'] >= max(10, len(markets) * 2) and v['totalPct'] > 0 for v in vals.values())
    if cfg.get('runLab'):
        step('agent', 3, 5, 'Speeltuin: modellen per marktfase en fictieve portefeuilles')
        try:
            import lab
            base['lab'] = lab.evaluate(markets, regimes, slots)
        except Exception as exc:
            log(f'Speeltuin overgeslagen: {exc}')
            base['lab'] = {'reason': 'Onderzoek afgebroken wegens ongeldige of ontbrekende gegevens'}
    # Alleen bij nieuwe recepten. Zonder winstgevende drempel zijn er geen extra
    # folds en kan de eindtest de afwijzing onmogelijk meer veranderen.
    if cfg.get('efficient') and cfg.get('firstTrial') and not promising:
        return None, {**base, 'pruned': True, 'seconds': round(time.time()-started),
                      'reason': 'Geen winstgevende drempel met genoeg trades op validatie'}
    for k, (fa, fb) in enumerate(FOLDS if promising and cfg.get('folds', True) else ()):
        step('agent', 3, 5, f'AI-trader {tf}: eerdere periode {k + 1}/{len(FOLDS)} leren en testen')
        fv = _fold(markets, fa, fb, H, random.Random(seed * 1000 + k), recipe, fit_kw, pol, cost, safety, extra_all, regimes, slots)
        if fv:
            lo, hi = int(len(ref.c) * fa) + H, int(len(ref.c) * fb)
            folds.append({'period': [when(lo), when(hi - 1)], 'vals': fv})
    folds.append({'period': [when(ref.split[1][0]), when(ref.split[1][1] - 1)], 'vals': vals})
    # Koopdrempel: het meeste resultaat over alle periodes samen (genoeg trades in de laatste).
    best = None
    for thr, v in vals.items():
        total = threshold_score(folds, thr)
        if v['trades'] >= max(10, len(markets) * 2) and (best is None or total > best[2]):
            best = (thr, v, total)
    if best is None:
        return None, {**base, 'reason': 'Op de validatie vond hij geen drempel met genoeg trades'}
    thr, val = best[0], best[1]
    fold_rows = [{'period': f['period'], **{x: f['vals'][thr].get(x) for x in ('trades', 'avgPct', 'totalPct', 'edgePct', 'maxDrawdownPct')}} for f in folds]
    fold_pos = sum(1 for f in folds if f['vals'][thr]['trades'] and f['vals'][thr]['portfolio']['returnPct'] > 0)
    # Coins kiezen, ook op de validatie (alle periodes samen): alleen coins waar hij daar winst maakte.
    bp = {}
    for f in folds:
        for p, x in (f['vals'][thr].get('byPair') or {}).items():
            b = bp.setdefault(p, {'trades': 0, 'totalPct': 0.0})
            b['trades'] += x['trades']
            b['totalPct'] += x['totalPct']
    coins = [m.pair for m in markets if bp.get(m.pair, {}).get('trades', 0) >= 2 and bp[m.pair]['totalPct'] > 0]
    if not coins:
        coins = [m.pair for m in markets]
    chosen = [m for m in markets if m.pair in coins]
    step('agent', 4, 5, f'AI-trader {tf}: eindtest')
    test = backtest(chosen, 2, entry_model, entry_med, exit_model, exit_med, H, cost, safety, (thr,), bench=markets, regimes=regimes, slots=slots, pol=pol)[thr]
    days_test = sum(max(0, mk.split[2][1] - mk.split[2][0]) for mk in chosen) / len(chosen) * TF_MIN.get(tf, 15) / 1440
    # Alleen goed als hij ook beter deed dan meedobberen met de markt tijdens zijn trades.
    # En alleen als het in de meeste periodes werkte (alle op één na), niet in één toevallig goede.
    ok = bool(val['totalPct'] > 0 and val['portfolio']['returnPct'] > 0 and test['portfolio']['returnPct'] > 0 and test['trades'] >= MIN_TEST_TRADES and (test['avgPct'] or 0) >= MIN_TEST_AVG
              and (test.get('edgePct') is None or test['edgePct'] > 0) and fold_pos >= max(1, len(fold_rows) - 1))
    periods = {name: [when(lo), when(hi - 1)] for name, (lo, hi) in zip(('leren', 'validatie', 'eindtest'), ref.split)}
    report = {**base, 'ok': ok, 'threshold': thr, 'validation': val, 'test': test, 'testDays': round(days_test, 1), 'periods': periods,
              'folds': fold_rows if len(fold_rows) > 1 else None, 'foldsPositive': fold_pos if len(fold_rows) > 1 else None,
              'pairs': [m.pair for m in markets], 'coins': coins, 'maxHold': H, 'seconds': round(time.time() - started)}
    try:
        report['exitFocus'] = _importance(exit_model, FEATURES + POS_FEATURES, markets, exit_med, H)
    except Exception:
        pass
    agent = {
        'version': 2, 'kind': 'agent', 'timeframe': tf, 'threshold': thr, 'maxHoldCandles': H, 'safetyStopPct': safety,
        'minHoldCandles': pol[0], 'exitMarginPct': pol[1],
        'costPct': round(sum(m.cost for m in chosen) / len(chosen), 4), 'costs': {m.pair: round(m.cost, 4) for m in chosen}, 'coins': coins, 'recipe': recipe, 'entry': export_reg(entry_model, FEATURES, entry_med),
        'exit': export_reg(exit_model, FEATURES + POS_FEATURES, exit_med),
        'meta': {'trainedAt': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()), 'report': report},
    }
    return agent, report


def _importance(model, names, markets, med, H, n=3000):
    """Grove "waar let hij op": hoeveel de verkoopwaarde verandert als je één kenmerk door elkaar husselt."""
    rng = np.random.default_rng(3)
    rows = []
    for mk in markets:
        lo, hi = mk.split[0]
        if hi - H - 2 <= lo:
            continue  # geen leerperiode voor deze coin (korte geschiedenis): niet buiten het leren kijken
        for i in rng.integers(lo, hi - H - 2, size=max(1, n // len(markets))):
            h = int(rng.integers(1, H - 1))
            t = i + h
            if t < len(mk.c) and mk.valid[t]:
                rows.append(list(mk.X[t]) + pos_state(mk.open[i + 1], mk.close[t], max(mk.open[i + 1], mk.high[i + 1:t + 1].max()), h))
    X = _impute(np.array(rows, dtype=float), med)
    base = model.predict(X)
    out = []
    for j, k in enumerate(names):
        Xs = X.copy()
        rng.shuffle(Xs[:, j])
        out.append((k, float(np.mean(np.abs(model.predict(Xs) - base)))))
    out.sort(key=lambda x: -x[1])
    return out[:6]
