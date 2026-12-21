import os
import tempfile
import unittest
from unittest.mock import patch
import server
import probation
from test_forward import START, model


class Parallel(unittest.TestCase):
    @patch.dict(os.environ, VETOBOT_PARALLEL='1')
    def test_select_frozen_winner(self):
        with tempfile.TemporaryDirectory() as d, patch.object(server,'DATA',d), patch.object(server.time,'time',return_value=START/1000):
            os.mkdir(d+'/agents')
            part = dict(trades=60, avgPct=.4, edgePct=.2, maxDrawdownPct=2)
            board = [dict(key=k, rounds=[dict(test=part, val=part, ok=True)]*2) for k in 'BCDE']
            for k in 'BCDE':
                server.write_json(server.agent_file(k), model(k))
            th = server.promote_thresholds()
            args = (dict(model(), recipeKey='A'), 8, board, {'recipes': {e['key']:e for e in board}},
                    {'costPct':.5,'agent':{'maxOpen':1}}, {}, th)
            server.forward_choice(*args)
            job = server.read_json('forward.json', {})
            self.assertEqual(job['keys'], list('BCD'))
            self.assertAlmostEqual(job['settings']['confidence'], 1-(1-th['promoteConfidence'])/3)
            server.write_json(server.agent_file('C'), model('changed'))
            results = [dict(passed=p,lowerDelta=x) for p,x in [(True,1),(True,2),(False,3)]]
            with patch.object(server.time,'time',return_value=job['end']/1000), patch('forward.replay',return_value={}) as replay, patch('forward.compare',side_effect=results):
                server.forward_work()
                self.assertEqual(replay.call_count,4)
                self.assertEqual(server.forward_choice(*args)[0]['key'],'C')
                self.assertEqual(server.read_json(server.agent_file('C'),{})['meta']['trainedAt'],'C')

    def test_closed_days(self):
        rows = [dict(open=d*86400,close=d*86400+1,pct=-1) for d in range(14) for _ in range(3)]
        self.assertIsNone(probation.drift_window(rows,30,.95,13*86400+3,0))
        w = probation.drift_window(rows,30,.95,14*86400,0)
        self.assertTrue(w['failed'])
        self.assertEqual(w['end'],14*86400)
        self.assertFalse(probation.drift_window([dict(t,pct=1) for t in rows],30,.95,14*86400,0)['failed'])


import test_trainer as suite


class Drift(suite.GateBase):
    @patch.dict(os.environ, VETOBOT_DRIFT='1')
    def test_only_matching_live_version_rolls_back(self):
        reg = suite.Probation.promote_two(self)
        p = dict(reg.get(4)['probation'], status='geslaagd', mode='live', trainedAt='v',
                 decidedAt='2025-01-01T00:00:00Z')
        reg.set_probation(4,p)
        rows = [dict(recipe=p['recipeKey'], mode='live', version='v', pct=-1,
                     openedAt=f'2025-02-{d:02}T00:00:00Z', closedAt=f'2025-02-{d:02}T0{i}:00:00Z')
                for d in range(1,15) for i in range(1,4)]
        with patch.object(server,'load_agent_trades',return_value=[dict(t,version='old') for t in rows]):
            self.assertIsNone(server._check_probation())
            self.assertEqual(reg.active(),4)
        with patch.object(server,'load_agent_trades',return_value=rows):
            server._check_probation()
            self.assertEqual(reg.active(),2)
