import React, { createContext, useContext, useEffect, useState } from 'react';
import { usersApi } from '../api/items';

interface AuthValue {
  userId: string | null;
  refresh: () => Promise<void>;
}

const AuthContext = createContext<AuthValue | null>(null);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [userId, setUserId] = useState<string | null>(null);

  const refresh = async () => {
    const me = await usersApi.me();
    setUserId(me.id);
  };

  // Runs once when the app starts, whatever screen is open.
  useEffect(() => {
    void refresh();
  }, []);

  return <AuthContext.Provider value={{ userId, refresh }}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside AuthProvider');
  return ctx;
}
