export interface User {
  id: string;
  email: string;
  name: string;
}

export interface Session {
  userId: string;
  token: string;
  expiresAt: number;
}

export type Role = "admin" | "member" | "guest";
