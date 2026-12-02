import { Router, type Request, type Response, type NextFunction } from 'express';
import crypto from 'node:crypto';
import { prisma } from '../db.js';
import { config } from '../config.js';
import { clearSessionCookie, createSession, getSessionUser, revokeSession } from '../auth/session.js';
import { requireAuth } from '../middlewares/auth.js';
import type { SessionRequest } from '../auth/session.js';

export const authRouter = Router();
const oauthCookie = 'shipyard_oauth_state';

function cookieOptions(maxAge: number): string {
  return `Path=/; HttpOnly; SameSite=${config.secureCookies ? 'None' : 'Lax'}; Max-Age=${maxAge}${config.secureCookies ? '; Secure' : ''}`;
}

authRouter.get('/github', (_req, res) => {
  if (!config.githubClientId) { res.status(503).json({ error: 'GitHub OAuth is not configured' }); return; }
  const state = crypto.randomBytes(32).toString('base64url');
  const signature = crypto.createHmac('sha256', config.sessionSecret).update(state).digest('base64url');
  res.setHeader('Set-Cookie', `${oauthCookie}=${state}.${signature}; ${cookieOptions(600)}`);
  const params = new URLSearchParams({ client_id: config.githubClientId, redirect_uri: config.githubCallbackUrl, state, scope: 'read:user user:email' });
  res.redirect(`https://github.com/login/oauth/authorize?${params}`);
});

authRouter.get('/github/callback', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const stateCookie = req.headers.cookie?.split(';').map((v) => v.trim()).find((v) => v.startsWith(`${oauthCookie}=`))?.slice(oauthCookie.length + 1);
    res.setHeader('Set-Cookie', `${oauthCookie}=; ${cookieOptions(0)}`);
    const state = typeof req.query.state === 'string' ? req.query.state : '';
    const code = typeof req.query.code === 'string' ? req.query.code : '';
    const stateBuffer = Buffer.from(state);
    const [cookieState, cookieSignature] = (stateCookie || '').split('.');
    const expectedSignature = cookieState ? crypto.createHmac('sha256', config.sessionSecret).update(cookieState).digest('base64url') : '';
    const signatureBuffer = Buffer.from(cookieSignature || '');
    const expectedBuffer = Buffer.from(expectedSignature);
    if (!cookieState || !cookieSignature || !state || !code || cookieState !== state || signatureBuffer.length !== expectedBuffer.length || !crypto.timingSafeEqual(signatureBuffer, expectedBuffer)) {
      res.status(400).send('Invalid OAuth state or missing authorization code'); return;
    }
    const tokenResponse = await fetch('https://github.com/login/oauth/access_token', {
      method: 'POST', headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_id: config.githubClientId, client_secret: config.githubClientSecret, code, redirect_uri: config.githubCallbackUrl }),
    });
    const tokenData = await tokenResponse.json() as { access_token?: string; error?: string };
    if (!tokenResponse.ok || !tokenData.access_token) { res.status(401).send('GitHub authorization failed'); return; }
    const githubResponse = await fetch('https://api.github.com/user', { headers: { Authorization: `Bearer ${tokenData.access_token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' } });
    if (!githubResponse.ok) { res.status(401).send('Could not load GitHub account'); return; }
    const gh = await githubResponse.json() as { id: number; login: string; avatar_url?: string | null; email?: string | null };
    const email = gh.email || null;
    const user = await prisma.user.upsert({ where: { githubId: String(gh.id) }, update: { githubUsername: gh.login, avatarUrl: gh.avatar_url || null, email }, create: { githubId: String(gh.id), githubUsername: gh.login, avatarUrl: gh.avatar_url || null, email } });
    const token = await createSession(user.id);
    res.setHeader('Set-Cookie', [`${oauthCookie}=; ${cookieOptions(0)}`, `${config.sessionCookieName}=${encodeURIComponent(token)}; ${cookieOptions(config.sessionTtlSeconds)}`]);
    res.redirect(config.dashboardUrl);
  } catch (err) { next(err); }
});

authRouter.post('/logout', async (req, res, next) => {
  try {
    const value = req.headers.cookie?.split(';').map((v) => v.trim()).find((v) => v.startsWith(`${config.sessionCookieName}=`))?.slice(config.sessionCookieName.length + 1);
    if (value) await revokeSession(decodeURIComponent(value));
    clearSessionCookie(res);
    res.status(204).end();
  } catch (err) { next(err); }
});

authRouter.get('/me', requireAuth, (req, res) => res.json({ user: (req as SessionRequest).user }));
