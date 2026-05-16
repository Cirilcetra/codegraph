import { authMiddleware } from "./auth/middleware.js";
import { capitalize } from "./utils/string.js";

const app = {
  get(_path: string, _handler: (req: unknown, res: unknown) => void): void {},
  post(_path: string, _handler: (req: unknown, res: unknown) => void): void {},
  put(_path: string, _handler: (req: unknown, res: unknown) => void): void {},
  use(_path: string, _handler: (req: unknown, res: unknown) => void): void {},
};

app.get("/health", (_req, res) => {
  void res;
});

app.get("/users", (req, res) => {
  const ok = authMiddleware(req as { headers: Record<string, string> });
  void res;
  void ok;
});

app.post("/users", (_req, res) => {
  const name = capitalize("ada");
  void name;
  void res;
});

app.put("/users/:id", (_req, res) => {
  void res;
});
