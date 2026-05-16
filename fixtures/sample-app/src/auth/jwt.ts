import type { Session, User } from "../types.js";

export function signToken(user: User): string {
  return `token-for-${user.id}`;
}

export function verifyToken(token: string): Session | null {
  if (!token.startsWith("token-for-")) return null;
  return {
    userId: token.slice("token-for-".length),
    token,
    expiresAt: Date.now() + 60_000,
  };
}
