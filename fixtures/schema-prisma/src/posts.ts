import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

export async function listPosts() {
  return prisma.post.findMany({ where: { published: true }, include: { author: true } });
}

export async function publishPost(authorId: number, title: string) {
  const post = await prisma.post.create({ data: { title, authorId } });
  await prisma.tag.upsert({ where: { name: 'new' }, create: { name: 'new' }, update: {} });
  return post;
}

export async function findUser(email: string) {
  return prisma.user.findUnique({ where: { email } });
}
