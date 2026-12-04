import { expect, test } from '@playwright/test';

/**
 * The provider's callback on the portal's own address
 * (/auth/social/{provider}/callback) answers 307 to the project host's
 * callback, against the fake Norbix (fake-api-host.mjs). The fake announces no
 * per-project host, so the target is API_BASE_URL (the fake itself); the
 * project is PROJECT_ID (pr_e2e) and ENV is unset (PROD). GET keeps the query;
 * POST (Apple's form_post) keeps the method and the form.
 */

const FAKE_API = `http://127.0.0.1:${process.env.FAKE_API_PORT ?? 3198}`;
const TARGET = `${FAKE_API}/v3/membership/auth/social`;

type Callback = {
  method: string;
  provider: string;
  project: string;
  env: string;
  search: string;
  contentType: string | null;
  body: string;
};

const callbacks = async (
  request: import('@playwright/test').APIRequestContext,
): Promise<Callback[]> =>
  (
    (await (await request.get(`${FAKE_API}/__state`)).json()) as {
      socialCallbacks: Callback[];
    }
  ).socialCallbacks;

test.beforeEach(async ({ request }) => {
  const res = await request.post(`${FAKE_API}/__reset`, { data: {} });
  expect(res.ok()).toBe(true);
});

test('GET answers 307 to the project host callback with the query kept', async ({
  request,
}) => {
  const query = '?code=4%2F0Ab_c-d&state=xyz%3D%3D&scope=email+openid';
  const res = await request.get(`/auth/social/google/callback${query}`, {
    maxRedirects: 0,
  });
  expect(res.status()).toBe(307);
  expect(res.headers()['location']).toBe(
    // 127.0.0.1 is not a project host, so the project stays in the path.
    `${TARGET}/google/callback/pr_e2e/PROD${query}`,
  );
  expect(res.headers()['cache-control']).toBe('no-store');
  expect(res.headers()['referrer-policy']).toBe('no-referrer');
});

test('POST answers 307 to the same address', async ({ request }) => {
  const res = await request.post('/auth/social/apple/callback', {
    form: { code: 'abc', state: 'xyz' },
    maxRedirects: 0,
  });
  expect(res.status()).toBe(307);
  expect(res.headers()['location']).toBe(
    `${TARGET}/apple/callback/pr_e2e/PROD`,
  );
});

test('an unknown provider is 404', async ({ request }) => {
  const res = await request.get('/auth/social/myspace/callback?code=1', {
    maxRedirects: 0,
  });
  expect(res.status()).toBe(404);
});

test("the browser posts Apple's form on to the project host", async ({
  page,
  request,
}) => {
  // The "provider" page: a form_post to the portal's callback, as Apple does.
  const portal = test.info().project.use.baseURL;
  await page.setContent(`
    <form method="post" action="${portal}/auth/social/apple/callback?via=apple">
      <input name="code" value="apple-code">
      <input name="state" value="apple-state">
      <button type="submit">Continue</button>
    </form>`);
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByText('callback received')).toBeVisible();

  expect(await callbacks(request)).toEqual([
    {
      method: 'POST',
      provider: 'apple',
      project: 'pr_e2e',
      env: 'PROD',
      search: '?via=apple',
      contentType: 'application/x-www-form-urlencoded',
      body: 'code=apple-code&state=apple-state',
    },
  ]);
});
