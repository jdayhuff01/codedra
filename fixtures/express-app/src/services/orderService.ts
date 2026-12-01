import { OrderRepository, type Order } from '../db/orderRepository';
import { emailQueue } from '../jobs/emailQueue';
import { PaymentService } from './paymentService';

export interface OrderItem {
  sku: string;
  quantity: number;
  unitPriceCents: number;
}

// Receivers are typed through constructor parameters (dependency injection):
// this.payments.charge() resolves to PaymentService.charge.
export class OrderService {
  constructor(
    private readonly payments: PaymentService,
    private readonly repo: OrderRepository,
  ) {}

  async createOrder(userId: string, items: OrderItem[], paymentMethodId: string): Promise<Order> {
    const totals = this.calculateTotals(items);
    const charge = await this.payments.charge(totals.total, paymentMethodId);
    const order = await this.repo.save({ userId, items, totalCents: totals.total, chargeId: charge.id });
    // Fire and forget: not awaited.
    void emailQueue.add({ type: 'order_confirmation', orderId: order.id });
    return order;
  }

  getOrder(id: string): Promise<Order | null> {
    return this.repo.findById(id);
  }

  async cancelOrder(id: string): Promise<void> {
    const order = await this.repo.findById(id);
    if (!order) return;
    await this.payments.refund(order.chargeId);
    await this.repo.markCancelled(id);
  }

  private calculateTotals(items: OrderItem[]) {
    const subtotal = items.reduce((sum, item) => sum + item.quantity * item.unitPriceCents, 0);
    const tax = Math.round(subtotal * 0.08);
    return { subtotal, tax, total: subtotal + tax };
  }
}

// Exported instance: orderService.createOrder() resolves through `new OrderService(...)`.
export const orderService = new OrderService(new PaymentService(), new OrderRepository());
