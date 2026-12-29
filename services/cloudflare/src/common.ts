import { bearerToken, hashOpaque } from "../../control-plane/src/security";

export interface Env {
  DB: D1Database;
  ACCOUNTS: DurableObjectNamespace;
  ZMUX_CLOUD_ORIGIN: string;
  BETTER_AUTH_SECRET: string;
}

export function json(data: unknown, status = 200) {
  return Response.json(data, { status, headers: { "cache-control": "no-store" } });
}

export function fail(status: number, error: string): never {
  throw json({ error, message: error.replaceAll("_", " ") }, status);
}

export function digest(value: string) {
  return hashOpaque(value).toString("base64url");
}

export const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
export type Body = Record<string, unknown>;

export async function bounded(request: Request, max: number) {
  const reader = request.body?.getReader();
  if (!reader) return new Uint8Array();
  const bytes = new Uint8Array(max);
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (size + value.length > max) {
      void reader.cancel();
      fail(413, "body_too_large");
    }
    bytes.set(value, size);
    size += value.length;
  }
  return bytes.slice(0, size);
}

export async function body(request: Request, max = 16384): Promise<Body> {
  const bytes = await bounded(request, max);
  try {
    const value = JSON.parse(new TextDecoder().decode(bytes));
    if (value && typeof value === "object" && !Array.isArray(value)) return value;
  } catch {}
  fail(400, "invalid_json");
}

export type Identity = { id: string; owner: string; name: string; email: string };
const active = `JOIN session s ON s.id=g.sid AND s.userId=g.owner
  WHERE g.expires>unixepoch() AND unixepoch(s.expiresAt)>unixepoch()`;

export async function identify(db: D1Database, req: Request) {
  const token = bearerToken(req) ?? fail(401, "invalid_token");
  return await db.prepare(`SELECT g.id,g.owner,u.name,u.email FROM native_grant g
    JOIN user u ON u.id=g.owner ${active} AND g.token=?`).bind(digest(token)).first<Identity>()
    ?? fail(401, "invalid_token");
}

export async function validGrant(db: D1Database, owner: string, id: string) {
  return !!await db.prepare(`SELECT 1 FROM native_grant g ${active} AND g.id=? AND g.owner=? AND g.token IS NOT NULL`)
    .bind(id, owner).first();
}
