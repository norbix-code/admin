// The social sign-in callback on the portal: GET and POST answer 307 to the
// project host's callback, with the query as it came. A local HTTP server
// stands in for the Hub (/v3/echo); `fetch` is wrapped only to send the
// made-up host names to it.
import { createServer, Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { NextRequest } from 'next/server';
import { knownProvider, portalEnv } from '../../../../lib/socialCallback';

const PROJECT = 'pr_Igqs1AfB4AZIwIJ7K9xgs';
const LABEL = 'pr-75af6526cea04a7486d4be6198c6e709';

let server: Server;
let port = 0;
/** What /v3/echo answers as apiUrlTemplate; null for an install without one. */
let template: string | null = null;

beforeAll(async () => {
  server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify(
        req.url === '/v3/echo'
          ? { apiUrl: 'http://api.norbix.test/v3', apiUrlTemplate: template }
          : {},
      ),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;

  const realFetch = globalThis.fetch;
  vi.stubGlobal('fetch', (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.hostname.endsWith('norbix.test')) {
      url.hostname = '127.0.0.1';
      url.port = String(port);
    }
    return realFetch(url, init);
  });
});

afterAll(() => {
  server.close();
  vi.unstubAllGlobals();
});

/** A fresh route module (projectApi caches the template per module). */
async function load(env: Record<string, string | undefined>) {
  vi.resetModules();
  vi.unstubAllEnvs();
  vi.stubEnv('HUB_BASE_URL', `http://127.0.0.1:${port}`);
  vi.stubEnv('API_BASE_URL', 'https://api.norbix.test');
  vi.stubEnv('PROJECT_ID', PROJECT);
  vi.stubEnv('API_KEY', 'svc-key');
  vi.stubEnv('ENV', '');
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
  return import('./route');
}

const params = (provider: string) => ({
  params: Promise.resolve({ provider }),
});

// The portal is opened at some address; the target never follows it.
const PORTAL = 'https://portal.customer.test';

describe('social callback on the portal', () => {
  beforeEach(() => {
    template = 'https://{projectHostLabel}.api.norbix.test/v3';
  });

  it('GET forwards to the project host with the query unchanged', async () => {
    const route = await load({});
    const query = '?code=4%2F0Ab_c-d&state=xyz%3D%3D&scope=email+openid';
    const res = await route.GET(
      new NextRequest(`${PORTAL}/auth/social/google/callback${query}`, {
        headers: { host: 'evil.test' },
      }),
      params('google'),
    );

    expect(res.status).toBe(307);
    expect(res.headers.get('location')).toBe(
      `https://${LABEL}.api.norbix.test/v3/membership/auth/social/google/callback/${PROJECT}/PROD${query}`,
    );
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
  });

  it("POST (Apple's form_post) answers 307, so the browser posts the form again", async () => {
    const route = await load({});
    const res = await route.POST(
      new NextRequest(`${PORTAL}/auth/social/apple/callback`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: 'code=abc&state=xyz&id_token=t',
      }),
      params('apple'),
    );

    expect(res.status).toBe(307);
    expect(res.headers.get('location')).toBe(
      `https://${LABEL}.api.norbix.test/v3/membership/auth/social/apple/callback/${PROJECT}/PROD`,
    );
  });

  it.each(['unknown', 'Google', 'goo-gle', 'google.evil.test', '..'])(
    'answers 404 for the provider %j',
    async (provider) => {
      const route = await load({});
      const res = await route.GET(
        new NextRequest(`${PORTAL}/auth/social/x/callback?code=1`),
        params(provider),
      );
      expect(res.status).toBe(404);
      expect(res.headers.get('location')).toBeNull();
    },
  );

  it('uses ENV upper-case', async () => {
    const route = await load({ ENV: 'test' });
    const res = await route.GET(
      new NextRequest(`${PORTAL}/auth/social/github/callback?code=1`),
      params('github'),
    );
    expect(res.headers.get('location')).toBe(
      `https://${LABEL}.api.norbix.test/v3/membership/auth/social/github/callback/${PROJECT}/TEST?code=1`,
    );
  });

  it('answers 503 while the portal is not set up', async () => {
    const route = await load({ PROJECT_ID: '' });
    const res = await route.GET(
      new NextRequest(`${PORTAL}/auth/social/google/callback?code=1`),
      params('google'),
    );
    expect(res.status).toBe(503);
  });

  it('uses the project host even when API_BASE_URL is an in-network address', async () => {
    const route = await load({ API_BASE_URL: 'http://api:5002' });
    const res = await route.GET(
      new NextRequest(`${PORTAL}/auth/social/okta/callback?code=1`),
      params('okta'),
    );
    expect(res.headers.get('location')).toBe(
      `https://${LABEL}.api.norbix.test/v3/membership/auth/social/okta/callback/${PROJECT}/PROD?code=1`,
    );
  });

  it('falls back to API_BASE_URL when the install has no project hosts', async () => {
    template = null;
    const route = await load({});
    const res = await route.GET(
      new NextRequest(`${PORTAL}/auth/social/microsoft/callback?code=1`),
      params('microsoft'),
    );
    expect(res.status).toBe(307);
    expect(res.headers.get('location')).toBe(
      `https://api.norbix.test/v3/membership/auth/social/microsoft/callback/${PROJECT}/PROD?code=1`,
    );
  });
});

describe('knownProvider', () => {
  it('knows the seven providers and nothing else', () => {
    expect(
      ['google', 'apple', 'facebook', 'microsoft', 'okta', 'github', 'x'].map(
        knownProvider,
      ),
    ).toEqual([
      'google',
      'apple',
      'facebook',
      'microsoft',
      'okta',
      'github',
      'x',
    ]);
    expect(knownProvider('linkedin')).toBeNull();
    expect(knownProvider('')).toBeNull();
    expect(knownProvider(undefined)).toBeNull();
  });
});

describe('portalEnv', () => {
  it('is PROD when ENV is unset or empty, else ENV upper-case', () => {
    expect(portalEnv(undefined)).toBe('PROD');
    expect(portalEnv('')).toBe('PROD');
    expect(portalEnv('  ')).toBe('PROD');
    expect(portalEnv('staging')).toBe('STAGING');
    expect(portalEnv(' Test ')).toBe('TEST');
  });

  it('refuses a value that is not an environment name', () => {
    expect(portalEnv('prod/../x')).toBeNull();
    expect(portalEnv('a b')).toBeNull();
  });
});
