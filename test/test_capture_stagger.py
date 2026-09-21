import concurrent.futures
import importlib.util
import unittest
from pathlib import Path
from types import SimpleNamespace

spec = importlib.util.spec_from_file_location("stagger", Path(__file__).parents[1] / "scripts/capture_staggered_sequence.py")
stagger = importlib.util.module_from_spec(spec)
spec.loader.exec_module(stagger)


class StaggerTests(unittest.TestCase):
    def fixture(self, count=3, fail=False):
        hosts = [f"phone-{index}" for index in range(count)]
        args = SimpleNamespace(hosts=hosts, align_first=False, completion_timeout=60)
        alignments, captures, saved = {}, {}, {}
        anchor = 1_000_000_000_000

        def align(host, args, cache, target):
            alignments[host] = target
            return {"host": host, "ok": True, "completed": True}

        def capture(host, args, target, interval, cache):
            captures[host] = (target, interval, args.completion_timeout)
            return {"host": host, "frames": [{"sequenceIndex": 0, "actualLeaderNs": target + 5000}]}

        def write(report, prefix):
            saved.update(report)
            return {"json": "raw.json"}

        def run(args):
            self.assertTrue(args.align_first)
            with concurrent.futures.ThreadPoolExecutor() as pool:
                list(pool.map(lambda host: cli.phase_align_for_host(host, args, {}, anchor), hosts))
                if fail:
                    raise RuntimeError("alignment failed")
                results = list(pool.map(lambda host: cli.capture_sequence_for_host(host, args, anchor, 33_284_792, {}), hosts))
            cli.write_sequence_reports({"targetLeaderNs": anchor, "results": results}, "test")
            return 0

        cli = SimpleNamespace(phase_align_for_host=align, capture_sequence_for_host=capture,
                              write_sequence_reports=write, run_capture_sequence=run)
        return cli, args, alignments, captures, saved, anchor

    def test_sensor_and_sequence_receive_same_cumulative_offset(self):
        cli, args, aligned, captured, saved, anchor = self.fixture()
        stagger.run_staggered_sequence(cli, args, 3)
        for index, host in enumerate(args.hosts):
            target = anchor + index * 3_000_000
            self.assertEqual(aligned[host], target)
            self.assertEqual(captured[host][0], target)
            self.assertEqual(saved["results"][index]["frames"][0]["actualLeaderNs"], target + 5000)
            self.assertEqual(saved["results"][index]["phaseOffsetNs"], index * 3_000_000)
        self.assertEqual(saved["phaseStaggerMs"], 3)
        self.assertEqual(saved["targetLeaderNs"], anchor)

    def test_offsets_larger_than_frame_period_do_not_wrap(self):
        cli, args, aligned, captured, saved, anchor = self.fixture(14)
        stagger.run_staggered_sequence(cli, args, 3)
        self.assertEqual(aligned[args.hosts[13]], anchor + 39_000_000)
        self.assertEqual(captured[args.hosts[13]][0], anchor + 39_000_000)
        self.assertEqual(captured[args.hosts[13]][1], 33_284_792)
        self.assertAlmostEqual(captured[args.hosts[13]][2], 60.039)

    def test_failure_restores_upstream_functions_and_arguments(self):
        cli, args, *_ = self.fixture(fail=True)
        originals = (cli.phase_align_for_host, cli.capture_sequence_for_host, cli.write_sequence_reports)
        with self.assertRaisesRegex(RuntimeError, "alignment failed"):
            stagger.run_staggered_sequence(cli, args, 3)
        self.assertEqual(originals, (cli.phase_align_for_host, cli.capture_sequence_for_host, cli.write_sequence_reports))
        self.assertFalse(args.align_first)
        self.assertEqual(args.completion_timeout, 60)

    def test_fractional_milliseconds(self):
        cli, args, aligned, _, _, anchor = self.fixture()
        stagger.run_staggered_sequence(cli, args, 0.008)
        self.assertEqual(aligned[args.hosts[2]], anchor + 16_000)

    def test_bad_values_and_duplicate_hosts_rejected(self):
        for value in [-1, 1001, float("inf"), float("nan")]:
            cli, args, *_ = self.fixture()
            with self.assertRaises(ValueError):
                stagger.run_staggered_sequence(cli, args, value)
        cli, args, *_ = self.fixture()
        args.hosts = ["same", "same"]
        with self.assertRaises(ValueError):
            stagger.run_staggered_sequence(cli, args, 3)


if __name__ == "__main__":
    unittest.main()
