// Helpers for the build regression tests: real Vite production builds into throwaway folders,
// parsing of the generated service worker and assertions over what shipped.
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { unzipSync } from 'fflate';

export const PROJECT_ROOT = path.resolve(import.meta.dirname, '../../..');
const BUILD_WORKER = path.join(import.meta.dirname, 'build-worker.mjs');

/**
 * Runs one real production build in an isolated Node process.
 * @param {Object} [options]
 * @param {string} [options.base] deployment base (the CLI --base equivalent)
 * @param {string} [options.publicDir] public/ override (a prepared copy, never the real folder)
 * @param {string} [options.sentryConfigDir] isolated SENTRY_CONFIG_DIR for the CLI's cache
 * @param {boolean} [options.sentryToken] set SENTRY_AUTH_TOKEN (upload enabled)
 * @param {string} [options.sentryUrl] where the Sentry plugin uploads (a local stub origin)
 * @returns {Promise<{ outDir: string; durationMs: number }>}
 */
export async function runBuild(options = {}) {
  const outDir = mkdtempSync(path.join(tmpdir(), 'nuzlocke-build-'));
  const sentryKeys = [
    'SENTRY_AUTH_TOKEN',
    'SENTRY_URL',
    'SENTRY_ORG',
    'SENTRY_PROJECT',
    'SENTRY_CONFIG_DIR',
  ];
  const buildKeys = ['REACT_APP_BASE', 'REACT_APP_PWA_FOREIGN_BASES'];
  const previousEnv = {};
  for (const key of [...sentryKeys, ...buildKeys]) {
    previousEnv[key] = process.env[key];
    delete process.env[key];
  }
  if (options.sentryToken) {
    process.env.SENTRY_AUTH_TOKEN = 'build-test-token';
    process.env.SENTRY_URL = options.sentryUrl;
    process.env.SENTRY_ORG = 'relatable-code';
    process.env.SENTRY_PROJECT = 'react';
    process.env.SENTRY_CONFIG_DIR =
      options.sentryConfigDir ?? mkdtempSync(path.join(tmpdir(), 'sentry-cfg-'));
  } else if (options.sentryUrl) {
    // A reachable server with no token: proves the tokenless build never even dials it
    process.env.SENTRY_URL = options.sentryUrl;
  }
  if (options.base) process.env.REACT_APP_BASE = options.base;
  process.env.BUILD_TEST_OUT_DIR = outDir;
  process.env.BUILD_TEST_PUBLIC_DIR = options.publicDir ?? '';

  const started = Date.now();
  // The worker inherits Vitest's NODE_ENV=test, which would make Vite build in test conditions and
  // tree-shake production-only code (the service worker registration). A build test is always a
  // production build regardless of the runner's environment
  const workerEnv = { ...process.env, NODE_ENV: 'production' };
  try {
    await runNodeProcess([BUILD_WORKER], workerEnv);
  } finally {
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    delete process.env.BUILD_TEST_OUT_DIR;
    delete process.env.BUILD_TEST_PUBLIC_DIR;
  }
  return { outDir, durationMs: Date.now() - started };
}

function runNodeProcess(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd: PROJECT_ROOT,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    let stdout = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('exit', (code) => {
      if (code === 0) {
        if (!stdout.includes('BUILD_WORKER_DONE')) {
          reject(new Error(`build worker reported no completion\n${stderr}`));
        } else {
          resolve();
        }
      } else reject(new Error(`build worker exited with ${code}\n${stderr}`));
    });
  });
}

export function removeDirectory(directory) {
  rmSync(directory, { recursive: true, force: true });
}

/** Every file path below a directory, relative to it. */
export function walk(directory) {
  const found = [];
  for (const entry of readdirSync(directory)) {
    const fullPath = path.join(directory, entry);
    if (statSync(fullPath).isDirectory()) {
      found.push(...walk(fullPath).map((child) => path.join(entry, child)));
    } else {
      found.push(entry);
    }
  }
  return found;
}

/** The standalone source map files the published build would expose. */
export function mapFiles(outDir) {
  return walk(outDir).filter((file) => file.endsWith('.map'));
}

/** sourceMappingURL references still present in shipped JS/CSS (JS and CSS comment forms). */
export function sourceMappingReferences(outDir) {
  const references = [];
  for (const file of walk(outDir)) {
    if (!/\.(js|mjs|cjs|css)$/.test(file)) continue;
    const source = readFileSync(path.join(outDir, file), 'utf8');
    const matches = source.match(/\/\/# sourceMappingURL=[^\n]*|\/\*# sourceMappingURL=[^*]*\*\//g);
    if (matches) references.push(...matches.map((comment) => ({ file, comment })));
  }
  return references;
}

/**
 * Parses the workbox precache manifest embedded in sw.js. workbox emits either a minified one-liner
 * with unquoted keys ({url:"x",revision:"y"}) or pretty-printed JSON. The same regex matches both.
 * @returns {{url: string, revision: string | null}[]}
 */
export function precacheEntries(outDir) {
  const sw = readFileSync(path.join(outDir, 'sw.js'), 'utf8');
  const entryRegex = /\{\s*"?url"?\s*:\s*"([^"]+)"\s*,\s*"?revision"?\s*:\s*(null|"[^"]+")\s*\}/g;
  return [...sw.matchAll(entryRegex)].map((match) => ({
    url: match[1],
    revision: match[2] === 'null' ? null : match[2].slice(1, -1),
  }));
}

/** The NavigationRoute denylist regex sources baked into sw.js, if any. */
export function navigateFallbackDenylist(outDir) {
  const sw = readFileSync(path.join(outDir, 'sw.js'), 'utf8');
  return [...sw.matchAll(/denylist:\s*\[([^\]]*)\]/g)].flatMap((match) =>
    [...match[1].matchAll(/\/\^((?:\\.|[^/])*)\//g)].map((regex) => regex[1])
  );
}

/** The hashed entry assets (entry script and stylesheet) referenced by index.html. */
export function entryAssets(outDir) {
  const html = readFileSync(path.join(outDir, 'index.html'), 'utf8');
  const script = html.match(/src="([^"]+\.js)"/)?.[1];
  const style = html.match(/href="([^"]+\.css)"/)?.[1];
  if (!script || !style) throw new Error(`index.html missing entry assets: ${html.slice(0, 200)}`);
  return { script, style };
}

/** Reads a built file by its deployed URL (which includes the base path on subpath builds). */
export function readBuiltFile(outDir, deployedUrl, base = '/') {
  // index.html carries fully qualified deployed URLs (/review/tracker/assets/x.js); the files
  // themselves sit below outDir without the base prefix
  const relative = deployedUrl.startsWith(base)
    ? deployedUrl.slice(base.length)
    : deployedUrl.replace(/^\//, '');
  return readFileSync(path.join(outDir, relative), 'utf8');
}

/** Makes an isolated copy of public/ so a test can mutate one file without touching the repo. */
export function preparePublicCopy() {
  const source = path.join(PROJECT_ROOT, 'public');
  const target = mkdtempSync(path.join(tmpdir(), 'nuzlocke-public-'));
  for (const file of walk(source)) {
    const destination = path.join(target, file);
    mkdirSync(path.dirname(destination), { recursive: true });
    copyFileSync(path.join(source, file), destination);
  }
  return target;
}

/**
 * Unzips the multipart bundle the CLI uploaded to the stub into destination and returns the
 * extracted folder. The archive holds each minified chunk next to its debug-id-named source map.
 */
export function extractUploadedBundle(stub, destination) {
  const chunkPost = stub.requests.find(
    (request) => request.method === 'POST' && request.contentType.includes('multipart/form-data')
  );
  if (!chunkPost) throw new Error('the Sentry stub received no chunk upload');
  const text = chunkPost.body.toString('latin1');
  const boundary = text.split('\r\n')[0];
  const part = text.split(boundary)[1];
  const headerEnd = part.indexOf('\r\n\r\n');
  const zipBytes = Uint8Array.from(
    Buffer.from(part.slice(headerEnd + 4, part.length - 2), 'latin1')
  );
  mkdirSync(destination, { recursive: true });
  const entries = unzipSync(zipBytes);
  for (const [name, bytes] of Object.entries(entries)) {
    const target = path.join(destination, name);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, bytes);
  }
  return destination;
}
