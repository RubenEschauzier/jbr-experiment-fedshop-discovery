import { createHash } from 'node:crypto';
import * as Path from 'node:path';
import { parse } from 'csv-parse/sync';
import * as fs from 'fs-extra';

/**
 * The query forms, and the files of an instance that hold each form's query and reference answer.
 * - service (injected.sparql): the query's SERVICE clauses name the known endpoints; the sources
 *   are the seed documents, the documents of the query's own IRIs and those of the instance's seeds.txt.
 * - plain (plain.sparql): no SERVICE clauses; the sources are the seed documents and the known
 *   endpoints, so the engine selects sources itself.
 * - federation (plain.sparql): the plain query, with every publisher's endpoint as its sources (known or not) and no
 *   documents: the federation is given up front, as a federation engine such as FedX expects. Data of publishers
 *   without an endpoint is out of its reach, so its answers can be incomplete.
 * - federation-reached (plain.sparql): as federation, but the sources are only the endpoints of the publishers a
 *   reached-publishers list (IReachedPublishers) names for the instance, such as those link traversal reached for it:
 *   a federation engine given exactly the endpoints it needs, its best case. Written only when such a list is given.
 * - federation-reached-documents (plain.sparql): as federation-reached, plus the documents of publishers without an
 *   endpoint that the list names for the instance (its documents), such as those link traversal fetched for it: the
 *   data federation-reached cannot reach (in FedShop the taxonomy and the reviewers). Written only when the list
 *   has documents.
 */
export const FORMS: Record<string, { query: string; reference: string }> = {
  service: { query: 'injected.sparql', reference: 'results.csv' },
  plain: { query: 'plain.sparql', reference: 'plain-results.csv' },
  federation: { query: 'plain.sparql', reference: 'plain-results.csv' },
  'federation-reached': { query: 'plain.sparql', reference: 'plain-results.csv' },
  'federation-reached-documents': { query: 'plain.sparql', reference: 'plain-results.csv' },
};

/**
 * The forms that need a reached-publishers list (IReachedPublishers).
 */
export const FORMS_WITH_REACHED = new Set([ 'federation-reached', 'federation-reached-documents' ]);

/**
 * The forms that also need the documents of a reached-publishers list (IReachedPublishers).
 */
export const FORMS_WITH_DOCUMENTS = new Set([ 'federation-reached-documents' ]);

/**
 * Whether a reached-publishers list has documents: true if every instance has them, false if none has; fails if
 * only some have.
 */
export function hasReachedDocuments(reached: IReachedPublishers): boolean {
  const entries = Object.entries(reached.instances);
  const without = entries.filter(([ , entry ]) => !Array.isArray(entry.documents)).map(([ key ]) => key);
  if (without.length > 0 && without.length < entries.length) {
    throw new Error(`The reached-publishers list (from ${reached.from}) has documents for some instances, ` +
      `but not for ${without.join(', ')}`);
  }
  return entries.length > 0 && without.length === 0;
}

/**
 * The publishers whose endpoints are the sources of each instance in the federation-reached form.
 */
export interface IReachedPublishers {
  /** Where the list came from, such as the run and the combination. */
  from: string;
  /** Per instance, keyed <template>#<instance> (such as q01#0). */
  instances: Record<string, {
    /** The SHA-256 (hex) of the instance's plain.sparql the list was made for. */
    query: string;
    /** Publisher names, as publishers.json names them. */
    publishers: string[];
    /**
     * URLs of documents of publishers without an endpoint, the extra sources of the federation-reached-documents
     * form. Absent in lists without documents (made before 0.8.0, or without the run's request log).
     */
    documents?: string[];
  }>;
}

/**
 * The SHA-256 of a query text, in hex, as IReachedPublishers records it.
 */
export function queryHash(query: string): string {
  return createHash('sha256').update(query).digest('hex');
}

/**
 * An instance's extra seeds, besides the documents of its query's IRIs: one IRI per line (such as the storage roots
 * a generated workload starts from). FedShop's own workload has none.
 */
export const SEEDS_FILE = 'seeds.txt';

/**
 * The context key of Comunica's link traversal that maps a source to the namespaces (URL prefixes) it
 * serves: the engine reaches a document under such a namespace through that source, without fetching it.
 */
export const SOURCE_NAMESPACES = '@comunica/bus-rdf-resolve-hypermedia-links:sourceNamespaces';

/**
 * One query instance as the runner executes it.
 */
export interface IQueryInstance {
  /** Template, such as q07. */
  name: string;
  /** Instance number within its template. */
  id: string;
  /** The query text. */
  query: string;
  /** The Comunica context sent with the query: its sources. */
  context: Record<string, any>;
  /** Publishers the proxy counts as known for this query: those of its known endpoints. */
  known?: string[];
  /** The reference answer, relative to the generated directory. */
  reference: string;
}

/**
 * One query instance as generated/queries/<form>.json holds it: its query file instead of its text,
 * relative to the generated directory, so that the query is read in its own file.
 */
type IQueryInstanceEntry = Omit<IQueryInstance, 'query'> & { queryFile: string };

/**
 * A reference answer: its variables, and its rows as rowKey strings.
 */
export interface IReference {
  variables: string[];
  rows: Set<string>;
}

/**
 * A publisher, as publishers.json describes it (the fields used here).
 */
interface IPublisher {
  known: boolean;
  endpoint?: string;
  /** The publisher's storage: the prefix of all its documents. */
  storage: string;
}

/**
 * The query instances of one form (see FORMS), written by prepare to generated/queries/<form>.json with
 * their query files (queryFile) instead of their text.
 *
 * With sourceNamespaces, the context of every query maps each SPARQL endpoint among its sources to its
 * publisher's storage (SOURCE_NAMESPACES), so the engine accesses that publisher only through its
 * endpoint and never traverses its documents.
 *
 * The federation-reached form needs reached: it fails when an instance has no entry, when an entry was made for
 * another query text (its hash differs), or when it names a publisher that is unknown or has no endpoint.
 */
export async function writeQueryInstances(
  generated: string,
  form: string,
  sourceNamespaces: boolean,
  reached?: IReachedPublishers,
): Promise<IQueryInstance[]> {
  if (FORMS_WITH_REACHED.has(form) && !reached) {
    throw new Error(`The ${form} form needs a reached-publishers list (the reachedPublishers option)`);
  }
  const files = FORMS[form];
  const benchmark = Path.join(generated, 'benchmark');
  const serving = await fs.readJson(Path.join(benchmark, 'serving.json'));
  const base: string = serving.base_url;
  const publishers: Record<string, IPublisher> = await fs.readJson(Path.join(benchmark, 'publishers.json'));
  const byEndpoint = new Map(Object.entries(publishers)
    .filter(([ , p ]) => p.endpoint)
    .map(([ name, p ]) => [ p.endpoint!, name ]));
  const knownEndpoints = Object.values(publishers)
    .filter(p => p.known && p.endpoint)
    .map(p => ({ type: 'sparql', value: p.endpoint! }));
  const allEndpoints = Object.values(publishers)
    .filter(p => p.endpoint)
    .map(p => ({ type: 'sparql', value: p.endpoint! }));
  const namespaces = Object.fromEntries(knownEndpoints.map(({ value }) =>
    [ value, [ publishers[byEndpoint.get(value)!].storage ]]));

  const entries: IQueryInstanceEntry[] = [];
  const workload = Path.join(benchmark, 'workload');
  for (const template of (await fs.readdir(workload)).filter(d => /^q\d+$/u.test(d)).sort()) {
    const dirs = (await fs.readdir(Path.join(workload, template)))
      .filter(d => d.startsWith('instance_'))
      .sort((a, b) => Number(a.split('_')[1]) - Number(b.split('_')[1]));
    for (const dir of dirs) {
      const instanceDir = Path.join(workload, template, dir);
      const query = await fs.readFile(Path.join(instanceDir, files.query), 'utf8');
      const services = [ ...query.matchAll(/SERVICE\s*<([^>]+)>/giu) ].map(m => m[1]);
      const seeds = [ ...new Set([ ...query.matchAll(/<([^>]+)>/gu) ]
        .map(m => m[1])
        .filter(iri => iri.startsWith(base))
        .map(iri => iri.split('#')[0])) ];
      for (const seed of await readSeedsFile(Path.join(instanceDir, SEEDS_FILE))) {
        if (!seeds.includes(seed)) {
          seeds.push(seed);
        }
      }
      const id = dir.split('_')[1];
      let context: Record<string, any>;
      if (form === 'federation') {
        context = { sources: allEndpoints, lenient: true };
      } else if (form === 'federation-reached') {
        context = { sources: reachedEndpoints(reached!, `${template}#${id}`, query, publishers), lenient: true };
      } else if (form === 'federation-reached-documents') {
        context = {
          sources: [
            ...reachedEndpoints(reached!, `${template}#${id}`, query, publishers),
            ...reachedDocuments(reached!, `${template}#${id}`, publishers),
          ],
          lenient: true,
        };
      } else {
        context = {
          sources: [ ...seeds, ...form === 'plain' ? knownEndpoints : [] ],
          lenient: true,
          ...sourceNamespaces && form === 'plain' ? { [SOURCE_NAMESPACES]: namespaces } : {},
        };
      }
      entries.push({
        name: template,
        id,
        queryFile: Path.relative(generated, Path.join(instanceDir, files.query)),
        context,
        // The proxy counts the same publishers as known in the plain and the federation forms, so that their known
        // and discovered requests compare
        known: [ ...new Set((form === 'service' ? services : knownEndpoints.map(e => e.value))
          .map(e => byEndpoint.get(e))
          .filter((n): n is string => Boolean(n))) ].sort(),
        reference: Path.relative(generated, Path.join(instanceDir, files.reference)),
      });
    }
  }
  await fs.ensureDir(Path.join(generated, 'queries'));
  await fs.writeJson(Path.join(generated, 'queries', `${form}.json`), entries, { spaces: 1 });
  return await readQueryInstances(generated, form);
}

/**
 * The SPARQL endpoints of the publishers a reached-publishers list names for one instance, in the list's order.
 * Fails when the instance has no entry, when the entry's query hash is not that of the given query, or when a
 * publisher is unknown or has no endpoint.
 */
export function reachedEndpoints(
  reached: IReachedPublishers,
  key: string,
  query: string,
  publishers: Record<string, IPublisher>,
): { type: string; value: string }[] {
  const entry = reached.instances[key];
  if (!entry) {
    throw new Error(`The reached-publishers list (from ${reached.from}) has no entry for ${key}`);
  }
  if (entry.query !== queryHash(query)) {
    throw new Error(`The reached-publishers list (from ${reached.from}) was made for another query of ${key} ` +
      `than generated/ holds (its SHA-256 differs): was the benchmark generated again?`);
  }
  return [ ...new Set(entry.publishers) ].map(name => {
    const publisher = publishers[name];
    if (!publisher) {
      throw new Error(`The reached-publishers list names an unknown publisher for ${key}: ${name}`);
    }
    if (!publisher.endpoint) {
      throw new Error(`The reached-publishers list names a publisher without an endpoint for ${key}: ${name}`);
    }
    return { type: 'sparql', value: publisher.endpoint };
  });
}

/**
 * The documents a reached-publishers list names for one instance, in the list's order. Fails when the entry has no
 * documents, or when a document is not under the storage of a publisher without an endpoint (such a publisher's data
 * is reached through its endpoint). Call after reachedEndpoints, which checks the entry and its query hash.
 */
export function reachedDocuments(
  reached: IReachedPublishers,
  key: string,
  publishers: Record<string, IPublisher>,
): string[] {
  const documents = reached.instances[key].documents;
  if (!Array.isArray(documents)) {
    throw new Error(`The reached-publishers list (from ${reached.from}) has no documents for ${key}: make it from ` +
      `a run with the request log (fedshop-discovery-reached-publishers --requests)`);
  }
  return [ ...new Set(documents) ].map(url => {
    const name = decodeURIComponent(new URL(url).pathname.split('/').find(Boolean) ?? '');
    const publisher = publishers[name];
    if (!publisher || !url.startsWith(publisher.storage)) {
      throw new Error(`The reached-publishers list names a document of no publisher for ${key}: ${url}`);
    }
    if (publisher.endpoint) {
      throw new Error(`The reached-publishers list names a document of ${name}, which has an endpoint, for ${key}: ` +
        url);
    }
    return url;
  });
}

/**
 * The IRIs of a seeds file (SEEDS_FILE), without empty lines and #-comments; none if it doesn't exist.
 */
export async function readSeedsFile(path: string): Promise<string[]> {
  if (!await fs.pathExists(path)) {
    return [];
  }
  return (await fs.readFile(path, 'utf8')).split('\n')
    .map(line => line.trim())
    .filter(line => line && !line.startsWith('#'));
}

export async function readQueryInstances(generated: string, form: string): Promise<IQueryInstance[]> {
  if (!await fs.pathExists(Path.join(generated, 'queries', `${form}.json`))) {
    throw new Error(`generated/queries/${form}.json does not exist: prepare writes the ${[ ...FORMS_WITH_REACHED ]
      .join(' and ')} forms only with reachedPublishers, and the ${[ ...FORMS_WITH_DOCUMENTS ].join(' and ')} form ` +
      'only when that list has documents');
  }
  const entries: IQueryInstanceEntry[] = await fs.readJson(Path.join(generated, 'queries', `${form}.json`));
  return await Promise.all(entries.map(async({ queryFile, ...entry }) => ({
    ...entry,
    query: await fs.readFile(Path.join(generated, queryFile), 'utf8'),
  })));
}

/**
 * An instance's reference answer, its rows normalized as engine answers are.
 */
export async function readReference(generated: string, instance: IQueryInstance): Promise<IReference> {
  const records: string[][] = parse(await fs.readFile(Path.join(generated, instance.reference), 'utf8'), {
    relax_column_count: true,
  });
  const [ variables = [], ...rows ] = records;
  return { variables, rows: new Set(rows.map(row => rowKey(row))) };
}

/**
 * A row as a set member: normalized values, in the reference's variable order.
 */
export function rowKey(values: string[]): string {
  return JSON.stringify(values.map(value => normalize(value)));
}

/**
 * Values compare as written, except numbers, which Virtuoso's CSV and the engine may write
 * differently (8037.050 and 8037.05).
 */
export function normalize(value: string): string {
  const v = value.trim();
  if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/u.test(v)) {
    let [ int, frac = '' ] = v.replace(/^\+/u, '').split('.');
    const negative = int.startsWith('-');
    int = int.replace(/^-/u, '').replace(/^0+(?=\d)/u, '') || '0';
    frac = frac.replace(/0+$/u, '');
    const out = frac ? `${int}.${frac}` : int;
    return negative && out !== '0' ? `-${out}` : out;
  }
  if (/^[+-]?(?:\d+\.?\d*|\.\d+)[eE][+-]?\d+$/u.test(v)) {
    return String(Number(v));
  }
  return v;
}
