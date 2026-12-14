// Black-box smoke test against a running API + seeded DB.
//   API=http://localhost:3000 node apps/api/test/e2e-smoke.mjs   (password = see src/db/seed.ts)
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
const API = process.env.API ?? 'http://localhost:3000';
const PW = process.env.SEED_PASSWORD ?? 'Demo@12345';
let failed = 0, total = 0;
const ok = (c, m) => { total++; console.log((c ? '  PASS ' : '  FAIL ') + m); if (!c) failed++; };
const j = async (path, { token, method = 'GET', body } = {}) => {
  const r = await fetch(API + path, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: await r.json().catch(() => ({})) };
};
const login = async (u) => (await j('/v1/auth/login', { method: 'POST', body: { tenant: 'demo', email: `${u}@demo.test`, password: PW, deviceId: 'smoke' } })).body;
let ctr = 0;
const hlc = (node) => `${String(Date.now()).padStart(13, '0')}-${String(ctr++).padStart(4, '0')}-${node}`;
const push = (token, mutations) => j('/v1/sync/push', { token, method: 'POST', body: { protocol: 1, deviceId: 'smoke', mutations } });
const pull = async (token, cursor = 0) => (await j(`/v1/sync/pull?cursor=${cursor}&limit=1000`, { token })).body;
const mut = (entity, rowId, patch, node = 'smoke') => ({ id: randomUUID(), entity, rowId, op: 'upsert', patch, hlc: hlc(node) });
const basedMut = (entity, rowId, patch, clock, baseClocks) => ({
  ...mut(entity, rowId, patch),
  hlc: clock,
  baseClocks,
});

const users = {};
for (const u of ['owner', 'manager', 'exec1', 'exec2', 'marketing', 'viewer']) users[u] = await login(u);
ok(Object.values(users).every((u) => u.accessToken), 'all 6 roles can log in');

console.log('# scope-aware pull');
const pulls = {};
for (const u of Object.keys(users)) pulls[u] = await pull(users[u].accessToken);
const count = (u, e) => pulls[u].changes.filter((c) => c.entity === e && !c.deleted).length;
ok(count('owner', 'leads') === 5, 'owner sees all 5 leads');
ok(count('manager', 'leads') === 5, 'manager sees team leads (5)');
ok(count('exec1', 'leads') === 3 && count('exec2', 'leads') === 2, 'execs see only own leads (3 / 2)');
ok(count('viewer', 'leads') === 5 && count('viewer', 'tasks') === 0, 'viewer reads leads, no tasks');
{
  // Only rows that carry the field can be masked: a tombstone is `{id,_clocks}` and a lead saved
  // without a phone has no phone key at all. Asserting over those would fail on correct behaviour.
  const seen = pulls.viewer.changes.filter((c) => c.entity === 'leads' && !c.deleted);
  const withPhone = seen.filter((c) => c.row.phone !== undefined);
  const withEmail = seen.filter((c) => c.row.email !== undefined);
  ok(withPhone.length > 0 && withPhone.every((c) => c.row.phone === '[phone]')
    && withEmail.every((c) => c.row.email === '[email]'), 'viewer sync pull masks lead phone and email');
}
ok(count('exec1', 'tasks') === 3, 'exec sees only own tasks');

console.log('# write permissions');
const e1Lead = pulls.exec1.changes.find((c) => c.entity === 'leads').row;
let r = await push(users.exec2.accessToken, [mut('leads', e1Lead.id, { stage: 'Won' })]);
ok(r.body.results[0].reason === 'forbidden', "exec2 cannot edit exec1's lead");
r = await push(users.viewer.accessToken, [mut('leads', randomUUID(), { name: 'x' })]);
ok(r.body.results[0].reason === 'forbidden', 'viewer cannot create');
const m1 = mut('leads', e1Lead.id, { stage: 'Negotiation' });
r = await push(users.exec1.accessToken, [m1]);
ok(r.body.results[0].status === 'applied', 'exec1 edits own lead');
r = await push(users.exec1.accessToken, [m1]);
ok(r.body.results[0].status === 'duplicate', 'replayed mutation is idempotent');
r = await push(users.exec1.accessToken, [{ ...mut('leads', e1Lead.id, { stage: 'Lost' }), hlc: `9999999999999-0000-evil` }]);
ok(r.body.results[0].reason === 'clock', 'far-future HLC rejected');
r = await push(users.exec1.accessToken, [mut('leads', e1Lead.id, { stage: 'bogus' })]);
ok(r.body.results[0].reason === 'invalid', 'invalid stage rejected by schema');

console.log('# field-level merge (two devices)');
const old = hlc('A'); const newer = hlc('B');
await push(users.exec1.accessToken, [{ id: randomUUID(), entity: 'leads', rowId: e1Lead.id, op: 'upsert', patch: { note: 'newer' }, hlc: newer }]);
await push(users.exec1.accessToken, [{ id: randomUUID(), entity: 'leads', rowId: e1Lead.id, op: 'upsert', patch: { note: 'older', temp: 'Cold' }, hlc: old }]);
const mgrPull = await pull(users.manager.accessToken);
const merged = mgrPull.changes.find((c) => c.row.id === e1Lead.id).row;
ok(merged.note === 'newer' && merged.temp === 'Cold', 'older note loses, different field still merges');

console.log('# A21 causal conflicts and read-only feed');
{
  const rowId = randomUUID();
  const now = Date.now();
  const createClock = `${String(now).padStart(13, '0')}-0000-device-create`;
  const sequentialClock = `${String(now + 1).padStart(13, '0')}-0000-device-manager`;
  const winnerClock = `${String(now + 2).padStart(13, '0')}-0000-device-exec`;
  const loserClock = `${String(now + 1).padStart(13, '0')}-0001-device-manager`;
  const create = basedMut('leads', rowId, { name: 'A21 conflict lead', email: 'initial@example.test' }, createClock, {
    name: null, email: null,
  });
  const invalidBase = { ...mut('leads', rowId, { email: 'invalid@example.test' }), baseClocks: { email: 'bad' } };
  ok((await push(users.exec1.accessToken, [invalidBase])).status === 400, 'malformed base clocks are rejected');
  r = await push(users.exec1.accessToken, [create]);
  ok(r.body.results[0].status === 'applied', 'conflict test lead is created');
  const initialRow = (await pull(users.exec1.accessToken)).changes.find((c) => c.row.id === rowId).row;
  const observedEmailClock = initialRow._clocks.email;

  const sequential = basedMut('leads', rowId, { email: 'sequential@example.test' }, sequentialClock, {
    email: observedEmailClock,
  });
  r = await push(users.manager.accessToken, [sequential]);
  ok(r.body.results[0].status === 'applied', 'edit based on latest clock is accepted');

  const incomingWinner = basedMut('leads', rowId, { email: 'winner@example.test' }, winnerClock, {
    email: observedEmailClock,
  });
  r = await push(users.exec1.accessToken, [incomingWinner]);
  ok(r.body.results[0].status === 'applied', 'stale-base incoming winner is accepted');

  const incomingLoser = basedMut('leads', rowId, { email: 'loser@example.test' }, loserClock, {
    email: observedEmailClock,
  });
  r = await push(users.manager.accessToken, [incomingLoser]);
  ok(r.body.results[0].status === 'applied', 'stale-base incoming loser is handled without changing push contract');
  r = await push(users.manager.accessToken, [incomingLoser]);
  ok(r.body.results[0].status === 'duplicate', 'duplicate mutation does not create another conflict');
  const forbidden = basedMut('leads', rowId, { email: 'forbidden@example.test' },
    `${String(now + 3).padStart(13, '0')}-0000-device-exec2`, { email: observedEmailClock });
  r = await push(users.exec2.accessToken, [forbidden]);
  ok(r.body.results[0].reason === 'forbidden', 'unauthorized row edit is rejected before recording a conflict');

  const collectConflicts = async (token) => {
    let page = await j('/v1/sync/conflicts?limit=200', { token });
    const items = [...(page.body.items ?? [])];
    while (page.body.hasMore) {
      page = await j(`/v1/sync/conflicts?limit=200&cursor=${encodeURIComponent(page.body.nextCursor)}`, { token });
      items.push(...(page.body.items ?? []));
    }
    return items;
  };
  const ownerConflicts = (await collectConflicts(users.owner.accessToken)).filter((c) => c.rowId === rowId);
  ok(ownerConflicts.length === 2, 'one losing value is retained for each stale-base overwrite');
  const finalRow = (await pull(users.exec1.accessToken)).changes.find((c) => c.row.id === rowId).row;
  ok(finalRow.email === 'winner@example.test', 'LWW winner remains the stored value');
  const firstPage = await j('/v1/sync/conflicts?limit=1', { token: users.owner.accessToken });
  ok(firstPage.body.items.length === 1 && firstPage.body.hasMore && firstPage.body.nextCursor,
    'conflicts feed uses keyset pagination');
  const displaced = ownerConflicts.find((c) => c.losingValue === 'sequential@example.test');
  const rejected = ownerConflicts.find((c) => c.losingValue === 'loser@example.test');
  ok(displaced?.losingActorId === users.manager.user.id && displaced.losingHlc === sequentialClock,
    'incoming winner records the displaced value, its actor and its HLC');
  ok(rejected?.losingActorId === users.manager.user.id && rejected.losingHlc === loserClock,
    'incoming loser records the rejected value, its actor and its HLC');
  ok(ownerConflicts.every((c) => Number.isFinite(Date.parse(c.timestamp))),
    'conflict entries include server timestamps');

  const viewerConflicts = (await collectConflicts(users.viewer.accessToken)).filter((c) => c.rowId === rowId);
  ok(viewerConflicts.length === 2 && viewerConflicts.every((c) => c.losingValue === '[email]'),
    'viewer conflict feed masks losing email values');
  const exec2Conflicts = (await collectConflicts(users.exec2.accessToken)).filter((c) => c.rowId === rowId);
  ok(exec2Conflicts.length === 0, 'conflict feed respects current row ownership');
  ok((await j('/v1/sync/conflicts?limit=201', { token: users.owner.accessToken })).status === 400,
    'conflict feed rejects out-of-range page sizes');
  ok((await j('/v1/sync/conflicts?cursor=bad!', { token: users.owner.accessToken })).status === 400,
    'conflict feed rejects malformed cursors');
  ok((await j('/v1/sync/conflicts')).status === 401, 'conflict feed requires authentication');
}

console.log('# offline-created rows + reassign visibility');
const cursor = mgrPull.nextCursor; const c1 = (await pull(users.exec1.accessToken)).nextCursor;
const newId = randomUUID();
r = await push(users.exec1.accessToken, [mut('leads', newId, { name: 'Offline Lead', stage: 'New', temp: 'Warm', valueMinor: 500000, currency: 'INR', tags: ['a'], waOptIn: false })]);
ok(r.body.results[0].status === 'applied', 'client-generated id create');
r = await push(users.manager.accessToken, [mut('leads', newId, { ownerId: users.exec2.user.id })]);
ok(r.body.results[0].status === 'applied', 'manager reassigns within team');
const p1 = await pull(users.exec1.accessToken, c1);
ok(p1.changes.some((c) => c.row.id === newId && c.deleted && c.reason === 'scope'), 'previous owner receives scope-delete');
const p2 = await pull(users.exec2.accessToken, 0);
ok(p2.changes.some((c) => c.row.id === newId && !c.deleted), 'new owner receives the row');
r = await push(users.exec2.accessToken, [mut('leads', newId, { ownerId: users.exec1.user.id })]);
ok(r.body.results[0].reason === 'forbidden', 'exec cannot reassign');

console.log('# WhatsApp send path (not connected => fails gracefully + status syncs)');
const msgId = randomUUID();
await push(users.exec1.accessToken, [mut('messages', msgId, { leadId: e1Lead.id, body: 'hello', templateName: null, templateVars: null })]);
await new Promise((res) => setTimeout(res, 1200));
const mp = await pull(users.exec1.accessToken);
const msg = mp.changes.find((c) => c.row.id === msgId)?.row;
ok(msg?.status === 'failed' && msg?.error === 'whatsapp_not_connected' && msg?.direction === 'out', 'server sets direction/status, status change reaches client');
ok(msg && msg._clocks.status, 'server-side change carries a field clock');
{
  const dlq = await j('/v1/admin/whatsapp/dlq?limit=5', { token: users.owner.accessToken });
  ok(dlq.status === 200 && Array.isArray(dlq.body) && dlq.body.some((entry) => entry.message_id === msgId),
    'owner can list tenant-scoped WhatsApp dead letters');
  ok((await j('/v1/admin/whatsapp/dlq', { token: users.viewer.accessToken })).status === 403,
    'viewer cannot list WhatsApp dead letters');
  ok((await j('/v1/admin/whatsapp/dlq', { token: users.exec1.accessToken })).status === 403,
    'sales exec cannot list WhatsApp dead letters');
  const unknownDlqId = randomUUID();
  ok((await j(`/v1/admin/whatsapp/dlq/${unknownDlqId}/replay`, {
    token: users.owner.accessToken, method: 'POST',
  })).status === 404, 'owner replay route validates tenant-local DLQ identity');
  ok((await j(`/v1/admin/whatsapp/dlq/${unknownDlqId}/replay`, {
    token: users.viewer.accessToken, method: 'POST',
  })).status === 403, 'viewer cannot request a DLQ replay');
}

console.log('# webhook security');
ok((await j('/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=vt&hub.challenge=123')).status === 200, 'verify handshake ok');
ok((await j('/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=bad&hub.challenge=123')).status === 403, 'bad verify token rejected');
ok((await j('/webhooks/whatsapp', { method: 'POST', body: { entry: [] } })).status === 403, 'unsigned webhook rejected');

console.log('# stage history (A12)');
{
  const hist = (p) => p.changes.filter((c) => c.entity === 'leadStageHistory' && !c.deleted);
  const before = hist(await pull(users.exec1.accessToken));
  ok(before.length >= 3, `exec1 pulls history for own leads (${before.length})`);
  ok(before.every((c) => c.row.leadId && c.row.toStage && c.row.at), 'each history row carries lead, stage and timestamp');

  const lead = (await pull(users.exec1.accessToken)).changes.find((c) => c.entity === 'leads' && !c.deleted).row;
  await push(users.exec1.accessToken, [mut('leads', lead.id, { stage: 'Proposal' })]);
  const after = hist(await pull(users.exec1.accessToken));
  const moved = after.find((c) => c.row.leadId === lead.id && c.row.toStage === 'Proposal');
  ok(!!moved, 'a stage change writes a history row');
  ok(moved?.row.actorId === users.exec1.user.id, 'the history row names who moved it');
  ok(moved?.row.fromStage === lead.stage, `fromStage is the previous stage (${moved?.row.fromStage})`);

  const r = await push(users.exec1.accessToken, [mut('leadStageHistory', randomUUID(), { toStage: 'Won' })]);
  ok(r.body.results[0].reason === 'forbidden', 'clients cannot write stage history');

  const viewerHist = hist(await pull(users.viewer.accessToken));
  ok(viewerHist.length > 0, 'a viewer with lead:read also pulls history');
  const otherHist = hist(await pull(users.exec2.accessToken));
  ok(otherHist.every((c) => c.row.leadId !== lead.id), "exec2 sees no history for exec1's leads");
}

console.log('# a lead is only lost with a reason (B9)');
{
  const id = randomUUID();
  const base = { name: 'Lost Probe', stage: 'New', temp: 'Warm', valueMinor: 0, currency: 'INR', tags: [], waOptIn: false, ownerId: users.exec1.user.id };
  ok((await push(users.exec1.accessToken, [mut('leads', id, base)])).body.results?.[0]?.status === 'applied', 'a lead to lose');
  const st = async (patch) => (await push(users.exec1.accessToken, [mut('leads', id, patch)])).body.results?.[0];
  let r = await st({ stage: 'Lost' });
  ok(r?.status === 'rejected' && r.reason === 'invalid', 'moving it to Lost without a reason is refused');
  r = await st({ stage: 'Lost', lostReason: '  ' });
  ok(r?.status === 'rejected', 'so is a blank reason');
  ok((await push(users.exec1.accessToken, [mut('leads', randomUUID(), { ...base, stage: 'Lost' })])).body.results?.[0]?.status === 'rejected',
    'and creating a lead straight into Lost without one');
  r = await st({ stage: 'Lost', lostReason: 'Went with a competitor' });
  ok(r?.status === 'applied', 'with a reason it is lost');
  ok((await st({ lostReason: '' }))?.status === 'rejected', 'its reason cannot then be wiped');
  ok((await st({ temp: 'Cold' }))?.status === 'applied', 'other edits to a lost lead still work');
  const row = (await pull(users.exec1.accessToken)).changes.find((c) => c.entity === 'leads' && c.row.id === id)?.row;
  ok(row?.stage === 'Lost' && row.lostReason === 'Went with a competitor', 'and the reason syncs to every device');
  ok((await st({ stage: 'Proposal' }))?.status === 'applied', 'reopening it needs no reason');
}

console.log('# phone numbers in E.164 (A14)');
{
  const id = randomUUID();
  await push(users.exec1.accessToken, [mut('leads', id, { name: 'Messy Number', phone: '098765 43210', stage: 'New', temp: 'Warm', valueMinor: 0, currency: 'INR', tags: [], ownerId: users.exec1.user.id })]);
  const row = (await pull(users.exec1.accessToken)).changes.find((c) => c.entity === 'leads' && c.row.id === id)?.row;
  ok(row?.phone === '+919876543210', `a locally typed number is stored E.164 (got ${row?.phone})`);

  const id2 = randomUUID();
  await push(users.exec1.accessToken, [mut('leads', id2, { name: 'Already Plus', phone: '+91 98765 43210', stage: 'New', temp: 'Warm', valueMinor: 0, currency: 'INR', tags: [], ownerId: users.exec1.user.id })]);
  const row2 = (await pull(users.exec1.accessToken)).changes.find((c) => c.entity === 'leads' && c.row.id === id2)?.row;
  ok(row2?.phone === row?.phone, 'the same number typed two ways lands on one value');
}

console.log('# REST + auth');
const rest = await j('/v1/records/leads', { token: users.exec1.accessToken });
ok(rest.status === 200 && Array.isArray(rest.body.items) && rest.body.items.every((l) => l.ownerId === users.exec1.user.id), 'REST list is a page, scoped to own leads');
{
  const validPull = await j('/v1/sync/pull?cursor=0&limit=1000&protocol=1', { token: users.owner.accessToken });
  ok(validPull.status === 200 && typeof validPull.body.hasMore === 'boolean' && Number.isInteger(validPull.body.nextCursor),
    'sync pull accepts the documented cursor and maximum limit');
  ok((await j('/v1/sync/pull?cursor=-1&limit=500&protocol=1', { token: users.owner.accessToken })).status === 400,
    'negative sync cursor is rejected');
  ok((await j('/v1/sync/pull?cursor=1.5&limit=500&protocol=1', { token: users.owner.accessToken })).status === 400,
    'decimal sync cursor is rejected');
  ok((await j('/v1/sync/pull?cursor=abc&limit=500&protocol=1', { token: users.owner.accessToken })).status === 400,
    'non-numeric sync cursor is rejected');
  ok((await j('/v1/sync/pull?cursor=0&limit=0&protocol=1', { token: users.owner.accessToken })).status === 400,
    'sync limit zero is rejected');
  ok((await j('/v1/sync/pull?cursor=0&limit=1001&protocol=1', { token: users.owner.accessToken })).status === 400,
    'sync limit above 1000 is rejected');
}
{
  const viewerRest = await j('/v1/records/leads?limit=200', { token: users.viewer.accessToken });
  ok(viewerRest.status === 200 && viewerRest.body.items.every((l) => l.phone === '[phone]' && (l.email === '[email]' || l.email == null)),
    'viewer REST lead list masks phone and email');
  const leadId = viewerRest.body.items[0]?.id;
  if (leadId) {
    const viewerGet = await j(`/v1/records/leads/${leadId}`, { token: users.viewer.accessToken });
    ok(viewerGet.status === 200 && viewerGet.body.phone === '[phone]' && (viewerGet.body.email === '[email]' || viewerGet.body.email == null),
      'viewer REST single-lead read masks contact fields');
  }
  const ownerRest = await j('/v1/records/leads?limit=200', { token: users.owner.accessToken });
  ok(ownerRest.status === 200 && ownerRest.body.items.every((l) => l.phone !== '[phone]' && l.phone !== '[email]' ),
    'owner REST lead list retains unmasked phone values');
  const execRest = await j('/v1/records/leads?limit=200', { token: users.exec1.accessToken });
  ok(execRest.status === 200 && execRest.body.items.every((l) => l.phone !== '[phone]' ),
    'sales exec REST lead list retains unmasked phone values');
  const marketingRest = await j('/v1/records/leads?limit=200', { token: users.marketing.accessToken });
  ok(marketingRest.status === 200 && marketingRest.body.items.every((l) => l.phone !== '[phone]' ),
    'marketing manager REST lead list retains unmasked phone values');
}
{
  const audit = await j('/v1/admin/audit?limit=2', { token: users.owner.accessToken });
  ok(audit.status === 200 && Array.isArray(audit.body.items) && typeof audit.body.hasMore === 'boolean',
    'owner can read a paginated tenant audit page');
  ok((await j('/v1/admin/audit?limit=201', { token: users.owner.accessToken })).status === 400,
    'audit limit outside 1–200 is rejected');
  ok((await j('/v1/admin/audit?cursor=not-valid', { token: users.owner.accessToken })).status === 400,
    'malformed audit cursor is rejected');
  ok((await j('/v1/admin/audit', { token: users.viewer.accessToken })).status === 403,
    'viewer cannot read the audit log');
  ok((await j('/v1/admin/audit', { token: users.exec1.accessToken })).status === 403,
    'sales exec cannot read the audit log');
  if (audit.status === 200 && audit.body.nextCursor) {
    const next = await j(`/v1/admin/audit?limit=2&cursor=${encodeURIComponent(audit.body.nextCursor)}`, { token: users.owner.accessToken });
    ok(next.status === 200 && Array.isArray(next.body.items), 'a valid audit cursor returns the next page');
  }
}
ok((await j('/v1/admin/users', { token: users.exec1.accessToken })).status === 403, 'exec cannot list users (RBAC)');
ok((await j('/v1/admin/users', { token: users.owner.accessToken })).status === 200, 'owner can list users');
ok((await j('/v1/sync/pull')).status === 401, 'no token => 401');
const rt = users.exec1.refreshToken;
const r1 = await j('/v1/auth/refresh', { method: 'POST', body: { refreshToken: rt } });
ok(r1.status === 201 || r1.status === 200, 'refresh rotates');
const r2 = await j('/v1/auth/refresh', { method: 'POST', body: { refreshToken: rt } });
ok(r2.status === 401, 'old refresh token rejected (reuse)');
const r3 = await j('/v1/auth/refresh', { method: 'POST', body: { refreshToken: r1.body.refreshToken } });
ok(r3.status === 401, 'reuse revoked the whole token family');

console.log('# stages are data, not code (A16)');
let stages;
{
  const s0 = await j('/v1/tenant/settings', { token: users.exec1.accessToken });
  stages = s0.body;
  ok(s0.status === 200 && Array.isArray(stages.stages) && stages.stages.length >= 4,
    `every signed-in user reads the workspace's pipeline (${stages.stages?.join(' > ')})`);
  ok(stages.stages.includes(stages.wonStage) && stages.stages.includes(stages.lostStage), 'won and lost are part of that list');
  ok(typeof stages.currency === 'string' && stages.defaultRegion === 'IN', `and its currency and dialling region (${stages.currency} / ${stages.defaultRegion})`);

  const open = stages.stages.filter((x) => x !== stages.wonStage && x !== stages.lostStage);
  r = await push(users.exec1.accessToken, [mut('leads', e1Lead.id, { stage: 'Site visit' })]);
  ok(r.body.results[0].reason === 'invalid', 'a stage this workspace has not defined is rejected');

  const added = [...open, 'Site visit', stages.wonStage, stages.lostStage];
  let up = await j('/v1/tenant/settings', { token: users.owner.accessToken, method: 'PATCH', body: { stages: added } });
  ok(up.status === 200 && up.body.stages.includes('Site visit'), 'the owner adds a stage');
  r = await push(users.exec1.accessToken, [mut('leads', e1Lead.id, { stage: 'Site visit' })]);
  ok(r.body.results[0].status === 'applied', 'the same mutation is now accepted, with no deploy in between');

  up = await j('/v1/tenant/settings', { token: users.owner.accessToken, method: 'PATCH', body: { stages: added.filter((x) => x !== 'Site visit') } });
  ok(up.status === 400 && up.body.error === 'settings_invalid', 'removing a stage that still has leads is refused');
  ok(JSON.stringify(up.body.problems ?? []).includes('Site visit'), 'and the refusal names the stage');

  up = await j('/v1/tenant/settings', { token: users.owner.accessToken, method: 'PATCH', body: { wonStage: 'Nowhere' } });
  ok(up.status === 400, 'a won stage outside the list is refused too');
  ok((await j('/v1/tenant/settings', { token: users.exec1.accessToken })).body.wonStage === stages.wonStage, 'and nothing was written');
}

console.log('# duplicate leads: find, then merge (A13)');
const dupeA = randomUUID();
{
  await push(users.exec1.accessToken, [mut('leads', dupeA, { name: 'Ravi Kumar', company: 'Kumar Steel', phone: '98765 00001', stage: 'New', temp: 'Warm', valueMinor: 0, currency: 'INR', tags: [], waOptIn: false, ownerId: users.exec1.user.id })]);
  const check = (token, body) => j('/v1/leads/dedupe-check', { token, method: 'POST', body });

  let d = await check(users.exec1.accessToken, { phone: '+91 98765 00001' });
  ok(d.body.candidates?.length === 1 && d.body.candidates[0].id === dupeA, 'the same number typed differently finds the existing lead');
  ok(d.body.candidates[0].reasons.includes('phone'), 'and says what matched');
  d = await check(users.exec1.accessToken, { name: 'ravi kumar', company: 'KUMAR STEEL' });
  ok(d.body.candidates?.[0]?.reasons.includes('name+company'), 'name and company together also match, whatever the case');
  d = await check(users.exec1.accessToken, { name: 'Ravi Kumar' });
  ok((d.body.candidates ?? []).every((c) => !c.reasons.includes('name+company')), 'a name on its own is not enough');
  d = await check(users.exec1.accessToken, { phone: '+919876500001', excludeId: dupeA });
  ok(d.body.candidates?.length === 0, 'a lead is not its own duplicate');

  d = await check(users.exec2.accessToken, { phone: '+919876500001' });
  const masked = d.body.candidates?.[0];
  ok(!!masked && masked.visible === false, "another exec is still warned about a lead they cannot see");
  ok(masked?.phone === null && masked?.company === null, 'but is shown none of its details');

  // A11 · masking the phone in this answer is pointless while the answer itself confirms the
  // number: `reasons: ['phone']` plus a name is the mapping a viewer must not have. A viewer
  // cannot create a lead, so they have no duplicate to check.
  ok((await check(users.viewer.accessToken, { phone: '+919876500001' })).status === 403,
    'a viewer cannot use duplicate detection as a phone-number oracle');

  const dupeB = randomUUID();
  await push(users.exec1.accessToken, [mut('leads', dupeB, { name: 'Ravi Kumar', email: 'ravi@kumarsteel.test', stage: 'New', temp: 'Hot', valueMinor: 250000, currency: 'INR', tags: ['expo'], waOptIn: true, ownerId: users.exec1.user.id })]);
  await push(users.exec1.accessToken, [mut('notes', randomUUID(), { leadId: dupeB, body: 'met at the expo' })]);

  let mg = await j(`/v1/leads/${dupeA}/merge`, { token: users.exec2.accessToken, method: 'POST', body: { duplicateId: dupeB } });
  ok(mg.status === 403, "an exec cannot merge someone else's leads");
  mg = await j(`/v1/leads/${dupeA}/merge`, { token: users.exec1.accessToken, method: 'POST', body: { duplicateId: dupeA } });
  ok(mg.status === 400, 'a lead cannot be merged into itself');
  mg = await j(`/v1/leads/${dupeA}/merge`, { token: users.exec1.accessToken, method: 'POST', body: { duplicateId: dupeB } });
  ok(mg.status === 200 || mg.status === 201, 'an exec merges two of their own leads');
  ok((mg.body.filled ?? []).includes('email') && mg.body.movedRows >= 1, `the survivor gains the missing email and the note follows (${(mg.body.filled ?? []).join(', ')})`);

  const after = (await pull(users.exec1.accessToken)).changes.filter((c) => c.entity === 'leads');
  const survivor = after.filter((c) => c.row.id === dupeA).pop()?.row;
  ok(survivor?.email === 'ravi@kumarsteel.test', 'the filled-in email reaches the client');
  ok(survivor?.phone === '+919876500001' && survivor?.temp === 'Warm', 'and a field the survivor already had is untouched');
  ok(survivor?.tags.includes('expo'), 'tags are unioned, not replaced');
  const corpse = after.filter((c) => c.row.id === dupeB).pop();
  ok(corpse?.deleted === true, 'the duplicate is tombstoned for every device');
  const notes = (await pull(users.exec1.accessToken)).changes.filter((c) => c.entity === 'notes' && !c.deleted);
  ok(notes.some((n) => n.row.leadId === dupeA && n.row.body === 'met at the expo'), 'the note now hangs off the survivor');
}

console.log('# CSV import and export (A15)');
{
  const csv = [
    'name,phone,email,stage,amount',
    'Asha Mehta,98700 11111,asha@mehta.test,New,150000',
    'Asha Mehta,98700 11111,,New,',
    'Ravi Kumar,98765 00001,,New,',
    'No Phone Person,,bad-email,New,',
    ',,,,',
  ].join('\n');
  const mapping = { name: 'name', phone: 'phone', email: 'email', stage: 'stage', amount: 'valueMinor' };
  const run = (body) => j('/v1/leads/import', { token: users.exec1.accessToken, method: 'POST', body });

  const countLeads = async () => (await pull(users.exec1.accessToken)).changes.filter((c) => c.entity === 'leads' && !c.deleted).length;
  const before = await countLeads();

  let imp = await run({ csv, mapping });
  ok(imp.body.dryRun === true && imp.body.total === 5, 'an import is a dry run unless asked otherwise');
  ok(imp.body.created === 1 && imp.body.skipped === 2 && imp.body.errors === 2,
    `one new lead, two duplicates, two bad rows (${imp.body.created}/${imp.body.skipped}/${imp.body.errors})`);
  ok(imp.body.rows.find((x) => x.row === 3)?.reason?.includes('row 2'), 'a duplicate inside the file points at the earlier row');
  ok(imp.body.rows.find((x) => x.row === 4)?.duplicateOf === dupeA, 'a duplicate already in the workspace is named by id');
  ok(imp.body.rows.find((x) => x.row === 5)?.reason?.includes('email'), 'a malformed email is reported per row, not as a failed file');
  ok(await countLeads() === before, 'and the dry run wrote nothing');

  imp = await run({ csv, mapping, dryRun: false });
  ok(imp.body.dryRun === false && imp.body.created === 1, 'committing creates exactly what the dry run promised');
  const now = (await pull(users.exec1.accessToken)).changes.filter((c) => c.entity === 'leads' && !c.deleted);
  ok(now.length === before + 1, `and nothing else (${now.length} vs ${before + 1})`);
  const asha = now.find((c) => c.row.name === 'Asha Mehta')?.row;
  ok(asha?.phone === '+919870011111' && asha.valueMinor === 150000, 'the imported row is normalized on the way in');
  ok(asha?.ownerId === users.exec1.user.id && asha.source === 'Import', 'and is owned by whoever imported it');

  imp = await run({ csv: 'name,stage\nWrong Stage,Nonsense', mapping: { name: 'name', stage: 'stage' } });
  ok(imp.body.rows[0]?.reason?.includes("workspace's stages"), 'a stage outside the workspace is an error, not a silent default');
  imp = await run({ csv: 'phone\n98700 22222', mapping: { phone: 'phone' } });
  ok(imp.status === 400, 'a file with no name column is refused outright');

  ok((await j('/v1/leads/export', { token: users.exec1.accessToken })).status === 403, 'an exec cannot export the customer list');
  const ex = await j('/v1/leads/export', { token: users.manager.accessToken });
  const lines = (ex.body.csv ?? '').replace(/\r\n$/, '').split('\r\n'); // RFC 4180 line endings, for Excel
  ok(ex.status === 200 && lines[0] === 'id,name,company,phone,email,interest,source,stage,temp,valueMinor,currency,ownerId,createdAt', 'a manager exports, with a stable header');
  ok(ex.body.rows >= 5 && lines.length === ex.body.rows + 1, `the file holds every row it claims (${ex.body.rows})`);
  ok(/leads-\d{4}-\d{2}-\d{2}\.csv/.test(ex.body.filename ?? ''), 'and arrives with a dated filename');
}

console.log('# the team tree is cached, and the cache is dropped when it changes (A7)');
{
  const teamBefore = (await pull(users.manager.accessToken)).changes.filter((c) => c.entity === 'leads' && !c.deleted).length;
  const email = `junior-${Date.now()}@demo.test`;
  const made = await j('/v1/admin/users', { token: users.owner.accessToken, method: 'POST',
    body: { email, name: 'Junior Exec', role: 'sales_exec', password: PW, managerId: users.manager.user.id } });
  ok(made.status === 200 || made.status === 201, 'the owner adds an exec under the manager');
  const junior = made.body.id;

  const handed = randomUUID();
  r = await push(users.manager.accessToken, [mut('leads', handed, { name: 'Handed Down', stage: 'New', temp: 'Warm', valueMinor: 0, currency: 'INR', tags: [], waOptIn: false, ownerId: junior })]);
  ok(r.body.results[0].status === 'applied', 'and can create a lead owned by their new report straight away');

  const teamAfter = (await pull(users.manager.accessToken)).changes.filter((c) => c.entity === 'leads' && !c.deleted);
  ok(teamAfter.some((c) => c.row.id === handed), "the manager sees the new report's lead without waiting for a cache to expire");
  ok(teamAfter.length === teamBefore + 1, 'and sees it exactly once');

  const junr = await login(email.replace('@demo.test', ''));
  ok(!!junr.accessToken, 'the new user can sign in');
  const juniorSees = (await pull(junr.accessToken)).changes.filter((c) => c.entity === 'leads' && !c.deleted);
  ok(juniorSees.length === 1 && juniorSees[0].row.id === handed, 'a new exec sees their own lead and nothing else');
  const peer = (await pull(users.exec1.accessToken)).changes.filter((c) => c.entity === 'leads' && !c.deleted);
  ok(!peer.some((c) => c.row.id === handed), 'a peer exec sees nothing of it');
  ok((await j('/v1/admin/users', { token: users.owner.accessToken })).body.some((u) => u.email === email), 'and the new user is listed');
}

console.log('# role x endpoint matrix (A29)');
{
  // Written out by hand rather than derived from PERMISSIONS, so that a change to the matrix has
  // to be made twice, on purpose. Columns: owner, sales_manager, sales_exec, marketing_manager, viewer.
  const cols = ['owner', 'manager', 'exec1', 'marketing', 'viewer'];
  // A lead owned by exec2, so that the PATCH row below is one exec1 must not touch.
  const othersLead = (await pull(users.exec2.accessToken)).changes.find((c) => c.entity === 'leads' && !c.deleted).row.id;
  const nowhere = randomUUID();
  // 'y' = allowed through, '-' = refused. `deny` says what a refusal looks like for that route.
  const ENDPOINTS = [
    ['GET    /v1/auth/me',              'y y y y y', { m: 'GET',   p: '/v1/auth/me' }],
    ['GET    /v1/tenant/settings',      'y y y y y', { m: 'GET',   p: '/v1/tenant/settings' }],
    ['PATCH  /v1/tenant/settings',      'y - - - -', { m: 'PATCH', p: '/v1/tenant/settings', b: {} }],
    ['GET    /v1/admin/users',          'y - - - -', { m: 'GET',   p: '/v1/admin/users' }],
    ['POST   /v1/admin/users',          'y - - - -', { m: 'POST',  p: '/v1/admin/users', b: { nonsense: true } }],
    ['POST   /v1/admin/users/:id/invite',     'y - - - -', { m: 'POST', p: `/v1/admin/users/${nowhere}/invite` }],
    ['POST   /v1/admin/users/:id/deactivate', 'y - - - -', { m: 'POST', p: `/v1/admin/users/${nowhere}/deactivate`, b: {} }],
    ['POST   /v1/admin/users/:id/reactivate', 'y - - - -', { m: 'POST', p: `/v1/admin/users/${nowhere}/reactivate` }],
    ['GET    /v1/devices',              'y y y y y', { m: 'GET',   p: '/v1/devices' }],
    ['GET    /v1/devices?all=1',        'y - - - -', { m: 'GET',   p: '/v1/devices?all=1' }],
    ['POST   /v1/devices/:id/revoke',   'y y y y y', { m: 'POST',  p: `/v1/devices/${nowhere}/revoke` }],
    ['GET    /v1/records/leads',        'y y y y y', { m: 'GET',   p: '/v1/records/leads' }],
    ['GET    /v1/records/tasks',        'y y y y -', { m: 'GET',   p: '/v1/records/tasks', deny: 404 }],
    ['GET    /v1/records/notes',        'y y y y -', { m: 'GET',   p: '/v1/records/notes', deny: 404 }],
    ['GET    /v1/records/messages',     'y y y - -', { m: 'GET',   p: '/v1/records/messages', deny: 404 }],
    ['POST   /v1/records/leads',        'y y y - -', { m: 'POST',  p: '/v1/records/leads', b: { name: 'Matrix probe', stage: 'New', temp: 'Warm', valueMinor: 0, currency: 'INR', tags: [], waOptIn: false }, deny: 'reason' }],
    ['PATCH  /v1/records/leads/:id',    'y y - - -', { m: 'PATCH', p: `/v1/records/leads/${othersLead}`, b: { note: 'matrix probe' }, deny: 'reason' }],
    ['DELETE /v1/records/leads/:id',    'y - - - -', { m: 'DELETE', p: `/v1/records/leads/${nowhere}`, deny: 'reason' }],
    ['POST   /v1/leads/dedupe-check',   'y y y - -', { m: 'POST',  p: '/v1/leads/dedupe-check', b: { phone: '+919000000001' } }],
    ['GET    /v1/admin/audit',          'y - - - -', { m: 'GET',   p: '/v1/admin/audit?limit=1' }],
    ['PATCH  /v1/admin/users/:id/role', 'y - - - -', { m: 'PATCH', p: `/v1/admin/users/${nowhere}/role`, b: { role: 'viewer' } }],
    ['POST   /v1/leads/:id/merge',      'y y y - -', { m: 'POST',  p: `/v1/leads/${nowhere}/merge`, b: { duplicateId: randomUUID() } }],
    ['POST   /v1/leads/import',         'y y y - -', { m: 'POST',  p: '/v1/leads/import', b: { csv: 'x', mapping: {} } }],
    ['GET    /v1/leads/export',         'y y - y -', { m: 'GET',   p: '/v1/leads/export' }],
    ['POST   /v1/marketing/ai/copy',    'y - - y -', { m: 'POST',  p: '/v1/marketing/ai/copy', b: {} }],
    ['POST   /v1/marketing/ai/segment', 'y y y y -', { m: 'POST',  p: '/v1/marketing/ai/segment', b: {} }],
    ['GET    /v1/marketing/ai/usage',   'y y y y -', { m: 'GET',   p: '/v1/marketing/ai/usage' }],
    ['POST   /v1/marketing/ai/next-action', 'y y y y y', { m: 'POST', p: '/v1/marketing/ai/next-action', b: { leadId: nowhere } }],
    ['POST   /v1/whatsapp/connect',     'y - - - -', { m: 'POST',  p: '/v1/whatsapp/connect', b: {} }],
    ['POST   /v1/sync/push',            'y y y y y', { m: 'POST',  p: '/v1/sync/push', b: { protocol: 1, deviceId: 'matrix', mutations: [] } }],
  ];
  console.log(`  ${''.padEnd(34)}${cols.map((c) => c.padEnd(10)).join('')}`);
  for (const [label, expect, req] of ENDPOINTS) {
    const want = expect.split(' ');
    const got = [];
    let wrong = '';
    for (let i = 0; i < cols.length; i++) {
      const res = await j(req.p, { token: users[cols[i]].accessToken, method: req.m, body: req.b });
      const refused = req.deny === 404 ? res.status === 404
        : req.deny === 'reason' ? JSON.stringify(res.body).includes('forbidden')
        : res.status === 403;
      const mark = refused ? '-' : 'y';
      got.push(`${mark}:${res.status}`.padEnd(10));
      if (mark !== want[i]) wrong += ` ${cols[i]} wanted ${want[i]} got ${mark} (${res.status} ${JSON.stringify(res.body).slice(0, 60)})`;
    }
    total++;
    console.log(`  ${(wrong ? 'FAIL ' : 'PASS ') + label.padEnd(29)}${got.join('')}`);
    if (wrong) { failed++; console.log('       ' + wrong); }
  }
}

console.log('# notes and messages follow the lead, not their author (A8)');
{
  // The manager writes on an exec's lead. The author is the manager; the audience is the lead's owner.
  const lead = (await j('/v1/records/leads?limit=200', { token: users.exec1.accessToken })).body.items[0];
  const noteId = randomUUID();
  let w = await push(users.manager.accessToken, [mut('notes', noteId, { leadId: lead.id, body: 'Manager rang the client', kind: 'call', authorId: users.manager.user.id })]);
  ok(w.body.results[0].status === 'applied', 'a manager can write a note on a team lead');

  const hasNote = async (u) => (await pull(users[u].accessToken)).changes.some((c) => c.entity === 'notes' && c.row.id === noteId && !c.deleted);
  ok(await hasNote('exec1'), "the lead's owner receives a note written by someone else");
  ok(!(await hasNote('exec2')), 'an exec who does not own the lead receives nothing');

  // Reassigning the lead has to move its children in both directions, or the old owner keeps a copy.
  const before1 = (await pull(users.exec1.accessToken)).nextCursor;
  const before2 = (await pull(users.exec2.accessToken)).nextCursor;
  w = await push(users.manager.accessToken, [mut('leads', lead.id, { ownerId: users.exec2.user.id })]);
  ok(w.body.results[0].status === 'applied', 'the manager reassigns the lead');
  const moved1 = (await pull(users.exec1.accessToken, before1)).changes.filter((c) => c.entity === 'notes' && c.row.id === noteId);
  const moved2 = (await pull(users.exec2.accessToken, before2)).changes.filter((c) => c.entity === 'notes' && c.row.id === noteId);
  ok(moved1.length === 1 && moved1[0].deleted && moved1[0].reason === 'scope', 'the old owner is told to drop the note');
  ok(moved2.length === 1 && !moved2[0].deleted, 'the new owner receives it');

  // An exec may not write on a lead that is no longer theirs, however they came by the id.
  w = await push(users.exec1.accessToken, [mut('notes', randomUUID(), { leadId: lead.id, body: 'still mine?', kind: 'note', authorId: users.exec1.user.id })]);
  ok(w.body.results[0].reason === 'forbidden', 'the old owner can no longer write notes on that lead');

  await push(users.manager.accessToken, [mut('leads', lead.id, { ownerId: users.exec1.user.id })]);
}

console.log('# next best action and AI metering (C21, C23)');
{
  // CI runs with AI_PROVIDER=none, so this proves the path every workspace takes when AI is off,
  // out of quota or down: the rules answer, with the reason, and nothing is charged.
  const id = randomUUID();
  await push(users.exec1.accessToken, [mut('leads', id, { name: 'NBA Probe', stage: 'New', temp: 'Hot', valueMinor: 0, currency: 'INR', tags: [], waOptIn: false, ownerId: users.exec1.user.id })]);
  const before = (await j('/v1/marketing/ai/usage', { token: users.owner.accessToken })).body;
  const r = await j('/v1/marketing/ai/next-action', { token: users.exec1.accessToken, method: 'POST', body: { leadId: id } });
  ok(r.status === 201 && r.body.source === 'rules' && r.body.fallback === 'ai_disabled', 'with AI off, next best action still answers, from the rules, saying why');
  ok(r.body.suggestions?.length > 0 && r.body.suggestions.length <= 3, 'with one to three suggestions');
  ok(r.body.suggestions?.every((x) => x.why && x.signal) && r.body.suggestions.some((x) => x.signal === 'no_next_action'),
    'each citing the signal it rests on (this lead has no next step written down)');
  ok(r.body.signals?.stage === 'New' && r.body.signals.daysSinceContact === null, 'and the signals it used are returned');
  ok((await j('/v1/marketing/ai/next-action', { token: users.exec2.accessToken, method: 'POST', body: { leadId: id } })).status === 403,
    "a rep cannot ask about a teammate's lead");
  const after = (await j('/v1/marketing/ai/usage', { token: users.owner.accessToken })).body;
  ok(after.enabled === true && typeof after.quota === 'number' && after.used === before.used, 'a failed AI call is metered but does not use quota');
  const nba = after.byFeature?.find((f) => f.feature === 'next_action');
  ok(nba && nba.failures >= 1 && nba.runs === 0, 'usage shows it per feature, as a failure');
  ok(after.remaining === Math.max(0, after.quota - after.used) && after.resetsAt && after.models?.small, 'with what is left, when it resets and which models run');
}

console.log('# protocol negotiation (A19)');
{
  const old = await j('/v1/sync/push', { token: users.exec1.accessToken, method: 'POST', body: { protocol: 0, deviceId: 'ancient', mutations: [] } });
  ok(old.status === 426 && old.body.error === 'upgrade_required', 'a push from an old build is refused with 426');
  ok(old.body.yours === 0 && Number.isInteger(old.body.current) && Number.isInteger(old.body.minimum),
    `the 426 names the versions the server speaks (${old.body.minimum}-${old.body.current}), not just "update"`);
  ok((await j('/v1/sync/pull?cursor=0&limit=1&protocol=0', { token: users.exec1.accessToken })).status === 426,
    'pull enforces the same floor as push');
  ok((await j(`/v1/sync/pull?cursor=0&limit=1&protocol=${old.body.current}`, { token: users.exec1.accessToken })).status === 200,
    'the current protocol is accepted');
  ok((await j('/v1/sync/pull?cursor=0&limit=1', { token: users.exec1.accessToken })).status === 200,
    'a client that sends no protocol still syncs');
}

console.log('# keyset pagination, filter, sort and search (A30)');
{
  const tok = 'Zed' + Math.random().toString(36).slice(2, 7);
  await j('/v1/records/leads', { token: users.owner.accessToken, method: 'POST', body: { name: `${tok} Probe`, stage: 'New', temp: 'Warm', valueMinor: 0, currency: 'INR', tags: [], waOptIn: false } });

  const all = await j('/v1/records/leads?limit=200', { token: users.owner.accessToken });
  ok(all.status === 200 && Array.isArray(all.body.items) && all.body.nextCursor === null && all.body.hasMore === false,
    `one large page holds every lead (${all.body.items?.length}) and says so`);

  // Walk it two at a time: the pages must tile the list exactly — nothing twice, nothing skipped.
  const seen = [];
  let cursor = null, pages = 0;
  do {
    const page = await j(`/v1/records/leads?limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`, { token: users.owner.accessToken });
    seen.push(...page.body.items.map((l) => l.id));
    cursor = page.body.nextCursor;
    pages++;
  } while (cursor && pages < 50);
  ok(pages > 1, `paging a 2-row window took several pages (${pages})`);
  ok(new Set(seen).size === seen.length, 'no row appears on two pages');
  ok(seen.length === all.body.items.length, `paging saw every row (${seen.length} of ${all.body.items.length})`);

  const asc = (await j('/v1/records/leads?limit=200&sort=name&dir=asc', { token: users.owner.accessToken })).body.items.map((l) => l.name);
  ok(JSON.stringify(asc) === JSON.stringify([...asc].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))), 'sort=name&dir=asc comes back sorted');

  const found = await j(`/v1/records/leads?q=${tok}`, { token: users.owner.accessToken });
  ok(found.body.items.length === 1 && found.body.items[0].name.includes(tok), 'q= searches the name column');

  const stage = all.body.items[0].stage;
  const filtered = await j(`/v1/records/leads?limit=200&stage=${encodeURIComponent(stage)}`, { token: users.owner.accessToken });
  ok(filtered.body.items.length > 0 && filtered.body.items.every((l) => l.stage === stage), `stage= filters the page (${stage})`);

  // Nothing from the query string reaches SQL as an identifier: unknown keys are ignored, not executed.
  const junk = await j('/v1/records/leads?limit=200&sort=password_hash&dir=sideways&wat=1&owner_id=x', { token: users.owner.accessToken });
  ok(junk.status === 200 && junk.body.items.length === all.body.items.length, 'unknown sort and filter keys are ignored');

  const mine = await j('/v1/records/leads?limit=200', { token: users.exec1.accessToken });
  ok(mine.body.items.every((l) => l.ownerId === users.exec1.user.id), 'a page is scoped exactly like a pull');
  ok((await j('/v1/records/tasks?limit=5', { token: users.viewer.accessToken })).status === 404, 'no read permission: the entity is not revealed');
}

console.log('# the audit log records what people ask about afterwards (A6)');
{
  const probeLead = randomUUID();
  await push(users.exec1.accessToken, [mut('leads', probeLead, { name: 'Audit Probe', stage: 'New', temp: 'Warm', valueMinor: 0, currency: 'INR', tags: [], waOptIn: false, ownerId: users.exec1.user.id })]);
  await push(users.manager.accessToken, [mut('leads', probeLead, { ownerId: users.exec2.user.id })]);
  await push(users.owner.accessToken, [{ id: randomUUID(), entity: 'leads', rowId: probeLead, op: 'delete', hlc: hlc('smoke') }]);

  const page = await j('/v1/admin/audit?limit=200', { token: users.owner.accessToken });
  const forProbe = (page.body.items ?? []).filter((a) => a.target === probeLead);
  ok(forProbe.some((a) => a.action === 'lead.reassign' && a.metadata?.from === users.exec1.user.id && a.metadata?.to === users.exec2.user.id),
    'a reassignment is on the record, naming both owners');
  ok(forProbe.some((a) => a.action === 'lead.delete'), 'so is a delete');
  ok((page.body.items ?? []).some((a) => a.action === 'login' && a.metadata?.deviceId === 'smoke'),
    'and a login still says which device it came from');
}

console.log('# a role change is audited, and the device starts over (A6 + A11)');
{
  const probe = users.exec2;
  const demote = await j(`/v1/admin/users/${probe.user.id}/role`, { token: users.owner.accessToken, method: 'PATCH', body: { role: 'viewer' } });
  ok(demote.status === 200 && demote.body.changed === true, 'the owner demotes an exec to viewer');
  ok((await j(`/v1/admin/users/${probe.user.id}/role`, { token: users.exec1.accessToken, method: 'PATCH', body: { role: 'owner' } })).status === 403,
    'a sales exec cannot hand out roles');

  const audit = await j('/v1/admin/audit?limit=50', { token: users.owner.accessToken });
  ok((audit.body.items ?? []).some((a) => a.action === 'user.role_change' && a.target === probe.user.id
    && a.metadata?.from === 'sales_exec' && a.metadata?.to === 'viewer'), 'the change is on the record, from and to');

  // A11 is applied as rows leave the server, so the rows already on the device have to go.
  const wiped = await j('/v1/sync/pull?cursor=0&limit=50', { token: probe.accessToken });
  ok(wiped.status === 200 && wiped.body.wipe === true && wiped.body.changes.length === 0,
    'their next pull tells the device to drop what it holds');
  const again = await pull(probe.accessToken);
  ok(!again.wipe && again.changes.some((c) => c.entity === 'leads'), 'the pull after that re-sends the data');
  const leads = again.changes.filter((c) => c.entity === 'leads' && !c.deleted && c.row.phone !== undefined);
  ok(leads.length > 0 && leads.every((c) => c.row.phone === '[phone]'), 'this time with the contact details masked');

  const restored = await j(`/v1/admin/users/${probe.user.id}/role`, { token: users.owner.accessToken, method: 'PATCH', body: { role: 'sales_exec' } });
  ok(restored.status === 200 && restored.body.changed === true, 'and the owner can put the role back');
  // Consume the flag the restore set, so the suite leaves the demo workspace as it found it.
  ok((await j('/v1/sync/pull?cursor=0&limit=1', { token: probe.accessToken })).body.wipe === true,
    'which starts their device over again, the other way');
}

console.log('# user lifecycle: invite, reset, deactivate + wipe, reactivate (A9)');
{
  // The API's log mailer writes each mail here (MAILER_OUTBOX_DIR); links are read back from it.
  const OUTBOX = process.env.MAILER_OUTBOX_DIR ?? '/tmp/simplecrm-mail';
  const linkFor = async (to, kind) => {
    for (let i = 0; i < 30; i++) {
      if (existsSync(OUTBOX)) {
        const mails = readdirSync(OUTBOX).sort().reverse().map((f) => JSON.parse(readFileSync(join(OUTBOX, f), 'utf8')));
        const m = mails.find((x) => x.to === to && x.text.includes(`/#/${kind}?token=`));
        if (m) return decodeURIComponent(/token=([^\s]+)/.exec(m.text)[1]);
      }
      await new Promise((res) => setTimeout(res, 100));
    }
    return null;
  };
  const owner = users.owner.accessToken;
  const email = `invitee-${Date.now()}@demo.test`;
  const NEWPW = 'Invited@12345';

  const inv = await j('/v1/admin/users', { token: owner, method: 'POST', body: { email, name: 'Invited Exec', role: 'sales_exec', managerId: users.manager.user.id } });
  ok(inv.status === 201 && inv.body.status === 'invited' && inv.body.invite?.sent === true, 'creating a user without a password sends an invite');
  ok((await j('/v1/admin/users', { token: owner, method: 'POST', body: { email: email.toUpperCase(), name: 'Dup', role: 'viewer' } })).status === 409,
    'the same email twice is a 409, not a 500');
  const id = inv.body.id;
  const signIn = (pw) => j('/v1/auth/login', { method: 'POST', body: { tenant: 'demo', email, password: pw, deviceId: 'smoke-a9' } });
  ok((await signIn('anything-at-all')).status === 401, 'an invited user cannot sign in before accepting');

  const first = await linkFor(email, 'invite');
  ok(!!first, `the invite mail carries a link (outbox ${OUTBOX})`);
  const again = await j(`/v1/admin/users/${id}/invite`, { token: owner, method: 'POST' });
  ok(again.status === 201 && again.body.invite?.sent, 'the invite can be resent');
  await new Promise((res) => setTimeout(res, 20));
  const second = await linkFor(email, 'invite');
  ok(second && second !== first, 'and the resend is a new link');
  ok((await j('/v1/auth/invite/accept', { method: 'POST', body: { token: first, password: NEWPW } })).status === 400, 'the older invite link no longer works');
  const forged = second.replace(/\.[^.]+$/, '.' + 'x'.repeat(43));
  ok((await j('/v1/auth/invite/accept', { method: 'POST', body: { token: forged, password: NEWPW } })).status === 400, 'a forged secret is refused');
  ok((await j('/v1/auth/invite/accept', { method: 'POST', body: { token: 'not.a.token', password: NEWPW } })).status === 400, 'a malformed token is refused, not a 500');
  ok((await j('/v1/auth/invite/accept', { method: 'POST', body: { token: second, password: 'short' } })).status === 400, 'a short password is refused');
  const acc = await j('/v1/auth/invite/accept', { method: 'POST', body: { token: second, password: NEWPW, deviceId: 'smoke-a9' } });
  ok(acc.status === 201 && acc.body.accessToken && acc.body.user?.email === email, 'accepting sets the password and signs the user in');
  ok((await j('/v1/auth/invite/accept', { method: 'POST', body: { token: second, password: NEWPW } })).status === 400, 'an invite link works once');
  ok((await j(`/v1/admin/users/${id}/invite`, { token: owner, method: 'POST' })).status === 400, 'an accepted user cannot be re-invited');
  let me = await signIn(NEWPW);
  ok(me.status === 201, 'and can then sign in with it');
  const listed = (await j('/v1/admin/users', { token: owner })).body.find((u) => u.id === id);
  ok(listed?.status === 'active' && listed.lastLoginAt, 'the list shows them active, with a last sign-in');

  console.log('#   forgot / reset');
  const forgot = (e, tenant = 'demo') => j('/v1/auth/password/forgot', { method: 'POST', body: { tenant, email: e } });
  const known = await forgot(email);
  const unknown = await forgot(`nobody-${Date.now()}@demo.test`);
  const noTenant = await forgot(email, `no-such-${Date.now()}`);
  ok(known.status === 202 && unknown.status === 202 && noTenant.status === 202
    && JSON.stringify(known.body) === JSON.stringify(unknown.body) && JSON.stringify(unknown.body) === JSON.stringify(noTenant.body),
    'forgot answers the same for a known address, an unknown one and an unknown workspace');
  const reset = await linkFor(email, 'reset');
  ok(!!reset, 'a reset link is mailed to the known address');
  const RESETPW = 'Reset@123456';
  ok((await j('/v1/auth/invite/accept', { method: 'POST', body: { token: reset, password: RESETPW } })).status === 400, 'a reset link is not an invite link');
  const oldRefresh = me.body.refreshToken;
  ok((await j('/v1/auth/password/reset', { method: 'POST', body: { token: reset, password: RESETPW } })).status === 201, 'the reset link sets a new password');
  ok((await j('/v1/auth/password/reset', { method: 'POST', body: { token: reset, password: RESETPW } })).status === 400, 'a reset link works once');
  ok((await j('/v1/auth/refresh', { method: 'POST', body: { refreshToken: oldRefresh } })).status === 401, 'a reset ends the sessions that existed before it');
  ok((await signIn(NEWPW)).status === 401, 'the old password no longer works');
  me = await signIn(RESETPW);
  ok(me.status === 201, 'the new one does');

  console.log('#   deactivate, wipe, reactivate');
  ok((await j(`/v1/admin/users/${users.owner.user.id}/deactivate`, { token: owner, method: 'POST', body: {} })).status === 400, 'an owner cannot deactivate themselves');
  const access = me.body.accessToken; const refresh = me.body.refreshToken;
  ok((await pull(access)).wipe === undefined, 'an active user is not told to wipe');
  const off = await j(`/v1/admin/users/${id}/deactivate`, { token: owner, method: 'POST', body: { wipe: true } });
  ok(off.status === 201 && off.body.status === 'deactivated' && off.body.wipeRequestedAt, 'the owner deactivates them with a wipe');
  const meAfter = await j('/v1/auth/me', { token: access });
  ok(meAfter.status === 401 && meAfter.body.error === 'user_disabled' && meAfter.body.wipe === true, 'their next request is refused, saying a wipe is due');
  const wiped = await j('/v1/sync/pull?cursor=0&limit=1000', { token: access });
  ok(wiped.status === 200 && wiped.body.wipe === true && wiped.body.changes.length === 0, 'their next sync pull carries the wipe order and no data');
  ok((await j('/v1/sync/pull?cursor=0&limit=1000', { token: access })).body.wipe === true,
    'and keeps carrying it, so their second device is wiped too (a role-change wipe is cleared on first pull; this one is not)');
  ok((await push(access, [])).status === 401, 'they can no longer push');
  const rf = await j('/v1/auth/refresh', { method: 'POST', body: { refreshToken: refresh } });
  ok(rf.status === 401 && rf.body.error === 'user_disabled' && rf.body.wipe === true, 'a refresh after expiry says the same, so an offline device still wipes');
  ok((await signIn(RESETPW)).status === 401, 'they cannot sign in');
  ok((await forgot(email)).status === 202, 'forgot still answers the same for them');

  const on = await j(`/v1/admin/users/${id}/reactivate`, { token: owner, method: 'POST' });
  ok(on.status === 201 && on.body.status === 'active' && !on.body.wipeRequestedAt, 'reactivating clears the wipe order');
  me = await signIn(RESETPW);
  ok(me.status === 201, 'a reactivated user signs in with their password');
  const back = await j('/v1/sync/pull?cursor=0&limit=1000', { token: me.body.accessToken });
  ok(back.status === 200 && !back.body.wipe, 'and syncs normally again');
}

console.log('# device registry and the offline window (A10)');
{
  const DEV = `web-smoke-a10-${Date.now()}`;
  const signIn = (who, deviceId) => j('/v1/auth/login', { method: 'POST', body: { tenant: 'demo', email: `${who}@demo.test`, password: PW, deviceId } });
  const pushAs = (token, deviceId, mutations) => j('/v1/sync/push', { token, method: 'POST', body: { protocol: 1, deviceId, mutations } });
  let a = await signIn('exec1', DEV);
  ok(a.status === 201, 'exec1 signs in on a new device');
  const mine = await j('/v1/devices', { token: a.body.accessToken });
  const dev = mine.body.find?.((d) => d.deviceId === DEV);
  ok(mine.status === 200 && dev && dev.platform === 'web' && dev.userId === users.exec1.user.id, 'the device is registered on sign-in');
  ok(dev && Math.abs(new Date(dev.offlineUntil) - Date.now() - 14 * 86_400_000) < 120_000, 'and may stay offline for the tenant window (14 days)');
  ok(mine.body.every((d) => d.userId === users.exec1.user.id), 'a user lists only their own devices');
  ok((await j(`/v1/devices?userId=${users.exec2.user.id}`, { token: a.body.accessToken })).status === 403, "an exec cannot list a teammate's devices");
  const everyone = await j('/v1/devices?all=1', { token: users.owner.accessToken });
  ok(everyone.status === 200 && everyone.body.some((d) => d.deviceId === DEV), 'an owner can list everyone’s');
  ok((await j(`/v1/devices/${dev?.id}/revoke`, { token: users.exec2.accessToken, method: 'POST' })).status === 403, "an exec cannot revoke a teammate's device");

  // The offline window, end to end. The suite cannot wait 14 days, so it moves the device's last
  // online sign-in back 20 days through the app's own (RLS-bound) database role, then refreshes.
  const url = process.env.DATABASE_URL;
  if (!url) console.log('  SKIP lapse checks: DATABASE_URL is not set');
  else {
    const { default: pg } = await import('pg');
    const db = new pg.Client({ connectionString: url });
    await db.connect();
    await db.query('begin');
    await db.query(`select set_config('app.tenant_id', $1, true)`, [users.exec1.user.tenantId]);
    const moved = await db.query(`update devices set online_auth_at = now() - interval '20 days' where device_id = $1`, [DEV]);
    await db.query('commit'); await db.end();
    ok(moved.rowCount === 1, 'test setup: the device last signed in online 20 days ago');

    const r = await j('/v1/auth/refresh', { method: 'POST', body: { refreshToken: a.body.refreshToken, deviceId: DEV } });
    ok(r.status === 201, 'it reaches the server and refreshes');
    const at = (msAgo) => `${String(Date.now() - msAgo).padStart(13, '0')}-0000-a10`;
    const lead = (await pull(r.body.accessToken)).changes.find((c) => c.entity === 'leads' && c.row.ownerId === users.exec1.user.id)?.row;
    const m = (msAgo, note) => ({ id: randomUUID(), entity: 'leads', rowId: lead.id, op: 'upsert', patch: { note }, hlc: at(msAgo) });
    const res = await pushAs(r.body.accessToken, DEV, [m(16 * 86_400_000, 'inside the window'), m(3 * 86_400_000, 'after it lapsed'), m(0, 'after signing in again')]);
    const st = res.body.results?.map((x) => x.reason ?? x.status);
    ok(st?.[0] === 'applied', 'a change made inside the window is accepted, however late it arrives');
    ok(st?.[1] === 'offline_expired', 'a change made after the window lapsed is refused as offline_expired');
    ok(st?.[2] === 'applied', 'a change made after signing in again is accepted');
    ok((await pushAs(r.body.accessToken, `web-other-${Date.now()}`, [m(3 * 86_400_000, 'other device')])).body.results?.[0]?.status === 'applied',
      "the lapse belongs to the device, not the user: another device's change from that time is accepted");
    a = r;
  }

  console.log('#   revoke one device');
  const other = await signIn('exec1', `web-smoke-a10-other-${Date.now()}`);
  const self = await j(`/v1/devices/${dev.id}/revoke`, { token: a.body.accessToken, method: 'POST' });
  ok(self.status === 201, 'a user can sign one of their own devices out');
  const rr = await j('/v1/auth/refresh', { method: 'POST', body: { refreshToken: a.body.refreshToken, deviceId: DEV } });
  ok(rr.status === 401 && rr.body.error === 'device_revoked', 'its next refresh is refused as device_revoked, not as reuse');
  ok((await pushAs(a.body.accessToken, DEV, [])).status === 401, 'and so is its next push');
  ok((await j('/v1/auth/refresh', { method: 'POST', body: { refreshToken: other.body.refreshToken } })).status === 201,
    "the user's other device keeps its session");
  const back = await signIn('exec1', DEV);
  ok(back.status === 201 && (await pushAs(back.body.accessToken, DEV, [])).status === 201, 'signing in with the password admits the device again');
  const byOwner = await j(`/v1/devices/${dev.id}/revoke`, { token: users.owner.accessToken, method: 'POST' });
  ok(byOwner.status === 201, "an owner can revoke anyone's device");
}

console.log(failed ? `\n${failed} of ${total} checks FAILED` : `\nALL PASSED (${total} checks)`);
process.exit(failed ? 1 : 0);
