import { request } from './client';

export interface Item {
  id: string;
  name: string;
}

export const itemsApi = {
  list: () => request<Item[]>('/api/items'),
  get: (id: string) => request<Item>(`/api/items/${id}`),
  create: (name: string) => request<Item>('/api/items', { method: 'POST', body: JSON.stringify({ name }) }),
  // The backend has no such route yet.
  favourite: (id: string) => request<void>(`/api/items/${id}/favourite`, { method: 'POST' }),
};

export const usersApi = {
  me: () => request<{ id: string }>('/users/me'),
};

/** Built from a lookup at runtime: FlowMap can't tell which route it reaches. */
export function endpointFor(kind: string): string {
  return ENDPOINTS[kind];
}

const ENDPOINTS: Record<string, string> = { stats: '/api/items' };
