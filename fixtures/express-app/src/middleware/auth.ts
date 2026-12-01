import type { NextFunction, Request, Response } from 'express';
import { verifyToken } from '../lib/tokens';

export function requireAuth(req: Request, res: Response, next: NextFunction) {
  const header = req.headers.authorization ?? '';
  const user = verifyToken(header.replace(/^Bearer /, ''));
  if (!user) return res.status(401).json({ error: 'Unauthorized' });
  req.user = user;
  return next();
}
