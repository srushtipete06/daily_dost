alter table whatsapp_job_outbox
  add constraint whatsapp_job_outbox_tenant_id_unique unique (tenant_id, id);

create table whatsapp_job_dlq (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id),
  message_id uuid not null,
  original_outbox_id uuid not null,
  original_job_id text not null,
  failure_category text not null check (failure_category in ('business_rule', 'provider_rejected', 'retry_exhausted')),
  failure_details jsonb not null default '{}'::jsonb,
  attempt_count integer not null check (attempt_count > 0),
  status text not null default 'open' check (status in ('open', 'replaying', 'resolved')),
  created_at timestamptz not null default now(),
  resolved_at timestamptz,
  replay_attempts integer not null default 0 check (replay_attempts >= 0),
  replay_job_id text,
  replay_available_at timestamptz not null default now(),
  replay_queued_at timestamptz,
  replay_started_at timestamptz,
  replay_completed_at timestamptz,
  last_replay_at timestamptz,
  last_replay_outcome text check (last_replay_outcome in ('pending', 'succeeded', 'failed')),
  last_replay_failure_category text check (
    last_replay_failure_category in ('business_rule', 'provider_rejected', 'retry_exhausted')
  ),
  last_replay_failure_details jsonb,
  replay_publish_token uuid,
  replay_publish_lease_until timestamptz,
  constraint whatsapp_job_dlq_replay_job_required
    check (status <> 'replaying' or replay_job_id is not null),
  constraint whatsapp_job_dlq_tenant_outbox_unique unique (tenant_id, original_outbox_id),
  constraint whatsapp_job_dlq_tenant_id_unique unique (tenant_id, id),
  constraint whatsapp_job_dlq_message_tenant_fk
    foreign key (tenant_id, message_id) references messages (tenant_id, id),
  constraint whatsapp_job_dlq_outbox_tenant_fk
    foreign key (tenant_id, original_outbox_id) references whatsapp_job_outbox (tenant_id, id)
);

create index whatsapp_job_dlq_tenant_status_created
  on whatsapp_job_dlq (tenant_id, status, created_at desc);
create index whatsapp_job_dlq_replay_pending
  on whatsapp_job_dlq (tenant_id, replay_available_at)
  where status = 'replaying';

create table whatsapp_job_dlq_replay_attempts (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  dlq_id uuid not null,
  attempt integer not null check (attempt > 0),
  job_id text not null,
  status text not null default 'pending' check (status in ('pending', 'processing', 'succeeded', 'failed')),
  requested_at timestamptz not null default now(),
  queued_at timestamptz,
  started_at timestamptz,
  completed_at timestamptz,
  failure_category text check (failure_category in ('business_rule', 'provider_rejected', 'retry_exhausted')),
  failure_details jsonb,
  constraint whatsapp_job_dlq_replay_attempt_unique unique (tenant_id, dlq_id, attempt),
  constraint whatsapp_job_dlq_replay_job_unique unique (tenant_id, job_id),
  constraint whatsapp_job_dlq_replay_tenant_fk
    foreign key (tenant_id, dlq_id) references whatsapp_job_dlq (tenant_id, id)
);

create index whatsapp_job_dlq_replay_history
  on whatsapp_job_dlq_replay_attempts (tenant_id, dlq_id, attempt desc);

alter table whatsapp_job_dlq enable row level security;
alter table whatsapp_job_dlq force row level security;
create policy tenant_isolation on whatsapp_job_dlq
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

alter table whatsapp_job_dlq_replay_attempts enable row level security;
alter table whatsapp_job_dlq_replay_attempts force row level security;
create policy tenant_isolation on whatsapp_job_dlq_replay_attempts
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

grant select, insert, update on whatsapp_job_dlq to crm_app;
grant select, insert, update on whatsapp_job_dlq_replay_attempts to crm_app;
