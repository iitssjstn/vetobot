"""Coin-pool van de AI-trader: 'top' (mijn coins + de 20 grootste), 'eigen' en 'volume' (alle coins met genoeg
volume, hooguit maxCoins per ronde). Geen netwerk: de tickers van Bitvavo zijn nep."""
import os
import tempfile
import unittest

import train

# 300 EUR-markten met aflopend volume (C0 het grootste: 300 miljoen ... C299: 1 miljoen), plus wat ruis.
ROWS = ([{'market': f'C{i}-EUR', 'volumeQuote': str((300 - i) * 1_000_000)} for i in range(300)]
        + [{'market': 'X-BTC', 'volumeQuote': '1e12'}, {'market': 'Y-EUR', 'volumeQuote': None},
           {'market': 'Z-EUR', 'volumeQuote': 'nan'}, {'market': 'K-EUR', 'volumeQuote': '50000'}])


class VolumeMarkets(unittest.TestCase):
    def test_filter_sort_max(self):
        self.assertEqual(train.volume_markets(100_000, 3, rows=ROWS), ['C0/EUR', 'C1/EUR', 'C2/EUR'])
        self.assertEqual(len(train.volume_markets(100_000, 1000, rows=ROWS)), 300, 'K (50.000), X-BTC, leeg en nan vallen weg')
        self.assertEqual(train.volume_markets(250_500_000, 60, rows=ROWS), [f'C{i}/EUR' for i in range(50)])
        self.assertIn('K/EUR', train.volume_markets(10_000, 1000, rows=ROWS))


class CoinPool(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        os.environ.setdefault('DATA_DIR', tempfile.mkdtemp())
        import server
        cls.s = server

    def setUp(self):
        s = self.s
        self.orig = (s.trainer.top_markets, s.trainer.volume_markets)
        self.asked = []
        s.trainer.top_markets = lambda n: [f'C{i}/EUR' for i in range(n)]

        real = self.orig[1]  # s.trainer is hetzelfde module-object als train

        def vol(min_eur, n):
            self.asked.append((min_eur, n))
            return real(min_eur, n, rows=ROWS)
        s.trainer.volume_markets = vol

    def tearDown(self):
        self.s.trainer.top_markets, self.s.trainer.volume_markets = self.orig

    def cfg(self, **agent):
        c = self.s.config()
        return {**c, 'pairs': ['SOL/EUR', 'C3/EUR'], 'agent': {**c['agent'], **agent}}

    def test_existing_pools_unchanged(self):
        s = self.s
        top = s.agent_pairs(self.cfg(coinPool='top'))
        self.assertEqual(top, ['SOL/EUR', 'C3/EUR'] + [f'C{i}/EUR' for i in range(20) if i != 3][:22])
        self.assertEqual(len(top), 21)
        self.assertEqual(s.agent_pairs(self.cfg(coinPool='eigen')), ['SOL/EUR', 'C3/EUR'])
        self.assertEqual(self.asked, [], "'top' en 'eigen' vragen geen volumelijst")

    def test_volume_pool_with_maximum(self):
        s = self.s
        pairs = s.agent_pairs(self.cfg(coinPool='volume', minVolumeEur=100_000, maxCoins=60))
        self.assertEqual(pairs, [f'C{i}/EUR' for i in range(60)], 'de 60 grootste, niet alle 300')
        self.assertEqual(self.asked, [(100_000.0, 60)])
        # Standaard: drempel € 100.000 en hooguit 60 coins.
        d = s.DEFAULTS['agent']
        self.assertEqual((d['minVolumeEur'], d['maxCoins']), (100_000, 60))
        self.assertEqual(len(s.agent_pairs(self.cfg(coinPool='volume'))), 60)
        # Lijst ophalen mislukt: dan je eigen coins.
        s.trainer.volume_markets = lambda *a: (_ for _ in ()).throw(RuntimeError('weg'))
        self.assertEqual(s.agent_pairs(self.cfg(coinPool='volume')), ['SOL/EUR', 'C3/EUR'])

    def test_validate(self):
        s = self.s
        a = s.validate_config({'agent': {'enabled': True, 'coinPool': 'volume', 'minVolumeEur': 250000, 'maxCoins': 40}})['agent']
        self.assertEqual((a['coinPool'], a['minVolumeEur'], a['maxCoins']), ('volume', 250000, 40))
        a = s.validate_config({'agent': {'enabled': True, 'coinPool': 'onzin'}})['agent']
        self.assertEqual(a['coinPool'], 'top')
        with self.assertRaises(ValueError):
            s.validate_config({'agent': {'enabled': True, 'coinPool': 'volume', 'maxCoins': 500}})
        with self.assertRaises(ValueError):
            s.validate_config({'agent': {'enabled': True, 'coinPool': 'volume', 'minVolumeEur': 10}})


if __name__ == '__main__':
    unittest.main()
