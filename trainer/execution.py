"""Gedeelde marktuitvoering voor historische labels en vooruittoets (geen beursorders)."""


import numpy as np


def stop_fill(open_price, floor):
    """Een stop is geen gegarandeerde prijs: een koersgat wordt tegen de open afgerekend."""
    return np.minimum(open_price, floor)


def fee_fraction(round_cost_pct):
    return round_cost_pct / 200


def net_return(gross_pct, round_cost_pct):
    """Kosten op aankoop én verkoop (ook de verkoopkosten over de gewijzigde waarde)."""
    return ((1 + gross_pct / 100) * (1 - fee_fraction(round_cost_pct)) ** 2 - 1) * 100
