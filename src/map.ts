import type {
  PlannedItinerary,
  PlannedRideLeg,
  PlannedWalkLeg,
  PlannerPoint,
  Route,
  Stop,
  TransitMode,
  VehicleItem,
} from './types';

export interface MapCallbacks {
  onSelectStop: (stop: Stop) => void;
  onPickMapPoint?: (lat: number, lon: number, nearbyStop: Stop | null) => void;
  onCameraChange?: (zoom: number) => void;
  onMapInteract?: () => void;
}

interface TileEntry {
  img: HTMLImageElement;
  loaded: boolean;
  failedAt: number;
  lastUsed: number;
}

const GRANADA_CENTER_LAT = 37.1773;
const GRANADA_CENTER_LON = -3.5986;
const MIN_LAT = 36.7;
const MAX_LAT = 37.7;
const MIN_LON = -4.35;
const MAX_LON = -2.5;
const CARTO_SUBDOMAINS = ['a', 'b', 'c', 'd'] as const;
const MAX_TILE_CACHE = 300;
const TILE_RETRY_MS = 10_000;

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function latToMercatorY(lat: number): number {
  const rad = (clamp(lat, -85, 85) * Math.PI) / 180;
  return Math.log(Math.tan(Math.PI / 4 + rad / 2));
}

function lonToWorldX(lon: number): number {
  return (lon + 180) / 360;
}

function latToWorldY(lat: number): number {
  return (1 - latToMercatorY(lat) / Math.PI) / 2;
}

function worldYToLat(wy: number): number {
  const n = Math.PI - 2 * Math.PI * wy;
  return (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
}

export class GranadaTransitMap {
  private basemapCanvas: HTMLCanvasElement;
  private basemapCtx: CanvasRenderingContext2D;
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private tooltipEl: HTMLElement;
  private scaleEl: HTMLElement | null;
  private callbacks: MapCallbacks;

  private stops: Stop[] = [];
  private routes: Route[] = [];
  private visibleModes = new Set<TransitMode>(['urbano', 'interurbano', 'metro']);
  private selectedStop: Stop | null = null;
  private selectedRoute: Route | null = null;
  private selectedRouteDir = 0;
  private fallbackRouteShapePts: Array<[number, number]> = [];
  private routeTripStart: Stop | null = null;
  private routeTripEnd: Stop | null = null;
  private routeTripSegmentPts: Array<[number, number]> = [];
  private mapPickMode = false;
  private plannedOrigin: PlannerPoint | null = null;
  private plannedDestination: PlannerPoint | null = null;
  private plannedItinerary: PlannedItinerary | null = null;
  private projectedWalkLegs: Array<{
    leg: PlannedWalkLeg;
    from: [number, number];
    to: [number, number];
  }> = [];
  private projectedRideLegs: Array<{
    leg: PlannedRideLeg;
    pts: Array<[number, number]>;
  }> = [];
  private vehicles: VehicleItem[] = [];
  private userLocation: { lat: number; lon: number } | null = null;
  private darkTheme = false;

  // Cámara Web Mercator
  private centerLon = GRANADA_CENTER_LON;
  private centerLat = GRANADA_CENTER_LAT;
  private zoom = 13.0;
  private minZoom = 9.8;
  private maxZoom = 18.0;

  private width = 0;
  private height = 0;
  private dpr = 1;
  private rafPending = false;
  private animFrame: number | null = null;
  private inertiaFrame: number | null = null;

  // Caché de tiles CartoDB
  private tileCache = new Map<string, TileEntry>();
  private tileUseCounter = 0;

  // Estado de punteros / gestos táctiles
  private activePointers = new Map<number, { x: number; y: number }>();
  private isDragging = false;
  private isPinching = false;
  private dragMoved = false;
  private downPoint = { x: 0, y: 0 };
  private lastDragCenter = { x: 0, y: 0 };
  private lastPinchDist = 0;
  private lastPinchMid = { x: 0, y: 0 };
  private velocitySamples: Array<{ t: number; dx: number; dy: number }> = [];
  private lastTapTime = 0;
  private lastTapPos = { x: 0, y: 0 };
  private hoveredStop: Stop | null = null;

  private projectedStops: Array<{ stop: Stop; wx: number; wy: number }> = [];
  private projectedRoutes: Array<{
    route: Route;
    shapes: Array<{ direction: number; pts: Array<[number, number]> }>;
  }> = [];

  constructor(
    basemapCanvas: HTMLCanvasElement,
    canvas: HTMLCanvasElement,
    tooltipEl: HTMLElement,
    scaleEl: HTMLElement | null,
    callbacks: MapCallbacks
  ) {
    this.basemapCanvas = basemapCanvas;
    const basemapContext = basemapCanvas.getContext('2d', { alpha: false });
    if (!basemapContext) throw new Error('Canvas2D basemap no disponible');
    this.basemapCtx = basemapContext;

    this.canvas = canvas;
    const context = canvas.getContext('2d', { alpha: true });
    if (!context) throw new Error('Canvas2D no disponible');
    this.ctx = context;

    this.tooltipEl = tooltipEl;
    this.scaleEl = scaleEl;
    this.callbacks = callbacks;

    this.resize();
    this.bindEvents();
  }

  public setData(stops: Stop[], routes: Route[]) {
    this.stops = stops;
    this.routes = routes;
    this.projectedStops = stops.map((stop) => ({
      stop,
      wx: lonToWorldX(stop.lon),
      wy: latToWorldY(stop.lat),
    }));
    this.projectedRoutes = routes.map((route) => ({
      route,
      shapes: route.shapes.map((sh) => ({
        direction: sh.direction,
        pts: sh.points.map(([lat, lon]) => [lonToWorldX(lon), latToWorldY(lat)]),
      })),
    }));
    this.requestRender();
  }

  public setDarkTheme(dark: boolean) {
    if (this.darkTheme === dark) return;
    this.darkTheme = dark;
    this.requestRender();
  }

  public setVisibleModes(modes: Set<TransitMode>) {
    this.visibleModes = new Set(modes);
    this.requestRender();
  }

  public setSelectedStop(stop: Stop | null, fly = true, bottomClearancePx = 0) {
    this.selectedStop = stop;
    if (stop && fly) {
      const targetZoom = Math.max(this.zoom, 15.2);
      if (bottomClearancePx > 0) {
        const ws = 256 * Math.pow(2, targetZoom);
        const offsetWorldY = (bottomClearancePx * 0.5) / ws;
        const shiftedLat = worldYToLat(latToWorldY(stop.lat) + offsetWorldY);
        this.flyTo(shiftedLat, stop.lon, targetZoom);
      } else {
        this.flyTo(stop.lat, stop.lon, targetZoom);
      }
    } else {
      this.requestRender();
    }
  }

  public setSelectedRoute(
    route: Route | null,
    fit = true,
    bottomClearancePx = 0,
    fallbackPolyline: [number, number][] = []
  ) {
    this.selectedRoute = route;
    this.selectedRouteDir = 0;
    this.routeTripStart = null;
    this.routeTripEnd = null;
    this.routeTripSegmentPts = [];
    this.fallbackRouteShapePts = fallbackPolyline.map(([lat, lon]) => [lonToWorldX(lon), latToWorldY(lat)]);

    if (route && fit) {
      let minLat = 90;
      let maxLat = -90;
      let minLon = 180;
      let maxLon = -180;
      const pointGroups =
        route.shapes.length > 0
          ? route.shapes.map((sh) => sh.points)
          : fallbackPolyline.length > 0
            ? [fallbackPolyline]
            : [];

      for (const pts of pointGroups) {
        for (const [lat, lon] of pts) {
          if (lat < minLat) minLat = lat;
          if (lat > maxLat) maxLat = lat;
          if (lon < minLon) minLon = lon;
          if (lon > maxLon) maxLon = lon;
        }
      }
      if (minLat < maxLat && minLon < maxLon) {
        const cLat = (minLat + maxLat) / 2;
        const cLon = (minLon + maxLon) / 2;
        const visibleH = Math.max(180, this.height - bottomClearancePx);
        const spanLat = Math.max(0.014, maxLat - minLat);
        const spanLon = Math.max(0.014, maxLon - minLon);
        const zoomLon = Math.log2((this.width * 0.65) / (256 * (spanLon / 360)));
        const zoomLat = Math.log2((visibleH * 0.65) / (256 * (spanLat / 180)));
        const targetZoom = clamp(Math.min(zoomLon, zoomLat), this.minZoom, 14.8);
        if (bottomClearancePx > 0) {
          const ws = 256 * Math.pow(2, targetZoom);
          const shiftedLat = worldYToLat(latToWorldY(cLat) + (bottomClearancePx * 0.5) / ws);
          this.flyTo(shiftedLat, cLon, targetZoom);
        } else {
          this.flyTo(cLat, cLon, targetZoom);
        }
        return;
      }
    }
    this.requestRender();
  }

  public setRouteTripOverlay(
    dirIndex: number,
    start: Stop | null,
    end: Stop | null,
    segmentPolyline: [number, number][] = []
  ) {
    this.selectedRouteDir = dirIndex;
    this.routeTripStart = start;
    this.routeTripEnd = end;
    this.routeTripSegmentPts = segmentPolyline.map(([lat, lon]) => [lonToWorldX(lon), latToWorldY(lat)]);
    this.requestRender();
  }

  public setMapPickMode(active: boolean) {
    this.mapPickMode = active;
    this.canvas.style.cursor = active ? 'crosshair' : 'grab';
  }

  public setPlannerOverlay(
    origin: PlannerPoint | null,
    destination: PlannerPoint | null,
    itinerary: PlannedItinerary | null,
    fit = true,
    bottomClearancePx = 0
  ) {
    this.plannedOrigin = origin;
    this.plannedDestination = destination;
    this.plannedItinerary = itinerary;
    this.projectedWalkLegs = [];
    this.projectedRideLegs = [];

    if (itinerary) {
      for (const leg of itinerary.legs) {
        if (leg.type === 'walk') {
          this.projectedWalkLegs.push({
            leg,
            from: [lonToWorldX(leg.fromCoords[1]), latToWorldY(leg.fromCoords[0])],
            to: [lonToWorldX(leg.toCoords[1]), latToWorldY(leg.toCoords[0])],
          });
        } else {
          this.projectedRideLegs.push({
            leg,
            pts: leg.polyline.map(([lat, lon]) => [lonToWorldX(lon), latToWorldY(lat)]),
          });
        }
      }
    }

    if (fit) {
      const pts: Array<[number, number]> = [];
      if (origin) pts.push([origin.lat, origin.lon]);
      if (destination) pts.push([destination.lat, destination.lon]);
      if (itinerary) {
        for (const leg of itinerary.legs) {
          if (leg.type === 'walk') {
            pts.push(leg.fromCoords, leg.toCoords);
          } else {
            for (const p of leg.polyline) pts.push(p);
          }
        }
      }

      if (pts.length >= 2) {
        let minLat = 90;
        let maxLat = -90;
        let minLon = 180;
        let maxLon = -180;
        for (const [lat, lon] of pts) {
          if (lat < minLat) minLat = lat;
          if (lat > maxLat) maxLat = lat;
          if (lon < minLon) minLon = lon;
          if (lon > maxLon) maxLon = lon;
        }
        const cLat = (minLat + maxLat) / 2;
        const cLon = (minLon + maxLon) / 2;
        const visibleH = Math.max(180, this.height - bottomClearancePx);
        const spanLat = Math.max(0.008, maxLat - minLat);
        const spanLon = Math.max(0.008, maxLon - minLon);
        const zoomLon = Math.log2((this.width * 0.65) / (256 * (spanLon / 360)));
        const zoomLat = Math.log2((visibleH * 0.65) / (256 * (spanLat / 180)));
        const targetZoom = clamp(Math.min(zoomLon, zoomLat), this.minZoom, 15.6);
        if (bottomClearancePx > 0) {
          const ws = 256 * Math.pow(2, targetZoom);
          const shiftedLat = worldYToLat(latToWorldY(cLat) + (bottomClearancePx * 0.5) / ws);
          this.flyTo(shiftedLat, cLon, targetZoom);
        } else {
          this.flyTo(cLat, cLon, targetZoom);
        }
        return;
      } else if (pts.length === 1) {
        const [lat, lon] = pts[0];
        const targetZoom = Math.max(this.zoom, 14.4);
        if (bottomClearancePx > 0) {
          const ws = 256 * Math.pow(2, targetZoom);
          const shiftedLat = worldYToLat(latToWorldY(lat) + (bottomClearancePx * 0.5) / ws);
          this.flyTo(shiftedLat, lon, targetZoom);
        } else {
          this.flyTo(lat, lon, targetZoom);
        }
        return;
      }
    }

    this.requestRender();
  }

  public setVehicles(vehicles: VehicleItem[]) {
    this.vehicles = vehicles;
    this.requestRender();
  }

  public setUserLocation(lat: number, lon: number, fly = true, bottomClearancePx = 0) {
    this.userLocation = { lat, lon };
    if (fly) {
      const targetZoom = 15.2;
      if (bottomClearancePx > 0) {
        const ws = 256 * Math.pow(2, targetZoom);
        const shiftedLat = worldYToLat(latToWorldY(lat) + (bottomClearancePx * 0.5) / ws);
        this.flyTo(shiftedLat, lon, targetZoom);
      } else {
        this.flyTo(lat, lon, targetZoom);
      }
    } else {
      this.requestRender();
    }
  }

  public resetView() {
    this.flyTo(GRANADA_CENTER_LAT, GRANADA_CENTER_LON, 13.0);
  }

  public zoomBy(delta: number, bottomClearancePx = 0) {
    const targetZoom = clamp(this.zoom + delta, this.minZoom, this.maxZoom);
    if (bottomClearancePx > 0 && this.height > bottomClearancePx) {
      // Mantener el punto visible central (encima de la hoja inferior móvil)
      const anchorX = this.width / 2;
      const anchorY = Math.max(40, (this.height - bottomClearancePx) / 2);
      const anchorGeo = this.screenToLatLon(anchorX, anchorY);
      const ws = 256 * Math.pow(2, targetZoom);
      const targetCenterWx = lonToWorldX(anchorGeo.lon) - (anchorX - this.width / 2) / ws;
      const targetCenterWy = latToWorldY(anchorGeo.lat) - (anchorY - this.height / 2) / ws;
      this.flyTo(worldYToLat(targetCenterWy), targetCenterWx * 360 - 180, targetZoom, 180);
      return;
    }
    this.flyTo(this.centerLat, this.centerLon, targetZoom, 180);
  }

  private stopAnimations() {
    if (this.animFrame !== null) {
      cancelAnimationFrame(this.animFrame);
      this.animFrame = null;
    }
    if (this.inertiaFrame !== null) {
      cancelAnimationFrame(this.inertiaFrame);
      this.inertiaFrame = null;
    }
  }

  public flyTo(lat: number, lon: number, targetZoom: number, duration = 280) {
    this.stopAnimations();
    const startLat = this.centerLat;
    const startLon = this.centerLon;
    const startZoom = this.zoom;
    const endLat = clamp(lat, MIN_LAT, MAX_LAT);
    const endLon = clamp(lon, MIN_LON, MAX_LON);
    const endZoom = clamp(targetZoom, this.minZoom, this.maxZoom);
    const startTime = performance.now();

    const prefersReduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (prefersReduced || duration <= 0) {
      this.centerLat = endLat;
      this.centerLon = endLon;
      this.zoom = endZoom;
      this.requestRender();
      this.callbacks.onCameraChange?.(this.zoom);
      return;
    }

    const step = (now: number) => {
      const t = Math.min(1, (now - startTime) / duration);
      const ease = 1 - Math.pow(1 - t, 3);
      this.centerLat = startLat + (endLat - startLat) * ease;
      this.centerLon = startLon + (endLon - startLon) * ease;
      this.zoom = startZoom + (endZoom - startZoom) * ease;
      this.render();
      if (t < 1) {
        this.animFrame = requestAnimationFrame(step);
      } else {
        this.animFrame = null;
        this.callbacks.onCameraChange?.(this.zoom);
      }
    };
    this.animFrame = requestAnimationFrame(step);
  }

  public resize() {
    const rect = this.canvas.parentElement?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return;
    this.width = Math.floor(rect.width);
    this.height = Math.floor(rect.height);
    this.dpr = Math.min(2, window.devicePixelRatio || 1);

    const pw = Math.floor(this.width * this.dpr);
    const ph = Math.floor(this.height * this.dpr);

    this.basemapCanvas.width = pw;
    this.basemapCanvas.height = ph;
    this.basemapCanvas.style.width = `${this.width}px`;
    this.basemapCanvas.style.height = `${this.height}px`;

    this.canvas.width = pw;
    this.canvas.height = ph;
    this.canvas.style.width = `${this.width}px`;
    this.canvas.style.height = `${this.height}px`;
    this.requestRender();
  }

  private get worldSize(): number {
    return 256 * Math.pow(2, this.zoom);
  }

  private worldToScreen(wx: number, wy: number): [number, number] {
    const ws = this.worldSize;
    const cx = lonToWorldX(this.centerLon) * ws;
    const cy = latToWorldY(this.centerLat) * ws;
    return [wx * ws - cx + this.width / 2, wy * ws - cy + this.height / 2];
  }

  private latLonToScreen(lat: number, lon: number): [number, number] {
    return this.worldToScreen(lonToWorldX(lon), latToWorldY(lat));
  }

  private screenToLatLon(sx: number, sy: number): { lat: number; lon: number } {
    const ws = this.worldSize;
    const cx = lonToWorldX(this.centerLon) * ws;
    const cy = latToWorldY(this.centerLat) * ws;
    const wx = (sx - this.width / 2 + cx) / ws;
    const wy = (sy - this.height / 2 + cy) / ws;
    return {
      lat: worldYToLat(wy),
      lon: wx * 360 - 180,
    };
  }

  private getTileUrl(style: 'rastertiles/voyager' | 'dark_all', z: number, x: number, y: number): string {
    const sub = CARTO_SUBDOMAINS[(x + y) % CARTO_SUBDOMAINS.length];
    const retina = this.dpr > 1 ? '@2x' : '';
    const apiKey = (import.meta.env.VITE_CARTODB_API_KEY as string | undefined)?.trim();
    const suffix = apiKey ? `?key=${encodeURIComponent(apiKey)}` : '';
    return `https://${sub}.basemaps.cartocdn.com/${style}/${z}/${x}/${y}${retina}.png${suffix}`;
  }

  private requestTile(style: 'rastertiles/voyager' | 'dark_all', z: number, x: number, y: number): TileEntry {
    const key = `${style}/${z}/${x}/${y}`;
    const existing = this.tileCache.get(key);
    const now = performance.now();

    if (existing) {
      existing.lastUsed = ++this.tileUseCounter;
      if (existing.failedAt > 0 && now - existing.failedAt > TILE_RETRY_MS && navigator.onLine) {
        existing.failedAt = 0;
        existing.img.src = this.getTileUrl(style, z, x, y);
      }
      return existing;
    }

    if (this.tileCache.size >= MAX_TILE_CACHE) {
      const sorted = Array.from(this.tileCache.entries()).sort((a, b) => a[1].lastUsed - b[1].lastUsed);
      for (let i = 0; i < 45 && i < sorted.length; i++) {
        this.tileCache.delete(sorted[i][0]);
      }
    }

    const img = new Image();
    img.decoding = 'async';
    const entry: TileEntry = {
      img,
      loaded: false,
      failedAt: 0,
      lastUsed: ++this.tileUseCounter,
    };
    this.tileCache.set(key, entry);

    img.onload = () => {
      entry.loaded = img.naturalWidth > 0;
      entry.failedAt = 0;
      this.requestRender();
    };
    img.onerror = () => {
      entry.failedAt = performance.now();
    };
    img.src = this.getTileUrl(style, z, x, y);
    return entry;
  }

  private drawCartoBasemap(ctx: CanvasRenderingContext2D) {
    const style = this.darkTheme ? 'dark_all' : 'rastertiles/voyager';
    const tileZoom = Math.max(9, Math.min(18, Math.round(this.zoom)));
    const numTiles = Math.pow(2, tileZoom);
    const ws = this.worldSize;
    const cx = lonToWorldX(this.centerLon) * ws;
    const cy = latToWorldY(this.centerLat) * ws;

    const topLeftWorldX = (cx - this.width / 2) / ws;
    const topLeftWorldY = (cy - this.height / 2) / ws;
    const bottomRightWorldX = (cx + this.width / 2) / ws;
    const bottomRightWorldY = (cy + this.height / 2) / ws;

    const minTx = Math.max(0, Math.floor(topLeftWorldX * numTiles));
    const maxTx = Math.min(numTiles - 1, Math.floor(bottomRightWorldX * numTiles));
    const minTy = Math.max(0, Math.floor(topLeftWorldY * numTiles));
    const maxTy = Math.min(numTiles - 1, Math.floor(bottomRightWorldY * numTiles));

    const tilePixelSize = ws / numTiles;

    for (let ty = minTy; ty <= maxTy; ty++) {
      for (let tx = minTx; tx <= maxTx; tx++) {
        const dx = (tx / numTiles) * ws - cx + this.width / 2;
        const dy = (ty / numTiles) * ws - cy + this.height / 2;
        const drawW = tilePixelSize + 0.75;
        const drawH = tilePixelSize + 0.75;

        const entry = this.requestTile(style, tileZoom, tx, ty);
        if (entry.loaded && entry.img.complete && entry.img.naturalWidth > 0) {
          ctx.drawImage(entry.img, dx, dy, drawW, drawH);
          continue;
        }

        // Respaldo progresivo desde tile padre en caché
        let drawnFallback = false;
        for (let shift = 1; shift <= 4; shift++) {
          const pz = tileZoom - shift;
          if (pz < 9) break;
          const ptx = tx >> shift;
          const pty = ty >> shift;
          const parent = this.tileCache.get(`${style}/${pz}/${ptx}/${pty}`);
          if (parent && parent.loaded && parent.img.complete && parent.img.naturalWidth > 0) {
            const subCount = 1 << shift;
            const subX = tx & (subCount - 1);
            const subY = ty & (subCount - 1);
            const sw = parent.img.naturalWidth / subCount;
            const sh = parent.img.naturalHeight / subCount;
            ctx.drawImage(parent.img, subX * sw, subY * sh, sw, sh, dx, dy, drawW, drawH);
            drawnFallback = true;
            break;
          }
        }

        if (!drawnFallback) {
          ctx.fillStyle = this.darkTheme ? '#1a2120' : '#dae3e1';
          ctx.fillRect(dx, dy, drawW, drawH);
        }
      }
    }

    // Velo tonal sutil en modo oscuro compatible con Safari/iOS WebKit
    if (this.darkTheme) {
      ctx.fillStyle = 'rgba(14, 21, 20, 0.16)';
      ctx.fillRect(0, 0, this.width, this.height);
    }
  }

  private bindEvents() {
    const ro = new ResizeObserver(() => this.resize());
    if (this.canvas.parentElement) ro.observe(this.canvas.parentElement);

    // Recargar tiles pendientes si vuelve la conexión
    window.addEventListener('online', () => {
      for (const entry of this.tileCache.values()) {
        if (entry.failedAt > 0) entry.failedAt = 1;
      }
      this.requestRender();
    });

    const getCanvasPos = (clientX: number, clientY: number) => {
      const rect = this.canvas.getBoundingClientRect();
      return { x: clientX - rect.left, y: clientY - rect.top };
    };

    const recordVelocity = (dx: number, dy: number) => {
      const now = performance.now();
      this.velocitySamples.push({ t: now, dx, dy });
      while (this.velocitySamples.length > 0 && now - this.velocitySamples[0].t > 90) {
        this.velocitySamples.shift();
      }
    };

    const startInertia = () => {
      const now = performance.now();
      while (this.velocitySamples.length > 0 && now - this.velocitySamples[0].t > 90) {
        this.velocitySamples.shift();
      }
      if (this.velocitySamples.length < 2) return;

      const totalDx = this.velocitySamples.reduce((s, v) => s + v.dx, 0);
      const totalDy = this.velocitySamples.reduce((s, v) => s + v.dy, 0);
      const dt = Math.max(12, now - this.velocitySamples[0].t);
      let vx = (totalDx / dt) * 16;
      let vy = (totalDy / dt) * 16;
      if (Math.hypot(vx, vy) < 1.8) return;

      let lastT = performance.now();
      const step = (t: number) => {
        const frameFactor = Math.min(2, (t - lastT) / 16);
        lastT = t;
        this.panByPixels(vx * frameFactor, vy * frameFactor);
        const decay = Math.pow(0.91, frameFactor);
        vx *= decay;
        vy *= decay;
        if (Math.hypot(vx, vy) > 0.35) {
          this.inertiaFrame = requestAnimationFrame(step);
        } else {
          this.inertiaFrame = null;
        }
      };
      this.inertiaFrame = requestAnimationFrame(step);
    };

    this.canvas.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;

      this.stopAnimations();
      try {
        this.canvas.setPointerCapture(e.pointerId);
      } catch {
        // algunos navegadores móviles ignoran setPointerCapture en gestos sintéticos
      }

      const pos = getCanvasPos(e.clientX, e.clientY);
      this.activePointers.set(e.pointerId, pos);

      if (this.activePointers.size === 1) {
        this.isDragging = true;
        this.isPinching = false;
        this.dragMoved = false;
        this.downPoint = pos;
        this.lastDragCenter = pos;
        this.lastPinchDist = 0;
        this.velocitySamples = [];
      } else if (this.activePointers.size === 2) {
        const pts = Array.from(this.activePointers.values());
        this.isDragging = false;
        this.isPinching = true;
        this.dragMoved = true;
        this.velocitySamples = [];
        this.lastPinchDist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
        this.lastPinchMid = {
          x: (pts[0].x + pts[1].x) / 2,
          y: (pts[0].y + pts[1].y) / 2,
        };
        this.tooltipEl.classList.add('hidden');
        this.callbacks.onMapInteract?.();
      }
    });

    this.canvas.addEventListener('pointermove', (e) => {
      const pos = getCanvasPos(e.clientX, e.clientY);

      if (this.activePointers.has(e.pointerId)) {
        this.activePointers.set(e.pointerId, pos);
      }

      if (this.activePointers.size === 2) {
        const pts = Array.from(this.activePointers.values());
        const dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
        const mid = {
          x: (pts[0].x + pts[1].x) / 2,
          y: (pts[0].y + pts[1].y) / 2,
        };

        if (!this.isPinching) {
          this.isPinching = true;
          this.dragMoved = true;
          this.lastPinchDist = dist;
          this.lastPinchMid = mid;
          return;
        }

        if (this.lastPinchDist > 12 && dist > 12) {
          // Anclar el punto geográfico bajo el centro anterior de los dedos al nuevo centro y zoom
          const anchorGeo = this.screenToLatLon(this.lastPinchMid.x, this.lastPinchMid.y);
          const nextZoom = clamp(this.zoom + Math.log2(dist / this.lastPinchDist), this.minZoom, this.maxZoom);
          this.zoom = nextZoom;
          const ws = this.worldSize;
          const newCxWx = lonToWorldX(anchorGeo.lon) - (mid.x - this.width / 2) / ws;
          const newCyWy = latToWorldY(anchorGeo.lat) - (mid.y - this.height / 2) / ws;
          this.centerLat = clamp(worldYToLat(newCyWy), MIN_LAT, MAX_LAT);
          this.centerLon = clamp(newCxWx * 360 - 180, MIN_LON, MAX_LON);
          this.requestRender();
          this.callbacks.onCameraChange?.(this.zoom);
        }

        this.lastPinchDist = dist;
        this.lastPinchMid = mid;
        this.dragMoved = true;
        return;
      }

      if (this.isDragging && this.activePointers.size === 1) {
        const tapSlop = e.pointerType === 'mouse' ? 6 : 12;
        if (!this.dragMoved && Math.hypot(pos.x - this.downPoint.x, pos.y - this.downPoint.y) > tapSlop) {
          this.dragMoved = true;
          this.callbacks.onMapInteract?.();
        }
        if (this.dragMoved) {
          const dx = pos.x - this.lastDragCenter.x;
          const dy = pos.y - this.lastDragCenter.y;
          this.panByPixels(dx, dy);
          recordVelocity(dx, dy);
          this.lastDragCenter = pos;
          this.tooltipEl.classList.add('hidden');
        }
        return;
      }

      if (e.pointerType === 'mouse') {
        const hit = this.findStopAt(pos.x, pos.y, 24);
        if (hit !== this.hoveredStop) {
          this.hoveredStop = hit;
          this.canvas.style.cursor = this.mapPickMode ? 'crosshair' : hit ? 'pointer' : 'grab';
          if (hit) {
            this.showTooltip(hit, pos.x, pos.y);
          } else {
            this.tooltipEl.classList.add('hidden');
          }
          this.requestRender();
        } else if (hit) {
          this.showTooltip(hit, pos.x, pos.y);
        }
      }
    });

    const endPointer = (e: PointerEvent) => {
      try {
        if (this.canvas.hasPointerCapture(e.pointerId)) {
          this.canvas.releasePointerCapture(e.pointerId);
        }
      } catch {
        // ignorar
      }

      if (!this.activePointers.has(e.pointerId)) return;
      this.activePointers.delete(e.pointerId);

      if (this.activePointers.size === 0) {
        const wasDragging = this.isDragging;
        const wasPinching = this.isPinching;
        const moved = this.dragMoved;

        this.isDragging = false;
        this.isPinching = false;
        this.lastPinchDist = 0;

        if (e.type === 'pointerup' && wasDragging && !wasPinching && !moved) {
          const pos = getCanvasPos(e.clientX, e.clientY);
          const maxDist = e.pointerType === 'mouse' ? 24 : 46;

          if (this.mapPickMode && this.callbacks.onPickMapPoint) {
            this.lastTapTime = 0;
            const geo = this.screenToLatLon(pos.x, pos.y);
            const nearby = this.findStopAt(pos.x, pos.y, maxDist, true);
            this.callbacks.onPickMapPoint(
              nearby ? nearby.lat : geo.lat,
              nearby ? nearby.lon : geo.lon,
              nearby
            );
            this.velocitySamples = [];
            return;
          }

          const hit = this.findStopAt(pos.x, pos.y, maxDist);

          if (hit) {
            this.lastTapTime = 0;
            this.callbacks.onSelectStop(hit);
          } else {
            const now = performance.now();
            const isDoubleTap =
              now - this.lastTapTime < 280 &&
              Math.hypot(pos.x - this.lastTapPos.x, pos.y - this.lastTapPos.y) < 32;

            if (isDoubleTap) {
              this.lastTapTime = 0;
              const tapGeo = this.screenToLatLon(pos.x, pos.y);
              const targetZoom = clamp(this.zoom + 1.4, this.minZoom, this.maxZoom);
              const ws = 256 * Math.pow(2, targetZoom);
              const targetCenterWx = lonToWorldX(tapGeo.lon) - (pos.x - this.width / 2) / ws;
              const targetCenterWy = latToWorldY(tapGeo.lat) - (pos.y - this.height / 2) / ws;
              this.flyTo(worldYToLat(targetCenterWy), targetCenterWx * 360 - 180, targetZoom, 220);
            } else {
              this.lastTapTime = now;
              this.lastTapPos = pos;
              this.callbacks.onMapInteract?.();
            }
          }
        } else if (e.type === 'pointerup' && wasDragging && moved && !wasPinching) {
          startInertia();
        }
        this.velocitySamples = [];
      } else if (this.activePointers.size === 1) {
        // Transición suave de pellizco (2 dedos) a arrastre (1 dedo) sin saltos
        const remaining = Array.from(this.activePointers.values())[0];
        this.isPinching = false;
        this.lastPinchDist = 0;
        this.isDragging = true;
        this.dragMoved = true;
        this.lastDragCenter = { x: remaining.x, y: remaining.y };
        this.velocitySamples = [];
      }
    };

    this.canvas.addEventListener('pointerup', endPointer);
    this.canvas.addEventListener('pointercancel', endPointer);
    this.canvas.addEventListener('lostpointercapture', endPointer);
    this.canvas.addEventListener('pointerleave', () => {
      if (!this.isDragging && this.activePointers.size === 0) {
        this.hoveredStop = null;
        this.tooltipEl.classList.add('hidden');
      }
    });

    this.canvas.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        this.stopAnimations();
        const pos = getCanvasPos(e.clientX, e.clientY);
        const rawDelta = e.deltaMode === 1 ? e.deltaY * 18 : e.deltaMode === 2 ? e.deltaY * 120 : e.deltaY;
        const step = clamp(-rawDelta * 0.0024, -0.55, 0.55);
        this.zoomAtPoint(pos.x, pos.y, this.zoom + step);
      },
      { passive: false }
    );
  }

  private panByPixels(dx: number, dy: number) {
    const ws = this.worldSize;
    const newCx = lonToWorldX(this.centerLon) * ws - dx;
    const newCy = latToWorldY(this.centerLat) * ws - dy;
    const wx = newCx / ws;
    const wy = newCy / ws;
    const lon = wx * 360 - 180;
    const lat = worldYToLat(wy);

    this.centerLat = clamp(lat, MIN_LAT, MAX_LAT);
    this.centerLon = clamp(lon, MIN_LON, MAX_LON);
    this.requestRender();
  }

  private zoomAtPoint(sx: number, sy: number, nextZoom: number) {
    const clamped = clamp(nextZoom, this.minZoom, this.maxZoom);
    if (clamped === this.zoom) return;
    const before = this.screenToLatLon(sx, sy);
    this.zoom = clamped;
    const ws = this.worldSize;
    const newCxWx = lonToWorldX(before.lon) - (sx - this.width / 2) / ws;
    const newCyWy = latToWorldY(before.lat) - (sy - this.height / 2) / ws;
    this.centerLat = clamp(worldYToLat(newCyWy), MIN_LAT, MAX_LAT);
    this.centerLon = clamp(newCxWx * 360 - 180, MIN_LON, MAX_LON);
    this.requestRender();
    this.callbacks.onCameraChange?.(this.zoom);
  }

  private showTooltip(stop: Stop, sx: number, sy: number) {
    const modeLabel = stop.mode === 'metro' ? 'Metro' : stop.mode === 'urbano' ? 'Bus Urbano' : 'Interurbano';
    const lines = stop.lines.length > 0 ? ` · L${stop.lines.slice(0, 4).join(', ')}` : '';
    this.tooltipEl.textContent = `${stop.name} (${modeLabel}${lines})`;
    const left = Math.min(this.width - 220, Math.max(12, sx + 12));
    const top = Math.max(12, sy - 34);
    this.tooltipEl.style.transform = `translate(${left}px, ${top}px)`;
    this.tooltipEl.classList.remove('hidden');
  }

  private getItineraryKeyStopRole(stop: Stop): 'board' | 'alight' | 'transfer' | 'mid' | null {
    if (!this.plannedItinerary) return null;
    const key = `${stop.mode}:${stop.id}`;
    let isBoard = false;
    let isAlight = false;
    let isMid = false;

    for (const leg of this.plannedItinerary.legs) {
      if (leg.type !== 'ride') continue;
      if (`${leg.boardStop.mode}:${leg.boardStop.id}` === key) isBoard = true;
      if (`${leg.alightStop.mode}:${leg.alightStop.id}` === key) isAlight = true;
      if (leg.intermediateStops.some((m) => `${m.mode}:${m.id}` === key)) isMid = true;
    }

    if (isBoard && isAlight) return 'transfer';
    if (isBoard) return 'board';
    if (isAlight) return 'alight';
    if (isMid) return 'mid';
    return null;
  }

  private isStopVisible(stop: Stop): boolean {
    if (this.plannedItinerary !== null) {
      return this.getItineraryKeyStopRole(stop) !== null;
    }

    if (this.selectedRoute !== null) {
      return this.selectedRoute.mode === stop.mode && stop.lines.includes(this.selectedRoute.id);
    }

    const isSelectedStop = this.selectedStop?.id === stop.id && this.selectedStop?.mode === stop.mode;
    const isHovered = this.hoveredStop?.id === stop.id && this.hoveredStop?.mode === stop.mode;

    if (isSelectedStop || isHovered) return true;
    if (!this.visibleModes.has(stop.mode)) return false;

    const showUrbanStops = this.zoom >= 11.7;
    const showInterStops = this.zoom >= 12.1;
    const showMetroStops = this.zoom >= 9.8;

    if (stop.mode === 'urbano') return showUrbanStops;
    if (stop.mode === 'interurbano') return showInterStops;
    return showMetroStops;
  }

  private findStopAt(sx: number, sy: number, maxDist: number, includeAllInPick = false): Stop | null {
    let best: Stop | null = null;
    let bestScore = Infinity;
    const selectedLineId = this.selectedRoute?.id;
    const selectedMode = this.selectedRoute?.mode;

    for (const item of this.projectedStops) {
      const { stop, wx, wy } = item;
      if (!includeAllInPick && !this.isStopVisible(stop)) continue;
      const [x, y] = this.worldToScreen(wx, wy);
      if (x < -40 || y < -40 || x > this.width + 40 || y > this.height + 40) continue;
      const d = Math.hypot(x - sx, y - sy);
      if (d <= maxDist) {
        const onSelectedRoute =
          selectedLineId && selectedMode === stop.mode && stop.lines.includes(selectedLineId) ? -8 : 0;
        const modePriority = stop.mode === 'metro' ? -3 : stop.mode === 'urbano' ? -1 : 0;
        const score = d + onSelectedRoute + modePriority;
        if (score < bestScore) {
          bestScore = score;
          best = stop;
        }
      }
    }
    return best;
  }

  public requestRender() {
    if (this.rafPending) return;
    this.rafPending = true;
    requestAnimationFrame(() => {
      this.rafPending = false;
      this.render();
    });
  }

  private updateScaleBar() {
    if (!this.scaleEl) return;
    const metersPerPixel = (156543.03392 * Math.cos((this.centerLat * Math.PI) / 180)) / Math.pow(2, this.zoom);
    const targetMeters = metersPerPixel * 85;
    const steps = [50, 100, 200, 500, 1000, 2000, 5000, 10000];
    let chosen = steps[0];
    for (const s of steps) {
      if (s <= targetMeters * 1.4) chosen = s;
    }
    const px = Math.round(chosen / metersPerPixel);
    const label = chosen >= 1000 ? `${chosen / 1000} km` : `${chosen} m`;
    this.scaleEl.style.width = `${Math.max(40, px)}px`;
    this.scaleEl.textContent = label;
  }

  private getModeColor(mode: TransitMode): string {
    if (mode === 'metro') return '#62C74E';
    if (mode === 'interurbano') return '#4E8DC7';
    return '#C74E4E';
  }

  private render() {
    const bCtx = this.basemapCtx;
    const ctx = this.ctx;
    const w = this.width;
    const h = this.height;
    if (w <= 0 || h <= 0) return;

    // 1. Mapa base CartoDB en capa con filter: grayscale(100%)
    bCtx.save();
    bCtx.scale(this.dpr, this.dpr);
    bCtx.fillStyle = this.darkTheme ? '#0e1514' : '#f4fbf9';
    bCtx.fillRect(0, 0, w, h);
    this.drawCartoBasemap(bCtx);
    bCtx.restore();

    // 2. Capa interactiva transparente (Adriatic Teal M3 + Verde Metro, Azul Interurbano, Rojo Urbano)
    ctx.save();
    ctx.scale(this.dpr, this.dpr);
    ctx.clearRect(0, 0, w, h);

    const stopBorder = this.darkTheme ? '#0e1514' : '#ffffff';
    const labelBg = this.darkTheme ? 'rgba(26, 33, 32, 0.94)' : 'rgba(255, 255, 255, 0.96)';
    const labelText = this.darkTheme ? '#dde4e2' : '#161d1c';
    const labelStroke = this.darkTheme ? 'rgba(190, 201, 199, 0.22)' : 'rgba(63, 73, 72, 0.2)';

    // Trazado exclusivo de la línea seleccionada (el resto de rutas y las demás paradas se ocultan)
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    const hasSelectedRoute = this.selectedRoute !== null;

    if (hasSelectedRoute && this.selectedRoute) {
      const selectedItem = this.projectedRoutes.find(
        (item) => item.route.id === this.selectedRoute!.id && item.route.mode === this.selectedRoute!.mode
      );
      const colorHex = this.getModeColor(this.selectedRoute.mode);
      const hasTripSegment = this.routeTripSegmentPts.length >= 2;
      const haloStroke = this.darkTheme ? '#0e1514' : '#ffffff';

      const drawPolyline = (
        pts: Array<[number, number]>,
        width: number,
        alpha: number,
        dashed: boolean,
        withHalo: boolean
      ) => {
        if (pts.length < 2) return;
        ctx.beginPath();
        for (let i = 0; i < pts.length; i++) {
          const [x, y] = this.worldToScreen(pts[i][0], pts[i][1]);
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.setLineDash(dashed ? [12, 8] : []);
        if (withHalo) {
          ctx.strokeStyle = haloStroke;
          ctx.globalAlpha = Math.min(0.92, alpha);
          ctx.lineWidth = width + 3.0;
          ctx.stroke();
        }
        ctx.strokeStyle = colorHex;
        ctx.globalAlpha = alpha;
        ctx.lineWidth = width;
        ctx.stroke();
      };

      const shapes = selectedItem?.shapes ?? [];
      const activeIdx = shapes.length > 0 ? Math.min(this.selectedRouteDir, Math.max(0, shapes.length - 1)) : 0;
      const isReturnIdx = (idx: number) =>
        shapes.length > 1 && (shapes[idx].direction === 1 || idx === 1);

      if (shapes.length > 0) {
        // Dibujar primero la dirección inactiva y encima la activa (Vuelta siempre discontinua, gruesa y visible)
        for (let idx = 0; idx < shapes.length; idx++) {
          if (idx === activeIdx) continue;
          const isReturn = isReturnIdx(idx);
          drawPolyline(
            shapes[idx].pts,
            isReturn ? 4.6 : 4.0,
            hasTripSegment ? 0.45 : isReturn ? 0.86 : 0.72,
            isReturn,
            true
          );
        }
        const activeShape = shapes[activeIdx];
        if (activeShape) {
          const isReturn = isReturnIdx(activeIdx);
          drawPolyline(
            activeShape.pts,
            isReturn ? 5.2 : 4.8,
            hasTripSegment ? 0.45 : 0.96,
            isReturn,
            true
          );
        }
      } else if (this.fallbackRouteShapePts.length >= 2) {
        drawPolyline(
          this.fallbackRouteShapePts,
          hasTripSegment ? 3.8 : 4.6,
          hasTripSegment ? 0.45 : 0.94,
          false,
          true
        );
      }

      if (hasTripSegment) {
        const activeIsReturn = shapes.length > 1 && isReturnIdx(activeIdx);
        drawPolyline(this.routeTripSegmentPts, 6.0, 0.98, activeIsReturn, true);
      }

      ctx.setLineDash([]);
      ctx.globalAlpha = 1;
    }

    if (this.plannedItinerary) {
      const haloStroke = this.darkTheme ? '#0e1514' : '#ffffff';
      const walkColor = this.darkTheme ? '#b0cccb' : '#4a6363';

      // Tramos a pie (línea discontinua monocroma)
      for (const wLeg of this.projectedWalkLegs) {
        const [x1, y1] = this.worldToScreen(wLeg.from[0], wLeg.from[1]);
        const [x2, y2] = this.worldToScreen(wLeg.to[0], wLeg.to[1]);
        ctx.beginPath();
        ctx.moveTo(x1, y1);
        ctx.lineTo(x2, y2);
        ctx.setLineDash([5, 6]);
        ctx.strokeStyle = haloStroke;
        ctx.lineWidth = 5.5;
        ctx.globalAlpha = 0.9;
        ctx.stroke();

        ctx.strokeStyle = walkColor;
        ctx.lineWidth = 3.0;
        ctx.globalAlpha = 0.95;
        ctx.stroke();
      }
      ctx.setLineDash([]);

      // Tramos en bus / metro (color de modo con halo)
      for (const rLeg of this.projectedRideLegs) {
        if (rLeg.pts.length < 2) continue;
        const colorHex = this.getModeColor(rLeg.leg.route.mode);
        ctx.beginPath();
        for (let i = 0; i < rLeg.pts.length; i++) {
          const [x, y] = this.worldToScreen(rLeg.pts[i][0], rLeg.pts[i][1]);
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.strokeStyle = haloStroke;
        ctx.lineWidth = 8.4;
        ctx.globalAlpha = 0.94;
        ctx.stroke();

        ctx.strokeStyle = colorHex;
        ctx.lineWidth = 5.4;
        ctx.globalAlpha = 0.98;
        ctx.stroke();
      }
      ctx.globalAlpha = 1;
    }

    // Paradas (en vista de línea: únicamente las paradas de esa línea seleccionada; en itinerario: solo las del trayecto)
    const placedLabels: Array<{ x1: number; y1: number; x2: number; y2: number }> = [];
    const epBoxes: Array<{ x1: number; y1: number; x2: number; y2: number }> = [];

    if (hasSelectedRoute && !this.plannedItinerary) {
      // Reservar primero el espacio de etiquetas de Inicio / Fin para evitar solapes
      const tripEndpoints: Array<{ stop: Stop; tag: string }> = [];
      if (this.routeTripStart) tripEndpoints.push({ stop: this.routeTripStart, tag: 'Inicio' });
      if (this.routeTripEnd) tripEndpoints.push({ stop: this.routeTripEnd, tag: 'Fin' });

      ctx.font = '700 11px "Plus Jakarta Sans Variable", "Plus Jakarta Sans", system-ui, sans-serif';
      for (const ep of tripEndpoints) {
        const [x, y] = this.latLonToScreen(ep.stop.lat, ep.stop.lon);
        const label = `${ep.tag} · ${ep.stop.name}`;
        const tw = ctx.measureText(label).width + 14;
        let ly = y - 24;
        let box = { x1: x - tw / 2, y1: ly - 11, x2: x + tw / 2, y2: ly + 11 };
        if (epBoxes.some((b) => !(box.x2 < b.x1 || box.x1 > b.x2 || box.y2 < b.y1 || box.y1 > b.y2))) {
          ly = y + 24;
          box = { x1: x - tw / 2, y1: ly - 11, x2: x + tw / 2, y2: ly + 11 };
        }
        epBoxes.push(box);
        placedLabels.push(box);
      }
    }

    for (const item of this.projectedStops) {
      const { stop, wx, wy } = item;
      if (!this.isStopVisible(stop)) continue;

      const isTripEndpoint =
        hasSelectedRoute &&
        !this.plannedItinerary &&
        ((this.routeTripStart?.id === stop.id && this.routeTripStart?.mode === stop.mode) ||
          (this.routeTripEnd?.id === stop.id && this.routeTripEnd?.mode === stop.mode));
      if (isTripEndpoint) continue;

      const itineraryRole = this.getItineraryKeyStopRole(stop);
      const isSelectedStop = this.selectedStop?.id === stop.id && this.selectedStop?.mode === stop.mode;
      const isHovered = this.hoveredStop?.id === stop.id && this.hoveredStop?.mode === stop.mode;

      const [x, y] = this.worldToScreen(wx, wy);
      if (x < -30 || y < -30 || x > w + 30 || y > h + 30) continue;

      const modeColor = this.getModeColor(stop.mode);

      const baseR =
        itineraryRole === 'mid'
          ? 5.0
          : itineraryRole !== null
            ? 8.5
            : stop.mode === 'metro'
              ? Math.max(7.6, Math.min(11.8, (this.zoom - 9.2) * 1.6))
              : hasSelectedRoute
                ? 7.8
                : Math.max(6.2, Math.min(10.2, (this.zoom - 10.6) * 1.5));

      ctx.globalAlpha = 1;

      if (isSelectedStop) {
        ctx.beginPath();
        ctx.arc(x, y, baseR + 14, 0, Math.PI * 2);
        ctx.fillStyle =
          stop.mode === 'metro'
            ? 'rgba(98, 199, 78, 0.26)'
            : stop.mode === 'interurbano'
              ? 'rgba(78, 141, 199, 0.26)'
              : 'rgba(199, 78, 78, 0.26)';
        ctx.fill();
      }

      ctx.beginPath();
      ctx.arc(x, y, isSelectedStop ? baseR + 4.2 : isHovered ? baseR + 2.8 : baseR, 0, Math.PI * 2);
      ctx.fillStyle =
        itineraryRole === 'mid'
          ? this.darkTheme
            ? '#1a2120'
            : '#ffffff'
          : isSelectedStop
            ? modeColor
            : stop.mode === 'metro'
              ? this.darkTheme
                ? '#1a2120'
                : '#ffffff'
              : modeColor;
      ctx.fill();
      ctx.lineWidth = itineraryRole === 'mid' ? 2.2 : stop.mode === 'metro' ? 3.5 : 2.5;
      ctx.strokeStyle =
        itineraryRole === 'mid'
          ? modeColor
          : stop.mode === 'metro' && !isSelectedStop
            ? modeColor
            : stopBorder;
      ctx.stroke();

      const isKeyItineraryStop =
        itineraryRole === 'board' || itineraryRole === 'alight' || itineraryRole === 'transfer';

      const shouldDrawLabel =
        isKeyItineraryStop ||
        isSelectedStop ||
        isHovered ||
        (!this.plannedItinerary &&
          ((stop.mode === 'metro' && this.zoom >= 13.5) ||
            (hasSelectedRoute && this.zoom >= 14.0) ||
            this.zoom >= 15.8));

      if (shouldDrawLabel) {
        ctx.globalAlpha = 1;
        ctx.font =
          isKeyItineraryStop || isSelectedStop
            ? '700 11.5px "Plus Jakarta Sans Variable", "Plus Jakarta Sans", system-ui, sans-serif'
            : '600 11px "Plus Jakarta Sans Variable", "Plus Jakarta Sans", system-ui, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';

        let text = stop.name;
        if (itineraryRole === 'board') text = `Sube · ${stop.name}`;
        else if (itineraryRole === 'alight') text = `Bájate · ${stop.name}`;
        else if (itineraryRole === 'transfer') text = `Transbordo · ${stop.name}`;

        const tw = ctx.measureText(text).width + 14;
        const lx = x;
        const ly = y - (baseR + 17);
        const box = { x1: lx - tw / 2, y1: ly - 11, x2: lx + tw / 2, y2: ly + 11 };
        const overlaps =
          !isSelectedStop &&
          !isHovered &&
          placedLabels.some((b) => !(box.x2 < b.x1 || box.x1 > b.x2 || box.y2 < b.y1 || box.y1 > b.y2));

        if (!overlaps) {
          placedLabels.push(box);
          ctx.fillStyle = labelBg;
          ctx.beginPath();
          ctx.roundRect(box.x1, box.y1, tw, 22, 6);
          ctx.fill();
          ctx.lineWidth = 1;
          ctx.strokeStyle = labelStroke;
          ctx.stroke();
          ctx.fillStyle = labelText;
          ctx.fillText(text, lx, ly);
        }
      }
    }

    if (hasSelectedRoute && !this.plannedItinerary) {
      // Marcadores destacados de parada inicial (A) y final (B)
      const tripEndpoints: Array<{ stop: Stop; tag: string }> = [];
      if (this.routeTripStart) tripEndpoints.push({ stop: this.routeTripStart, tag: 'Inicio' });
      if (this.routeTripEnd) tripEndpoints.push({ stop: this.routeTripEnd, tag: 'Fin' });

      for (let i = 0; i < tripEndpoints.length; i++) {
        const ep = tripEndpoints[i];
        const [x, y] = this.latLonToScreen(ep.stop.lat, ep.stop.lon);
        if (x < -40 || y < -40 || x > w + 40 || y > h + 40) continue;

        ctx.beginPath();
        ctx.arc(x, y, 16, 0, Math.PI * 2);
        ctx.fillStyle = this.darkTheme ? 'rgba(128, 213, 212, 0.24)' : 'rgba(0, 106, 106, 0.18)';
        ctx.fill();

        ctx.beginPath();
        ctx.arc(x, y, 10, 0, Math.PI * 2);
        ctx.fillStyle = this.darkTheme ? '#80d5d4' : '#006a6a';
        ctx.fill();
        ctx.lineWidth = 2.5;
        ctx.strokeStyle = this.darkTheme ? '#0e1514' : '#ffffff';
        ctx.stroke();

        ctx.fillStyle = this.darkTheme ? '#003737' : '#ffffff';
        ctx.font = '700 9.5px "JetBrains Mono Variable", "JetBrains Mono", monospace';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(ep.tag === 'Inicio' ? 'A' : 'B', x, y + 0.5);

        ctx.font = '700 11px "Plus Jakarta Sans Variable", "Plus Jakarta Sans", system-ui, sans-serif';
        const label = `${ep.tag} · ${ep.stop.name}`;
        const box = epBoxes[i];
        if (box) {
          const ly = (box.y1 + box.y2) / 2;
          ctx.fillStyle = labelBg;
          ctx.beginPath();
          ctx.roundRect(box.x1, box.y1, box.x2 - box.x1, 22, 8);
          ctx.fill();
          ctx.lineWidth = 1;
          ctx.strokeStyle = labelStroke;
          ctx.stroke();
          ctx.fillStyle = labelText;
          ctx.fillText(label, x, ly);
        }
      }
    }

    // Marcadores de Salida (O) y Destino (D) del planificador multimodal
    if (this.plannedOrigin || this.plannedDestination) {
      const plannerPts: Array<{ pt: PlannerPoint; code: string; tag: string }> = [];
      if (this.plannedOrigin) plannerPts.push({ pt: this.plannedOrigin, code: 'O', tag: 'Salida' });
      if (this.plannedDestination) {
        plannerPts.push({ pt: this.plannedDestination, code: 'D', tag: 'Destino' });
      }

      for (const item of plannerPts) {
        const [x, y] = this.latLonToScreen(item.pt.lat, item.pt.lon);
        if (x < -40 || y < -40 || x > w + 40 || y > h + 40) continue;

        const isDest = item.code === 'D';
        ctx.beginPath();
        ctx.arc(x, y, 16, 0, Math.PI * 2);
        ctx.fillStyle = this.darkTheme ? 'rgba(128, 213, 212, 0.24)' : 'rgba(0, 106, 106, 0.18)';
        ctx.fill();

        ctx.beginPath();
        ctx.arc(x, y, 10.5, 0, Math.PI * 2);
        ctx.fillStyle = isDest
          ? this.darkTheme
            ? '#dde4e2'
            : '#161d1c'
          : this.darkTheme
            ? '#80d5d4'
            : '#006a6a';
        ctx.fill();
        ctx.lineWidth = 2.5;
        ctx.strokeStyle = this.darkTheme ? '#0e1514' : '#ffffff';
        ctx.stroke();

        ctx.fillStyle = isDest
          ? this.darkTheme
            ? '#0e1514'
            : '#ffffff'
          : this.darkTheme
            ? '#003737'
            : '#ffffff';
        ctx.font = '700 9.5px "JetBrains Mono Variable", "JetBrains Mono", monospace';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(item.code, x, y + 0.5);

        ctx.font = '700 11px "Plus Jakarta Sans Variable", "Plus Jakarta Sans", system-ui, sans-serif';
        const shortName = item.pt.label.length > 22 ? `${item.pt.label.slice(0, 21)}…` : item.pt.label;
        const label = `${item.tag} · ${shortName}`;
        const tw = ctx.measureText(label).width + 14;
        let ly = y + 23;
        let box = { x1: x - tw / 2, y1: ly - 11, x2: x + tw / 2, y2: ly + 11 };
        if (placedLabels.some((b) => !(box.x2 < b.x1 || box.x1 > b.x2 || box.y2 < b.y1 || box.y1 > b.y2))) {
          ly = y - 24;
          box = { x1: x - tw / 2, y1: ly - 11, x2: x + tw / 2, y2: ly + 11 };
        }
        placedLabels.push(box);
        ctx.fillStyle = labelBg;
        ctx.beginPath();
        ctx.roundRect(box.x1, box.y1, tw, 22, 8);
        ctx.fill();
        ctx.lineWidth = 1;
        ctx.strokeStyle = labelStroke;
        ctx.stroke();
        ctx.fillStyle = labelText;
        ctx.fillText(label, x, ly);
      }
    }

    ctx.globalAlpha = 1;

    // Vehículos interurbanos en ruta (Azul Interurbano)
    for (const v of this.vehicles) {
      const [vx, vy] = this.latLonToScreen(v.lat, v.lon);
      if (vx < -20 || vy < -20 || vx > w + 20 || vy > h + 20) continue;
      ctx.beginPath();
      ctx.arc(vx, vy, 10, 0, Math.PI * 2);
      ctx.fillStyle = '#4E8DC7';
      ctx.fill();
      ctx.lineWidth = 2.4;
      ctx.strokeStyle = stopBorder;
      ctx.stroke();

      ctx.fillStyle = '#ffffff';
      ctx.font = '700 8.5px "JetBrains Mono Variable", "JetBrains Mono", monospace';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('BUS', vx, vy + 0.5);
    }

    // Ubicación del usuario (Adriatic Teal primary)
    if (this.userLocation) {
      const [ux, uy] = this.latLonToScreen(this.userLocation.lat, this.userLocation.lon);
      ctx.beginPath();
      ctx.arc(ux, uy, 17, 0, Math.PI * 2);
      ctx.fillStyle = this.darkTheme ? 'rgba(128, 213, 212, 0.24)' : 'rgba(0, 106, 106, 0.2)';
      ctx.fill();

      ctx.beginPath();
      ctx.arc(ux, uy, 7.5, 0, Math.PI * 2);
      ctx.fillStyle = this.darkTheme ? '#80d5d4' : '#006a6a';
      ctx.fill();
      ctx.lineWidth = 2.5;
      ctx.strokeStyle = this.darkTheme ? '#0e1514' : '#ffffff';
      ctx.stroke();
    }

    ctx.restore();
    this.updateScaleBar();
  }
}
