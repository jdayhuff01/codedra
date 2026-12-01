import jwt from 'jsonwebtoken';
import { JWT_SECRET } from '../config';

export interface TokenUser {
  id: string;
  email: string;
}

export function verifyToken(token: string): TokenUser | null {
  try {
    return jwt.verify(token, JWT_SECRET) as TokenUser;
  } catch {
    return null;
  }
}
