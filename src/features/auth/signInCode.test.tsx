// @vitest-environment jsdom
// The second step of the password sign-in: the project e-mailed a 6-digit code
// (gateway docs/tasks/enduser-signin-email-code.md). The sign-in call is a
// script of answers; what the screen shows and what it sends is under test.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { combineReducers, configureStore } from '@reduxjs/toolkit';
import { Provider } from 'react-redux';
import { MemoryRouter } from 'react-router-dom';
import auth from '@/features/auth/slice';
import config from '@/config/slice';
import project from '@/features/project/slice';
import type { ProjectConfig } from '@/types/projectConfig';
import {
  SIGN_IN_CODE_COPY,
  cleanSignInCode,
  readSignInCodeAnswer,
  signInCodeIntro,
  signInCodeValidator,
} from './signInCode';

type Answer =
  | { ok: Record<string, unknown> }
  | { fail: Record<string, unknown> };
const calls = vi.hoisted(() => ({
  sent: [] as Record<string, unknown>[],
  answers: [] as unknown[],
}));

vi.mock('@/services/publicApi', () => ({
  useGetLegalDocumentQuery: (kind: string) => ({
    data: { kind, body: '', available: false },
  }),
}));

vi.mock('@/services/norbix', () => ({
  useLoginMutation: () => [
    (request: Record<string, unknown>) => {
      calls.sent.push(request);
      const answer = calls.answers.shift() as Answer | undefined;
      return {
        unwrap: async () => {
          if (answer && 'ok' in answer) return answer.ok;
          throw answer && 'fail' in answer
            ? answer.fail
            : new Error('no scripted answer');
        },
      };
    },
    { isLoading: false, isError: false },
  ],
  usePasskeyAuthenticationOptionsMutation: () => [vi.fn()],
  useVerifyPasskeyAuthenticationMutation: () => [vi.fn()],
}));

const { Login } = await import('./login');

const CONFIG = {
  projectId: 'pr_1',
  branding: { displayName: 'Book Club' },
  auth: {
    socialProviders: [],
    passkey: false,
    methods: ['email'],
    passwordPolicy: { minLength: 3 },
    fromProject: false,
  },
  links: {},
} as ProjectConfig;

const SENT =
  'A sign-in code was sent to to•••@bookclub.example. Enter it to finish signing in.';
// The rejected call as the published @norbix.ai/react-redux hands it over (no masked address) …
const codeNeeded = {
  fail: {
    status: 401,
    code: 'CM-ERRORS-MEMBERSHIP-USERS-055',
    message: SENT,
    fieldErrors: [],
  },
};
// … and as the release with `signInCode` does.
const codeNeededNew = {
  fail: {
    ...codeNeeded.fail,
    signInCode: {
      kind: 'codeNeeded',
      method: 'EmailCode',
      sentTo: 'to•••@bookclub.example',
    },
  },
};
const refusal = (number: string, message: string) => ({
  fail: {
    status: 401,
    code: `CM-ERRORS-MEMBERSHIP-USERS-${number}`,
    message,
    fieldErrors: [],
  },
});

let store: ReturnType<typeof configureStore>;

const open = () => {
  store = configureStore({
    reducer: combineReducers({ auth, config, project }),
  });
  return render(
    <Provider store={store}>
      <MemoryRouter>
        <Login config={CONFIG} />
      </MemoryRouter>
    </Provider>,
  );
};

const typePassword = async () => {
  fireEvent.change(screen.getByLabelText('Email'), {
    target: { value: 'tom.baker@bookclub.example' },
  });
  fireEvent.change(screen.getByLabelText('Password'), {
    target: { value: 'Rd9-quiet-Harbor-27' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
};

const typeCode = (code: string) => {
  fireEvent.change(screen.getByLabelText(SIGN_IN_CODE_COPY.codeLabel), {
    target: { value: code },
  });
  fireEvent.click(
    screen.getByRole('button', { name: SIGN_IN_CODE_COPY.submit }),
  );
};

beforeEach(() => {
  calls.sent.length = 0;
  calls.answers.length = 0;
});

afterEach(() => cleanup());

describe('the code view of the sign-in screen', () => {
  it('a right password shows the code view; the code goes out with the same user name and password', async () => {
    calls.answers.push(codeNeededNew, {
      ok: { bearerToken: 'h.p.s', userId: 'usr_1' },
    });
    open();
    await typePassword();

    await screen.findByText(SIGN_IN_CODE_COPY.title);
    expect(
      screen.getByText(
        'We sent a 6-digit code to to•••@bookclub.example. Enter it to finish signing in.',
      ),
    ).toBeTruthy();
    expect(screen.queryByText('Invalid credentials.')).toBeNull();
    expect(screen.queryByLabelText('Password')).toBeNull();

    typeCode('123 456');

    await waitFor(() => expect(calls.sent).toHaveLength(2));
    expect(calls.sent).toEqual([
      {
        provider: 'credentials',
        userName: 'tom.baker@bookclub.example',
        password: 'Rd9-quiet-Harbor-27',
      },
      {
        provider: 'credentials',
        userName: 'tom.baker@bookclub.example',
        password: 'Rd9-quiet-Harbor-27',
        meta: { signInCode: '123456' },
      },
    ]);
    await waitFor(() =>
      expect(
        (store.getState() as { auth: { token?: string } }).auth.token,
      ).toBe('h.p.s'),
    );
    // The password is nowhere in the store.
    expect(JSON.stringify(store.getState())).not.toContain(
      'Rd9-quiet-Harbor-27',
    );
  });

  it('without the masked address the gateway sentence is shown as it comes', async () => {
    calls.answers.push(codeNeeded);
    open();
    await typePassword();

    expect(await screen.findByText(SENT)).toBeTruthy();
  });

  it('a wrong code stays on the code view and says so; nothing is sent for fewer than six digits', async () => {
    calls.answers.push(
      codeNeeded,
      refusal(
        '056',
        'The sign-in code is wrong or no longer valid. Check the latest e-mail, or ask for a new code.',
      ),
    );
    open();
    await typePassword();
    await screen.findByText(SIGN_IN_CODE_COPY.title);

    typeCode('123');
    expect(
      await screen.findByText('Enter the 6 digits of the code'),
    ).toBeTruthy();
    expect(calls.sent).toHaveLength(1);

    typeCode('654321');
    expect(
      await screen.findByText(
        'The sign-in code is wrong or no longer valid. Check the latest e-mail, or ask for a new code.',
      ),
    ).toBeTruthy();
    expect(screen.getByLabelText(SIGN_IN_CODE_COPY.codeLabel)).toBeTruthy();
  });

  it('"Send a new code" is the first request again, and the lock and too-many answers are shown', async () => {
    calls.answers.push(
      codeNeeded,
      codeNeeded,
      refusal(
        '058',
        'Too many sign-in codes were requested. Try again in 30 minutes.',
      ),
      refusal(
        '057',
        'Too many wrong codes. Sign-in with a code is locked for 30 minutes.',
      ),
    );
    open();
    await typePassword();
    await screen.findByText(SIGN_IN_CODE_COPY.title);

    fireEvent.click(
      screen.getByRole('button', { name: SIGN_IN_CODE_COPY.resend }),
    );
    expect(await screen.findByText(SIGN_IN_CODE_COPY.resent)).toBeTruthy();
    expect(calls.sent[1]).toEqual({
      provider: 'credentials',
      userName: 'tom.baker@bookclub.example',
      password: 'Rd9-quiet-Harbor-27',
    });

    fireEvent.click(
      screen.getByRole('button', { name: SIGN_IN_CODE_COPY.resend }),
    );
    expect(
      await screen.findByText(
        'Too many sign-in codes were requested. Try again in 30 minutes.',
      ),
    ).toBeTruthy();
    expect(screen.queryByText(SIGN_IN_CODE_COPY.resent)).toBeNull();

    typeCode('111111');
    expect(
      await screen.findByText(
        'Too many wrong codes. Sign-in with a code is locked for 30 minutes.',
      ),
    ).toBeTruthy();
  });

  it('"Use a different account" goes back to an empty password form', async () => {
    calls.answers.push(codeNeeded);
    open();
    await typePassword();
    await screen.findByText(SIGN_IN_CODE_COPY.title);

    fireEvent.click(
      screen.getByRole('button', { name: SIGN_IN_CODE_COPY.back }),
    );

    expect((screen.getByLabelText('Password') as HTMLInputElement).value).toBe(
      '',
    );
    expect(screen.queryByText(SIGN_IN_CODE_COPY.title)).toBeNull();
  });

  it('a wrong password still says "Invalid credentials."', async () => {
    calls.answers.push({
      fail: {
        status: 401,
        code: 'Unauthorized',
        message: 'Invalid Username or Password',
        fieldErrors: [],
      },
    });
    open();
    await typePassword();

    expect(await screen.findByText('Invalid credentials.')).toBeTruthy();
    expect(screen.queryByText(SIGN_IN_CODE_COPY.title)).toBeNull();
  });
});

describe('signInCode helpers', () => {
  it('reads each gateway answer', () => {
    expect(readSignInCodeAnswer(codeNeededNew.fail)).toEqual({
      kind: 'code-sent',
      sentTo: 'to•••@bookclub.example',
      message: SENT,
    });
    expect(readSignInCodeAnswer(codeNeeded.fail)).toEqual({
      kind: 'code-sent',
      sentTo: '',
      message: SENT,
    });
    expect(readSignInCodeAnswer(refusal('056', 'Wrong.').fail)).toEqual({
      kind: 'wrong-code',
      message: 'Wrong.',
    });
    expect(readSignInCodeAnswer(refusal('057', 'Locked.').fail)).toEqual({
      kind: 'stopped',
      message: 'Locked.',
    });
    expect(readSignInCodeAnswer(refusal('058', 'Too many.').fail)).toEqual({
      kind: 'stopped',
      message: 'Too many.',
    });
    expect(readSignInCodeAnswer(refusal('059', '').fail)).toEqual({
      kind: 'stopped',
      message: 'The sign-in code could not be sent. Try again later.',
    });
    expect(
      readSignInCodeAnswer({ status: 401, code: 'Unauthorized' }),
    ).toBeNull();
    expect(readSignInCodeAnswer(undefined)).toBeNull();
  });

  it('cleans and checks a typed code, and picks the first line', () => {
    expect(cleanSignInCode('123-456')).toBe('123456');
    expect(cleanSignInCode(' 12 34 56 78 ')).toBe('123456');
    expect(signInCodeValidator('12345')).toBe('Enter the 6 digits of the code');
    expect(signInCodeValidator('123 456')).toBeUndefined();
    expect(signInCodeIntro('an•••@example.com', SENT)).toBe(
      'We sent a 6-digit code to an•••@example.com. Enter it to finish signing in.',
    );
    expect(signInCodeIntro('', SENT)).toBe(SENT);
    expect(signInCodeIntro('', '')).toBe(SIGN_IN_CODE_COPY.introNoAddress);
  });
});
