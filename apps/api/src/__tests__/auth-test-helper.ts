import crypto from 'node:crypto';
import { prisma } from '../db.js';

export async function ownerSessionCookie(): Promise<string> {
  const project = await prisma.project.findUnique({ where: { slug: 'express-hello' }, select: { userId: true } });
  if (!project) throw new Error('Run the API seed before integration tests (missing express-hello project).');
  return sessionCookieForUser(project.userId);
}

export async function sessionCookieForUser(userId: string): Promise<string> {
  const token = crypto.randomBytes(32).toString('base64url');
  await prisma.session.create({ data: {
    tokenHash: crypto.createHash('sha256').update(token).digest('hex'),
    userId,
    expiresAt: new Date(Date.now() + 60_000),
  } });
  return `shipyard_session=${token}`;
}
