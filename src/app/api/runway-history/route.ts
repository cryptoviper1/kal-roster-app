import { NextRequest, NextResponse } from 'next/server';

interface RunwayEnd {
  ident: string;
  lat: number;
  lon: number;
  otherLat: number;
  otherLon: number;
  headingDeg: number;
}

interface AeroApiFlight {
  fa_flight_id: string;
  ident?: string;
  origin?: { code_icao?: string | null; code?: string | null } | null;
  destination?: { code_icao?: string | null; code?: string | null } | null;
  actual_off?: string | null;
  actual_on?: string | null;
  actual_runway_off?: string | null;
  actual_runway_on?: string | null;
  cancelled?: boolean;
}

interface AeroApiPosition {
  altitude?: number | null; // FlightAware returns altitude in hundreds of feet (FL)
  groundspeed?: number | null;
  heading?: number | null;
  latitude: number;
  longitude: number;
  timestamp: string;
}

interface TrackPoint {
  lat: number;
  lon: number;
  altFt: number | null;
  headingDeg: number | null;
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
// 1. In-memory caches & monthly quota guard (70 lookups/month -> safely within $5/mo credit)
// ============================================================================
const MAX_FLIGHTS_TO_ANALYZE = 5;
const MONTHLY_QUERY_LIMIT = 70;
const CACHE_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours
const AEROAPI_BASE = 'https://aeroapi.flightaware.com/aeroapi';
const OURAIRPORTS_RUNWAYS_CSV =
  'https://davidmegginson.github.io/ourairports-data/runways.csv';

let cachedRunwaysByIcao: Map<string, RunwayEnd[]> | null = null;
let runwaysFetchPromise: Promise<Map<string, RunwayEnd[]>> | null = null;
const responseCache = new Map<string, { data: RunwayHistoryPayload; expiresAt: number }>();

let monthlyCounter = { monthKey: '', count: 0 };

function getCurrentMonthKey(): string {
  const now = new Date();
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
}

function checkAndIncrementMonthlyQuota(): { allowed: boolean; used: number; limit: number } {
  const key = getCurrentMonthKey();
  if (monthlyCounter.monthKey !== key) {
    monthlyCounter = { monthKey: key, count: 0 };
  }
  if (monthlyCounter.count >= MONTHLY_QUERY_LIMIT) {
    return { allowed: false, used: monthlyCounter.count, limit: MONTHLY_QUERY_LIMIT };
  }
  monthlyCounter.count += 1;
  return { allowed: true, used: monthlyCounter.count, limit: MONTHLY_QUERY_LIMIT };
}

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

function normalizeRunwayIdent(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const clean = raw.trim().toUpperCase().replace(/^RWY\s*/i, '');
  const m = clean.match(/^(\d{1,2})([LRC]?)$/);
  if (!m) return null;
  return m[1].padStart(2, '0') + m[2];
}

function matchRunwayFromTrack(
  points: TrackPoint[],
  runwayEnds: RunwayEnd[],
  mode: 'departure' | 'arrival'
): string | null {
  if (points.length === 0 || runwayEnds.length === 0) return null;

  const refLat = runwayEnds.reduce((s, r) => s + r.lat, 0) / runwayEnds.length;
  const refLon = runwayEnds.reduce((s, r) => s + r.lon, 0) / runwayEnds.length;

  // Filter low-altitude points within 18 km of the airport (< 6,000 ft)
  const nearPts = points.filter((p) => {
    const loc = toLocalMeters(p.lat, p.lon, refLat, refLon);
    if (Math.hypot(loc.x, loc.y) > 18_000) return false;
    if (p.altFt !== null && p.altFt > 6000) return false;
    return true;
  });

  if (nearPts.length === 0) return null;

  const sample =
    mode === 'departure'
      ? nearPts.slice(0, 6)
      : nearPts.slice(Math.max(0, nearPts.length - 6));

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
      if (p.headingDeg !== null && Number.isFinite(p.headingDeg)) {
        tracks.push(p.headingDeg);
      }
    }
  }
  if (tracks.length === 0) return null;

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

    const aLoc = toLocalMeters(rwy.lat, rwy.lon, refLat, refLon);
    const bLoc = toLocalMeters(rwy.otherLat, rwy.otherLon, refLat, refLon);
    const dx = bLoc.x - aLoc.x;
    const dy = bLoc.y - aLoc.y;
    const rwyLen = Math.hypot(dx, dy);
    if (rwyLen < 300) continue;
    const ux = dx / rwyLen;
    const uy = dy / rwyLen;

    let crossSum = 0;
    let validCount = 0;
    for (const pt of sample) {
      const pLoc = toLocalMeters(pt.lat, pt.lon, refLat, refLon);
      const vx = pLoc.x - aLoc.x;
      const vy = pLoc.y - aLoc.y;
      const alongM = vx * ux + vy * uy;
      const crossM = Math.abs(vx * uy - vy * ux);

      if (mode === 'departure' && alongM < -1200) continue;
      if (mode === 'arrival' && alongM > rwyLen + 1200) continue;

      crossSum += crossM;
      validCount++;
    }

    if (validCount === 0) continue;
    const meanCrossM = crossSum / validCount;
    if (meanCrossM > 450) continue;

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
      for (let i = 1; i < lines.length; i++) {
        const ln = lines[i];
        if (!ln) continue;
        const cols = parseCsvLine(ln);
        if (cols.length < 19) continue;
        if (cols[7] === '1') continue; // closed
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
// 4. FlightAware AeroAPI v4 Helpers
// ============================================================================
async function fetchAeroApiJson<T>(
  path: string,
  apiKey: string,
  timeoutMs = 10_000
): Promise<{ ok: boolean; status: number; data?: T }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
<<<<<<< HEAD
    const res = await fetch(`${AEROAPI_BASE}${path}`, {
      headers: {
        'x-apikey': apiKey,
        Accept: 'application/json',
      },
      signal: controller.signal,
    });
    if (!res.ok) return { ok: false, status: res.status };
=======
    const res = await fetch(url, { headers, signal: controller.signal });
    if (!res.ok) {
      console.error(`[runway-history] OpenSky ${res.status} for ${url.split('?')[0]}`);
      return { ok: false, status: res.status };
    }
>>>>>>> d4875658124eebd71ac9ce34536b9a18588e0dea
    const data = (await res.json()) as T;
    return { ok: true, status: res.status, data };
  } catch {
    return { ok: false, status: 0 };
  } finally {
    clearTimeout(timer);
  }
}

function summarizeRunwayCounts(
  airportIcao: string,
<<<<<<< HEAD
  counts: Map<string, number>,
  totalSampled: number
): RunwayHistoryEntry {
  const matched = Array.from(counts.values()).reduce((s, n) => s + n, 0);
  if (matched === 0) {
=======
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
>>>>>>> d4875658124eebd71ac9ce34536b9a18588e0dea
    return {
      airport: airportIcao,
      runways: [],
      summaryKo:
        totalSampled > 0
          ? `최근 ${totalSampled}편 확인 (활주로 미식별)`
          : '최근 5편 기록 없음',
      verified: false,
    };
  }
  const sorted = Array.from(counts.entries()).sort((a, b) => b[1] - a[1]);
  const runways = sorted.slice(0, 3).map(([id]) => id);
  const countStr = sorted
    .slice(0, 3)
    .map(([id, cnt]) => `${id}(${cnt}회)`)
    .join(' · ');
  return {
    airport: airportIcao,
    runways,
    summaryKo: `${countStr} / 최근 ${matched}편`,
    verified: true,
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

  const iataAlias = callsignRaw.replace(/^KAL0*/, 'KE');
  const flightIdent = iataAlias !== callsignRaw ? `${callsignRaw} / ${iataAlias}` : callsignRaw;
  const cacheKey = `${callsignRaw}::${dep}::${dest}`;

  // Return 12-hour cached result without consuming monthly quota
  const cached = responseCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return NextResponse.json(cached.data);
  }

  const apiKey = process.env.FLIGHTAWARE_API_KEY;
  if (!apiKey) {
    return NextResponse.json({
      flightIdent,
      departure: {
        airport: dep,
        runways: [],
        summaryKo: 'FLIGHTAWARE_API_KEY 미설정',
        verified: false,
      },
      arrival: {
        airport: dest,
        runways: [],
        summaryKo: 'FLIGHTAWARE_API_KEY 미설정',
        verified: false,
      },
      sources: ['flightaware.com'],
      fetchedAtUtc: Date.now(),
    } satisfies RunwayHistoryPayload);
  }

<<<<<<< HEAD
  // Monthly 70-query hard guard (keeps Personal tier safely inside $5/month free credit)
  const quota = checkAndIncrementMonthlyQuota();
  if (!quota.allowed) {
    return NextResponse.json({
      flightIdent,
      departure: {
        airport: dep,
        runways: [],
        summaryKo: `월 조회 한도(${quota.limit}회) 도달`,
        verified: false,
      },
      arrival: {
        airport: dest,
        runways: [],
        summaryKo: `월 조회 한도(${quota.limit}회) 도달`,
        verified: false,
      },
      sources: ['flightaware.com'],
      fetchedAtUtc: Date.now(),
    } satisfies RunwayHistoryPayload);
  }
=======
  // 7-day lookback; analyzeAirportRunways splits it into <=2-day OpenSky chunks
  const endSec = Math.floor(Date.now() / 1000);
  const beginSec = endSec - Math.floor(6.95 * 24 * 3600);
>>>>>>> d4875658124eebd71ac9ce34536b9a18588e0dea

  // 1) Fetch recent flights for this callsign (1 AeroAPI call = $0.005)
  const [flightsRes, runwayDb] = await Promise.all([
    fetchAeroApiJson<{ flights?: AeroApiFlight[] }>(
      `/flights/${encodeURIComponent(callsignRaw)}?max_pages=1`,
      apiKey,
      12_000
    ),
    loadRunwayDatabase(),
  ]);

  if (!flightsRes.ok || !Array.isArray(flightsRes.data?.flights)) {
    const errMsg =
      flightsRes.status === 429
        ? 'FlightAware 분당 한도 초과 (잠시 후 재시도)'
        : flightsRes.status === 401 || flightsRes.status === 403
          ? 'FlightAware API 키 확인 필요'
          : 'FlightAware 기록 조회 실패';
    return NextResponse.json({
      flightIdent,
      departure: { airport: dep, runways: [], summaryKo: errMsg, verified: false },
      arrival: { airport: dest, runways: [], summaryKo: errMsg, verified: false },
      sources: ['flightaware.com'],
      fetchedAtUtc: Date.now(),
    } satisfies RunwayHistoryPayload);
  }

  // Filter completed (or airborne) flights matching DEP -> DEST, latest 5 flights
  const recentFlights = flightsRes.data.flights
    .filter((f) => {
      if (f.cancelled) return false;
      if (!f.actual_off && !f.actual_on) return false;
      const orig = (f.origin?.code_icao || f.origin?.code || '').toUpperCase();
      const dst = (f.destination?.code_icao || f.destination?.code || '').toUpperCase();
      return orig === dep && dst === dest;
    })
    .slice(0, MAX_FLIGHTS_TO_ANALYZE);

  const depRunwayEnds = runwayDb.get(dep) ?? [];
  const arrRunwayEnds = runwayDb.get(dest) ?? [];
  const depCounts = new Map<string, number>();
  const arrCounts = new Map<string, number>();

  // 2) For each of the latest 5 flights: use actual_runway_off/on if provided, else fetch /track ($0.012 each)
  // Run with concurrency = 2 to stay well under Personal tier 10 req/min rate limit
  const queue = [...recentFlights];
  const worker = async () => {
    while (queue.length > 0) {
      const flt = queue.shift();
      if (!flt) break;

      let depRwy = normalizeRunwayIdent(flt.actual_runway_off);
      let arrRwy = normalizeRunwayIdent(flt.actual_runway_on);

      const needDepTrack = !depRwy && Boolean(flt.actual_off) && depRunwayEnds.length > 0;
      const needArrTrack = !arrRwy && Boolean(flt.actual_on) && arrRunwayEnds.length > 0;

      if ((needDepTrack || needArrTrack) && flt.fa_flight_id) {
        const trackRes = await fetchAeroApiJson<{ positions?: AeroApiPosition[] }>(
          `/flights/${encodeURIComponent(flt.fa_flight_id)}/track`,
          apiKey,
          10_000
        );
        if (trackRes.ok && Array.isArray(trackRes.data?.positions)) {
          const pts: TrackPoint[] = trackRes.data.positions
            .filter(
              (p) => typeof p.latitude === 'number' && typeof p.longitude === 'number'
            )
            .map((p) => ({
              lat: p.latitude,
              lon: p.longitude,
              // AeroAPI altitude is in hundreds of feet (e.g. 12 = 1,200 ft)
              altFt: typeof p.altitude === 'number' ? p.altitude * 100 : null,
              headingDeg: typeof p.heading === 'number' ? p.heading : null,
            }));

          if (needDepTrack) {
            depRwy = matchRunwayFromTrack(pts, depRunwayEnds, 'departure');
          }
          if (needArrTrack) {
            arrRwy = matchRunwayFromTrack(pts, arrRunwayEnds, 'arrival');
          }
        }
      }

      if (depRwy) depCounts.set(depRwy, (depCounts.get(depRwy) ?? 0) + 1);
      if (arrRwy) arrCounts.set(arrRwy, (arrCounts.get(arrRwy) ?? 0) + 1);
    }
  };

  await Promise.all([worker(), worker()]);

  const payload: RunwayHistoryPayload = {
    flightIdent,
    departure: summarizeRunwayCounts(dep, depCounts, recentFlights.length),
    arrival: summarizeRunwayCounts(dest, arrCounts, recentFlights.length),
    sources: ['flightaware.com'],
    fetchedAtUtc: Date.now(),
  };

  responseCache.set(cacheKey, {
    data: payload,
    expiresAt: Date.now() + CACHE_TTL_MS,
  });

  return NextResponse.json(payload);
}
