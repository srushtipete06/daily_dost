-- A21 · Preserve superseded field values with the causal context and author needed to audit them.
-- Existing rows have no per-field author history; field_actors is populated for future writes.
alter table leads add column field_actors jsonb not null default '{}'::jsonb;
alter table tasks add column field_actors jsonb not null default '{}'::jsonb;
alter table notes add column field_actors jsonb not null default '{}'::jsonb;
alter table messages add column field_actors jsonb not null default '{}'::jsonb;

create table conflict_records (
  id uuid primary key,
  tenant_id uuid not null references tenants(id),
  entity text not null,
  row_id uuid not null,
  field text not null,
  losing_value jsonb not null,
  losing_actor_id uuid references users(id),
  losing_hlc text not null,
  created_at timestamptz not null default now()
);
create index conflict_records_tenant_entity_created
  on conflict_records (tenant_id, entity, created_at desc, id desc);

alter table conflict_records enable row level security;
alter table conflict_records force row level security;
create policy tenant_isolation on conflict_records
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

grant select, insert on conflict_records to crm_app;
revoke update, delete, truncate on conflict_records from crm_app;
