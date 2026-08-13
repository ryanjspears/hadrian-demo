"""Parsing for GD&T feature control frames."""

from dataclasses import dataclass
from enum import StrEnum


class Characteristic(StrEnum):
    """The geometric characteristic symbol on a feature control frame."""

    FLATNESS = "flatness"
    POSITION = "position"
    PERPENDICULARITY = "perpendicularity"
    CONCENTRICITY = "concentricity"


@dataclass(frozen=True)
class FeatureControlFrame:
    """A single GD&T callout: characteristic, tolerance, and datum references."""

    characteristic: Characteristic
    tolerance: float
    datums: tuple[str, ...] = ()

    def requires_datum(self) -> bool:
        """Whether this characteristic is meaningless without a datum reference.

        Flatness is a property of a surface on its own. Position and
        perpendicularity are relationships, so a frame declaring them with no
        datum is malformed rather than merely unusual.
        """
        return self.characteristic in {
            Characteristic.POSITION,
            Characteristic.PERPENDICULARITY,
            Characteristic.CONCENTRICITY,
        }

    def validate(self) -> None:
        if self.tolerance <= 0:
            raise ValueError(f"tolerance must be positive, got {self.tolerance}")
        if self.requires_datum() and not self.datums:
            raise ValueError(f"{self.characteristic} requires at least one datum reference")
