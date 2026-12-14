-- A22 · Retain a per-tenant cursor floor and support targeted device resync.
alter table users add constraint users_tenant_id_id_key unique (tenant_id, id);

create table sync_tenant_state (
  tenant_id uuid primary key references tenants(id),
  compacted_through_seq bigint not null default 0 check (compacted_through_seq >= 0),
  updated_at timestamptz not null default now()
);

create table sync_resync_requests (
  tenant_id uuid not null references tenants(id),
  user_id uuid not null,
  device_id text not null check (length(device_id) between 1 and 100),
  request_id uuid not null default gen_random_uuid(),
  requested_at timestamptz not null default now(),
  primary key (tenant_id, user_id, device_id),
  foreign key (tenant_id, user_id) references users(tenant_id, id)
);

alter table sync_tenant_state enable row level security;
alter table sync_tenant_state force row level security;
create policy tenant_isolation on sync_tenant_state
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

alter table sync_resync_requests enable row level security;
alter table sync_resync_requests force row level security;
create policy tenant_isolation on sync_resync_requests
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

grant select, insert, update, delete on sync_tenant_state, sync_resync_requests to crm_app;

-- A sequence value allocated before commit is not a safe pull cursor. Serialize all writes
-- for a tenant, and allocate seq only after the transaction owns that tenant's write barrier.
alter table change_log alter column seq drop default;

create or replace function public.assign_change_log_seq_after_tenant_lock()
returns trigger
language plpgsql
set search_path = pg_catalog, public
as $$
begin
  perform pg_advisory_xact_lock(hashtextextended(new.tenant_id::text, 0));
  new.seq := nextval(pg_get_serial_sequence('public.change_log', 'seq')::regclass);
  return new;
end;
$$;

create trigger change_log_assign_commit_order
before insert on change_log
for each row execute function public.assign_change_log_seq_after_tenant_lock();
