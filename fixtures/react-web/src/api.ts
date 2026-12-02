import axios from 'axios';

// An axios instance with a base URL: calls on it are relative paths.
const api = axios.create({ baseURL: import.meta.env.VITE_API_URL });

export const ordersApi = {
  get: (id: string) => api.get(`/api/orders/${id}`),
  create: (body: { items: string[] }) => api.post('/api/orders', body),
  cancel: (id: string) => api.post(`/api/orders/${id}/cancel`),
};

export function me() {
  return api.get('/api/users/me');
}
