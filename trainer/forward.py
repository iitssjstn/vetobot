"""Eén vooraf gekozen uitdager, uitsluitend gesloten candles na registratie. Geen orders."""
import math
import numpy as np
import agent
from execution import fee_fraction, stop_fill
from features import context, WARMUP, FEATURES
from venue_eval import JsonReg

DAY = 86400000
DAYS = 28


def bounds(a, b, confidence):
    """Gepaarde circulaire blokbootstrap met dezelfde dagindices, inclusief inactieve dagen."""
    x, y = np.asarray(a), np.asarray(b)
    if x.shape != (DAYS,) or y.shape != x.shape or not np.isfinite([x, y]).all():
        raise ValueError('onvolledige dagreeks')
    rng = np.random.default_rng(42)
    starts = rng.integers(DAYS, size=(10000, 7, 1))
    idx = ((starts + np.arange(4)) % DAYS).reshape(-1, DAYS)
    return [float(np.quantile(z[idx].mean(axis=1), 1-confidence)) for z in (y-x, y)]


def replay(model, fetch, start, settings, *, preview_days=None):
    """Market op volgende open, bestaande stop vóór nieuwe top, slotwaardering per UTC-dag."""
    tf = model['timeframe']
    step = agent.TF_MIN[tf]*60000
    span = DAYS if preview_days is None else preview_days
    if not 1 <= span <= DAYS:
        raise ValueError('ongeldige periode')
    end = start + span*DAY
    days = math.ceil((end-start + (WARMUP+10)*step)/DAY)+1
    def candles(pair):
        c = [r for r in fetch(pair, tf, days) if start-(WARMUP+10)*step <= r[0] < end]
        if len(c) != WARMUP+10+span*DAY//step or any(
                r[0] != start+(i-WARMUP-10)*step or not all(math.isfinite(v) for v in r)
                or min(r[1:5]) <= 0 for i, r in enumerate(c)):
            raise ValueError(f'onvolledige candles {pair} {tf}')
        return c
    ctx = context(candles('BTC/EUR'))
    entry, exit_ = JsonReg(model['entry']), JsonReg(model['exit'])
    if model['entry']['features'] != FEATURES or model['exit']['features'] != FEATURES + agent.POS_FEATURES:
        raise ValueError('onbekende modelkenmerken')
    markets = {}
    for pair in sorted(set(model['coins'])):
        m = agent.Market(pair, candles(pair), ctx, tf)
        m.q = entry.predict(agent._impute(m.X, entry.medians))
        markets[pair] = m
    if not markets:
        raise ValueError('geen markten')
    slots = settings['slots']
    stop = min(model['safetyStopPct'], settings['stop'] or 100)
    cash = peak = previous = 100.
    dd = 0.
    opened, daily, returns, next_buy = {}, [], [], {}
    threshold = max(0, model['threshold'] + settings.get('adjust', 0))
    def sell(pair, price):
        nonlocal cash
        p = opened.pop(pair)
        next_buy[pair] = i + max(1, math.ceil(settings.get('cooldown', 0)*60000/step))
        proceeds = p['units']*price*(1-p['fee'])
        cash += proceeds
        returns.append(100*(proceeds/p['stake']-1))
    first = WARMUP+10
    last = first + span*DAY//step - 1
    for i in range(first, last+1):
        for pair, p in list(opened.items()):
            if p['exit']:
                sell(pair, markets[pair].c[i][1])
        if i > first and (i < last or span < DAYS):
            for pair, m in markets.items():
                if len(opened) >= slots:
                    break
                if pair in opened or i < next_buy.get(pair, 0) or not m.valid[i-1] or not m.q[i-1] > threshold:
                    continue
                stake = cash/(slots-len(opened))
                fee = fee_fraction(settings['costs'].get(pair, settings['default']))
                price = m.c[i][1]
                opened[pair] = dict(stake=stake, units=stake*(1-fee)/price, fee=fee,
                                    price=price, top=price, since=i, exit=False, floor=price*(1-stop/100))
                cash -= stake
        rows, keys = [], []
        for pair, p in list(opened.items()):
            m = markets[pair]
            _, o, high, low, close, *_ = m.c[i]
            if low <= p['floor']:
                sell(pair, stop_fill(o, p['floor']))
                continue
            if i == last and span == DAYS:
                sell(pair, close)
                continue
            held = i-p['since']+1
            p['top'] = max(p['top'], high)
            gain = p['top']/p['price']-1
            pump = settings['trigger'] > 0 and gain*100 >= settings['trigger']
            if pump:
                level = min(p['price']*(1+(1-settings['give']/100)*gain), p['top']*(1-settings['gap']/100))
                p['floor'] = max(p['floor'], level)
                if close <= level:
                    p['exit'] = True
            if held >= model['maxHoldCandles']:
                p['exit'] = True
            elif not pump and held >= model.get('minHoldCandles', 1):
                keys.append(pair)
                rows.append([*m.X[i], *agent.pos_state(p['price'], close, p['top'], held)])
        if rows:
            values = exit_.predict(agent._impute(np.array(rows), exit_.medians))
            for pair, value in zip(keys, values):
                opened[pair]['exit'] = value < -model.get('exitMarginPct', 0)
        equity = cash + sum(p['units']*markets[k].close[i]*(1-p['fee']) for k,p in opened.items())
        peak = max(peak, equity)
        dd = max(dd, 100*(1-equity/peak))
        if (i-first+1)*step % DAY == 0:
            daily.append(float(100*(equity/previous-1)))
            previous = equity
    return dict(days=daily, trades=len(returns), drawdown=float(dd), net=float(equity-100),
                wins=sum(max(r, 0) for r in returns), losses=sum(max(-r, 0) for r in returns))


def compare(a, b, settings):
    delta, absolute = bounds(a['days'], b['days'], settings['confidence'])
    limit = min(25, max(1, a['drawdown'])*settings['factor'])
    reasons = []
    if min(a['trades'], b['trades']) < 30:
        reasons.append('Minstens één model heeft minder dan 30 gesloten trades.')
    if not delta > 0:
        reasons.append('Het voordeel boven het huidige model is onvoldoende aangetoond.')
    if not absolute > 0:
        reasons.append('Een positief dagrendement na kosten is onvoldoende aangetoond.')
    if not b['net'] > max(0, a['net']):
        reasons.append('Het nettoresultaat moet positief én hoger dan dat van het huidige model zijn.')
    if not b['drawdown'] <= limit:
        reasons.append(f"De terugval overschrijdt de grens van {limit:.2f}%.".replace('.', ',', 1))
    if not b['wins']*a['losses'] >= a['wins']*b['losses']:
        reasons.append('De winstfactor is lager dan die van het huidige model.')
    return dict(passed=not reasons, reasons=reasons, lowerDelta=delta, lowerNet=absolute, champion=a, challenger=b)
