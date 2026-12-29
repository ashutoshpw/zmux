import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { randomBytes, randomUUID, createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { test, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";

const origin = "http://127.0.0.1:8787";
const secret = () => randomBytes(32).toString("base64url");
const mf = new Miniflare(convertV4MiniflareOptions({
  modules: true, scriptPath: "dist/index.js", compatibilityDate: "2026-09-01",
  compatibilityFlags: ["nodejs_compat"],
  bindings: { ZMUX_CLOUD_ORIGIN: origin, BETTER_AUTH_SECRET: secret() },
  d1Databases: ["DB"], durableObjects: { ACCOUNTS: { className: "Account", useSQLite: true } },
  outboundService: () => { throw Error("No external calls allowed"); },
}));
after(() => mf.dispose());
const send = (path, headers = {}, data, method = data ? "POST" : "GET") =>
  mf.dispatchFetch(origin + path, { method, redirect: "manual",
    headers: { origin, "content-type": "application/json", ...headers },
    body: data ? JSON.stringify(data) : undefined });
async function read(res, expected = 200) {
  if (res.status !== expected) assert.fail("Expected " + expected + ", got " + res.status + ": " + (await res.text()).slice(0,160));
  return res.json();
}
let db;
before(async () => {
  db = await mf.getD1Database("DB");
  assert.equal((await send("/ready")).status, 503);
  for (const name of readdirSync("migrations").sort()) {
    const sql = readFileSync("migrations/" + name, "utf8").replace(/^--.*$/gm,"");
    await db.batch(sql.split(";").filter(s => s.trim()).map(s => db.prepare(s)));
  }
});

beforeEach(async () => { await db.prepare("DELETE FROM rateLimit").run(); });
const oauth = { client_id: "zmux-macos-dev", redirect_uri: "zmux-dev://oauth/callback" };
async function login(existing) {
  const credentials = existing ?? { email: randomUUID() + "@example.com", password: secret(), name: "User" };
  const signup = await send(existing ? "/api/auth/sign-in/email" : "/api/auth/sign-up/email", {}, credentials);
  await read(signup);
  const cookie = signup.headers.get("set-cookie").split(";")[0];
  const verifier = secret();
  const state = secret();
  const query = new URLSearchParams({ ...oauth, response_type: "code", state, code_challenge_method: "S256",
    code_challenge: createHash("sha256").update(verifier).digest("base64url") });
  const res = await send("/v1/native/authorize?" + query, {cookie});
  assert.equal(res.status,302);
  const redirect = new URL(res.headers.get("location"));
  assert.equal(redirect.protocol,"zmux-dev:");
  assert.equal(redirect.searchParams.get("state"),state);
  const exchange = code_verifier => send("/v1/native/token",{}, { ...oauth, grant_type: "authorization_code",
    code: redirect.searchParams.get("code"), code_verifier });
  assert.equal((await exchange(secret())).status,400);
  const pair = await Promise.all([exchange(verifier), exchange(verifier)]);
  assert.deepEqual(pair.map(r=>r.status).sort(),[200,400]);
  const { access_token } = await read(pair.find(r=>r.ok));
  return { bearer: {authorization:"Bearer " + access_token}, cookie, credentials };
}
async function register(bearer) {
  const details = { name:"Mac", platform:"macOS", installation_id:randomUUID(), device_secret:secret(), public_key:secret() };
  const {id} = await read(await send("/v1/devices",bearer,details),201);
  assert.equal((await read(await send("/v1/devices",bearer,details))).id,id);
  return { id, details, headers:{ ...bearer, "x-zmux-device-id":id,"x-zmux-device-secret":details.device_secret } };
}
test("browser, schema readiness, PKCE and enrollment", async () => {
  assert.match(await (await send("/")).text(), /Sign in to zmux/);
  assert.equal((await read(await send("/ready"))).capabilities.terminal_relay,"ready");
  assert.equal((await send("/v1/devices",{},{})).status,401);
  const {bearer} = await login();
  const {details} = await register(bearer);
  assert.equal((await send("/v1/devices",bearer,{...details,public_key:secret()})).status,409);
  assert.equal((await read(await send("/v1/me",bearer))).user.name,"User");
});

const root = "/v1/terminal-relay/";
const inbox = root + "inbox";
const requests = root + "requests";
async function peers() {
  const { bearer, cookie } = await login();
  const sender = await register(bearer);
  const host = await register(bearer);
  const epoch = randomUUID();
  const presence = (sharing, grant = epoch) =>
    send("/v1/devices/"+host.id+"/presence",host.headers,{sharing,epoch:grant});
  await read(await presence(true));
  const request = {id:randomUUID(),target_device_id:host.id,payload:secret()};
  return { bearer,cookie,sender,host,epoch,presence,request,url:requests+"/"+request.id };
}

test("account-scoped device lists, workspace metadata and relay routing",async()=>{
  const a = await peers(), b = await peers();
  const workspace = "/v1/workspaces/"+randomUUID();
  const item = {machine:"dev-1",terminal:"build"};
  await read(await send(workspace,a.bearer,item,"PUT"));
  assert.deepEqual((await read(await send("/v1/workspaces",b.bearer))).workspaces,[]);
  assert.equal((await send(workspace,b.bearer,undefined,"DELETE")).status,204);
  assert.equal((await read(await send("/v1/workspaces",a.bearer))).workspaces[0].machine,item.machine);
  assert.equal((await send(workspace,a.bearer,{...item,machine:"ibk_test"},"PUT")).status,400);
  assert.equal((await send(requests,b.sender.headers,a.request)).status,404);
  assert.equal((await send(inbox,{...a.host.headers,...b.bearer})).status,403);
  assert.equal((await send(inbox,a.bearer)).status,403);
  assert.equal((await send(inbox)).status,401);
  const list=await read(await send("/v1/devices",b.bearer));
  assert.deepEqual(list.devices.map(d=>d.id).sort(),[b.sender.id,b.host.id].sort());
});

test("WebSocket hints, concurrent claims, single begin, response and retry",async()=>{
  const {sender,host,epoch,request,url}=await peers();
  const upgrade=await send(root+"events",{...host.headers,upgrade:"websocket"});
  assert.equal(upgrade.status,101);
  const socket=upgrade.webSocket;
  socket.accept();
  try {
    const hint=new Promise(resolve=>socket.addEventListener("message", e=>resolve(e.data),{once:true}));
    await read(await send(requests,sender.headers,request),202);
    assert.equal(await Promise.race([hint,new Promise(resolve=>setTimeout(resolve,3000,"timeout").unref())]),"changed");
    await read(await send(requests,sender.headers,request));
    assert.equal((await send(requests,sender.headers,{...request,payload:secret()})).status,409);
    const poll=async()=> (await read(await send(inbox,host.headers))).requests;
    const claims=(await Promise.all([poll(),poll(),poll()])).flat();
    assert.equal(claims.length,1);
    assert.equal(claims[0].sender_public_key,sender.details.public_key);
    assert.equal(claims[0].target_epoch,epoch);
    assert.equal(claims[0].payload,request.payload);
    const begin=()=>send(url+"/begin",host.headers,undefined,"POST");
    assert.deepEqual((await Promise.all([begin(),begin()])).map(r=>r.status).sort(),[200,409]);
    const payload=randomBytes(80000).toString("base64url");
    assert.equal((await send(url+"/response",host.headers,{payload})).status,204);
    assert.equal((await read(await send(url,sender.headers))).payload,payload);
    assert.equal((await send(url,host.headers)).status,404);
  } finally { socket.close(); }
});

test("device revoke and sharing epoch invalidate claimed work",async()=>{
  const {sender,host,bearer,request,url,presence}=await peers();
  await read(await send(requests,sender.headers,request),202);
  await read(await send(inbox,host.headers));
  await read(await presence(false));
  assert.equal((await presence(true)).status,409);
  await read(await presence(true,randomUUID()));
  assert.equal((await send(url+"/begin",host.headers,undefined,"POST")).status,409);
  assert.equal((await send("/v1/devices/"+host.id,bearer,undefined,"DELETE")).status,204);
  assert.equal((await send(inbox,host.headers)).status,403);
  assert.equal((await send("/v1/devices",bearer,host.details)).status,409);
});

test("native and browser revocation invalidate access",async()=>{
  const {bearer,cookie}=await login();
  assert.equal((await send("/v1/native/revoke",bearer,{})).status,204);
  assert.equal((await send("/v1/me",bearer)).status,401);
  assert.ok((await read(await send("/api/auth/get-session",{cookie}))).user);
  const b=await login();
  assert.ok((await send("/api/auth/sign-out",{cookie:b.cookie},{})).ok);
  assert.equal((await send("/v1/me",b.bearer)).status,401);
});

test("socket command shares the HTTP queue and enforces token revocation", async () => {
  const {sender,host,request,bearer}=await peers();
  const {webSocket: ws}=await send(root+"events",{...sender.headers,upgrade:"websocket"});
  ws.accept();
  const ask = (path,method,body) => new Promise((resolve,reject)=>{
    const id=randomUUID();
    const timer=setTimeout(()=>reject(Error("missing response")),4000);
    ws.addEventListener("message",e=>{
      clearTimeout(timer);
      const reply=JSON.parse(e.data);
      assert.equal(reply.id,id);
      resolve(reply);
    },{once:true});
    ws.send(JSON.stringify({id,path,method,body}));
  });
  try {
    assert.equal((await ask(requests,"POST",request)).status,202);
    const result=await read(await send(inbox,host.headers));
    assert.equal(result.requests[0].id,request.id);
    const closed=new Promise(resolve=>ws.addEventListener("close",e=>resolve(e.code),{once:true}));
    assert.equal((await send("/v1/native/revoke",bearer,{})).status,204);
    assert.equal(await Promise.race([closed,new Promise(resolve=>setTimeout(resolve,3000,"timeout").unref())]),1008);
  } finally { ws.close(); }
});

test("bounded queue and body limits, origin rejection and cookie workspace access",async()=>{
  const {sender,request,cookie}=await peers();
  const key="/v1/workspaces/"+randomUUID();
  const value={machine:"dev",terminal:"agent"};
  await read(await send(key,{cookie},value,"PUT"));
  assert.equal((await send(key,{cookie,origin:"https://other.example"},undefined,"DELETE")).status,403);
  assert.equal((await send(requests,sender.headers,{...request,payload:"x".repeat(400000)})).status,413);
  for(let i=0;i<16;i++) await read(await send(requests,sender.headers,{...request,id:randomUUID()}),202);
  assert.equal((await send(requests,sender.headers,request)).status,429);
});

test("begin checks original sender session even when a second session controls the host", async()=>{
  const first=await login();
  const second=await login(first.credentials);
  const sender=await register(first.bearer), host=await register(second.bearer);
  const presence="/v1/devices/"+host.id+"/presence";
  await read(await send(presence,host.headers,{sharing:true,epoch:randomUUID()}));
  const id=randomUUID();
  await read(await send(requests,sender.headers,{id,target_device_id:host.id,payload:secret()}),202);
  assert.equal((await read(await send(inbox,host.headers))).requests.length,1);
  assert.ok((await send("/api/auth/sign-out",{cookie:first.cookie},{})).ok);
  assert.equal((await send(requests+"/"+id+"/begin",host.headers,undefined,"POST")).status,409);
  assert.equal((await send(requests+"/"+id+"/response",host.headers,{payload:secret()})).status,409);
  assert.equal((await send("/v1/me",second.bearer)).status,200);
});

test("an expired native grant fails closed and cleanup removes only expired grants",async()=>{
  const {bearer}=await login();
  const live=await login();
  const hash=createHash("sha256").update(bearer.authorization.slice(7)).digest("base64url");
  await db.prepare("UPDATE native_grant SET expires=0 WHERE token=?").bind(hash).run();
  assert.equal((await send("/v1/me",bearer)).status,401);
  const worker=await mf.getWorker();
  await worker.scheduled({cron:"*/15 * * * *"});
  assert.equal(await db.prepare("SELECT id FROM native_grant WHERE token=?").bind(hash).first(),null);
  assert.equal((await send("/v1/me",live.bearer)).status,200);
});
