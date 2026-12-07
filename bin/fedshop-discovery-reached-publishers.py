#!/usr/bin/env python3
"""Writes the reached-publishers list for the federation-reached query form (input/reached-publishers.json).

For every query instance of a run, the publishers whose SPARQL endpoint the engine sent at least one request to
(proxy.publishers.<name>.sparql > 0 in proxy-stats.jsonl, warmup rows skipped), with the SHA-256 of the instance's
plain.sparql in generated/, so that the jbr experiment refuses the list for a benchmark generated differently.

Stops with an error, and writes nothing, when an instance's set of publishers differs between its repetitions, when
the run lacks an instance of generated/'s workload, or when a publisher is unknown or has no endpoint.

Usage: fedshop-discovery-reached-publishers <proxy-stats.jsonl> <generated dir> <output.json> --from "<where the run came from>"
"""
import argparse
import hashlib
import json
import pathlib
import sys


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('stats', type=pathlib.Path, help="the run's proxy-stats.jsonl")
    parser.add_argument('generated', type=pathlib.Path, help="the generated directory the run ran on")
    parser.add_argument('output', type=pathlib.Path, help='where to write the list')
    parser.add_argument('--from', dest='source', required=True,
                        help='where the run came from, e.g. "fedshop-full 2026-12-04, combination 1 (pattern-only)"')
    args = parser.parse_args()

    publishers = json.loads((args.generated / 'benchmark' / 'publishers.json').read_text())
    reached: dict[str, set[str]] = {}
    repetitions: dict[str, int] = {}
    errors: list[str] = []
    differing: set[str] = set()
    with args.stats.open() as stats:
        for line in stats:
            if not line.strip():
                continue
            row = json.loads(line)
            if row.get('warmup'):
                continue
            key = f"{row['name']}#{row['id']}"
            names = {name for name, counts in row['proxy']['publishers'].items() if counts.get('sparql', 0) > 0}
            if key in reached and reached[key] != names and key not in differing:
                differing.add(key)
                errors.append(f'{key}: the publishers differ between repetitions '
                              f'(only in some: {sorted(reached[key] ^ names)})')
            reached.setdefault(key, names)
            repetitions[key] = repetitions.get(key, 0) + 1

    instances = {}
    workload = args.generated / 'benchmark' / 'workload'
    for template in sorted(d for d in workload.iterdir() if d.is_dir() and d.name[0] == 'q'):
        for instance in sorted(template.glob('instance_*'), key=lambda d: int(d.name.split('_')[1])):
            key = f"{template.name}#{instance.name.split('_')[1]}"
            if key not in reached:
                errors.append(f'{key}: not in the run')
                continue
            for name in sorted(reached[key]):
                if name not in publishers:
                    errors.append(f'{key}: unknown publisher {name}')
                elif not publishers[name].get('endpoint'):
                    errors.append(f'{key}: publisher {name} has no endpoint')
            instances[key] = {
                'query': hashlib.sha256((instance / 'plain.sparql').read_bytes()).hexdigest(),
                'publishers': sorted(reached[key]),
            }
    extra = sorted(set(reached) - set(instances))
    if extra:
        errors.append(f'in the run but not in the workload: {extra}')
    if errors:
        sys.exit('Nothing written:\n' + '\n'.join(errors))

    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps({'from': args.source, 'instances': instances}, indent=1) + '\n')
    for template in sorted({key.split('#')[0] for key in instances}):
        counts = [len(v['publishers']) for k, v in instances.items() if k.split('#')[0] == template]
        print(f'{template}: {min(counts)}-{max(counts)} endpoints over {len(counts)} instances')
    print(f'{len(instances)} instances, {min(repetitions.values())}-{max(repetitions.values())} repetitions each; '
          f'written to {args.output}')


if __name__ == '__main__':
    main()
