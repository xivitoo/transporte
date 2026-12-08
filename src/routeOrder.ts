import type { Route, Stop, TransitMode } from './types';

export interface OrderedDirection {
  index: number;
  label: string;
  subtitle: string;
  stops: Stop[];
  alongMeters: number[];
  polyline: [number, number][];
  hasShape: boolean;
}

interface ProjectionResult {
  distMeters: number;
  alongMeters: number;
  segIndex: number;
  segT: number;
  point: [number, number];
}

export interface RouteTripEstimate {
  intermediateStops: number;
  hops: number;
  distanceMeters: number;
  estimatedMinutes: number;
}

function haversineMeters(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371000;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function projectStopOntoPolyline(stop: Stop, points: [number, number][]): ProjectionResult {
  if (points.length === 0) {
    return { distMeters: Infinity, alongMeters: 0, segIndex: 0, segT: 0, point: [stop.lat, stop.lon] };
  }
  const ky = 111320;
  const kx = 111320 * Math.cos((stop.lat * Math.PI) / 180);
  const px = stop.lon * kx;
  const py = stop.lat * ky;

  if (points.length === 1) {
    const dx = px - points[0][1] * kx;
    const dy = py - points[0][0] * ky;
    return {
      distMeters: Math.hypot(dx, dy),
      alongMeters: 0,
      segIndex: 0,
      segT: 0,
      point: points[0],
    };
  }

  let bestDist = Infinity;
  let bestAlong = 0;
  let bestSegIdx = 0;
  let bestSegT = 0;
  let bestPoint: [number, number] = points[0];
  let accMeters = 0;

  for (let i = 0; i < points.length - 1; i++) {
    const ax = points[i][1] * kx;
    const ay = points[i][0] * ky;
    const bx = points[i + 1][1] * kx;
    const by = points[i + 1][0] * ky;
    const dx = bx - ax;
    const dy = by - ay;
    const lenSq = dx * dx + dy * dy;
    const segLen = Math.sqrt(lenSq);

    const t = lenSq > 0 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq)) : 0;
    const projX = ax + t * dx;
    const projY = ay + t * dy;
    const dist = Math.hypot(px - projX, py - projY);

    if (dist < bestDist) {
      bestDist = dist;
      bestAlong = accMeters + t * segLen;
      bestSegIdx = i;
      bestSegT = t;
      bestPoint = [
        points[i][0] + t * (points[i + 1][0] - points[i][0]),
        points[i][1] + t * (points[i + 1][1] - points[i][1]),
      ];
    }
    accMeters += segLen;
  }

  return {
    distMeters: bestDist,
    alongMeters: bestAlong,
    segIndex: bestSegIdx,
    segT: bestSegT,
    point: bestPoint,
  };
}

function orderStopsSpatially(route: Route, stops: Stop[]): { stops: Stop[]; alongMeters: number[]; polyline: [number, number][] } {
  if (stops.length <= 1) {
    return {
      stops: stops.slice(),
      alongMeters: stops.map(() => 0),
      polyline: stops.map((s) => [s.lat, s.lon]),
    };
  }

  let sumLat = 0;
  let sumLon = 0;
  for (const s of stops) {
    sumLat += s.lat;
    sumLon += s.lon;
  }
  const cLat = sumLat / stops.length;
  const cLon = sumLon / stops.length;

  let endA = stops[0];
  let maxDistA = -1;
  for (const s of stops) {
    const d = haversineMeters(cLat, cLon, s.lat, s.lon);
    if (d > maxDistA) {
      maxDistA = d;
      endA = s;
    }
  }

  let endB = stops[0];
  let maxDistB = -1;
  for (const s of stops) {
    const d = haversineMeters(endA.lat, endA.lon, s.lat, s.lon);
    if (d > maxDistB) {
      maxDistB = d;
      endB = s;
    }
  }

  const granadaLat = 37.1773;
  const granadaLon = -3.5986;
  const startsFromGranada = route.name.toLowerCase().trim().startsWith('granada');
  let startStop = endA;
  if (startsFromGranada) {
    const dA = haversineMeters(granadaLat, granadaLon, endA.lat, endA.lon);
    const dB = haversineMeters(granadaLat, granadaLon, endB.lat, endB.lon);
    startStop = dA <= dB ? endA : endB;
  } else {
    startStop = endA.lat >= endB.lat ? endA : endB;
  }

  const remaining = new Set(stops);
  const ordered: Stop[] = [startStop];
  remaining.delete(startStop);

  while (remaining.size > 0) {
    const current = ordered[ordered.length - 1];
    let nearest: Stop | null = null;
    let bestD = Infinity;
    for (const candidate of remaining) {
      const d = haversineMeters(current.lat, current.lon, candidate.lat, candidate.lon);
      if (d < bestD) {
        bestD = d;
        nearest = candidate;
      }
    }
    if (!nearest) break;
    ordered.push(nearest);
    remaining.delete(nearest);
  }

  const alongMeters: number[] = [0];
  let acc = 0;
  for (let i = 1; i < ordered.length; i++) {
    acc += haversineMeters(ordered[i - 1].lat, ordered[i - 1].lon, ordered[i].lat, ordered[i].lon);
    alongMeters.push(acc);
  }

  return {
    stops: ordered,
    alongMeters,
    polyline: ordered.map((s) => [s.lat, s.lon] as [number, number]),
  };
}

export function extractPolylineSegment(
  points: [number, number][],
  startStop: Stop,
  endStop: Stop
): [number, number][] {
  if (points.length < 2) {
    return [
      [startStop.lat, startStop.lon],
      [endStop.lat, endStop.lon],
    ];
  }
  const pA = projectStopOntoPolyline(startStop, points);
  const pB = projectStopOntoPolyline(endStop, points);

  const forward = pA.alongMeters <= pB.alongMeters;
  const from = forward ? pA : pB;
  const to = forward ? pB : pA;

  const seg: [number, number][] = [from.point];
  for (let i = from.segIndex + 1; i <= to.segIndex; i++) {
    seg.push(points[i]);
  }
  seg.push(to.point);

  return forward ? seg : seg.reverse();
}

export function estimateRouteTrip(
  mode: TransitMode,
  alongMetersA: number,
  alongMetersB: number,
  idxA: number,
  idxB: number,
  hasRealShape: boolean,
  stopA?: Stop,
  stopB?: Stop
): RouteTripEstimate {
  const hops = Math.abs(idxB - idxA);
  const intermediateStops = Math.max(0, hops - 1);
  let rawDistMeters = Math.abs(alongMetersB - alongMetersA);
  if (rawDistMeters < 10 && hops > 0 && stopA && stopB) {
    rawDistMeters = haversineMeters(stopA.lat, stopA.lon, stopB.lat, stopB.lon);
  }

  const distanceMeters = Math.round(hasRealShape ? rawDistMeters : rawDistMeters * 1.18);
  const cruiseSpeedKmh = mode === 'metro' ? 28 : mode === 'urbano' ? 22 : 32;
  const dwellSecPerStop = mode === 'metro' ? 25 : mode === 'urbano' ? 20 : 18;

  const travelMinutesRaw = (distanceMeters / 1000 / cruiseSpeedKmh) * 60 + (hops * dwellSecPerStop) / 60;
  const estimatedMinutes = hops === 0 ? 0 : Math.max(1, Math.round(travelMinutesRaw));

  return {
    intermediateStops,
    hops,
    distanceMeters,
    estimatedMinutes,
  };
}

export function buildOrderedDirections(route: Route, allStops: Stop[]): OrderedDirection[] {
  const routeStops = allStops.filter(
    (s) => s.mode === route.mode && s.lines.includes(route.id)
  );

  if (routeStops.length === 0 || route.shapes.length === 0) {
    const spatial = orderStopsSpatially(route, routeStops);
    const subtitle =
      spatial.stops.length >= 2
        ? `${spatial.stops[0].name} → ${spatial.stops[spatial.stops.length - 1].name}`
        : '';
    return [
      {
        index: 0,
        label: 'Recorrido',
        subtitle,
        stops: spatial.stops,
        alongMeters: spatial.alongMeters,
        polyline: spatial.polyline,
        hasShape: false,
      },
    ];
  }

  const shapes = route.shapes.slice(0, 2);

  if (shapes.length === 1) {
    const projected = routeStops
      .map((stop) => ({ stop, ...projectStopOntoPolyline(stop, shapes[0].points) }))
      .sort((a, b) => a.alongMeters - b.alongMeters);

    const ordered = projected.map((entry) => entry.stop);
    const alongMeters = projected.map((entry) => entry.alongMeters);
    const subtitle =
      ordered.length >= 2 ? `${ordered[0].name} → ${ordered[ordered.length - 1].name}` : '';
    return [
      {
        index: 0,
        label: 'Recorrido',
        subtitle,
        stops: ordered,
        alongMeters,
        polyline: shapes[0].points,
        hasShape: true,
      },
    ];
  }

  // Dos sentidos (Ida / Vuelta): proyectar cada parada sobre ambos trazados
  const projectionsByStop = routeStops.map((stop) => ({
    stop,
    p0: projectStopOntoPolyline(stop, shapes[0].points),
    p1: projectStopOntoPolyline(stop, shapes[1].points),
  }));

  const dir0Entries: Array<{ stop: Stop; along: number }> = [];
  const dir1Entries: Array<{ stop: Stop; along: number }> = [];

  for (const item of projectionsByStop) {
    const { stop, p0, p1 } = item;
    const in0 = p0.distMeters <= 80 || p0.distMeters <= p1.distMeters * 1.15;
    const in1 = p1.distMeters <= 80 || p1.distMeters <= p0.distMeters * 1.15;

    if (in0) dir0Entries.push({ stop, along: p0.alongMeters });
    if (in1) dir1Entries.push({ stop, along: p1.alongMeters });
  }

  dir0Entries.sort((a, b) => a.along - b.along);
  dir1Entries.sort((a, b) => a.along - b.along);

  const entries0 =
    dir0Entries.length > 0
      ? dir0Entries
      : projectionsByStop
          .slice()
          .sort((a, b) => a.p0.alongMeters - b.p0.alongMeters)
          .map((e) => ({ stop: e.stop, along: e.p0.alongMeters }));

  const entries1 =
    dir1Entries.length > 0
      ? dir1Entries
      : projectionsByStop
          .slice()
          .sort((a, b) => a.p1.alongMeters - b.p1.alongMeters)
          .map((e) => ({ stop: e.stop, along: e.p1.alongMeters }));

  const list0 = entries0.map((e) => e.stop);
  const list1 = entries1.map((e) => e.stop);

  return [
    {
      index: 0,
      label: 'Ida',
      subtitle: list0.length >= 2 ? `${list0[0].name} → ${list0[list0.length - 1].name}` : '',
      stops: list0,
      alongMeters: entries0.map((e) => e.along),
      polyline: shapes[0].points,
      hasShape: true,
    },
    {
      index: 1,
      label: 'Vuelta',
      subtitle: list1.length >= 2 ? `${list1[0].name} → ${list1[list1.length - 1].name}` : '',
      stops: list1,
      alongMeters: entries1.map((e) => e.along),
      polyline: shapes[1].points,
      hasShape: true,
    },
  ];
}
