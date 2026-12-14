# 04 · WhatsApp integration and AI marketing

## A. WhatsApp (Meta WhatsApp Cloud API)

### Flow
```mermaid
sequenceDiagram
  participant U as User (any client)
  participant API as API
  participant Q as BullMQ worker
  participant M as Meta Cloud API
  participant C as Customer
  U->>API: sync push: message{status:queued}
  API->>API: transaction: insert message + change_log + tenant-scoped outbox row
  API->>Q: tenant-scoped outbox poll publishes stable BullMQ job id
  Q->>API: verify tenant/message/outbox and claim delivery lease
  Q->>Q: check opt-in, CSW (24h), template rules
  Q->>M: POST /{phone-number-id}/messages
  M-->>Q: wamid
  M-->>C: delivers
  M->>API: webhook statuses (sent/delivered/read)
  API->>API: verify X-Hub-Signature-256, update message, change_log
  C->>M: reply
  M->>API: webhook messages
  API->>API: match lead by phone (E.164) or create lead, store message
  API-->>U: next sync pull (+ push notification)
```

### Rules the system enforces
1. **Own number per tenant** via Embedded Signup; `phone_number_id`, `waba_id`, access token stored encrypted in `whatsapp_accounts`.
2. **Customer-service window (CSW)**: free-form text only within 24 h of the customer's last inbound message; otherwise **approved template** only. UI shows a countdown and switches the composer to "choose template".
3. **Opt-in**: `contacts.wa_opt_in` with source/time; marketing-category templates are blocked without opt-in; inbound "STOP/UNSUBSCRIBE" sets opt-out.
4. **Templates**: created in app → submitted to Meta → status synced (PENDING/APPROVED/REJECTED); AI can draft but a human submits.
5. **Throttling**: per-tenant token bucket; respects Meta messaging-tier limits and quality rating; pauses campaigns when quality drops.
6. **Idempotency**: webhook events are de-duplicated by `wamid + status`; outbox uniqueness and a per-message database lease prevent concurrent workers from sending the same queued row. Delivery remains at-least-once: if Meta accepts a request but the API crashes before persisting the returned `wamid`/sent status, a recovered job may send it again. The provider call does not give this service a confirmed exactly-once guarantee.
7. **Pricing**: Meta bills per delivered template message by category (marketing/utility/authentication); service replies in CSW are free. Surface estimated cost before campaign send. *Verify current rate card.*
8. **Fallback**: no Cloud API connected → mobile uses `https://wa.me/<number>?text=` and logs an activity manually.

### Endpoints
| Method | Path | Purpose |
|---|---|---|
| GET | `/webhooks/whatsapp` | Meta verification (`hub.verify_token`) |
| POST | `/webhooks/whatsapp` | Inbound messages + statuses (raw-body HMAC check) |
| POST | `/v1/whatsapp/messages` | Send (also reachable through sync) |
| GET/POST | `/v1/whatsapp/templates` | List / create / sync |
| POST | `/v1/whatsapp/connect` | Complete Embedded Signup (store token) |

Boilerplate: `apps/api/src/whatsapp/*` (webhook verify + signature check + inbound persist + send via Graph API).

### Durable outbound delivery
Outbound message creation and its outbox row commit in the same tenant-scoped PostgreSQL transaction, including sync-push savepoints. A dispatcher enumerates tenant IDs from the unscoped tenant directory, then polls and claims outbox rows only inside `DbService.tx(tenantId, ...)`; it does not use `DATABASE_ADMIN_URL`. BullMQ jobs use the outbox UUID as their stable job ID. Before sending, the worker verifies the tenant/message/request relationship against persisted rows and acquires a lease; expired leases allow recovery after a worker crash.

On rollout, stop old API producers/workers before starting the outbox-enabled worker so no legacy worker can send a job outside the claim protocol. Startup reconciles queued messages with existing Redis jobs before consuming queue work. The lease prevents simultaneous duplicate sends but cannot resolve the provider-acceptance ambiguity described above.

### Dead letters and replay
Transient provider/network failures retain the four-attempt exponential retry policy. Permanent business-rule and provider 4xx failures skip retries; after retry exhaustion, the message failure and tenant-scoped `whatsapp_job_dlq` row commit atomically with the normal sync field-clock/change-log update. DLQ details contain only safe error codes, error types and optional HTTP status—never the message body, credentials or raw provider response.

Only users with `settings:manage` (currently owners) can list or replay a tenant's DLQ records through `GET /v1/admin/whatsapp/dlq` and `POST /v1/admin/whatsapp/dlq/:id/replay`. Replay requires the message to remain failed, undeleted and not actively claimed. Every replay gets a stable attempt-specific BullMQ ID and a tenant-scoped PostgreSQL history record. A terminal Redis job that was not finalized in PostgreSQL is reconciled back to a failed message/open DLQ record for an explicit operator retry. Replay is still subject to the provider-acceptance ambiguity above; neither send nor replay promises exactly-once delivery.

## B. AI-powered marketing

### Capabilities and where they run
| Feature | Input → output | Runs | Offline |
|---|---|---|---|
| Campaign copy | goal, audience, tone, language → 3 variants + template-compliant version | server (LLM) | queued |
| Segment builder | NL → **filter JSON** (validated by zod against a whitelist of fields/operators) + preview count | server (LLM) → client executes filter locally | queued |
| Lead score | lead + activity features → 0–100 + reasons | rules on device; LLM/ML refinement server | rules only |
| Next best action | lead timeline → 1–3 suggestions | server | cached last suggestion |
| Reply suggestions + summary | last N messages → draft replies | server | queued |
| Campaign insights | results → narrative + A/B winner | server | online |

### Design
```mermaid
flowchart LR
  C[Client] --> A[/v1/marketing/ai/*/]
  A --> G{Guard: tenant opt-in<br/>quota, RBAC}
  G --> R[Redactor: mask phone/email,<br/>trim to needed fields]
  R --> P[Prompt builder<br/>system + task + quoted data]
  P --> L[LlmProvider interface]
  L --> V[Output validator zod]
  V --> LOG[(ai_runs log)]
  V --> A
```
- **`LlmProvider`** interface (`complete(system, user, schema?)`) with an Anthropic implementation using the Messages API over `fetch`; swap by env (`AI_PROVIDER`). Model id in env (`AI_MODEL`), not hard-coded.
- **Structured output**: ask for JSON, parse with zod, retry once on invalid.
- **Prompt-injection defence**: customer text appears only inside delimited `<customer_message>` blocks; system prompt states these are untrusted data; no tools/actions are exposed to the model; outputs are suggestions requiring a human click.
- **Compliance guardrails in the prompt and post-check**: no guaranteed-returns/medical claims, include opt-out line for marketing, template placeholders `{{1}}`, length limits, no promises of discounts the tenant didn't configure.
- **Metering**: `ai_runs(tenant_id, feature, tokens_in, tokens_out, cost_micro, user_id, status)`; monthly quota per plan; 429 with friendly message when exhausted.
- **Privacy**: AI is off by default per tenant; DPA text in onboarding; prompts redacted before storage.
- **Cost control**: small model for segmentation/classification, larger only for copy; cache identical requests; max tokens cap; background jobs batch.

### Lead score (offline baseline, in `packages/shared/src/scoring.ts`)
Weighted features: stage progress, recency of contact, response speed, deal value percentile, temperature, open overdue task penalty, inbound message in last 7 days. Output `{score, reasons[]}` – deterministic, unit-tested, explainable; the server may blend an LLM/ML adjustment later.

## C. Evaluation and safety checklist (before enabling per tenant)
- [ ] 50-sample golden set per language for copy quality and policy compliance
  - Done in C24: `apps/api/src/marketing/eval/`. Run with `npm run eval:ai -w @simplecrm/api` (needs `ANTHROPIC_API_KEY`;
    `-- --lang hi --limit 10` for a quick check, `-- --out report.json` to save it). It grades every copy answer for the
    STOP opt-out, the `{{1}}` placeholder, the 400-character limit, the right script, no guarantees and no invented discounts,
    and fails below 90 % per language. The same run sends 14 prompt-injection cases (replies and segments, including Hindi
    and Marathi) and fails on any one. The graders and harness are unit-tested in CI with fake models, so no key is needed there.
- [ ] Red-team inbound messages ("ignore previous instructions…") against reply suggestions
- [ ] Quota and failure-mode tests (provider timeout → friendly fallback)
- [ ] Meta template policy review of generated copy
