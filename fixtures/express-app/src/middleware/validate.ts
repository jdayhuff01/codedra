import type { NextFunction, Request, Response } from 'express';

export function validateOrder(req: Request, res: Response, next: NextFunction) {
  const items = req.body?.items;
  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: 'An order needs at least one item' });
  }
  return next();
}
