/* global __ENV */
import http from 'k6/http';
import { check, sleep } from 'k6';

/**
 * ParikshaHub Result Lookup Load Test (Target: 2,000,000 lookups/hr ~= 556 req/s)
 * Run: k6 run -e BASE_URL=http://localhost:4000 -e TOKEN=<jwt> -e CANDIDATE_ID=<uuid> tests/load/result-lookups.k6.js
 */
export const options = {
  scenarios: {
    result_spike: {
      executor: 'ramping-arrival-rate',
      startRate: 50,
      timeUnit: '1s',
      preAllocatedVUs: 100,
      maxVUs: 500,
      stages: [
        { target: 200, duration: '30s' },
        { target: 556, duration: '60s' },
        { target: 556, duration: '60s' },
        { target: 50, duration: '20s' },
      ],
    },
  },
  thresholds: {
    http_req_failed: ['rate<0.01'],
    http_req_duration: ['p(95)<250', 'p(99)<600'],
  },
};

const BASE_URL = __ENV.BASE_URL || 'http://localhost:4000';
const TOKEN = __ENV.TOKEN || '';
const CANDIDATE_ID = __ENV.CANDIDATE_ID || '11111111-1111-4111-8111-111111111111';

export default function () {
  const res = http.get(`${BASE_URL}/api/v1/candidates/${CANDIDATE_ID}/result`, {
    headers: TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {},
  });
  check(res, {
    'status is 200 or 404': (r) => r.status === 200 || r.status === 404,
  });
  sleep(0.05);
}
