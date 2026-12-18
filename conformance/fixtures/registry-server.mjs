#!/usr/bin/env node
// A reference registry server for the HTTP registry profile (SPEC.md §9.6.1). It serves a
// directory in the DirectoryRegistry layout, <root>/<kind>/<registry>/<name>/<version>/,
// so any stub registry directory doubles as a remote one:
//
//   node conformance/fixtures/registry-server.mjs registry          # the repository's examples
//   node conformance/fixtures/registry-server.mjs conformance/registry/parts
//
// No dependencies, so every language's tests can spawn it (it copies parts' catalogue metadata into the
// index only when the `yaml` package happens to be installed). It listens on 127.0.0.1 on a free
// port (or $PORT) and prints `ready <base url>` on stdout.
//
//   GET /<kind>/<registry>/<name>/index.json      the part's versions; a static index.json file
//                                                 in the part's directory is served as it is
//   GET /<kind>/<registry>/<name>/<version>/<path> one file of one version
//   GET /_received                                what the server was sent: [{ path, auth }]
//
// With $REGISTRY_TOKEN set, every part request must carry `Authorization: Bearer $REGISTRY_TOKEN`.
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';

const ROOT = resolve(process.argv[2] ?? '.');
const TOKEN = process.env.REGISTRY_TOKEN;
const received = [];

const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const inside = (root, target) => {
  const rel = relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !rel.startsWith(sep));
};

/** Every regular file under `dir`, keyed by POSIX relative path. */
async function walk(dir, prefix = '', files = new Map()) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) await walk(full, `${prefix}${entry.name}/`, files);
    else if (entry.isFile()) files.set(`${prefix}${entry.name}`, await readFile(full));
  }
  return files;
}

/** The content hash of a directory (SPEC.md §9.7). */
function treeIntegrity(files) {
  const paths = [...files.keys()].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  return `sha256-${sha256(paths.map((p) => `${sha256(files.get(p))}  ${p}\n`).join(''))}`;
}

const MANIFESTS = ['config.yaml', 'crew.yaml', 'extension.yaml', 'pattern.yaml'];
const yaml = await import('yaml').catch(() => undefined);

/**
 * A version's catalogue metadata (SPEC.md §3.1.3), copied from its manifest as a registry does at
 * publish time, with a `file:` icon written as its path inside the version. Undefined without one.
 */
function metadataOf(files) {
  const manifest = MANIFESTS.map((name) => files.get(name)).find(Boolean);
  if (!manifest || !yaml) return undefined;
  let doc;
  try {
    doc = yaml.parse(manifest.toString('utf8'));
  } catch {
    return undefined;
  }
  const metadata = doc?.metadata;
  if (typeof metadata !== 'object' || metadata === null || Array.isArray(metadata)) return undefined;
  if (typeof metadata.icon === 'string' && metadata.icon.startsWith('file:')) {
    const path = metadata.icon.slice('file:'.length).replace(/^\.\//, '');
    return files.has(path) ? { ...metadata, icon: path } : (({ icon: _icon, ...rest }) => rest)(metadata);
  }
  return metadata;
}

async function index(partDir) {
  const versions = {};
  for (const entry of await readdir(partDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const files = await walk(join(partDir, entry.name));
    const metadata = metadataOf(files);
    versions[entry.name] = { type: 'tree', integrity: treeIntegrity(files), files: [...files.keys()].sort(), ...(metadata ? { metadata } : {}) };
  }
  return { versions };
}

/** Map a request path onto the root, refusing anything that leaves it. */
async function localPath(segments) {
  const target = join(ROOT, ...segments);
  if (!inside(ROOT, target)) return undefined;
  try {
    const real = await realpath(target);
    return inside(await realpath(ROOT), real) ? real : undefined;
  } catch {
    return undefined;
  }
}

const server = createServer(async (request, response) => {
  const send = (status, body, type = 'application/json') => {
    response.writeHead(status, { 'Content-Type': type });
    response.end(body);
  };
  const url = new URL(request.url ?? '/', 'http://registry');
  const auth = request.headers.authorization ?? null;
  if (request.method !== 'GET') return send(405, '{"error":"method not allowed"}');
  if (url.pathname === '/_received') return send(200, JSON.stringify(received));
  received.push({ path: url.pathname, auth });
  if (TOKEN !== undefined && auth !== `Bearer ${TOKEN}`) return send(401, '{"error":"unauthorized"}');

  let segments;
  try {
    segments = url.pathname.split('/').slice(1).map(decodeURIComponent);
  } catch {
    return send(400, '{"error":"bad path"}');
  }
  if (segments.length < 4 || segments.some((s) => s === '' || s === '.' || s === '..' || s.includes('/'))) {
    return send(404, '{"error":"not found"}');
  }
  if (segments.length === 4 && segments[3] === 'index.json') {
    const partDir = await localPath(segments.slice(0, 3));
    if (!partDir) return send(404, '{"error":"not found"}');
    const staticIndex = join(partDir, 'index.json');
    try {
      if ((await lstat(staticIndex)).isFile()) return send(200, await readFile(staticIndex));
    } catch {
      // no static index: list the version directories
    }
    return send(200, JSON.stringify(await index(partDir)));
  }
  const file = await localPath(segments);
  if (!file || !(await lstat(file)).isFile()) return send(404, '{"error":"not found"}');
  return send(200, await readFile(file), 'application/octet-stream');
});

server.listen(Number(process.env.PORT ?? 0), '127.0.0.1', () => {
  const { port } = server.address();
  console.log(`ready http://127.0.0.1:${port}`);
});
