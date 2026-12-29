# Control-plane readiness follow-up

Base `bb0228a05dba5abff43afbcde7938cb2696867a3`. The smallest deployable unit is the
existing identity, device registry and relay image. The 2026-10-14 cloud packaging task
covers packaging only. The prior activation receipt is historical evidence. Current
hosting and physical acceptance are still open. No general workspace sync API was found.
Mobile clients, VM provisioning, a standalone host and SSH changes remain separate.

- Clean Bun 1.4.2 frozen install and PostgreSQL 18 migrations 001–003 passed. Baseline
  typecheck and 35 tests passed. A restrictive checkout reproduced an unreadable package
  for the non-root runtime. Correcting packaged file modes fixed migration and startup.
- `scripts/check-cloud` passed typecheck, 36 tests (452 assertions) and the isolated
  Docker image check. The new HTTP case covers two accounts with online sharing hosts,
  independent device lists, inbox and request ownership, and revocation after claim.
  HTTP fixtures exercise opaque payloads. Rust retains namespace and exact session checks.
- The packaged service migrated a fresh database twice, ran cleanup and served health,
  readiness and config while rejecting anonymous device and inbox reads. Test loopback
  only. The build consumed the local trusted CA bundle through a BuildKit secret mount.
- `scripts/check` stopped at missing Cargo on Linux. No change to the Rust or AppKit
  owners. Physical Macs, current native client encryption and PTY behavior, authenticated
  public access, production TLS, hosted recovery and live deployment remain unverified.
  Follow the [promotion and rollback runbook](../../../../../docs/cloud-deployment.md)
  after target selection and separate approval.
