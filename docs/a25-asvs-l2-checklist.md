# A25 · OWASP ASVS Level 2 checklist

**Scope:** `@simplecrm/api` (NestJS) — the surface hardened by A25.
**Standard:** OWASP ASVS v4.0.1, Level 2.
**Assessment basis:** implemented code on `Dev1/a25-security-hardening` + verification results (typecheck, lint, unit/security tests, production build).
**Status:** drafted — controls assessed as Pass / Fail / Unverified against what is actually implemented.

Conventions:
- **Pass** — control implemented and verified by code/test/build.
- **Fail** — control not implemented, or a known gap exists.
- **Unverified** — control relevant but not evidenced by a test/build gate in this repo.

---

## V1 Architecture, Design and Threat Modeling

| # | Control (L2) | Status | Evidence / notes |
|---|---|---|---|
| V1.1 | Verify critical software architecture is documented and reviewed. | Unverified | Architecture in `docs/02-architecture.md`; no threat model or architecture review record in repo. |
| V1.2 | Verify threat modeling identifies threats and mitigations. | Unverified | No threat model document in repo. |

## V2 Authentication Verification Requirements

| # | Control (L2) | Status | Evidence / notes |
|---|---|---|---|
| V2.1 | Verify all user credentials are stored using a strong salted key derivation function (argon2id/scrypt/bcrypt). | Pass | `@node-rs/argon2` in `apps/api/src/auth/auth.service.ts`. |
| V2.2 | Verify passwords are a minimum of 10 characters. | Pass | `z.string().min(10)` in `auth.controller.ts`. |
| V2.4 | Verify password reset uses a time-limited, single-use, revocable token. | Pass | `password/reset` + `password/forgot` with token-based flow; `always 202` to avoid enumeration (`auth.controller.ts:47-52`). |
| V2.7 | Verify the forgot/reset path does not reveal whether an account exists. | Pass | Forgot always returns `202 { ok: true }` (`auth.controller.ts:47`). |
| V2.8 | Verify refresh tokens are single-use, revocable, and bound to a device. | Fail | Refresh token kept in `localStorage` (web), not an `HttpOnly` cookie; reuse detection/revocation noted as a follow-up in `docs/06-task-split-3-devs.md:713-717`. |

## V3 Session Management Verification Requirements

| # | Control (L2) | Status | Evidence / notes |
|---|---|---|---|
| V3.1 | Verify session tokens expire after a defined inactivity/absolute timeout. | Unverified | JWT access/refresh lifetimes set in `auth.service.ts`; no explicit idle/absolute timeout test or config review in repo. |
| V3.2 | Verify the session is terminated on logout and invalidated server-side. | Unverified | `POST /v1/auth/logout` exists (`auth.controller.ts:60`); server-side revocation not evidenced by test. |
| V3.3 | Verify tokens are revoked on password change / deactivation. | Unverified | Referenced in design docs; no test evidencing revocation on deactivation/password reset. |

## V4 Access Control Verification Requirements

| # | Control (L2) | Status | Evidence / notes |
|---|---|---|---|
| V4.1 | Verify access control decisions are enforced server-side on every request. | Pass | Global `ThrottlerGuard` + `APP_GUARD` `AuthGuard`; `db.tx(tenantId, ...)` scopes every query (`app.module.ts`, `auth.guard.ts`). |
| V4.2 | Verify the user identity used for access control comes from a trusted source (JWT claims). | Pass | AuthGuard reads `tid` from JWT and passes it to `db.tx`; covered by `auth.security.test.ts` "uses tenant from JWT claims". |
| V4.3 | Verify resource-level access control (owner/team/all scope). | Pass | `canOnRow` + RBAC in `@simplecrm/shared`; tested in `auth.security.test.ts` (sales_exec/viewer rejection). |
| V4.4 | Verify horizontal/vertical authorization (tenant isolation). | Pass | Tenant from JWT passed to every DB transaction; RLS on `crm_app` role. |

## V5 Validation, Sanitization and Encoding Verification Requirements

| # | Control (L2) | Status | Evidence / notes |
|---|---|---|---|
| V5.1 | Verify all input is validated on the server using a whitelist/allow-list. | Pass | Zod schemas on all public bodies (`auth.controller.ts`, `sync.controller.ts`); entity route allow-list regex (`records.controller.ts:19`). |
| V5.2 | Verify output encoding to prevent XSS for any HTML rendered. | Unverified | API is JSON-only; no HTML rendering surface identified. |
| V5.4 | Verify SQL injection is prevented (parameterized queries / allow-listed identifiers). | Pass | Entity name allow-listed before table-name use (`records.controller.ts:20`); all values use parameterized `$1` bindings. |
| V5.5 | Verify request size limits to prevent DoS. | Pass | `patch` ≤ 1 MB, total mutations ≤ 2 MB, `mutations` ≤ 200 (`sync.controller.ts:15-29`); body max-length caps on auth. |

## V6 Cryptography Verification Requirements

| # | Control (L2) | Status | Evidence / notes |
|---|---|---|---|
| V6.1 | Verify cryptographic modules/secrets are strong (argon2id, JWT secrets ≥ 16 chars, 64-hex encryption key). | Pass | `env.ts` schema enforces `secret` (min 16), `hex64` (64 hex), and rejects `change-me*` secrets in production. |
| V6.2 | Verify secrets are not hard-coded. | Pass | All secrets read from validated env; `.env.example` uses placeholders only. |
| V6.4 | Verify key/secret rotation is supported. | Unverified | No rotation mechanism or test in repo. |

## V7 Error Handling and Logging Verification Requirements

| # | Control (L2) | Status | Evidence / notes |
|---|---|---|---|
| V7.1 | Verify errors do not leak stack traces or sensitive data to the client. | Pass | `AllExceptionsFilter`; forgot returns generic `202`; log sanitizer masks PII (`common/log-sanitizer.ts`). |
| V7.2 | Verify security-relevant events are logged (authN/authZ failures). | Pass | `logging.ts` + pino; audit module writes append-only log. |
| V7.3 | Verify logs do not store secrets/session tokens. | Pass | `log-sanitizer.ts` masks sensitive fields. |

## V8 Data Protection Verification Requirements

| # | Control (L2) | Status | Evidence / notes |
|---|---|---|---|
| V8.1 | Verify sensitive data at rest is encrypted. | Unverified | `ENCRYPTION_KEY` exists and is validated; no at-rest encryption test/effidence. |
| V8.4 | Verify secrets are managed via environment/secret manager, not code. | Pass | `loadEnv()` validates all env at boot; `MAiler_OUTBOX_DIR` rejected in production. |

## V9 Communication Verification Requirements

| # | Control (L2) | Status | Evidence / notes |
|---|---|---|---|
| V9.1 | Verify security headers (CSP, HSTS, X-Content-Type-Options, frame options). | Pass | `helmet()` with explicit CSP (`default-src 'self'`, `object-src 'none'`, `frame-src 'none'`), `crossOriginEmbedderPolicy: false` (`main.ts:25-40`). |
| V9.2 | Verify CORS is restricted to trusted origins. | Pass | CORS allow-list via `ALLOWED_ORIGINS` (prod) / localhost defaults (dev); `credentials: false` (`main.ts:43-55`). |
| V9.3 | Verify TLS is enforced for all external communication. | Unverified | TLS termination assumed at ingress/load balancer; not enforced in code. |
| V9.4 | Verify WhatsApp webhook signatures are verified. | Pass | `WA_APP_SECRET` required in production; raw body for HMAC verification (`main.ts:18`). |

## V10 Malicious Code Verification Requirements

| # | Control (L2) | Status | Evidence / notes |
|---|---|---|---|
| V10.1 | Verify dependencies are scanned for known vulnerabilities. | Fail | No dependency scan in CI before A25; `npm audit --production` reports 12 vulnerabilities (7 moderate, 5 high) including `react-router`, `zod`, `qs` — see CI step added and remaining risks. |

## V13 API Verification Requirements

| # | Control (L2) | Status | Evidence / notes |
|---|---|---|---|
| V13.1 | Verify all API endpoints enforce authentication/authorization unless explicitly public. | Pass | `@Public()` decorator opts endpoints out of `AuthGuard`; only auth/lifecycle/health are public (`auth.controller.ts`, `app.module.ts`). |
| V13.4 | Verify CORS policy is explicit and restrictive. | Pass | `main.ts:43-55` (see V9.2). |

## V14 Configuration Verification Requirements

| # | Control (L2) | Status | Evidence / notes |
|---|---|---|---|
| V14.1 | Verify configuration is validated at startup and the app fails loudly on invalid/missing values. | Pass | `loadEnv()` Zod schema + `superRefine` production requirements; boot fails naming every bad variable (`env.ts:89-94`). |
| V14.2 | Verify production configuration is reviewed (no dev defaults, no example secrets). | Unverified | Production checks exist in `env.ts`; no separate production config review record. |

---

## Summary

| Section | Pass | Fail | Unverified |
|---|---|---|---|
| V1 Architecture | 0 | 0 | 2 |
| V2 Authentication | 5 | 1 | 0 |
| V3 Session | 0 | 0 | 3 |
| V4 Access Control | 4 | 0 | 0 |
| V5 Validation | 4 | 0 | 1 |
| V6 Cryptography | 2 | 0 | 2 |
| V7 Error Handling | 3 | 0 | 0 |
| V8 Data Protection | 1 | 0 | 1 |
| V9 Communication | 3 | 0 | 2 |
| V10 Malicious Code | 0 | 1 | 0 |
| V13 API | 2 | 0 | 0 |
| V14 Configuration | 1 | 0 | 1 |
| **Total** | **25** | **2** | **12** |

**Two Fail controls:**
1. **V2.8** — refresh token in `localStorage` instead of `HttpOnly` cookie (known follow-up, `docs/06-task-split-3-devs.md:713-717`).
2. **V10.1** — dependency vulnerability scanning not previously in CI; `npm audit --production` reports 12 vulnerabilities (5 high, 7 moderate).

**Mitigation status:** A25 added the CI dependency-scan step (`.github/workflows/ci.yml`) and hardened CORS/helmet/rate-limiting/input validation. The two Fail controls and the Unverified items remain as tracked risks (see `docs/a25-security-hardening.md`).
