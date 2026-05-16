import { verifyToken } from "../../../auth/jwt.js";

export async function GET(req: Request): Promise<Response> {
  const auth = req.headers.get("authorization") ?? "";
  const session = verifyToken(auth);
  return Response.json({ ok: session !== null });
}

export async function POST(req: Request): Promise<Response> {
  const body = await req.json();
  return Response.json({ received: body });
}
