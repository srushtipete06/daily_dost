-- C7 · Push tokens: a mobile device's Expo/FCM/APNs push token, bound to its device row.
-- A token is revoked (active = false) when the device reports it as invalid, so failed sends
-- do not retry forever and a signed-out device stops receiving pushes.
create table if not exists push_tokens (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id),
  user_id uuid not null references users(id),
  device_id text not null,
  token text not null,
  platform text not null check (platform in ('expo', 'fcm', 'apns')),
  active boolean not null default true,
  revoked_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (tenant_id, user_id, device_id, token)
);
create index if not exists push_tokens_user_active on push_tokens (tenant_id, user_id) where active;
create index if not exists push_tokens_device on push_tokens (tenant_id, device_id);

alter table push_tokens enable row level security;
alter table push_tokens force row level security;
do $$ begin
  if not exists (select 1 from pg_policy p join pg_class c on c.oid = p.polrelid
                  where c.relname = 'push_tokens' and p.polname = 'tenant_isolation') then
    create policy tenant_isolation on push_tokens
      using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
      with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
  end if;
end $$;

grant select, insert, update, delete on push_tokens to crm_app;
