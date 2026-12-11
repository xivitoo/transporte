import { buildOrderedDirections, estimateRouteTrip, extractPolylineSegment } from './routeOrder';
import type {
  PlannedItinerary,
  PlannedLeg,
  PlannedRideLeg,
  PlannedWalkLeg,
  PlannerPoint,
  Route,
  Stop,
  TransitMode,
} from './types';

const WALK_SPEED_M_PER_MIN = 75; // 4.5 km/h
const WALK_DETOUR_FACTOR = 1.24;
const MAX_ACCESS_METERS = 950;
const MAX_ACCESS_STOPS = 14;
const MAX_TRANSFER_METERS = 340;
const MAX_ROUNDS = 3; // Hasta 2 transbordos (3 tramos en transporte público)

interface DirectedPattern {
  route: Route;
  dirIndex: number;
  label: string;
  subtitle: string;
  stops: Stop[];
  alongMeters: number[];
  loopTotalMeters: number;
  polyline: [number, number][];
  hasShape: boolean;
  isLoop: boolean;
  stopIndexMap: Map<string, number[]>;
}

interface TransferNeighbor {
  toIdx: number;
  walkMeters: number;
  walkMinutes: number;
}

export interface TransitGraph {
  stops: Stop[];
  stopIndexByKey: Map<string, number>;
  patterns: DirectedPattern[];
  patternsByStop: number[][];
  transfersByStop: TransferNeighbor[][];
}

interface RoundStep {
  arrivalMin: number;
  kind: 'access' | 'walk' | 'ride';
  prevStopIdx: number;
  prevRound: number;
  patternIdx?: number;
  boardSeqIdx?: number;
  alightSeqIdx?: number;
  waitMinutes?: number;
  rideMinutes?: number;
  distanceMeters?: number;
}

export interface PlaceSuggestion {
  point: PlannerPoint;
  source: 'stop' | 'place' | 'favorite';
  badge?: string;
}

export function stopKeyOf(stop: Stop): string {
  return `${stop.mode}:${stop.id}`;
}

export function haversineMeters(lat1: number, lon1: number, lat2: number, lon2: number): number {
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

function estimateWalk(straightMeters: number): { meters: number; minutes: number } {
  if (straightMeters < 18) return { meters: 0, minutes: 0 };
  const meters = Math.round(straightMeters * WALK_DETOUR_FACTOR);
  const minutes = Math.max(1, Math.round(meters / WALK_SPEED_M_PER_MIN));
  return { meters, minutes };
}

function initialWaitForMode(mode: TransitMode): number {
  if (mode === 'metro') return 4;
  if (mode === 'urbano') return 6;
  return 11;
}

function transferWaitForMode(mode: TransitMode): number {
  if (mode === 'metro') return 4;
  if (mode === 'urbano') return 6;
  return 9;
}

export function buildTransitGraph(stops: Stop[], routes: Route[]): TransitGraph {
  const stopIndexByKey = new Map<string, number>();
  stops.forEach((s, i) => stopIndexByKey.set(stopKeyOf(s), i));

  const patterns: DirectedPattern[] = [];
  const patternsByStop: number[][] = stops.map(() => []);

  for (const route of routes) {
    const dirs = buildOrderedDirections(route, stops);

    for (const dir of dirs) {
      if (dir.stops.length < 2) continue;
      const stopIndexMap = new Map<string, number[]>();

      const patIdx = patterns.length;
      dir.stops.forEach((s, seqIdx) => {
        const k = stopKeyOf(s);
        let list = stopIndexMap.get(k);
        if (!list) {
          list = [];
          stopIndexMap.set(k, list);
        }
        list.push(seqIdx);

        const globalIdx = stopIndexByKey.get(k);
        if (globalIdx !== undefined) {
          const arr = patternsByStop[globalIdx];
          if (arr[arr.length - 1] !== patIdx) {
            arr.push(patIdx);
          }
        }
      });

      const lastStop = dir.stops[dir.stops.length - 1];
      const firstStop = dir.stops[0];
      const lastAlong = dir.alongMeters[dir.alongMeters.length - 1] ?? 0;
      const seamDist = dir.isLoop
        ? haversineMeters(lastStop.lat, lastStop.lon, firstStop.lat, firstStop.lon)
        : 0;

      patterns.push({
        route,
        dirIndex: dir.index,
        label: dir.label,
        subtitle: dir.subtitle,
        stops: dir.stops,
        alongMeters: dir.alongMeters,
        loopTotalMeters: lastAlong + seamDist,
        polyline: dir.polyline,
        hasShape: dir.hasShape,
        isLoop: Boolean(dir.isLoop),
        stopIndexMap,
      });
    }
  }

  // Rejilla espacial simple (~350m) para conectar paradas cercanas de transbordo en O(N)
  const cellLat = 0.0032;
  const cellLon = 0.004;
  const grid = new Map<string, number[]>();

  stops.forEach((s, idx) => {
    const cy = Math.floor(s.lat / cellLat);
    const cx = Math.floor(s.lon / cellLon);
    const key = `${cy}:${cx}`;
    let bucket = grid.get(key);
    if (!bucket) {
      bucket = [];
      grid.set(key, bucket);
    }
    bucket.push(idx);
  });

  const transfersByStop: TransferNeighbor[][] = stops.map((s, idx) => {
    const cy = Math.floor(s.lat / cellLat);
    const cx = Math.floor(s.lon / cellLon);
    const neighbors: TransferNeighbor[] = [];

    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const bucket = grid.get(`${cy + dy}:${cx + dx}`);
        if (!bucket) continue;
        for (const otherIdx of bucket) {
          if (otherIdx === idx) continue;
          const other = stops[otherIdx];
          const d = haversineMeters(s.lat, s.lon, other.lat, other.lon);
          if (d <= MAX_TRANSFER_METERS) {
            const walk = estimateWalk(d);
            neighbors.push({
              toIdx: otherIdx,
              walkMeters: walk.meters,
              walkMinutes: walk.minutes,
            });
          }
        }
      }
    }

    neighbors.sort((a, b) => a.walkMeters - b.walkMeters);
    return neighbors.slice(0, 14);
  });

  return {
    stops,
    stopIndexByKey,
    patterns,
    patternsByStop,
    transfersByStop,
  };
}

function getNearbyStopEntries(
  graph: TransitGraph,
  lat: number,
  lon: number,
  allowedModes: Set<TransitMode>,
  exactStop?: Stop
): Array<{ stopIdx: number; straightMeters: number; walkMeters: number; walkMinutes: number }> {
  const candidates: Array<{
    stopIdx: number;
    straightMeters: number;
    walkMeters: number;
    walkMinutes: number;
    score: number;
  }> = [];

  const exactIdx = exactStop ? graph.stopIndexByKey.get(stopKeyOf(exactStop)) : undefined;

  for (let i = 0; i < graph.stops.length; i++) {
    const s = graph.stops[i];
    if (!allowedModes.has(s.mode) && i !== exactIdx) continue;
    const d = haversineMeters(lat, lon, s.lat, s.lon);
    if (d <= MAX_ACCESS_METERS || i === exactIdx) {
      const walk = i === exactIdx ? { meters: 0, minutes: 0 } : estimateWalk(d);
      const hubBonus = s.mode === 'metro' ? -80 : Math.min(s.lines.length, 6) * -14;
      candidates.push({
        stopIdx: i,
        straightMeters: d,
        walkMeters: walk.meters,
        walkMinutes: walk.minutes,
        score: d + hubBonus,
      });
    }
  }

  candidates.sort((a, b) => a.score - b.score);

  // Si el radio de 950 m no encuentra ninguna parada (ej. municipio periférico), ampliar al menos a las 5 más cercanas
  if (candidates.length === 0) {
    const fallback: typeof candidates = [];
    for (let i = 0; i < graph.stops.length; i++) {
      const s = graph.stops[i];
      if (!allowedModes.has(s.mode)) continue;
      const d = haversineMeters(lat, lon, s.lat, s.lon);
      if (d <= 3500) {
        const walk = estimateWalk(d);
        fallback.push({
          stopIdx: i,
          straightMeters: d,
          walkMeters: walk.meters,
          walkMinutes: walk.minutes,
          score: d,
        });
      }
    }
    fallback.sort((a, b) => a.score - b.score);
    return fallback.slice(0, 6);
  }

  return candidates.slice(0, MAX_ACCESS_STOPS);
}

interface SolverCandidate {
  totalMinutes: number;
  transfers: number;
  rideCount: number;
  signature: string;
  itinerary: PlannedItinerary;
}

function isNightRoute(route: Route): boolean {
  return route.id === '111' || route.id === '121' || /\bb[uú]ho\b/i.test(route.name);
}

function runRaptorSearch(
  graph: TransitGraph,
  origin: PlannerPoint,
  destination: PlannerPoint,
  allowedModes: Set<TransitMode>,
  options: { maxTransfers: number; preferMetroBonus?: boolean; allowNightRoutes?: boolean }
): SolverCandidate[] {
  const N = graph.stops.length;
  const maxRounds = Math.min(MAX_ROUNDS, options.maxTransfers + 1);

  const originAccess = getNearbyStopEntries(
    graph,
    origin.lat,
    origin.lon,
    allowedModes,
    origin.stop
  );
  const destEgress = getNearbyStopEntries(
    graph,
    destination.lat,
    destination.lon,
    allowedModes,
    destination.stop
  );

  if (originAccess.length === 0 || destEgress.length === 0) return [];

  const destEgressMap = new Map<
    number,
    { walkMeters: number; walkMinutes: number; straightMeters: number }
  >();
  for (const e of destEgress) {
    destEgressMap.set(e.stopIdx, e);
  }

  const bestArrival = new Float64Array(N).fill(Infinity);
  const rounds: Array<Array<RoundStep | null>> = Array.from({ length: maxRounds + 1 }, () =>
    new Array<RoundStep | null>(N).fill(null)
  );

  const markedStops = new Set<number>();

  for (const a of originAccess) {
    const step: RoundStep = {
      arrivalMin: a.walkMinutes,
      kind: 'access',
      prevStopIdx: -1,
      prevRound: 0,
      distanceMeters: a.walkMeters,
      waitMinutes: 0,
    };
    rounds[0][a.stopIdx] = step;
    bestArrival[a.stopIdx] = a.walkMinutes;
    markedStops.add(a.stopIdx);
  }

  for (let k = 1; k <= maxRounds; k++) {
    const prevRound = rounds[k - 1];
    const curRound = rounds[k];
    const routeImproved = new Set<number>();
    const newlyMarked = new Set<number>();

    // Recopilar qué patrones tocan paradas marcadas en la ronda anterior
    const patternEarliestStop = new Map<number, number>();
    for (const stopIdx of markedStops) {
      const pats = graph.patternsByStop[stopIdx];
      for (const patIdx of pats) {
        const pat = graph.patterns[patIdx];
        if (!allowedModes.has(pat.route.mode)) continue;
        if (!options.allowNightRoutes && isNightRoute(pat.route)) continue;
        const seqList = pat.stopIndexMap.get(stopKeyOf(graph.stops[stopIdx]));
        if (!seqList) continue;

        if (!patternEarliestStop.has(patIdx)) {
          patternEarliestStop.set(patIdx, pat.isLoop ? 0 : seqList[0]);
        } else if (!pat.isLoop) {
          const curMin = patternEarliestStop.get(patIdx)!;
          if (seqList[0] < curMin) patternEarliestStop.set(patIdx, seqList[0]);
        }
      }
    }

    const computeLegEstimate = (pat: DirectedPattern, boardSeqIdx: number, alightSeqIdx: number) => {
      const nStops = pat.stops.length;
      const wrapped = pat.isLoop && alightSeqIdx < boardSeqIdx;
      const hops = wrapped ? nStops - boardSeqIdx + alightSeqIdx : alightSeqIdx - boardSeqIdx;
      const rawDist = wrapped
        ? Math.max(0, pat.loopTotalMeters - (pat.alongMeters[boardSeqIdx] ?? 0)) +
          (pat.alongMeters[alightSeqIdx] ?? 0)
        : Math.abs((pat.alongMeters[alightSeqIdx] ?? 0) - (pat.alongMeters[boardSeqIdx] ?? 0));

      return estimateRouteTrip(
        pat.route.mode,
        pat.alongMeters[boardSeqIdx] ?? 0,
        pat.alongMeters[alightSeqIdx] ?? 0,
        boardSeqIdx,
        alightSeqIdx,
        pat.hasShape,
        pat.stops[boardSeqIdx],
        pat.stops[alightSeqIdx],
        rawDist,
        hops
      );
    };

    const scanSequence = (
      patIdx: number,
      pat: DirectedPattern,
      seqIndices: number[]
    ) => {
      const nStops = pat.stops.length;
      let boardSeqIdx = -1;
      let boardVirtualPos = -1;
      let boardStopIdx = -1;
      let boardReadyTime = Infinity;
      let boardWait = 0;

      for (let vPos = 0; vPos < seqIndices.length; vPos++) {
        const seqPos = seqIndices[vPos];
        const s = pat.stops[seqPos];
        const sIdx = graph.stopIndexByKey.get(stopKeyOf(s));
        if (sIdx === undefined) continue;

        // Intentar bajar aquí si ya vamos montados desde boardSeqIdx (y dentro de 1 vuelta máx.)
        if (boardSeqIdx >= 0 && boardStopIdx !== sIdx && vPos - boardVirtualPos < nStops) {
          const est = computeLegEstimate(pat, boardSeqIdx, seqPos);
          const metroBonus = options.preferMetroBonus && pat.route.mode === 'metro' ? -1.5 : 0;
          const arrivalAtStop = boardReadyTime + Math.max(1, est.estimatedMinutes + metroBonus);

          const targetPruning = Math.min(bestArrival[sIdx], curRound[sIdx]?.arrivalMin ?? Infinity);
          if (arrivalAtStop < targetPruning) {
            bestArrival[sIdx] = arrivalAtStop;
            curRound[sIdx] = {
              arrivalMin: arrivalAtStop,
              kind: 'ride',
              prevStopIdx: boardStopIdx,
              prevRound: k - 1,
              patternIdx: patIdx,
              boardSeqIdx,
              alightSeqIdx: seqPos,
              waitMinutes: boardWait,
              rideMinutes: est.estimatedMinutes,
              distanceMeters: est.distanceMeters,
            };
            routeImproved.add(sIdx);
            newlyMarked.add(sIdx);
          }
        }

        // Solo permitimos subir durante la primera vuelta (vPos < nStops) para evitar ciclos infinitos en circulares
        if (vPos < nStops) {
          const prevStep = prevRound[sIdx];
          if (prevStep !== null) {
            const wait = k === 1 ? initialWaitForMode(pat.route.mode) : transferWaitForMode(pat.route.mode);
            const readyToBoard = prevStep.arrivalMin + wait;
            let currentRideAtHere = Infinity;
            if (boardSeqIdx >= 0 && vPos - boardVirtualPos < nStops) {
              const estHere = computeLegEstimate(pat, boardSeqIdx, seqPos);
              currentRideAtHere = boardReadyTime + estHere.estimatedMinutes;
            }
            if (readyToBoard < currentRideAtHere) {
              boardSeqIdx = seqPos;
              boardVirtualPos = vPos;
              boardStopIdx = sIdx;
              boardReadyTime = readyToBoard;
              boardWait = wait;
            }
          }
        }
      }
    };

    for (const [patIdx, startPos] of patternEarliestStop.entries()) {
      const pat = graph.patterns[patIdx];
      const forwardIndices: number[] = [];
      for (let i = startPos; i < pat.stops.length; i++) forwardIndices.push(i);
      if (pat.isLoop) {
        // En circulares de 1 sentido, permitir continuar la marcha pasando por el inicio del bucle
        for (let i = 0; i < pat.stops.length; i++) forwardIndices.push(i);
      }
      scanSequence(patIdx, pat, forwardIndices);
    }

    if (routeImproved.size === 0) break;

    // Expandir transbordos a pie tras bajar en esta ronda (si todavía quedan rondas)
    if (k < maxRounds) {
      for (const sIdx of routeImproved) {
        const rideStep = curRound[sIdx];
        if (!rideStep || rideStep.kind !== 'ride') continue;
        for (const tr of graph.transfersByStop[sIdx]) {
          if (!allowedModes.has(graph.stops[tr.toIdx].mode)) continue;
          if (curRound[tr.toIdx]?.kind === 'ride') continue;
          const arrAfterWalk = rideStep.arrivalMin + tr.walkMinutes;
          if (arrAfterWalk < bestArrival[tr.toIdx] && arrAfterWalk < (curRound[tr.toIdx]?.arrivalMin ?? Infinity)) {
            curRound[tr.toIdx] = {
              arrivalMin: arrAfterWalk,
              kind: 'walk',
              prevStopIdx: sIdx,
              prevRound: k,
              distanceMeters: tr.walkMeters,
              waitMinutes: tr.walkMinutes,
            };
            newlyMarked.add(tr.toIdx);
          }
        }
      }
    }

    markedStops.clear();
    for (const sIdx of newlyMarked) markedStops.add(sIdx);
  }

  // Reconstruir mejores itinerarios terminando en cada parada cercana al destino
  const results: SolverCandidate[] = [];

  for (let k = 1; k <= maxRounds; k++) {
    for (const [destStopIdx, egress] of destEgressMap.entries()) {
      const finalStep = rounds[k][destStopIdx];
      if (!finalStep || finalStep.kind !== 'ride') continue;

      const legsReversed: Array<{
        step: RoundStep;
        stopIdx: number;
      }> = [];

      let curRoundIdx = k;
      let curStopIdx = destStopIdx;
      let guard = 0;

      while (curStopIdx >= 0 && guard < 12) {
        guard++;
        const st = rounds[curRoundIdx][curStopIdx];
        if (!st) break;
        legsReversed.push({ step: st, stopIdx: curStopIdx });
        if (st.kind === 'access') break;
        curStopIdx = st.prevStopIdx;
        curRoundIdx = st.prevRound;
      }

      const chain = legsReversed.reverse();
      if (chain.length === 0 || chain[0].step.kind !== 'access') continue;

      const legs: PlannedLeg[] = [];
      let totalMinutes = 0;
      let totalDistanceMeters = 0;
      let walkMinutes = 0;
      let rideCount = 0;
      const modesUsed = new Set<TransitMode>();
      const routeSigParts: string[] = [];

      // 1. Tramo inicial caminando hasta la primera parada
      const firstStop = graph.stops[chain[0].stopIdx];
      const accessDist = chain[0].step.distanceMeters ?? 0;
      const accessMin = Math.round(chain[0].step.arrivalMin);
      if (accessMin > 0 && accessDist > 0) {
        const walkLeg: PlannedWalkLeg = {
          type: 'walk',
          fromLabel: origin.label,
          toLabel: firstStop.name,
          fromCoords: [origin.lat, origin.lon],
          toCoords: [firstStop.lat, firstStop.lon],
          distanceMeters: accessDist,
          minutes: accessMin,
          isTransfer: false,
        };
        legs.push(walkLeg);
        totalMinutes += accessMin;
        totalDistanceMeters += accessDist;
        walkMinutes += accessMin;
      }

      // 2. Tramos en bus/metro y transbordos
      for (let i = 1; i < chain.length; i++) {
        const entry = chain[i];
        const st = entry.step;
        if (st.kind === 'walk') {
          const fromS = graph.stops[st.prevStopIdx];
          const toS = graph.stops[entry.stopIdx];
          const wMin = st.waitMinutes ?? 1;
          const wDist = st.distanceMeters ?? 0;
          if (wMin > 0 || wDist > 0) {
            legs.push({
              type: 'walk',
              fromLabel: fromS.name,
              toLabel: toS.name,
              fromCoords: [fromS.lat, fromS.lon],
              toCoords: [toS.lat, toS.lon],
              distanceMeters: wDist,
              minutes: wMin,
              isTransfer: true,
            });
            totalMinutes += wMin;
            totalDistanceMeters += wDist;
            walkMinutes += wMin;
          }
        } else if (st.kind === 'ride' && st.patternIdx !== undefined) {
          const pat = graph.patterns[st.patternIdx];
          const nStops = pat.stops.length;
          const bIdx = st.boardSeqIdx ?? 0;
          const aIdx = st.alightSeqIdx ?? 0;
          const boardStop = pat.stops[bIdx];
          const alightStop = pat.stops[aIdx];

          const intermediateStops: Stop[] = [];
          if (bIdx < aIdx) {
            for (let p = bIdx + 1; p < aIdx; p++) intermediateStops.push(pat.stops[p]);
          } else if (pat.isLoop && aIdx < bIdx) {
            for (let p = bIdx + 1; p < nStops; p++) intermediateStops.push(pat.stops[p]);
            for (let p = 0; p < aIdx; p++) intermediateStops.push(pat.stops[p]);
          } else {
            for (let p = bIdx - 1; p > aIdx; p--) intermediateStops.push(pat.stops[p]);
          }

          const segmentPolyline = extractPolylineSegment(pat.polyline, boardStop, alightStop, {
            startAlongHint: pat.alongMeters[bIdx],
            endAlongHint: pat.alongMeters[aIdx],
            isLoop: pat.isLoop,
          });
          const hops =
            pat.isLoop && aIdx < bIdx
              ? nStops - bIdx + aIdx
              : Math.abs(aIdx - bIdx);
          const waitMin = st.waitMinutes ?? 5;
          const rideMin = st.rideMinutes ?? 1;
          const distM = st.distanceMeters ?? 0;
          const terminalName = pat.stops[nStops - 1]?.name ?? '';
          const nextDirectionHint = pat.isLoop
            ? `Circular · hacia ${intermediateStops[0]?.name || alightStop.name}`
            : terminalName
              ? `Sentido ${terminalName}`
              : pat.subtitle;

          const rideLeg: PlannedRideLeg = {
            type: 'ride',
            route: pat.route,
            directionLabel: pat.label,
            directionSubtitle: nextDirectionHint,
            boardStop,
            alightStop,
            intermediateStops,
            hops,
            distanceMeters: distM,
            waitMinutes: waitMin,
            rideMinutes: rideMin,
            totalLegMinutes: waitMin + rideMin,
            polyline: segmentPolyline,
          };

          legs.push(rideLeg);
          totalMinutes += waitMin + rideMin;
          totalDistanceMeters += distM;
          rideCount++;
          modesUsed.add(pat.route.mode);
          routeSigParts.push(`${pat.route.mode}:${pat.route.id}:${boardStop.id}->${alightStop.id}`);
        }
      }

      if (rideCount === 0) continue;

      // 3. Tramo final caminando hasta el destino
      const lastStop = graph.stops[destStopIdx];
      if (egress.walkMinutes > 0 && egress.walkMeters > 0) {
        legs.push({
          type: 'walk',
          fromLabel: lastStop.name,
          toLabel: destination.label,
          fromCoords: [lastStop.lat, lastStop.lon],
          toCoords: [destination.lat, destination.lon],
          distanceMeters: egress.walkMeters,
          minutes: egress.walkMinutes,
          isTransfer: false,
        });
        totalMinutes += egress.walkMinutes;
        totalDistanceMeters += egress.walkMeters;
        walkMinutes += egress.walkMinutes;
      }

      const transfers = Math.max(0, rideCount - 1);
      const roundedTotal = Math.max(1, Math.round(totalMinutes));
      const signature = routeSigParts.join('|');

      results.push({
        totalMinutes: roundedTotal,
        transfers,
        rideCount,
        signature,
        itinerary: {
          id: `it_${k}_${destStopIdx}_${routeSigParts.join('_')}`,
          origin,
          destination,
          legs,
          totalMinutes: roundedTotal,
          totalDistanceMeters: Math.round(totalDistanceMeters),
          transfers,
          rideCount,
          walkMinutes: Math.round(walkMinutes),
          hasIntermodeTransfer: modesUsed.size > 1,
          label: transfers === 0 ? 'Ruta directa' : transfers === 1 ? '1 transbordo' : `${transfers} transbordos`,
        },
      });
    }
  }

  return results;
}

export interface PlannerSolveOutput {
  itineraries: PlannedItinerary[];
  walkOnlyMinutes: number;
  walkOnlyMeters: number;
}

export function solveFastestRoutes(
  graph: TransitGraph,
  origin: PlannerPoint,
  destination: PlannerPoint,
  allowedModes: Set<TransitMode>
): PlannerSolveOutput {
  const straightMeters = haversineMeters(origin.lat, origin.lon, destination.lat, destination.lon);
  const walkOnly = estimateWalk(straightMeters);

  const modesToUse =
    allowedModes.size > 0
      ? allowedModes
      : new Set<TransitMode>(['metro', 'urbano', 'interurbano']);

  const hour = new Date().getHours();
  const isNightWindow = hour >= 23 || hour < 6;

  // Ejecutar RAPTOR completo (hasta 2 transbordos) y también búsqueda directa (0 transbordos)
  let pool = [
    ...runRaptorSearch(graph, origin, destination, modesToUse, {
      maxTransfers: 2,
      allowNightRoutes: isNightWindow,
    }),
    ...runRaptorSearch(graph, origin, destination, modesToUse, {
      maxTransfers: 0,
      allowNightRoutes: isNightWindow,
    }),
    ...runRaptorSearch(graph, origin, destination, modesToUse, {
      maxTransfers: 1,
      preferMetroBonus: true,
      allowNightRoutes: isNightWindow,
    }),
  ];

  // Si un filtro restrictivo (ej. solo Metro) no encuentra ruta, probar automáticamente con toda la red
  if (pool.length === 0 && modesToUse.size < 3) {
    const allModes = new Set<TransitMode>(['metro', 'urbano', 'interurbano']);
    pool = [
      ...runRaptorSearch(graph, origin, destination, allModes, {
        maxTransfers: 2,
        allowNightRoutes: isNightWindow,
      }),
      ...runRaptorSearch(graph, origin, destination, allModes, {
        maxTransfers: 0,
        allowNightRoutes: isNightWindow,
      }),
    ];
  }

  // Último recurso si solo existiera una línea nocturna (Búho)
  if (pool.length === 0 && !isNightWindow) {
    const allModes = new Set<TransitMode>(['metro', 'urbano', 'interurbano']);
    pool = [
      ...runRaptorSearch(graph, origin, destination, allModes, {
        maxTransfers: 2,
        allowNightRoutes: true,
      }),
    ];
  }

  // Deduplicar por secuencia de líneas usadas manteniendo el menor tiempo y descartando cambios absurdos en la misma línea
  const byLinesKey = new Map<string, SolverCandidate>();
  for (const cand of pool) {
    const rideLegs = cand.itinerary.legs.filter((l): l is PlannedRideLeg => l.type === 'ride');
    const keys = rideLegs.map((l) => `${l.route.mode}:${l.route.id}`);
    if (new Set(keys).size < keys.length) continue;

    const lineIds = keys.join('->');
    const existing = byLinesKey.get(lineIds);
    if (
      !existing ||
      cand.totalMinutes < existing.totalMinutes ||
      (cand.totalMinutes === existing.totalMinutes && cand.transfers < existing.transfers)
    ) {
      byLinesKey.set(lineIds, cand);
    }
  }

  const sorted = Array.from(byLinesKey.values()).sort((a, b) => {
    const scoreA = a.totalMinutes + a.transfers * 2.5;
    const scoreB = b.totalMinutes + b.transfers * 2.5;
    if (scoreA !== scoreB) return scoreA - scoreB;
    return a.totalMinutes - b.totalMinutes;
  });

  const chosen: PlannedItinerary[] = [];
  if (sorted.length > 0) {
    const fastest = { ...sorted[0].itinerary, label: 'Más rápida' };
    chosen.push(fastest);

    // Añadir alternativa directa si la más rápida tuvo transbordo
    if (fastest.transfers > 0) {
      const directCand = sorted.find(
        (c, idx) => idx > 0 && c.transfers === 0 && c.totalMinutes <= fastest.totalMinutes + 20
      );
      if (directCand) {
        chosen.push({ ...directCand.itinerary, label: 'Sin transbordos' });
      }
    }

    // Completar hasta 3 opciones diversas
    for (let i = 1; i < sorted.length && chosen.length < 3; i++) {
      const cand = sorted[i];
      if (chosen.some((x) => x.id === cand.itinerary.id)) continue;
      if (cand.totalMinutes > fastest.totalMinutes + 24 && chosen.length >= 2) continue;
      const candModes = new Set(
        cand.itinerary.legs
          .filter((l): l is PlannedRideLeg => l.type === 'ride')
          .map((l) => l.route.mode)
      );
      const usesBusAndMetro =
        candModes.has('metro') && (candModes.has('urbano') || candModes.has('interurbano'));
      const altLabel =
        cand.transfers === 0
          ? 'Directa'
          : usesBusAndMetro
            ? 'Bus + Metro'
            : `Opción ${chosen.length + 1}`;
      chosen.push({ ...cand.itinerary, label: altLabel });
    }
  }

  return {
    itineraries: chosen,
    walkOnlyMinutes: walkOnly.minutes,
    walkOnlyMeters: walkOnly.meters,
  };
}

function normalizeQuery(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

export function searchOfflinePlaces(
  query: string,
  stops: Stop[],
  favorites: Set<string>,
  favoriteLabels: Map<string, string>,
  userPos: { lat: number; lon: number } | null
): PlaceSuggestion[] {
  const q = normalizeQuery(query);
  const suggestions: PlaceSuggestion[] = [];
  const seen = new Set<string>();

  if (q.length === 0) {
    if (userPos) {
      suggestions.push({
        source: 'place',
        badge: 'GPS',
        point: {
          lat: userPos.lat,
          lon: userPos.lon,
          label: 'Mi ubicación actual',
          subtitle: 'Geolocalización del dispositivo',
          kind: 'geolocation',
        },
      });
    }

    for (const key of favorites) {
      const s = stops.find((st) => stopKeyOf(st) === key);
      if (!s) continue;
      const lbl = favoriteLabels.get(key);
      seen.add(key);
      suggestions.push({
        source: 'favorite',
        badge: lbl || 'Favorita',
        point: {
          lat: s.lat,
          lon: s.lon,
          label: s.name,
          subtitle: `${lbl ? `${lbl} · ` : ''}Cód. ${s.code}`,
          kind: 'stop',
          stop: s,
        },
      });
      if (suggestions.length >= 6) break;
    }

    for (const s of stops) {
      if (s.mode !== 'metro' && s.lines.length < 5) continue;
      const k = stopKeyOf(s);
      if (seen.has(k)) continue;
      seen.add(k);
      suggestions.push({
        source: 'stop',
        point: {
          lat: s.lat,
          lon: s.lon,
          label: s.name,
          subtitle: `${s.mode === 'metro' ? 'Metro' : s.mode === 'urbano' ? 'Bus Urbano' : 'Interurbano'} · Cód. ${s.code}`,
          kind: 'stop',
          stop: s,
        },
      });
      if (suggestions.length >= 10) break;
    }

    return suggestions;
  }

  const scored: Array<{ score: number; suggestion: PlaceSuggestion }> = [];

  for (const s of stops) {
    const nName = normalizeQuery(s.name);
    const nCode = normalizeQuery(s.code);
    const nMun = s.municipality ? normalizeQuery(s.municipality) : '';
    const key = stopKeyOf(s);
    const favLabel = favoriteLabels.get(key);
    const nFav = favLabel ? normalizeQuery(favLabel) : '';

    let score = -1;
    if (nFav && nFav.includes(q)) score = 120;
    else if (nName === q || nCode === q) score = 110;
    else if (nName.startsWith(q)) score = 95;
    else if (nName.includes(q)) score = 75;
    else if (nCode.includes(q)) score = 70;
    else if (nMun.includes(q)) score = 55;

    if (score > 0) {
      if (s.mode === 'metro') score += 8;
      if (favorites.has(key)) score += 12;
      scored.push({
        score,
        suggestion: {
          source: favorites.has(key) ? 'favorite' : 'stop',
          badge: favLabel,
          point: {
            lat: s.lat,
            lon: s.lon,
            label: s.name,
            subtitle: `${s.mode === 'metro' ? 'Metro' : s.mode === 'urbano' ? 'Bus Urbano' : 'Interurbano'} · Cód. ${s.code}${s.municipality ? ` · ${s.municipality}` : ''}`,
            kind: 'stop',
            stop: s,
          },
        },
      });
    }
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, 8).map((item) => item.suggestion);
}

interface NominatimItem {
  display_name?: string;
  name?: string;
  lat: string;
  lon: string;
  type?: string;
  address?: {
    road?: string;
    house_number?: string;
    suburb?: string;
    neighbourhood?: string;
    city?: string;
    town?: string;
    village?: string;
  };
}

function formatNominatimLabel(item: NominatimItem): { label: string; subtitle: string } {
  const addr = item.address;
  const street = addr?.road
    ? `${addr.road}${addr.house_number ? ` ${addr.house_number}` : ''}`
    : '';
  const locality = addr?.city || addr?.town || addr?.village || addr?.suburb || addr?.neighbourhood || 'Granada';

  const rawParts = (item.display_name || '')
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);

  const primary = item.name?.trim() || street || rawParts[0] || 'Lugar en Granada';
  const secondary =
    locality && locality !== primary
      ? locality
      : rawParts.slice(1, 3).join(', ') || 'Granada';

  return { label: primary, subtitle: secondary };
}

export async function geocodePlacesGranada(
  query: string,
  signal?: AbortSignal
): Promise<PlaceSuggestion[]> {
  if (!navigator.onLine || query.trim().length < 3) return [];
  const url = new URL('https://nominatim.openstreetmap.org/search');
  url.searchParams.set('q', `${query.trim()}, Granada, España`);
  url.searchParams.set('format', 'jsonv2');
  url.searchParams.set('addressdetails', '1');
  url.searchParams.set('limit', '5');
  url.searchParams.set('countrycodes', 'es');
  url.searchParams.set('viewbox', '-4.35,37.70,-2.50,36.70');
  url.searchParams.set('bounded', '1');
  url.searchParams.set('accept-language', 'es');

  const res = await fetch(url.toString(), { signal });
  if (!res.ok) return [];
  const rows = (await res.json()) as NominatimItem[];
  return rows
    .map((row): PlaceSuggestion | null => {
      const lat = Number(row.lat);
      const lon = Number(row.lon);
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
      const { label, subtitle } = formatNominatimLabel(row);
      return {
        source: 'place',
        badge: 'Mapa',
        point: {
          lat,
          lon,
          label,
          subtitle,
          kind: 'place',
        },
      };
    })
    .filter((x): x is PlaceSuggestion => x !== null);
}

export async function reverseGeocodePoint(
  lat: number,
  lon: number,
  signal?: AbortSignal
): Promise<{ label: string; subtitle: string } | null> {
  if (!navigator.onLine) return null;
  try {
    const url = new URL('https://nominatim.openstreetmap.org/reverse');
    url.searchParams.set('lat', String(lat));
    url.searchParams.set('lon', String(lon));
    url.searchParams.set('format', 'jsonv2');
    url.searchParams.set('addressdetails', '1');
    url.searchParams.set('accept-language', 'es');
    const res = await fetch(url.toString(), { signal });
    if (!res.ok) return null;
    const item = (await res.json()) as NominatimItem;
    return formatNominatimLabel(item);
  } catch {
    return null;
  }
}
