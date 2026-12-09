// Local stand-in for the Sentry ingest/API used by the build tests. The real @sentry/vite-plugin
// uploads against SENTRY_URL: every request is answered immediately (the "upload stub returns at
// once") and enough of each response is recorded for the tests to assert what was uploaded.
import { createServer } from 'node:http';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/**
 * @typedef {Object} StubRequest
 * @property {string} method
 * @property {string} url
 * @property {string} contentType
 * @property {Buffer} body
 */

/**
 * @typedef {Object} StubHandle
 * @property {number} port
 * @property {string} origin
 * @property {StubRequest[]} requests
 * @property {() => Promise<void>} close
 */

/**
 * @param {string} logDir
 * @returns {Promise<StubHandle>}
 */
export function startSentryStub(logDir) {
  mkdirSync(logDir, { recursive: true });
  const requestLog = path.join(logDir, 'requests.log');
  writeFileSync(requestLog, '');
  /** @type {StubRequest[]} */
  const requests = [];
  // Checksums the server has accepted, so a second assemble call can answer "all present"
  const knownChunks = new Set();

  const server = createServer((req, res) => {
    /** @type {Buffer[]} */
    const chunks = [];
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      /** @type {StubRequest} */
      const record = {
        method: req.method ?? 'GET',
        url: req.url ?? '/',
        contentType: String(req.headers['content-type'] ?? ''),
        body,
      };
      requests.push(record);
      appendFileSync(requestLog, `${record.method} ${record.url} (${body.length} bytes)\n`);

      res.setHeader('content-type', 'application/json');
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      const selfOrigin = `http://127.0.0.1:${port}`;

      // The CLI POSTs chunk bytes to the upload server's root (the chunk-upload options' "url" has
      // no path), as multipart form data whose filename is the chunk checksum
      if (req.method === 'POST' && record.contentType.includes('multipart/form-data')) {
        const match = /filename="([a-f0-9]{40})"/.exec(body.toString('latin1'));
        if (match) knownChunks.add(match[1]);
        res.end(JSON.stringify({}));
        return;
      }
      if (req.url?.includes('/chunk-upload/')) {
        // Options the CLI reads before deciding how to slice the upload
        res.end(
          JSON.stringify({
            url: selfOrigin,
            chunkSize: 8_388_608,
            chunksPerRequest: 64,
            maxRequestSize: 536_870_912,
            maxFileSize: 5_368_709_120,
            maxWait: 300,
            hashAlgorithm: 'sha256',
            concurrency: 8,
            compression: [],
          })
        );
        return;
      }
      if (req.url?.includes('/artifactbundle/assemble/')) {
        const payload = JSON.parse(body.toString('utf8'));
        const missing = (payload.chunks ?? []).filter((checksum) => !knownChunks.has(checksum));
        if (missing.length === 0) {
          res.end(JSON.stringify({ state: 'ok', missingChunks: [] }));
        } else {
          // The CLI uploads every checksum listed here, then asks to assemble again
          res.end(JSON.stringify({ state: 'not_found', missingChunks: missing }));
        }
        return;
      }
      // Releases, projects and every other endpoint just need a parseable JSON body
      res.end(JSON.stringify({}));
    });
  });

  return new Promise((resolve) => {
    // Explicit IPv4: on this host "localhost" resolves to ::1 first, and undici (the SDK's fetch)
    // then gets ECONNREFUSED against an IPv4-only listener
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      resolve({
        port,
        origin: `http://127.0.0.1:${port}`,
        requests,
        close: () =>
          new Promise((closeResolve, reject) =>
            server.close((error) => (error ? reject(error) : closeResolve()))
          ),
      });
    });
  });
}
