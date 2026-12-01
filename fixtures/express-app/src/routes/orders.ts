import { Router, type Request, type Response } from 'express';
import { requireAuth } from '../middleware/auth';
import { validateOrder } from '../middleware/validate';
import { orderService } from '../services/orderService';

const router = Router();

// Middleware chain ending in an anonymous handler: key route(POST /).handler[2]
// (the path as written in this file, so mounting the router elsewhere doesn't rename it).
router.post('/', requireAuth, validateOrder, async (req: Request, res: Response) => {
  const order = await orderService.createOrder(req.user!.id, req.body.items, req.body.paymentMethodId);
  res.status(201).json(order);
});

router.get('/:id', requireAuth, getOrderHandler);

// route().post() chain.
router.route('/:id/cancel').post(requireAuth, cancelOrderHandler);

async function getOrderHandler(req: Request, res: Response) {
  const order = await orderService.getOrder(req.params.id);
  if (!order) return res.status(404).end();
  return res.json(order);
}

async function cancelOrderHandler(req: Request, res: Response) {
  await orderService.cancelOrder(req.params.id);
  res.status(204).end();
}

export default router;
