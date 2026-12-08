import { expect, test } from '@playwright/test';
import { Json, must, until } from './stack-lib';
import {
  Developer,
  EndUser,
  RUN,
  allBrowserStorage,
  apiSignIn,
  fillPortalSignIn,
  preparePortal,
  registerEndUser,
  waitForPortalToken,
} from './membership-stack-lib';
import { SIGN_IN_CODE_COPY } from '../../src/features/auth/signInCode';

/**
 * The second sign-in step against the real gateway: the project asks for an
 * e-mailed 6-digit code after the password (project setting
 * RequireSignInEmailCode; Norbix Cloud → Membership → Settings →
 * Authentication). The user types the password on the portal, the code view
 * shows, a wrong code is refused on the page, "Send a new code" answers, and
 * the code from the test e-mail provider's message list signs them in. The
 * password is in no browser storage at any point.
 *
 *   gateway$ deployments/stack/stack.sh e2e-admin <item> tests/e2e/sign-in-code-stack.spec.ts
 */

test.describe.configure({ mode: 'serial' });

// The well-known place the test e-mail provider records transactional mails
// (gateway FakeTransactionalEmailLog).
const MAILS =
  '/notifications/emails/campaigns/cmp_1szWVIyZFBVQfs8YKvWBC/messages?campaignId=cmp_1szWVIyZFBVQfs8YKvWBC&campaignBatchId=cmpb_3lz30bx8TdXmzgIupiG7i&pageSize=100';

const PASSWORD = 'Rd9-quiet-Harbor-27';

let dev: Developer;
let user: EndUser;

const setSignInCode = async (on: boolean) => {
  must(
    await dev.hub('PUT', '/membership/authorization', {
      setting: 'RequireSignInEmailCode',
      requireSignInEmailCode: on,
    }),
    `RequireSignInEmailCode=${on}`,
  );
};

/** Every sign-in code e-mailed to `email` so far, oldest first. */
async function signInCodes(email: string): Promise<string[]> {
  const mails = must(
    await dev.hub('GET', MAILS),
    'the test provider message list',
  );
  const items = (((mails.list as Json | undefined)?.items ?? []) as Json[])
    .filter(
      (m) =>
        m.transactionalKind === 'SignInCode' &&
        JSON.stringify(m.recipients ?? '').includes(email),
    )
    .sort((a, b) =>
      String(a.stateChangedAt ?? '').localeCompare(
        String(b.stateChangedAt ?? ''),
      ),
    );
  return items
    .map((m) => {
      const text = String(m.body ?? '')
        .replace(/<style[\s\S]*?<\/style>/g, '')
        .replace(/<!--[\s\S]*?-->/g, '')
        .replace(/<[^>]+>/g, ' ');
      return (text.match(/\b(\d{6})\b/) ?? [])[1];
    })
    .filter((code): code is string => !!code);
}

test.beforeAll(async () => {
  dev = await preparePortal();
  // The setting needs a default e-mail provider in every environment: the
  // Email module brings the built-in test provider.
  await dev.hub('PUT', '/notifications/email/enable', {});
  await until('a default e-mail provider', async () => {
    const r = await dev.hub(
      'GET',
      '/notifications/email/integrations?pageSize=100',
    );
    return r.json.defaultIntegrationId ? r : null;
  });
  await setSignInCode(false).catch(() => undefined);
  user = await registerEndUser(
    dev,
    `tom.baker.${RUN}@bookclub.example`,
    PASSWORD,
  );
  await setSignInCode(true);
  // The gateway reads the rule from the project read model: wait until a sign-in asks.
  await until('the password sign-in asks for a code', async () => {
    const r = await apiSignIn(user.email, user.password);
    return (
      (r.json.responseStatus as Json | undefined)?.errorCode ===
      'CM-ERRORS-MEMBERSHIP-USERS-055'
    );
  });
});

test.afterAll(async () => {
  // Leave the project as the other specs expect it: the password alone signs in.
  if (dev) await setSignInCode(false).catch(() => undefined);
});

test('password → code view → wrong code → new code → the e-mailed code signs in', async ({
  page,
}) => {
  await fillPortalSignIn(page, user.email, user.password);

  // The code view, not "Invalid credentials.", and nobody is signed in.
  await expect(
    page.getByRole('heading', { name: SIGN_IN_CODE_COPY.title }),
  ).toBeVisible();
  await expect(page.getByText('Invalid credentials.')).toHaveCount(0);
  await expect(
    // The portal's own sentence with the masked address (`signInCode.sentTo`,
    // @norbix.ai/react-redux 1.36.0+), not only the gateway's message.
    page.getByText(/We sent a 6-digit code to to•+@bookclub\.example\./),
  ).toBeVisible();
  await expect(page.locator('input[name="password"]')).toHaveCount(0);
  expect(await allBrowserStorage(page)).not.toContain(PASSWORD);

  const code = await until(
    'the sign-in code e-mail',
    async () => {
      const codes = await signInCodes(user.email);
      return codes[codes.length - 1];
    },
    90_000,
  );

  // A wrong code: the gateway's sentence, still the code view.
  const wrong = String((Number(code) + 1) % 1_000_000).padStart(6, '0');
  await page.getByLabel(SIGN_IN_CODE_COPY.codeLabel).fill(wrong);
  await page.getByRole('button', { name: SIGN_IN_CODE_COPY.submit }).click();
  await expect(
    page.getByText(/code is wrong or no longer valid/i),
  ).toBeVisible();
  await expect(page.getByLabel(SIGN_IN_CODE_COPY.codeLabel)).toBeVisible();

  // "Send a new code" is the first request again; the page says so.
  await page.getByRole('button', { name: SIGN_IN_CODE_COPY.resend }).click();
  await expect(page.getByText(SIGN_IN_CODE_COPY.resent)).toBeVisible();

  // The newest code in the mailbox signs in (inside 30 seconds it is still the first one).
  const codes = await signInCodes(user.email);
  await page
    .getByLabel(SIGN_IN_CODE_COPY.codeLabel)
    .fill(codes[codes.length - 1]);
  await page.getByRole('button', { name: SIGN_IN_CODE_COPY.submit }).click();

  const token = await waitForPortalToken(page);
  expect(token.split('.')).toHaveLength(3);
  await expect(page.getByLabel(SIGN_IN_CODE_COPY.codeLabel)).toHaveCount(0);
  expect(await allBrowserStorage(page)).not.toContain(PASSWORD);
});
