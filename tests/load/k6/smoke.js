import { check, sleep } from 'k6';
import http from 'k6/http';

// ---------------------------------------------------------------------------
// A26 · k6 smoke test — quick validation that the load script can connect,
// authenticate, and exercise CRUD + sync endpoints.
//
// Runs in ~60 seconds with a small number of VUs. Use this before running the
// full 5-minute scenario (scenario.js).
//
//   k6 run tests/load/k6/smoke.js
// ---------------------------------------------------------------------------

export const options = {
  vus: 5,
  duration: '30s',
  thresholds: {
    'http_req_duration{type:smoke}': ['p(95)<500'],
    'http_req_failed': ['rate<0.05'],
  },
};

const BASE = __ENV.API_BASE || `http://${__ENV.API_HOST || 'localhost'}:${__ENV.API_PORT || 3000}`;
const TENANT = __ENV.TENANT || 'demo';

function smokeTags() {
  return { tags: { type: 'smoke' } };
}

export default function () {
  // 1) Login as owner
  const loginRes = http.post(`${BASE}/v1/auth/login`, JSON.stringify({
    tenant: TENANT, email: 'owner@demo.test', password: 'Demo@12345', deviceId: 'k6-smoke',
  }), { headers: { 'Content-Type': 'application/json' }, ...smokeTags() });
  check(loginRes, { 'login 201': (r) => r.status === 201 });
  const token = JSON.parse(loginRes.body).accessToken;
  const headers = { Authorization: `Bearer ${token}` };

  // 2) Read leads list
  const listRes = http.get(`${BASE}/v1/records/leads?limit=10`, {
    headers, ...smokeTags(),
  });
  check(listRes, { 'leads list 200': (r) => r.status === 200 });

  // 3) Read tenant settings
  const settingsRes = http.get(`${BASE}/v1/tenant/settings`, {
    headers, ...smokeTags(),
  });
  check(settingsRes, { 'tenant settings 200': (r) => r.status === 200 });

  // 4) Create a lead
  const createRes = http.post(`${BASE}/v1/records/leads`, JSON.stringify({
    name: 'k6 Smoke Lead', company: 'Smoke Co', phone: '+919000000000',
    stage: 'New', temp: 'Warm', valueMinor: 10000, currency: 'INR',
    tags: [], waOptIn: false, ownerId: JSON.parse(loginRes.body).user.id,
  }), { headers: { 'Content-Type': 'application/json', ...headers }, ...smokeTags() });
  check(createRes, { 'lead create 201': (r) => r.status === 201 });

  // 5) Sync pull
  const pullRes = http.get(`${BASE}/v1/sync/pull?cursor=0&limit=100&protocol=1&deviceId=k6-smoke`, {
    headers, ...smokeTags(),
  });
  check(pullRes, { 'sync pull 200': (r) => r.status === 200 });

  sleep(1);
}
