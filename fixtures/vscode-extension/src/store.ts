import { readFileSync, writeFileSync } from 'node:fs';

const FILE = 'items.json';

export function listItems(): string[] {
  return JSON.parse(readFileSync(FILE, 'utf8')) as string[];
}

export function saveItem(item: string) {
  writeFileSync(FILE, JSON.stringify([...listItems(), item]));
}
