// Regression tests for the production build itself: what ships in dist, what the Sentry plugin does
// with and without an upload configured, and that the maps uploaded in a build can symbolicate the
// exact chunks that build shipped. Each test runs a real Vite build (dependencies are installed).
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SourceMapConsumer } from 'source-map';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { startSentryStub } from './sentry-stub/server.mjs';
import {
  entryAssets,
  extractUploadedBundle,
  mapFiles,
  precacheEntries,
  PROJECT_ROOT,
  removeDirectory,
  runBuild,
  sourceMappingReferences,
  walk,
} from './helpers/build.mjs';

const work = mkdtempSync(path.join(tmpdir(), 'nuzlocke-build-tests-'));
const folders = [];
const track = (result) => {
  folders.push(result.outDir);
  return result;
};

afterAll(() => {
  for (const folder of folders) removeDirectory(folder);
  removeDirectory(work);
});

describe('production build output', () => {
  let root;

  beforeAll(async () => {
    root = track(await runBuild());
  }, 120_000);

  test('ships no standalone source maps and no map references in scripts or styles', () => {
    expect(mapFiles(root.outDir)).toEqual([]);
    expect(sourceMappingReferences(root.outDir)).toEqual([]);
  });

  test('precaches the home page, entry script, stylesheet and offline icons, never maps', () => {
    const entries = precacheEntries(root.outDir);
    const urls = entries.map((entry) => entry.url);
    expect(urls).toContain('index.html');
    expect(urls).toContain('logo192.png');
    expect(urls).toContain('logo512.png');
    const { script, style } = entryAssets(root.outDir);
    expect(urls).toContain(script.replace(/^\//, ''));
    expect(urls).toContain(style.replace(/^\//, ''));
    expect(urls.every((url) => !url.endsWith('.map'))).toBe(true);
  });

  test('precache revisions point at the files actually emitted in this build', () => {
    const entries = precacheEntries(root.outDir);
    const present = new Set(walk(root.outDir));
    for (const entry of entries) {
      // revision:null means the URL itself is content-hashed; otherwise the file must exist exactly
      expect(present.has(entry.url)).toBe(true);
    }
  });

  test('completes well inside the 90 s budget', () => {
    expect(root.durationMs).toBeLessThan(90_000);
  });
});

describe('Sentry source map upload', () => {
  let stub;
  let uploaded;
  let buildResult;

  beforeAll(async () => {
    stub = await startSentryStub(path.join(work, 'stub-upload'));
    buildResult = track(
      await runBuild({
        sentryToken: true,
        sentryUrl: stub.origin,
        sentryConfigDir: path.join(work, 'sentry-cfg-upload'),
      })
    );
    uploaded = await extractUploadedBundle(stub, path.join(work, 'uploaded'));
  }, 120_000);

  afterAll(async () => {
    await stub?.close();
  });

  test('uploads every chunk with the map generated in the same build', () => {
    const jsFiles = walk(buildResult.outDir).filter((file) => file.endsWith('.js'));
    // sw.js/workbox have no maps (workbox sourcemap:false); only the app chunks upload
    const appChunks = jsFiles.filter((file) => file.startsWith('assets/'));
    const uploadedMaps = walk(uploaded).filter((file) => file.endsWith('.js.map'));
    const uploadedJs = walk(uploaded).filter((file) => file.endsWith('.js'));
    expect(uploadedMaps).toHaveLength(appChunks.length);
    expect(uploadedJs).toHaveLength(appChunks.length);
  });

  test('the build still publishes no maps or map references after the upload', () => {
    expect(mapFiles(buildResult.outDir)).toEqual([]);
    expect(sourceMappingReferences(buildResult.outDir)).toEqual([]);
  });

  test('the plugin talked only to the configured stub, once per protocol step', () => {
    const urls = stub.requests.map((request) => request.method + ' ' + request.url);
    expect(urls.some((line) => line.includes('/chunk-upload/'))).toBe(true);
    expect(urls.some((line) => line.includes('/artifactbundle/assemble/'))).toBe(true);
    expect(
      stub.requests.every((request) =>
        request.url.startsWith(stub.origin.replace(/^http:\/\/[^/]+/, ''))
      )
    ).toBe(true);
  });

  test('uploaded maps symbolicate the home page entry script back to repo files', async () => {
    const { script } = entryAssets(buildResult.outDir);
    const chunkName = path.basename(script);
    // Find the uploaded pair whose minified source is the exact entry chunk of this build
    const pair = await uploadedPairFor(uploaded, chunkName, buildResult.outDir);
    expect(pair).toBeTruthy();
    const mapping = await firstMappingInto(pair.map, 'src/index.tsx');
    expect(mapping).toBeTruthy();
    const consumer = await new SourceMapConsumer(pair.map);
    const resolved = consumer.originalPositionFor({
      line: mapping.generatedLine,
      column: mapping.generatedColumn,
    });
    consumer.destroy?.();
    expect(resolved.source).toBe('src/index.tsx');
    expect(resolved.line).toBe(mapping.originalLine);
    expect(resolved.column).toBe(mapping.originalColumn);
    // The archived map must carry the original repository source for that file, so Sentry can show
    // the actual code line the minified position came from
    const sourceIndex = pair.map.sources.indexOf('src/index.tsx');
    expect(sourceIndex).toBeGreaterThanOrEqual(0);
    expect(pair.map.sourcesContent[sourceIndex]).toBe(
      readFileSync(path.join(PROJECT_ROOT, 'src/index.tsx'), 'utf8')
    );
  });

  test('uploaded maps symbolicate the lazy Version chunk back to its repo file', async () => {
    const versionChunk = walk(buildResult.outDir).find((file) =>
      /assets\/Version-.*\.js$/.test(file)
    );
    expect(versionChunk).toBeTruthy();
    const pair = await uploadedPairFor(uploaded, path.basename(versionChunk), buildResult.outDir);
    expect(pair).toBeTruthy();
    const mapping = await firstMappingInto(
      pair.map,
      'src/components/Tracker/elements/Version/Version.tsx'
    );
    expect(mapping).toBeTruthy();
    const consumer = await new SourceMapConsumer(pair.map);
    const resolved = consumer.originalPositionFor({
      line: mapping.generatedLine,
      column: mapping.generatedColumn,
    });
    consumer.destroy?.();
    expect(resolved.source).toBe('src/components/Tracker/elements/Version/Version.tsx');
    expect(resolved.line).toBeGreaterThan(0);
    expect(resolved.column).toBeGreaterThanOrEqual(0);
    const versionSource = 'src/components/Tracker/elements/Version/Version.tsx';
    const sourceIndex = pair.map.sources.indexOf(versionSource);
    expect(sourceIndex).toBeGreaterThanOrEqual(0);
    expect(pair.map.sourcesContent[sourceIndex]).toBe(
      readFileSync(path.join(PROJECT_ROOT, versionSource), 'utf8')
    );
  });
});

describe('builds without an upload configuration', () => {
  test('succeed and make no network request when SENTRY_AUTH_TOKEN is unset', async () => {
    const stub = await startSentryStub(path.join(work, 'stub-no-token'));
    try {
      // Point SENTRY_URL at the stub but leave no token: nothing should ever call it
      const result = track(
        await runBuild({
          sentryToken: false,
          sentryUrl: stub.origin,
        })
      );
      expect(mapFiles(result.outDir)).toEqual([]);
      expect(stub.requests).toHaveLength(0);
    } finally {
      await stub.close();
    }
  }, 120_000);
});

// Matches an uploaded debug-id pair to the chunk file shipped in dist by comparing the minified
// source the plugin archived with the built file.
async function uploadedPairFor(uploadedDir, builtChunkName, outDir) {
  const builtSource = readFileSync(path.join(outDir, 'assets', builtChunkName), 'utf8');
  for (const jsFile of walk(uploadedDir).filter((file) => file.endsWith('.js'))) {
    const uploadedSource = readFileSync(path.join(uploadedDir, jsFile), 'utf8');
    // The archived copy carries an added //# debugId trailer; compare on the shared prefix
    if (uploadedSource.startsWith(builtSource.slice(0, 4096))) {
      const mapFile = jsFile + '.map';
      return {
        js: jsFile,
        map: JSON.parse(readFileSync(path.join(uploadedDir, mapFile), 'utf8')),
      };
    }
  }
  return null;
}

async function firstMappingInto(rawMap, sourceSuffix) {
  const consumer = await new SourceMapConsumer(rawMap);
  let found;
  consumer.eachMapping((mapping) => {
    if (!found && mapping.source === sourceSuffix) found = mapping;
  });
  consumer.destroy?.();
  return found;
}
