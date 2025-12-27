import http from 'k6/http'
import { check, sleep } from 'k6'

/**
 * =========================
 * ENV YANG PERLU DISET
 * =========================
 * BASE_URL           -> default: http://127.0.0.1:8000   (tanpa /api)
 * API_PREFIX         -> default: /api
 * ADMIN_LOGIN_PATH   -> default: /auth/login
 * REGISTER_PATH      -> default: /pembeli/register
 * USER_PROFILE_PATH  -> default: /auth/profile
 * ADMIN_APPROVE_FMT  -> default: /admin/verifikasi-pembeli/{id}/approve
 *
 * ADMIN_EMAIL, ADMIN_PASSWORD -> kredensial admin (role:admin)
 *
 * USER_PREFIX, USER_DOMAIN, USER_PASSWORD, USER_EMAIL_SUFFIX, INCLUDE_NOREK
 * START_INDEX, COUNT, DEBUG
 */

const BASE_URL         = __ENV.BASE_URL || 'http://127.0.0.1:8000'
const API_PREFIX       = (__ENV.API_PREFIX || '/api').replace(/\/$/, '')      // pastikan tanpa slash di ujung
const API              = (p) => `${BASE_URL}${API_PREFIX}${p.startsWith('/') ? p : `/${p}`}`

const ADMIN_LOGIN_PATH   = __ENV.ADMIN_LOGIN_PATH   || '/auth/login'
const REGISTER_PATH      = __ENV.REGISTER_PATH      || '/pembeli/register'
const USER_PROFILE_PATH  = __ENV.USER_PROFILE_PATH  || '/auth/profile'
const ADMIN_APPROVE_FMT  = __ENV.ADMIN_APPROVE_FMT  || '/admin/verifikasi-pembeli/{id}/approve'

const ADMIN_EMAIL     = __ENV.ADMIN_EMAIL     || 'admin@example.com'
const ADMIN_PASSWORD  = __ENV.ADMIN_PASSWORD  || 'password123'

const USER_PREFIX       = __ENV.USER_PREFIX || 'k6buyer'
const USER_DOMAIN       = __ENV.USER_DOMAIN || 'example.com'
const USER_PASSWORD     = __ENV.USER_PASSWORD || 'Password123!'
const USER_EMAIL_SUFFIX = __ENV.USER_EMAIL_SUFFIX ? `-${__ENV.USER_EMAIL_SUFFIX}` : ''
const INCLUDE_NOREK     = __ENV.INCLUDE_NOREK === '1'

const START_INDEX   = Number(__ENV.START_INDEX || 1)
const COUNT         = Number(__ENV.COUNT || 100)
const DEBUG         = __ENV.DEBUG === '1'

export const options = {
  scenarios: {
    register_and_approve: {
      executor: 'per-vu-iterations',
      vus: 1,
      iterations: COUNT,
      maxDuration: '10m',
    },
  },
  thresholds: {
    http_req_failed: ['rate<0.05'],
    http_req_duration: ['p(95)<1500'],
  },
}

/* =========================
   Helpers (Sanctum token)
   ========================= */

function extractToken(res) {
  // cover beberapa variasi respons Laravel/Sanctum
  return (
    res.json('token') ||
    res.json('access_token') ||
    res.json('data.token') ||
    res.json('data.access_token') ||
    res.json('authorization.token') ||
    null
  )
}

function apiPost(path, body, extraHeaders = {}) {
  return http.post(API(path), JSON.stringify(body), {
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      ...extraHeaders,
    },
  })
}

function apiGet(path, extraHeaders = {}) {
  return http.get(API(path), {
    headers: {
      Accept: 'application/json',
      ...extraHeaders,
    },
  })
}

function loginGetToken(path, email, password) {
  const res = apiPost(path, { email, password })
  const token = extractToken(res)
  check(res, {
    'login 200': (r) => r.status === 200,
    'token ada': () => !!token,
  })
  if (!token && DEBUG) {
    console.log(`LOGIN FAIL status=${res.status} body=${(res.body || '').slice(0, 400)}`)
  }
  return token
}

/* =========================
   Flows
   ========================= */

let adminToken

function ensureAdminToken() {
  if (adminToken) return adminToken
  if (!ADMIN_EMAIL || !ADMIN_PASSWORD) {
    console.error('ENV ADMIN_EMAIL/ADMIN_PASSWORD belum diset.')
    return null
  }
  adminToken = loginGetToken(ADMIN_LOGIN_PATH, ADMIN_EMAIL, ADMIN_PASSWORD)
  if (!adminToken) console.error('Gagal login admin')
  if (DEBUG && adminToken) console.log('Login admin OK')
  return adminToken
}

function registerPembeli(i) {
  const email = `${USER_PREFIX}${String(i).padStart(3, '0')}${USER_EMAIL_SUFFIX}@${USER_DOMAIN}`
  const payload = {
    name: `Buyer ${i}`,
    email,
    password: USER_PASSWORD,
    password_confirmation: USER_PASSWORD,
    alamat_pembeli: `Jalan K6 No.${i}`,
    telepon_pembeli: `0812${String(1000000 + i).slice(-7)}`,
    ...(INCLUDE_NOREK ? { nomor_rekening: `7777${String(i).padStart(6, '0')}` } : {}),
  }

  const res = apiPost(REGISTER_PATH, payload)

  check(res, {
    'register 201/200': (r) => r.status === 201 || r.status === 200,
  })

  let pembeliId = null
  try {
    pembeliId =
      res.json('data.id') ||
      res.json('data.pembeli.id') ||
      res.json('pembeli.id') ||
      res.json('data.pembeliId') ||
      res.json('data.user.pembeli.id') ||
      null
  } catch (_) {}

  if (DEBUG) {
    if (!pembeliId) {
      console.log(`REGISTER email=${email} status=${res.status} body=${(res.body || '').slice(0, 400)}`)
    } else {
      console.log(`REGISTER email=${email} status=${res.status} pembeliId=${pembeliId}`)
    }
  }

  return { email, pembeliId }
}

function approvePembeli(pembeliId) {
  const token = ensureAdminToken()
  if (!token) return

  const path = ADMIN_APPROVE_FMT.replace('{id}', String(pembeliId))

  // Laravel route: POST /api/admin/verifikasi-pembeli/{id}/approve
  const res = http.request('POST', API(path), '', {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
  })

  check(res, { 'approve 2xx': (r) => r.status >= 200 && r.status < 300 })

  if (DEBUG) {
    console.log(`APPROVE id=${pembeliId} status=${res.status} body=${(res.body || '').slice(0, 250)}`)
  }
}

function getPembeliIdViaProfile(email) {
  // login sebagai user yang baru dibuat
  const userToken = loginGetToken(ADMIN_LOGIN_PATH, email, USER_PASSWORD)
  if (!userToken) return null

  const prof = apiGet(USER_PROFILE_PATH, { Authorization: `Bearer ${userToken}` })
  if (prof.status !== 200) return null

  const id =
    prof.json('data.pembeli.id') ||
    prof.json('pembeli.id') ||
    prof.json('data.user.pembeli.id') ||
    prof.json('data.pembeliId') ||
    null

  if (DEBUG) console.log(`PROFILE ${email} -> ${prof.status} pembeliId=${id}`)

  return id
}

/* =========================
   VU iteration
   ========================= */

export default function () {
  const i = START_INDEX + __ITER

  // 1) Register user
  const { email, pembeliId: idFromRegister } = registerPembeli(i)

  // 2) Dapatkan/cek token admin (sekali cukup, dibuffer di memori VU)
  if (!ensureAdminToken()) return

  // 3) Tentukan ID yang akan di-approve
  let pembeliId = idFromRegister

  // 4) Fallback ambil dari /auth/profile bila respons register tidak kembalikan id
  if (!pembeliId) {
    sleep(0.25) // beri jeda singkat
    pembeliId = getPembeliIdViaProfile(email)
    if (!pembeliId) {
      console.warn(`Tidak ketemu pembeli utk ${email}`)
      return
    }
  }

  // 5) Approve
  approvePembeli(pembeliId)

  sleep(0.05)
}
