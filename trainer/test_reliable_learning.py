"""Regressies voor uitvoeringspariteit, kosten, feedback en promotieveiligheid."""
import io
import tempfile
import unittest
from contextlib import redirect_stderr
from unittest.mock import patch

import numpy as np

import agent
import forward
from execution import net_return
from test_forward import START, SET, fetch, model, server
from test_execution_audit import market, Hold
from test_trainer import RA, RP, fake_agent


class Sell:
    def predict(self, rows):
        return -np.ones(len(rows))


class ReliableLearning(unittest.TestCase):
    def test_following_open_and_gap_stop(self):
        m = market()
        m.open[1] = 110
        m.open[2] = 105
        m.low[1] = 109
        m.high[1] = 112
        self.assertAlmostEqual(agent.simulate_exits(m, [0], Sell(), [0]*5, 3, 10)[0][0], (105/110-1)*100)
        m.open[1] = 80
        m.low[1] = 79
        m.open[2] = 60
        m.low[2] = 59
        self.assertAlmostEqual(agent.simulate_exits(m, [0], Hold(), [0]*5, 3, 10)[0][0], -25)

    def test_no_trade_crosses_missing_candle(self):
        m = market(n=20)
        m.tf_ms = 300000
        for row in m.c[7:]:
            row[0] += 300000
        self.assertEqual(agent._eligible(m, 0, 20, 3), [0,1,2,7,8,9,10,11,12,13,14,15])

    def test_same_fill_and_cost_as_forward(self):
        candles = fetch(None, None, None)
        first = forward.WARMUP + 10
        start_index = 260 - first
        c = candles[start_index:start_index+first+24]
        m = agent.Market('A/EUR', c, None, '1h')
        m.valid[:] = False
        m.valid[first] = True
        m.open[first+1] = m.c[first+1][1] = 105.
        m.close[first+1] = m.c[first+1][4] = 105.
        m.low[first+1] = m.c[first+1][3] = 104.
        m.high[first+1] = m.c[first+1][2] = 106.
        m.open[first+2] = m.c[first+2][1] = 106.
        # Forward fetch validates raw candles for BTC and the coin, then uses our single signal market.
        settings = dict(SET, stop=10, trigger=0)
        with patch.object(agent, 'Market', return_value=m):
            f = forward.replay(model(), fetch, START, settings, preview_days=1)
        gross, held, _ = agent.simulate_exits(m, [first], Sell(), [0]*(len(agent.FEATURES)+4), 4, 10)[0]
        self.assertEqual(held, 2)
        self.assertEqual(f['trades'], 1)
        self.assertAlmostEqual(f['net'], net_return(gross, .5))

    def test_corrupt_tree_refused_before_replay(self):
        from venue_eval import JsonReg
        m = model()['entry']
        m['trees'] = [dict(f=[0,-2,-2], t=[0.,-2.,-2.], l=[0,-1,-1], r=[2,-1,-1], v=[0.,1.,-1.])]
        with self.assertRaisesRegex(ValueError, 'modelboom'):
            JsonReg(m)


    def test_cost_floor_and_feedback_modes(self):
        with patch.object(server, 'cost_table', return_value=({'A':.1,'B':.9}, {}, .2)):
            cfg = server.round_config(dict(costPct=.5, days=30, agent={}))
        self.assertEqual((cfg['costPct'], cfg['costs']), (.5, {'A':.5,'B':.9}))
        rows = [dict(timeframe='15m', recipe='r', features={}, pct=-1, mode=mode) for mode in ('paper','live')]
        with patch.object(server, 'load_agent_trades', return_value=rows):
            self.assertEqual([x[-1] for x in server.agent_extra('15m', 'r')], [1.5, 3.])

    def test_no_bootstrap_promotion_on_evaluation_error(self):
        with tempfile.TemporaryDirectory() as d, patch.object(server,'DATA',d), patch.object(server,'think'), patch.object(server,'log'):
            with patch.object(server,'version_metrics', side_effect=ValueError('broken')), redirect_stderr(io.StringIO()):
                result = server.finish_round(RA, fake_agent(RA, 'a'), dict(RP(), recipe=RA, timeframe=RA['timeframe']))
            self.assertEqual(result[0], 'rejected')
            self.assertIsNone(server.read_json('agent.json', None))
            self.assertIsNone(server.registry().active())

    def test_old_measurements_not_mixed_with_new(self):
        import agent_search
        old = dict(trades=50, avgPct=9., edgePct=9., maxDrawdownPct=2.)
        new = dict(trades=40, avgPct=.1, edgePct=.1, maxDrawdownPct=3.)
        entry = dict(rounds=[dict(val=old,test=old,ok=True),
                             dict(val=new,test=new,ok=True,executionVersion='next-open-v1')])
        self.assertAlmostEqual(agent_search.score(entry)['test']['avg'], .1)
        self.assertEqual(agent_search.score(entry)['tested'], 1)
        self.assertEqual(len(entry['rounds']), 2)

    def test_calibration_and_validation_only_threshold(self):
        r = agent.calibration([dict(expected=.5, ret=.1), dict(expected=.5,ret=-.1)])
        self.assertAlmostEqual(r['biasPct'], -.5)
        self.assertLess(r['stressAvgPct'], 0)
        def row(raw, portfolio):
            return dict(totalPct=raw, portfolio=dict(returnPct=portfolio), maxDrawdownPct=2)
        f = [dict(vals={.1:row(30,-3), .5:row(5,2)})]
        self.assertGreater(agent.threshold_score(f,.5), agent.threshold_score(f,.1))
