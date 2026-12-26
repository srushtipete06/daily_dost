import { check, sleep } from 'k6';
import { Rate } from 'k6/metrics';
import http from 'k6/http';

// ---------------------------------------------------------------------------
// A26 · k6 load tests for SimpleCRM core CRUD and sync APIs
//
// Thresholds (from NFR-PERF-02 / ticket A26):
//   CRUD p95   < 300 ms @ 200 concurrent users
//   1k pull    < 2 s
//   error rate < 1 %
//
// Configuration is via environment variables so the same script runs against
// local dev, a Docker Compose stack, or a CI review app:
//
//   API_HOST        API hostname                (default localhost)
//   API_PORT        API port                    (default 3000)
//   API_BASE        full base URL override      (e.g. http://api.staging:3000)
//   TENANT          workspace slug              (default demo)
//   OWNER_EMAIL     seeded owner email          (default owner@demo.test)
//   OWNER_PASSWORD  seeded owner password       (default Demo@12345)
//   EXEC_EMAIL      seeded exec email           (default exec1@demo.test)
//   EXEC_PASSWORD   seeded exec password        (default Demo@12345)
//
// Run:
//   k6 run tests/load/k6/scenario.js
//
// CI (nightly, 200 concurrent, sustained load):
//   k6 run --out cloud tests/load/k6/scenario.js
// ---------------------------------------------------------------------------

export const options = {
  // Thresholds: fail the run if any are breached
  thresholds: {
    // CRUD p95 under 300 ms (combined create+update+get tagged requests)
    'http_req_duration{type:crud}': ['p(95)<300'],
    // Sync pull p95 under 2000 ms
    'http_req_duration{type:sync_pull}': ['p(95)<2000'],
    // Overall error rate below 1%
    'http_req_failed': ['rate<0.01'],
    // Auth must be reliable
    'http_req_duration{type:auth}': ['p(95)<500'],
  },

  // Four realistic user personas, running concurrently (~200 VUs total).
  scenarios: {
    // Persona 1: sales exec doing typical CRUD on their own leads
    exec_crud: {
      exec: 'execCrudScenario',
      executor: 'constant-vus',
      vus: 80,
      duration: '5m',
      gracefulStop: '30s',
    },
    // Persona 2: manager reading team leads (more reads, fewer writes)
    manager_reads: {
      exec: 'managerReadsScenario',
      executor: 'constant-vus',
      vus: 60,
      duration: '5m',
      gracefulStop: '30s',
    },
    // Persona 3: sync-heavy mobile/desktop client pulling changes
    sync_client: {
      exec: 'syncPullScenario',
      executor: 'constant-vus',
      vus: 40,
      duration: '5m',
      gracefulStop: '30s',
    },
    // Persona 4: auth-heavy (login/refresh cycle) to stress token issuance
    auth_cycle: {
      exec: 'authCycleScenario',
      executor: 'constant-vus',
      vus: 20,
      duration: '5m',
      gracefulStop: '30s',
    },
  },
};

// Custom error-rate metric tracked per scenario
export const errorRate = new Rate('errors');

const BASE = __ENV.API_BASE || `http://${__ENV.API_HOST || 'localhost'}:${__ENV.API_PORT || 3000}`;
const TENANT = __ENV.TENANT || 'demo';
const OWNER_EMAIL = __ENV.OWNER_EMAIL || 'owner@demo.test';
const OWNER_PASSWORD = __ENV.OWNER_PASSWORD || 'Demo@12345';
const EXEC_EMAIL = __ENV.EXEC_EMAIL || 'exec1@demo.test';
const EXEC_PASSWORD = __ENV.EXEC_PASSWORD || 'Demo@12345';

// Pre-seeded user ids from db:seed (stable across re-seeds). The load tests
// create their own leads but read/write against these known users.
const SEED = {
  owner: { id: '7a01cb4a-44fd-42ee-84ac-c71ad13c37bf', email: OWNER_EMAIL, password: OWNER_PASSWORD },
  manager: { id: 'c4a2b3d4-e5f6-7890-abcd-ef1234567890', email: 'manager@demo.test', password: 'Demo@12345' },
  exec1: { id: '2de53367-d944-42ee-84ac-c71ad13c37bf', email: EXEC_EMAIL, password: EXEC_PASSWORD },
  exec2: { id: 'ea50bba3-7976-4a54-aa3f-fdc813062971', email: 'exec2@demo.test', password: 'Demo@12345' },
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function authHeaders(token) {
  return { Authorization: `Bearer ${token}` };
}

function crudTags() {
  return { tags: { type: 'crud' } };
}

function syncTags() {
  return { tags: { type: 'sync_pull' } };
}

function authTags() {
  return { tags: { type: 'auth' } };
}

function login(email, password, deviceId) {
  const res = http.post(`${BASE}/v1/auth/login`, JSON.stringify({
    tenant: TENANT, email, password, deviceId: deviceId || 'k6-load',
  }), { headers: { 'Content-Type': 'application/json' }, ...authTags() });
  const ok = check(res, {
    'login status is 201': (r) => r.status === 201,
    'login returns accessToken': (r) => {
      try { return JSON.parse(r.body).accessToken !== undefined; } catch { return false; }
    },
  });
  errorRate.add(!ok);
  if (res.status === 201) {
    const data = JSON.parse(res.body);
    return { accessToken: data.accessToken, refreshToken: data.refreshToken, user: data.user };
  }
  return null;
}

function refreshToken(token) {
  const res = http.post(`${BASE}/v1/auth/refresh`, JSON.stringify({
    refreshToken: token, deviceId: 'k6-load',
  }), { headers: { 'Content-Type': 'application/json' }, ...authTags() });
  const ok = check(res, {
    'refresh status is 200/201': (r) => r.status === 200 || r.status === 201,
  });
  errorRate.add(!ok);
  if (res.status === 200 || res.status === 201) {
    const data = JSON.parse(res.body);
    return data.accessToken;
  }
  return null;
}

function randomLeadName() {
  return `k6-load-${Date.now()}-${Math.floor(Math.random() * 100000)}`;
}

function jsonBody(obj) {
  return JSON.stringify(obj);
}

// ---------------------------------------------------------------------------
// Scenario 1: Sales exec CRUD (80 VUs)
// Reads own leads, creates new ones, updates them, occasionally deletes.
// ---------------------------------------------------------------------------
export function execCrudScenario() {
  const user = SEED.exec1;
  const session = login(user.email, user.password, 'k6-exec-' + __VU);
  if (!session) { sleep(1); return; }

  let myLeadId = null;

  for (let i = 0; i < 10; i++) {
    // 1) Read own leads (GET list)
    const listRes = http.get(`${BASE}/v1/records/leads?limit=20`, {
      headers: authHeaders(session.accessToken),
      ...crudTags(),
    });
    const listOk = check(listRes, {
      'leads list status 200': (r) => r.status === 200,
    });
    errorRate.add(!listOk);

    // 2) Get a single lead (if we have one)
    if (myLeadId) {
      const getRes = http.get(`${BASE}/v1/records/leads/${myLeadId}`, {
        headers: authHeaders(session.accessToken),
        ...crudTags(),
      });
      check(getRes, { 'lead get status 200': (r) => r.status === 200 });
      errorRate.add(getRes.status !== 200);
    }

    // 3) Create a lead (POST)
    const createRes = http.post(`${BASE}/v1/records/leads`, jsonBody({
      name: randomLeadName(),
      company: 'k6 Load Co',
      phone: '+919000000000',
      stage: 'New',
      temp: 'Warm',
      valueMinor: 50000,
      currency: 'INR',
      tags: ['k6', 'load'],
      waOptIn: false,
      ownerId: user.id,
    }), { headers: { 'Content-Type': 'application/json', ...authHeaders(session.accessToken) }, ...crudTags() });
    const createOk = check(createRes, {
      'lead create status 201': (r) => r.status === 201,
    });
    errorRate.add(!createOk);
    if (createRes.status === 201) {
      myLeadId = JSON.parse(createRes.body).row.id;
    }

    // 4) Update the lead (PATCH) every other iteration
    if (myLeadId && i % 2 === 0) {
      const updateRes = http.patch(`${BASE}/v1/records/leads/${myLeadId}`, jsonBody({
        temp: 'Hot', note: 'k6 load test update',
      }), { headers: { 'Content-Type': 'application/json', ...authHeaders(session.accessToken) }, ...crudTags() });
      check(updateRes, { 'lead update status 200': (r) => r.status === 200 });
      errorRate.add(updateRes.status !== 200);
    }

    // 5) Occasionally delete (cleanup) — only leads we created
    if (myLeadId && i % 5 === 0 && i > 0) {
      const delRes = http.del(`${BASE}/v1/records/leads/${myLeadId}`, null, {
        headers: authHeaders(session.accessToken),
        ...crudTags(),
      });
      check(delRes, { 'lead delete status 200': (r) => r.status === 200 });
      errorRate.add(delRes.status !== 200);
      myLeadId = null;
    }

    sleep(1); // think time between operations
  }

  // Cleanup any remaining lead we created
  if (myLeadId) {
    http.del(`${BASE}/v1/records/leads/${myLeadId}`, null, {
      headers: authHeaders(session.accessToken),
      ...crudTags(),
    });
  }
}

// ---------------------------------------------------------------------------
// Scenario 2: Manager reads (60 VUs)
// Mostly reads: lists leads, reads settings, reads own profile.
// ---------------------------------------------------------------------------
export function managerReadsScenario() {
  const user = SEED.manager;
  const session = login(user.email, user.password, 'k6-mgr-' + __VU);
  if (!session) { sleep(1); return; }

  for (let i = 0; i < 12; i++) {
    // Read leads list (team scope for manager)
    const listRes = http.get(`${BASE}/v1/records/leads?limit=50`, {
      headers: authHeaders(session.accessToken),
      ...crudTags(),
    });
    check(listRes, { 'manager leads list 200': (r) => r.status === 200 });
    errorRate.add(listRes.status !== 200);

    // Read tenant settings
    const settingsRes = http.get(`${BASE}/v1/tenant/settings`, {
      headers: authHeaders(session.accessToken),
      ...crudTags(),
    });
    check(settingsRes, { 'tenant settings 200': (r) => r.status === 200 });
    errorRate.add(settingsRes.status !== 200);

    // Read own profile
    const meRes = http.get(`${BASE}/v1/auth/me`, {
      headers: authHeaders(session.accessToken),
      ...crudTags(),
    });
    check(meRes, { 'auth/me 200': (r) => r.status === 200 });
    errorRate.add(meRes.status !== 200);

    sleep(2);
  }
}

// ---------------------------------------------------------------------------
// Scenario 3: Sync client pull (40 VUs)
// Pulls changes via /v1/sync/pull with cursor pagination. The first pull
// returns all rows; subsequent pulls resume from the cursor.
// ---------------------------------------------------------------------------
export function syncPullScenario() {
  const user = SEED.exec1;
  const session = login(user.email, user.password, 'k6-sync-' + __VU);
  if (!session) { sleep(1); return; }

  let cursor = 0;
  let pages = 0;

  for (let round = 0; round < 5; round++) {
    const start = Date.now();
    const res = http.get(`${BASE}/v1/sync/pull?cursor=${cursor}&limit=1000&protocol=1&deviceId=k6-device-${__VU}`, {
      headers: authHeaders(session.accessToken),
      ...syncTags(),
    });
    const duration = Date.now() - start;

    const pullOk = check(res, {
      'sync pull status 200': (r) => r.status === 200,
    });
    errorRate.add(!pullOk);

    if (res.status === 200) {
      try {
        const data = JSON.parse(res.body);
        cursor = data.nextCursor ?? 0;
        pages++;
        const changeCount = data.changes ? data.changes.length : 0;
        // Track the 1k-change pull threshold: if we got ~1000 changes, check timing
        if (changeCount >= 900) {
          check({ duration, changeCount }, {
            '1k pull under 2000 ms': (d) => d.duration < 2000,
          });
        }
      } catch { /* ignore parse errors */ }
    }

    if (cursor === 0 || pages > 20) break; // no more pages or safety limit
    sleep(0.5);
  }

  sleep(3);
}

// ---------------------------------------------------------------------------
// Scenario 4: Auth cycle (20 VUs)
// Login → refresh → login again, simulating mobile app session churn.
// ---------------------------------------------------------------------------
export function authCycleScenario() {
  const user = SEED.owner;
  let session = login(user.email, user.password, 'k6-auth-' + __VU);
  if (!session) { sleep(1); return; }

  for (let i = 0; i < 8; i++) {
    // Refresh the access token
    const newToken = refreshToken(session.refreshToken);
    if (newToken) {
      session.accessToken = newToken;
    } else {
      // Re-login if refresh failed
      session = login(user.email, user.password, 'k6-auth-' + __VU);
      if (!session) break;
    }

    // Light authenticated read between refreshes
    const meRes = http.get(`${BASE}/v1/auth/me`, {
      headers: authHeaders(session.accessToken),
      ...authTags(),
    });
    check(meRes, { 'auth/me after refresh 200': (r) => r.status === 200 });
    errorRate.add(meRes.status !== 200);

    sleep(1.5);
  }
}
