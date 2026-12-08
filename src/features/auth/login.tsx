import { useEffect, useRef, useState } from 'react';
import { Form } from 'react-final-form';
import { useNavigate, Link } from 'react-router-dom';
import { AuthLayout } from '@/components/layouts';
import { Button, Alert, Spinner } from '@/components/ui';
import { TextInputField } from '@/components/forms/fields';
import { requiredValidator } from '@/components/forms/validators';
import { useLoginMutation } from '@/services/norbix';
import { useAppDispatch, useAppSelector } from '@/app/hooks';
import { signedIn, selectIsAuthenticated } from './slice';
import { PasskeySignInButton } from './passkeySignIn';
import { isWebAuthnAvailable } from './webauthn';
import { useGetLegalDocumentQuery } from '@/services/publicApi';
import { ROUTES } from '@/routes';
import type { ProjectConfig, AuthMethod } from '@/types/projectConfig';
import { selectEcho } from '@/config/slice';
import { beginPkce } from './pkce';
import { goTo } from './socialApi';
import {
  passwordChangeRequiredOf,
  type PasswordChangeState,
} from './passwordChange';
import {
  SIGN_IN_CODE_COPY,
  cleanSignInCode,
  readSignInCodeAnswer,
  signInCodeIntro,
  signInCodeValidator,
} from './signInCode';
import {
  apiHostRoot,
  socialButtons,
  socialReturnUrl,
  socialStartUrl,
} from './social';

// Label for the identifier field, derived from the project's auth methods.
const METHOD_LABEL: Record<AuthMethod, string> = {
  email: 'Email',
  phone: 'Phone',
  username: 'Username',
};

function identifierLabel(methods: AuthMethod[]): string {
  if (methods.length === 0) return 'Email';
  return methods.map((m) => METHOD_LABEL[m]).join(' or ');
}

function identifierInputType(methods: AuthMethod[]): string {
  // Only pin a strict input type when there's a single method.
  if (methods.length === 1 && methods[0] === 'email') return 'email';
  return 'text';
}

interface LoginFormValues {
  userName: string;
  password: string;
}

interface CodeFormValues {
  code: string;
}

/**
 * The code view (signInCode.ts): the project e-mailed a 6-digit code after a
 * right password. The user name and the password stay here, in this screen's
 * own state, only until the code is typed — the same two go out again with it.
 */
interface PendingCode {
  userName: string;
  password: string;
  /** The masked address; empty when the answer did not carry it. */
  sentTo: string;
  /** The gateway's own "a code was sent to …" sentence. */
  sentMessage: string;
  /** "A new code is on its way" after "Send a new code". */
  notice?: string;
  /** A wrong code, a lock, too many codes, cannot send. */
  error?: string;
}

export function Login({ config }: { config: ProjectConfig }) {
  const [login, { isLoading }] = useLoginMutation();
  // A wrong password (or any failure that is not about the code step).
  const [failed, setFailed] = useState(false);
  const [pendingCode, setPendingCode] = useState<PendingCode | null>(null);
  const dispatch = useAppDispatch();
  const navigate = useNavigate();
  const isAuthenticated = useAppSelector(selectIsAuthenticated);
  // Social sign-in starts on the real API host (echo apiUrl), not the proxy.
  const apiRoot = apiHostRoot(useAppSelector(selectEcho)?.apiUrl);

  const { passkey, methods } = config.auth;
  // One button per enabled social sign-in integration of the env; none
  // without the API host to send the browser to.
  const social = apiRoot ? socialButtons(config.auth.socialSignIn) : [];
  // Where to go once signed in: home, or the change-password step when the
  // answer says the password breaks the project's current rules. Set before
  // the token lands, so the effect below reads it in the same render.
  const next = useRef<{ to: string; state?: PasswordChangeState }>({
    to: ROUTES.HOME,
  });
  // The passkey button renders nothing without WebAuthn, so only count it when
  // the browser can use it — otherwise "or continue with" would stand alone.
  const showPasskey = passkey && isWebAuthnAvailable();
  const { termsUrl, privacyUrl } = useLegalLinks(config);

  useEffect(() => {
    if (isAuthenticated) {
      navigate(next.current.to, { replace: true, state: next.current.state });
    }
  }, [isAuthenticated, navigate]);

  // The one sign-in call of this screen: password alone, or with the code.
  const signIn = async (userName: string, password: string, code?: string) => {
    const res = await login({
      provider: 'credentials',
      userName,
      password,
      ...(code ? { meta: { signInCode: code } } : {}),
    }).unwrap();
    if (res.bearerToken) {
      if (passwordChangeRequiredOf(res)) {
        next.current = {
          to: ROUTES.SECURITY_PASSWORD,
          state: { required: true, userName },
        };
      }
      // Navigate first, as useSignInAgain does: App re-keys the provider
      // (and the router under it) on the new token, so this screen is
      // re-mounted with a fresh `next` and its effect would go home. The
      // target and its router state must already be in the history entry.
      navigate(next.current.to, {
        replace: true,
        state: next.current.state,
      });
      dispatch(
        signedIn({
          token: res.bearerToken,
          userId: res.userId ?? '',
          loginName: userName,
        }),
      );
    }
  };

  const onSubmit = async (values: LoginFormValues) => {
    setFailed(false);
    try {
      await signIn(values.userName, values.password);
    } catch (error) {
      const answer = readSignInCodeAnswer(error);
      if (answer?.kind === 'code-sent') {
        setPendingCode({
          userName: values.userName,
          password: values.password,
          sentTo: answer.sentTo,
          sentMessage: answer.message,
        });
      } else if (answer) {
        // Locked, too many codes, cannot send: the code view says why.
        setPendingCode({
          userName: values.userName,
          password: values.password,
          sentTo: '',
          sentMessage: '',
          error: answer.message,
        });
      } else {
        setFailed(true);
      }
    }
  };

  const onSubmitCode = async (values: CodeFormValues) => {
    if (!pendingCode) return;
    setPendingCode({ ...pendingCode, notice: undefined, error: undefined });
    try {
      await signIn(
        pendingCode.userName,
        pendingCode.password,
        cleanSignInCode(values.code),
      );
    } catch (error) {
      const answer = readSignInCodeAnswer(error);
      if (answer && answer.kind !== 'code-sent') {
        setPendingCode({
          ...pendingCode,
          notice: undefined,
          error: answer.message,
        });
      } else if (!answer) {
        // Not about the code any more (the password changed, the network):
        // back to the password form.
        setPendingCode(null);
        setFailed(true);
      }
    }
  };

  // "Send a new code" is the first request again: the same user name and
  // password, no code. The gateway sends nothing new within 30 seconds.
  const resendCode = async () => {
    if (!pendingCode) return;
    try {
      await signIn(pendingCode.userName, pendingCode.password);
    } catch (error) {
      const answer = readSignInCodeAnswer(error);
      if (answer?.kind === 'code-sent') {
        setPendingCode({
          ...pendingCode,
          sentTo: answer.sentTo || pendingCode.sentTo,
          sentMessage: answer.message || pendingCode.sentMessage,
          notice: SIGN_IN_CODE_COPY.resent,
          error: undefined,
        });
      } else if (answer) {
        setPendingCode({
          ...pendingCode,
          notice: undefined,
          error: answer.message,
        });
      } else {
        setPendingCode(null);
        setFailed(true);
      }
    }
  };

  // Social sign-in is a full-page navigation to the API host, which owns the
  // provider redirect and the secrets; it comes back to /oauth/callback with
  // a one-time code (callback.tsx). Each start makes a PKCE pair first: the
  // verifier stays in this tab, the challenge goes in the URL.
  // Not disabled while starting: a page restored from the back-forward
  // cache must not come back with dead buttons. A second click makes a new
  // pair, and the last navigation wins with the last verifier.
  const startSocial = async (provider: string, startPath: string) => {
    const codeChallenge = await beginPkce('signIn', provider);
    goTo(
      socialStartUrl(
        apiRoot ?? '',
        startPath,
        socialReturnUrl(window.location.origin, provider),
        codeChallenge,
      ),
    );
  };

  if (pendingCode) {
    return (
      <AuthLayout
        brandName={config.branding.displayName}
        logoUrl={config.branding.logoUrl}
      >
        <h2 className="mb-2 text-center text-xl font-semibold text-fg">
          {SIGN_IN_CODE_COPY.title}
        </h2>
        {(pendingCode.sentTo ||
          pendingCode.sentMessage ||
          !pendingCode.error) && (
          <p className="mb-4 text-center text-sm text-fg-muted">
            {signInCodeIntro(pendingCode.sentTo, pendingCode.sentMessage)}
          </p>
        )}

        {pendingCode.error && <Alert kind="error">{pendingCode.error}</Alert>}
        {pendingCode.notice && (
          <Alert kind="success">{pendingCode.notice}</Alert>
        )}

        <Form<CodeFormValues>
          onSubmit={onSubmitCode}
          initialValues={{ code: '' }}
        >
          {({ handleSubmit, submitting }) => (
            <form
              onSubmit={handleSubmit}
              className="mt-4 flex flex-col gap-4"
              noValidate
            >
              <TextInputField
                name="code"
                label={SIGN_IN_CODE_COPY.codeLabel}
                inputMode="numeric"
                autoComplete="one-time-code"
                autoFocus
                maxLength={7}
                validate={signInCodeValidator}
              />
              <p className="text-xs text-fg-subtle">{SIGN_IN_CODE_COPY.hint}</p>
              <Button type="submit" block disabled={submitting || isLoading}>
                {submitting || isLoading ? (
                  <Spinner />
                ) : (
                  SIGN_IN_CODE_COPY.submit
                )}
              </Button>
            </form>
          )}
        </Form>

        <div className="mt-6 flex justify-between text-sm">
          <button
            type="button"
            className="text-brand hover:underline disabled:opacity-50"
            disabled={isLoading}
            onClick={() => void resendCode()}
          >
            {SIGN_IN_CODE_COPY.resend}
          </button>
          <button
            type="button"
            className="text-brand hover:underline"
            onClick={() => setPendingCode(null)}
          >
            {SIGN_IN_CODE_COPY.back}
          </button>
        </div>
      </AuthLayout>
    );
  }

  return (
    <AuthLayout
      brandName={config.branding.displayName}
      logoUrl={config.branding.logoUrl}
    >
      <h2 className="mb-6 text-center text-xl font-semibold text-fg">
        Sign in to {config.branding.displayName}
      </h2>

      {failed && <Alert kind="error">Invalid credentials.</Alert>}

      <Form<LoginFormValues>
        onSubmit={onSubmit}
        initialValues={{ userName: '', password: '' }}
      >
        {({ handleSubmit, submitting }) => (
          <form
            onSubmit={handleSubmit}
            className="mt-4 flex flex-col gap-4"
            noValidate
          >
            <TextInputField
              name="userName"
              type={identifierInputType(methods)}
              label={identifierLabel(methods)}
              autoComplete="username"
              validate={requiredValidator}
            />
            {/* Required only: a password set under older, looser rules must
                still reach the gateway, which signs the user in and asks for a
                new one (meta.passwordChangeRequired). */}
            <TextInputField
              name="password"
              type="password"
              label="Password"
              autoComplete="current-password"
              validate={requiredValidator}
            />
            <Button type="submit" block disabled={submitting || isLoading}>
              {submitting || isLoading ? <Spinner /> : 'Sign in'}
            </Button>
          </form>
        )}
      </Form>

      {(social.length > 0 || showPasskey) && (
        <div className="mt-6">
          <div className="mb-4 text-center text-xs text-fg-muted">
            or continue with
          </div>
          <div className="flex flex-col gap-2">
            {showPasskey && <PasskeySignInButton />}
            {social.map((b) => (
              <Button
                key={b.provider}
                type="button"
                variant="secondary"
                block
                onClick={() => void startSocial(b.provider, b.startPath)}
              >
                Continue with {b.displayName}
              </Button>
            ))}
          </div>
        </div>
      )}

      <div className="mt-6 flex justify-between text-sm">
        <Link to={ROUTES.PASSWORD_RESET} className="text-brand hover:underline">
          Forgot password?
        </Link>
        <Link to={ROUTES.SIGN_UP} className="text-brand hover:underline">
          Create account
        </Link>
      </div>

      {(termsUrl || privacyUrl) && (
        <div className="mt-8 text-center text-xs text-fg-subtle">
          {termsUrl && (
            <a href={termsUrl} className="hover:underline">
              Terms
            </a>
          )}
          {termsUrl && privacyUrl && ' · '}
          {privacyUrl && (
            <a href={privacyUrl} className="hover:underline">
              Privacy
            </a>
          )}
        </div>
      )}
    </AuthLayout>
  );
}

/**
 * Terms / Privacy links under the sign-in form. A link set in the project
 * config wins; otherwise the portal's own /legal/* page is linked when Cloud
 * has written that document (Norbix Cloud → Project Settings → Admin Portal).
 */
function useLegalLinks(config: ProjectConfig): {
  termsUrl?: string;
  privacyUrl?: string;
} {
  const terms = useGetLegalDocumentQuery('terms', {
    skip: Boolean(config.links.termsUrl),
  });
  const privacy = useGetLegalDocumentQuery('privacy', {
    skip: Boolean(config.links.privacyUrl),
  });
  return {
    termsUrl:
      config.links.termsUrl ??
      (terms.data?.available ? ROUTES.LEGAL_TERMS : undefined),
    privacyUrl:
      config.links.privacyUrl ??
      (privacy.data?.available ? ROUTES.LEGAL_PRIVACY : undefined),
  };
}
