# Zmux on Cloudflare

The Worker serves the browser account page and native API. D1 stores Better Auth accounts,
MFA state, organizations, one-use PKCE grants, token hashes and InstaBox shortcuts. One
SQLite Durable Object per user owns installation proofs, public keys, sharing leases and the
bounded encrypted relay. The Mac owns its PTYs and encryption keys. Local terminals and SSH
remain independent of this service. The PostgreSQL service remains a separate deployment.

## Try it locally from source

Use Node 24.22.3 and npm. From `services/cloudflare` run these commands on a fresh checkout.

```sh
npm ci --ignore-scripts
npm run check
npx --no-install wrangler d1 migrations apply DB --local
(umask 077 && set -C && printf 'BETTER_AUTH_SECRET=%s\n' "$(openssl rand -hex 32)" > .dev.vars)
npm run dev
```

Open http://127.0.0.1:8787 and sign up with disposable details. Keep the local secret
stable across restarts. The database and objects under `.wrangler/state` are disposable.
Tests use fresh Miniflare storage with outbound requests disabled. The local bindings
use a placeholder database ID, no routes, no preview URLs and no workers.dev endpoint.

## Bring your own InstaBox account

Run the launcher inside an interactive zmux terminal. Put the included `bin` directory on
your PATH. Install the [official InstaBox CLI](https://instabox.sh/docs/access/ssh)
separately and sign in locally. Use a trusted CLI installation, OpenSSH and a Linux
machine with tmux installed. Check the account and machine name before connecting.
The provider gateway terminates SSH. Machine creation, running and waking may cost money.

```sh
export PATH="$PWD/bin:$PATH"
zmux-instabox list
zmux-instabox shell dev
zmux-instabox attach dev work
```

The last command refreshes the provider certificate, reads its generated SSH host block
and requests a PTY. It attaches to the named tmux session or creates it if absent.
Detach with Ctrl-B then D. Run the same command after reconnecting. SSH host verification
must succeed. Check the official CLI configuration if it fails. Use `shell` for a plain
interactive login. Check [pause and runtime limits](https://instabox.sh/docs/machines/auto-pause)
before depending on uninterrupted background work.

The signed-in account page lets you save up to 100 pairs of machine and session names
and copy the corresponding attach command on another device. Each device needs the same
provider account and launcher. The names are plaintext metadata. Never paste credentials
into either field. Forgetting a shortcut only removes its D1 record. It leaves the machine running.

Explicit lifecycle commands are `zmux-instabox create NAME`, `suspend NAME`, `resume NAME`
and `delete NAME NAME`. The last command requires repeating the exact name and invokes
InstaBox removal, which may permanently destroy data. Provider authentication stays on
the user's computer. The Worker never accepts an InstaBox key or runs a shell. This
release uses the terminal launcher, with no new AppKit workspace picker.

## Protocol and acceptance

The HTTP routes follow the repository's device terminal v1 contract. Registration is
idempotent per owner and installation. Sharing requires a device proof and an explicit
15-second lease. Requests expire after 20 seconds, with 60 seconds of retry history.
A host must claim and then begin an operation before touching its Rust session. Only the
original sender grant can read its reply. A disconnect after begin is an unknown outcome.
Do not replay input. Native clients can keep polling with no protocol change.

For opt-in WebSockets upgrade `/v1/terminal-relay/events` with the same bearer and
`X-Zmux-Device-Id` and `X-Zmux-Device-Secret` headers as HTTP. The server sends
the text `changed` when work or a reply arrives. Read immediately on connect and after
reconnecting because hints can be missed. Send one JSON command at a time, for example

```json
{"id":"fcfbd073-b05a-4ad2-a276-4e2444f52c9e","method":"GET","path":"/v1/terminal-relay/inbox"}
```

Replies contain `id`, HTTP `status` and `body`. POST commands take the same JSON
`body` as HTTP. The frame ID is a correlation ID. The enclosed request ID controls
idempotency. Every socket command rechecks the grant, session and device. The native
app currently uses HTTP. The service treats encrypted payloads as opaque bytes.

## Package, deployment and rollback

`./package.sh` on Linux tests the committed source and emits a checksummed candidate in
`dist/`. GitHub Actions builds the same artifact without cloud credentials. The archive
contains the compiled module, source map, static assets, local Wrangler configuration,
launcher, D1 migrations, receipt, lockfile and licenses. From an extracted archive, use
Wrangler 4.177.0 for the local migrations and `wrangler dev --local --ip 127.0.0.1 --port 8787`
after creating .dev.vars as above. No source build is required.

For a future approved protected GitHub Actions job only:

1. Verify the SHA-256 and receipt against the reviewed commit. Record the prior Worker
   version, D1 recovery bookmark, object namespace and routing. Use a fresh staging D1
   database. Existing PostgreSQL accounts, MFA, devices and revocations do not migrate
   automatically. Keep origins separate until a migration and rollback drill passes.
2. Confirm Cloudflare account, Worker name, database name and ID, isolated HTTPS origin,
   ingress permissions, billing limits and change window. Set `CLOUDFLARE_ACCOUNT_ID`
   and a narrowly scoped `CLOUDFLARE_API_TOKEN` in the protected Actions environment.
   Set `name`, D1 `database_name` and `database_id`, and `vars.ZMUX_CLOUD_ORIGIN` in
   the candidate config. Bind `DB`, `ACCOUNTS` (SQLite class `Account`, migration v1)
   and `ASSETS` as checked in. Use the Worker secret `BETTER_AUTH_SECRET` with at least
   32 random bytes and keep it stable. No provider API key is required.
3. Keep public ingress closed. Apply `wrangler d1 migrations apply DB --remote` and deploy
   via `wrangler deploy` from the verified archive using that config. Set the secret via
   protected secret injection before opening any route. Check plan CPU limits for password
   hashing, rate limits, recovery and logs. Keep Authorization, cookies, device proofs,
   OAuth URLs and relay contents out of logs. Only enable a separately approved route.
4. Check /health, /ready and /v1/config. Require browser signup, MFA, native callback
   `zmux-dev://oauth/callback` for `zmux-macos-dev`, repeated enrollment, two-account
   isolation, two-Mac encrypted attach, resize, reconnect and revoke. Validate the
   launcher against an authorized test machine. Verify normal local use while offline.
5. If checks fail, block ingress and revert to the recorded compatible Worker version
   or previous service route. For a first deployment leave the route disabled. Retain
   D1 and object storage. Code rollback does not undo either schema or data. Reconcile
   revocations before any separately approved database restore or cutover. Never restore
   stale relay commands or silently fail over identity between providers.

The Worker uses Better Auth 1.7.8 (MIT) and its pinned dependencies. The distribution
includes third-party license texts. The InstaBox CLI, OpenSSH and tmux are external tools.
