import { verifyToken } from "./jwt.js";

export function authMiddleware(req: { headers: Record<string, string> }): boolean {
  const header = req.headers.authorization;
  if (!header) return false;
  const session = verifyToken(header);
  return session !== null;
}
