alter table messages
  add constraint messages_tenant_id_id_unique unique (tenant_id, id);

create table whatsapp_job_outbox (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id),
  message_id uuid not null,
  request_id text not null,
  bull_job_id text,
  created_at timestamptz not null default now(),
  published_at timestamptz,
  available_at timestamptz not null default now(),
  publish_attempts integer not null default 0 check (publish_attempts >= 0),
  publish_lease_token uuid,
  publish_lease_until timestamptz,
  delivery_claim_token uuid,
  delivery_lease_until timestamptz,
  constraint whatsapp_job_outbox_tenant_message_unique unique (tenant_id, message_id),
  constraint whatsapp_job_outbox_message_tenant_fk
    foreign key (tenant_id, message_id) references messages (tenant_id, id)
);

create index whatsapp_job_outbox_pending
  on whatsapp_job_outbox (tenant_id, available_at, created_at)
  where published_at is null;

create index whatsapp_job_outbox_terminal_reconcile
  on whatsapp_job_outbox (tenant_id, published_at, created_at)
  where published_at is not null;

alter table whatsapp_job_outbox enable row level security;
alter table whatsapp_job_outbox force row level security;
create policy tenant_isolation on whatsapp_job_outbox
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

grant select, insert, update on whatsapp_job_outbox to crm_app;
