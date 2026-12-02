// The app's one way to reach the backend: a wrapper around fetch.
const API_URL = 'http://localhost:8000';

export async function request<T>(path: string, options: RequestInit = {}): Promise<T> {
  const res = await fetch(`${API_URL}${path}`, {
    ...options,
    headers: { 'Content-Type': 'application/json' },
  });
  if (!res.ok) throw new Error(String(res.status));
  return (await res.json()) as T;
}
