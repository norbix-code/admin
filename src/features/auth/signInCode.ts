/**
 * The second step of the password sign-in: a 6-digit code the project e-mails
 * after a right password, when it asks for one (Norbix Cloud → Membership →
 * Settings → Authentication → "Ask for an e-mailed code after the password").
 * The words and the small decisions of the code view of the sign-in screen
 * (login.tsx), kept here so they can be tested without a browser.
 *
 * How the gateway talks: there are no routes of their own. The sign-in with a
 * right password and no code answers HTTP 401 `CM-ERRORS-MEMBERSHIP-USERS-055`
 * — a code is in the mailbox, nobody is signed in. The screen then sends the
 * SAME user name and password again with `meta.signInCode`. "Send a new code"
 * is the first request again; nothing new is sent within 30 seconds.
 *
 * The password is kept in the screen's own state only while the code view is
 * open — never in the store, in storage or in the router state.
 */
export const SIGN_IN_CODE_COPY = {
  title: 'Check your email',
  intro: (sentTo: string) =>
    `We sent a 6-digit code to ${sentTo}. Enter it to finish signing in.`,
  introNoAddress:
    'We sent a 6-digit code to your email address. Enter it to finish signing in.',
  hint: 'The code works once and for 10 minutes. Nothing after a minute? Check the spam folder.',
  codeLabel: 'Sign-in code',
  submit: 'Finish signing in',
  resend: 'Send a new code',
  resent:
    'A new code is on its way if the last one is older than 30 seconds. Only the newest code works.',
  back: 'Use a different account',
} as const;

export const SIGN_IN_CODE_REQUIRED = 'CM-ERRORS-MEMBERSHIP-USERS-055';
export const SIGN_IN_CODE_INVALID = 'CM-ERRORS-MEMBERSHIP-USERS-056';
export const SIGN_IN_CODE_LOCKED = 'CM-ERRORS-MEMBERSHIP-USERS-057';
export const SIGN_IN_CODE_TOO_MANY = 'CM-ERRORS-MEMBERSHIP-USERS-058';
export const SIGN_IN_CODE_UNAVAILABLE = 'CM-ERRORS-MEMBERSHIP-USERS-059';

/** What the screen says when the gateway sent a code but no sentence. */
const FALLBACK: Record<string, string> = {
  [SIGN_IN_CODE_INVALID]:
    'The code is wrong or no longer valid. Check the latest email, or ask for a new code.',
  [SIGN_IN_CODE_LOCKED]:
    'Too many wrong codes. Signing in with a code is locked for 30 minutes.',
  [SIGN_IN_CODE_TOO_MANY]:
    'Too many codes were sent. Wait a while before you ask for another one.',
  [SIGN_IN_CODE_UNAVAILABLE]:
    'The sign-in code could not be sent. Try again later.',
};

/** The rejected sign-in call, as `@norbix.ai/react-redux` hands it over. */
type Rejected = {
  status?: number;
  code?: string;
  errorCode?: string;
  message?: string;
  fieldErrors?: { errorCode?: string }[];
  /** Filled by newer `@norbix.ai/react-redux` releases. */
  signInCode?: { kind?: string; sentTo?: string };
};

export type SignInCodeAnswer =
  /** A code is in the mailbox: show the code view. `sentTo` may be empty. */
  | { kind: 'code-sent'; sentTo: string; message: string }
  /** The typed code is wrong or too old: stay on the code view, say so. */
  | { kind: 'wrong-code'; message: string }
  /** Locked, too many codes, or no code can be sent: say so. */
  | { kind: 'stopped'; message: string };

/**
 * What a rejected sign-in means for the second step; null when it is not about
 * the code at all (a wrong password, the network) and the usual "Invalid
 * credentials" applies.
 */
export function readSignInCodeAnswer(
  failure: unknown,
): SignInCodeAnswer | null {
  const error = (failure ?? {}) as Rejected;
  const codes = [
    error.code,
    error.errorCode,
    ...(error.fieldErrors ?? []).map((e) => e.errorCode),
  ];
  const code = [
    SIGN_IN_CODE_REQUIRED,
    SIGN_IN_CODE_INVALID,
    SIGN_IN_CODE_LOCKED,
    SIGN_IN_CODE_TOO_MANY,
    SIGN_IN_CODE_UNAVAILABLE,
  ].find((c) => codes.includes(c));
  if (!code) return null;

  const message = error.message || FALLBACK[code] || '';
  if (code === SIGN_IN_CODE_REQUIRED) {
    return {
      kind: 'code-sent',
      sentTo: error.signInCode?.sentTo ?? '',
      message,
    };
  }
  return code === SIGN_IN_CODE_INVALID
    ? { kind: 'wrong-code', message }
    : { kind: 'stopped', message };
}

/**
 * The first line of the code view. With the masked address: our own sentence.
 * Without it (an older `@norbix.ai/react-redux` drops it): the gateway's
 * sentence, which names the address; and only then the sentence with no address.
 */
export const signInCodeIntro = (
  sentTo: string,
  gatewayMessage: string,
): string =>
  sentTo
    ? SIGN_IN_CODE_COPY.intro(sentTo)
    : gatewayMessage || SIGN_IN_CODE_COPY.introNoAddress;

/** Digits only, at most six — a code pasted as "123 456" or "123-456" still works. */
export const cleanSignInCode = (typed: string | undefined): string =>
  (typed ?? '').replace(/\D/g, '').slice(0, 6);

/** The form's check: an error until six digits are there. */
export const signInCodeValidator = (typed: string | undefined) =>
  cleanSignInCode(typed).length === 6
    ? undefined
    : 'Enter the 6 digits of the code';
