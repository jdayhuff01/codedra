import { Router } from 'express';
import { requireAuth } from '../middleware/auth';
import { usersService } from '../services/usersService';

export const usersRouter = Router();

usersRouter.get('/me', requireAuth, async (req, res) => {
  res.json(await usersService.getUser(req.user!.id));
});
