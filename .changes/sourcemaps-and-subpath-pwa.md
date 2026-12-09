---
type: fix
---

Production builds no longer publish source maps alongside the scripts and service worker, while
errors reported through the diagnostic endpoint still resolve to the original repository files when
source map upload is configured. The service worker now installs under the site's deployed path, so
the app can also be hosted in a subpath without colliding with a root-site worker on the same origin.
