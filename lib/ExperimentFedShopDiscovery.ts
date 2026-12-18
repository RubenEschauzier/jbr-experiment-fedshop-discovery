import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as Path from 'node:path';
import { PassThrough } from 'node:stream';
import Dockerode from 'dockerode';
import * as fs from 'fs-extra';
import type {
  DockerContainerHandler,
  DockerResourceConstraints,
  Experiment,
  Hook,
  ICleanTargets,
  ITaskContext,
  ProcessHandler,
} from 'jbr';
import { ProcessHandlerComposite, secureProcessHandler } from 'jbr';
import { ResultSerializerCsv } from 'sparql-benchmark-runner';
import type { IMeasurement } from './FedShopDiscoveryRunner';
import { FedShopDiscoveryRunner } from './FedShopDiscoveryRunner';
import { writeRawResults } from './RawResults';
import type { IQueryInstance, IReachedPublishers, IReference } from './Workload';
import {
  FORMS,
  FORMS_WITH_DOCUMENTS,
  FORMS_WITH_REACHED,
  hasReachedDocuments,
  readQueryInstances,
  readReference,
  writeQueryInstances,
} from './Workload';

/** Where the generated directory is mounted in the generator, Solid server and proxy containers. */
const GENERATED = '/generated';
/** The generator's CLI inside its image. */
const CLI = '/fedshop/.venv/bin/fedshop-discovery';
/**
 * Node's heap limit in the generator container, in MB. The fragmenter (rdf-dataset-fragmenter, in the fragment step)
 * runs out of Node's default heap of about 4 GB at pod size x4 and with 4 times the pods. A limit, not a reservation.
 */
const GENERATOR_NODE_HEAP_MB = 16384;
/**
 * Waits until both Virtuoso containers have loaded their graphs and checks them against publishers.json, as
 * build-workload does before it starts (the generator's store.start and store.check). Run in the generator image,
 * with the config and the overrides as arguments.
 */
const WAIT_FOR_LOAD = '/fedshop/.venv/bin/python -c \'import sys; ' +
  'from fedshop.discovery import store; ' +
  'from fedshop.discovery.common import DiscoveryConfig, load_publishers; ' +
  'c = DiscoveryConfig(sys.argv[1], sys.argv[2:]); ' +
  'store.start(c); store.check(c, load_publishers(c))\'';
/** The proxy's control port inside its container. */
const CONTROL_PORT = 3999;
const CONTAINERS = {
  generator: 'fedshop-generator',
  main: 'fedshop-virtuoso',
  known: 'fedshop-virtuoso-known',
  css: 'fedshop-css',
};
/** Virtuoso's settings for both containers; NumberOfBuffers and MaxDirtyBuffers come from the parameters. */
const VIRTUOSO_ENV = [
  'SPARQL_UPDATE=false',
  'DBA_PASSWORD=dba',
  'VIRT_HTTPServer_ServerPort=8890',
  'VIRT_HTTPServer_ServerThreads=64',
  'VIRT_HTTPServer_MaxClientConnections=64',
  'VIRT_HTTPServer_MaxKeepAlives=64',
  'VIRT_HTTPServer_KeepAliveTimeout=30',
  'VIRT_SPARQL_MaxQueryCostEstimationTime=0',
  'VIRT_SPARQL_ResultSetMaxRows=0',
  'VIRT_SPARQL_MaxQueryExecutionTime=0',
  // A CONSTRUCT is answered from an in-memory dictionary of its triples, by default of at most 10000: a larger
  // one fails with "Hash dictionary is full". This is the maximum Virtuoso accepts
  'VIRT_SPARQL_MaxConstructTriples=2097150',
  'VIRT_Parameters_MaxQueryMem=2G',
  'VIRT_Parameters_ServerThreads=100',
  'VIRT_Parameters_MaxClientConnections=100',
  'VIRT_Parameters_CheckpointInterval=0',
  'VIRT_Parameters_DefaultIsolation=1',
];

/**
 * The number of ways Virtuoso splits its IRI and IRI prefix caches into (rdf_core.c, nic_set_n_ways). A way evicts
 * once it holds more than its share of the cache, so a cache evicts before it is full as a whole.
 */
const IRI_CACHE_WAYS = 64;

/**
 * Whether a Virtuoso IRI or IRI prefix cache of the given size holds the given number of entries without ever
 * evicting: the fullest of its ways, with the entries hashed over them at random, stays within its share. The bound
 * on the fullest way is its mean plus five standard deviations (the count per way is about Poisson).
 */
export function iriCacheHolds(entries: number, size: number): boolean {
  const mean = entries / IRI_CACHE_WAYS;
  return mean + 5 * Math.sqrt(mean) + 1 <= Math.floor(size / IRI_CACHE_WAYS);
}

/**
 * The smallest IriCacheSize whose IRI cache holds the given IRIs and whose prefix cache (a tenth of it) holds the
 * given prefixes, by iriCacheHolds.
 */
export function minimalIriCacheSize(iris: number, prefixes: number): number {
  const sizeFor = (entries: number): number => {
    const mean = entries / IRI_CACHE_WAYS;
    return IRI_CACHE_WAYS * Math.ceil(mean + 5 * Math.sqrt(mean) + 2);
  };
  return Math.max(sizeFor(iris), 10 * sizeFor(prefixes));
}

/**
 * The ports of the service listeners a Virtuoso load script defines, as a value of the
 * net.ipv4.ip_local_reserved_ports sysctl (e.g. 44300-44339), or undefined when it defines none.
 * The listeners' ports lie in Linux's ephemeral port range (32768-60999): without the reservation, a
 * connection made inside the container (e.g. by isql) can take one of them first, and Virtuoso then fails
 * to open that listener ("Failed HTTP listen").
 */
export function reservedPorts(loadScript: string): string | undefined {
  const ports = [ ...new Set([ ...loadScript.matchAll(/lhost\s*=>\s*':(\d+)'/gu) ]
    .map(match => Number(match[1]))) ].sort((left, right) => left - right);
  const ranges: string[] = [];
  for (let start = 0; start < ports.length;) {
    let end = start;
    while (end + 1 < ports.length && ports[end + 1] === ports[end] + 1) {
      end++;
    }
    ranges.push(end > start ? `${ports[start]}-${ports[end]}` : `${ports[start]}`);
    start = end + 1;
  }
  return ranges.length > 0 ? ranges.join(',') : undefined;
}

/**
 * The cores of a cpuset in Docker's syntax (e.g. "0-1,4" is 0, 1 and 4); throws on anything else.
 */
export function parseCpuset(cpuset: string): number[] {
  const cores: number[] = [];
  for (const part of cpuset.split(',')) {
    const match = /^(\d+)(?:-(\d+))?$/u.exec(part.trim());
    if (!match || (match[2] !== undefined && Number(match[2]) < Number(match[1]))) {
      throw new Error(`Invalid cpuset '${cpuset}': give cores and ranges such as "0-1" or "0,2"`);
    }
    for (let core = Number(match[1]); core <= Number(match[2] ?? match[1]); core++) {
      cores.push(core);
    }
  }
  return cores;
}

/**
 * Fails when two of the given cpusets share a core: the budgets are only budgets when no other component
 * runs on them.
 */
export function checkCpusetsDisjoint(cpusets: Record<string, string | undefined>): void {
  const owner = new Map<number, string>();
  for (const [ name, cpuset ] of Object.entries(cpusets)) {
    for (const core of cpuset ? parseCpuset(cpuset) : []) {
      const other = owner.get(core);
      if (other) {
        throw new Error(`${name} and ${other} share core ${core}; give each its own cores`);
      }
      owner.set(core, name);
    }
  }
}

/**
 * An experiment instance for the discovery-based FedShop benchmark.
 *
 * prepare generates the benchmark with the generator image, in three phases on one Docker
 * network: the data and documents; both Virtuoso containers loading their graphs on first start;
 * the workload, selected with the analysis endpoint. run serves it (Virtuoso, the Solid server and
 * the counting proxy) and runs the queries against the engine hook, with request counts and
 * per-component CPU and memory for every execution.
 */
export class ExperimentFedShopDiscovery implements Experiment {
  public readonly generatorImage: string;
  public readonly virtuosoImage: string;
  public readonly fedshopConfig: string;
  public readonly configOverrides: string;
  public readonly dataGenerationCommand: string | undefined;
  public readonly workloadGenerationCommand: string | undefined;
  public readonly queryForm: string;
  public readonly sourceNamespaces: boolean;
  public readonly reachedPublishers: string | undefined;
  public readonly queryInstances: number[];
  public readonly endpointUrl: string;
  public readonly proxyControlPort: number;
  public readonly proxyRequestLog: boolean;
  public readonly serverLogLevel: string;
  public readonly virtuosoBuffersMain: number;
  public readonly virtuosoBuffersKnown: number;
  public readonly virtuosoIriCacheSize: number;
  public readonly virtuosoThreadsPerQuery: number;
  public readonly virtuosoResourcesMain: DockerResourceConstraints | undefined;
  public readonly virtuosoResourcesKnown: DockerResourceConstraints | undefined;
  public readonly cssResources: DockerResourceConstraints | undefined;
  public readonly cpusDiscovered: string | undefined;
  public readonly cpusKnown: string | undefined;
  public readonly cpusOther: string | undefined;
  public readonly readinessTimeout: number;
  public readonly queryRunnerReplication: number;
  public readonly queryRunnerWarmupRounds: number;
  public readonly queryRunnerRequestDelay: number;
  public readonly queryRunnerEndpointAvailabilityCheckTimeout: number;
  public readonly queryRunnerUrlParams: Record<string, any>;
  public readonly queryTimeoutFallback: number | undefined;
  public readonly hookSparqlEndpoint: Hook;

  private readonly dockerode = new Dockerode();

  /**
   * @param options The experiment's parameters.
   */
  public constructor(options: IExperimentFedShopDiscoveryArgs) {
    this.generatorImage = options.generatorImage;
    this.virtuosoImage = options.virtuosoImage;
    this.fedshopConfig = options.fedshopConfig;
    this.configOverrides = options.configOverrides;
    this.dataGenerationCommand = options.dataGenerationCommand || undefined;
    this.workloadGenerationCommand = options.workloadGenerationCommand || undefined;
    this.queryForm = options.queryForm;
    this.sourceNamespaces = options.sourceNamespaces ?? true;
    this.reachedPublishers = options.reachedPublishers || undefined;
    this.queryInstances = options.queryInstances ?? [];
    this.endpointUrl = options.endpointUrl;
    this.proxyControlPort = options.proxyControlPort;
    this.proxyRequestLog = options.proxyRequestLog;
    this.serverLogLevel = options.serverLogLevel;
    this.virtuosoBuffersMain = options.virtuosoBuffersMain;
    this.virtuosoBuffersKnown = options.virtuosoBuffersKnown;
    this.virtuosoIriCacheSize = options.virtuosoIriCacheSize ?? 10_000_000;
    this.virtuosoThreadsPerQuery = options.virtuosoThreadsPerQuery ?? 1;
    this.virtuosoResourcesMain = options.virtuosoResourcesMain;
    this.virtuosoResourcesKnown = options.virtuosoResourcesKnown;
    this.cssResources = options.cssResources;
    this.cpusDiscovered = options.cpusDiscovered || undefined;
    this.cpusKnown = options.cpusKnown || undefined;
    this.cpusOther = options.cpusOther || undefined;
    checkCpusetsDisjoint({
      cpusDiscovered: this.cpusDiscovered,
      cpusKnown: this.cpusKnown,
      cpusOther: this.cpusOther,
    });
    this.readinessTimeout = options.readinessTimeout;
    this.queryRunnerReplication = options.queryRunnerReplication;
    this.queryRunnerWarmupRounds = options.queryRunnerWarmupRounds;
    this.queryRunnerRequestDelay = options.queryRunnerRequestDelay;
    this.queryRunnerEndpointAvailabilityCheckTimeout = options.queryRunnerEndpointAvailabilityCheckTimeout;
    this.queryRunnerUrlParams = options.queryRunnerUrlParams;
    this.queryTimeoutFallback = options.queryTimeoutFallback;
    this.hookSparqlEndpoint = options.hookSparqlEndpoint;
    if (!(this.queryForm in FORMS)) {
      throw new Error(`queryForm must be one of ${Object.keys(FORMS).join(', ')}, not '${this.queryForm}'`);
    }
    if (FORMS_WITH_REACHED.has(this.queryForm) && !this.reachedPublishers) {
      throw new Error(`queryForm '${this.queryForm}' needs reachedPublishers: the file that lists, per instance, ` +
        'the publishers whose endpoints are its sources');
    }
  }

  public async prepare(context: ITaskContext, forceOverwriteGenerated: boolean): Promise<void> {
    await this.hookSparqlEndpoint.prepare(context, forceOverwriteGenerated);
    await this.prepareImages(context);
    const generated = context.experimentPaths.generated;
    if (forceOverwriteGenerated || !await fs.pathExists(this.markerPath(context))) {
      await this.generate(context);
    } else {
      await this.checkGeneratedBy(context);
      context.logger.info(`Benchmark already generated in ${generated}`);
    }
    const reached: IReachedPublishers | undefined = this.reachedPublishers ?
      await fs.readJson(Path.resolve(context.cwd, this.reachedPublishers)) :
      undefined;
    const documents = reached ? hasReachedDocuments(reached) : false;
    for (const form of Object.keys(FORMS)) {
      if ((FORMS_WITH_REACHED.has(form) && !reached) || (FORMS_WITH_DOCUMENTS.has(form) && !documents)) {
        if (form === this.queryForm) {
          throw new Error(`queryForm '${form}' needs a reachedPublishers list ${FORMS_WITH_DOCUMENTS.has(form) ?
            'with documents (fedshop-discovery-reached-publishers --requests)' :
            ''}`.trim());
        }
        continue;
      }
      await writeQueryInstances(generated, form, this.sourceNamespaces, reached);
    }
  }

  public async run(context: ITaskContext): Promise<void> {
    const generated = context.experimentPaths.generated;

    const output = context.experimentPaths.output;
    await fs.ensureDir(Path.join(output, 'logs'));

    const serving: IServingPlan = await fs.readJson(Path.join(generated, 'benchmark', 'serving.json'));

    const networkHandler = await context.docker.networkCreator.create({ Name: this.networkName(context) });
    const network = networkHandler.network.id;
    const handlers: ProcessHandler[] = [ networkHandler ];

    const closeProcess = secureProcessHandler(new ProcessHandlerComposite(handlers), context);
    try {
      // Every run starts from the database as it was loaded, so that no run inherits another's changes
      for (const which of [ 'main', 'known' ]) {
        await this.restoreDatabase(context, which);
      }
      const virtuoso = await this.startVirtuoso(context, network, false);
      const css = await this.startCss(context, network, serving);
      handlers.unshift(css, ...virtuoso);

      // The engine starts before the proxy, so the proxy can measure it
      const endpoint = await this.hookSparqlEndpoint.start(context, { docker: { network } });
      handlers.unshift(endpoint);
      await this.pinEngine(context, endpoint);

      const proxy = await this.startProxy(context, network, serving,
        { css, main: virtuoso[0], known: virtuoso[1], engine: endpoint });
      handlers.unshift(proxy);

      // Wait for all started processes
      await this.waitForHealth(context);
      await this.checkIriCaches(context);

      const instances = (await readQueryInstances(generated, this.queryForm))
        .filter(instance => this.queryInstances.length === 0 || this.queryInstances.includes(Number(instance.id)));
      const references = new Map<string, IReference>();
      for (const instance of instances) {
        references.set(instance.query, await readReference(generated, instance));
      }
      const measurements: IMeasurement[] = [];
      const runner = new FedShopDiscoveryRunner({
        endpoint: this.endpointUrl,
        querySets: groupByTemplate(instances),
        replication: this.queryRunnerReplication,
        warmup: this.queryRunnerWarmupRounds,
        requestDelay: this.queryRunnerRequestDelay,
        availabilityCheckTimeout: this.queryRunnerEndpointAvailabilityCheckTimeout,
        additionalUrlParams: new URLSearchParams(this.queryRunnerUrlParams),
        timeout: this.queryTimeoutFallback,
        logger: (message: string) => process.stderr.write(`${message}\n`),
        proxyControlUrl: `http://localhost:${this.proxyControlPort}`,
        instances: new Map(instances.map(instance => [ instance.query, instance ])),
        references,
        onMeasurement: measurement => measurements.push(measurement),
      });

      let stopStats: () => void = () => {
        // Stats collection has not started
      };
      const composite = new ProcessHandlerComposite(handlers);
      const results = await runner.runWithRawResults({
        async onStart() {
          stopStats = await composite.startCollectingStats();
          if (context.breakpointBarrier) {
            await context.breakpointBarrier();
          }
        },
        async onStop() {
          stopStats();
        },
      });

      context.logger.info(`Writing results to ${output}\n`);
      await new ResultSerializerCsv().serialize(Path.join(output, 'query-times.csv'), results.aggregateResults);
      if (results.rawResults) {
        await new ResultSerializerCsv().serialize(Path.join(output, 'query-executions.csv'), results.rawResults);
      }
      await fs.writeFile(Path.join(output, 'proxy-stats.jsonl'), measurements
        .map(m => JSON.stringify({ name: m.name, id: m.id, warmup: m.warmup, proxy: m.proxy }))
        .join('\n'));
      // Last, as it is by far the largest
      if (results.rawResults) {
        await writeRawResults(Path.join(output, 'query-results-raw.json'), results.rawResults);
      }
    } finally {
      await closeProcess();
    }
  }

  public async clean(context: ITaskContext, cleanTargets: ICleanTargets): Promise<void> {
    await this.hookSparqlEndpoint.clean(context, cleanTargets);
    if (cleanTargets.docker) {
      const serving = Path.join(context.experimentPaths.generated, 'benchmark', 'serving.json');
      const proxyHost = await fs.pathExists(serving) ? (await fs.readJson(serving)).proxy_host : undefined;
      for (const name of [ ...Object.values(CONTAINERS), ...proxyHost ? [ proxyHost ] : [] ]) {
        await context.docker.containerCreator.remove(name);
      }
      await context.docker.networkCreator.remove(this.networkName(context));
      for (const which of [ 'main', 'known' ]) {
        for (const volume of [ this.volumeName(context, which), this.pristineVolumeName(context, which) ]) {
          await this.dockerode.getVolume(volume).remove().catch(() => {
            // The volume does not exist
          });
        }
      }
    }
  }

  /**
   * Pull both images unless they are present.
   */
  private async prepareImages(context: ITaskContext): Promise<void> {
    if (!this.generatorImage) {
      throw new Error('Set generatorImage to the generator image, preferably by digest (see the README)');
    }
    for (const image of [ this.generatorImage, this.virtuosoImage ]) {
      if (!await this.imageId(image)) {
        await context.docker.imagePuller.pull({ repoTag: image });
      }
    }
  }

  /**
   * The ID of a local image, or undefined if it is not present.
   */
  private async imageId(image: string): Promise<string | undefined> {
    return await this.dockerode.getImage(image).inspect().then(info => info.Id, () => undefined);
  }

  /**
   * The three phases of generation, on one network.
   */
  private async generate(context: ITaskContext): Promise<void> {
    const generated = context.experimentPaths.generated;
    await fs.remove(this.markerPath(context));
    // From scratch: the generator reuses what it finds (WatDiv's output), whatever config made it
    for (const dir of [ 'benchmark', 'logs', 'queries' ]) {
      await fs.remove(Path.join(generated, dir));
    }
    await fs.ensureDir(Path.join(generated, 'logs'));
    await fs.copyFile(Path.resolve(context.cwd, this.configOverrides), Path.join(generated, 'overrides.yaml'));
    await fs.writeFile(Path.join(generated, 'jbr-overrides.yaml'), [
      '# Written by the jbr experiment: where outputs go and where Virtuoso runs.',
      `workdir: ${GENERATED}/benchmark`,
      'virtuoso:',
      '  external: true',
      `  host: ${CONTAINERS.main}`,
      `  known_host: ${CONTAINERS.known}`,
      '  http_port: 8890',
      '  known_http_port: 8890',
      '  wait_timeout: 7200',
      'proxy:',
      `  control_port: ${CONTROL_PORT}`,
      '',
    ].join('\n'));

    const networkHandler = await context.docker.networkCreator.create({ Name: this.networkName(context) });
    const network = networkHandler.network.id;
    try {
      if (this.dataGenerationCommand) {
        context.logger.info(`Generating data with dataGenerationCommand: ${this.dataGenerationCommand}`);
        await this.runCommand(context, 'data-generation', this.dataGenerationCommand);
        await this.checkPublishers(context);
        context.logger.info('Generating documents (fragment, load-scripts)');
        await this.runGenerator(context, 'data', [
          'fragment', 'load-scripts',
        ].map(step => this.generatorStep(step)), network);
      } else {
        context.logger.info('Generating data and documents (catalog, members, publish, fragment, load-scripts)');
        await this.runGenerator(context, 'data', [
          'catalog', 'members', 'publish', 'fragment', 'load-scripts',
        ].map(step => this.generatorStep(step)), network);
      }

      context.logger.info('Loading both Virtuoso containers');
      for (const which of [ 'main', 'known' ]) {
        for (const volume of [ this.volumeName(context, which), this.pristineVolumeName(context, which) ]) {
          await this.dockerode.getVolume(volume).remove().catch(() => {
            // No database from an earlier generation
          });
        }
      }
      const virtuoso = await this.startVirtuoso(context, network, true);
      try {
        if (this.workloadGenerationCommand) {
          // While Virtuoso loads: the command doesn't query it
          context.logger.info(`Generating the workload with workloadGenerationCommand: ${this.workloadGenerationCommand}`);
          await this.runCommand(context, 'workload-generation', this.workloadGenerationCommand);
          context.logger.info('Waiting for the load and writing the serving plan (serving-plan)');
          await this.runGenerator(context, 'workload', [
            `${WAIT_FOR_LOAD} ${this.fedshopConfig} ${this.overridesArgs().join(' ')}`,
            this.generatorStep(`serving-plan --documents-host ${CONTAINERS.css}`),
          ], network);
        } else {
          context.logger.info('Selecting the workload (build-workload, serving-plan)');
          await this.runGenerator(context, 'workload', [
            'build-workload', `serving-plan --documents-host ${CONTAINERS.css}`,
          ].map(step => this.generatorStep(step)), network);
        }
        // The databases are loaded now (the workload step waits for them)
        await this.checkIriCaches(context);
        await this.finishIndexing(context);
      } finally {
        for (const handler of virtuoso) {
          await handler.container.stop({ t: 120 }).catch(() => {
            // Already stopped
          });
          await handler.close();
        }
      }
      // The loaded, fully indexed and checkpointed databases: every run starts from a copy of these
      for (const which of [ 'main', 'known' ]) {
        await this.copyVolume(this.volumeName(context, which), this.pristineVolumeName(context, which));
      }
    } finally {
      await networkHandler.close();
    }
    await fs.writeJson(this.markerPath(context), {
      generatorImage: this.generatorImage,
      generatorImageId: await this.imageId(this.generatorImage),
      virtuosoImage: this.virtuosoImage,
      virtuosoImageId: await this.imageId(this.virtuosoImage),
      dataGenerationCommand: this.dataGenerationCommand,
      workloadGenerationCommand: this.workloadGenerationCommand,
      generatedAt: new Date().toISOString(),
    }, { spaces: 2 });
  }

  /**
   * Fails when the generated directory was made by other generation commands than the experiment's: prepare would
   * otherwise keep data or a workload that the experiment no longer describes. Without commands, as the marker of a
   * generation without them records none, this always passes.
   */
  private async checkGeneratedBy(context: ITaskContext): Promise<void> {
    const marker: Record<string, unknown> = await fs.readJson(this.markerPath(context)).catch(() => ({}));
    const differ = [ 'dataGenerationCommand', 'workloadGenerationCommand' ] as const;
    const changed = differ.filter(key => (marker[key] || undefined) !== this[key]);
    if (changed.length > 0) {
      throw new Error([
        `${context.experimentPaths.generated} was generated with other generation commands than the experiment's:`,
        ...changed.map(key => `  ${key}: generated with ${JSON.stringify(marker[key] ?? null)}, ` +
          `now ${JSON.stringify(this[key] ?? null)}`),
        'Run jbr prepare -f to generate it again.',
      ].join('\n'));
    }
  }

  /**
   * Runs a generation command on the host, in the experiment's directory, with $GENERATED set to the generated
   * directory; fails if it fails. Its output goes to generated/logs/<label>.txt.
   */
  private async runCommand(context: ITaskContext, label: string, command: string): Promise<void> {
    const logFilePath = Path.join(context.experimentPaths.generated, 'logs', `${label}.txt`);
    const log = await fs.open(logFilePath, 'w');
    let code: number | null;
    let signal: NodeJS.Signals | null;
    try {
      [ code, signal ] = await new Promise((resolve, reject) => {
        const child = spawn('sh', [ '-c', command ], {
          cwd: context.cwd,
          env: { ...process.env, GENERATED: Path.resolve(context.experimentPaths.generated) },
          stdio: [ 'ignore', log, log ],
        });
        child.on('error', reject);
        child.on('close', (exitCode, exitSignal) => resolve([ exitCode, exitSignal ]));
      });
    } finally {
      await fs.close(log);
    }
    if (code !== 0) {
      throw new Error(`The ${label} command failed with ${signal ? `signal ${signal}` : `exit code ${code}`}, ` +
        `see ${logFilePath}`);
    }
  }

  /**
   * Checks that a data generation command wrote what the generator's later steps read: publishers.json and every
   * publisher's graph file. load-scripts skips a missing file, which would only show as an empty graph after the load.
   */
  private async checkPublishers(context: ITaskContext): Promise<void> {
    const benchmark = Path.join(context.experimentPaths.generated, 'benchmark');
    const path = Path.join(benchmark, 'publishers.json');
    if (!await fs.pathExists(path)) {
      throw new Error(`dataGenerationCommand did not write ${path}`);
    }
    const publishers: Record<string, { file?: string }> = await fs.readJson(path);
    const missing: string[] = [];
    for (const [ name, info ] of Object.entries(publishers)) {
      if (!info.file || !await fs.pathExists(Path.join(benchmark, 'data', info.file))) {
        missing.push(`${name} (${info.file ?? 'no file'})`);
      }
    }
    if (Object.keys(publishers).length === 0 || missing.length > 0) {
      throw new Error(`dataGenerationCommand wrote ${path}, but ` + (missing.length > 0 ?
        `not the graph files of ${missing.length} publishers under ${Path.join(benchmark, 'data')}: ` +
        `${missing.slice(0, 5).join(', ')}${missing.length > 5 ? ', ...' : ''}` :
        'without publishers'));
    }
  }

  /**
   * The overrides files, as the generator's arguments.
   */
  private overridesArgs(): string[] {
    return [ `${GENERATED}/overrides.yaml`, `${GENERATED}/jbr-overrides.yaml` ];
  }

  /**
   * A fedshop-discovery step ('<command> [options]') as a shell command in the generator image, with the overrides.
   */
  private generatorStep(step: string): string {
    const cli = `${CLI} ${this.overridesArgs().map(file => `--overrides ${file}`).join(' ')}`;
    const [ command, ...options ] = step.split(' ');
    return `${cli} ${command} ${this.fedshopConfig} ${options.join(' ')}`.trim();
  }

  /**
   * Run shell commands (fedshop-discovery steps, see generatorStep) in the generator image; fails if one fails.
   * Files they write are given to the user running jbr.
   */
  private async runGenerator(context: ITaskContext, label: string, commands: string[], network: string): Promise<void> {
    const generated = context.experimentPaths.generated;
    const owner = `${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0}`;
    const script = [
      'set -e',
      `trap 'chown -R ${owner} ${GENERATED}' EXIT`,
      ...commands,
    ].join('\n');
    const logFilePath = Path.join(generated, 'logs', `generator-${label}.txt`);
    await context.docker.containerCreator.remove(CONTAINERS.generator);
    const handler = await context.docker.containerCreator.start({
      containerName: CONTAINERS.generator,
      imageName: this.generatorImage,
      cmdArgs: [ 'sh', '-c', script ],
      env: [ `NODE_OPTIONS=--max-old-space-size=${GENERATOR_NODE_HEAP_MB}` ],
      hostConfig: { Binds: [ `${generated}:${GENERATED}` ], NetworkMode: network },
      logFilePath,
    });
    const { StatusCode } = await handler.container.wait();
    // join() only removes a container whose output hasn't ended yet, which after wait() it usually has
    await handler.close();
    if (StatusCode !== 0) {
      throw new Error(`Generator step '${label}' failed with exit code ${StatusCode}, see ${logFilePath}`);
    }
  }

  // ----- serving -----

  /**
   * Both Virtuoso containers, with their database in a volume. withLoad: the volume is new, and the
   * container loads its graphs and defines its services on first start (initdb.d). The resource
   * constraints only apply when serving: loading is not measured, and would only take longer.
   */
  private async startVirtuoso(context: ITaskContext, network: string, withLoad: boolean): Promise<DockerContainerHandler[]> {
    const benchmark = Path.join(context.experimentPaths.generated, 'benchmark');
    const handlers: DockerContainerHandler[] = [];
    const containers = [
      [ 'main', this.virtuosoBuffersMain, this.virtuosoResourcesMain, this.cpusDiscovered ],
      [ 'known', this.virtuosoBuffersKnown, this.virtuosoResourcesKnown, this.cpusKnown ],
    ] as const;
    for (const [ which, buffers, resources, cpus ] of containers) {
      const loadScript = Path.join(benchmark, 'virtuoso', which, 'load.sql');
      const reserved = reservedPorts(await fs.readFile(loadScript, 'utf8'));
      await context.docker.containerCreator.remove(CONTAINERS[which]);
      handlers.push(await context.docker.containerCreator.start({
        containerName: CONTAINERS[which],
        imageName: this.virtuosoImage,
        env: [
          ...VIRTUOSO_ENV,
          `VIRT_Parameters_NumberOfBuffers=${buffers}`,
          `VIRT_Parameters_MaxDirtyBuffers=${Math.round(buffers * 0.75)}`,
          `VIRT_Parameters_IriCacheSize=${this.virtuosoIriCacheSize}`,
          `VIRT_Parameters_ThreadsPerQuery=${this.virtuosoThreadsPerQuery}`,
        ],
        hostConfig: {
          Binds: [
            `${this.volumeName(context, which)}:/database`,
            ...withLoad ?
              [
                `${Path.join(benchmark, 'data')}:/usr/share/proj:ro`,
                `${loadScript}:/opt/virtuoso-opensource/initdb.d/load.sql:ro`,
              ] :
              [],
          ],
          NetworkMode: network,
          ...reserved ? { Sysctls: { 'net.ipv4.ip_local_reserved_ports': reserved }} : {},
          ...!withLoad && cpus ? { CpusetCpus: cpus } : {},
        },
        resourceConstraints: withLoad ? undefined : resources,
        logFilePath: withLoad ?
          Path.join(context.experimentPaths.generated, 'logs', `virtuoso-${which}-load.txt`) :
          Path.join(context.experimentPaths.output, 'logs', `virtuoso-${which}.txt`),
        statsFilePath: withLoad ? undefined : Path.join(context.experimentPaths.output, `stats-virtuoso-${which}.csv`),
      }));
    }
    return handlers;
  }

  private async startCss(context: ITaskContext, network: string, serving: IServingPlan): Promise<DockerContainerHandler> {
    const command = [ ...serving.css_command ];
    const level = command.indexOf('-l');
    if (level >= 0) {
      command[level + 1] = this.serverLogLevel;
    }
    await context.docker.containerCreator.remove(CONTAINERS.css);
    return await context.docker.containerCreator.start({
      containerName: CONTAINERS.css,
      imageName: this.generatorImage,
      cmdArgs: command,
      hostConfig: {
        Binds: [ `${Path.join(context.experimentPaths.generated, 'benchmark', 'web')}:${serving.web_dir}:ro` ],
        NetworkMode: network,
        // On the main Virtuoso container's cores: the discovered publishers' documents and services share a budget
        ...this.cpusDiscovered ? { CpusetCpus: this.cpusDiscovered } : {},
      },
      resourceConstraints: this.cssResources,
      logFilePath: Path.join(context.experimentPaths.output, 'logs', 'css.txt'),
      statsFilePath: Path.join(context.experimentPaths.output, 'stats-css.csv'),
    });
  }

  /**
   * The counting proxy, as the host of the base URL. It measures the other containers through the
   * host's cgroups, mounted read-only: the engine too, when its hook runs it in a Docker container.
   */
  private async startProxy(
    context: ITaskContext,
    network: string,
    serving: IServingPlan,
    measured: Record<'css' | 'main' | 'known', DockerContainerHandler> & { engine: ProcessHandler },
  ): Promise<DockerContainerHandler> {
    const map = serving.proxy_map;
    map.monitor.components = [
      { name: 'engine', cgroup: await this.engineCgroup(context, measured.engine) },
      { name: 'css', cgroup: await this.cgroupOf(measured.css) },
      { name: 'known_endpoints', cgroup: await this.cgroupOf(measured.known) },
      { name: 'discovered_endpoints', cgroup: await this.cgroupOf(measured.main) },
    ].filter(c => c.cgroup);
    const mapPath = Path.join(context.experimentPaths.generated, 'proxy-run.json');
    await fs.writeJson(mapPath, map, { spaces: 1 });
    await context.docker.containerCreator.remove(serving.proxy_host);
    return await context.docker.containerCreator.start({
      containerName: serving.proxy_host,
      imageName: this.generatorImage,
      cmdArgs: [ 'node', serving.proxy_script, `${GENERATED}/proxy-run.json`,
        ...this.proxyRequestLog ? [ '/output/proxy-requests.jsonl' ] : [] ],
      hostConfig: {
        Binds: [
          `${mapPath}:${GENERATED}/proxy-run.json:ro`,
          '/sys/fs/cgroup:/host/sys/fs/cgroup:ro',
          ...this.proxyRequestLog ? [ `${context.experimentPaths.output}:/output` ] : [],
        ],
        PortBindings: { [`${CONTROL_PORT}/tcp`]: [{ HostPort: `${this.proxyControlPort}` }]},
        NetworkMode: network,
        ...this.cpusOther ? { CpusetCpus: this.cpusOther } : {},
      },
      logFilePath: Path.join(context.experimentPaths.output, 'logs', 'proxy.txt'),
      statsFilePath: Path.join(context.experimentPaths.output, 'stats-proxy.csv'),
    });
  }

  /**
   * Keeps the engine on cpusOther, off the servers' cores. Its hook starts its container, so it is pinned once
   * it runs; its own CPU limit (the hook's resource constraints) still applies within these cores.
   */
  private async pinEngine(context: ITaskContext, handler: ProcessHandler): Promise<void> {
    if (!this.cpusOther) {
      return;
    }
    const container = (<Partial<DockerContainerHandler>> handler).container;
    if (!container) {
      throw new Error('cpusOther is set, but the engine hook does not run in a Docker container, so it can\'t be pinned');
    }
    await container.update({ CpusetCpus: this.cpusOther });
    const pinned = (await container.inspect()).HostConfig.CpusetCpus;
    if (pinned !== this.cpusOther) {
      throw new Error(`The engine container runs on cores '${pinned}', not on cpusOther '${this.cpusOther}'`);
    }
    context.logger.info(`Cores: discovered services and Solid server ${this.cpusDiscovered ?? 'any'}, ` +
      `known services ${this.cpusKnown ?? 'any'}, engine and proxy ${this.cpusOther}`);
  }

  /**
   * The engine's cgroup, when its hook runs it in a Docker container (as the SPARQL endpoint hooks do).
   */
  private async engineCgroup(context: ITaskContext, handler: ProcessHandler): Promise<string | undefined> {
    const container = (<Partial<DockerContainerHandler>> handler).container;
    if (!container) {
      context.logger.warn('The engine hook does not run in a Docker container: its CPU and memory are not measured');
      return undefined;
    }
    return await this.cgroupOf(<DockerContainerHandler> handler);
  }

  /**
   * A container's cgroup directory as the proxy sees it: the host's /sys/fs/cgroup is at /host/sys/fs/cgroup.
   */
  private async cgroupOf(handler: DockerContainerHandler): Promise<string> {
    const pid = (await handler.container.inspect()).State.Pid;
    const line = (await fs.readFile(`/proc/${pid}/cgroup`, 'utf8')).split('\n').find(l => l.startsWith('0::'));
    if (!line) {
      throw new Error(`No cgroup v2 entry for process ${pid}; CPU and memory per component need cgroup v2`);
    }
    return `/host/sys/fs/cgroup${line.slice(3)}`;
  }

  /**
   * Wait until the proxy reports the Solid server and both Virtuoso containers answering.
   */
  private async waitForHealth(context: ITaskContext): Promise<void> {
    const url = `http://localhost:${this.proxyControlPort}/health`;
    const start = Date.now();
    let last = '';
    while (Date.now() - start < this.readinessTimeout * 1000) {
      try {
        const response = await fetch(url);
        last = await response.text();
        if (response.ok) {
          return;
        }
      } catch (error: unknown) {
        last = (<Error> error).message;
      }
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
    throw new Error(`The servers were not ready after ${this.readinessTimeout} s: ${last}`);
  }

  /**
   * Checks that the IRI and IRI prefix caches of both running Virtuoso containers hold every IRI and prefix of their
   * data, so that they never evict: evicting from them under concurrent queries corrupts IRIs in answers (another
   * IRI's prefix, or other memory, in front of the local name) until Virtuoso restarts, which loses rows without an
   * error (found 2026-11-30, in 7.2.13 and 7.2.17). Fails, naming the parameter to raise, when the data has grown
   * past them. The cache size is read from the database's virtuoso.ini, which is what Virtuoso runs with.
   */
  private async checkIriCaches(context: ITaskContext): Promise<void> {
    const tooSmall: string[] = [];
    let needed = 0;
    for (const which of [ 'main', 'known' ] as const) {
      const container = CONTAINERS[which];
      let counts = '';
      // The SQL port can take a moment longer than the HTTP services to accept connections
      for (let attempt = 0; attempt < 30; attempt++) {
        counts = await this.execIn(container, [
          'isql', '1111', 'dba', 'dba',
          `exec=select 'IRIS', count(*) from DB.DBA.RDF_IRI; select 'PREFIXES', count(*) from DB.DBA.RDF_PREFIX;`,
        ]);
        if (!counts.includes('Connect failed')) {
          break;
        }
        await new Promise(resolve => setTimeout(resolve, 2000));
      }
      const iris = Number(/^IRIS\s+(\d+)\s*$/mu.exec(counts)?.[1]);
      const prefixes = Number(/^PREFIXES\s+(\d+)\s*$/mu.exec(counts)?.[1]);
      if (!Number.isFinite(iris) || !Number.isFinite(prefixes)) {
        throw new Error(`Could not count the IRIs and IRI prefixes of ${container}: ${counts}`);
      }
      const ini = await this.execIn(container, [ 'cat', '/database/virtuoso.ini' ]);
      const configured = Number(/^\s*IriCacheSize\s*=\s*(\d+)/mu.exec(ini)?.[1] ?? 0);
      const buffers = Number(/^\s*NumberOfBuffers\s*=\s*(\d+)/mu.exec(ini)?.[1] ?? 0);
      const threadsPerQuery = Number(/^\s*ThreadsPerQuery\s*=\s*(\d+)/mu.exec(ini)?.[1] ?? 0);
      if (threadsPerQuery !== this.virtuosoThreadsPerQuery) {
        throw new Error(`The ${which} database runs with ThreadsPerQuery ${threadsPerQuery || 'unset'}, not ` +
          `virtuosoThreadsPerQuery (${this.virtuosoThreadsPerQuery})`);
      }
      // Virtuoso's own default below 101 (rdf_core.c)
      const size = configured > 100 ? configured : Math.min(500_000, Math.floor(buffers / 2));
      const prefixSize = Math.floor(size / 10);
      if (configured !== this.virtuosoIriCacheSize) {
        context.logger.warn(`virtuosoIriCacheSize is ${this.virtuosoIriCacheSize}, but the ${which} database was ` +
          `created with IriCacheSize ${configured || 'unset'}: it takes effect with jbr prepare -f`);
      }
      const holds = iriCacheHolds(iris, size) && iriCacheHolds(prefixes, prefixSize);
      context.logger.info(`Virtuoso ${which}: ${iris} IRIs and ${prefixes} IRI prefixes; IriCacheSize ${size} ` +
        `(prefix cache ${prefixSize}): ${holds ? 'holds them' : 'TOO SMALL'}`);
      if (!holds) {
        tooSmall.push(`  ${container}: ${iris} IRIs and ${prefixes} IRI prefixes, for an IRI cache of ${size} and ` +
          `a prefix cache of ${prefixSize}`);
        needed = Math.max(needed, minimalIriCacheSize(iris, prefixes));
      }
    }
    if (tooSmall.length > 0) {
      const suggested = Math.ceil(2 * needed / 1_000_000) * 1_000_000;
      throw new Error([
        '',
        '!!! The benchmark\'s data has become too big for Virtuoso\'s IRI caches !!!',
        ...tooSmall,
        'Under concurrent queries, Virtuoso corrupts IRIs in its answers when it evicts from these caches, which loses ' +
        'rows without an error.',
        this.virtuosoIriCacheSize >= needed ?
          `"virtuosoIriCacheSize" (${this.virtuosoIriCacheSize}) is large enough, but the databases were created ` +
          'with a smaller value: run jbr prepare -f, as the setting is written into the databases when they are created.' :
          `Increase "virtuosoIriCacheSize" (now ${this.virtuosoIriCacheSize}) to at least ${needed}, for example ` +
          `${suggested}, in jbr-experiment.json, or in jbr-experiment.json.template for an experiment with ` +
          'combinations, and run jbr prepare -f: the setting is written into the databases when they are created.',
        '',
      ].join('\n'));
    }
  }

  /**
   * Runs a command in a running container and returns its output (stdout and stderr).
   */
  private async execIn(container: string, command: string[]): Promise<string> {
    const exec = await this.dockerode.getContainer(container)
      .exec({ Cmd: command, AttachStdout: true, AttachStderr: true });
    const stream = await exec.start({ hijack: true, stdin: false });
    const output = new PassThrough();
    const chunks: Buffer[] = [];
    output.on('data', (chunk: Buffer) => chunks.push(chunk));
    this.dockerode.modem.demuxStream(stream, output, output);
    await new Promise<void>((resolve, reject) => {
      stream.on('end', () => resolve());
      stream.on('error', reject);
    });
    return Buffer.concat(chunks).toString('utf8');
  }

  // ----- the database of every run -----

  /**
   * Virtuoso indexes the literals of a loaded database in the background: its scheduler runs
   * VT_INC_INDEX_DB_DBA_RDF_OBJ every minute, and the first run after a load spends about two minutes of CPU on the
   * whole backlog (found 2026-12-03: a 138 MB transaction log in the first run, which the next start had to roll
   * forward before it accepted connections). Done here, once, the loaded database is complete: no run pays for it
   * during its measurements or leaves it behind in the log. The databases never checkpoint on their own
   * (CheckpointInterval 0), so this checkpoints.
   */
  private async finishIndexing(context: ITaskContext): Promise<void> {
    for (const which of [ 'main', 'known' ] as const) {
      context.logger.info(`Finishing the background text indexing of the ${which} database`);
      const output = await this.execIn(CONTAINERS[which], [
        'isql', '1111', 'dba', 'dba', 'exec=DB.DBA.VT_INC_INDEX_DB_DBA_RDF_OBJ(); checkpoint;',
      ]);
      if (/\*\*\* Error/u.test(output)) {
        throw new Error(`Could not finish the text indexing of ${CONTAINERS[which]}: ${output}`);
      }
    }
  }

  /**
   * The serving database of a run: a fresh copy of the pristine one made when loading, so that no run starts from
   * what another run changed (the free-text index, the transaction log, anything a query wrote).
   */
  private async restoreDatabase(context: ITaskContext, which: string): Promise<void> {
    const pristine = this.pristineVolumeName(context, which);
    if (!await this.dockerode.getVolume(pristine).inspect().then(() => true, () => false)) {
      throw new Error(`The pristine ${which} database (volume ${pristine}) does not exist: this data was prepared by an ` +
        'older version of the package, so prepare it again (jbr prepare -f)');
    }
    context.logger.info(`Restoring the ${which} database from its pristine copy`);
    await this.copyVolume(pristine, this.volumeName(context, which));
    // Virtuoso's image writes the VIRT_ settings into virtuoso.ini only when it creates a database, so a setting
    // that may differ from when the data was loaded is written into the serving copy here
    await this.runInVolume(this.volumeName(context, which), [ 'sed', '-i',
      `s/^ThreadsPerQuery[ \t]*=.*/ThreadsPerQuery          = ${this.virtuosoThreadsPerQuery}/`, '/to/virtuoso.ini' ]);
  }

  /** Replaces the contents of the volume `to` (created if needed) by those of the volume `from`. */
  private async copyVolume(from: string, to: string): Promise<void> {
    await this.dockerode.getVolume(to).remove().catch(() => {
      // The volume does not exist
    });
    await this.dockerode.createVolume({ Name: to });
    await this.runInVolume(to, [ 'cp', '-a', '/from/.', '/to/' ], from);
  }

  /** Runs a command in the Virtuoso image with the volume `to` at /to, and `from` (read-only) at /from if given. */
  private async runInVolume(to: string, command: string[], from?: string): Promise<void> {
    const container = await this.dockerode.createContainer({
      Image: this.virtuosoImage,
      Entrypoint: command,
      HostConfig: { Binds: [ ...from ? [ `${from}:/from:ro` ] : [], `${to}:/to` ]},
    });
    try {
      await container.start();
      const { StatusCode: status } = await container.wait();
      if (status !== 0) {
        throw new Error(`${command.join(' ')} on volume ${to} failed with exit code ${status}`);
      }
    } finally {
      await container.remove({ force: true }).catch(() => {
        // Already removed
      });
    }
  }

  // ----- names -----

  private networkName(context: ITaskContext): string {
    return context.docker.imageBuilder.getImageName(context, 'fedshop-network');
  }

  /**
   * One database volume per generated directory, so combinations that share it share the database.
   */
  private volumeName(context: ITaskContext, which: string): string {
    const hash = createHash('sha1').update(Path.resolve(context.experimentPaths.generated)).digest('hex').slice(0, 10);
    return `fedshop-discovery-${hash}-${which}`;
  }

  /** The database as loaded, which every run starts from a copy of. */
  private pristineVolumeName(context: ITaskContext, which: string): string {
    return `${this.volumeName(context, which)}-pristine`;
  }

  private markerPath(context: ITaskContext): string {
    return Path.join(context.experimentPaths.generated, 'fedshop-discovery.json');
  }
}

/**
 * serving.json, written by the generator's serving-plan step: how to serve the benchmark. Paths are
 * as seen inside the generator image.
 */
interface IServingPlan {
  base_url: string;
  /** The proxy's container name: the host of base_url. */
  proxy_host: string;
  /** The Solid server's command line. */
  css_command: string[];
  web_dir: string;
  proxy_script: string;
  /** The proxy's map, without the components it measures (the experiment adds them). */
  proxy_map: Record<string, any> & { monitor: { components: { name: string; cgroup?: string }[] } };
}

function groupByTemplate(instances: IQueryInstance[]): Record<string, string[]> {
  const sets: Record<string, string[]> = {};
  for (const instance of instances) {
    (sets[instance.name] ||= [])[Number(instance.id)] = instance.query;
  }
  return sets;
}

export interface IExperimentFedShopDiscoveryArgs {
  /**
   * The generator image (experiments/bsbm/discovery/docker/Dockerfile-generator in FedShop), preferably
   * by digest. It also runs the Solid server and the proxy.
   */
  generatorImage: string;
  /**
   * The Virtuoso image of both query service containers, preferably by digest.
   */
  virtuosoImage: string;
  /**
   * The FedShop config inside the generator image, relative to the repository.
   */
  fedshopConfig: string;
  /**
   * The benchmark's parameters: a YAML file with keys of the config's discovery section.
   */
  configOverrides: string;
  /**
   * A shell command that writes the benchmark's data instead of the generator's catalog, members and publish steps:
   * $GENERATED/benchmark/publishers.json and every publisher's graph file (data/, at publishers.json's `file`), as
   * publish writes them. It runs on the host, in the experiment's directory, with $GENERATED set to the generated
   * directory; its output goes to generated/logs/data-generation.txt. Absent: the generator's own steps.
   */
  dataGenerationCommand?: string;
  /**
   * A shell command that writes the workload instead of the generator's build-workload step:
   * $GENERATED/benchmark/workload/q<NN>/instance_<i>/ with the queries and their reference answers (see FORMS), and
   * optionally seeds.txt, extra sources of the instance. It runs on the host as dataGenerationCommand does, while
   * Virtuoso loads, which it cannot reach; its output goes to generated/logs/workload-generation.txt. Absent: the
   * generator's own step.
   */
  workloadGenerationCommand?: string;
  /**
   * Which form of the queries to run: 'service' (SERVICE clauses name the known endpoints), 'plain' (no SERVICE
   * clauses; the known endpoints are given as sources), 'federation' (the plain query with every endpoint as its
   * sources and no documents, for federation engines such as FedX), 'federation-reached' (as federation, with only
   * the endpoints of the publishers reachedPublishers lists for the instance) or 'federation-reached-documents' (as
   * federation-reached, plus the documents that list names for the instance).
   */
  queryForm: string;
  /**
   * Whether every query's context maps each SPARQL endpoint among its sources to its publisher's storage
   * (Comunica's sourceNamespaces), so the engine accesses that publisher only through its endpoint and
   * never traverses its documents. Only the plain form has endpoints among its sources.
   * @default {true}
   */
  sourceNamespaces?: boolean;
  /**
   * A JSON file, relative to the experiment's directory, that lists per instance the publishers whose endpoints are
   * its sources in the federation-reached form: {"from": "<where the list came from>", "instances": {"q01#0":
   * {"query": "<SHA-256 of plain.sparql>", "publishers": ["<name in publishers.json>", ...], "documents": ["<URL>",
   * ...]}}}; documents (optional) are the extra sources of the federation-reached-documents form, documents of
   * publishers without an endpoint. Absent: prepare does not write those forms, and they cannot be run; a list
   * without documents leaves out the federation-reached-documents form. prepare fails when an instance has no entry,
   * its hash differs, a publisher is unknown or has no endpoint, or a document is not of a publisher without one.
   */
  reachedPublishers?: string;
  /**
   * The instances of every template to run, by number (for example [0] for one query per template);
   * empty or absent runs all.
   */
  queryInstances?: number[];
  /**
   * The engine's SPARQL endpoint, as reached from the host.
   */
  endpointUrl: string;
  /**
   * Host port of the proxy's control API.
   */
  proxyControlPort: number;
  /**
   * Whether the proxy writes every request to output/proxy-requests.jsonl.
   */
  proxyRequestLog: boolean;
  /**
   * Log level of the Solid server.
   */
  serverLogLevel: string;
  /**
   * Virtuoso NumberOfBuffers of the main container (every graph, the discovered services).
   */
  virtuosoBuffersMain: number;
  /**
   * Virtuoso NumberOfBuffers of the known container (the known publishers' graphs and services).
   */
  virtuosoBuffersKnown: number;
  /**
   * Virtuoso IriCacheSize of both containers: its IRI cache holds this many IRIs, its IRI prefix cache a tenth.
   * Both have to hold every IRI and prefix of the data, as evicting from them under concurrent queries corrupts IRIs
   * in answers (since 2026-11-30); prepare and run check that they do. Takes effect when the databases are created
   * (jbr prepare -f).
   * @default {10000000}
   */
  virtuosoIriCacheSize?: number;
  /**
   * Virtuoso ThreadsPerQuery of both containers: the threads one query may use. Written into the serving databases
   * at every run, so it needs no jbr prepare -f. With the image's 4, the main container (2 cores) intermittently got
   * stuck under the claim filter's concurrent requests, burning 3-20x the CPU for the same answers (2026-12-18).
   * @default {1}
   */
  virtuosoThreadsPerQuery?: number;
  /**
   * CPU and memory limits of the main Virtuoso container (the discovered services) while serving;
   * absent is unlimited.
   */
  virtuosoResourcesMain?: DockerResourceConstraints;
  /**
   * CPU and memory limits of the known Virtuoso container (the known services) while serving; absent
   * is unlimited.
   */
  virtuosoResourcesKnown?: DockerResourceConstraints;
  /**
   * CPU and memory limits of the Solid server; absent is unlimited.
   */
  cssResources?: DockerResourceConstraints;
  /**
   * Cores (Docker's cpuset syntax, e.g. "0-1") that the main Virtuoso container (the discovered services) and the
   * Solid server share while serving: one budget for everything the discovered publishers serve. Absent is any core.
   */
  cpusDiscovered?: string;
  /**
   * Cores of the known Virtuoso container (the known services) while serving. Absent is any core.
   */
  cpusKnown?: string;
  /**
   * Cores of the engine and the proxy, so they never run on the servers' cores. Absent is any core.
   */
  cpusOther?: string;
  /**
   * Seconds to wait for the servers to answer before running queries.
   */
  readinessTimeout: number;
  queryRunnerReplication: number;
  queryRunnerWarmupRounds: number;
  queryRunnerRequestDelay: number;
  queryRunnerEndpointAvailabilityCheckTimeout: number;
  /**
   * Extra parameters sent with every query.
   * @range {json}
   */
  queryRunnerUrlParams: Record<string, any>;
  /**
   * Client-side timeout per query in milliseconds.
   */
  queryTimeoutFallback?: number;
  /**
   * The engine under test, as a SPARQL endpoint.
   */
  hookSparqlEndpoint: Hook;
}
