// The social sign-in provider's callback, on the portal's own address.
//
//   provider → https://<portal>/auth/social/<provider>/callback?code=…&state=…
//            → 307 https://pr-<hex>.api.<domain>/v3/membership/auth/social/<provider>/callback/<ENV>?code=…&state=…
//              (no project hosts: <API_BASE_URL>/v3/membership/auth/social/<provider>/callback/<projectId>/<ENV>)
//
// The project host names the project, so the path carries only the environment (gateway, owner 2026-12-04).
//
// The customer registers only their own portal address at the provider
// (Google, Apple, …). The gateway sends this address as `redirect_uri` when the
// environment has an Admin Portal URL saved, and this route sends the browser
// on to the project's API host, where the sign-in finishes. The browser goes
// there itself (a redirect, not a proxy): the short-lived sign-in cookie lives
// on the project host, so only the browser can bring it along.
//
// 307 keeps the method and the body: Apple calls back with a form POST
// (response_mode=form_post), and the browser posts the same form again to the
// project host. The query is kept as it came.
//
// The target is built only from the server's settings (PROJECT_ID, ENV, the
// Hub's apiUrlTemplate, API_BASE_URL) and the checked provider name — never
// from the request's Host header. Should the Hub announce no project-host
// template (staging without its wildcard certificate, local stacks), the
// target is API_BASE_URL with the project in the path, the old shape
// (app/lib/projectApi.ts). The project host is used whenever the
// Hub announces one, even when API_BASE_URL is an in-network address: the
// browser follows this redirect, not the server.
import { NextRequest } from 'next/server';
import { publicApiBaseForProject } from '../../../../lib/projectApi';
import {
  notSetUpResponse,
  readyPortalSetup,
} from '../../../../lib/portalSetup';
import { knownProvider, portalEnv } from '../../../../lib/socialCallback';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const HEADERS = {
  'cache-control': 'no-store',
  'referrer-policy': 'no-referrer',
};

async function handle(
  req: NextRequest,
  ctx: { params: Promise<{ provider: string }> },
): Promise<Response> {
  const provider = knownProvider((await ctx.params).provider);
  if (!provider) {
    return Response.json(
      { error: 'unknown-provider' },
      { status: 404, headers: HEADERS },
    );
  }

  const setup = readyPortalSetup();
  if (!setup) return notSetUpResponse();

  const env = portalEnv(process.env.ENV);
  if (!env) {
    return Response.json(
      {
        error: 'portal-not-set-up',
        missing: ['ENV'],
        message:
          'ENV is not an environment name. Use letters, digits, "-" or "_", for example PROD.',
      },
      { status: 503, headers: HEADERS },
    );
  }

  const base = await publicApiBaseForProject(setup.projectId);
  const search = new URL(req.url).search; // kept exactly as it came
  const callback = `${base}/v3/membership/auth/social/${provider}/callback`;
  // On the project's own host the host names the project, so the path carries only the environment; an install
  // without project hosts keeps the project in the path (the gateway serves both).
  const onProjectHost = /^pr-[0-9a-f]{32}\./i.test(new URL(callback).hostname);
  const location = onProjectHost
    ? `${callback}/${env}${search}`
    : `${callback}/${encodeURIComponent(setup.projectId)}/${env}${search}`;

  return new Response(null, {
    status: 307,
    headers: { ...HEADERS, location },
  });
}

export const GET = handle;
export const POST = handle;
