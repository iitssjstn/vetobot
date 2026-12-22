"""Offline regressies met synthetische koersen en modeluitkomsten."""
import unittest
from types import SimpleNamespace
import numpy as np
import agent


class Hold:
    def predict(self, rows):
        return np.ones(len(rows))


def market(pair='A', n=20):
    prices = np.full(n, 100.)
    return SimpleNamespace(pair=pair, c=[[i * 300000, p, p, p, p, 1] for i, p in enumerate(prices)],
                           open=prices.copy(), close=prices, high=prices.copy(), low=prices.copy(),
                           X=np.ones((n, 1)), valid=np.ones(n, dtype=bool),
                           split=((0, 4), (5, 10), (13, n)))


class ExecutionAudit(unittest.TestCase):
    def test_validation_does_not_consume_buffer(self):
        m = market()
        def outcomes():
            return agent._part_outcomes(m, 1, Hold(), [0], Hold(), [0]*5, 3, 10)[0]
        before = outcomes()
        m.close[10:] = 120
        self.assertEqual(before, outcomes())
        self.assertEqual(set(before), {5})

    def test_stop_before_timeout_and_end_of_data(self):
        for n in (4, 5):
            m = market(n=n)
            m.low[3] = 70
            r = agent.simulate_exits(m, [0], Hold(), [0]*5, 3, 10)[0]
            self.assertAlmostEqual(r[0], -10.)
            self.assertEqual(r[1:], (3, 'veiligheidsstop'))

    def test_only_executed_signals_count(self):
        markets = [market(p) for p in 'AB']
        cache = {(p, 2): ({1: (1., (ret, 2, 'zelf verkocht'))}, 0, 20)
                 for p, ret in zip('AB', [-2., 50.])}
        r = agent.backtest(markets, 2, None, None, None, None, 3, 0, 10, [0],
                           cache=cache, slots=1)[0]
        self.assertEqual((r['trades'], r['portfolio']['skipped']), (1, 1))
        self.assertAlmostEqual(r['avgPct'], -2.)
        self.assertEqual(set(r['byPair']), {'A'})

    def test_version_uses_own_test(self):
        def row(avg):
            return dict(trades=50, avgPct=avg, stdPct=1., maxDrawdownPct=2., edgePct=.1)
        model = {'meta': {'report': {'test': row(.1), 'validation': row(.2)}}}
        entry = {'rounds': [{'test': row(v), 'val': row(.2)} for v in (.1, 2.)]}
        import server
        m = server.version_metrics(model, entry)
        self.assertEqual((m['testMean'], m['testTrades'], m['tested']), (.1, 50, 2))

    def test_exit_policy_export(self):
        import server
        for field in ('minHoldCandles', 'exitMarginPct', 'costs'):
            self.assertIn(field, server.AGENT_PART_KEYS)
