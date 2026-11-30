import { authedErrors, wrapped, handlerValidated, oneOf } from '../schemas.js';

/** Route schemas for routes/sso.ts: signing in through the provider (tag "Sign-in") and its settings. */

const SIGN_IN = ['Sign-in'];
const ADMIN = ['Admin: single sign-on'];
const NO_TOKENS = ' Not available to API tokens.';

const redirect = (description: string) => ({ description, type: 'null' });

export const oidcStartSchema = {
  tags: SIGN_IN,
  summary: 'Start single sign-on',
  description:
    "For browsers: the sign-in page's \"Sign in with …\" button links here. Redirects to the identity provider, keeping the sign-in's state, nonce and PKCE verifier in a short-lived cookie. " +
    'When SSO is off or the provider can\'t be reached, redirects back to the sign-in page with `?sso_error=`.',
  security: [],
  response: { 302: redirect('To the provider, or back to the sign-in page') },
};

export const oidcCallbackSchema = {
  tags: SIGN_IN,
  summary: 'Finish single sign-on',
  description:
    'Where the provider sends the browser back (register it as the redirect URI). Checks the answer and the ID token, finds, links or creates the user, starts a sign-in with the session cookie and redirects to the app. ' +
    'A refusal redirects to the sign-in page with `?sso_error=` (e.g. `DOMAIN_NOT_ALLOWED`, `EMAIL_NOT_VERIFIED`, `NO_ACCOUNT`, `ACCOUNT_DISABLED`, `FLOW_EXPIRED`).',
  security: [],
  querystring: { type: 'object', additionalProperties: true, properties: {} },
  response: { 302: redirect('To the app, or back to the sign-in page') },
};

export const getSsoSettingsSchema = {
  tags: ADMIN,
  summary: 'Single sign-on settings',
  description: 'The OpenID Connect provider people sign in with. The client secret is never returned. Needs `SYSTEM_ADMIN`.' + NO_TOKENS,
  response: { 200: wrapped('settings', 'SsoSettings', 'The settings'), ...authedErrors() },
};

export const putSsoSettingsSchema = {
  tags: ADMIN,
  summary: 'Save single sign-on settings',
  description:
    'Replaces the settings: a field left out takes its default, except `client_secret` (left out keeps it; "" removes it). The secret is stored encrypted, so it needs `SECRETS_KEY` on a real database. ' +
    'Turning SSO on needs the issuer, client ID, a secret and `redirect_base`. The default role can\'t hold `SYSTEM_ADMIN`. Needs `SYSTEM_ADMIN`.' + NO_TOKENS,
  body: handlerValidated({
    type: 'object',
    properties: {
      enabled: { type: 'boolean' },
      label: { type: ['string', 'null'] },
      issuer: { type: ['string', 'null'] },
      client_id: { type: ['string', 'null'] },
      client_secret: { type: 'string' },
      create_users: { type: 'boolean' },
      default_role: { type: ['string', 'null'] },
      allowed_domains: { type: 'array', items: { type: 'string' } },
      trust_email: { type: 'boolean' },
      password_sign_in: oneOf(['all', 'admins']),
      redirect_base: { type: ['string', 'null'], description: "Tessick's public address, e.g. https://tessick.example.com" },
    },
  }),
  response: { 200: wrapped('settings', 'SsoSettings', 'Saved'), ...authedErrors([400, '`INVALID_PARAMS` or `SECRETS_KEY_REQUIRED`']) },
};

export const testSsoProviderSchema = {
  tags: ADMIN,
  summary: 'Check a single sign-on provider',
  description: "Reads the provider's discovery document from `issuer` and says what it found, or why it couldn't. Needs `SYSTEM_ADMIN`." + NO_TOKENS,
  body: handlerValidated({ type: 'object', required: ['issuer'], properties: { issuer: { type: 'string' } } }),
  response: {
    200: {
      description: 'What the provider said',
      type: 'object',
      required: ['provider'],
      properties: {
        provider: {
          type: 'object',
          required: ['ok', 'issuer', 'authorization_endpoint', 'error'],
          properties: {
            ok: { type: 'boolean' },
            issuer: { type: ['string', 'null'] },
            authorization_endpoint: { type: ['string', 'null'] },
            error: { type: ['string', 'null'], description: 'Why the provider could not be read' },
          },
        },
      },
    },
    ...authedErrors([400, '`INVALID_PARAMS`: not a usable issuer URL']),
  },
};
