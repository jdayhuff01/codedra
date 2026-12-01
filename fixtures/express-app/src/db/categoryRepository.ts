import { prisma } from './client';

export const categoryRepository = {
  findAll() {
    return prisma.category.findMany();
  },
};
