import { slugify } from "../../utils/string.js";

export default function legacyHandler(
  req: { query: Record<string, string> },
  res: { json: (body: unknown) => void },
): void {
  const slug = slugify(req.query.name ?? "");
  res.json({ slug });
}
