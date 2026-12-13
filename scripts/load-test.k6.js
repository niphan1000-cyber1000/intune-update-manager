import http from 'k6/http';
import { check, sleep } from 'k6';

// R3.4: k6 Load & Soak Test Profile
// Usage: k6 run -e APP_URL="https://..." -e BEARER_TOKEN="..." scripts/load-test.k6.js

export const options = {
  stages: [
    { duration: '15s', target: 15 },
    { duration: '45s', target: 50 },
    { duration: '15s', target: 0 },
  ],
  thresholds: {
    http_req_failed: ['rate<0.01'],
    http_req_duration: ['p(95)<300'],
  },
};

const BASE_URL = __ENV.APP_URL || 'http://127.0.0.1:3000';
const TOKEN = __ENV.BEARER_TOKEN || '';

export default function () {
  const headers = TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {};

  const health = http.get(`${BASE_URL}/api/health/live`);
  check(health, { 'health 200': (r) => r.status === 200 });

  if (TOKEN) {
    const overview = http.get(`${BASE_URL}/api/dashboard/overview`, { headers });
    check(overview, { 'overview 200': (r) => r.status === 200 });

    const devices = http.get(`${BASE_URL}/api/devices`, { headers });
    check(devices, { 'devices 200': (r) => r.status === 200 });

    const policies = http.get(`${BASE_URL}/api/policies`, { headers });
    check(policies, { 'policies 200': (r) => r.status === 200 });
  }

  sleep(0.2);
}
