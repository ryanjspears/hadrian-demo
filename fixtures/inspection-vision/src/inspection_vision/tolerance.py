"""Tolerance evaluation for CMM inspection results."""

from dataclasses import dataclass


@dataclass(frozen=True)
class Feature:
    """A single inspected feature and its drawing callout."""

    name: str
    nominal: float
    tolerance: float


def within_tolerance(feature: Feature, measured: float) -> bool:
    """Return True when a measurement falls inside the callout band."""
    return abs(measured - feature.nominal) <= feature.tolerance


def deviation_ratio(feature: Feature, measured: float) -> float:
    """Fraction of the tolerance band consumed. >1.0 is out of spec.

    Useful as a trend signal: a feature drifting from 0.3 to 0.9 across a lot is
    a tool-wear problem worth catching before it becomes a scrapped part.
    """
    if feature.tolerance == 0:
        raise ValueError(f"feature {feature.name!r} has a zero tolerance band")
    return abs(measured - feature.nominal) / feature.tolerance
