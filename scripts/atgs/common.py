"""Application AT-GS adapter paths. The CUDA runtime remains an installed dependency."""
from pathlib import Path
import json
import os
import time

HERE = Path(__file__).resolve().parent
APP = HERE.parent.parent
RUNTIME = Path(os.environ['ATGS_RUNTIME_ROOT']).resolve()
PYTHON = RUNTIME / '.venv/Scripts/python.exe'
REPO = RUNTIME / 'AT-GS'
SAM = RUNTIME / 'sam-segmentation'

def read(path):
    return json.loads(Path(path).read_text(encoding='utf-8-sig'))

def write(path, value):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_suffix(path.suffix + '.tmp')
    temp.write_text(json.dumps(value, indent=2, ensure_ascii=False), encoding='utf-8')
    for attempt in range(20):
        try:
            temp.replace(path)
            break
        except PermissionError:
            if attempt==19: raise
            time.sleep(.05)

def register(session, run):
    # The application discovers runs from its output folder; no shared registry writes.
    pass

def run_for(session):
    raise ValueError('An explicit run directory is required by the application.')
