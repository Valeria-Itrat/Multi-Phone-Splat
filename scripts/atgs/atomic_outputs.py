"""Publish a PLY only after the native writer closes it successfully."""
import os
from pathlib import Path

def install(model_class):
    original = model_class.save_ply
    def save(self, filename, *args, **kwargs):
        target = Path(filename)
        partial = target.with_name(target.name + '.partial')
        original(self, str(partial), *args, **kwargs)
        os.replace(partial, target)
    model_class.save_ply = save
