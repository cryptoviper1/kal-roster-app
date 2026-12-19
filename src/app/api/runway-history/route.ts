import { NextRequest, NextResponse } from 'next/server';

const debugStatuses: string[] = [];

interface RunwayEnd {
  ident: string;
  lat: number;
  lon: number;
  otherLat: number;
  otherLon: number;
  headingDeg: number;
}

interface OpenSkyFlight {
  icao24: string;
  firstSeen: number;
  lastSeen: number;
  estDepartureAirport?: string | null;
  estArrivalAirport?: string | null;
  callsign?: string | null;
}

interface OpenSkyTrackPoint {
  time: number;
  lat: number;
  lon: number;
  baroAltM: number | null;
  trueTrack: number | null;
  onGround: boolean;
}

interface RunwayHistoryEntry {
  airport: string;
  runways: string[];
  summaryKo: string;
  verified: boolean;
}

interface RunwayHistoryPayload {
  flightIdent: string;
  departure: RunwayHistoryEntry;
  arrival: RunwayHistoryEntry;
  sources: string[];
  fetchedAtUtc: number;
}

// ============================================================================
// 1. In-memory caches (reused across warm Vercel serverless invocations)
// ============================================================================
let cachedOAuthToken: { token: string; expiresAt: number } | null = null;
let cachedRunwaysByIcao: Map<string, RunwayEnd[]> | null = null;
let runwaysFetchPromise: Promise<Map<string, RunwayEnd[]>> | null = null;
const responseCache = new Map<string, { data: RunwayHistoryPayload; expiresAt: number }>();

const CACHE_TTL_MS = 30 * 60 * 1000; // 30 min
const OURAIRPORTS_RUNWAYS_CSV =
  'https://davidmegginson.github.io/ourairports-data/runways.csv';

// ============================================================================
// 2. Geometry & Runway Centerline Matching Helpers
// ============================================================================
function toRad(deg: number): number {
  return (deg * Math.PI) / 180;
}

function toDeg(rad: number): number {
  return (rad * 180) / Math.PI;
}

function computeBearingDeg(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const phi1 = toRad(lat1);
  const phi2 = toRad(lat2);
  const dLon = toRad(lon2 - lon1);
  const y = Math.sin(dLon) * Math.cos(phi2);
  const x =
    Math.cos(phi1) * Math.sin(phi2) -
    Math.sin(phi1) * Math.cos(phi2) * Math.cos(dLon);
  return (toDeg(Math.atan2(y, x)) + 360) % 360;
}

function angularDiffDeg(a: number, b: number): number {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
}

/** Local flat-earth projection in meters relative to (refLat, refLon) */
function toLocalMeters(
  lat: number,
  lon: number,
  refLat: number,
  refLon: number
): { x: number; y: number } {
  const mPerDegLat = 111_320;
  const mPerDegLon = 111_320 * Math.cos(toRad(refLat));
  return {
    x: (lon - refLon) * mPerDegLon,
    y: (lat - refLat) * mPerDegLat,
  };
}

/**
 * Match a set of low-altitude ADS-B track points near an airport to the exact runway end
 * using BOTH ground track heading and perpendicular distance to each runway's extended centerline.
 */
function matchRunwayFromTrack(
  points: OpenSkyTrackPoint[],
  runwayEnds: RunwayEnd[],
  mode: 'departure' | 'arrival'
): string | null {
  if (points.length === 0 || runwayEnds.length === 0) return null;

  // Airport reference centroid
  const refLat =
    runwayEnds.reduce((s, r) => s + r.lat, 0) / runwayEnds.length;
  const refLon =
    runwayEnds.reduce((s, r) => s + r.lon, 0) / runwayEnds.length;

  // Filter points within 18 km of airport & low altitude (< 1500m / ~5000ft)
  const nearPts = points.filter((p) => {
    const loc = toLocalMeters(p.lat, p.lon, refLat, refLon);
    const distM = Math.hypot(loc.x, loc.y);
    if (distM > 18_000) return false;
    if (p.baroAltM !== null && p.baroAltM > 1800) return false;
    return true;
  });

  if (nearPts.length === 0) return null;

  // Pick the closest 5 points to the runway (earliest for departure, latest for arrival)
  const sample =
    mode === 'departure'
      ? nearPts.slice(0, 6)
      : nearPts.slice(Math.max(0, nearPts.length - 6));

  // Estimate aircraft true track from points (prefer consecutive point vector if > 200m apart, else trueTrack)
  const tracks: number[] = [];
  for (let i = 0; i < sample.length - 1; i++) {
    const a = sample[i];
    const b = sample[i + 1];
    const p1 = toLocalMeters(a.lat, a.lon, refLat, refLon);
    const p2 = toLocalMeters(b.lat, b.lon, refLat, refLon);
    if (Math.hypot(p2.x - p1.x, p2.y - p1.y) >= 150) {
      tracks.push(computeBearingDeg(a.lat, a.lon, b.lat, b.lon));
    }
  }
  if (tracks.length === 0) {
    for (const p of sample) {
      if (p.trueTrack !== null && Number.isFinite(p.trueTrack)) {
        tracks.push(p.trueTrack);
      }
    }
  }
  if (tracks.length === 0) return null;

  // Circular mean of observed track headings
  let sinSum = 0;
  let cosSum = 0;
  for (const h of tracks) {
    sinSum += Math.sin(toRad(h));
    cosSum += Math.cos(toRad(h));
  }
  const avgTrackDeg = (toDeg(Math.atan2(sinSum, cosSum)) + 360) % 360;

  let bestIdent: string | null = null;
  let bestScore = Infinity;

  for (const rwy of runwayEnds) {
    const hdgDiff = angularDiffDeg(avgTrackDeg, rwy.headingDeg);
    if (hdgDiff > 30) continue;

    // Unit vector along runway direction (from threshold A -> opposite end B)
    const aLoc = toLocalMeters(rwy.lat, rwy.lon, refLat, refLon);
    const bLoc = toLocalMeters(rwy.otherLat, rwy.otherLon, refLat, refLon);
    const dx = bLoc.x - aLoc.x;
    const dy = bLoc.y - aLoc.y;
    const rwyLen = Math.hypot(dx, dy);
    if (rwyLen < 300) continue;
    const ux = dx / rwyLen;
    const uy = dy / rwyLen;

    // Average perpendicular distance to extended centerline + directional sanity check
    let crossSum = 0;
    let validCount = 0;
    for (const pt of sample) {
      const pLoc = toLocalMeters(pt.lat, pt.lon, refLat, refLon);
      const vx = pLoc.x - aLoc.x;
      const vy = pLoc.y - aLoc.y;
      const alongM = vx * ux + vy * uy;
      const crossM = Math.abs(vx * uy - vy * ux);

      // For departure: aircraft should be on runway or past threshold (alongM >= -800m)
      // For arrival: aircraft should be on final approaching threshold or on runway (alongM <= rwyLen + 800m)
      if (mode === 'departure' && alongM < -1200) continue;
      if (mode === 'arrival' && alongM > rwyLen + 1200) continue;

      crossSum += crossM;
      validCount++;
    }

    if (validCount === 0) continue;
    const meanCrossM = crossSum / validCount;
    if (meanCrossM > 450) continue;

    // Combined score: cross-track meters + heading penalty
    const score = meanCrossM + hdgDiff * 8;
    if (score < bestScore) {
      bestScore = score;
      bestIdent = rwy.ident;
    }
  }

  return bestIdent;
}

// ============================================================================
// 3. OurAirports Runway Threshold Loader (cached in memory)
// ============================================================================
function parseCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (ch === ',' && !inQuotes) {
      out.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out;
}

async function loadRunwayDatabase(): Promise<Map<string, RunwayEnd[]>> {
  if (cachedRunwaysByIcao) return cachedRunwaysByIcao;
  if (runwaysFetchPromise) return runwaysFetchPromise;

  runwaysFetchPromise = (async () => {
    const map = new Map<string, RunwayEnd[]>();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12_000);
    try {
      const res = await fetch(OURAIRPORTS_RUNWAYS_CSV, { signal: controller.signal });
      if (!res.ok) return map;
      const text = await res.text();
      const lines = text.split(/\r?\n/);
      // Header: id,airport_ref,airport_ident,length_ft,width_ft,surface,lighted,closed,le_ident,le_latitude_deg,le_longitude_deg,le_elevation_ft,le_heading_degT,le_displaced_threshold_ft,he_ident,he_latitude_deg,he_longitude_deg,he_elevation_ft,he_heading_degT,...
      for (let i = 1; i < lines.length; i++) {
        const ln = lines[i];
        if (!ln) continue;
        const cols = parseCsvLine(ln);
        if (cols.length < 19) continue;
        const closed = cols[7];
        if (closed === '1') continue;
        const icao = cols[2]?.trim().toUpperCase();
        if (!icao || icao.length !== 4) continue;
        const leIdent = cols[8]?.trim().toUpperCase();
        const leLat = parseFloat(cols[9]);
        const leLon = parseFloat(cols[10]);
        const leHdg = parseFloat(cols[12]);
        const heIdent = cols[14]?.trim().toUpperCase();
        const heLat = parseFloat(cols[15]);
        const heLon = parseFloat(cols[16]);
        const heHdg = parseFloat(cols[18]);

        if (
          !Number.isFinite(leLat) ||
          !Number.isFinite(leLon) ||
          !Number.isFinite(heLat) ||
          !Number.isFinite(heLon)
        ) {
          continue;
        }

        const list = map.get(icao) ?? [];
        if (leIdent) {
          list.push({
            ident: leIdent,
            lat: leLat,
            lon: leLon,
            otherLat: heLat,
            otherLon: heLon,
            headingDeg: Number.isFinite(leHdg)
              ? leHdg
              : computeBearingDeg(leLat, leLon, heLat, heLon),
          });
        }
        if (heIdent) {
          list.push({
            ident: heIdent,
            lat: heLat,
            lon: heLon,
            otherLat: leLat,
            otherLon: leLon,
            headingDeg: Number.isFinite(heHdg)
              ? heHdg
              : computeBearingDeg(heLat, heLon, leLat, leLon),
          });
        }
        map.set(icao, list);
      }
      cachedRunwaysByIcao = map;
      return map;
    } catch {
      return map;
    } finally {
      clearTimeout(timer);
      runwaysFetchPromise = null;
    }
  })();

  return runwaysFetchPromise;
}

// ============================================================================
// 4. OpenSky Network API Client (OAuth2 if configured, else anonymous)
// ============================================================================
async function getOpenSkyAuthHeader(): Promise<Record<string, string>> {
  const clientId = process.env.OPENSKY_CLIENT_ID;
  const clientSecret = process.env.OPENSKY_CLIENT_SECRET;
  if (!clientId || !clientSecret) return {};

  const now = Date.now();
  if (cachedOAuthToken && cachedOAuthToken.expiresAt > now + 60_000) {
    return { Authorization: `Bearer ${cachedOAuthToken.token}` };
  }

  try {
    const body = new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: clientId,
      client_secret: clientSecret,
    });
    const res = await fetch(
      'https://auth.opensky-network.org/auth/realms/opensky-network/protocol/openid-connect/token',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
      }
    );
    if (!res.ok) { debugStatuses.push(`token ${res.status}`); return {}; }
    const data = (await res.json()) as { access_token?: string; expires_in?: number };
    if (data.access_token) {
      cachedOAuthToken = {
        token: data.access_token,
        expiresAt: now + (data.expires_in ?? 1800) * 1000,
      };
      return { Authorization: `Bearer ${data.access_token}` };
    }
  } catch (e) {
    debugStatuses.push(`token err ${(e as Error)?.name ?? 'unknown'}`);
    // Fallback to anonymous
  }
  return {};
}

function normalizeCallsign(cs: string): string {
  const clean = cs.trim().toUpperCase().replace(/\s+/g, '');
  // Normalize KAL071 -> KAL71 so leading-zero mismatches never drop flights
  return clean.replace(/^([A-Z]{3})0+(\d+)/, '$1$2');
}

async function fetchOpenSkyJson<T>(
  url: string,
  headers: Record<string, string>,
  timeoutMs = 10_000
): Promise<{ ok: boolean; status: number; data?: T }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { headers, signal: controller.signal });
    if (!res.ok) {
      console.error(`[runway-history] OpenSky ${res.status} for ${url.split('?')[0]}`);
      debugStatuses.push(`${url.split('?')[0].split('/').slice(-2).join('/')} ${res.status}`);
      return { ok: false, status: res.status };
    }
    const data = (await res.json()) as T;
    debugStatuses.push(`${url.split('?')[0].split('/').slice(-2).join('/')} ok ${Array.isArray(data) ? data.length : 'obj'}`);
    return { ok: true, status: res.status, data };
  } catch (e) {
    debugStatuses.push(`${url.split('?')[0].split('/').slice(-2).join('/')} err ${(e as Error)?.name ?? 'unknown'}`);
    return { ok: false, status: 0 };
  } finally {
    clearTimeout(timer);
  }
}

async function analyzeAirportRunways(
  airportIcao: string,
  targetCallsignNorm: string,
  mode: 'departure' | 'arrival',
  beginSec: number,
  endSec: number,
  headers: Record<string, string>,
  runwayEnds: RunwayEnd[]
): Promise<{ entry: RunwayHistoryEntry; rateLimited: boolean }> {
  const endpoint = mode === 'departure' ? 'departure' : 'arrival';
  // OpenSky /flights/departure & /arrival reject intervals larger than two days,
  // so split the 7-day window into <=2-day chunks and merge the results.
  const chunkSec = 2 * 24 * 3600 - 60;
  const chunks: Array<{ begin: number; end: number }> = [];
  for (let b = beginSec; b < endSec; b += chunkSec) {
    chunks.push({ begin: b, end: Math.min(b + chunkSec, endSec) });
  }
  const chunkResults = await Promise.all(
    chunks.map(({ begin, end }) =>
      fetchOpenSkyJson<OpenSkyFlight[]>(
        `https://opensky-network.org/api/flights/${endpoint}?airport=${encodeURIComponent(airportIcao)}&begin=${begin}&end=${end}`,
        headers,
        12_000
      )
    )
  );
  const listRes: { ok: boolean; status: number; data?: OpenSkyFlight[] } = {
    ok: chunkResults.some((r) => r.ok || r.status === 404),
    status: chunkResults.find((r) => r.status === 429)?.status ?? 200,
    data: chunkResults.flatMap((r) => (r.ok && Array.isArray(r.data) ? r.data : [])),
  };

  if (listRes.status === 429) {
    return {
      rateLimited: true,
      entry: {
        airport: airportIcao,
        runways: [],
        summaryKo: 'OpenSky 요청 한도 초과 (잠시 후 재시도)',
        verified: false,
      },
    };
  }

  if (!listRes.ok || !Array.isArray(listRes.data)) {
    return {
      rateLimited: false,
      entry: {
        airport: airportIcao,
        runways: [],
        summaryKo: '최근 7일 OpenSky 기록 없음',
        verified: false,
      },
    };
  }

  const matchedFlights = listRes.data
    .filter((f) => f.callsign && normalizeCallsign(f.callsign) === targetCallsignNorm)
    .sort((a, b) => b.lastSeen - a.lastSeen)
    .slice(0, 7);

  if (matchedFlights.length === 0) {
    return {
      rateLimited: false,
      entry: {
        airport: airportIcao,
        runways: [],
        summaryKo: '최근 7일 해당 편명 기록 없음',
        verified: false,
      },
    };
  }

  if (runwayEnds.length === 0) {
    return {
      rateLimited: false,
      entry: {
        airport: airportIcao,
        runways: [],
        summaryKo: `최근 7일 ${matchedFlights.length}편 확인 (활주로 좌표 없음)`,
        verified: false,
      },
    };
  }

  const counts = new Map<string, number>();
  let matchedTrackCount = 0;

  // Fetch tracks for up to 6 recent flights concurrently
  const trackTargets = matchedFlights.slice(0, 6);
  const trackResults = await Promise.all(
    trackTargets.map(async (flt) => {
      const refTime =
        mode === 'departure'
          ? Math.min(flt.lastSeen, flt.firstSeen + 180)
          : Math.max(flt.firstSeen, flt.lastSeen - 180);
      const trackUrl = `https://opensky-network.org/api/tracks/all?icao24=${encodeURIComponent(flt.icao24)}&time=${refTime}`;
      const tr = await fetchOpenSkyJson<{
        path?: Array<[number, number | null, number | null, number | null, number | null, boolean]>;
      }>(trackUrl, headers, 9_000);
      if (!tr.ok || !Array.isArray(tr.data?.path)) return null;
      const pts: OpenSkyTrackPoint[] = tr.data.path
        .filter((p) => typeof p[1] === 'number' && typeof p[2] === 'number')
        .map((p) => ({
          time: p[0],
          lat: p[1] as number,
          lon: p[2] as number,
          baroAltM: typeof p[3] === 'number' ? p[3] : null,
          trueTrack: typeof p[4] === 'number' ? p[4] : null,
          onGround: Boolean(p[5]),
        }));
      return matchRunwayFromTrack(pts, runwayEnds, mode);
    })
  );

  for (const rwy of trackResults) {
    if (rwy) {
      counts.set(rwy, (counts.get(rwy) ?? 0) + 1);
      matchedTrackCount++;
    }
  }

  if (matchedTrackCount === 0) {
    return {
      rateLimited: false,
      entry: {
        airport: airportIcao,
        runways: [],
        summaryKo: `최근 7일 ${matchedFlights.length}편 확인 (저고도 항적 미수신)`,
        verified: false,
      },
    };
  }

  const sorted = Array.from(counts.entries()).sort((a, b) => b[1] - a[1]);
  const runways = sorted.slice(0, 3).map(([id]) => id);
  const countStr = sorted
    .slice(0, 3)
    .map(([id, cnt]) => `${id}(${cnt}회)`)
    .join(' · ');

  return {
    rateLimited: false,
    entry: {
      airport: airportIcao,
      runways,
      summaryKo: `${countStr} / 최근 7일 ${matchedTrackCount}편`,
      verified: true,
    },
  };
}

// ============================================================================
// 5. Route Handler: GET /api/runway-history?callsign=KAL914&dep=LEMD&dest=RKSI
// ============================================================================
export async function GET(req: NextRequest) {
  const requiredCode = process.env.APP_ACCESS_CODE;
  if (requiredCode) {
    const provided = req.headers.get('x-access-code');
    if (provided !== requiredCode) {
      return NextResponse.json({ error: 'Invalid access code' }, { status: 401 });
    }
  }

  const { searchParams } = new URL(req.url);
  const callsignRaw = (searchParams.get('callsign') || '').trim().toUpperCase();
  const dep = (searchParams.get('dep') || '').trim().toUpperCase();
  const dest = (searchParams.get('dest') || '').trim().toUpperCase();

  if (!callsignRaw || !/^[A-Z]{4}$/.test(dep) || !/^[A-Z]{4}$/.test(dest)) {
    return NextResponse.json(
      { error: 'Missing or invalid callsign/dep/dest parameters' },
      { status: 400 }
    );
  }

  const cacheKey = `${normalizeCallsign(callsignRaw)}::${dep}::${dest}`;
  const cached = responseCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return NextResponse.json(cached.data);
  }

  const iataAlias = callsignRaw.replace(/^KAL0*/, 'KE');
  const flightIdent = iataAlias !== callsignRaw ? `${callsignRaw} / ${iataAlias}` : callsignRaw;
  const targetNorm = normalizeCallsign(callsignRaw);

  // 7-day lookback; analyzeAirportRunways splits it into <=2-day OpenSky chunks
  const endSec = Math.floor(Date.now() / 1000);
  const beginSec = endSec - Math.floor(6.95 * 24 * 3600);

  const [authHeaders, runwayDb] = await Promise.all([
    getOpenSkyAuthHeader(),
    loadRunwayDatabase(),
  ]);

  const [depRes, arrRes] = await Promise.all([
    analyzeAirportRunways(
      dep,
      targetNorm,
      'departure',
      beginSec,
      endSec,
      authHeaders,
      runwayDb.get(dep) ?? []
    ),
    analyzeAirportRunways(
      dest,
      targetNorm,
      'arrival',
      beginSec,
      endSec,
      authHeaders,
      runwayDb.get(dest) ?? []
    ),
  ]);

  const payload: RunwayHistoryPayload = {
    flightIdent,
    departure: depRes.entry,
    arrival: arrRes.entry,
    sources: ['opensky-network.org'],
    ...(searchParams.get('debug') === '1' ? { debug: debugStatuses.splice(0) } : {}),
    fetchedAtUtc: Date.now(),
  };

  // Cache only if not rate-limited
  if (!depRes.rateLimited && !arrRes.rateLimited) {
    responseCache.set(cacheKey, {
      data: payload,
      expiresAt: Date.now() + CACHE_TTL_MS,
    });
  }

  return NextResponse.json(payload);
}
