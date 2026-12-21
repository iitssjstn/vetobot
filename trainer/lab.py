"""Afgeschermde onderzoekstak. Alleen training en validatie, nooit publicatie of orders."""
from collections import defaultdict
from types import SimpleNamespace
import math
import numpy as np

import agent

HOLD = 6
PHASES = ('stijgend', 'dalend', 'zijwaarts')


def samples(markets, regimes, part, budget):
    """Beslis op slot i, koop op open i+1. Ook de verkoop moet binnen hetzelfde blok liggen."""
    rows = []
    step = max(1, math.ceil(sum(max(0, m.split[part][1]-m.split[part][0]) for m in markets)/budget))
    for m in markets:
        lo, hi = m.split[part]
        ts = agent._times(m)
        for i in range(lo, hi-HOLD-1, step):
            if not m.valid[i] or not np.all(np.diff(ts[i:i+HOLD+2]) == m.tf_ms):
                continue
            prices = [float(m.c[i+1+j][1]) for j in (0, HOLD//2, HOLD)]
            if not all(math.isfinite(p) and p > 0 for p in prices):
                continue
            phase = regimes.at(m.pair, int(ts[i+1]))
            short, long = [(p/prices[0]-1)*100-m.cost for p in prices[1:]]
            rows.append((m, i, phase, short, long))
    return rows


def predict(train, val, mask):
    x = np.array([m.X[i] for m,i,*_ in train])[mask]
    med = agent._medians(x)
    y = np.array([r[-1] for r in train])[mask]
    model = agent._fit(agent._impute(x, med), y, iters=32, depth=3, leaf=40)
    v = agent._impute(np.array([m.X[i] for m,i,*_ in val]), med)
    return model.predict(v), model, v


def importance(model, x, y):
    """Extra absolute voorspelfout bij verschuiven van een kenmerk op validatie."""
    ids = np.linspace(0, len(x)-1, min(1024, len(x)), dtype=int)
    x, y = x[ids], y[ids]
    base = np.abs(model.predict(x)-y).mean()
    changes = []
    for j, name in enumerate(agent.FEATURES):
        altered = x.copy()
        altered[:,j] = np.roll(x[:,j], len(x)//2)
        delta = float(np.abs(model.predict(altered)-y).mean()-base)
        if delta > 0:
            changes.append(dict(name=name, delta=delta))
    return sorted(changes, key=lambda a: -a['delta'])[:5]


def evaluate(markets, regimes, slots):
    train = samples(markets, regimes, 0, 18000)
    val = samples(markets, regimes, 1, 6000)
    out = dict(train=len(train), validation=len(val), slots=slots)
    if len(train) < 1500 or len(val) < 100:
        return dict(out, reason='Te weinig bruikbare voorbeelden')
    q, model, x = predict(train, val, np.ones(len(train), dtype=bool))
    out['features'] = importance(model, x, np.array([r[-1] for r in val]))
    specialised = q.copy()
    phases = {}
    for phase in PHASES:
        mask = np.array([r[2] == phase for r in train])
        ids = [i for i,r in enumerate(val) if r[2] == phase]
        fitted = bool(mask.sum() >= 500 and len(ids) >= 30)
        phases[phase] = dict(train=int(mask.sum()), validation=len(ids), fitted=fitted)
        if fitted:
            specialised[ids] = predict(train, [val[i] for i in ids], mask)[0]
    out['phases'] = phases
    # De portefeuille waardeert op dezelfde openingsprijzen als de fictieve uitvoeringen.
    books = [SimpleNamespace(pair=m.pair, ts=agent._times(m)[:m.split[1][1]],
                             close=np.array([r[1] for r in m.c[:m.split[1][1]]], dtype=float)) for m in markets]
    if not all(np.isfinite(b.close).all() and (b.close > 0).all() for b in books):
        return dict(out, reason='Ongeldige openingsprijzen')
    variants = [('Basis', q, .2, HOLD), ('Strenger', q, .5, HOLD), ('Eerder verkopen', q, .2, HOLD//2)]
    if any(v['fitted'] for v in phases.values()):
        variants.append(('Per marktfase', specialised, .2, HOLD))
    out['results'] = []
    for name, scores, threshold, hold in variants:
        signals = [dict(pair=m.pair, i=i+1, held=hold, ret=long if hold == HOLD else short,
                        delta=short-long, cost=m.cost)
                   for score,(m,i,phase,short,long) in zip(scores,val) if score > threshold]
        taken = []
        p = agent.portfolio(signals, books, slots, accepted=taken)
        stressed = agent.portfolio([dict(t, ret=t['ret']-.20) for t in signals], books, slots)
        out['results'].append(dict(stress=stressed['returnPct'], name=name, trades=len(taken), net=p['returnPct'], dd=p['maxDrawdownPct'],
                                   cost=sum(t['cost'] for t in taken)/len(taken) if taken else None))
        if name == 'Basis' and taken:
            out['earlyDelta'] = sum(t['delta'] for t in taken)/len(taken)
    out['start'] = min(int(m.c[i+1][0]) for m,i,*_ in val)
    out['end'] = max(int(m.c[i+1+HOLD][0]) for m,i,*_ in val)
    return out


def losses(rows):
    """Beschrijvende controle op herhaald verlies. Houd versies en modi gescheiden."""
    groups = defaultdict(list)
    for t in rows:
        mode = t.get('mode')
        if mode not in ('paper','live') or t.get('explore') or t.get('virtual'):
            continue
        if not t.get('version') or not t.get('recipe') or not t.get('pair') or not t.get('closedAt'):
            continue
        if not isinstance(t.get('pct'), (int,float)) or not math.isfinite(t['pct']):
            continue
        groups[mode,t['recipe'],t['version'],t['pair']].append(t)
    result = []
    for (mode,recipe,version,pair), group in groups.items():
        if len(group) < 20:
            continue
        group = sorted(group, key=lambda r:r['closedAt'])[-40:]
        n = len(group)
        avg = lambda rows: sum(t['pct'] for t in rows)/len(rows)
        if max(avg(group[:n//2]),avg(group[n//2:])) >= 0:
            continue
        expected = [t['expectedPct'] for t in group if isinstance(t.get('expectedPct'),(float,int)) and math.isfinite(t['expectedPct'])]
        result.append(dict(mode=mode, recipe=recipe, version=version, pair=pair, trades=n, avg=avg(group),
                           expected=sum(expected)/n if len(expected)==n else None,
                           costOnly=sum(1 for t in group if t['pct'] < 0 and isinstance(t.get('costPct'),(float,int))
                                        and t['pct']+t['costPct'] >= 0)))
    return sorted(result, key=lambda r:r['avg'])[:8]
