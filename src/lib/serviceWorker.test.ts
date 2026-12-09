import { registerServiceWorker, workerRegistration } from './serviceWorker';

describe('workerRegistration', () => {
  test('keeps the root site on /sw.js with the root scope', () => {
    expect(workerRegistration('/')).toEqual({ url: '/sw.js', scope: '/' });
  });

  test('registers the worker under a subpath base with the subpath as scope', () => {
    expect(workerRegistration('/review/tracker/')).toEqual({
      url: '/review/tracker/sw.js',
      scope: '/review/tracker/',
    });
  });

  test('adds a missing trailing slash before joining sw.js', () => {
    expect(workerRegistration('/review/tracker')).toEqual({
      url: '/review/tracker/sw.js',
      scope: '/review/tracker/',
    });
  });
});

describe('registerServiceWorker', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const stubWorker = (register: ReturnType<typeof vi.fn>) =>
    vi.stubGlobal('navigator', { serviceWorker: { register } });

  test('registers the worker on load in production', () => {
    vi.stubEnv('PROD', true);
    vi.stubEnv('BASE_URL', '/');
    const register = vi.fn().mockResolvedValue({});
    stubWorker(register);
    registerServiceWorker();
    expect(register).not.toHaveBeenCalled();
    window.dispatchEvent(new Event('load'));
    expect(register).toHaveBeenCalledWith('/sw.js', { scope: '/' });
  });

  test('registers a subpath build against its own sw.js and scope', () => {
    vi.stubEnv('PROD', true);
    vi.stubEnv('BASE_URL', '/review/tracker/');
    const register = vi.fn().mockResolvedValue({});
    stubWorker(register);
    registerServiceWorker();
    window.dispatchEvent(new Event('load'));
    expect(register).toHaveBeenCalledWith('/review/tracker/sw.js', {
      scope: '/review/tracker/',
    });
  });

  test('logs a failed registration instead of leaving it unhandled', async () => {
    vi.stubEnv('PROD', true);
    vi.stubEnv('BASE_URL', '/');
    const error = new Error('AbortError');
    const register = vi.fn().mockRejectedValue(error);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    stubWorker(register);
    registerServiceWorker();
    window.dispatchEvent(new Event('load'));
    await vi.waitFor(() =>
      expect(warn).toHaveBeenCalledWith('Service worker registration failed', error)
    );
  });

  test('does nothing outside production builds or without service workers', () => {
    vi.stubEnv('PROD', false);
    vi.stubEnv('BASE_URL', '/');
    const register = vi.fn().mockResolvedValue({});
    stubWorker(register);
    registerServiceWorker();
    window.dispatchEvent(new Event('load'));
    expect(register).not.toHaveBeenCalled();
    vi.stubEnv('PROD', true);
    vi.stubGlobal('navigator', {});
    expect(() => registerServiceWorker()).not.toThrow();
  });
});
