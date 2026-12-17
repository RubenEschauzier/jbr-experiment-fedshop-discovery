#!/usr/bin/env python3
"""Writes the reached-publishers list for the federation-reached query form (input/reached-publishers.json).

For every query instance of a run, the publishers whose SPARQL endpoint the engine sent at least one request to
(proxy.publishers.<name>.sparql > 0 in proxy-stats.jsonl, warmup rows skipped), with the SHA-256 of the instance's
plain.sparql in generated/, so that the jbr experiment refuses the list for a benchmark generated differently.

With --requests (the run's proxy-requests.jsonl, written with proxyRequestLog), also the documents the run fetched
for every instance from publishers without an endpoint (GET, status 2xx; documents, containers and storage roots
alike), for the federation-reached-documents form. The log is split into executions by its label (the instance, set
when the proxy is reset before each execution; requests that end in the idle check after it count as its own), so
every execution, warm-up included, must fetch the same documents.

Stops with an error, and writes nothing, when an instance's set of publishers (or documents) differs between its
repetitions, when the run lacks an instance of generated/'s workload, when a publisher is unknown or has no endpoint,
or when the request log does not hold as many executions of an instance as proxy-stats.jsonl.

Usage: fedshop-discovery-reached-publishers <proxy-stats.jsonl> <generated dir> <output.json> --from "<where the run came from>"
         [--requests <proxy-requests.jsonl>] [--with-warmup]
"""
import argparse
import collections
import hashlib
import json
import pathlib
import sys
import urllib.parse


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('stats', type=pathlib.Path, help="the run's proxy-stats.jsonl")
    parser.add_argument('generated', type=pathlib.Path, help="the generated directory the run ran on")
    parser.add_argument('output', type=pathlib.Path, help='where to write the list')
    parser.add_argument('--from', dest='source', required=True,
                        help='where the run came from, e.g. "fedshop-full 2026-12-04, combination 1 (pattern-only)"')
    parser.add_argument('--requests', type=pathlib.Path,
                        help="the run's proxy-requests.jsonl: also list the documents of publishers without an endpoint")
    parser.add_argument('--with-warmup', action='store_true',
                        help='also compare the warm-up executions of proxy-stats.jsonl (for a run of one repetition)')
    args = parser.parse_args()

    publishers = json.loads((args.generated / 'benchmark' / 'publishers.json').read_text())
    reached: dict[str, set[str]] = {}
    repetitions: dict[str, int] = {}
    errors: list[str] = []
    differing: set[str] = set()
    executions: collections.Counter[str] = collections.Counter()
    with args.stats.open() as stats:
        for line in stats:
            if not line.strip():
                continue
            row = json.loads(line)
            key = f"{row['name']}#{row['id']}"
            executions[key] += 1
            if row.get('warmup') and not args.with_warmup:
                continue
            names = {name for name, counts in row['proxy']['publishers'].items() if counts.get('sparql', 0) > 0}
            if key in reached and reached[key] != names and key not in differing:
                differing.add(key)
                errors.append(f'{key}: the publishers differ between repetitions '
                              f'(only in some: {sorted(reached[key] ^ names)})')
            reached.setdefault(key, names)
            repetitions[key] = repetitions.get(key, 0) + 1

    documents = read_documents(args.requests, publishers, executions, errors) if args.requests else None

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
            if documents is not None:
                instances[key]['documents'] = sorted(documents.get(key, set()))
    extra = sorted(set(reached) - set(instances))
    if extra:
        errors.append(f'in the run but not in the workload: {extra}')
    if errors:
        sys.exit('Nothing written:\n' + '\n'.join(errors))

    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps({'from': args.source, 'instances': instances}, indent=1) + '\n')
    for template in sorted({key.split('#')[0] for key in instances}):
        counts = [len(v['publishers']) for k, v in instances.items() if k.split('#')[0] == template]
        line = f'{template}: {min(counts)}-{max(counts)} endpoints over {len(counts)} instances'
        if documents is not None:
            per_kind = collections.Counter()
            for key, entry in instances.items():
                if key.split('#')[0] == template:
                    for url in entry['documents']:
                        per_kind[publishers[publisher_of(url)]['kind']] += 1
            ndocs = [len(v['documents']) for k, v in instances.items() if k.split('#')[0] == template]
            line += (f', {min(ndocs)}-{max(ndocs)} documents'
                     f"{' (' + ', '.join(f'{n} {k}' for k, n in sorted(per_kind.items())) + ' in all)' if per_kind else ''}")
        print(line)
    print(f'{len(instances)} instances, {min(repetitions.values())}-{max(repetitions.values())} repetitions each; '
          f'written to {args.output}')


def publisher_of(url: str) -> str:
    """The publisher of a document URL, as the proxy names it: the first segment of its path."""
    path = urllib.parse.urlsplit(url).path
    return urllib.parse.unquote(next((s for s in path.split('/') if s), ''))


def read_documents(path: pathlib.Path, publishers: dict, executions: collections.Counter,
                   errors: list[str]) -> dict[str, set[str]]:
    """Per instance, the documents fetched from publishers without an endpoint; adds to errors when they differ
    between executions or when the log holds another number of executions than proxy-stats.jsonl."""
    blocks: dict[str, list[set[str]]] = collections.defaultdict(list)
    previous = None
    skipped = collections.Counter()
    with path.open() as log:
        for line in log:
            if not line.strip():
                continue
            entry = json.loads(line)
            label = entry.get('label')
            if not label:
                skipped['no label (before the first query)'] += 1
                continue
            key = label.removesuffix(' idle check')
            if key != previous:
                blocks[key].append(set())
                previous = key
            if entry.get('kind') == 'sparql':
                continue
            name = entry.get('publisher')
            publisher = publishers.get(name)
            if publisher is None:
                skipped[f"documents of no publisher ({name})"] += 1
            elif publisher.get('endpoint'):
                skipped['documents of publishers with an endpoint'] += 1
            elif entry.get('method') != 'GET' or not 200 <= entry.get('status', 0) < 300:
                skipped[f"{entry.get('method')} with status {entry.get('status')}"] += 1
            elif not entry['url'].startswith(publisher['storage']):
                errors.append(f"{key}: {entry['url']} is not under the storage of {name} ({publisher['storage']})")
            else:
                blocks[key][-1].add(entry['url'])
    documents = {}
    for key, sets in blocks.items():
        if key not in executions:
            errors.append(f'{key}: in the request log but not in proxy-stats.jsonl')
            continue
        if len(sets) != executions[key]:
            errors.append(f'{key}: {len(sets)} executions in the request log, {executions[key]} in proxy-stats.jsonl')
        if any(s != sets[0] for s in sets):
            errors.append(f'{key}: the documents differ between executions (only in some: '
                          f'{sorted(set.union(*sets) - set.intersection(*sets))})')
        documents[key] = sets[0]
    for key in sorted(set(executions) - set(blocks)):
        errors.append(f'{key}: in proxy-stats.jsonl but not in the request log')
    for reason, n in sorted(skipped.items()):
        print(f'request log: {n} requests left out: {reason}')
    return documents


if __name__ == '__main__':
    main()
