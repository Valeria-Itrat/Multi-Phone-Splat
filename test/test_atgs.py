"""The checkpoint boundary must survive cancellation without publishing a partial PLY."""
import importlib.util
from pathlib import Path
import tempfile
import unittest

spec = importlib.util.spec_from_file_location('atomic_outputs', Path(__file__).resolve().parents[1]/'scripts/atgs/atomic_outputs.py')
atomic = importlib.util.module_from_spec(spec)
spec.loader.exec_module(atomic)

class AtomicOutputTests(unittest.TestCase):
    def test_success_publishes_finished_output(self):
        class Model:
            def save_ply(self, filename): Path(filename).write_bytes(b'complete')
        atomic.install(Model)
        with tempfile.TemporaryDirectory() as folder:
            target=Path(folder)/'point_cloud.ply'
            Model().save_ply(str(target))
            self.assertEqual(target.read_bytes(),b'complete')
            self.assertFalse(target.with_name(target.name+'.partial').exists())

    def test_interrupted_writer_preserves_previous_checkpoint(self):
        class Model:
            def save_ply(self, filename):
                Path(filename).write_bytes(b'partial')
                raise KeyboardInterrupt()
        atomic.install(Model)
        with tempfile.TemporaryDirectory() as folder:
            target=Path(folder)/'point_cloud.ply'
            target.write_bytes(b'previous')
            with self.assertRaises(KeyboardInterrupt): Model().save_ply(str(target))
            self.assertEqual(target.read_bytes(),b'previous')

    def test_interrupted_first_write_is_not_a_completed_checkpoint(self):
        class Model:
            def save_ply(self, filename):
                Path(filename).write_bytes(b'partial')
                raise OSError('cancelled')
        atomic.install(Model)
        with tempfile.TemporaryDirectory() as folder:
            target=Path(folder)/'point_cloud.ply'
            with self.assertRaises(OSError): Model().save_ply(str(target))
            self.assertFalse(target.exists())

if __name__=='__main__': unittest.main()
