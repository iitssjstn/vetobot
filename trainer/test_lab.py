import os
import tempfile
import unittest
from unittest.mock import patch
from test_forward import server
from test_trainer import market
import agent
import lab


class Phases:
    def at(self, pair, at):
        return lab.PHASES[int(at//900000)%3]


class Lab(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        loc = patch.object(server,'DATA',tmp.name)
        loc.start()
        self.addCleanup(loc.stop)

    def test_strict_settings(self):
        self.assertFalse(server.validate_config({'agent':{}})['agent']['efficient'])
        for bad in [{'efficient':'0'}, {'labEvery':-1}, {'parallel':1}]:
            with self.assertRaises(ValueError):
                server.validate_config({'agent':bad})

    def test_no_future_or_duplicate_evidence(self):
        m = agent.Market('A/EUR', market(5000,1,momentum=.5), None)
        m.cost = .5
        agent._time_split([m], 12)
        a = lab.evaluate([m], Phases(), 2)
        self.assertEqual(len(a['results']),4)
        self.assertTrue(all(v['fitted'] for v in a['phases'].values()))
        start = m.split[2][0]
        self.assertLess(a['end'], m.c[start][0])
        m.X[start:,:] = 1000000
        m.c[start][1] = -1
        self.assertEqual(a, lab.evaluate([m], Phases(), 2))
        rows = lab.samples([m], Phases(), 1, 6000)
        self.assertTrue(all(i+7 < m.split[1][1] for _,i,*_ in rows))
        fingerprint = agent.input_id([m], {}, 10, 2, [], True)
        m.cost += .1
        self.assertNotEqual(fingerprint,agent.input_id([m], {}, 10, 2, [], True))

    def test_no_model_or_promotion_on_duplicate(self):
        r = agent.RECIPE_DEFAULT
        key = server.agent_search.key_of(r)
        server.write_json('agents.json',dict(version=server.AGENTS_VERSION,round=1,recipes={key:dict(rounds=[])}))
        server.finish_round(r, None, {'duplicate':True})
        data = server.load_agents()
        self.assertEqual(data['round'],1)
        self.assertEqual(data['duplicates'],1)
        self.assertFalse(os.path.exists(server.path('agent.json')))

    def test_loss_groups(self):
        t = dict(pair='X', mode='live', recipe='A', version='one', pct=-.3, costPct=.4)
        rows = [dict(t,closedAt=f'2026-01-{i:02}T00:00:00Z') for i in range(1,21)]
        for change in (dict(mode='paper'),dict(version='two'),dict(virtual=True),dict(explore=True)):
            self.assertFalse(lab.losses(rows[1:]+[dict(rows[0],**change)]))
        self.assertEqual(lab.losses(rows)[0]['costOnly'],20)

    def test_prune_and_skip_before_fit(self):
        candles = market(4500,10,step=900000)
        cfg = dict(days=45,costPct=.5,efficient=True,firstTrial=True)
        args = (cfg,'15m',lambda *args:candles,['A/EUR'])
        with patch.object(agent,'learn_exit',return_value=(object(),[])), patch.object(agent,'learn_entry',return_value=(object(),[])), patch.object(agent,'backtest',return_value={0:dict(totalPct=-1,trades=50)}) as bt:
            model,report = agent.train_agent(*args)
            self.assertIsNone(model)
            self.assertTrue(report['pruned'])
            self.assertEqual(bt.call_count,1)
        cfg['previousInput'] = report['inputId']
        with patch.object(agent,'learn_exit',side_effect=AssertionError):
            self.assertTrue(agent.train_agent(*args)[1]['duplicate'])
