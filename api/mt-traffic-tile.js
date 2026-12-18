/**
 * MissoTech (MT-WM-028): Google live-traffic tiles for the focused zone.
 *
 * Proxies Google Map Tiles API 2D roadmap tiles with the `layerTraffic` layer
 * so the GOOGLE_MAPS_API_KEY stays on the server (never in the bundle or in
 * the browser). The map asks for tiles only inside a small box around the
 * user's GPS position, and this handler refuses zooms below MIN_ZOOM, so the
 * monthly tile quota cannot be drained by a world-wide view.
 *
 *   GET /api/mt-traffic-tile?z=14&x=9089&y=6046   -> PNG tile
 *   GET /api/mt-traffic-tile?attr=1&z=14&n=..&s=..&e=..&w=..
 *                                                 -> {"copyright":"..."}
 *   GET /api/mt-traffic-tile?status=1             -> {"configured":true|false}
 *
 * Google attribution ("Google Maps" + the viewport `copyright` string) is
 * shown by the client while the layer is on, as the Map Tiles API policies
 * require.
 */
import { redisPipeline } from './_upstash-json.js';

export const config = { runtime: 'edge' };

const TILE_BASE = 'https://tile.googleapis.com';
const MIN_ZOOM = 11;
const MAX_ZOOM = 20;
const SESSION_MARGIN_MS = 60 * 60 * 1000;
const UPSTREAM_TIMEOUT_MS = 8_000;
// Process-wide guard on tiles forwarded to Google (cost cap). A focused
// 1080p view at z14 needs ~40 tiles; this leaves room for several viewers.
const LIMIT_PER_MINUTE = 900;
// Monthly cap below Google's free tier (10K calls per SKU per month), counted
// in Redis so a container restart does not reset it. Override with
// MT_TRAFFIC_MONTHLY_CAP.
const DEFAULT_MONTHLY_CAP = 9000;
let memMonth = '';
let memUsed = 0;

let session = null; // { token, expiresAt }
let sessionPromise = null;
let windowStart = 0;
let windowCount = 0;

function json(status, body, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extra },
  });
}

const DEFAULT_ALLOWED_HOSTS = 'world.missotech.com,127.0.0.1:3000,localhost:3000';

/** Only our own pages may spend the quota: same-origin fetch or a Referer from an allowed host. */
function fromOwnSite(req) {
  // The docker sidecar strips Origin/Referer/Sec-Fetch-* and passes them as x-mt-*.
  const site = req.headers.get('x-mt-fetch-site') || req.headers.get('sec-fetch-site');
  if (site === 'same-origin') return true;
  if (site && site !== 'none') return false;
  const allowed = String(globalThis.process?.env?.MT_TRAFFIC_ALLOWED_HOSTS || DEFAULT_ALLOWED_HOSTS)
    .split(',').map((h) => h.trim().toLowerCase()).filter(Boolean);
  const ref = req.headers.get('x-mt-referer') || req.headers.get('referer') || req.headers.get('origin') || '';
  try { return allowed.includes(new URL(ref).host.toLowerCase()); } catch { return false; }
}

function getKey() {
  const k = (globalThis.process?.env?.GOOGLE_MAPS_API_KEY || '').trim();
  return /^[A-Za-z0-9_-]{20,200}$/.test(k) ? k : '';
}

function intParam(url, name, min, max) {
  const raw = url.searchParams.get(name);
  if (raw === null || !/^\d{1,8}$/.test(raw)) return null;
  const n = Number(raw);
  return n >= min && n <= max ? n : null;
}

function numParam(url, name, min, max) {
  const raw = url.searchParams.get(name);
  if (raw === null || raw.length > 24) return null;
  const n = Number(raw);
  return Number.isFinite(n) && n >= min && n <= max ? n : null;
}

function underLimit() {
  const now = Date.now();
  if (now - windowStart > 60_000) { windowStart = now; windowCount = 0; }
  windowCount += 1;
  return windowCount <= LIMIT_PER_MINUTE;
}

function monthlyCap() {
  const n = Number(globalThis.process?.env?.MT_TRAFFIC_MONTHLY_CAP);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_MONTHLY_CAP;
}

function monthKey() {
  const d = new Date();
  return `mt:traffic:google-calls:${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

/** Counts one billable call. Returns { allowed, used, cap }. */
async function takeMonthly(count = true) {
  const cap = monthlyCap();
  const key = monthKey();
  if (memMonth !== key) { memMonth = key; memUsed = 0; }
  const cmds = count ? [['INCR', key], ['EXPIRE', key, '3456000']] : [['GET', key]];
  const res = await redisPipeline(cmds, 2_000, true);
  let used;
  if (Array.isArray(res) && res[0] && res[0].result !== undefined && res[0].result !== null) {
    used = Number(res[0].result) || 0;
    memUsed = Math.max(memUsed, used);
  } else {
    if (count) memUsed += 1;
    used = memUsed;
  }
  return { allowed: used <= cap, used, cap };
}

async function createSession(key) {
  const resp = await fetch(`${TILE_BASE}/v1/createSession?key=${encodeURIComponent(key)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      mapType: 'roadmap',
      language: 'sq-AL',
      region: 'AL',
      layerTypes: ['layerTraffic'],
      scale: 'scaleFactor1x',
    }),
    signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
  });
  if (!resp.ok) {
    const text = (await resp.text().catch(() => '')).slice(0, 300);
    throw new Error(`createSession HTTP ${resp.status} ${text}`);
  }
  const data = await resp.json();
  if (!data?.session) throw new Error('createSession: no session in response');
  const expirySec = Number(data.expiry);
  const expiresAt = Number.isFinite(expirySec) && expirySec > 0
    ? expirySec * 1000 - SESSION_MARGIN_MS
    : Date.now() + 24 * 60 * 60 * 1000;
  return { token: String(data.session), expiresAt };
}

async function getSession(key, force = false) {
  if (!force && session && session.expiresAt > Date.now()) return session.token;
  if (!sessionPromise) {
    sessionPromise = createSession(key)
      .then((s) => { session = s; return s.token; })
      .finally(() => { sessionPromise = null; });
  }
  return sessionPromise;
}

async function fetchTile(key, z, x, y, retry = true) {
  const token = await getSession(key);
  const resp = await fetch(
    `${TILE_BASE}/v1/2dtiles/${z}/${x}/${y}?session=${encodeURIComponent(token)}&key=${encodeURIComponent(key)}`,
    { signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS) },
  );
  if ((resp.status === 400 || resp.status === 401 || resp.status === 403) && retry) {
    session = null;
    await getSession(key, true);
    return fetchTile(key, z, x, y, false);
  }
  return resp;
}

export default async function handler(req) {
  if (req.method !== 'GET') return json(405, { error: 'method-not-allowed' });
  let url;
  try { url = new URL(req.url); } catch { return json(400, { error: 'bad-url' }); }

  if (!fromOwnSite(req)) return json(403, { error: 'forbidden' });
  const key = getKey();
  if (url.searchParams.get('status') === '1') {
    const q = await takeMonthly(false).catch(() => ({ used: memUsed, cap: monthlyCap() }));
    return json(200, { configured: Boolean(key), used: q.used, cap: q.cap, exhausted: q.used >= q.cap });
  }
  if (!key) return json(503, { error: 'missing-key' });

  try {
    if (url.searchParams.get('attr') === '1') {
      const z = intParam(url, 'z', MIN_ZOOM, MAX_ZOOM);
      const n = numParam(url, 'n', -85, 85);
      const s = numParam(url, 's', -85, 85);
      const e = numParam(url, 'e', -180, 180);
      const w = numParam(url, 'w', -180, 180);
      if (z === null || n === null || s === null || e === null || w === null || n <= s) {
        return json(400, { error: 'bad-params' });
      }
      const q = await takeMonthly();
      if (!q.allowed) return json(429, { error: 'monthly-quota', used: q.used, cap: q.cap });
      const token = await getSession(key);
      const qs = new URLSearchParams({ session: token, key, zoom: String(z), north: String(n), south: String(s), east: String(e), west: String(w) });
      const resp = await fetch(`${TILE_BASE}/tile/v1/viewport?${qs}`, { signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS) });
      if (!resp.ok) return json(502, { error: 'upstream', status: resp.status });
      const data = await resp.json();
      return json(200, { copyright: typeof data?.copyright === 'string' ? data.copyright.slice(0, 300) : '' });
    }

    const z = intParam(url, 'z', MIN_ZOOM, MAX_ZOOM);
    if (z === null) return json(400, { error: 'bad-zoom' });
    const max = 2 ** z - 1;
    const x = intParam(url, 'x', 0, max);
    const y = intParam(url, 'y', 0, max);
    if (x === null || y === null) return json(400, { error: 'bad-tile' });
    if (!underLimit()) return json(429, { error: 'rate-limited' }, { 'retry-after': '30' });
    const q = await takeMonthly();
    if (!q.allowed) return json(429, { error: 'monthly-quota', used: q.used, cap: q.cap });

    const resp = await fetchTile(key, z, x, y);
    if (!resp.ok) return json(502, { error: 'upstream', status: resp.status });
    const body = await resp.arrayBuffer();
    return new Response(body, {
      status: 200,
      headers: {
        'content-type': resp.headers.get('content-type') || 'image/png',
        // Live traffic: keep browser caching short even if upstream allows more.
        'cache-control': 'private, max-age=300',
      },
    });
  } catch (err) {
    console.warn('[mt-traffic-tile]', err?.message || err);
    return json(502, { error: 'upstream-failed' });
  }
}
