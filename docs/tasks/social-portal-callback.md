# Social sign-in callback on the portal
This file: /Users/djovaisas/Projects/norbix/worktrees/admin/feat/social-portal-callback/docs/tasks/social-portal-callback.md (branch feat/social-portal-callback)

## Goal
The sign-in provider (Google, Apple, …) calls back to the customer's own portal address, and the portal sends the browser on to the project's API host with a 307.
Not in scope: the gateway side (it builds the new `redirect_uri`; built in parallel, gateway branch feat/social-portal-native), Cloud, SDKs.

Design: /Users/djovaisas/Projects/norbix/worktrees/gateway/feat/social-portal-native/docs/tasks/social-portal-native.md (section A, branch feat/social-portal-native).

## Plan
1. [done] feat(admin:auth:social): route `/auth/social/[provider]/callback` (GET and POST) answers 307 to `https://pr-<hex>.api.<domain>/v3/membership/auth/social/<provider>/callback/<projectId>/<ENV>` + the same query
2. [done] test(admin:auth:social): unit tests (vitest) and a fake-host browser test (Playwright) for GET, POST, unknown provider, ENV, project host and fallback
3. [done] docs(admin:auth:social): docs/social-sign-in.md and README say which redirect address to register at the provider
4. [done] release(admin): checks green, pull request merged with nbx-ship

## Changes
| file (absolute, branch feat/social-portal-callback) | what changed | step |
|------|--------------|------|
| /Users/djovaisas/Projects/norbix/worktrees/admin/feat/social-portal-callback/app/auth/social/[provider]/callback/route.ts | new route: checks the provider, builds the project host address, answers 307 | 1 |
| /Users/djovaisas/Projects/norbix/worktrees/admin/feat/social-portal-callback/app/auth/social/[provider]/callback/route.test.ts | unit tests | 2 |
| /Users/djovaisas/Projects/norbix/worktrees/admin/feat/social-portal-callback/tests/e2e/social-callback.spec.ts | browser test against the fake host | 2 |
| /Users/djovaisas/Projects/norbix/worktrees/admin/feat/social-portal-callback/docs/social-sign-in.md | the redirect address to register | 3 |
| /Users/djovaisas/Projects/norbix/worktrees/admin/feat/social-portal-callback/README.md | redirect address in step 6, layout row | 3 |
| /Users/djovaisas/Projects/norbix/worktrees/admin/feat/social-portal-callback/app/lib/socialCallback.ts | provider allowlist and ENV check | 1 |
| /Users/djovaisas/Projects/norbix/worktrees/admin/feat/social-portal-callback/app/lib/projectApi.ts | publicApiBaseForProject: the project host whenever the Hub announces one (browser-facing) | 1 |
| /Users/djovaisas/Projects/norbix/worktrees/admin/feat/social-portal-callback/tests/e2e/fake-api-host.mjs | fake project-host callback that records method, query and body | 2 |

## Findings
- decision(admin:auth:social): the redirect uses the project host whenever the Hub announces one, not the proxy's apiBaseForProject, which keeps an in-network API_BASE_URL that a browser cannot reach — done
    where: /Users/djovaisas/Projects/norbix/worktrees/admin/feat/social-portal-callback/app/lib/projectApi.ts (branch feat/social-portal-callback)
- feat(admin:auth:social): with no project-host template and an in-network API_BASE_URL, the fallback target is still not reachable by a browser; the task asks for the API_BASE_URL root there. The sign-in start already uses the origin of /echo's apiUrl, which would be the better fallback — todo
    where: /Users/djovaisas/Projects/norbix/worktrees/admin/feat/social-portal-callback/app/auth/social/[provider]/callback/route.ts (branch feat/social-portal-callback)

## Rejected / moved out

## Needs you

## Open questions
