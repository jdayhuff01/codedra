import { Router } from 'express';
import { buildTree } from '../lib/categoryTree';
import { categoryRepository } from '../db/categoryRepository';

export const categoriesRouter = Router();

categoriesRouter.get('/tree', getCategoryTree);

async function getCategoryTree(_req: import('express').Request, res: import('express').Response) {
  const categories = await categoryRepository.findAll();
  res.json(buildTree(categories));
}
