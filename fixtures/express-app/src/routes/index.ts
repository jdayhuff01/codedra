import { Router } from 'express';
import { CATEGORIES_PREFIX } from '../config';
import { categoriesRouter } from './categories';
import ordersRouter from './orders';
import { usersRouter } from './users';

const apiRouter = Router();

apiRouter.use('/orders', ordersRouter);

// The same router mounted twice: produces two routes for each of its endpoints.
apiRouter.use('/users', usersRouter);
apiRouter.use('/members', usersRouter);

// Prefix from an imported constant.
apiRouter.use(CATEGORIES_PREFIX, categoriesRouter);

// Re-exported from an index file.
export { apiRouter };
