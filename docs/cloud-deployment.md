# Cloud deployment

The owned production origin is **https://zmux.w3api.dev**. Hosted production cloud
deployments remain postponed. On 2026-10-19, separate approval was granted to activate the
persistent serving database through the documented local Docker setup; that operation completed
and is recorded in the [activation receipt](../.agents/tasks/2026-10-19/01-device-terminal-access/references/activation-receipt.md).
The setup does not create or verify a public route itself. Direct public endpoint checks later
verified the existing route; no DNS or tunnel configuration was changed. This does not complete
an authenticated public client journey or claim a hosted deployment.

The native app uses the validated origin in `config/deployment.json`. A running local
cloud service is useful for development and integration testing; it does not replace
production deployment.

## Available Actions workflows

- **Cloud checks** validates the service against disposable PostgreSQL, including native
  PKCE and authorization boundaries.
- **Cloud deployment package** is manually dispatched on `main`. It first calls the cloud
  checks, builds the container and uploads an immutable source-tagged image archive,
  checksum and intended-origin receipt. The receipt explicitly states `deployed: false`.

## Local Docker service and tunnel handoff

On this Linux host, run from the repository root:

```sh
scripts/local-cloud start
scripts/local-cloud check
scripts/local-cloud status
```

`start` runs `bunx path-to-port` in `services/control-plane`; the current result is
**3530**. The tunnel target is **http://127.0.0.1:3530**. The existing public route was
verified on 2026-10-19; no tunnel setting or DNS record was changed.
A tunnel agent in its own network namespace must reach the host loopback explicitly;
its container's `127.0.0.1` addresses that container. The app uses
`https://zmux.w3api.dev` for auth origins and secure cookies. External HTTPS, tunnel
access policy, and browser/native callback checks remain owner-controlled and require
independent validation.

Changing the hostname in Git does not update an already running container. Apply
the updated Compose app configuration when activating the new origin, then verify
that `/v1/config` reports `cloud_origin: https://zmux.w3api.dev` before testing login.

The `zmux-local-cloud` Compose project uses Linux host networking because this host's
outbound firewall blocks newly created Docker bridge subnets. Both services explicitly
bind loopback: Bun at `127.0.0.1:3530`, PostgreSQL at `127.0.0.1:3531`. It does not change
firewall rules or other Docker/PM2 services. The database has a dedicated persistent
`zmux-local-cloud_database` volume. Both containers restart unless manually stopped;
Docker must itself start at boot. The containers have CPU, memory and rotated-log limits.

Credentials, TLS keys, backup dumps and operation logs are stored outside Git at
`~/.local/state/zmux/control-plane/` (directory mode `0700`, private files `0600`).
The `local.env` file is generated once and reused. Keep it with the database volume;
losing it loses the generated database password and rotates authentication keys if
replaced. Do not paste `docker inspect`, `docker compose config`, or environment-file
contents into reports: they can contain secrets. `status` only displays container status.
`ZMUX_LOCAL_STATE` may select a different private directory outside the checkout.

PostgreSQL requires TLS for TCP connections and SCRAM password authentication. A local
CA signs a server certificate with the `127.0.0.1` SAN; Bun trusts only the mounted CA
certificate in addition to its normal trust store through `NODE_EXTRA_CA_CERTS`.
Production certificate validation stays enabled. The leaf certificate expires after
90 days and startup rejects certificates with less than a day remaining. Before expiry,
stop this project, preserve the private directory, remove its `tls/server.crt`, and run
`start` to regenerate its CA/leaf and recreate both containers. This pauses this local
service and does not change the database volume. Monitor certificate expiry and Docker
health while it is exposed through a tunnel.

Every start builds from the locked Bun dependency file, starts PostgreSQL, saves a private
`pg_dump --format=custom` backup, applies the explicit migrations, then starts the app.
A failed backup or migration stops promotion. Backups are local, contain database data,
and have no automated retention or off-host replication. Review migrations for backward
compatibility before restarting an existing service; there is no automatic database
rollback. Off-host recovery remains operational work.

```sh
scripts/local-cloud backup  # retains a private database archive
scripts/local-cloud restore-check # restores a fresh archive into a disposable database
scripts/local-cloud stop    # stops only this project; retains database and credentials
```

`restore-check` takes a fresh backup, restores it transactionally into a randomly named
empty database on the same PostgreSQL instance, verifies the migrated schema and validated
constraints, then drops that temporary database. It never replaces the serving database.
A private `restore-check.json` receipt records the archive hash and schema only, with no
account contents. A failed restore or cleanup returns failure; operation logs remain private.
This requires temporary disk space for a second database and is a local archive recovery
check, not an off-host recovery or browser authentication rehearsal. The development
failure-path check `scripts/test-local-cloud-restore` also uses only disposable databases.

`check` records `/health` and database-backed `/ready` results in private `health.json`.
It records `public_tunnel_verified: false` because the script does not probe the public
route; that value does not reflect the independent direct route checks in the activation receipt.
After migration 003
and its schema checks pass, `/ready` reports identity, devices, organizations, stable
device identity and terminal relay ready; VM and email remain unavailable. The relay
carries encrypted requests through PostgreSQL to a currently running, online Mac that has
explicitly enabled sharing. It does not provision a VM or a separate terminal daemon.
Local readiness does not verify an existing public route or an authenticated public
browser/native flow. The direct public readiness checks passed on 2026-10-19; the authenticated
terminal-client journey remains unverified.

## Rehearse a candidate before promotion

Run `scripts/check-cloud` with the disposable test environment in
[cloud CI](../.github/workflows/cloud.yml). The suite truncates tables. Never supply a serving
database or serving credentials. On a build host with a private registry CA, set
`ZMUX_BUILD_CA_FILE` to the absolute path of the trusted PEM bundle. BuildKit mounts it
only during dependency installation. The runtime still needs its own database trust chain.

To retest a locally loaded image, run `scripts/test-cloud-image zmux-cloud:<source-sha>`.
It starts a new PostgreSQL 18 container with networking disabled and shares only its loopback
interface with the test containers. It applies migrations twice, runs one cleanup, starts
the default image command and checks health, schema readiness, advertised capabilities
and anonymous access denial. No host ports are published. This uses test mode without TLS.
The package workflow repeats this check on the exact image before archiving it.

## Hosted promotion and rollback

This is a runbook for a future protected Actions job. Confirm the provider, project,
region, service, database, approved maintenance window and authority for each mutation
before proceeding. The existing package workflow stops at an archive.

1. Verify the main-branch package checksum, source revision label and image ID. Record the
   previously working image digest and configuration version. Back up PostgreSQL and verify
   restoration into a separate disposable database before migration.
2. Set `NODE_ENV=production`, `ZMUX_CLOUD_ORIGIN=https://zmux.w3api.dev`, `PORT=3000`,
   `HOST=0.0.0.0` on an isolated container network with ingress restricted to the TLS proxy
   (use `127.0.0.1` for a same-namespace proxy), and `TRUST_PROXY=false`. Enable proxy
   trust only when the sole trusted ingress replaces forwarded client IP headers. Preserve
   client ID `zmux-macos-dev` and exact callback `zmux-dev://oauth/callback`.
3. Inject `DATABASE_URL` and a stable random `BETTER_AUTH_SECRET` of at least 32 bytes
   from protected secrets. Use a private PostgreSQL 18 endpoint with a matching hostname
   and trusted certificate. Omit URL TLS overrides. Run `bun run migrate` once using
   the candidate image and schema permissions, then start the default command
   (`bun run start`) with runtime permissions. Keep traffic gated.
4. Require HTTP 200 on `/health` and `/ready`, including stable identity and relay readiness.
   Compare `/v1/config` with the approved origin, callback and capabilities. With separately
   approved test accounts and Macs, verify browser sign-in, native authorization, repeated
   enrollment, explicit sharing, attach, input, resize, reconnect without replay, isolation
   from a second account, then disable sharing and revoke. Verify local use with cloud offline.
   Record results without tokens or terminal contents before admitting traffic.
5. On failure, hold ingress, stop the candidate and restore the previous compatible image and
   configuration. Recheck readiness and authentication before reopening. For a first install,
   leave ingress closed. Preserve the migrated database and backup. There is no down migration.
   If the prior image cannot use the migrated schema, keep traffic paused and seek explicit
   recovery approval before any restore that could discard newer writes.

## Host-selection handoff

If hosted deployment is resumed, extend the package workflow with a deployment job that:

1. Uses a protected `cloud-production` GitHub environment and provider-specific secrets.
2. Deploys the exact validated source/image, without mutable unverified image tags.
3. Injects PostgreSQL credentials and Better Auth secret from environment secrets.
4. Runs the service's migrations through the protected job before promotion.
5. Configures TLS and the owned origin without a fallback to another product's service.
6. Checks the live readiness endpoint and performs the authenticated native/browser journey.
7. Records image/source, origin, migration result and health evidence in the Actions receipt.

Remote host credentials, hosted database provisioning, public DNS/TLS and production mail
configuration remain decisions for that discussion. Local Docker operations are separate
from hosted deployment. The 2026-10-19 serving-database activation was separately approved and
completed; future serving-database or service mutations require separate approval. No hosted
Actions deployment workflow has been added.

The account/device service now provides an encrypted database relay for terminal requests
to explicitly shared, online Macs. The Mac app owns the terminal sessions. This does not
provision VMs or a standalone terminal daemon, and the relay does not configure a Cloudflare
Tunnel route. Keep the implemented capability states explicit in `/v1/config`, `/ready`, and
the native UI. Current endpoint readiness through the existing route is recorded separately
in the activation receipt.

Final hosted macOS workflow
[`39238746402`](https://github.com/ashutoshpw/zmux/actions/runs/39238746402) and Foundation
checks [`39238746676`](https://github.com/ashutoshpw/zmux/actions/runs/39238746676) passed on
source SHA `633347ff33dce806ad99dc3e8662e0be306060c2`. The packaged two-origin lifecycle smoke
passed through the CryptoKit client, sharing host, NativeBridge and Rust PTY owner, with
18x72 kernel resize and the account-switch and sharing-disable checks. Universal artifact
[`12181162700`](https://github.com/ashutoshpw/zmux/actions/runs/39238746402/artifacts/12181162700)
(expires `2026-11-02T11:01:28Z`) was independently verified against that source SHA; its SHA-256 is
`2bf2fe16965952bebe32106bee1b444e9e4b355b816cc132fd640e8ce444ce4e`. The app, CLI and native
bridge library contain both `arm64` and `x86_64` slices. Strict codesign verification passed;
the artifact uses ad-hoc signatures and is not notarized. Physical two-Mac validation and an
authenticated public-route journey remain unverified. These checks do not deploy the service;
the 2026-10-19 persistent serving-database activation was separately approved and completed.
See the [activation receipt](../.agents/tasks/2026-10-19/01-device-terminal-access/references/activation-receipt.md);
future serving-database mutations still require separate approval.

## Remaining service operations

Before production rollout, schedule `bun run cleanup` with the private service environment.
Each invocation removes up to 1,000 expired codes and 1,000 expired native tokens.
Monitor failures and sustained full batches. Define retention separately for revoked records,
preserving revoked installation identities to prevent reenrollment. Establish off-host backups,
restore drills and alerts on readiness failures and database capacity. Device
presence uses an authenticated 15-second lease refreshed by the running app while terminal
sharing is active; registration alone does not establish that a Mac is currently online.

The current service requires stable installation identity fields on `POST /v1/devices`.
Older native clients that send only a device name and platform receive `400 invalid_device`
from the updated service. Keep updated clients and the service rollout coordinated; the
legacy bearer-only heartbeat remains limited to historical rows. See the device-terminal
task's [rollout plan](../.agents/tasks/2026-10-19/01-device-terminal-access/references/rollout.md)
for the local migration sequence, capability checks and rollback limits.
