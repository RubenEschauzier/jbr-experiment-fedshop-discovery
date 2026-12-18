# jbr experiment: discovery-based FedShop

A [jbr](https://github.com/rubensworks/jbr.js) experiment type for the discovery-based FedShop benchmark (`experiments/bsbm/discovery/README.md` in [FedShop](https://github.com/RubenEschauzier/FedShop)): a marketplace published as Linked Data, where an engine knows part of the federation up front and discovers the rest through the data.

This package doesn't contain the benchmark. It runs the benchmark's published generator image, and everything else in containers too: generation, both Virtuoso containers, the Solid server, the counting proxy and the engine. It builds no images itself: every image is given by reference, preferably by digest, so a run uses exactly the software another run used.

## Use

```bash
npx -p jbr -p @rubeneschauzier/jbr-experiment-fedshop-discovery fedshop-discovery-init my-experiment   # instead of jbr init
cd my-experiment
npx jbr set-hook hookSparqlEndpoint sparql-endpoint-comunica
# set generatorImage in jbr-experiment.json; see "Engine" below for the hook
npx jbr prepare
npx jbr run
```

`jbr init <type>` installs `@jbr-experiment/<type>` from npm, and this package is published under another name. `fedshop-discovery-init` runs jbr's own init task with this package installed instead (jbr finds experiment types by their components, not their package name), so the result is what `jbr init` would make; `--combinations` and `--force` work as there. After that, every jbr command works as usual.

The benchmark's parameters are in `input/discovery-overrides.yaml` (by default the benchmark's values for link-traversal engines), and the experiment's own parameters in `jbr-experiment.json`. Combinations can share one generated directory, and then share its data and Virtuoso databases.

Which publishers run a query service is that file's `services` section. Known shops and review sites always run one, and the taxonomy and reviewers never do. For the others, `select: largest` gives the largest brands, discovered shops and discovered review sites a service (`brands`, `shops` and `review_sites` are the share of their number). `select: data` takes them in a seeded random order (`seed`) until they hold that share of the kind's products, offers or reviews. How many shops and review sites are known up front is `known.ratio`. The defaults (`largest`, brands 0.25, shops and review sites 1.0) are the benchmark's earlier behaviour. Generator images from before this section ignore it and keep their built-in 0.25 for brands. Newer images refuse the older `brands.service_share` key.

## What `prepare` does

All on one Docker network, with the generated directory mounted at `/generated`:

1. **Images.** Pulls `generatorImage` and `virtuosoImage` unless they are present.
2. **Data and documents.** The generator runs `catalog`, `members`, `publish`, `fragment` and `load-scripts`. With `dataGenerationCommand`, that command replaces `catalog`, `members` and `publish` (see "Other data and workloads"). Since 2026-12-01 (0.5.1) the generator container runs with Node's heap limit at 16 GB (`GENERATOR_NODE_HEAP_MB` in `lib/ExperimentFedShopDiscovery.ts`). *Why:* at pod size x4, and with 4 times the pods, the fragmenter (rdf-dataset-fragmenter, in `fragment`) ran out of Node's default heap of about 4 GB and generation failed. It is a limit, not a reservation, so smaller benchmarks use no more memory than before.
3. **Query services.** Both Virtuoso containers start on new database volumes and load their graphs on first start, from the scripts of step 2 (`initdb.d`): the main container every publisher's graph and the discoverable publishers' services, the known container the known publishers' graphs and services.
4. **Workload.** The generator runs `build-workload` (which also writes every instance's plain form) and `serving-plan` against the running containers, then they stop. Their databases stay in Docker volumes for `run`. With `workloadGenerationCommand`, that command replaces `build-workload`, and the generator then waits for the load and checks it as `build-workload` does before it runs `serving-plan`.
5. **Query sets.** `generated/queries/service.json`, `plain.json` and `federation.json`, and with `reachedPublishers` also `federation-reached.json` (and `federation-reached-documents.json` when the list has documents): every instance with its query file, its context (sources, and with `sourceNamespaces` the namespace of every endpoint), the publishers known for it and its reference answer (paths relative to `generated/`). This step always runs, also when generation is skipped.

Generation is skipped when `generated/fedshop-discovery.json` exists; it records both images and their IDs, and the generation commands when they are set. `prepare` stops with an error when the commands it records differ from the experiment's, so a changed command never runs against data it didn't make. `jbr prepare -f` regenerates from scratch: it removes `generated/benchmark`, `logs` and `queries` and the database volumes first.

## Other data and workloads

Since 2026-12-01 (0.4.0), two optional parameters replace the generator's own data or workload with a shell command's, for example for synthetic micro-benchmarks. Without them, `prepare` runs exactly as before.

| Parameter | Replaces | Has to write, in `$GENERATED/benchmark/` |
|---|---|---|
| `dataGenerationCommand` | `catalog`, `members`, `publish` | `publishers.json` and every publisher's graph file (`data/`, at its `file`), as `publish` writes them; `placements.nq` if any entity is placed in another publisher's documents |
| `workloadGenerationCommand` | `build-workload` | `workload/q<NN>/instance_<i>/` with each form's query and reference answer (`injected.sparql` and `results.csv`, `plain.sparql` and `plain-results.csv`), and optionally `seeds.txt` |

Both run on the host, in the experiment's directory, with `$GENERATED` set to the absolute path of the generated directory; their output goes to `generated/logs/data-generation.txt` and `workload-generation.txt`, and a non-zero exit stops `prepare`. The generator's other steps still run (`fragment`, `load-scripts`, `serving-plan`), so the data is served exactly as the benchmark's own. Each command can be used without the other: data of your own with the benchmark's workload selection, or queries of your own over the benchmark's data.

- After the data command, `prepare` checks that `publishers.json` and every graph file it names exist (`load-scripts` skips a missing file, which would otherwise only show as an empty graph).
- The workload command runs while Virtuoso loads, and can't query it: Virtuoso is only reachable on the experiment's Docker network. Compute reference answers from the data files.
- `seeds.txt`: extra sources of an instance, one IRI per line (`#` starts a comment), added after the documents of the query's own IRIs, in both forms. The benchmark's own workload has none.

For example, with a micro-benchmark generator, `microgen`, checked out next to the experiment:

```json
"dataGenerationCommand": "cd ../microgen-dir && python3 -m microgen data b2 --series join --sigma 0.01 --out \"$GENERATED\"",
"workloadGenerationCommand": "cd ../microgen-dir && python3 -m microgen workload --out \"$GENERATED\""
```

Virtuoso's settings (`VIRTUOSO_ENV` in `lib/ExperimentFedShopDiscovery.ts`, the buffers and `virtuosoIriCacheSize`) are written into each database's `virtuoso.ini` when the database is created, so a change to them takes effect after `jbr prepare -f`. Since 2026-11-30 `IriCacheSize` is set (`virtuosoIriCacheSize`, default 10000000), and after loading (`prepare`) and before the queries (`run`) the experiment counts each container's IRIs and IRI prefixes and stops with an error naming the value to set when the caches cannot hold them all: Virtuoso splits each cache into 64 ways that evict separately, so the check asks that the fullest way, with the entries hashed at random, stays within its share. *Why:* by default Virtuoso caches NumberOfBuffers / 2 IRIs and a tenth of that in IRI prefixes, fewer than the benchmark has (every document is a prefix), and under concurrent queries evicting from these caches corrupts IRIs in answers: another IRI's prefix, or other memory, ends up in front of the local name, until Virtuoso restarts. Such an answer looks complete, so rows were lost without an error (q15 instance 0 lost half its rows in one run), and at larger pod sizes Virtuoso crashed. Seen with 7.2.13 and 7.2.17; with caches that never evict, a replay of 264,000 logged queries at 128 at a time gave no wrong answer in two rounds, where it did within the first round before.

Since 2026-12-18 `ThreadsPerQuery` is 1 (`virtuosoThreadsPerQuery`), where the image has 4. Unlike the settings above, it is written into the serving copy of each database every time a run restores it from the pristine one, and `run` stops with an error when a database runs with another value, so data prepared before needs no `jbr prepare -f`. *Why:* with 4, the main container (2 cores) intermittently got stuck under the claim filter's concurrent SPARQL requests: from the first query on, a run spent 3-20x the CPU for the same requests and answers, and stayed so until it ended (FedShop endpoint fraction 0.5/0.75, pod size and number of pods, December 2026). Requests sent while the container was nearly idle were as fast as in good runs, so it is not a query plan but contention, and capping the engine at 64 open SPARQL requests did not prevent it. In an alternating test (claim filter, q01 at fraction 0.5, all instances) 3 of 6 runs with 4 threads got stuck and none of 3 with 1.

## Server budget

Since 2026-12-02 (0.6.0) the servers can be given a fixed number of cores while serving, with `cpusDiscovered`, `cpusKnown` and `cpusOther` (Docker's `--cpuset-cpus`). The main Virtuoso container and the Solid server share `cpusDiscovered`: one budget for everything the discovered publishers serve, documents and query services alike, whatever the engine asks of them. The known Virtuoso container has `cpusKnown`: the known endpoints are the same for every configuration. The engine (its container, pinned once its hook has started it; its own CPU limit still applies within these cores) and the proxy run on `cpusOther`, so they never take the servers' cores. Loading is not pinned, as it is not measured. The experiment stops when two sets share a core. *Why:* without a limit, a configuration that moves work to the servers can gain from a server larger than the client, and the gain would not show the cost. Cores rather than a CPU quota (`virtuosoResourcesMain` and the others, `cpu_percentage`): under a quota Virtuoso became slower than without one, where pinning it to fewer cores made it faster (tested 2026-11-30 on a two-socket machine).

## What `run` does

1. Starts both Virtuoso containers (from their volumes), the Solid server (`fedshop-css`), the engine hook and the counting proxy, on one network. The proxy's container is named after the host of `base_url` (`fedshop-proxy`), so every IRI and endpoint in the data resolves to it on the network. The proxy's control API is published on the host (`proxyControlPort`).
2. Waits until the proxy reports every server answering (`GET /health`).
3. Runs the instances of `queryForm` with sparql-benchmark-runner. Around every query it resets the proxy (`POST /reset`, with the publishers of the query's known endpoints as known), sends the query's own context, and afterwards reads the proxy's stats and scores the rows against the reference answer.

## Engine

The engine is the `hookSparqlEndpoint` hook, a SPARQL endpoint on the experiment's network. Every query is sent with its own context (a form field `context`):

| Form | Sources |
|---|---|
| `service` | the seed documents (the documents of the query's own IRIs, and the instance's `seeds.txt` if it has one); the `SERVICE` clauses name the known endpoints |
| `plain` | the seed documents and the known SPARQL endpoints |
| `federation` | every publisher's SPARQL endpoint, known or not, and no documents (since 0.5.0) |
| `federation-reached` | only the SPARQL endpoints of the publishers `reachedPublishers` lists for the instance, and no documents (since 0.7.0) |
| `federation-reached-documents` | as `federation-reached`, plus the documents of publishers without an endpoint that the list names for the instance (since 0.8.0) |

The `federation` form is for federation engines such as FedX, which expect the federation up front and do not
traverse: it runs the plain query, scored against the plain reference. Publishers without an endpoint (in FedShop the
taxonomy and the reviewers, and every publisher a services share leaves out) are out of its reach, so its answers can
be incomplete; compare its times with other forms only on the queries it answers completely (`complete`, `recall` in
`query-executions.csv`). The proxy counts the same publishers as known as in the plain form.

The `federation-reached` form (since 2026-12-07, 0.7.0) is the same, but its sources are only the endpoints of the
publishers that the file `reachedPublishers` lists for the instance, for example the endpoints that link traversal
sent SPARQL requests to for that instance. *Why:* a federation engine given exactly the endpoints it needs, for free,
is its best case; with every endpoint (`federation`) FedX mostly ran out of memory or time. The file, relative to the
experiment's directory:

```json
{ "from": "<where the list came from, such as a run and a combination>",
  "instances": { "q01#0": { "query": "<SHA-256 of the instance's plain.sparql, hex>",
                            "publishers": [ "producer12", "vendor3" ] } } }
```

Publishers are named as in `publishers.json`, and their endpoints are looked up there. `prepare` writes the form only
when `reachedPublishers` is set, and stops with an error when an instance has no entry, when the hash differs from the
generated query (the benchmark was generated again, differently), or when a publisher is unknown or has no endpoint.
Choosing `queryForm: federation-reached` without `reachedPublishers` fails at once.

The `federation-reached-documents` form (since 2026-12-17, 0.8.0) adds to those endpoints the documents the list
names for the instance (`documents`, URLs), documents of publishers without an endpoint, as plain document sources.
*Why:* `federation-reached` cannot reach the data of publishers without an endpoint (in FedShop the taxonomy and the
reviewers), so answers that need it are incomplete; with the documents link traversal fetched for the instance, a
federation engine gets all the data traversal used. The list then holds, per instance:

```json
{ "query": "<SHA-256>", "publishers": [ "producer12" ],
  "documents": [ "http://fedshop-proxy:3000/taxonomy/", "http://fedshop-proxy:3000/reviewer7/profile" ] }
```

`prepare` writes this form only when every instance of the list has `documents` (a list from before 0.8.0 has none,
and `federation-reached` reads it as before), stops with an error when only some have them, and when a document is
not under the storage of a publisher without an endpoint. Choosing this form with a list without documents fails at
`prepare`.

#### Making the list from an earlier run

The `federation-reached` form depends on an earlier run: a link-traversal engine has to run the same benchmark first,
and the list is taken from what that run did. The package ships the extractor as a command
(`fedshop-discovery-reached-publishers`, Python 3, no other dependencies):

1. Run a traversal combination (form `plain`) to the end. Its `output/proxy-stats.jsonl` records, per execution, the
   SPARQL requests to every publisher.
2. Make the list from that run and the `generated/` directory it ran on:

   ```bash
   npx fedshop-discovery-reached-publishers \
     combinations/combination_1/output/proxy-stats.jsonl generated input/reached-publishers.json \
     --from "fedshop-full 2026-12-04, combination 1 (pattern-only)"
   ```

   A publisher is listed for an instance when the run sent its endpoint at least one SPARQL request (warmups
   skipped). The command writes nothing and stops with an error when an instance's publishers differ between
   repetitions (the run is then not a fixed reference), when the run lacks an instance of `generated/`, or when a
   publisher is unknown or has no endpoint. It prints how many publishers each template got. `--from` is stored in
   the file, so the list says which run it came from.

   For the `federation-reached-documents` form, run the traversal combination with `proxyRequestLog` and add
   `--requests <its output/proxy-requests.jsonl>`: every instance then also gets the documents (GET, status 2xx;
   documents, containers and storage roots) the run fetched from publishers without an endpoint. The log is split into
   executions by its label, warm-ups included, and the command stops when an instance's documents differ between
   executions or when the log holds another number of executions than `proxy-stats.jsonl`. `--with-warmup` also
   compares the warm-up executions' endpoints, for a run of one repetition.
3. Set `reachedPublishers` to that file and prepare without `-f`, so `generated/` is not made again. If it is
   generated again differently, the query hashes no longer match and `prepare` refuses the list.

Keep the list with the experiment (commit it): it is an input of every later run of the form, like the queries.

With `sourceNamespaces` (the default), the `plain` context also maps every endpoint to its publisher's storage (`@comunica/bus-rdf-resolve-hypermedia-links:sourceNamespaces`), so a link-traversal engine accesses a known publisher only through its endpoint and never fetches its documents. Engines that don't know the key ignore it.

For Comunica, use a link-traversal build and set it up as SolidBench's jbr experiment does:

- `input/dockerfiles/Dockerfile-client`: `FROM comunica/query-sparql-link-traversal-solid:<version>`, `ENV COMUNICA_CONFIG=/tmp/config.json` (otherwise the image's own default config runs, whatever `config-client.json` says), and

  ```Dockerfile
  CMD [ "/bin/sh", "-c", "node --max-old-space-size=$MAX_MEMORY ./bin/http.js -c /tmp/context.json -p 3000 -t $QUERY_TIMEOUT -l $LOG_LEVEL --idp void -i -w 1 --contextOverride" ]
  ```

  `--contextOverride` makes it read each query's context; `--idp void` is needed by Solid builds, which otherwise wait for an interactive login and never start the endpoint.
- `input/config-client.json`: imports `ccqslt:config/config-solid-default.json` (context `https://linkedsoftwaredependencies.org/bundles/npm/@comunica/config-query-sparql-link-traversal/^0.0.0/components/context.jsonld`).
- `input/context-client.json`: `{ "sources": [] }`.

## Outputs (`output/`)

| File | Content |
|---|---|
| `query-times.csv` | per instance, aggregated over replications (sparql-benchmark-runner) |
| `query-executions.csv`, `query-results-raw.json` | per execution: time, result arrival times, rows, correctness, request counts, CPU and memory per component |
| `proxy-stats.jsonl` | per execution, warmups included: the proxy's full stats |
| `stats-*.csv` | jbr's Docker stats per container over the whole run |
| `proxy-requests.jsonl` | every request (only with `proxyRequestLog`) |
| `logs/` | every container's output |

Per execution:

- **Correctness:** `referenceRows`, `distinctRows`, `correctRows`, `recall`, `precision`, `complete`. Rows are compared as sets over the reference's variables, numbers normalized.
- **Requests:** `httpRequests`, `bytes`, `requestErrors` (status 500 and up at the proxy), `requestsAborted` (closed by the engine before the answer ended, status 499; since 2026-11-30, as a lost answer showed no error otherwise), and for `known` and `discovered` sources: `Requests`, `Documents`, `StorageRoots`, `Containers`, `Sparql` (for example `discoveredSparql`).
- **Resources:** for `engine`, `css`, `knownEndpoints`, `discoveredEndpoints` and `proxy`: `CpuSeconds` and `CpuAvg` (exact), `CpuMin`, `CpuMax`, `MemoryAvg`, `MemoryMin`, `MemoryMax` (sampled every `proxy.sample_ms`). 100% CPU is one core.

## Parameters (`jbr-experiment.json`)

| Parameter | Default | |
|---|---|---|
| `generatorImage` | required | the generator image (see "The generator image"), as `<repository>@sha256:<digest>` |
| `virtuosoImage` | `openlink/virtuoso-opensource-7@sha256:2c7453b3…` (7.2.13-alpine) | the Virtuoso image of both query service containers |
| `fedshopConfig` | `experiments/bsbm/snakefile/config.yaml` | FedShop config inside the image |
| `configOverrides` | `input/discovery-overrides.yaml` | the benchmark's parameters |
| `dataGenerationCommand` | absent | a shell command that writes the data instead of `catalog`, `members` and `publish` (see "Other data and workloads") |
| `workloadGenerationCommand` | absent | a shell command that writes the workload instead of `build-workload` (see "Other data and workloads") |
| `queryForm` | `plain` | `service`, `plain`, `federation`, `federation-reached` or `federation-reached-documents` (see "Engine") |
| `reachedPublishers` | absent | the file of publishers (and documents) per instance for the `federation-reached` forms, relative to the experiment's directory (see "Engine") |
| `sourceNamespaces` | true | map every endpoint among a query's sources to its publisher's storage (see "Engine") |
| `queryInstances` | `[]` | the instances of every template to run, such as `[0]` for one query per template; empty runs all |
| `endpointUrl` | `http://localhost:3001/sparql` | the engine's endpoint, from the host |
| `proxyControlPort` | 3999 | host port of the proxy's control API |
| `proxyRequestLog` | false | write every request to `output/proxy-requests.jsonl`, with when the server began to answer and, for SPARQL, the query (see the header of `proxy.js`) |
| `virtuosoBuffersMain` / `virtuosoBuffersKnown` | 340000 / 85000 | Virtuoso's page cache per container, in 8 KB pages (≈2.7 GB / 0.7 GB); `MaxDirtyBuffers` is 3/4 of it |
| `virtuosoIriCacheSize` | 10000000 | Virtuoso's `IriCacheSize` in both containers: its IRI cache holds this many IRIs, its IRI prefix cache a tenth (≈300 MB per container at the default). Both must hold all of the data's IRIs and prefixes; `prepare` and `run` check that they do and stop with the value to set when they don't (see "What `prepare` does"). Takes effect with `jbr prepare -f` |
| `virtuosoThreadsPerQuery` | 1 | Virtuoso's `ThreadsPerQuery` in both containers: the threads one query may use. Written into the serving copy of each database at every run (and checked before the queries), so it needs no `jbr prepare -f` (see "What `prepare` does") |
| `virtuosoResourcesMain` / `virtuosoResourcesKnown` / `cssResources` | absent (unlimited) | CPU and memory caps per container while serving, as for the engine hook: `{"@type": "StaticDockerResourceConstraints", "cpu_percentage": 200}` is two cores. Keep the caps plus the engine's at or below the host's cores, so no container can take another's |
| `cpusDiscovered` / `cpusKnown` / `cpusOther` | absent (any core) | cores while serving, in Docker's cpuset syntax (`"0-1"`): the main Virtuoso container and the Solid server share `cpusDiscovered`, the known Virtuoso container has `cpusKnown`, the engine and the proxy `cpusOther`. The sets must not overlap (see "Server budget") |
| `readinessTimeout` | 600 | seconds to wait for the servers |
| `queryRunner*`, `queryTimeoutFallback` | | as in other jbr experiments |

## The generator image

The generator image holds the generator (FedShop's Python package and WatDiv), the Solid server and the proxy. It's built from a FedShop checkout with `experiments/bsbm/discovery/docker/Dockerfile-generator`, published once, and then used by digest:

```bash
# in a FedShop checkout, at the commit to publish
docker build -f experiments/bsbm/discovery/docker/Dockerfile-generator -t <registry>/fedshop-discovery-generator:<version> .
docker push <registry>/fedshop-discovery-generator:<version>
docker inspect --format '{{index .RepoDigests 0}}' <registry>/fedshop-discovery-generator:<version>
```

Set `generatorImage` to the printed `<registry>/fedshop-discovery-generator@sha256:...`. Give digests without a tag (`repository@sha256:...`, not `repository:tag@sha256:...`): jbr's pull doesn't accept both.

## Reproducibility

A digest names one exact image, so everything that runs is fixed: the generator, its Python and Node packages, WatDiv, the Solid server, the proxy and Virtuoso. Generation itself is seeded. Building the image again later can give a different image (Debian packages follow the base image's release), which is why runs use the published one.

## Requirements

Docker, and cgroup v2 for CPU and memory per component (the proxy reads the host's `/sys/fs/cgroup`, mounted read-only). The engine is measured when its hook runs it in a Docker container, as the SPARQL endpoint hooks do.

## Development

```bash
npm install && npm run build      # compiles and generates components/
```

To try a local change to the benchmark, build the generator image from your checkout and set its local name (`fedshop-discovery-generator:local`) as `generatorImage`.
