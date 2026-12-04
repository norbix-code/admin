// A fake Norbix API host + Hub for the chat smoke test. It stands BEHIND the
// portal's real BFF proxy (HUB_BASE_URL / API_BASE_URL point here), so the
// test also proves the proxy forwards `nb-project-id` + the bearer token and
// streams server-sent events as they are written.
//
// Shapes follow the gateway:
// camelCase JSON, `/v3/ai/chat/*`, the SSE frame `data: cmd.{event} {envelope}`.
//
//   node tests/e2e/fake-api-host.mjs            (port FAKE_API_PORT, default 3198)
//   GET  /__state   → what the portal sent (feedback, stream requests, email link tokens …)
//   GET  /__assets/logo.svg → the project's brand logo (public config logoUrl)
//   POST /__reset   → back to the first-visit state; body {"refuseStream":true}
//                     makes /event-stream answer 403 AiChatChannelRefused;
//                     {"social":true} offers Google sign-in in the public
//                     config; {"linkConflict":true} answers the link finish
//                     with 409 CM-ERRORS-MEMBERSHIP-055
//   GET  /__provider?next=… → the "provider": sends the browser on to `next`
//   PKCE: a code whose start carried `codeChallenge` is
//        exchanged / finished only with the matching `codeVerifier`, else
//        CM-ERRORS-MEMBERSHIP-058; a code started without one needs none
//   GET|POST /v3/membership/auth/social/{provider}/callback[/{project}]/{env}  (on a project host the host names the project)
//        → the provider callback the portal's /auth/social/{provider}/callback
//        forwards to (307); records method, query and raw body in
//        state.socialCallbacks
//   POST /v3/membership/userauth/recovery/magic-link/consume → token
//        "e2e-recovery-token" answers a recovery session once; anything else
//        (or a second use) is CM-ERRORS-PASSKEY-016

import { createServer } from 'node:http';
import { createHash } from 'node:crypto';

const PORT = Number(process.env.FAKE_API_PORT ?? 3198);
const PROJECT = 'pr_e2e';
const TOKEN = 'e2e-token';
const CHANNEL = `ai-chat:${PROJECT}:usr_e2e`;

// The answer the assistant streams: markdown + a norbix-view table, so the
// golden shows the output factory, not just plain text.
const REPLY = [
  '## Your last order',
  '',
  '- **Order:** #42',
  '- **Status:** left the warehouse today',
  '',
  '```norbix-view type=table',
  '[{"item":"Sneakers","qty":1,"price":"59.00"},{"item":"Socks","qty":3,"price":"9.00"}]',
  '```',
];
const TOKENS = REPLY.map((line, i) => (i === 0 ? line : `\n${line}`));

// The project's brand logo + icon, served by this host itself (no external
// URL): a small SVG — a green rounded square with "E2E" — so the branding
// golden shows a real image, not a broken-image icon.
const LOGO_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="32" viewBox="0 0 120 32"><rect width="32" height="32" rx="6" fill="#1f7a4d"/><text x="16" y="21" font-family="Arial, sans-serif" font-size="11" font-weight="700" fill="#fff" text-anchor="middle">E2E</text><text x="40" y="22" font-family="Arial, sans-serif" font-size="15" font-weight="700" fill="#1f7a4d">Shop</text></svg>`;
const LOGO_URL = `http://127.0.0.1:${PORT}/__assets/logo.svg`;

let state;
const reset = (opts = {}) => {
  state = {
    refuseStream: !!opts.refuseStream,
    social: !!opts.social,
    linkConflict: !!opts.linkConflict,
    // What the portal sent on the social routes (social sign-in spec).
    socialStarts: [],
    // Provider callbacks forwarded by the portal (social callback spec).
    socialCallbacks: [],
    socialExchanges: [],
    linkStarts: [],
    linkFinishes: [],
    // The challenge of the last sign-in start and link start (PKCE).
    signInChallenge: null,
    linkChallenge: null,
    // Passkey recovery link redemptions (social sign-in spec).
    recoveryConsumes: [],
    // Footer links of a sent email: the signed key each call carried, and
    // whether the address is unsubscribed (email link pages spec).
    emailLinkTokens: [],
    unsubscribed: false,
    sessions: [],
    entries: [],
    feedback: [],
    streamRequests: 0,
    heartbeats: 0,
    badRequests: [],
    streams: new Set(),
  };
};
reset();

const json = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

const refuse = (res, message, errorCode = 'CM-ERRORS-AI-CHAT-009') =>
  json(res, 400, {
    responseStatus: { isSuccess: false, errors: [{ message, errorCode }] },
  });

// PKCE S256 as the gateway checks it: a challenge needs the verifier whose
// base64url(SHA-256) it is; a verifier with no challenge is refused too.
const pkceMatches = (challenge, verifier) => {
  if (!challenge) return !verifier;
  if (!verifier) return false;
  return (
    createHash('sha256').update(verifier).digest('base64url') === challenge
  );
};

const readBody = (req) =>
  new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => (data += c));
    req.on('end', () => {
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch {
        resolve({});
      }
    });
  });

// The real gateway prefixes the selector with the channel the message was
// published on (`<channel>@cmd.<event>`); only cmd.onConnect comes bare.
const envelope = (eventName, payload) =>
  `data: ${CHANNEL}@cmd.${eventName} ${JSON.stringify({
    channel: 'ai-chat',
    eventName,
    projectId: PROJECT,
    createdAtUtc: '2026-09-30T10:00:00Z',
    payload,
  })}\n\n`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Run one turn: stream it to every open stream, then persist it. */
const runTurn = async (sessionId, message) => {
  const turnId = 'trn_e2e';
  const userSeq = state.entries.length + 1;
  const user = {
    kind: 'user.message',
    id: `ent_${userSeq}`,
    seq: userSeq,
    atUtc: '2026-09-30T10:00:00Z',
    text: message,
    attachments: [],
  };
  state.entries.push(user);
  const reply = {
    kind: 'assistant.text',
    id: `ent_${userSeq + 1}`,
    seq: userSeq + 1,
    atUtc: '2026-09-30T10:00:01Z',
    text: '',
    isStreaming: true,
  };

  const send = (frame) => state.streams.forEach((s) => s.write(frame));
  // The portal opens its stream after the turn response (it learns the
  // channel from it): wait for it, so the tokens really stream.
  for (let i = 0; i < 100 && state.streams.size === 0; i++) await sleep(100);
  await sleep(200);
  send(
    envelope('ai.chat.turn.started', { type: 'aiChatTurn', turnId, sessionId }),
  );
  send(
    envelope('ai.chat.progress', {
      type: 'aiChatEntry',
      step: 'ai.chat.entry',
      sessionId,
      seq: user.seq,
      entry: user,
    }),
  );
  for (const token of TOKENS) {
    await sleep(120);
    reply.text += token;
    send(
      envelope('ai.chat.turn.token', {
        type: 'aiChatTurn',
        turnId,
        sessionId,
        entryId: reply.id,
        text: token,
      }),
    );
  }
  reply.isStreaming = false;
  state.entries.push(reply);
  const session = state.sessions.find((s) => s.id === sessionId);
  if (session) session.title = 'Order status';
  send(
    envelope('ai.chat.turn.completed', {
      type: 'aiChatTurn',
      turnId,
      sessionId,
      entryId: reply.id,
      text: reply.text,
    }),
  );
};

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://127.0.0.1:${PORT}`);
  const path = url.pathname;
  const auth = req.headers.authorization;
  const project = req.headers['nb-project-id'];

  // ── test control ──
  if (path === '/__reset') {
    reset(await readBody(req));
    return json(res, 200, { ok: true });
  }
  if (path === '/__state') {
    const { streams: _streams, ...rest } = state;
    return json(res, 200, rest);
  }

  if (path === '/__assets/logo.svg') {
    res.writeHead(200, {
      'content-type': 'image/svg+xml',
      'cache-control': 'no-cache',
    });
    return res.end(LOGO_SVG);
  }

  // ── Footer links of a sent email (Hub, no auth: the signed key is the token) ──
  // `good-key` is the only valid link; anything else is refused as the gateway does.
  if (
    path === '/v3/email/preferences' ||
    path === '/v3/email/one-click-unsubscribe'
  ) {
    const token = url.searchParams.get('token') ?? '';
    state.emailLinkTokens.push(token);
    if (token !== 'good-key') {
      return json(res, 400, {
        responseStatus: {
          isSuccess: false,
          errors: [
            {
              errorCode: 'CM-ERRORS-EMAILS-024',
              message: 'This link is not valid.',
            },
          ],
        },
      });
    }
    if (path === '/v3/email/one-click-unsubscribe') {
      state.unsubscribed = true;
      return json(res, 200, { responseStatus: { isSuccess: true } });
    }
    return json(res, 200, {
      item: {
        emailAddress: 'ana@example.com',
        unsubscribedFromMarketing: state.unsubscribed,
      },
      responseStatus: { isSuccess: true },
    });
  }
  if (path === '/v3/notifications/email/preview') {
    return url.searchParams.get('hash') === 'good-key'
      ? json(res, 200, {
          subject: 'Your order shipped',
          body: '<h1>Order #42</h1><p>On its way.</p>',
        })
      : json(res, 400, {
          responseStatus: {
            errors: [{ errorCode: 'CM-ERRORS-NOTIFICATIONS-PREVIEW-002' }],
          },
        });
  }

  // ── the provider's callback on the project host (forwarded by the portal) ──
  const callback =
    /^\/v3\/membership\/auth\/social\/([a-z]+)\/callback\/(?:([^/]+)\/)?([^/]+)$/.exec(
      path,
    );
  if (callback) {
    const body = await new Promise((resolve) => {
      let data = '';
      req.on('data', (c) => (data += c));
      req.on('end', () => resolve(data));
    });
    state.socialCallbacks.push({
      method: req.method,
      provider: callback[1],
      project: callback[2] ?? null,
      env: callback[3],
      search: url.search,
      contentType: req.headers['content-type'] ?? null,
      body,
    });
    res.writeHead(200, { 'content-type': 'text/plain' });
    return res.end('callback received');
  }

  // ── Hub /echo + public project config (no auth) ──
  if (path === '/v3/echo') {
    return json(res, 200, {
      apiUrl: `http://127.0.0.1:${PORT}/v3`,
      apiVersion: 'v3',
      release: 'Community',
      runtime: 'Development',
      regions: [],
    });
  }
  if (path === `/v3/public/projects/${PROJECT}/config`) {
    return json(res, 200, {
      displayName: 'E2E Shop',
      // Brand exposed: logo + icon only. No colours, so the chat goldens keep
      // the default token colours.
      branding: {
        displayName: 'E2E Shop',
        logoUrl: LOGO_URL,
        iconUrl: LOGO_URL,
      },
      auth: {
        socialProviders: state.social ? ['google'] : [],
        socialSignIn: state.social
          ? [
              {
                provider: 'google',
                displayName: 'Google',
                startPath: `/v3/membership/auth/social/google?projectId=${PROJECT}`,
              },
            ]
          : [],
        passkey: false,
      },
      aiChat: {
        enabled: true,
        assistants: [
          {
            id: 'ast_support',
            name: 'Support',
            welcome: 'Hi! Ask me about your orders.',
          },
          {
            id: 'ast_billing',
            name: 'Billing',
            welcome: 'Questions about invoices?',
          },
        ],
      },
    });
  }

  // ── realtime ──
  if (path === '/event-stream') {
    state.streamRequests += 1;
    if (auth !== `Bearer ${TOKEN}`) return json(res, 401, {});
    const channel = url.searchParams.get('channels');
    if (state.refuseStream || channel !== CHANNEL) {
      return json(res, 403, {
        responseStatus: {
          errorCode: 'AiChatChannelRefused',
          message: `Not authorized for channel '${channel}'. Do not retry.`,
        },
      });
    }
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
    });
    res.write(
      `data: cmd.onConnect ${JSON.stringify({
        id: 'sub_e2e',
        heartbeatUrl: `http://127.0.0.1:${PORT}/event-heartbeat?id=sub_e2e`,
        heartbeatIntervalMs: 2000,
      })}\n\n`,
    );
    state.streams.add(res);
    req.on('close', () => state.streams.delete(res));
    return;
  }
  if (path === '/event-heartbeat') {
    state.heartbeats += 1;
    return json(res, 200, {});
  }

  // ── /v3/ai/chat/* — the caller must be signed in and scoped to the project ──
  if (path.startsWith('/v3/ai/chat')) {
    if (auth !== `Bearer ${TOKEN}` || project !== PROJECT) {
      state.badRequests.push({ path, auth: !!auth, project: project ?? null });
      return refuse(res, 'No project on the request.', 'CM-ERRORS-AI-CHAT-001');
    }

    if (path === '/v3/ai/chat/availability') {
      return json(res, 200, {
        enabled: true,
        available: true,
        defaultAssistantId: 'ast_support',
        assistants: [
          {
            id: 'ast_support',
            name: 'Support',
            welcomeMessage: 'Hi! Ask me about your orders.',
            isDefault: true,
            memoryEnabled: true,
          },
          {
            id: 'ast_billing',
            name: 'Billing',
            welcomeMessage: 'Questions about invoices?',
            isDefault: false,
            memoryEnabled: false,
          },
        ],
      });
    }
    if (path === '/v3/ai/chat/sessions' && req.method === 'GET') {
      return json(res, 200, { sessions: state.sessions });
    }
    if (path === '/v3/ai/chat/turn' && req.method === 'POST') {
      const body = await readBody(req);
      if (!body.message?.trim()) return refuse(res, 'Write a message first.');
      let sessionId = body.sessionId;
      if (!sessionId) {
        sessionId = 'aics_e2e';
        state.sessions.unshift({
          id: sessionId,
          assistantId: body.assistantId ?? 'ast_support',
          title: null,
          isPinned: false,
          isArchived: false,
          lastSeq: 0,
          createdAtUtc: '2026-09-30T10:00:00Z',
          updatedAtUtc: '2026-09-30T10:00:00Z',
        });
      }
      void runTurn(sessionId, body.message);
      return json(res, 200, { turnId: 'trn_e2e', sessionId, channel: CHANNEL });
    }
    const entries = /^\/v3\/ai\/chat\/sessions\/([^/]+)\/entries$/.exec(path);
    if (entries && req.method === 'GET') {
      return json(res, 200, {
        sessionId: entries[1],
        entries: state.entries,
        lastSeq: state.entries.length,
        hasMore: false,
      });
    }
    const feedback =
      /^\/v3\/ai\/chat\/sessions\/([^/]+)\/entries\/([^/]+)\/feedback$/.exec(
        path,
      );
    if (feedback && req.method === 'PUT') {
      const body = await readBody(req);
      state.feedback.push({ entryId: feedback[2], feedback: body.feedback });
      const entry = state.entries.find((e) => e.id === feedback[2]);
      if (entry) entry.feedback = body.feedback || null;
      return json(res, 200, {});
    }
    const pin = /^\/v3\/ai\/chat\/sessions\/([^/]+)\/pin$/.exec(path);
    if (pin && req.method === 'PUT') {
      const body = await readBody(req);
      const s = state.sessions.find((x) => x.id === pin[1]);
      if (s) s.isPinned = !!body.pinned;
      return json(res, 200, {});
    }
    if (path === '/v3/ai/chat/memory' && req.method === 'GET') {
      return json(res, 200, {
        notes: [
          {
            id: 'mem_1',
            sessionId: 'aics_old',
            kind: 'preference',
            text: 'Prefers delivery to the office.',
            createdAtUtc: '2026-09-29T09:00:00Z',
          },
        ],
      });
    }
  }

  // ── Passkey recovery link (MembershipPortalLinks.MagicLink) ──
  if (
    path === '/v3/membership/userauth/recovery/magic-link/consume' &&
    req.method === 'POST'
  ) {
    const body = await readBody(req);
    const used = state.recoveryConsumes.some((c) => c.ok);
    const ok = body.token === 'e2e-recovery-token' && !used;
    state.recoveryConsumes.push({
      token: body.token,
      authorization: auth ?? null,
      project: req.headers['norbix-project-id'] ?? null,
      ok,
    });
    if (!ok) {
      return refuse(
        res,
        'The recovery link is invalid or has already been used',
        'CM-ERRORS-PASSKEY-016',
      );
    }
    return json(res, 200, {
      accessToken: 'e2e-recovery-session',
      refreshToken: 'e2e-refresh',
      expiresInSeconds: 900,
      remainingCodes: 0,
    });
  }

  // ── Social sign-in + link identity (gateway feat/membership-social) ──
  // The start is a browser navigation straight to this host (not through the
  // portal proxy): answer what the gateway answers after the provider round,
  // a redirect to the return page with a one-time code.
  const socialStart = /^\/v3\/membership\/auth\/social\/([a-z]+)$/.exec(path);
  if (socialStart && req.method === 'GET') {
    const returnUrl = url.searchParams.get('returnUrl') ?? '';
    state.signInChallenge = url.searchParams.get('codeChallenge');
    state.socialStarts.push({
      provider: socialStart[1],
      projectId: url.searchParams.get('projectId'),
      returnUrl,
      codeChallenge: state.signInChallenge,
    });
    const back = new URL(returnUrl);
    back.searchParams.set('code', 'e2e-social-code');
    back.searchParams.set('provider', socialStart[1]);
    res.writeHead(302, {
      location: back.toString(),
      'cache-control': 'no-store',
    });
    return res.end();
  }
  if (path === '/__provider') {
    res.writeHead(302, { location: url.searchParams.get('next') ?? '/' });
    return res.end();
  }
  const exchange = /^\/v3\/membership\/auth\/social\/([a-z]+)\/exchange$/.exec(
    path,
  );
  if (exchange && req.method === 'POST') {
    const body = await readBody(req);
    state.socialExchanges.push({
      provider: exchange[1],
      code: body.code,
      codeVerifier: body.codeVerifier ?? null,
      authorization: auth ?? null,
      project: req.headers['norbix-project-id'] ?? null,
    });
    if (body.code !== 'e2e-social-code') {
      return refuse(res, 'expired', 'CM-ERRORS-MEMBERSHIP-051');
    }
    if (!pkceMatches(state.signInChallenge, body.codeVerifier)) {
      return refuse(res, 'verifier mismatch', 'CM-ERRORS-MEMBERSHIP-058');
    }
    return json(res, 200, {
      bearerToken: TOKEN,
      userId: 'usr_e2e',
      displayName: 'E2E User',
      meta: { credentialVersion: 'v0' },
    });
  }
  const linkStart =
    /^\/v3\/membership\/auth\/([^/]+)\/link-identity\/start$/.exec(path);
  if (linkStart && req.method === 'POST') {
    const body = await readBody(req);
    state.linkChallenge = body.codeChallenge ?? null;
    state.linkStarts.push({
      userId: linkStart[1],
      ...body,
      authorization: auth ?? null,
    });
    const back = new URL(body.returnUrl);
    back.searchParams.set('intent', 'link');
    back.searchParams.set('code', 'e2e-link-code');
    back.searchParams.set('provider', body.provider);
    return json(res, 200, {
      authorizeUrl: `http://127.0.0.1:${PORT}/__provider?next=${encodeURIComponent(back.toString())}`,
    });
  }
  const linkFinish = /^\/v3\/membership\/auth\/([^/]+)\/link-identity$/.exec(
    path,
  );
  if (linkFinish && req.method === 'POST') {
    const body = await readBody(req);
    state.linkFinishes.push({
      userId: linkFinish[1],
      ...body,
      authorization: auth ?? null,
    });
    if (!pkceMatches(state.linkChallenge, body.codeVerifier)) {
      return refuse(res, 'verifier mismatch', 'CM-ERRORS-MEMBERSHIP-058');
    }
    if (state.linkConflict) {
      return json(res, 409, {
        responseStatus: {
          isSuccess: false,
          errors: [
            {
              message: 'The provider account is linked to another user.',
              errorCode: 'CM-ERRORS-MEMBERSHIP-055',
            },
          ],
        },
      });
    }
    return json(res, 200, {});
  }

  json(res, 404, {
    responseStatus: { isSuccess: false, errors: [{ message: 'Not found' }] },
  });
});

server.listen(PORT, '127.0.0.1', () => {
  console.warn(`fake API host on http://127.0.0.1:${PORT}`);
});
