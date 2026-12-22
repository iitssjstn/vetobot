import random
import unittest
from types import SimpleNamespace
from unittest.mock import patch
import numpy as np
import agent
import agent_search as search


class Speed(unittest.TestCase):
    def test_weights_once_per_interval(self):
        with patch.object(search, 'tf_weight', wraps=search.tf_weight) as weight:
            recipe, why = search.pick({}, ['5m', '1h'], random.Random(7))
            self.assertEqual(why, 'fresh')
            self.assertEqual(weight.call_count, 2)
            self.assertEqual(recipe, random.Random(7).choices(search.all_recipes(['5m','1h']), k=1)[0])

    def test_hold_skips_predictions_but_not_stops(self):
        mk = SimpleNamespace(c=range(10), open=np.ones(10), close=np.ones(10), high=np.ones(10),
                             low=np.ones(10), X=np.zeros((10,1)))
        mk.low[1] = .8
        with patch('agent._impute', side_effect=lambda x,m:x):
            model = unittest.mock.Mock()
            model.predict.side_effect = lambda x: -np.ones(len(x))
            rows = agent.simulate_exits(mk, [0,2,8], model, None, 5, 5, (3,0))
            self.assertAlmostEqual(rows[0][0], -5)
            self.assertEqual([x[1] for x in rows], [1,4,1])
            self.assertEqual([x[0] for x in rows[1:]], [0,0])
            self.assertEqual(model.predict.call_count, 1)
