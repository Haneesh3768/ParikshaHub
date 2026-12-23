/* global __ENV, __VU */
import http from 'k6/http';
import { check, sleep } from 'k6';

/**
 * ParikshaHub Result Lookup Load Test (Target: 2,000,000 lookups/hr ~= 556 req/s)
 * Pass multiple comma-separated IDs/tokens to test realistic Redis + Postgres distribution
 * (and ensure gateway RATE_LIMIT_MAX_REQUESTS is tuned appropriately for load tests).
 *
 * Example:
 *   k6 run -e BASE_URL=http://localhost:4000 \
 *     -e TOKENS=<jwt1>,<jwt2> \
 *     -e CANDIDATE_IDS=<uuid1>,<uuid2> \
 *     tests/load/result-lookups.k6.js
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
const TOKENS = (__ENV.TOKENS || __ENV.TOKEN || '').split(',').filter(Boolean);
const CANDIDATE_IDS = (__ENV.CANDIDATE_IDS || __ENV.CANDIDATE_ID || '').split(',').filter(Boolean);

if (CANDIDATE_IDS.length === 0) {
  throw new Error('Provide CANDIDATE_IDS (comma-separated UUIDs) with published results.');
}

export default function () {
  const idx = __VU % CANDIDATE_IDS.length;
  const candidateId = CANDIDATE_IDS[idx];
  const token = TOKENS.length > 0 ? TOKENS[idx % TOKENS.length] : '';
  const res = http.get(`${BASE_URL}/api/v1/candidates/${candidateId}/result`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  check(res, {
    'status is 200': (r) => r.status === 200,
  });
  sleep(0.05);
}
