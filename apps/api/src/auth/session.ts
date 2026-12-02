
import crypto from 'node:crypto';
import type { Request, Response } from 'express';
import { prisma } from '../db.js';
import { config } from '../config.js';

export interface AuthenticatedUser {
    id: string;
    githubId: string;
    githubUsername: string;
    avatarUrl: string | null;
    email: string | null;
}

export interface SessionRequest extends Request {
    user?: AuthenticatedUser;
}

function hashToken(token: string): string {
    return crypto.createHash('sha256').update(token).digest('hex');
}

export function setSessionCookie(res: Response, token: string): void {
    const parts = [
        `${config.sessionCookieName}=${encodeURIComponent(token)}`,
        'Path=/',
        'HttpOnly',
        `SameSite=${config.secureCookies ? 'None' : 'Lax'}`,
        `Max-Age=${config.sessionTtlSeconds}`,
    ];

    if (config.secureCookies) {
        parts.push('Secure');
    }

    res.setHeader('Set-Cookie', parts.join('; '));
}

export function clearSessionCookie(res: Response): void {
    const parts = [
        `${config.sessionCookieName}=`,
        'Path=/',
        'HttpOnly',
        `SameSite=${config.secureCookies ? 'None' : 'Lax'}`,
        'Max-Age=0',
    ];

    if (config.secureCookies) {
        parts.push('Secure');
    }

    res.setHeader('Set-Cookie', parts.join('; '));
}

export async function createSession(userId: string): Promise<string> {
    const token = crypto.randomBytes(32).toString('base64url');
    const tokenHash = hashToken(token);
    const expiresAt = new Date(
        Date.now() + config.sessionTtlSeconds * 1000
    );

    await prisma.session.create({
        data: { tokenHash, userId, expiresAt },
    });

    return token;
}

export async function getSessionUser(
    token: string
): Promise<AuthenticatedUser | null> {
    if (!token) return null;

    const tokenHash = hashToken(token);

    const session = await prisma.session.findUnique({
        where: { tokenHash },
        include: { user: true },
    });

    if (!session) return null;

    if (session.expiresAt <= new Date()) {
        await prisma.session.delete({ where: { id: session.id } });
        return null;
    }

    const { user } = session;

    return {
        id: user.id,
        githubId: user.githubId,
        githubUsername: user.githubUsername,
        avatarUrl: user.avatarUrl,
        email: user.email,
    };
}

export async function revokeSession(token: string): Promise<void> {
    if (!token) return;

    await prisma.session.deleteMany({
        where: { tokenHash: hashToken(token) },
    });
}
