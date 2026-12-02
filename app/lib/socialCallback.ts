// Checks for the social sign-in callback route
// (app/auth/social/[provider]/callback/route.ts).

/** The providers the gateway signs in with. Anything else is a 404. */
export const SOCIAL_PROVIDERS = [
  'google',
  'apple',
  'facebook',
  'microsoft',
  'okta',
  'github',
  'x',
] as const;

const PROVIDER = /^[a-z]+$/;
const ENV_NAME = /^[A-Z0-9_-]{1,64}$/;

/** The provider name when it is one the gateway knows, else null. */
export function knownProvider(raw: string | undefined): string | null {
  if (!raw || !PROVIDER.test(raw)) return null;
  return (SOCIAL_PROVIDERS as readonly string[]).includes(raw) ? raw : null;
}

/**
 * The Norbix environment of this portal: ENV, upper-case; PROD when unset.
 * Null when ENV is set to something that is not an environment name.
 */
export function portalEnv(raw: string | undefined): string | null {
  const value = raw?.trim().toUpperCase();
  if (!value) return 'PROD';
  return ENV_NAME.test(value) ? value : null;
}
