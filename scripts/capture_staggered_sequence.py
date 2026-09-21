"""Add per-phone phase staggering to the installed CameraScope sequence CLI.

The dashboard supplies hosts in camera-number order. Both the sensor alignment
anchor and the sequence's absolute start time receive the same offset. Clock
corrections, measured timestamps, and sequence indices are left intact.
"""
import argparse
import importlib.util
import math
import sys


def run_staggered_sequence(cli, args, stagger_ms):
    if not math.isfinite(stagger_ms) or not 0 <= stagger_ms <= 1000:
        raise ValueError("Phase stagger per phone must be between 0 and 1000 milliseconds")
    hosts = [host.strip() for host in args.hosts if host.strip()]
    if not hosts or len(set(hosts)) != len(hosts):
        raise ValueError("Staggered capture requires distinct, nonempty hosts")
    step_ns = round(stagger_ms * 1_000_000)
    offsets = {host: index * step_ns for index, host in enumerate(hosts)}
    align_host = cli.phase_align_for_host
    capture_host = cli.capture_sequence_for_host
    write_report = cli.write_sequence_reports
    original_align = args.align_first
    original_timeout = args.completion_timeout

    def align(host, align_args, cached_hosts, anchor_ns):
        return align_host(host, align_args, cached_hosts, anchor_ns + offsets[host])

    def capture(host, capture_args, target_ns, interval_ns, cached_hosts):
        # Do not reduce modulo the period: a 36ms offset stays 36ms at 30fps.
        result = capture_host(host, capture_args, target_ns + offsets[host], interval_ns, cached_hosts)
        return {**result, "phaseOffsetNs": offsets[host]}

    def write(report, prefix):
        report["phaseStaggerMs"] = stagger_ms
        report["phaseOffsets"] = [{"host": host, "offsetNs": offset} for host, offset in offsets.items()]
        return write_report(report, prefix)

    try:
        args.align_first = True
        args.completion_timeout += max(offsets.values()) / 1_000_000_000
        cli.phase_align_for_host = align
        cli.capture_sequence_for_host = capture
        cli.write_sequence_reports = write
        return cli.run_capture_sequence(args)
    finally:
        args.align_first = original_align
        args.completion_timeout = original_timeout
        cli.phase_align_for_host = align_host
        cli.capture_sequence_for_host = capture_host
        cli.write_sequence_reports = write_report


def main():
    parser = argparse.ArgumentParser(add_help=False)
    parser.add_argument("--camerascope-cli", required=True)
    parser.add_argument("--phase-stagger-ms", type=float, required=True)
    options, remaining = parser.parse_known_args()
    spec = importlib.util.spec_from_file_location("camerascope_cli", options.camerascope_cli)
    cli = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(cli)
    # Keep upstream argument validation, pipeline preparation, clock-cache loading,
    # concurrent commands, alignment checks, and raw JSON/CSV reporting.
    sequence = cli.run_capture_sequence

    def run(args):
        cli.run_capture_sequence = sequence
        return run_staggered_sequence(cli, args, options.phase_stagger_ms)

    cli.run_capture_sequence = run
    sys.argv = [options.camerascope_cli, *remaining]
    return cli.main()


if __name__ == "__main__":
    raise SystemExit(main())
