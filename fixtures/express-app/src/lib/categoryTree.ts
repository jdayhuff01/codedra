// Contains a cycle: walkCategory and visitChildren call each other (one strongly connected component),
// and countDescendants calls itself (a self-call).

export interface Category {
  id: string;
  parentId: string | null;
  name: string;
}

export interface CategoryNode extends Category {
  children: CategoryNode[];
  descendantCount: number;
}

export function buildTree(categories: Category[]): CategoryNode[] {
  const roots = categories.filter((c) => c.parentId === null);
  return roots.map((root) => walkCategory(root, categories));
}

function walkCategory(category: Category, all: Category[]): CategoryNode {
  const node: CategoryNode = { ...category, children: [], descendantCount: 0 };
  visitChildren(node, all);
  node.descendantCount = countDescendants(node);
  return node;
}

function visitChildren(node: CategoryNode, all: Category[]): void {
  for (const child of all.filter((c) => c.parentId === node.id)) {
    node.children.push(walkCategory(child, all));
  }
}

function countDescendants(node: CategoryNode): number {
  return node.children.reduce((sum, child) => sum + 1 + countDescendants(child), 0);
}
