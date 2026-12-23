"""Geen beursverbinding. Test de vooraf vastgezette modellen op kunstmatige candles."""
import tempfile
import unittest
from unittest.mock import patch
import agent
import forward
import os

_test_data = tempfile.TemporaryDirectory()
with patch.dict(os.environ, DATA_DIR=_test_data.name):
    import server

START = 1000*forward.DAY
SET = dict(slots=1, default=.5, costs={}, confidence=.95, factor=1.25, stop=2.5, trigger=3, give=30, gap=1)


def model(tag='one', signal=1):
    def tree(features, init):
        return dict(features=features, init=init, medians=[0]*len(features), trees=[])
    return dict(timeframe='1h', coins=['A/EUR'], threshold=.5, safetyStopPct=10, maxHoldCandles=4,
                entry=tree(agent.FEATURES, signal), exit=tree(agent.FEATURES+agent.POS_FEATURES, -1),
                meta=dict(trainedAt=tag, report={'ok': True}))


def fetch(pair, tf, days):
    return [[START+i*3600000, 100, 101, 99, 100, 1] for i in range(-260, 28*24)]


class Forward(unittest.TestCase):
    def test_equal_models_and_fees(self):
        a = forward.replay(model(), fetch, START, SET)
        self.assertEqual(len(a['days']), 28)
        self.assertLess(a['net'], 0)
        self.assertFalse(forward.compare(a, a, SET)['passed'])
        self.assertEqual(forward.replay(model(signal=0), fetch, START, SET)['net'], 0)

    def test_gap_and_incomplete_data(self):
        with self.assertRaises(ValueError):
            forward.replay(model(), lambda *args: fetch(*args)[:-1], START, SET)
        def gap(*args):
            c = fetch(*args)
            c[261][3] = 90
            return c
        self.assertLess(forward.replay(model(), gap, START, SET)['net'],
                        forward.replay(model(), fetch, START, SET)['net'])

    def test_paired_decision(self):
        a = dict(days=[.1]*28, trades=60, net=3, drawdown=2, wins=4, losses=1)
        b = dict(a, days=[.2]*28, net=6, wins=7)
        self.assertTrue(forward.compare(a,b,SET)['passed'])
        for change in (dict(trades=2), dict(drawdown=10), dict(days=[-.2]*28), dict(wins=1)):
            self.assertFalse(forward.compare(a,dict(b,**change),SET)['passed'])

    def test_freeze_and_no_early_look(self):
        with tempfile.TemporaryDirectory() as d, patch.object(server,'DATA',d), patch.object(server.time,'time',return_value=START/1000):
            import os
            os.mkdir(d+'/agents')
            part = dict(trades=60, avgPct=.4, edgePct=.2, maxDrawdownPct=2)
            e = dict(key='B', rounds=[dict(test=part, val=part, ok=True)]*2)
            server.write_json(server.agent_file('B'), model('original'))
            args = (dict(model(), recipeKey='A'), 8, [e], {'recipes': {'B':e}}, {'costPct':.5,'agent':{'maxOpen':1}}, {}, server.promote_thresholds())
            self.assertIsNone(server.forward_choice(*args)[0])
            job = server.read_json('forward.json', {})
            self.assertEqual(job['start'], START+forward.DAY)
            server.write_json(server.agent_file('B'), model('changed'))
            with patch.object(server.trainer, 'fetch_candles', side_effect=AssertionError) as f:
                server.forward_work()
                f.assert_not_called()
            self.assertIsNone(server.forward_choice(*args)[0])
            self.assertEqual(server.read_json('forward-models.json',{})['challenger']['meta']['trainedAt'],'original')
            server.write_json('forward.json', dict(job,status='passed',result={'passed':True}))
            with patch.object(server.time, 'time', return_value=job['end']/1000):
                self.assertEqual(server.forward_choice(*args)[0]['key'], 'B')
            self.assertEqual(server.read_json(server.agent_file('B'),{})['meta']['trainedAt'],'original')

    def test_cost_modes(self):
        with patch.object(server,'load_agent_trades',return_value=[
                dict(pair='A',mode=mode,costPct=cost) for mode,cost in [('live',.8),('paper',.2)] for _ in range(12)]):
            for mode,cost in [('live',.8),('paper',.2)]:
                self.assertEqual(server.cost_table({'costPct':.5},mode=mode)[0]['A'],cost)

    def test_worker_rejects_missing_data_and_retries(self):
        with tempfile.TemporaryDirectory() as d, patch.object(server,'DATA',d):
            job = dict(id='trial', status='waiting', start=START, end=START+28*forward.DAY, settings=SET)
            server.write_json('forward.json', job)
            server.write_json('forward-models.json', dict(id='trial', champion=model(), challenger=model('two')))
            with patch.object(server.time,'time',return_value=job['end']/1000), patch.object(server.trainer,'fetch_candles', return_value=[]):
                server.forward_work()
            self.assertIn('onvolledige', server.read_json('forward.json',{})['error'])
            with patch.object(server.time,'time',return_value=job['end']/1000+3601), patch.object(server.trainer,'fetch_candles',return_value=fetch(None,None,None)):
                server.forward_work()
            self.assertEqual(server.read_json('forward.json',{})['status'], 'failed')

    def test_incomplete_challenger_cannot_block_valid_challenger_after_retry(self):
        with tempfile.TemporaryDirectory() as d, patch.object(server,'DATA',d):
            job = dict(id='trial', status='waiting', start=START, end=START+28*forward.DAY,
                       settings=dict(SET, confidence=.975), keys=['B','C'])
            server.write_json('forward.json', job)
            server.write_json('forward-models.json', dict(id='trial', champion=model(), challenger=model('broken'),
                                                          others=[model('valid')]))
            a = dict(days=[.1]*28, trades=60, net=3, drawdown=2, wins=4, losses=1)
            b = dict(a, days=[.2]*28, net=6, wins=7)
            def replay(m, fetch, start, settings):
                self.assertEqual(settings['confidence'], .975)
                if m['meta']['trainedAt'] == 'broken':
                    raise ValueError('missing candles')
                return b if m['meta']['trainedAt'] == 'valid' else a
            with patch.object(forward, 'replay', side_effect=replay):
                with patch.object(server.time, 'time', return_value=job['end']/1000):
                    server.forward_work()
                self.assertEqual(server.read_json('forward.json', {})['status'], 'waiting')
                with patch.object(server.time, 'time', return_value=(job['end']+forward.DAY)/1000):
                    server.forward_work()
                result = server.read_json('forward.json', {})
                self.assertEqual(result['status'], 'passed')
                self.assertEqual(result['winner'], 1)
                self.assertEqual(result['trainedAt'], 'valid')
                self.assertTrue(result['comparisons'][0]['incomplete'])
                self.assertFalse(result['comparisons'][0]['passed'])
                self.assertTrue(result['comparisons'][1]['passed'])

    def test_feedback_retry(self):
        with tempfile.TemporaryDirectory() as d, patch.object(server,'DATA',d):
            item = dict(openedAt='2026-01-02T00:00:00Z', closedAt='2026-01-02T02:00:00Z',
                        timeframe='1h', mode='live', recipe='A', pair='A/EUR', version='one', pct=1.)
            self.assertEqual(server.add_agent_trades([item,item]),1)
            self.assertEqual(server.add_agent_trades([item]),0)
            self.assertEqual(len(server.load_agent_trades()),1)

    def test_round_keeps_active_and_rollback_invalidates_trial(self):
        from test_trainer import RA, RB, RP, A_key
        with tempfile.TemporaryDirectory() as d, patch.object(server,'DATA',d), patch.object(server,'think'), patch.object(server,'log'):
            def submit(recipe, tag, edge):
                r = dict(RP(edge=edge), recipe=recipe, timeframe=recipe['timeframe'])
                m = dict(model(tag), recipe=recipe, timeframe=recipe['timeframe'], meta=dict(trainedAt=tag,report=r))
                return server.finish_round(recipe,m,r)
            self.assertEqual(submit(RA,'a',.2)[0],'promoted')
            submit(RB,'b',.4)
            self.assertEqual(submit(RB,'c',.4)[0],'kept')
            self.assertEqual(server.registry().active(),1)
            job = server.registry_info()['forward']
            self.assertEqual((job['key'],job['trainedAt']),(A_key(RB),'c'))
            self.assertEqual(server.registry_rollback({'version':1})[0],200)
            self.assertNotIn('forward',server.registry_info())
