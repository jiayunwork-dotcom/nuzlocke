// Runs one Vite production build in an isolated Node process. Vitest instruments the modules it
// loads, which breaks esbuild's TextEncoder invariant inside a nested build, so the build tests spawn
// this plain worker instead of calling vite.build() in-process. Communication is a single JSON
// payload over argv/stdout; all build options arrive as environment variables.
import { build } from 'vite';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const outDir = process.env.BUILD_TEST_OUT_DIR;
if (!outDir) throw new Error('BUILD_TEST_OUT_DIR is required');

await build({
  configFile: path.join(projectRoot, 'vite.config.ts'),
  publicDir: process.env.BUILD_TEST_PUBLIC_DIR || undefined,
  logLevel: 'warn',
  build: { outDir },
});
const { readdirSync } = await import('node:fs');
console.info(`BUILD_WORKER_DONE ${outDir} ${readdirSync(outDir).length} entries`);
