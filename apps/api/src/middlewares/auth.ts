import type { Request, Response, NextFunction } from 'express';
import {
    getSessionUser,
    type SessionRequest,
} from '../auth/session.js';
import { config } from '../config.js';
import { prisma } from '../db.js';

export async function requireAuth(
    req: Request,
    res: Response,
    next: NextFunction
): Promise<void> {
    try {
        const cookieHeader = req.headers.cookie ?? '';

        const sessionCookie = cookieHeader
            .split(';')
            .map((part) => part.trim())
            .find((part) =>
                part.startsWith(`${config.sessionCookieName}=`)
            );

        if (!sessionCookie) {
            res.status(401).json({ error: 'Authentication required' });
            return;
        }

        if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
            const origin = req.headers.origin;
            if (origin && origin !== config.corsOrigin) {
                res.status(403).json({ error: 'Request origin is not allowed' });
                return;
            }
        }

        const encodedToken = sessionCookie.slice(
            config.sessionCookieName.length + 1
        );

        let token: string;

        try {
            token = decodeURIComponent(encodedToken);
        } catch {
            res.status(401).json({ error: 'Invalid session cookie' });
            return;
        }

        const user = await getSessionUser(token);

        if (!user) {
            res.status(401).json({ error: 'Invalid or expired session' });
            return;
        }

        (req as SessionRequest).user = user;
        next();
    } catch (error) {
        next(error);
    }

}

export async function requireProjectOwnership(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const userId = (req as SessionRequest).user?.id;
    const pathname = req.originalUrl.split('?')[0] || '';
    const projectId = req.params.projectId || pathname.match(/\/api\/projects\/([^/]+)\/(?:deploy|deployments|rollback|env)(?:\/|$)/)?.[1];
    const deploymentId = req.params.id || pathname.match(/\/api\/deployments\/([^/]+)/)?.[1];
    if (!userId) { res.status(401).json({ error: 'Authentication required' }); return; }
    if (!projectId && !deploymentId) { next(); return; }
    const project = projectId
      ? await prisma.project.findFirst({ where: { id: projectId, userId }, select: { id: true } })
      : deploymentId
        ? await prisma.project.findFirst({ where: { userId, deployments: { some: { id: deploymentId } } }, select: { id: true } })
        : null;
    if (!project) {
      res.status(404).json({ error: deploymentId ? 'Deployment not found' : 'Project not found' });
      return;
    }
    next();
  } catch (error) { next(error); }
}
