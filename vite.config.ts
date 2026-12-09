/// <reference types="vitest/config" />
import { sentryVitePlugin } from '@sentry/vite-plugin';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig, loadEnv, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';
import istanbul from 'vite-plugin-istanbul';
import svgr from 'vite-plugin-svgr';
import { execFileSync } from 'child_process';
import { readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs';
import path from 'path';
import { buildSitemap } from './src/routes/sitemap';

// Tests and static data tables are left out of coverage. Shared by Playwright (istanbul) and Vitest
const COVERAGE_EXCLUDE = [
  'src/**/*.test.{ts,tsx}',
  'src/setupTests.ts',
  'src/vite-env.d.ts',
  'src/constants/locations/**',
  'src/constants/{abilities,badges,details,filters,moves,nicknames,pokemon}.ts',
];

// Writes sitemap.xml into the build, dated by the commit being built (the build date without git)
function sitemap(): Plugin {
  return {
    name: 'sitemap',
    apply: 'build',
    generateBundle() {
      let lastmod = '';
      try {
        lastmod = execFileSync('git', ['log', '-1', '--format=%cs'], { encoding: 'utf8' }).trim();
      } catch {
        // No git in this build environment
      }
      lastmod ||= new Date().toISOString().slice(0, 10);
      this.emitFile({ type: 'asset', fileName: 'sitemap.xml', source: buildSitemap(lastmod) });
    },
  };
}

// The version the app sends as its Sentry release (.env), so the plugin names the same release
const { REACT_APP_VERSION } = loadEnv('', import.meta.dirname, 'REACT_APP_');

// Sentry only receives uploads when an auth token is configured. With no token the plugin would
// still open its Sentry SDK (telemetry) on every build, so skip it entirely: maps are generated and
// cleaned up locally regardless, and no request leaves the machine
const SENTRY_UPLOAD_ENABLED = Boolean(process.env.SENTRY_AUTH_TOKEN);

// Other PWA builds published under a path of this origin. The root-scoped worker must not answer
// navigations into them with its own cached index.html: the first visit to a sibling build has to
// reach the network so that build can install its own worker. Only the root build needs the denylist
// (a subpath worker's scope already stops it claiming anything outside its base). Overridable for
// additional sibling deployments: REACT_APP_PWA_FOREIGN_BASES="/preview/app/,/other/"
const DEFAULT_FOREIGN_PWA_BASES = ['/review/tracker/'];

function foreignPwaBases(): string[] {
  const configured = process.env.REACT_APP_PWA_FOREIGN_BASES;
  const bases = (configured ? configured.split(',') : DEFAULT_FOREIGN_PWA_BASES)
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => (entry.startsWith('/') ? entry : `/${entry}`))
    .map((entry) => (entry.endsWith('/') ? entry : `${entry}/`));
  return [...new Set(bases)];
}

// Makes the deployment base configurable through REACT_APP_BASE (CLI --base still wins, since this
// only fills in a missing value)
function resolveBase(baseFromEnv: string | undefined): Plugin {
  return {
    name: 'resolve-deployment-base',
    enforce: 'pre',
    apply: 'build',
    config(config) {
      if (!config.base) return { base: baseFromEnv || '/' };
    },
  };
}

// Recursively removes every *.map left in the published build (chunk, workbox and sw.js maps) and
// strips any residual //# sourceMappingURL comment. Maps are generated so the Sentry plugin can
// upload them, but the deployed site must ship none: "hidden" sourcemaps leave app chunks without a
// reference, workbox gets sourcemap:false, and this is the backstop guaranteeing neither a map file
// nor a map reference reaches dist.
function stripSourceMaps(): Plugin {
  let outDir = 'dist';
  const sourceMappingUrl = /\n?\/\/# sourceMappingURL=[^\n]*/g;
  const cssSourceMappingUrl = /\n?\/\*# sourceMappingURL=[^*]*\*\/\s*/g;
  return {
    name: 'strip-source-maps',
    apply: 'build',
    configResolved(config) {
      outDir = config.build.outDir;
    },
    // Runs after VitePWA's own closeBundle, which emits sw.js via workbox
    closeBundle: {
      order: 'post',
      handler() {
        const cleanDirectory = (directory: string): void => {
          for (const entry of readdirSync(directory)) {
            const fullPath = path.join(directory, entry);
            if (statSync(fullPath).isDirectory()) {
              cleanDirectory(fullPath);
            } else if (entry.endsWith('.map')) {
              rmSync(fullPath, { force: true });
            } else if (/\.(js|mjs|cjs|css)$/.test(entry)) {
              const source = readFileSync(fullPath, 'utf8');
              const cleaned = source.replace(sourceMappingUrl, '').replace(cssSourceMappingUrl, '');
              if (cleaned !== source) writeFileSync(fullPath, cleaned);
            }
          }
        };
        cleanDirectory(path.resolve(import.meta.dirname, outDir));
      },
    },
  };
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, import.meta.dirname, 'REACT_APP_');
  const basePlugin = resolveBase(env.REACT_APP_BASE);

  return {
    plugins: [
      basePlugin,
      react(),
      tailwindcss(),
      svgr(),
      sitemap(),
      // Instruments src only when REACT_APP_COVERAGE=true (npm run dev:cov, the Playwright web server).
      // The plugin reads <envPrefix>COVERAGE, hence the REACT_APP_ prefix
      istanbul({
        include: 'src/**/*.{ts,tsx}',
        exclude: ['node_modules', ...COVERAGE_EXCLUDE],
        extension: ['.ts', '.tsx'],
        requireEnv: true,
      }),
      VitePWA({
        registerType: 'autoUpdate',
        // src/lib/serviceWorker.ts registers the worker and handles a failed registration
        injectRegister: false,
        // configureOptions runs once Vite has resolved the base (CLI --base included)
        integration: {
          configureOptions(viteOptions, options) {
            // The root worker would otherwise serve its own index.html for every navigation on the
            // origin, including a first visit to a sibling subpath build before that build's worker
            // exists. Let those navigations fall through to the network. A subpath worker's scope
            // already excludes everything outside its base, so only the root build gets a denylist
            if (viteOptions.base === '/') {
              options.workbox = {
                ...options.workbox,
                navigateFallbackDenylist: foreignPwaBases().map(
                  (foreignBase) => new RegExp(`^${foreignBase}`)
                ),
              };
            }
          },
        },
        workbox: {
          globPatterns: ['**/*.{js,css,html,ico,png,svg}'],
          // The share preview is for crawlers (index.html's og:image), not the offline app
          globIgnores: ['**/node_modules/**/*', 'og-image.png'],
          maximumFileSizeToCacheInBytes: 3 * 1024 * 1024, // 3MB limit
          // The worker's own map must never ship: workbox would otherwise emit sw.js.map plus a
          // sourceMappingURL comment (app chunk maps come from Vite's "hidden" sourcemaps and are
          // removed by stripSourceMaps)
          sourcemap: false,
          runtimeCaching: [
            {
              urlPattern: /^https:\/\/fonts\.googleapis\.com\/.*/i,
              handler: 'CacheFirst',
              options: {
                cacheName: 'google-fonts-cache',
                expiration: {
                  maxEntries: 10,
                  maxAgeSeconds: 60 * 60 * 24 * 365, // 1 year
                },
              },
            },
          ],
        },
        manifest: {
          name: 'Nuzlocke Tracker',
          short_name: 'Nuzlocke',
          description: 'Pokemon Nuzlocke Challenge Tracker',
          theme_color: '#000000',
          background_color: '#ffffff',
          display: 'standalone',
          icons: [
            {
              src: 'pwa-192x192.png',
              sizes: '192x192',
              type: 'image/png',
            },
            {
              src: 'pwa-512x512.png',
              sizes: '512x512',
              type: 'image/png',
            },
          ],
        },
      }),
      ...(SENTRY_UPLOAD_ENABLED
        ? [
            sentryVitePlugin({
              org: 'relatable-code',
              project: 'react',
              release: { name: REACT_APP_VERSION },
              // No token means no plugin at all (see above); with one, telemetry stays useful
              telemetry: false,
            }),
          ]
        : []),
      stripSourceMaps(),
    ],

    resolve: {
      alias: {
        '@': path.resolve(import.meta.dirname, 'src'),
        'components': path.resolve(import.meta.dirname, './src/components'),
        'constants': path.resolve(import.meta.dirname, './src/constants'),
        'common': path.resolve(import.meta.dirname, './src/common'),
        'hooks': path.resolve(import.meta.dirname, './src/hooks'),
        'selectors': path.resolve(import.meta.dirname, './src/selectors'),
        'store': path.resolve(import.meta.dirname, './src/store.ts'),
        'assets': path.resolve(import.meta.dirname, './src/assets'),
        'locale': path.resolve(import.meta.dirname, './src/locale'),
        'error': path.resolve(import.meta.dirname, './src/error'),
        'routes': path.resolve(import.meta.dirname, './src/routes'),
      },
    },

    define: {
      // Replace process.env with import.meta.env
      'process.env': {},
    },

    test: {
      globals: true,
      environment: 'jsdom',
      setupFiles: ['src/setupTests.ts'],
      include: ['src/**/*.test.{ts,tsx}', 'scripts/**/*.test.mjs', 'tests/build/**/*.test.mjs'],
      coverage: {
        provider: 'istanbul',
        include: ['src/**/*.{ts,tsx}'],
        exclude: COVERAGE_EXCLUDE,
        reporter: ['json', 'json-summary', 'text-summary'],
        reportsDirectory: 'coverage/unit',
      },
    },

    envPrefix: 'REACT_APP_',

    server: {
      port: 3000,
      // Without HMR, plugin-react skips Fast Refresh code so e2e coverage lines up with Vitest's
      ...(process.env.REACT_APP_COVERAGE === 'true' && { hmr: false }),
    },

    build: {
      // Hidden: maps are emitted for the Sentry upload step, then stripSourceMaps deletes them, and
      // no //# sourceMappingURL reference is written into the shipped JS/CSS
      sourcemap: 'hidden',
      // Lightning CSS (Vite 8's default) rounds numbers to about six significant digits, so the
      // calibrated values (1.28571429em…) moved boxes by 1/64px in production. esbuild keeps them
      cssMinify: 'esbuild',
    },
  };
});
