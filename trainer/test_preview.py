import os
import tempfile
import unittest
from unittest.mock import patch
import forward
from test_forward import START, SET, server, model, fetch


class Preview(unittest.TestCase):
    def test_partial_replay_marks_open_positions_and_ignores_future(self):
        def rising(*args):
            data = fetch(*args)
            for row in data:
                if row[0] >= START+forward.DAY:
                    row[4] = -1
            return data
        long = dict(model(),maxHoldCandles=100)
        long['exit']['init'] = 1
        result = forward.replay(long,rising,START,SET,preview_days=1)
        self.assertEqual(result['trades'],0)
        self.assertAlmostEqual(result['net'],-.499375)
        with self.assertRaises(ValueError):
            forward.compare(result,result,SET)

    def test_daily_preview_separate_from_verdict(self):
        with tempfile.TemporaryDirectory() as d, patch.object(server,'DATA',d):
            job = dict(id='trial',active=1,status='waiting',start=START,end=START+28*forward.DAY,
                       settings=SET,keys=['B','C'],key='B')
            server.write_json('forward.json',job)
            server.write_json('forward-models.json',dict(id='trial',champion=model(),challenger=model('b'),others=[model('c')]))
            now = START+forward.DAY+9000
            with patch.object(server.time,'time',return_value=now/1000), patch.object(forward,'compare',side_effect=AssertionError) as compare, patch.object(server.trainer,'fetch_candles',return_value=fetch(None,None,None)) as candles:
                server.forward_work()
                n = candles.call_count
                self.assertGreater(n,0)
                self.assertTrue(all(call.kwargs['now_ms']==START+forward.DAY for call in candles.call_args_list))
                server.forward_work()
                self.assertEqual(n,candles.call_count)
                compare.assert_not_called()
            self.assertEqual(server.read_json('forward.json',{}),job)
            self.assertFalse(os.path.exists(d+'/forward-last.json'))
            self.assertEqual([r['key'] for r in server.read_json('forward-preview.json',{})['rows']],[None,'B','C'])
            with patch.object(server.time,'time',return_value=(now+forward.DAY)/1000), patch.object(server.trainer,'fetch_candles',return_value=[]):
                server.forward_work()
                self.assertNotIn('rows',server.read_json('forward-preview.json',{}))
                self.assertEqual(server.read_json('forward.json',{}),job)

    def test_failed_checks_are_explained(self):
        a = dict(days=[.1]*28,trades=40,net=3,drawdown=2,wins=4,losses=1)
        b = dict(a,days=[-.1]*28,trades=8,net=-1,drawdown=7,wins=2)
        r = forward.compare(a,b,SET)
        self.assertFalse(r['passed'])
        self.assertEqual(len(r['reasons']),6)
