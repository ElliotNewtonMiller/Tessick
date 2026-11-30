import type { FastifyInstance } from 'fastify';
import { instanceSchema } from '../openapi/areas/other.js';

/**
 * GET /api/v1/instance: what the sign-in page needs before anyone signs in (no sign-in needed).
 * In demo mode (TESSICK_DEMO) that's who to sign in as, which the page shows and fills in; with
 * single sign-on set up (services/sso.ts), the label for its button.
 */
export function registerInstanceRoute(
  app: FastifyInstance,
  demoSignIn: { username: string; password: string | null; public: boolean } | null,
  ssoSignIn: () => Promise<{ label: string } | null>
): void {
  app.get('/api/v1/instance', { schema: instanceSchema }, async (_request, reply) => {
    reply.header('Cache-Control', 'no-store');
    return { demo: demoSignIn, sso: await ssoSignIn() };
  });
}
