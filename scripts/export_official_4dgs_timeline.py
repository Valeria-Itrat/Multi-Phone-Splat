from __future__ import annotations

import argparse
import runpy
import sys
from pathlib import Path
from types import SimpleNamespace


def main() -> None:
    parser = argparse.ArgumentParser(add_help=False)
    parser.add_argument("--repository", type=Path, required=True)
    known, upstream_args = parser.parse_known_args()
    repository = known.repository.resolve()
    sys.path.insert(0, str(repository))

    import utils.render_utils as render_utils

    original = render_utils.get_state_at_time

    def get_state_at_time(pc, viewpoint):
        if isinstance(viewpoint, dict):
            viewpoint = SimpleNamespace(time=viewpoint["time"])
        return original(pc, viewpoint)

    render_utils.get_state_at_time = get_state_at_time
    sys.argv = [str(repository / "export_perframe_3DGS.py"), *upstream_args]
    runpy.run_path(str(repository / "export_perframe_3DGS.py"), run_name="__main__")


if __name__ == "__main__":
    main()
