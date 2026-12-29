import { DurableObject } from "cloudflare:workers";
import { timingSafeEqual } from "node:crypto";
import { validDeviceName, validPlatform } from "../../control-plane/src/security";
import { body, digest, fail, json, uuid, validGrant, type Body, type Env } from "./common";

type Device = {
  id: string; installation_id: string; proof: string; public_key: string; name: string; platform: string;
  seen: number; enabled: number; epoch: string | null; revoked: number | null;
};
type Relay = {
  id: string; sender: string; target: string; grant_id: string; epoch: string;
  payload: string; response: string | null; expires: number; state: string;
};
type Subscriber = { device: string; grant: string; owner: string };
const base = "/v1/terminal-relay/";
const iso = (time: number) => new Date(time).toISOString();
const online = (d: Device) => !d.revoked && d.seen > Date.now() - 15000;
function describe(d: Device) {
  return { id: d.id, installation_id: d.installation_id, public_key: d.public_key, name: d.name,
    platform: d.platform, last_seen_at: iso(d.seen), online: online(d), sharing: online(d) && !!d.enabled,
    sharing_epoch: d.enabled ? d.epoch : null, revoked_at: d.revoked ? iso(d.revoked) : undefined };
}
function encoded(v: unknown, fixed = false): v is string {
  return typeof v === "string" && v.length > 0 && (fixed ? v.length === 43 : v.length <= 350000)
    && Buffer.from(v, "base64url").toString("base64url") === v;
}
function matches(d: Device, secret: string) {
  return !d.revoked && timingSafeEqual(Buffer.from(d.proof), Buffer.from(digest(secret)));
}
function status(r: Relay) {
  return { id: r.id, state: r.state, expires_at: iso(r.expires), payload: r.response ?? undefined };
}

// One actor per authenticated user. No account or device selector comes from a socket message.
export class Account extends DurableObject<Env> {
  private sql = this.ctx.storage.sql;
  // Only an advisory per-second limit. Queue capacity is durable across hibernation.
  private budget = new Map<string, {second:number; hits:number}>();
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS device(
      id TEXT PRIMARY KEY, installation_id TEXT UNIQUE, proof TEXT, public_key TEXT,
      name TEXT, platform TEXT, seen INTEGER DEFAULT 0, enabled INTEGER DEFAULT 0,
      epoch TEXT, revoked INTEGER);
      CREATE TABLE IF NOT EXISTS relay(
      id TEXT PRIMARY KEY, sender TEXT, target TEXT, grant_id TEXT, epoch TEXT,
      payload TEXT, response TEXT, expires INTEGER, state TEXT DEFAULT 'pending');
      CREATE INDEX IF NOT EXISTS by_expiry ON relay(expires);
      CREATE INDEX IF NOT EXISTS inbox ON relay(target,state,expires);`);
  }

  private device(id: string) {
    return this.sql.exec<Device>("SELECT * FROM device WHERE id=?", id).toArray()[0];
  }

  private register(b: Body) {
    const { installation_id, name, platform, public_key, device_secret } = b;
    if (typeof installation_id !== "string" || !uuid.test(installation_id) ||
        typeof name !== "string" || !validDeviceName(name) || typeof platform !== "string" ||
        !validPlatform(platform) || !encoded(public_key, true) || !encoded(device_secret, true))
      fail(400, "invalid_device");
    const existing = this.sql.exec<Device>("SELECT * FROM device WHERE installation_id=?", installation_id).toArray()[0];
    if (existing?.revoked) fail(409, "device_revoked");
    if (existing && (!matches(existing, device_secret) || existing.public_key !== public_key))
      fail(409, "identity_conflict");
    const id = existing?.id ?? crypto.randomUUID();
    if (existing) this.sql.exec("UPDATE device SET name=?,platform=? WHERE id=?", name, platform, id);
    else {
      if (this.sql.exec<{n:number}>("SELECT count(*) n FROM device").one().n >= 1024) fail(429, "device_limit");
      this.sql.exec("INSERT INTO device(id,installation_id,proof,public_key,name,platform) VALUES(?,?,?,?,?,?)",
        id, installation_id, digest(device_secret), public_key, name, platform);
    }
    return json(describe(this.device(id)), existing ? 200 : 201);
  }

  private presence(d: Device, b: Body) {
    if (typeof b.sharing !== "boolean" || typeof b.epoch !== "string" || !uuid.test(b.epoch))
      fail(400, "invalid_presence");
    if ((d.enabled && d.epoch !== b.epoch && (online(d) || !b.sharing)) ||
        (!d.enabled && b.sharing && d.epoch === b.epoch)) fail(409, "sharing_epoch_conflict");
    if (!b.sharing || d.epoch !== b.epoch || !online(d))
      this.sql.exec("UPDATE relay SET state='expired' WHERE target=? AND state IN ('pending','claimed')", d.id);
    this.sql.exec("UPDATE device SET seen=?,enabled=?,epoch=? WHERE id=?",
      Date.now(), Number(b.sharing), b.sharing ? b.epoch : d.epoch, d.id);
    return json(describe(this.device(d.id)));
  }

  private prune() {
    const now = Date.now();
    this.sql.exec("DELETE FROM relay WHERE expires<=?", now - 60000);
    this.sql.exec(`UPDATE relay SET state='expired' WHERE state IN ('pending','claimed','executing')
      AND (expires<=? OR (state!='executing' AND NOT EXISTS(
        SELECT 1 FROM device WHERE id=relay.target AND enabled=1 AND epoch=relay.epoch AND seen>?)))`,
      now, now - 15000);
  }

  async alarm() {
    this.prune();
    if (this.sql.exec("SELECT 1 FROM relay LIMIT 1").toArray().length)
      await this.ctx.storage.setAlarm(Date.now() + 80000);
  }

  private enqueue(sender: Device, grant: string, b: Body) {
    const { id, target_device_id: target, payload } = b;
    if (typeof id !== "string" || !uuid.test(id) || typeof target !== "string" || !uuid.test(target) ||
        target === sender.id || !encoded(payload)) fail(400, "invalid_request");
    const host = this.device(target);
    if (!host || host.revoked) fail(404, "device_not_found");
    const old = this.sql.exec<Relay>("SELECT * FROM relay WHERE id=?", id).toArray()[0];
    if (old) {
      if (old.sender !== sender.id || old.target !== target || old.grant_id !== grant ||
          old.payload !== payload || old.epoch !== host.epoch) fail(409, "request_conflict");
      return json({ id, state: old.state, expires_at: iso(old.expires) });
    }
    if (!online(host) || !host.enabled) fail(409, "sharing_unavailable");
    const counts = this.sql.exec<{ total: number; active: number; busiest: number }>(`
      WITH live AS (SELECT sender,target FROM relay WHERE state IN ('pending','claimed','executing'))
      SELECT (SELECT count(*) FROM relay) total, count(*) active,
        max(count(*) FILTER (WHERE sender=? OR target=?),count(*) FILTER (WHERE sender=? OR target=?)) busiest
      FROM live`, sender.id, sender.id, target, target).one();
    if (counts.total >= 512 || counts.active >= 128 || counts.busiest >= 16) fail(429, "queue_full");
    const expires = Date.now() + 20000;
    this.sql.exec("INSERT INTO relay(id,sender,target,grant_id,epoch,payload,expires) VALUES(?,?,?,?,?,?,?)",
      id, sender.id, target, grant, host.epoch, payload, expires);
    this.ctx.waitUntil(this.notify(target));
    return json({ id, state: "pending", expires_at: iso(expires) }, 202);
  }

  // A hint contains no device, request or terminal content.
  private async notify(device: string) {
    for (const ws of this.ctx.getWebSockets(device)) {
      const sub: Subscriber = ws.deserializeAttachment();
      try {
        if (!await validGrant(this.env.DB, sub.owner, sub.grant) || this.device(device)?.revoked)
          ws.close(1008, "revoked");
        else ws.send("changed");
      } catch { ws.close(1011, "unavailable"); }
    }
  }

  // Serialize each socket's commands. A lost reply is an unknown outcome, never a retry.
  private busy = new Set<WebSocket>();
  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer) {
    if (typeof raw !== "string" || raw.length > 384 * 1024 ||
        new TextEncoder().encode(raw).length > 384 * 1024) return ws.close(1009, "invalid frame");
    if (this.busy.has(ws)) return ws.close(1008, "one command at a time");
    this.busy.add(ws);
    try {
      const { device, grant, owner }: Subscriber = ws.deserializeAttachment();
      const msg = JSON.parse(raw);
      if (!msg || typeof msg.id !== "string" || !uuid.test(msg.id) ||
          typeof msg.path !== "string" || !msg.path.startsWith(base) ||
          !["GET", "POST"].includes(msg.method) ||
          (msg.body !== undefined && (!msg.body || typeof msg.body !== "object" || Array.isArray(msg.body))))
        return ws.close(1008, "invalid command");
      if (!await validGrant(this.env.DB, owner, grant)) return ws.close(1008, "revoked");
      const peer = this.device(device);
      if (!peer || peer.revoked) return ws.close(1008, "revoked");
      const response = await this.relay(peer, owner, grant, msg.path, msg.method === "GET",
        msg.method === "POST", msg.body ?? {}).catch(error => {
          if (error instanceof Response) return error;
          throw error;
        });
      ws.send(JSON.stringify({ id: msg.id, status: response.status,
        body: response.status === 204 ? null : await response.json() }));
    } catch { ws.close(1011, "command failed"); }
    finally { this.busy.delete(ws); }
  }

  webSocketClose(ws: WebSocket) { ws.close(); }

  private async dispatch(req: Request) {
    const owner = req.headers.get("x-owner")!;
    const grant = req.headers.get("x-grant")!;
    const path = new URL(req.url).pathname;
    const get = req.method === "GET";
    const post = req.method === "POST";
    if (get && path === "/ready") {
      this.sql.exec("SELECT device.proof,relay.epoch FROM device,relay LIMIT 0").toArray();
      return json({ status: "ready" });
    }
    if (post && path === "/v1/native/revoke") {
      this.sql.exec("UPDATE relay SET state='expired' WHERE grant_id=? AND state IN ('pending','claimed')", grant);
      for (const ws of this.ctx.getWebSockets(grant)) ws.close(1008, "revoked");
      return new Response(null, { status: 204 });
    }
    // The Swift client sends a bodyless POST to authorize a claimed request.
    const b = post && !path.endsWith("/begin") ? await body(req, path.startsWith(base) ? 384 * 1024 : 16384) : {};
    if (post && path !== base + "requests" && !await validGrant(this.env.DB, owner, grant)) fail(401, "invalid_token");
    if (get && path === "/v1/devices")
      return json({ devices: this.sql.exec<Device>("SELECT * FROM device ORDER BY rowid DESC").toArray().map(describe) });
    if (post && path === "/v1/devices") return this.register(b);
    const remove = /^\/v1\/devices\/([^/]+)$/.exec(path);
    if (req.method === "DELETE" && remove) {
      const id = remove[1];
      if (!this.device(id)) fail(404, "device_not_found");
      this.sql.exec("UPDATE device SET revoked=coalesce(revoked,?),enabled=0 WHERE id=?", Date.now(), id);
      this.sql.exec("UPDATE relay SET state='expired' WHERE (sender=? OR target=?) AND state IN ('pending','claimed')", id, id);
      for (const ws of this.ctx.getWebSockets(id)) ws.close(1008, "revoked");
      return new Response(null, { status: 204 });
    }

    const id = req.headers.get("x-zmux-device-id") ?? "";
    const secret = req.headers.get("x-zmux-device-secret");
    const d = this.device(id);
    if (!d || !encoded(secret, true) || !matches(d, secret)) fail(403, "invalid_device_proof");
    if (post && path === "/v1/devices/" + id + "/presence") return this.presence(d, b);
    if (get && path === base + "events" && req.headers.get("upgrade")?.toLowerCase() === "websocket") {
      if (this.ctx.getWebSockets(id).length >= 4) fail(429, "socket_limit");
      const pair = new WebSocketPair();
      this.ctx.acceptWebSocket(pair[1], [id, grant]);
      pair[1].serializeAttachment({ device: id, owner, grant });
      return new Response(null, { status: 101, webSocket: pair[0] });
    }
    return this.relay(d, owner, grant, path, get, post, b);
  }

  private async relay(d: Device, owner: string, grant: string, path: string, get: boolean, post: boolean, b: Body) {
    const id = d.id;
    const second = Math.floor(Date.now() / 1000);
    const bucket = this.budget.get(id);
    if (bucket?.second === second) {
      if (++bucket.hits > 100) fail(429, "rate_limited");
    } else this.budget.set(id, {second, hits:1});
    this.prune();
    if (post && path === base + "requests") {
      if (await this.ctx.storage.getAlarm() === null) await this.ctx.storage.setAlarm(Date.now() + 81000);
      if (!await validGrant(this.env.DB, owner, grant)) fail(401, "invalid_token");
      const current = this.device(id);
      if (!current || current.revoked) fail(403, "invalid_device_proof");
      return this.enqueue(current, grant, b);
    }
    if (get && path === base + "inbox") {
      const row = this.sql.exec<Relay>(`UPDATE relay SET state='claimed' WHERE id=(
        SELECT id FROM relay WHERE target=? AND state='pending' ORDER BY expires,rowid LIMIT 1)
        RETURNING *`, id).toArray()[0];
      return json({ requests: row ? [{ id: row.id, sender_device_id: row.sender,
        sender_public_key: this.device(row.sender).public_key, payload: row.payload,
        expires_at: iso(row.expires), target_epoch: row.epoch }] : [] });
    }
    const match = /^\/v1\/terminal-relay\/requests\/([^/]+)(?:\/(begin|response))?$/.exec(path);
    if (!match) fail(404, "not_found");
    const r = this.sql.exec<Relay>("SELECT * FROM relay WHERE id=?", match[1]).toArray()[0];
    if (!r) fail(404, "request_not_found");
    if (get && !match[2] && r.sender === id && r.grant_id === grant) return json(status(r));
    if (!post || r.target !== id) fail(404, "request_not_found");
    if (match[2] === "begin") {
      if (r.state !== "claimed") fail(409, "request_expired");
      const [active, hostActive] = await Promise.all([
        validGrant(this.env.DB, owner, r.grant_id), validGrant(this.env.DB, owner, grant),
      ]);
      if (!hostActive) fail(401, "invalid_token");
      const updated = this.sql.exec(`UPDATE relay SET state=CASE WHEN ? AND expires>? AND EXISTS(
        SELECT 1 FROM device WHERE id=relay.target AND enabled=1 AND epoch=relay.epoch AND seen>?)
        THEN 'executing' ELSE 'expired' END WHERE id=? AND state='claimed' RETURNING state`,
        Number(active), Date.now(), Date.now() - 15000, r.id).toArray()[0];
      if (updated?.state !== "executing") fail(409, "request_expired");
      return json({ id: r.id, state: "executing" });
    }
    if (match[2] === "response") {
      if (!encoded(b.payload)) fail(400, "invalid_response");
      if (r.state === "completed" && r.response === b.payload) return new Response(null, { status: 204 });
      if (r.state !== "executing" || !d.enabled || !online(d) || d.epoch !== r.epoch)
        fail(409, "request_expired");
      this.sql.exec("UPDATE relay SET state='completed',response=? WHERE id=?", b.payload, r.id);
      this.ctx.waitUntil(this.notify(r.sender));
      return new Response(null, { status: 204 });
    }
    fail(404, "not_found");
  }

  async fetch(req: Request) {
    try { return await this.dispatch(req); }
    catch (e) { return e instanceof Response ? e : json({ error: "unavailable" }, 503); }
  }
}
