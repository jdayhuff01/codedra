import { prisma } from '../db/client';

export const usersService = {
  getUser(id: string) {
    return prisma.user.findUnique({ where: { id } });
  },
};
