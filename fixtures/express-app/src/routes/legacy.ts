import { Router } from 'express';

const legacyRouter = Router();

legacyRouter.get('/status', (_req, res) => {
  res.json({ status: 'legacy' });
});

export default legacyRouter;
