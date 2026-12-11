import type { Route, Stop, TransitMode } from './types';

export interface OrderedDirection {
  index: number;
  label: string;
  subtitle: string;
  stops: Stop[];
  alongMeters: number[];
  polyline: [number, number][];
  hasShape: boolean;
  isLoop?: boolean;
}

interface ProjectionResult {
  distMeters: number;
  alongMeters: number;
  segIndex: number;
  segT: number;
  point: [number, number];
  /** Perpendicular signed offset in meters: < 0 means RIGHT side of travel direction, > 0 means LEFT */
  sideMeters: number;
  /** Unit tangent along travel direction (east=tx, north=ty) */
  tx: number;
  ty: number;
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

function polylineTotalLength(points: [number, number][]): number {
  let len = 0;
  for (let i = 1; i < points.length; i++) {
    len += haversineMeters(points[i - 1][0], points[i - 1][1], points[i][0], points[i][1]);
  }
  return len;
}

function projectStopOntoPolyline(stop: Stop, points: [number, number][]): ProjectionResult {
  if (points.length === 0) {
    return {
      distMeters: Infinity,
      alongMeters: 0,
      segIndex: 0,
      segT: 0,
      point: [stop.lat, stop.lon],
      sideMeters: 0,
      tx: 1,
      ty: 0,
    };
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
      sideMeters: 0,
      tx: 1,
      ty: 0,
    };
  }

  let bestDist = Infinity;
  let bestAlong = 0;
  let bestSegIdx = 0;
  let bestSegT = 0;
  let bestPoint: [number, number] = points[0];
  let bestSide = 0;
  let bestTx = 1;
  let bestTy = 0;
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
      if (segLen > 0) {
        bestTx = dx / segLen;
        bestTy = dy / segLen;
        bestSide = (dx * (py - ay) - dy * (px - ax)) / segLen;
      }
    }
    accMeters += segLen;
  }

  return {
    distMeters: bestDist,
    alongMeters: bestAlong,
    segIndex: bestSegIdx,
    segT: bestSegT,
    point: bestPoint,
    sideMeters: bestSide,
    tx: bestTx,
    ty: bestTy,
  };
}

/**
 * En rutas de 1 sentido que hacen ida y vuelta por la misma calle (ej. C34 Sacromonte o Circular 11),
 * una parada y su pareja en la acera opuesta pueden pasar cerca de dos tramos opuestos de la misma shape.
 * Devuelve todas las proyecciones cercanas distintas separadas al menos 220m en recorrido.
 */
function projectStopCandidateVisits(stop: Stop, points: [number, number][]): ProjectionResult[] {
  if (points.length < 2) return [projectStopOntoPolyline(stop, points)];

  const ky = 111320;
  const kx = 111320 * Math.cos((stop.lat * Math.PI) / 180);
  const px = stop.lon * kx;
  const py = stop.lat * ky;

  const hits: ProjectionResult[] = [];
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
    if (segLen <= 0.1) continue;

    const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq));
    const projX = ax + t * dx;
    const projY = ay + t * dy;
    const dist = Math.hypot(px - projX, py - projY);

    if (dist <= 45) {
      const along = accMeters + t * segLen;
      const tx = dx / segLen;
      const ty = dy / segLen;
      const side = (dx * (py - ay) - dy * (px - ax)) / segLen;
      hits.push({
        distMeters: dist,
        alongMeters: along,
        segIndex: i,
        segT: t,
        point: [
          points[i][0] + t * (points[i + 1][0] - points[i][0]),
          points[i][1] + t * (points[i + 1][1] - points[i][1]),
        ],
        sideMeters: side,
        tx,
        ty,
      });
    }
    accMeters += segLen;
  }

  if (hits.length === 0) return [projectStopOntoPolyline(stop, points)];

  // Agrupar impactos cercanos (< 200m de recorrido) manteniendo el más cercano al trazado
  hits.sort((a, b) => a.alongMeters - b.alongMeters);
  const clusters: ProjectionResult[] = [];
  for (const h of hits) {
    const prev = clusters[clusters.length - 1];
    if (prev && Math.abs(h.alongMeters - prev.alongMeters) < 200) {
      if (h.distMeters < prev.distMeters) {
        clusters[clusters.length - 1] = h;
      }
    } else {
      clusters.push(h);
    }
  }
  return clusters;
}

function pointAlongFromMeters(
  points: [number, number][],
  targetAlong: number
): { segIndex: number; point: [number, number] } {
  if (points.length === 0) return { segIndex: 0, point: [0, 0] };
  if (points.length === 1) return { segIndex: 0, point: points[0] };

  let acc = 0;
  for (let i = 0; i < points.length - 1; i++) {
    const segLen = haversineMeters(points[i][0], points[i][1], points[i + 1][0], points[i + 1][1]);
    if (acc + segLen >= targetAlong || i === points.length - 2) {
      const t = segLen > 0 ? Math.max(0, Math.min(1, (targetAlong - acc) / segLen)) : 0;
      return {
        segIndex: i,
        point: [
          points[i][0] + t * (points[i + 1][0] - points[i][0]),
          points[i][1] + t * (points[i + 1][1] - points[i][1]),
        ],
      };
    }
    acc += segLen;
  }
  return { segIndex: points.length - 2, point: points[points.length - 1] };
}

function slicePolylineByAlong(
  points: [number, number][],
  fromAlong: number,
  toAlong: number
): [number, number][] {
  if (points.length < 2) return points.slice();
  const a = pointAlongFromMeters(points, fromAlong);
  const b = pointAlongFromMeters(points, toAlong);
  const seg: [number, number][] = [a.point];
  for (let i = a.segIndex + 1; i <= b.segIndex; i++) {
    seg.push(points[i]);
  }
  seg.push(b.point);
  return seg;
}

export function extractPolylineSegment(
  points: [number, number][],
  startStop: Stop,
  endStop: Stop,
  options?: {
    startAlongHint?: number;
    endAlongHint?: number;
    isLoop?: boolean;
  }
): [number, number][] {
  if (points.length < 2) {
    return [
      [startStop.lat, startStop.lon],
      [endStop.lat, endStop.lon],
    ];
  }

  if (options?.startAlongHint !== undefined && options?.endAlongHint !== undefined) {
    const totalLen = polylineTotalLength(points);
    if (options.isLoop && options.endAlongHint < options.startAlongHint) {
      const firstHalf = slicePolylineByAlong(points, options.startAlongHint, totalLen);
      const secondHalf = slicePolylineByAlong(points, 0, options.endAlongHint);
      return firstHalf.concat(secondHalf);
    }
    const lo = Math.min(options.startAlongHint, options.endAlongHint);
    const hi = Math.max(options.startAlongHint, options.endAlongHint);
    const seg = slicePolylineByAlong(points, lo, hi);
    return options.startAlongHint <= options.endAlongHint ? seg : seg.reverse();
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
  stopB?: Stop,
  overrideDistanceMeters?: number,
  overrideHops?: number
): RouteTripEstimate {
  const hops = overrideHops ?? Math.abs(idxB - idxA);
  const intermediateStops = Math.max(0, hops - 1);
  let rawDistMeters =
    overrideDistanceMeters !== undefined
      ? overrideDistanceMeters
      : Math.abs(alongMetersB - alongMetersA);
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

function normStopBaseName(name: string): string {
  return name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\b(fte|frente)\b/g, '')
    .replace(/\d+/g, '')
    .replace(/[^a-z]+/g, ' ')
    .trim();
}

interface CorridorNode {
  stops: Stop[];
  lat: number;
  lon: number;
}

/**
 * Para rutas sin trazado polilínea (`shapes.length === 0`, p. ej. líneas CTAGR interurbanas),
 * agrupa primero paradas enfrentadas en la misma vía (< 90m) para no zigzaguear,
 * ordena la columna vertebral (Ida) y separa las aceras izquierda/derecha según la regla de conducción por la derecha.
 */
function buildDirectionsWithoutShape(route: Route, stops: Stop[]): OrderedDirection[] {
  if (stops.length === 0) {
    return [
      {
        index: 0,
        label: 'Recorrido',
        subtitle: '',
        stops: [],
        alongMeters: [],
        polyline: [],
        hasShape: false,
      },
    ];
  }

  if (stops.length === 1) {
    return [
      {
        index: 0,
        label: 'Recorrido',
        subtitle: stops[0].name,
        stops: [stops[0]],
        alongMeters: [0],
        polyline: [[stops[0].lat, stops[0].lon]],
        hasShape: false,
      },
    ];
  }

  // 1. Emparejar paradas enfrentadas (< 90m) para evitar zig-zags entre ida y vuelta
  const used = new Set<number>();
  const nodes: CorridorNode[] = [];

  for (let i = 0; i < stops.length; i++) {
    if (used.has(i)) continue;
    const a = stops[i];
    let bestJ = -1;
    let bestScore = Infinity;
    const normA = normStopBaseName(a.name);

    for (let j = i + 1; j < stops.length; j++) {
      if (used.has(j)) continue;
      const b = stops[j];
      const d = haversineMeters(a.lat, a.lon, b.lat, b.lon);
      if (d > 90) continue;

      const normB = normStopBaseName(b.name);
      const sameStreet = Boolean(normA && normB && (normA === normB || normA.includes(normB) || normB.includes(normA)));
      const score = sameStreet ? d * 0.35 : d;
      if (score < bestScore && (sameStreet || d <= 55)) {
        bestScore = score;
        bestJ = j;
      }
    }

    used.add(i);
    if (bestJ >= 0) {
      used.add(bestJ);
      const b = stops[bestJ];
      nodes.push({
        stops: [a, b],
        lat: (a.lat + b.lat) / 2,
        lon: (a.lon + b.lon) / 2,
      });
    } else {
      nodes.push({
        stops: [a],
        lat: a.lat,
        lon: a.lon,
      });
    }
  }

  if (nodes.length === 1 && nodes[0].stops.length === 2) {
    const [a, b] = nodes[0].stops;
    return [
      {
        index: 0,
        label: 'Ida',
        subtitle: `${a.name} → ${b.name}`,
        stops: [a, b],
        alongMeters: [0, haversineMeters(a.lat, a.lon, b.lat, b.lon)],
        polyline: [[a.lat, a.lon], [b.lat, b.lon]],
        hasShape: false,
      },
      {
        index: 1,
        label: 'Vuelta',
        subtitle: `${b.name} → ${a.name}`,
        stops: [b, a],
        alongMeters: [0, haversineMeters(b.lat, b.lon, a.lat, a.lon)],
        polyline: [[b.lat, b.lon], [a.lat, a.lon]],
        hasShape: false,
      },
    ];
  }

  // 2. Ordenar nodos desde extremo inicial (Granada si aplica) por vecino más cercano
  let sumLat = 0;
  let sumLon = 0;
  for (const n of nodes) {
    sumLat += n.lat;
    sumLon += n.lon;
  }
  const cLat = sumLat / nodes.length;
  const cLon = sumLon / nodes.length;

  let endA = nodes[0];
  let maxDistA = -1;
  for (const n of nodes) {
    const d = haversineMeters(cLat, cLon, n.lat, n.lon);
    if (d > maxDistA) {
      maxDistA = d;
      endA = n;
    }
  }

  let endB = nodes[0];
  let maxDistB = -1;
  for (const n of nodes) {
    const d = haversineMeters(endA.lat, endA.lon, n.lat, n.lon);
    if (d > maxDistB) {
      maxDistB = d;
      endB = n;
    }
  }

  const granadaLat = 37.1773;
  const granadaLon = -3.5986;
  const startsFromGranada = route.name.toLowerCase().trim().startsWith('granada');
  const startNode = startsFromGranada
    ? haversineMeters(granadaLat, granadaLon, endA.lat, endA.lon) <=
      haversineMeters(granadaLat, granadaLon, endB.lat, endB.lon)
      ? endA
      : endB
    : endA.lat >= endB.lat
      ? endA
      : endB;

  const remaining = new Set(nodes);
  const orderedNodes: CorridorNode[] = [startNode];
  remaining.delete(startNode);

  while (remaining.size > 0) {
    const current = orderedNodes[orderedNodes.length - 1];
    let nearest: CorridorNode | null = null;
    let bestD = Infinity;
    for (const candidate of remaining) {
      const d = haversineMeters(current.lat, current.lon, candidate.lat, candidate.lon);
      if (d < bestD) {
        bestD = d;
        nearest = candidate;
      }
    }
    if (!nearest) break;
    orderedNodes.push(nearest);
    remaining.delete(nearest);
  }

  // 3. Separar paradas enfrentadas en Ida (sentido directo) vs Vuelta (sentido inverso) por acera derecha
  const dir0Stops: Stop[] = [];
  const dir1StopsForward: Stop[] = [];

  for (let i = 0; i < orderedNodes.length; i++) {
    const node = orderedNodes[i];
    if (node.stops.length === 1) {
      dir0Stops.push(node.stops[0]);
      dir1StopsForward.push(node.stops[0]);
      continue;
    }

    const prev = orderedNodes[Math.max(0, i - 1)];
    const next = orderedNodes[Math.min(orderedNodes.length - 1, i + 1)];
    const ky = 111320;
    const kx = 111320 * Math.cos((node.lat * Math.PI) / 180);
    const dx = (next.lon - prev.lon) * kx;
    const dy = (next.lat - prev.lat) * ky;
    const len = Math.hypot(dx, dy);

    const [a, b] = node.stops;
    if (len < 1) {
      dir0Stops.push(a);
      dir1StopsForward.push(b);
      continue;
    }

    const tx = dx / len;
    const ty = dy / len;
    const vx = (b.lon - a.lon) * kx;
    const vy = (b.lat - a.lat) * ky;
    // cross(t_fwd, b - a): > 0 => b está a la IZQUIERDA de Ida, luego a está a la DERECHA de Ida
    const crossAB = tx * vy - ty * vx;
    if (crossAB >= 0) {
      dir0Stops.push(a);
      dir1StopsForward.push(b);
    } else {
      dir0Stops.push(b);
      dir1StopsForward.push(a);
    }
  }

  const dir1Stops = dir1StopsForward.slice().reverse();

  const computeAlong = (list: Stop[]): number[] => {
    const out: number[] = [0];
    let acc = 0;
    for (let i = 1; i < list.length; i++) {
      acc += haversineMeters(list[i - 1].lat, list[i - 1].lon, list[i].lat, list[i].lon);
      out.push(acc);
    }
    return out;
  };

  const along0 = computeAlong(dir0Stops);
  const along1 = computeAlong(dir1Stops);

  return [
    {
      index: 0,
      label: 'Ida',
      subtitle: dir0Stops.length >= 2 ? `${dir0Stops[0].name} → ${dir0Stops[dir0Stops.length - 1].name}` : '',
      stops: dir0Stops,
      alongMeters: along0,
      polyline: dir0Stops.map((s) => [s.lat, s.lon] as [number, number]),
      hasShape: false,
    },
    {
      index: 1,
      label: 'Vuelta',
      subtitle: dir1Stops.length >= 2 ? `${dir1Stops[0].name} → ${dir1Stops[dir1Stops.length - 1].name}` : '',
      stops: dir1Stops,
      alongMeters: along1,
      polyline: dir1Stops.map((s) => [s.lat, s.lon] as [number, number]),
      hasShape: false,
    },
  ];
}

export function buildOrderedDirections(route: Route, allStops: Stop[]): OrderedDirection[] {
  const routeStops = allStops.filter(
    (s) => s.mode === route.mode && s.lines.includes(route.id)
  );

  if (routeStops.length === 0 || route.shapes.length === 0) {
    return buildDirectionsWithoutShape(route, routeStops);
  }

  const shapes = route.shapes.slice(0, 2);

  if (shapes.length === 1) {
    const pts = shapes[0].points;
    const startPt = pts[0];
    const endPt = pts[pts.length - 1];
    const isLoop = pts.length >= 3 && haversineMeters(startPt[0], startPt[1], endPt[0], endPt[1]) <= 300;

    // Para rutas de 1 trazado que van y vuelven por la misma calle (ej. C34 o ramal de la 11),
    // resolver paradas con múltiples pasos usando el criterio de acera derecha
    const visitsByStop = routeStops.map((stop) => ({
      stop,
      visits: projectStopCandidateVisits(stop, pts),
    }));

    const chosen: Array<{ stop: Stop; proj: ProjectionResult }> = [];
    for (const item of visitsByStop) {
      if (item.visits.length === 1) {
        chosen.push({ stop: item.stop, proj: item.visits[0] });
        continue;
      }
      // Elegir la visita donde la parada quede más a la derecha (sideMeters <= 0) y cerca del trazado
      let best = item.visits[0];
      let bestPenalty = Infinity;
      for (const v of item.visits) {
        const wrongSidePenalty = v.sideMeters > 2 ? 40 + v.sideMeters : 0;
        const score = v.distMeters + wrongSidePenalty;
        if (score < bestPenalty) {
          bestPenalty = score;
          best = v;
        }
      }
      chosen.push({ stop: item.stop, proj: best });
    }

    chosen.sort((a, b) => a.proj.alongMeters - b.proj.alongMeters);

    const ordered = chosen.map((entry) => entry.stop);
    const alongMeters = chosen.map((entry) => entry.proj.alongMeters);
    const subtitle =
      ordered.length >= 2 ? `${ordered[0].name} → ${ordered[ordered.length - 1].name}` : '';
    return [
      {
        index: 0,
        label: isLoop ? 'Circular' : 'Recorrido',
        subtitle,
        stops: ordered,
        alongMeters,
        polyline: pts,
        hasShape: true,
        isLoop,
      },
    ];
  }

  // Dos sentidos (Ida / Vuelta)
  const pts0 = shapes[0].points;
  const pts1 = shapes[1].points;
  const len0 = polylineTotalLength(pts0);
  const len1 = polylineTotalLength(pts1);

  const projections = routeStops.map((stop) => ({
    stop,
    p0: projectStopOntoPolyline(stop, pts0),
    p1: projectStopOntoPolyline(stop, pts1),
  }));

  // Metro de Granada comparte los mismos andenes/estaciones físicas en ambos sentidos
  if (route.mode === 'metro') {
    const entries0 = projections
      .map((item) => ({ stop: item.stop, along: item.p0.alongMeters }))
      .sort((a, b) => a.along - b.along);
    const entries1 = projections
      .map((item) => ({ stop: item.stop, along: item.p1.alongMeters }))
      .sort((a, b) => a.along - b.along);

    const list0 = entries0.map((e) => e.stop);
    const list1 = entries1.map((e) => e.stop);
    return [
      {
        index: 0,
        label: 'Ida',
        subtitle: list0.length >= 2 ? `${list0[0].name} → ${list0[list0.length - 1].name}` : '',
        stops: list0,
        alongMeters: entries0.map((e) => e.along),
        polyline: pts0,
        hasShape: true,
      },
      {
        index: 1,
        label: 'Vuelta',
        subtitle: list1.length >= 2 ? `${list1[0].name} → ${list1[list1.length - 1].name}` : '',
        stops: list1,
        alongMeters: entries1.map((e) => e.along),
        polyline: pts1,
        hasShape: true,
      },
    ];
  }

  // Para Bus Urbano e Interurbano: separar estrictamente acera de Ida vs acera de Vuelta
  const assignedDir = new Array<'0' | '1' | 'both' | null>(projections.length).fill(null);

  // 1. Emparejar paradas enfrentadas en el mismo tramo donde Ida y Vuelta circulan en sentidos opuestos
  for (let i = 0; i < projections.length; i++) {
    if (assignedDir[i] !== null) continue;
    const a = projections[i];
    const dot = a.p0.tx * a.p1.tx + a.p0.ty * a.p1.ty;
    if (dot > -0.25) continue; // En ese punto ambas direcciones no van en sentidos opuestos
    if (a.p0.distMeters > 65 || a.p1.distMeters > 65) continue;

    const ky = 111320;
    const kx = 111320 * Math.cos((a.stop.lat * Math.PI) / 180);

    let bestJ = -1;
    let bestDist = 98;

    for (let j = 0; j < projections.length; j++) {
      if (i === j || assignedDir[j] !== null) continue;
      const b = projections[j];
      const vx = (b.stop.lon - a.stop.lon) * kx;
      const vy = (b.stop.lat - a.stop.lat) * ky;
      const distAB = Math.hypot(vx, vy);
      if (distAB > bestDist) continue;

      const latSep = Math.abs(a.p0.tx * vy - a.p0.ty * vx);
      const longSep = Math.abs(a.p0.tx * vx + a.p0.ty * vy);
      if (latSep >= 2.2 && (longSep <= 68 || latSep >= longSep * 0.4)) {
        bestDist = distAB;
        bestJ = j;
      }
    }

    if (bestJ >= 0) {
      const b = projections[bestJ];
      const vx = (b.stop.lon - a.stop.lon) * kx;
      const vy = (b.stop.lat - a.stop.lat) * ky;
      const gapA = a.p0.distMeters - a.p1.distMeters;
      const gapB = b.p0.distMeters - b.p1.distMeters;

      if (Math.abs(gapA - gapB) > 10) {
        // Bulevar ancho / mediana clara: el trazado más cercano manda
        if (gapA < gapB) {
          assignedDir[i] = '0';
          assignedDir[bestJ] = '1';
        } else {
          assignedDir[i] = '1';
          assignedDir[bestJ] = '0';
        }
      } else {
        // Calle estrecha: la regla de acera derecha (t0 x (B - A)) es inmune a la simplificación del trazado
        const crossAB = a.p0.tx * vy - a.p0.ty * vx;
        if (crossAB >= 0) {
          assignedDir[i] = '0';
          assignedDir[bestJ] = '1';
        } else {
          assignedDir[i] = '1';
          assignedDir[bestJ] = '0';
        }
      }
    }
  }

  // 2. Paradas no emparejadas: terminales compartidas pueden estar en ambos sentidos; resto SOLO al sentido más cercano
  for (let i = 0; i < projections.length; i++) {
    if (assignedDir[i] !== null) continue;
    const { p0, p1 } = projections[i];

    const nearTerm0 = p0.alongMeters <= 160 || p0.alongMeters >= len0 - 160;
    const nearTerm1 = p1.alongMeters <= 160 || p1.alongMeters >= len1 - 160;
    const closeBoth = p0.distMeters <= 32 && p1.distMeters <= 32;

    if (nearTerm0 && nearTerm1 && closeBoth) {
      assignedDir[i] = 'both';
    } else if (p0.distMeters <= p1.distMeters) {
      assignedDir[i] = '0';
    } else {
      assignedDir[i] = '1';
    }
  }

  const dir0Entries: Array<{ stop: Stop; along: number }> = [];
  const dir1Entries: Array<{ stop: Stop; along: number }> = [];

  for (let i = 0; i < projections.length; i++) {
    const item = projections[i];
    const dir = assignedDir[i];
    if (dir === '0' || dir === 'both') {
      dir0Entries.push({ stop: item.stop, along: item.p0.alongMeters });
    }
    if (dir === '1' || dir === 'both') {
      dir1Entries.push({ stop: item.stop, along: item.p1.alongMeters });
    }
  }

  dir0Entries.sort((a, b) => a.along - b.along);
  dir1Entries.sort((a, b) => a.along - b.along);

  const entries0 =
    dir0Entries.length > 0
      ? dir0Entries
      : projections
          .slice()
          .sort((a, b) => a.p0.alongMeters - b.p0.alongMeters)
          .map((e) => ({ stop: e.stop, along: e.p0.alongMeters }));

  const entries1 =
    dir1Entries.length > 0
      ? dir1Entries
      : projections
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
      polyline: pts0,
      hasShape: true,
    },
    {
      index: 1,
      label: 'Vuelta',
      subtitle: list1.length >= 2 ? `${list1[0].name} → ${list1[list1.length - 1].name}` : '',
      stops: list1,
      alongMeters: entries1.map((e) => e.along),
      polyline: pts1,
      hasShape: true,
    },
  ];
}
