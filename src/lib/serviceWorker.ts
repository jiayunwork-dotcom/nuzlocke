// The offline app's service worker, built by vite-plugin-pwa. The plugin's own registerSW.js left the
// register() promise unhandled, so every failed registration (a network abort while fetching sw.js,
// a browser or extension that refuses it) reached Sentry as an unhandled rejection. The app works
// without the worker, so a failure is only logged. Production builds only: the dev server serves
// no worker.
//
// The worker always lives at the root of the deployed base ("/sw.js" on the root site,
// "/review/tracker/sw.js" on a subpath build), and the scope is that same base. Browsers only allow
// a scope no broader than the script's directory, so registering a subpath build against "/" would
// be rejected; two builds on one origin then install side by side, each controlling its own paths.
export function workerRegistration(base: string): { url: string; scope: string } {
  // BASE_URL is always an absolute path ending in "/"; normalize defensively so a missing trailing
  // slash can't produce "/review/trackersw.js"
  const scope = base.endsWith('/') ? base : `${base}/`;
  return { url: `${scope}sw.js`, scope };
}

export function registerServiceWorker(): void {
  if (!import.meta.env.PROD || !('serviceWorker' in navigator)) return;
  const { url, scope } = workerRegistration(import.meta.env.BASE_URL);
  window.addEventListener(
    'load',
    () => {
      navigator.serviceWorker.register(url, { scope }).catch((error: unknown) => {
        console.warn('Service worker registration failed', error);
      });
    },
    { once: true }
  );
}
