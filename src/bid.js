// bid.js (two bids per user with per-vu-iterations)
import http from 'k6/http'
import { check, sleep } from 'k6'
import { Counter, Rate } from 'k6/metrics'
import { htmlReport } from 'https://raw.githubusercontent.com/benc-uk/k6-reporter/main/dist/bundle.js';
import { textSummary } from 'https://jslib.k6.io/k6-summary/0.0.1/index.js';

// ===== custom metrics =====
export const bids_success = new Counter('bids_success')   // total 2xx
export const bids_failed  = new Counter('bids_failed')    // total gagal
export const bid_ok       = new Rate('bid_ok')            // rate keberhasilan

/* ========= ENV ========= */
const RAW_BASE_URL = __ENV.BASE_URL || 'http://127.0.0.1:8000'
const BASE         = RAW_BASE_URL.replace(/\/$/, '')               // normalize trailing slash
const API_PREFIX   = (__ENV.API_PREFIX || '/api').replace(/\/$/, '')
const API          = (p) => `${BASE}${API_PREFIX}${p.startsWith('/') ? p : '/'+p}`

const USER_LOGIN_PATH = __ENV.USER_LOGIN_PATH || '/auth/login'
const BID_PATH        = __ENV.BID_PATH        || '/pembeli/pengajuan-lelang'

const LELANG_ID   = Number(__ENV.LELANG_ID)
const USER_PREFIX = __ENV.USER_PREFIX || 'k6buyer'
const USER_DOMAIN = __ENV.USER_DOMAIN || 'example.com'
const USER_PASS   = __ENV.USER_PASSWORD || 'Password123!'
const USER_COUNT  = Number(__ENV.USER_COUNT || 100)
const USER_EMAIL_SUFFIX = __ENV.USER_EMAIL_SUFFIX ? `-${__ENV.USER_EMAIL_SUFFIX}` : ''
const USER_INDEX_MIN = Number(__ENV.USER_INDEX_MIN || 1)
const USER_INDEX_MAX = Number(__ENV.USER_INDEX_MAX || USER_COUNT)
const USER_PACE_MS   = Number(__ENV.USER_PACE_MS || 300)

const LOGIN_TIMEOUT = __ENV.LOGIN_TIMEOUT || '120s'
const REQ_TIMEOUT   = __ENV.REQ_TIMEOUT   || '120s'

const MIN_BID  = Number(__ENV.MIN_BID  || 250)
const MAX_BID  = Number(__ENV.MAX_BID  || 10_000_000)
const BID_STEP = Number(__ENV.BID_STEP || 250)

// ===> per-VU fixed iterations: 100 user × 2 bid
export const options = {
  scenarios: {
    two_bids_per_user: {
      executor: 'per-vu-iterations',
      vus: USER_COUNT,   // 100 user
      iterations: 2,     // masing2 user 2 bid
      maxDuration: '5m',
    },
  },
  thresholds: {
    http_req_failed: ['rate<0.05'],
    // bid_ok: ['rate>0.95'],         // opsional: jaga keberhasilan >95%
  },
}

/* ========= utils ========= */
function extractToken(res) {
  // dukung berbagai bentuk payload + token_type
  const t =
    res.json('data.access_token') ||
    res.json('access_token') ||
    res.json('data.token') ||
    res.json('token') ||
    res.json('authorization.token') ||
    null

  const typ =
    res.json('token_type') ||
    res.json('data.token_type') ||
    'Bearer'

  return t ? { t, typ } : null
}

function apiLogin(email, password) {
  const res = http.post(
    API(USER_LOGIN_PATH),
    JSON.stringify({ email, password }),
    { headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, timeout: LOGIN_TIMEOUT }
  )
  const tok = extractToken(res)
  check(res, { 'login ok & token': (r) => r.status === 200 && !!tok })
  if (!tok) console.warn(`Login gagal status=${res.status} body=${String(res.body).slice(0,200)}`)
  return tok
}

function randStep(min, max, step) {
  const start = Math.ceil(min / step) * step
  const end   = Math.floor(max / step) * step
  if (end < start) return start
  const steps = Math.floor((end - start) / step)
  const k = Math.floor(Math.random() * (steps + 1))
  return start + k * step
}

function emailForIndex(idx) {
  return `${USER_PREFIX}${String(idx).padStart(3, '0')}${USER_EMAIL_SUFFIX}@${USER_DOMAIN}`
}

function postBid(tok, payload) {
  // tok bisa {t, typ} atau string (fallback)
  const tokenStr = tok?.t || tok
  const tokenTyp = tok?.typ || 'Bearer'
  return http.post(
    API(BID_PATH),
    JSON.stringify(payload),
    {
      headers: {
        Authorization: `${tokenTyp} ${tokenStr}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      timeout: REQ_TIMEOUT,
    }
  )
}

/* ===== per-VU state ===== */
let lastBidAtMs = 0           // pacing antar bid
let vuEmail = null            // diset sekali per-VU
let vuToken = null            // login sekali per-VU

export default function () {
  if (!LELANG_ID) throw new Error('Set ENV LELANG_ID')

  // Tetapkan email user untuk VU ini (sekali saja)
  if (!vuEmail) {
    const span = (USER_INDEX_MAX - USER_INDEX_MIN + 1)
    const idx  = USER_INDEX_MIN + ((Number(__VU) - 1) % span)
    vuEmail = emailForIndex(idx)
  }

  // Login sekali per VU (token dicache)
  if (!vuToken) {
    vuToken = apiLogin(vuEmail, USER_PASS)
    if (!vuToken) return
    sleep(Math.random() * 0.05) // jitter kecil setelah login
  }

  // pacing antar-bid (berlaku di iterasi pertama & kedua)
  const now = Date.now()
  const remain = Math.max(0, USER_PACE_MS - (now - (lastBidAtMs || 0)))
  if (remain > 0) sleep(remain / 1000)

  const payload = {
    lelang_id: LELANG_ID,
    harga_penawaran: randStep(MIN_BID, MAX_BID, BID_STEP),
  }

  // kirim bid; retry ringan kalau 401 (token expire)
  let res = postBid(vuToken, payload)
  if (res && res.status === 401) {
    vuToken = apiLogin(vuEmail, USER_PASS)
    if (vuToken) res = postBid(vuToken, payload)
  }

  const ok = !!res && res.status >= 200 && res.status < 300
  bid_ok.add(ok)
  if (ok) bids_success.add(1)
  else     bids_failed.add(1)

  check(res, { 'bid 2xx': () => ok })
  if (!ok) console.warn(`Bid gagal email=${vuEmail} status=${res && res.status} body=${String(res && res.body).slice(0,240)}`)

  lastBidAtMs = Date.now()
  sleep(0.1)
}

export function handleSummary(data) {
  return {
    stdout: textSummary(data, { indent: ' ', enableColors: true }),
    'reports/summary.html': htmlReport(data),
    'reports/summary.json': JSON.stringify(data, null, 2),
  };
}
