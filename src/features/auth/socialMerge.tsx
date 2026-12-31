import { useState } from 'react';
import { Form } from 'react-final-form';
import { Link, useNavigate } from 'react-router-dom';
import { useAppDispatch, useAppSelector } from '@/app/hooks';
import { Alert, Button, Spinner } from '@/components/ui';
import { TextInputField } from '@/components/forms/fields';
import { requiredValidator } from '@/components/forms/validators';
import { selectProjectConfig } from '@/features/project/slice';
import { ROUTES } from '@/routes';
import { signedIn } from './slice';
import { mergeErrorMessage, providerLabel } from './social';
import { mergeSocialSignIn } from './socialApi';

interface Values {
  password: string;
}

/**
 * The merge step of a social sign-in (gateway docs/tasks/social-merge-step.md,
 * owner 2026-12-31). The person signed up with e-mail + password here, never
 * verified the e-mail, then pressed "Continue with Google" with the same
 * e-mail. Norbix proved the e-mail but not the account: this screen asks for
 * that account's password once. The right password verifies the e-mail,
 * connects the provider to the account and signs the person in like a
 * password sign-in. A wrong one says how many tries are left (5 per ticket,
 * each counting toward the account's lockout); after the last, or when the
 * ticket is used up or expired, the person starts the sign-in again.
 */
export function SocialMergeStep({
  provider,
  ticket,
  email,
  codeVerifier,
}: {
  provider: string;
  ticket: string;
  email: string;
  codeVerifier?: string;
}) {
  const dispatch = useAppDispatch();
  const navigate = useNavigate();
  const buttons = useAppSelector(selectProjectConfig)?.auth.socialSignIn ?? [];
  const name = providerLabel(provider, buttons);
  const [failure, setFailure] = useState<string | null>(null);
  const [startOver, setStartOver] = useState(false);

  const onSubmit = async (values: Values) => {
    setFailure(null);
    try {
      const res = await mergeSocialSignIn(
        provider,
        ticket,
        values.password,
        codeVerifier,
      );
      // Navigate first, as the callback does for a sign-in code: the provider
      // re-mounts the routes on a new token.
      navigate(ROUTES.HOME, { replace: true });
      dispatch(signedIn({ token: res.bearerToken, userId: res.userId ?? '' }));
    } catch (err) {
      const refusal = mergeErrorMessage(err, provider, buttons);
      setFailure(refusal.message);
      if (refusal.startOver) setStartOver(true);
    }
  };

  return (
    <>
      <h2 className="mb-2 text-center text-xl font-semibold text-fg">
        This e-mail already has an account
      </h2>
      <p className="mb-4 text-center text-sm text-fg-muted">
        {email ? (
          <>
            <span className="font-medium text-fg">{email}</span> signed up with
            a password.{' '}
          </>
        ) : null}
        Enter its password to connect {name} to it. After that, both ways sign
        you in.
      </p>
      {failure && <Alert kind="error">{failure}</Alert>}
      {startOver ? (
        <div className="mt-6 flex justify-center">
          <Link
            to={ROUTES.SIGN_IN}
            className="inline-flex items-center justify-center rounded-token bg-brand px-4 py-2 text-sm font-medium text-brand-fg transition hover:bg-brand-hover"
          >
            Start again
          </Link>
        </div>
      ) : (
        <Form<Values> onSubmit={onSubmit} initialValues={{ password: '' }}>
          {({ handleSubmit, submitting }) => (
            <form
              onSubmit={handleSubmit}
              className="mt-4 flex flex-col gap-4"
              noValidate
            >
              <TextInputField
                name="password"
                type="password"
                label="Password"
                autoComplete="current-password"
                autoFocus
                validate={requiredValidator}
              />
              <Button type="submit" block disabled={submitting}>
                {submitting ? <Spinner /> : `Connect ${name}`}
              </Button>
              <p className="text-center text-xs text-fg-subtle">
                Forgot it?{' '}
                <Link to={ROUTES.SIGN_IN} className="underline">
                  Sign in another way
                </Link>
              </p>
            </form>
          )}
        </Form>
      )}
    </>
  );
}
