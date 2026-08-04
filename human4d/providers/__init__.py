from .base import PerceptionProvider


def create_perception_provider(config: dict) -> PerceptionProvider:
    name = str(config.get("provider", "torchvision")).lower()
    if name == "torchvision":
        from .torchvision_provider import TorchvisionPerceptionProvider

        return TorchvisionPerceptionProvider(config)
    if name == "rtmpose":
        from .rtmpose_provider import RTMPosePerceptionProvider

        return RTMPosePerceptionProvider(config)
    raise ValueError(f"Unknown perception provider: {name}")


__all__ = ["PerceptionProvider", "create_perception_provider"]
