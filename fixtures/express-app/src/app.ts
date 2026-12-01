import express from 'express';
import { requestLogger } from './middleware/logging';
import { apiRouter } from './routes';
import legacyRouter from './routes/legacy';

export const app = express();

app.use(express.json());
// Global middleware: applies to every route registered after this line.
app.use(requestLogger);

app.use('/api', apiRouter);

// Prefix computed at runtime: can't be resolved statically, so the route shows as /{?}/legacy/status.
app.use(`/${process.env.API_VERSION}/legacy`, legacyRouter);

// Anonymous handler registered directly on the app.
app.get('/health', (_req, res) => {
  res.json({ ok: true });
});
