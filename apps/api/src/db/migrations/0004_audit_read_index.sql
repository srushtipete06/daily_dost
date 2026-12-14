-- migrate:no-transaction
-- A6 · The index behind GET /v1/admin/audit: (tenant_id, created_at desc, id desc) is exactly the
-- order the page is read in. Built concurrently, because audit_log takes a row on every login and
-- an ordinary `create index` would block those writes for the length of the build. `if not exists`
-- keeps a retry safe: a concurrent build that fails leaves an invalid index behind, which this
-- statement would otherwise trip over.
create index concurrently if not exists audit_log_tenant_created_id
  on audit_log (tenant_id, created_at desc, id desc);
