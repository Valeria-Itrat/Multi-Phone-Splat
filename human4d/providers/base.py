from __future__ import annotations

from abc import ABC, abstractmethod

import numpy as np


class PerceptionProvider(ABC):
    """Replaceable contract for foreground masks, object masks, and 2D joints."""

    name = "base"
    joint_schema = "coco17"

    @abstractmethod
    def infer(self, rgb_image: np.ndarray) -> dict:
        """Return person/object masks and keypoints in source-image pixel coordinates."""

