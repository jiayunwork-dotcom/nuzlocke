// Regression tests for deploying the same PWA under a subpath alongside the root site: worker
// registration/scope, the root worker's navigation denylist, and precache revisions that tell two
// public/logo contents apart. Runs real Vite builds.
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import {
  entryAssets,
  mapFiles,
  navigateFallbackDenylist,
  precacheEntries,
  preparePublicCopy,
  readBuiltFile,
  removeDirectory,
  runBuild,
  sourceMappingReferences,
} from './helpers/build.mjs';

const work = mkdtempSync(path.join(tmpdir(), 'nuzlocke-subpath-tests-'));
const folders = [];
const track = (result) => {
  folders.push(result.outDir);
  return result;
};

afterAll(() => {
  for (const folder of folders) removeDirectory(folder);
  removeDirectory(work);
});

describe('subpath build (/review/tracker/)', () => {
  let sub;

  beforeAll(async () => {
    sub = track(await runBuild({ base: '/review/tracker/' }));
  }, 120_000);

  test('ships no maps or map references', () => {
    expect(mapFiles(sub.outDir)).toEqual([]);
    expect(sourceMappingReferences(sub.outDir)).toEqual([]);
  });

  test('index.html addresses its entry assets under the subpath', () => {
    const { script, style } = entryAssets(sub.outDir);
    expect(script).toBe('/review/tracker/' + script.split('/review/tracker/')[1]);
    expect(style).toBe('/review/tracker/' + style.split('/review/tracker/')[1]);
  });

  test('the app registers the subpath sw.js with the subpath scope', () => {
    const entryScript = readBuiltFile(
      sub.outDir,
      entryAssets(sub.outDir).script,
      '/review/tracker/'
    );
    // The built registration joins BASE_URL with sw.js in a template literal; assert the generated
    // URL pieces rather than the minified variable names
    expect(entryScript).toContain('sw.js');
    expect(entryScript).toMatch(/\$\{[a-zA-Z]+\}sw\.js/);
  });

  test('its worker has no navigation denylist: its scope already bounds it to the subpath', () => {
    expect(navigateFallbackDenylist(sub.outDir)).toEqual([]);
  });

  test('precaches its own home page, entry script, stylesheet and offline icons, no maps', () => {
    const urls = precacheEntries(sub.outDir).map((entry) => entry.url);
    expect(urls).toContain('index.html');
    expect(urls).toContain('logo192.png');
    expect(urls).toContain('logo512.png');
    const { script, style } = entryAssets(sub.outDir);
    expect(urls).toContain(script.replace('/review/tracker/', ''));
    expect(urls).toContain(style.replace('/review/tracker/', ''));
    expect(urls.every((url) => !url.endsWith('.map'))).toBe(true);
  });
});

describe('root build coexisting with the subpath site', () => {
  let root;

  beforeAll(async () => {
    root = track(await runBuild());
  }, 120_000);

  test('registers /sw.js with the root scope in the shipped entry script', () => {
    const entryScript = readBuiltFile(root.outDir, entryAssets(root.outDir).script, '/');
    expect(entryScript).toMatch(/\$\{[a-zA-Z]+\}sw\.js/);
  });

  test('the root worker lets first visits to the subpath build fall through to the network', () => {
    expect(navigateFallbackDenylist(root.outDir)).toContain('\\/review\\/tracker\\/');
  });
});

describe('precache revisions across rebuilds on the same deployment path', () => {
  let first;
  let second;
  let changedPublic;

  beforeAll(async () => {
    changedPublic = preparePublicCopy();
    // Two builds with an identical public/ first, then a build whose logo192.png content changed
    // while keeping the file name (logo512.png untouched)
    first = track(await runBuild());
    writeFileSync(
      path.join(changedPublic, 'logo192.png'),
      // A valid-enough PNG byte sequence that differs from the real logo's content
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 1, 2, 3, 4, 5, 6, 7])
    );
    second = track(await runBuild({ publicDir: changedPublic }));
  }, 180_000);

  afterAll(() => removeDirectory(changedPublic));

  test('gives the changed logo192.png a different revision while the file name stays', () => {
    const before = precacheEntries(first.outDir).find((entry) => entry.url === 'logo192.png');
    const after = precacheEntries(second.outDir).find((entry) => entry.url === 'logo192.png');
    expect(before.revision).not.toBeNull();
    expect(after.revision).not.toBeNull();
    expect(after.revision).not.toBe(before.revision);
  });

  test('keeps the unchanged logo512.png on its original cache identifier', () => {
    const before = precacheEntries(first.outDir).find((entry) => entry.url === 'logo512.png');
    const after = precacheEntries(second.outDir).find((entry) => entry.url === 'logo512.png');
    expect(after.revision).toBe(before.revision);
  });
});
