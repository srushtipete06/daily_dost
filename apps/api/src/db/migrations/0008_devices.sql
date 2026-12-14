-- S3 · A10. One row per (user, device): where a session lives, when it last proved itself online,
-- and whether an admin or the user has revoked it.
--
-- FR-AUTH-03: after one online sign-in a device may work offline for `offlineSessionDays`, then must
-- sign in online again. The client enforces that (C2 / B3); this table lets the server enforce it
-- too. When a device's online sign-ins are further apart than the window, the gap past the window
-- is recorded as [lapsed_from, lapsed_until), and pushed changes stamped inside it are refused.
-- Only the latest such gap is kept: an older one has long since been pushed or refused.
create table if not exists devices (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id),
  user_id uuid not null references users(id),
  device_id text not null,
  platform text not null default 'web' check (platform in ('web','desktop','mobile')),
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  online_auth_at timestamptz not null default now(),
  lapsed_from timestamptz,
  lapsed_until timestamptz,
  revoked_at timestamptz,
  unique (tenant_id, user_id, device_id)
);
create index if not exists devices_user on devices (tenant_id, user_id);

alter table devices enable row level security;
alter table devices force row level security;
do $$ begin
  if not exists (select 1 from pg_policy p join pg_class c on c.oid = p.polrelid
                  where c.relname = 'devices' and p.polname = 'tenant_isolation') then
    create policy tenant_isolation on devices
      using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
      with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
  end if;
end $$;

-- Sessions that already exist get a device row on their next refresh; nothing to backfill.
grant select, insert, update, delete on devices to crm_app;
