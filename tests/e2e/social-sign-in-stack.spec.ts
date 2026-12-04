import { createHash, generateKeyPairSync } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { networkInterfaces } from 'node:os';
import { expect, test, type Request as PwRequest } from '@playwright/test';
import {
  Developer,
  EndUser,
  Json,
  RUN,
  apiCall,
  apiSignIn,
  errorCodeOf,
  preparePortal,
  registerEndUser,
  waitForPortalToken,
} from './membership-stack-lib';
import { env, must, publicConfig, rows, until } from './stack-lib';

/**
 * Social sign-in against the real gateway and the real portal (gateway
 * feat/social-portal-native: no OAuth modes; the provider calls back to the
 * environment's Admin Portal when one is saved, and the portal answers 307 to
 * the project host's callback).
 *
 * Two parts, in this order (serial):
 *
 *  1. No portal address saved — the redirect URI is the project host's
 *     callback `…/callback/{projectId}/{ENV}` (a stack serves no project hosts; on a project host it is `…/callback/{ENV}`); a refused returnUrl is a JSON
 *     052 (no page to go to).
 *  2. The project's admin URL = the stack portal (ADMIN_URL). The redirect URI
 *     is `<ADMIN_URL>/auth/social/<provider>/callback`; a sign-in with no
 *     returnUrl lands on the portal's /oauth/callback. The address is cleared
 *     again in afterAll (recovery-link-stack reads the project's portal links).
 *
 * Providers: Google and Apple have fixed token addresses (the real Google /
 * Apple), so their walks end in `error=provider_error` — after the state, the
 * `nb_social` cookie and the method were checked, which is what they prove
 * (a lost cookie says `state_mismatch`, a lost POST body is a JSON 051).
 * Okta's address is the integration's own domain, so Okta is faked by a small
 * OpenID provider inside this test process (authorize / token / userinfo),
 * reachable from the browser and from the Api container on the stack network:
 * that walk ends signed in.
 *
 * The stack serves everything over plain http on `.test` names. Chromium
 * treats the portal and the Api as secure contexts
 * (`--unsafely-treat-insecure-origin-as-secure`), as https would be, so Web
 * Crypto can make the PKCE pair and the gateway's `Secure` cookie is kept.
 *
 * One run makes 16 social starts; the gateway allows 30 an hour per IP
 * (PasskeyRateLimit on the start route), so a second run in the same clock
 * hour gets 429s. On a private stack, clear the counters first:
 *   docker exec norbix-<item>-redis-1 sh -c \
 *     'redis-cli --scan --pattern "ratelimit:pk:*Social*" | xargs -r redis-cli del'
 */

test.describe.configure({ mode: 'serial' });

const PORTAL = new URL(env.base).origin; // http://admin.<item>.norbix.test
const PORTAL_HTTPS = PORTAL.replace(/^http:/, 'https:');
const API_ORIGIN = new URL(env.api).origin; // http://<item>.norbix.test:5002
const ENV = 'PROD'; // the stack portal runs with ENV unset = PROD

// `channel: 'chromium'` = the full Chromium in new headless mode; the default
// headless shell ignores this flag (seen on the stack, Chromium 149).
test.use({
  channel: 'chromium',
  launchOptions: {
    args: [
      `--unsafely-treat-insecure-origin-as-secure=${PORTAL},${API_ORIGIN}`,
    ],
  },
});

// ───────────────────────── the fake Okta (OpenID provider) ─────────────────────────

/** This container's address on the stack network (the Api container calls the fake there). */
function ownAddress(): string {
  for (const list of Object.values(networkInterfaces())) {
    for (const a of list ?? []) {
      if (a.family === 'IPv4' && !a.internal) return a.address;
    }
  }
  throw new Error('no network address for the fake Okta');
}

interface TokenCall {
  grantType: string | null;
  code: string | null;
  redirectUri: string | null;
  clientId: string | null;
}

const okta = {
  server: null as Server | null,
  base: '',
  tokenCalls: [] as TokenCall[],
  sub: `okta-user-${RUN}`,
  email: `olivia.${RUN}@example.test`,
};

/**
 * `/oauth2/default/v1/authorize` answers like a provider whose user already
 * agreed: 302 to redirect_uri with a code and the same state. `/token` and
 * `/userinfo` answer the gateway (from the Api container).
 */
async function startFakeOkta(): Promise<void> {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://fake');
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === '/oauth2/default/v1/authorize') {
      const to = new URL(url.searchParams.get('redirect_uri') ?? '');
      to.searchParams.set('code', `okta-code-${RUN}`);
      to.searchParams.set('state', url.searchParams.get('state') ?? '');
      res.writeHead(302, { location: to.toString() });
      res.end();
      return;
    }
    if (url.pathname === '/oauth2/default/v1/token' && req.method === 'POST') {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        const form = new URLSearchParams(raw);
        okta.tokenCalls.push({
          grantType: form.get('grant_type'),
          code: form.get('code'),
          redirectUri: form.get('redirect_uri'),
          clientId: form.get('client_id'),
        });
        if (form.get('code') !== `okta-code-${RUN}`)
          return send(400, { error: 'invalid_grant' });
        send(200, {
          access_token: `okta-access-${RUN}`,
          token_type: 'Bearer',
          expires_in: 3600,
        });
      });
      return;
    }
    if (url.pathname === '/oauth2/default/v1/userinfo') {
      if (req.headers.authorization !== `Bearer okta-access-${RUN}`)
        return send(401, { error: 'invalid_token' });
      return send(200, {
        sub: okta.sub,
        email: okta.email,
        email_verified: true,
        name: 'Olivia Okta',
      });
    }
    send(404, { error: 'not_found' });
  });
  await new Promise<void>((resolve) => server.listen(0, '0.0.0.0', resolve));
  const port = (server.address() as { port: number }).port;
  okta.server = server;
  okta.base = `http://${ownAddress()}:${port}`;
}

// ───────────────────────── integrations ─────────────────────────

/** A P-256 key in PKCS#8 PEM — the shape of Apple's .p8 sign-in key (made up, never sent to Apple as valid). */
const applePrivateKey = () =>
  generateKeyPairSync('ec', { namedCurve: 'P-256' })
    .privateKey.export({ type: 'pkcs8', format: 'pem' })
    .toString();

interface Integration {
  name: string;
  enabled: boolean;
  /** Saved again on every run (its values change per run: the fake Okta's address). */
  resave?: boolean;
  body: () => Json;
}

const INTEGRATIONS: Integration[] = [
  {
    name: 'Google sign-in (stack)',
    enabled: true,
    body: () => ({
      provider: 'Google',
      clientId: 'stack-client.apps.googleusercontent.com',
      clientSecret: 'stack-secret',
    }),
  },
  {
    name: 'GitHub sign-in (stack)',
    enabled: true,
    body: () => ({
      provider: 'GitHub',
      clientId: 'stack-github-client',
      clientSecret: 'stack-secret',
    }),
  },
  {
    name: 'Facebook sign-in (stack, off)',
    enabled: false,
    body: () => ({
      provider: 'Facebook',
      appId: 'stack-facebook-app',
      appSecret: 'stack-secret',
    }),
  },
  {
    name: 'Apple sign-in (stack)',
    enabled: true,
    body: () => ({
      provider: 'AppleSignIn',
      teamId: 'STACKTEAM1',
      appBundleId: 'test.norbix.stack',
      serviceId: 'test.norbix.stack.web',
      keyId: 'STACKKEY01',
      privateKey: applePrivateKey(),
    }),
  },
  {
    name: 'Okta sign-in (stack, fake)',
    enabled: true,
    resave: true,
    body: () => ({
      provider: 'Okta',
      domain: okta.base,
      clientId: 'stack-okta-client',
      clientSecret: 'stack-secret',
    }),
  },
];

let dev: Developer;
let apiUrl = ''; // the /echo apiUrl, e.g. http://<item>.norbix.test:5002/v3
let alice: EndUser;
let bob: EndUser;

const listIntegrations = async (d: Developer) =>
  rows(
    must(
      await d.hub('GET', '/membership/integrations'),
      'GET membership integrations',
    ),
  ).filter((x) => typeof x.integrationName === 'string');

/** The `int_…` id of a listed integration (the list row's id field name differs per shape). */
const viewIdOf = (row: Json): string => {
  const id = Object.values(row).find(
    (v) => typeof v === 'string' && v.startsWith('int_'),
  );
  if (!id)
    throw new Error(`no int_ id in ${JSON.stringify(row).slice(0, 300)}`);
  return id as string;
};

/** Save each integration once (found by name on a rerun); the fake Okta every run (new address). */
async function ensureIntegrations(d: Developer): Promise<void> {
  const existing = await listIntegrations(d);
  for (const it of INTEGRATIONS) {
    const found = existing.find((x) => x.integrationName === it.name);
    if (found && !it.resave) continue;
    must(
      await d.hub('POST', '/membership/integrations', {
        integration: {
          ...it.body(),
          ...(found ? { integrationId: viewIdOf(found) } : {}),
          integrationName: it.name,
          isEnabled: it.enabled,
        },
      }),
      `SaveMembershipIntegration ${it.name}`,
    );
  }
  await until('the sign-in integrations in the list', async () => {
    const names = (await listIntegrations(d)).map((x) => x.integrationName);
    return INTEGRATIONS.every((it) => names.includes(it.name));
  });
}

/** The https form of the stack portal as an Allowed Origin (keeps every origin already there). */
async function ensureHttpsPortalOrigin(d: Developer): Promise<void> {
  const origins = async () =>
    (
      ((
        must(
          await d.hub('GET', `/account/projects/${d.projectId}`),
          'GET project',
        ).item as Json
      )?.allowedOrigins as string[] | undefined) ?? []
    ).map((o) => o.replace(/\/+$/, ''));
  const current = await origins();
  if (current.includes(PORTAL_HTTPS)) return;
  must(
    await d.hub('PATCH', `/account/projects/${d.projectId}/settings/origins`, {
      origins: [...current, PORTAL_HTTPS],
    }),
    'UpdateProjectAllowedOrigins',
  );
  await until(`${PORTAL_HTTPS} in the allowed origins`, async () =>
    (await origins()).includes(PORTAL_HTTPS),
  );
}

/** What the public config shows as Google's redirect address (the value to register at Google). */
async function googleCallbackUrl(d: Developer): Promise<string | undefined> {
  const offered =
    (((await publicConfig(d.ctx, d.projectId)).auth as Json | undefined)
      ?.socialSignIn as Json[] | undefined) ?? [];
  return offered.find((x) => x.provider === 'google')?.callbackUrl as
    | string
    | undefined;
}

/** Save (or clear, null) the project's Admin Portal address and wait until sign-in uses it. */
async function setProjectAdminUrl(
  d: Developer,
  url: string | null,
): Promise<void> {
  must(
    await d.hub(
      'PATCH',
      `/account/projects/${d.projectId}/settings/admin-url`,
      {
        url,
      },
    ),
    `UpdateProjectAdminUrl ${url}`,
  );
  const want = url
    ? `${url}/auth/social/google/callback`
    : `${apiUrl}/membership/auth/social/google/callback/${d.projectId}/${ENV}`;
  await until(`Google's callbackUrl = ${want}`, async () =>
    (await googleCallbackUrl(d)) === want ? true : null,
  );
}

// ───────────────────────── raw calls ─────────────────────────

/** One request, redirects NOT followed, no cookie jar (Node fetch). */
async function raw(
  url: string,
  init: { method?: string; cookie?: string; body?: Json; form?: Json } = {},
) {
  const res = await fetch(url, {
    method: init.method ?? 'GET',
    redirect: 'manual',
    headers: {
      accept: 'application/json',
      'norbix-project-id': env.projectId,
      ...(init.cookie ? { cookie: init.cookie } : {}),
      ...(init.body ? { 'content-type': 'application/json' } : {}),
      ...(init.form
        ? { 'content-type': 'application/x-www-form-urlencoded' }
        : {}),
    },
    body: init.body
      ? JSON.stringify(init.body)
      : init.form
        ? new URLSearchParams(init.form as Record<string, string>).toString()
        : undefined,
  });
  const text = await res.text();
  let json: Json = {};
  try {
    json = text ? (JSON.parse(text) as Json) : {};
  } catch {
    json = { raw: text.slice(0, 300) };
  }
  return {
    status: res.status,
    location: res.headers.get('location') ?? '',
    cookies: res.headers.getSetCookie(),
    json,
  };
}

const startUrl = (
  provider: string,
  query: Record<string, string> = {},
  host = apiUrl,
) =>
  `${host}/membership/auth/social/${provider}?${new URLSearchParams({ projectId: env.projectId, ...query })}`;

/** The project host's callback (where the cookie lives and the sign-in finishes). */
const hostCallback = (provider: string) =>
  `${apiUrl}/membership/auth/social/${provider}/callback/${env.projectId}/${ENV}`;

const nbSocial = (cookies: string[]) =>
  cookies.find((c) => c.startsWith('nb_social='));
const cookieValue = (setCookie: string) => setCookie.split(';')[0];
const cookieAttr = (setCookie: string, name: string) =>
  new RegExp(`;\\s*${name}=([^;]+)`, 'i').exec(setCookie)?.[1];
const s256 = (verifier: string) =>
  createHash('sha256').update(verifier).digest('base64url');

test.beforeAll(async () => {
  await startFakeOkta();
  dev = await preparePortal();
  apiUrl = String(
    must(await apiCall('GET', '/echo'), 'GET echo').apiUrl,
  ).replace(/\/+$/, '');
  await ensureIntegrations(dev);
  await ensureHttpsPortalOrigin(dev);
  // Part 1 starts with no portal address (a rerun after a failed run may have left one).
  await setProjectAdminUrl(dev, null);
  await until('the public config offers the enabled providers', async () => {
    const offered =
      (((await publicConfig(dev.ctx, dev.projectId)).auth as Json | undefined)
        ?.socialSignIn as Json[] | undefined) ?? [];
    return ['google', 'github', 'apple', 'okta'].every((p) =>
      offered.some((x) => x.provider === p),
    );
  });
  alice = await registerEndUser(
    dev,
    `alice.${RUN}@example.test`,
    'Alice-pass-2026',
  );
  bob = await registerEndUser(
    dev,
    `bob.${RUN}@example.test`,
    'Bobby-pass-2026',
  );
});

test.afterAll(async () => {
  // Leave the project as other stack specs expect it: no portal address saved.
  if (dev) await setProjectAdminUrl(dev, null);
  await new Promise<void>((resolve) =>
    okta.server ? okta.server.close(() => resolve()) : resolve(),
  );
});

// ═════════════════════════ part 1: no portal address saved ═════════════════════════

test('the sign-in page shows a button per ENABLED integration from auth.socialSignIn', async ({
  page,
}) => {
  const offered = ((await publicConfig(dev.ctx, dev.projectId)).auth as Json)
    .socialSignIn as Json[];
  const byProvider = Object.fromEntries(
    offered.map((x) => [
      x.provider,
      { displayName: x.displayName, startPath: x.startPath },
    ]),
  );
  expect(byProvider).toEqual(
    Object.fromEntries(
      (
        [
          ['google', 'Google'],
          ['github', 'GitHub'],
          ['apple', 'Apple'],
          ['okta', 'Okta'],
        ] as const
      ).map(([slug, name]) => [
        slug,
        {
          displayName: name,
          startPath: `/v3/membership/auth/social/${slug}?projectId=${env.projectId}`,
        },
      ]),
    ),
  );

  await page.goto('/sign-in');
  for (const label of ['Google', 'GitHub', 'Apple', 'Okta']) {
    await expect(
      page.getByRole('button', { name: `Continue with ${label}` }),
    ).toBeVisible();
  }
  // the disabled Facebook integration has no button
  await expect(
    page.getByRole('button', { name: /Continue with (Facebook|Meta)/ }),
  ).toHaveCount(0);
});

for (const [label, provider, providerHost] of [
  ['Google', 'google', 'accounts.google.com'],
  ['GitHub', 'github', 'github.com'],
] as const) {
  test(`Continue with ${label}: the portal starts on the API host with PKCE; the gateway answers 302 to ${providerHost} with the project host callback and sets nb_social`, async ({
    page,
  }) => {
    let started = '';
    let verifier: string | null = null;
    let gateway: {
      status: number;
      location: string;
      setCookies: string[];
    } | null = null;

    // Stop at the start: record what the portal built, replay it with the returnUrl on https
    // (finding F1: the gateway refuses the stack portal's plain-http returnUrl), without
    // following the redirect, and never let the browser reach the provider.
    await page.route(
      (url) => url.pathname.endsWith(`/membership/auth/social/${provider}`),
      async (route) => {
        started = route.request().url();
        const replay = new URL(started);
        replay.searchParams.set(
          'returnUrl',
          replay.searchParams.get('returnUrl')!.replace(PORTAL, PORTAL_HTTPS),
        );
        const res = await route.fetch({
          url: replay.toString(),
          maxRedirects: 0,
        });
        gateway = {
          status: res.status(),
          location: res.headers().location ?? '',
          setCookies: res
            .headersArray()
            .filter((h) => h.name.toLowerCase() === 'set-cookie')
            .map((h) => h.value),
        };
        await route.fulfill({
          status: 200,
          contentType: 'text/html',
          body: '<p>stopped before the provider</p>',
        });
      },
    );

    await page.goto('/sign-in');
    await page.getByRole('button', { name: `Continue with ${label}` }).click();
    await expect
      .poll(() => gateway !== null, { message: 'the start was intercepted' })
      .toBe(true);

    // Back on the portal in the same tab: the verifier waits in sessionStorage for the return.
    await page.goto('/sign-in');
    verifier = await page.evaluate(
      (key) => window.sessionStorage.getItem(key),
      `norbix:pkce:signIn:${provider}`,
    );

    // What the portal built: {echo apiUrl host}{startPath}&returnUrl=…&codeChallenge=… — no mode.
    const start = new URL(started);
    const challenge = start.searchParams.get('codeChallenge') ?? '';
    expect({
      at: `${start.origin}${start.pathname}`,
      projectId: start.searchParams.get('projectId'),
      returnUrl: start.searchParams.get('returnUrl'),
      mode: start.searchParams.get('mode'),
      challengeIsS256: /^[A-Za-z0-9_-]{43}$/.test(challenge),
      verifierKept:
        typeof verifier === 'string' && (verifier as string).length >= 43,
      verifierMatches: verifier ? s256(verifier) === challenge : false,
    }).toEqual({
      at: `${apiUrl}/membership/auth/social/${provider}`,
      projectId: env.projectId,
      returnUrl: `${PORTAL}/oauth/callback?via=${provider}`,
      mode: null,
      challengeIsS256: true,
      verifierKept: true,
      verifierMatches: true,
    });

    // What the gateway answered: no portal address saved → the project host callback, per environment.
    const g = gateway!;
    const to = new URL(g.location);
    const cookie = nbSocial(g.setCookies) ?? '';
    expect({
      status: g.status,
      host: to.host,
      redirectUri: to.searchParams.get('redirect_uri'),
      hasState: (to.searchParams.get('state') ?? '').length > 20,
      clientId: to.searchParams.get('client_id'),
      cookieHttpOnly: /;\s*HttpOnly/i.test(cookie),
      cookiePath: cookieAttr(cookie, 'Path'),
      cookieMaxAge: cookieAttr(cookie, 'Max-Age'),
    }).toEqual({
      status: 302,
      host: providerHost,
      redirectUri: hostCallback(provider),
      hasState: true,
      clientId:
        provider === 'google'
          ? 'stack-client.apps.googleusercontent.com'
          : 'stack-github-client',
      cookieHttpOnly: true,
      cookiePath: new URL(hostCallback(provider)).pathname,
      cookieMaxAge: '600',
    });
    // The provider-side PKCE (gateway ↔ provider) is Google's; GitHub's OAuth app flow has none.
    if (provider === 'google') {
      expect({
        method: to.searchParams.get('code_challenge_method'),
        hasChallenge:
          (to.searchParams.get('code_challenge') ?? '').length >= 43,
      }).toEqual({
        method: 'S256',
        hasChallenge: true,
      });
    }
  });
}

test('without a portal address: a returnUrl on a foreign origin → 400 CM-ERRORS-MEMBERSHIP-052; no state, no cookie', async () => {
  const r = await raw(
    startUrl('google', { returnUrl: 'https://evil.example.test/steal' }),
  );
  expect({
    status: r.status,
    code: errorCodeOf({ status: r.status, json: r.json }),
    location: r.location,
    cookie: nbSocial(r.cookies) ?? null,
  }).toEqual({
    status: 400,
    code: 'CM-ERRORS-MEMBERSHIP-052',
    location: '',
    cookie: null,
  });
});

test('without a portal address and without a returnUrl → 400 CM-ERRORS-MEMBERSHIP-052 (nowhere to land)', async () => {
  const r = await raw(startUrl('google'));
  expect({
    status: r.status,
    code: errorCodeOf({ status: r.status, json: r.json }),
    cookie: nbSocial(r.cookies) ?? null,
  }).toEqual({
    status: 400,
    code: 'CM-ERRORS-MEMBERSHIP-052',
    cookie: null,
  });
});

test('a mode parameter is not part of the start any more (ignored)', async () => {
  const r = await raw(
    startUrl('google', {
      mode: 'Web',
      returnUrl: `${PORTAL_HTTPS}/oauth/callback?via=google`,
    }),
  );
  expect({ status: r.status, host: new URL(r.location).host }).toEqual({
    status: 302,
    host: 'accounts.google.com',
  });
});

test('an allowed https portal origin is accepted (302 to the provider)', async () => {
  const r = await raw(
    startUrl('google', {
      returnUrl: `${PORTAL_HTTPS}/oauth/callback?via=google`,
    }),
  );
  expect({
    status: r.status,
    host: new URL(r.location).host,
    cookie: Boolean(nbSocial(r.cookies)),
  }).toEqual({
    status: 302,
    host: 'accounts.google.com',
    cookie: true,
  });
});

test('a start on another host name hops once to the public API address (nb_hop=1), then goes to the provider', async () => {
  // The ingress also answers api.<item>.norbix.test on port 80 — not the /echo apiUrl host.
  const other = `http://api.${new URL(apiUrl).hostname}/v3`;
  const returnUrl = `${PORTAL_HTTPS}/oauth/callback?via=google`;
  const first = await raw(startUrl('google', { returnUrl }, other));
  const hop = new URL(first.location);
  expect({
    status: first.status,
    to: `${hop.origin}${hop.pathname}`,
    projectId: hop.searchParams.get('projectId'),
    marker: hop.searchParams.get('nb_hop'),
    cookie: nbSocial(first.cookies) ?? null,
  }).toEqual({
    status: 302,
    to: `${apiUrl}/membership/auth/social/google`,
    projectId: env.projectId,
    marker: '1',
    cookie: null,
  });
  const second = await raw(first.location);
  expect({
    status: second.status,
    host: new URL(second.location).host,
    cookie: Boolean(nbSocial(second.cookies)),
  }).toEqual({
    status: 302,
    host: 'accounts.google.com',
    cookie: true,
  });
});

test('a callback with a missing or wrong nb_social cookie → error=state_mismatch; the state is spent', async () => {
  const returnUrl = `${PORTAL_HTTPS}/oauth/callback?via=google`;
  const callbackOf = (location: string) => {
    const to = new URL(location);
    return `${to.searchParams.get('redirect_uri')}?code=made-up-code&state=${encodeURIComponent(to.searchParams.get('state') ?? '')}`;
  };

  // missing
  const s1 = await raw(startUrl('google', { returnUrl }));
  const missing = await raw(callbackOf(s1.location));
  // wrong
  const s2 = await raw(startUrl('google', { returnUrl }));
  const wrong = await raw(callbackOf(s2.location), {
    cookie: 'nb_social=not-the-nonce',
  });
  // the same state again, now WITH the right cookie: already spent → 051 (no page to go to)
  const again = await raw(callbackOf(s2.location), {
    cookie: cookieValue(nbSocial(s2.cookies)!),
  });

  const cleared = (cookies: string[]) =>
    /Max-Age=0/i.test(nbSocial(cookies) ?? '');
  expect({
    missing: {
      status: missing.status,
      location: missing.location,
      cleared: cleared(missing.cookies),
    },
    wrong: {
      status: wrong.status,
      location: wrong.location,
      cleared: cleared(wrong.cookies),
    },
    again: {
      status: again.status,
      code: errorCodeOf({ status: again.status, json: again.json }),
    },
  }).toEqual({
    missing: {
      status: 302,
      location: `${returnUrl}&error=state_mismatch`,
      cleared: true,
    },
    wrong: {
      status: 302,
      location: `${returnUrl}&error=state_mismatch`,
      cleared: true,
    },
    again: { status: 400, code: 'CM-ERRORS-MEMBERSHIP-051' },
  });
});

test('an exchange with a made-up code → 400 CM-ERRORS-MEMBERSHIP-051', async () => {
  const r = await apiCall('POST', '/membership/auth/social/google/exchange', {
    projectId: env.projectId,
    provider: 'google',
    code: 'made-up-code',
    codeVerifier: 'dBjftJeZ4CVP-mJ92K9jXMXwiwtNe7pKzMCIEuaLdK8',
  });
  expect({ status: r.status, code: errorCodeOf(r) }).toEqual({
    status: 400,
    code: 'CM-ERRORS-MEMBERSHIP-051',
  });
});

test('a link start for another user → 403 CM-ERRORS-MEMBERSHIP-056', async () => {
  const signIn = await apiSignIn(alice.email, alice.password);
  const token = String(signIn.json.bearerToken);
  const forBob = await apiCall(
    'POST',
    `/membership/auth/${bob.id}/link-identity/start`,
    {
      provider: 'google',
      returnUrl: `${PORTAL_HTTPS}/oauth/callback?via=google&link=1`,
    },
    { authorization: `Bearer ${token}` },
  );
  const forSelf = await apiCall(
    'POST',
    `/membership/auth/${alice.id}/link-identity/start`,
    {
      provider: 'google',
      returnUrl: `${PORTAL_HTTPS}/oauth/callback?via=google&link=1`,
    },
    { authorization: `Bearer ${token}` },
  );
  expect({
    other: { status: forBob.status, code: errorCodeOf(forBob) },
    self: {
      status: forSelf.status,
      toGoogle: String(forSelf.json.authorizeUrl ?? '').startsWith(
        'https://accounts.google.com/',
      ),
    },
  }).toEqual({
    other: { status: 403, code: 'CM-ERRORS-MEMBERSHIP-056' },
    self: { status: 200, toGoogle: true },
  });
});

// ═════════════════════════ part 2: the stack portal saved as the admin URL ═════════════════════════

test.describe('with the stack portal saved as the Admin Portal address', () => {
  test.beforeAll(async () => {
    await setProjectAdminUrl(dev, PORTAL);
  });

  test('(a) the start sends <ADMIN_URL>/auth/social/google/callback to Google; the cookie stays on the project host callback path', async () => {
    const r = await raw(startUrl('google'));
    const to = new URL(r.location);
    const cookie = nbSocial(r.cookies) ?? '';
    expect({
      status: r.status,
      host: to.host,
      redirectUri: to.searchParams.get('redirect_uri'),
      cookiePath: cookieAttr(cookie, 'Path'),
      publicConfigCallbackUrl: await googleCallbackUrl(dev),
    }).toEqual({
      status: 302,
      host: 'accounts.google.com',
      redirectUri: `${PORTAL}/auth/social/google/callback`,
      cookiePath: new URL(hostCallback('google')).pathname,
      publicConfigCallbackUrl: `${PORTAL}/auth/social/google/callback`,
    });
  });

  test('(a) a refused returnUrl now lands on the portal /oauth/callback with error=return_url_not_allowed; no cookie', async () => {
    const r = await raw(
      startUrl('google', { returnUrl: 'https://evil.example.test/steal' }),
    );
    expect({
      status: r.status,
      location: r.location,
      cookie: nbSocial(r.cookies) ?? null,
    }).toEqual({
      status: 302,
      location: `${PORTAL}/oauth/callback?error=return_url_not_allowed`,
      cookie: null,
    });
  });

  test('(b) the portal callback answers 307 to the project host callback with the query; with the start cookie the state passes (provider_error from the made-up code), without it state_mismatch', async () => {
    const forward = async (state: string) => {
      const at = await raw(
        `${PORTAL}/auth/social/google/callback?code=made-up-code&state=${encodeURIComponent(state)}`,
      );
      return at;
    };

    // with the cookie the start set
    const s1 = await raw(startUrl('google'));
    const state1 = new URL(s1.location).searchParams.get('state')!;
    const f1 = await forward(state1);
    const done1 = await raw(f1.location, {
      cookie: cookieValue(nbSocial(s1.cookies)!),
    });
    // without it
    const s2 = await raw(startUrl('google'));
    const state2 = new URL(s2.location).searchParams.get('state')!;
    const f2 = await forward(state2);
    const done2 = await raw(f2.location);

    expect({
      forward: { status: f1.status, location: f1.location },
      withCookie: { status: done1.status, location: done1.location },
      withoutCookie: { status: done2.status, location: done2.location },
    }).toEqual({
      forward: {
        status: 307,
        location: `${hostCallback('google')}?code=made-up-code&state=${encodeURIComponent(state1)}`,
      },
      // Google refuses the made-up code: the gateway got past the state and the cookie.
      withCookie: {
        status: 302,
        location: `${PORTAL}/oauth/callback?error=provider_error`,
      },
      withoutCookie: {
        status: 302,
        location: `${PORTAL}/oauth/callback?error=state_mismatch`,
      },
    });
  });

  test('(b)+(c) Okta in the browser: provider → portal callback 307 → project host callback with nb_social → no returnUrl lands on the portal /oauth/callback with a code → signed in', async ({
    page,
    context,
  }) => {
    okta.tokenCalls.length = 0;
    const hops: { url: string; status: number; method: string }[] = [];
    let callbackRequest: PwRequest | null = null;
    page.on('response', (res) =>
      hops.push({
        url: res.url(),
        status: res.status(),
        method: res.request().method(),
      }),
    );
    page.on('request', (req) => {
      if (req.url().startsWith(hostCallback('okta'))) callbackRequest = req;
    });

    // The start, as an app with no returnUrl would send it (a top-level navigation on the project host).
    await page.goto(startUrl('okta'));
    await page.waitForURL(
      (u) => u.pathname === '/oauth/callback' || u.pathname === '/',
    );

    // The cookie was set on the project host and sent to its callback.
    const sentCookie = callbackRequest
      ? ((await (callbackRequest as PwRequest).allHeaders()).cookie ?? '')
      : '';
    const landing = hops.find(
      (h) => h.url.startsWith(`${PORTAL}/oauth/callback`) && h.method === 'GET',
    );
    const portalCallback = hops.find((h) =>
      h.url.startsWith(`${PORTAL}/auth/social/okta/callback`),
    );
    const landingUrl = landing ? new URL(landing.url) : null;
    expect({
      portalCallback: portalCallback?.status,
      callbackHadCookie: /(^|;\s*)nb_social=/.test(sentCookie),
      landing: landingUrl ? `${landingUrl.origin}${landingUrl.pathname}` : null,
      provider: landingUrl?.searchParams.get('provider'),
      hasCode: (landingUrl?.searchParams.get('code') ?? '').length > 20,
      error: landingUrl?.searchParams.get('error') ?? null,
      tokenCalls: okta.tokenCalls,
    }).toEqual({
      portalCallback: 307,
      callbackHadCookie: true,
      landing: `${PORTAL}/oauth/callback`,
      provider: 'okta',
      hasCode: true,
      error: null,
      // The gateway sent the provider the same redirect address the start did: the portal's.
      tokenCalls: [
        {
          grantType: 'authorization_code',
          code: `okta-code-${RUN}`,
          redirectUri: `${PORTAL}/auth/social/okta/callback`,
          clientId: 'stack-okta-client',
        },
      ],
    });

    // The portal traded the code: the new end user is signed in.
    const token = await waitForPortalToken(page);
    expect(token.split('.').length).toBe(3);
    // The cookie has done its job: it is gone from the project host.
    expect(
      (await context.cookies(API_ORIGIN)).filter((c) => c.name === 'nb_social'),
    ).toEqual([]);
  });

  test("(b) Apple's form POST to the portal callback goes through the 307 as a POST with the form and the nb_social cookie", async ({
    page,
  }) => {
    let authorize = '';
    let startCookie = '';
    // A redirect target is not routable in Playwright, so the start itself is routed: the real
    // gateway answers (not followed), and the browser gets its Set-Cookie with Apple's page,
    // faked: the user agreed; Apple answers with response_mode=form_post.
    await page.route(
      (url) => url.pathname.endsWith('/membership/auth/social/apple'),
      async (route) => {
        const res = await route.fetch({ maxRedirects: 0 });
        authorize = res.headers().location ?? '';
        startCookie =
          res
            .headersArray()
            .find(
              (h) =>
                h.name.toLowerCase() === 'set-cookie' &&
                h.value.startsWith('nb_social='),
            )?.value ?? '';
        const q = new URL(authorize).searchParams;
        const field = (n: string, v: string) =>
          `<input type="hidden" name="${n}" value="${v.replace(/"/g, '&quot;')}">`;
        await route.fulfill({
          status: 200,
          headers: { 'content-type': 'text/html', 'set-cookie': startCookie },
          body:
            `<form id="f" method="POST" action="${q.get('redirect_uri')}">` +
            field('code', 'made-up-apple-code') +
            field('state', q.get('state') ?? '') +
            `</form>`,
        });
      },
    );

    const seen: Promise<{
      url: string;
      method: string;
      body: string;
      cookie: string;
    }>[] = [];
    page.on('request', (req) => {
      if (req.url().includes('/auth/social/apple/callback'))
        seen.push(
          req.allHeaders().then((h) => ({
            url: req.url(),
            method: req.method(),
            body: req.postData() ?? '',
            cookie: h.cookie ?? '',
          })),
        );
    });

    await page.goto(startUrl('apple'));
    // Request interception must be off before the POST is redirected: Chromium fails an
    // intercepted 307 POST with ERR_INVALID_ARGUMENT (a test-tool limit, not the portal).
    await page.unrouteAll({ behavior: 'wait' });
    await page.evaluate(() =>
      (document.getElementById('f') as HTMLFormElement).submit(),
    );
    await page.waitForURL((u) => u.pathname === '/oauth/callback');
    const landed = new URL(page.url());
    const posts = await Promise.all(seen);
    const state = new URL(authorize).searchParams.get('state') ?? '';
    const form = `code=made-up-apple-code&state=${encodeURIComponent(state)}`;

    expect({
      redirectUri: new URL(authorize).searchParams.get('redirect_uri'),
      responseMode: new URL(authorize).searchParams.get('response_mode'),
      posts: posts.map((p) => ({
        url: p.url,
        method: p.method,
        body: p.body,
        cookie: /(^|;\s*)nb_social=/.test(p.cookie),
      })),
      landed: `${landed.origin}${landed.pathname}`,
      error: landed.searchParams.get('error'),
      cookieSameSite: /;\s*SameSite=None/i.test(startCookie),
    }).toEqual({
      redirectUri: `${PORTAL}/auth/social/apple/callback`,
      responseMode: 'form_post',
      cookieSameSite: true,
      posts: [
        // the browser's POST to the portal: the cookie belongs to the project host, not here
        {
          url: `${PORTAL}/auth/social/apple/callback`,
          method: 'POST',
          body: form,
          cookie: false,
        },
        // after the 307: the same POST and body on the project host, with the cookie
        {
          url: hostCallback('apple'),
          method: 'POST',
          body: form,
          cookie: true,
        },
      ],
      landed: `${PORTAL}/oauth/callback`,
      // Apple refuses the made-up code; a lost cookie would say state_mismatch, a lost body a JSON 051.
      error: 'provider_error',
    });
  });
});

test.fixme('F1: the portal button as it is reaches the provider on the stack (http portal returnUrl)', async () => {
  // Today: refused with error=return_url_not_allowed (portal address saved) or 052 (none) —
  // SocialSignInRules.CheckReturnUrl allows plain http only on loopback, although the
  // gateway itself sends the same plain-http portal as redirect URI and default landing on
  // a plain-http install (SocialCallbackAddress.PortalCallback / PortalLanding). The portal
  // always sends returnUrl = <portal>/oauth/callback?via=<provider>. Production portals are https.
  await setProjectAdminUrl(dev, PORTAL);
  try {
    const r = await raw(
      startUrl('google', { returnUrl: `${PORTAL}/oauth/callback?via=google` }),
    );
    expect(new URL(r.location).host).toBe('accounts.google.com');
  } finally {
    await setProjectAdminUrl(dev, null);
  }
});
