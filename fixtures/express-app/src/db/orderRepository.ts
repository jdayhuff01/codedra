import { prisma } from './client';

export interface Order {
  id: string;
  userId: string;
  totalCents: number;
  chargeId: string;
  status: 'paid' | 'cancelled';
}

// Prisma calls become database nodes: db:prisma.order.
export class OrderRepository {
  save(data: { userId: string; items: unknown[]; totalCents: number; chargeId: string }): Promise<Order> {
    return prisma.order.create({ data: { ...data, status: 'paid' } }) as Promise<Order>;
  }

  findById(id: string): Promise<Order | null> {
    return prisma.order.findUnique({ where: { id } }) as Promise<Order | null>;
  }

  async markCancelled(id: string): Promise<void> {
    await prisma.order.update({ where: { id }, data: { status: 'cancelled' } });
  }
}
