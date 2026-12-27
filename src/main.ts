import '@fontsource-variable/plus-jakarta-sans';
import '@fontsource-variable/jetbrains-mono';
import './index.css';
import { fetchLineVehicles, fetchStopArrivals, loadNetworkData } from './api';
import { GranadaTransitMap } from './map';
import { initOnlineStatus, initPWAInstall, initServiceWorker } from './pwa';
import { buildOrderedDirections, estimateRouteTrip, extractPolylineSegment } from './routeOrder';
import {
  buildTransitGraph,
  geocodePlacesGranada,
  reverseGeocodePoint,
  searchOfflinePlaces,
  solveFastestRoutes,
  type PlaceSuggestion,
  type TransitGraph,
} from './tripPlanner';
import type {
  PlannedItinerary,
  PlannedRideLeg,
  PlannerPoint,
  Route,
  Stop,
  StopArrivalsResult,
  TransitMode,
  VehicleItem,
} from './types';

type ActiveTab = 'explorar' | 'lineas' | 'favoritos';
type ModeFilter = 'todos' | TransitMode;
type SheetSnap = 'peek' | 'half' | 'full';

interface FavPreviewEntry {
  fetchedAt: number;
  loading: boolean;
  result: StopArrivalsResult | null;
}

interface AppState {
  tab: ActiveTab;
  modeFilter: ModeFilter;
  query: string;
  modalQuery: string;
  modalOpen: boolean;
  stops: Stop[];
  routes: Route[];
  routesByKey: Map<string, Route>;
  stopsByKey: Map<string, Stop>;
  selectedStop: Stop | null;
  selectedRoute: Route | null;
  selectedRouteDir: number;
  routeTripStartKey: string | null;
  routeTripEndKey: string | null;
  routeTripPickTarget: 'start' | 'end' | null;
  arrivals: StopArrivalsResult | null;
  arrivalsLoading: boolean;
  lineVehicles: VehicleItem[];
  favorites: Set<string>;
  favoriteLabels: Map<string, string>;
  editingFavLabelKey: string | null;
  favPreviews: Map<string, FavPreviewEntry>;
  userPos: { lat: number; lon: number } | null;
  locating: boolean;
  locationError: string | null;
  sheetSnap: SheetSnap;
  darkTheme: boolean;
  transitGraph: TransitGraph | null;
  plannerOpen: boolean;
  plannerOrigin: PlannerPoint | null;
  plannerDest: PlannerPoint | null;
  plannerOriginQuery: string;
  plannerDestQuery: string;
  plannerActiveField: 'origin' | 'destination' | null;
  plannerPickTarget: 'origin' | 'destination' | null;
  plannerSuggestions: PlaceSuggestion[];
  plannerGeocodeLoading: boolean;
  plannerItineraries: PlannedItinerary[];
  plannerSelectedIdx: number;
  plannerWalkOnlyMinutes: number;
  plannerWalkOnlyMeters: number;
}

const APP_NAME = 'Transporte by XivIoT';
const DEFAULT_DOC_TITLE = 'Transporte by XivIoT – Horarios Bus y Metro Granada';
const SUITE_URL = 'https://xiviot.com/';
const CANONICAL_BASE_URL = 'https://xiviot.com/transporte/';
const KOFI_URL = 'https://ko-fi.com/U1D02BMLEE';
const FAVS_KEY = 'granada_mueve_favoritos_v1';
const FAV_LABELS_KEY = 'granada_mueve_fav_labels_v1';
const THEME_KEY = 'xiviot-theme';
const LEGACY_THEME_KEY = 'granada_mueve_tema_v1';
const PRESET_FAV_LABELS = ['Casa', 'Trabajo', 'Uni'] as const;

// Colores semánticos de red de Granada (Metro, Interurbano, Urbano)
const MODE_COLORS: Record<TransitMode, string> = {
  metro: '#62C74E',
  interurbano: '#4E8DC7',
  urbano: '#C74E4E',
};

function normalizeText(str: string): string {
  return str
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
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

function formatDistance(meters: number): string {
  if (meters < 1000) return `${Math.round(meters)} m`;
  return `${(meters / 1000).toFixed(1)} km`;
}

function walkingMinutes(meters: number): string {
  const mins = Math.max(1, Math.round(meters / 75));
  return `${mins} min a pie`;
}

function modeLabel(mode: TransitMode): string {
  if (mode === 'metro') return 'Metro';
  if (mode === 'urbano') return 'Bus Urbano';
  return 'Interurbano';
}

function modeAccentColor(mode: TransitMode): string {
  return MODE_COLORS[mode];
}

function formatMinutes(min: number): string {
  if (min <= 0) return 'En parada';
  if (min === 1) return '1 min';
  return `${min} min`;
}

// Iconos SVG minimalistas de trazo fino con width/height explícitos
function svgIcon(name: string, cls = 'w-5 h-5', px = 20): string {
  const base = `width="${px}" height="${px}" class="${cls} shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"`;
  switch (name) {
    case 'search':
      return `<svg ${base}><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg>`;
    case 'close':
      return `<svg ${base}><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>`;
    case 'chevron-down':
      return `<svg ${base}><path d="m6 9 6 6 6-6"/></svg>`;
    case 'chevron-right':
      return `<svg ${base}><path d="m9 18 6-6-6-6"/></svg>`;
    case 'chevron-left':
      return `<svg ${base}><path d="m15 18-6-6 6-6"/></svg>`;
    case 'moon':
      return `<svg ${base}><path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/></svg>`;
    case 'sun':
      return `<svg ${base}><circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="m4.93 4.93 1.41 1.41"/><path d="m17.66 17.66 1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="m6.34 17.66-1.41 1.41"/><path d="m19.07 4.93-1.41 1.41"/></svg>`;
    case 'routes':
      return `<svg ${base}><circle cx="6" cy="19" r="3"/><path d="M9 19h8.5a3.5 3.5 0 0 0 0-7h-11a3.5 3.5 0 0 1 0-7H15"/><circle cx="18" cy="5" r="3"/></svg>`;
    case 'locate':
      return `<svg ${base}><circle cx="12" cy="12" r="3"/><path d="M12 2v3"/><path d="M12 19v3"/><path d="M2 12h3"/><path d="M19 12h3"/><circle cx="12" cy="12" r="7"/></svg>`;
    case 'download':
      return `<svg ${base}><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>`;
    case 'plus':
      return `<svg ${base}><path d="M12 5v14"/><path d="M5 12h14"/></svg>`;
    case 'minus':
      return `<svg ${base}><path d="M5 12h14"/></svg>`;
    case 'reset':
      return `<svg ${base}><path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/></svg>`;
    case 'compass':
      return `<svg ${base}><circle cx="12" cy="12" r="10"/><polygon points="16.24 7.76 14.12 14.12 7.76 16.24 9.88 9.88 16.24 7.76"/></svg>`;
    case 'bus':
      return `<svg ${base}><rect x="4" y="3" width="16" height="14" rx="3"/><path d="M4 11h16"/><path d="M8 17v2"/><path d="M16 17v2"/><circle cx="8" cy="14" r="1"/><circle cx="16" cy="14" r="1"/></svg>`;
    case 'star':
      return `<svg ${base}><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>`;
    case 'star-filled':
      return `<svg width="${px}" height="${px}" class="${cls} shrink-0" viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>`;
    case 'share':
      return `<svg ${base}><circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><path d="m8.59 13.51 6.83 3.98"/><path d="m15.41 6.51-6.82 3.98"/></svg>`;
    case 'message':
      return `<svg ${base}><path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"/></svg>`;
    case 'home':
      return `<svg ${base}><path d="M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><polyline points="9 22 9 12 15 12 15 22"/></svg>`;
    case 'briefcase':
      return `<svg ${base}><rect width="20" height="14" x="2" y="7" rx="2"/><path d="M16 21V5a2 2 0 0 0-2-2h-4a2 2 0 0 0-2 2v16"/></svg>`;
    case 'cap':
      return `<svg ${base}><path d="M22 10v6M2 10l10-5 10 5-10 5z"/><path d="M6 12v5c3 3 9 3 12 0v-5"/></svg>`;
    case 'tag':
      return `<svg ${base}><path d="M12 2H2v10l9.29 9.29c.94.94 2.48.94 3.42 0l6.58-6.58c.94-.94.94-2.48 0-3.42L12 2Z"/><path d="M7 7h.01"/></svg>`;
    case 'edit':
      return `<svg ${base}><path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/></svg>`;
    case 'refresh':
      return `<svg ${base}><path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16"/><path d="M16 16h5v5"/></svg>`;
    case 'wifi':
      return `<svg ${base}><path d="M5 12.55a11 11 0 0 1 14.08 0"/><path d="M1.42 9a16 16 0 0 1 21.16 0"/><path d="M8.53 16.11a6 6 0 0 1 6.95 0"/><line x1="12" x2="12.01" y1="20" y2="20"/></svg>`;
    case 'wifi-off':
      return `<svg ${base}><line x1="2" x2="22" y1="2" y2="22"/><path d="M8.5 16.5a5 5 0 0 1 7 0"/><path d="M2 8.82a15 15 0 0 1 4.17-2.65"/><path d="M10.66 5c4.01-.36 8.14.9 11.34 3.76"/><path d="M16.85 11.25a10 10 0 0 1 2.22 1.68"/><path d="M5 13a10 10 0 0 1 5.24-2.76"/><line x1="12" x2="12.01" y1="20" y2="20"/></svg>`;
    case 'alert':
      return `<svg ${base}><circle cx="12" cy="12" r="10"/><line x1="12" x2="12" y1="8" y2="12"/><line x1="12" x2="12.01" y1="16" y2="16"/></svg>`;
    case 'kofi':
      return `<svg ${base}><path d="M17 8h1.5a2.5 2.5 0 0 1 0 5H17"/><path d="M3 8h14v7a4 4 0 0 1-4 4H7a4 4 0 0 1-4-4V8Z"/><path d="M10 14.5s-2.2-1.3-2.2-2.8a1.3 1.3 0 0 1 2.2-.9 1.3 1.3 0 0 1 2.2.9c0 1.5-2.2 2.8-2.2 2.8Z"/></svg>`;
    case 'arrow-left':
      return `<svg ${base}><path d="m12 19-7-7 7-7"/><path d="M19 12H5"/></svg>`;
    case 'clock':
      return `<svg ${base}><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>`;
    case 'swap':
      return `<svg ${base}><path d="m21 16-4 4-4-4"/><path d="M17 20V4"/><path d="m3 8 4-4 4 4"/><path d="M7 4v16"/></svg>`;
    case 'map-pin':
      return `<svg ${base}><path d="M20 10c0 6-8 12-8 12s-8-6-8-12a8 8 0 0 1 16 0Z"/><circle cx="12" cy="10" r="3"/></svg>`;
    case 'flag':
      return `<svg ${base}><path d="M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1z"/><line x1="4" x2="4" y1="22" y2="15"/></svg>`;
    case 'arrow-right':
      return `<svg ${base}><path d="M5 12h14"/><path d="m12 5 7 7-7 7"/></svg>`;
    case 'walk':
      return `<svg ${base}><circle cx="13" cy="4" r="2"/><path d="m10 21 2-6 3 2v4"/><path d="m9 11 2-3 4 2 3-1"/><path d="m6 15 3-4"/></svg>`;
    default:
      return '';
  }
}

function renderSuiteBackLink(sizeClass = 'min-h-[44px] px-3.5', label = 'Suite'): string {
  return `
    <a
      href="${SUITE_URL}"
      aria-label="Volver a la Suite XivIoT"
      class="${sizeClass} rounded-full inline-flex items-center gap-1.5 bg-[var(--md-surface-container-low)] border border-[var(--md-outline-variant)]/50 text-[var(--md-on-surface)] hover:bg-[var(--md-surface-container-high)] text-xs font-semibold whitespace-nowrap shrink-0 active:scale-[0.98] md-transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--md-primary)]"
    >
      ${svgIcon('arrow-left', 'w-4 h-4', 16)}
      <span>${label}</span>
    </a>
  `;
}

function favLabelIconName(label: string): string {
  const norm = normalizeText(label);
  if (norm === 'casa') return 'home';
  if (norm === 'trabajo') return 'briefcase';
  if (norm === 'uni' || norm === 'universidad') return 'cap';
  return 'tag';
}

function loadFavorites(): Set<string> {
  try {
    const raw = localStorage.getItem(FAVS_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? new Set(parsed.map(String)) : new Set();
  } catch {
    return new Set();
  }
}

function saveFavorites(favs: Set<string>) {
  try {
    localStorage.setItem(FAVS_KEY, JSON.stringify(Array.from(favs)));
  } catch {
    // ignorar si el almacenamiento está lleno
  }
}

function loadFavoriteLabels(): Map<string, string> {
  try {
    const raw = localStorage.getItem(FAV_LABELS_KEY);
    if (!raw) return new Map();
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') return new Map();
    const map = new Map<string, string>();
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'string' && v.trim()) {
        map.set(k, v.trim().slice(0, 24));
      }
    }
    return map;
  } catch {
    return new Map();
  }
}

function saveFavoriteLabels(labels: Map<string, string>) {
  try {
    const obj: Record<string, string> = {};
    for (const [k, v] of labels.entries()) {
      if (v.trim()) obj[k] = v.trim().slice(0, 24);
    }
    localStorage.setItem(FAV_LABELS_KEY, JSON.stringify(obj));
  } catch {
    // ignorar si el almacenamiento está lleno
  }
}

function formatFavLabelInfo(label?: string): { iconName: string; text: string } | null {
  if (!label) return null;
  const norm = normalizeText(label);
  if (norm === 'casa') return { iconName: 'home', text: 'Casa' };
  if (norm === 'trabajo') return { iconName: 'briefcase', text: 'Trabajo' };
  if (norm === 'uni' || norm === 'universidad') return { iconName: 'cap', text: label };
  return { iconName: 'tag', text: label };
}

function stopKey(stop: Stop): string {
  return `${stop.mode}:${stop.id}`;
}

function routeKey(route: Route): string {
  return `${route.mode}:${route.id}`;
}

function buildShareLink(param: 'parada' | 'linea', value: string): string {
  const base = `${window.location.origin}${window.location.pathname}`;
  const url = new URL(base);
  url.searchParams.set(param, value);
  return url.toString();
}

function buildWhatsAppShareHref(text: string, url: string): string {
  return `https://wa.me/?text=${encodeURIComponent(`${text}\n${url}`)}`;
}

function buildAppShell(): string {
  const logoSrc = `${import.meta.env.BASE_URL}pwa-192x192.png`;
  return `
    <div class="relative h-[100dvh] w-full overflow-hidden bg-[var(--md-surface)] text-[var(--md-on-surface)] lg:flex">
      <!-- Navigation Rail fija a la izquierda en Escritorio / ChromeOS Flex (lg+) -->
      <nav
        aria-label="Navegación principal"
        class="hidden lg:flex lg:flex-col lg:items-center lg:justify-between w-[88px] shrink-0 h-dvh sticky top-0 py-4 px-2 bg-[var(--md-surface-container-low)] border-r border-[var(--md-outline-variant)]/45 z-30"
      >
        <div class="flex flex-col items-center gap-5 w-full">
          <a
            href="${import.meta.env.BASE_URL}"
            id="brand-reset"
            aria-label="${APP_NAME} — Inicio"
            title="${APP_NAME}"
            class="inline-flex items-center justify-center rounded-2xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--md-primary)] active:scale-[0.97] md-transition"
          >
            <img src="${logoSrc}" alt="${APP_NAME}" width="44" height="44" class="h-11 w-11 rounded-2xl object-cover shrink-0 border border-[var(--md-outline-variant)]/40" />
          </a>

          <div class="flex flex-col items-center gap-2 w-full">
            <button
              type="button"
              data-nav="explorar"
              class="nav-link group w-full flex flex-col items-center gap-1 py-1 rounded-2xl cursor-pointer active:scale-[0.97] md-transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--md-primary)]"
            >
              <span class="nav-pill w-14 h-8 rounded-full flex items-center justify-center md-transition">${svgIcon('compass', 'w-5 h-5', 20)}</span>
              <span class="text-[11px] font-semibold leading-none whitespace-nowrap">Explorar</span>
            </button>
            <button
              type="button"
              data-nav-planner="true"
              class="nav-planner-btn group w-full flex flex-col items-center gap-1 py-1 rounded-2xl cursor-pointer active:scale-[0.97] md-transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--md-primary)]"
            >
              <span class="nav-pill w-14 h-8 rounded-full flex items-center justify-center md-transition">${svgIcon('routes', 'w-5 h-5', 20)}</span>
              <span class="text-[11px] font-semibold leading-none whitespace-nowrap">Rutas</span>
            </button>
            <button
              type="button"
              data-nav="lineas"
              class="nav-link group w-full flex flex-col items-center gap-1 py-1 rounded-2xl cursor-pointer active:scale-[0.97] md-transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--md-primary)]"
            >
              <span class="nav-pill w-14 h-8 rounded-full flex items-center justify-center md-transition">${svgIcon('bus', 'w-5 h-5', 20)}</span>
              <span class="text-[11px] font-semibold leading-none whitespace-nowrap">Líneas</span>
            </button>
            <button
              type="button"
              data-nav="favoritos"
              class="nav-link group w-full flex flex-col items-center gap-1 py-1 rounded-2xl cursor-pointer active:scale-[0.97] md-transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--md-primary)]"
            >
              <span class="nav-pill w-14 h-8 rounded-full flex items-center justify-center md-transition">${svgIcon('star', 'w-5 h-5', 20)}</span>
              <span class="text-[11px] font-semibold leading-none whitespace-nowrap">Favoritos</span>
            </button>
          </div>
        </div>

        <div class="flex flex-col items-center gap-2 w-full">
          <button
            id="pwa-install-btn-rail"
            type="button"
            title="Instalar aplicación"
            aria-label="Instalar aplicación"
            class="hidden h-11 w-11 rounded-full items-center justify-center text-[var(--md-on-surface-variant)] hover:bg-[var(--md-surface-container-high)] hover:text-[var(--md-on-surface)] active:scale-[0.97] md-transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--md-primary)]"
          >
            ${svgIcon('download', 'w-5 h-5', 20)}
          </button>
          <button
            id="theme-toggle-rail"
            type="button"
            aria-label="Cambiar tema claro u oscuro"
            title="Cambiar tema claro u oscuro"
            class="h-11 w-11 rounded-full flex items-center justify-center text-[var(--md-on-surface-variant)] hover:bg-[var(--md-surface-container-high)] hover:text-[var(--md-on-surface)] active:scale-[0.97] md-transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--md-primary)]"
          >
            <span class="theme-icon-moon">${svgIcon('moon', 'w-5 h-5', 20)}</span>
            <span class="theme-icon-sun hidden">${svgIcon('sun', 'w-5 h-5', 20)}</span>
          </button>
          <a
            href="${KOFI_URL}"
            target="_blank"
            rel="noopener noreferrer"
            title="Apoyar en Ko-fi"
            aria-label="Donación en Ko-fi"
            class="h-11 w-11 rounded-full inline-flex items-center justify-center text-[var(--md-on-surface-variant)] hover:bg-[var(--md-surface-container-high)] hover:text-[var(--md-primary)] active:scale-[0.97] md-transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--md-primary)]"
          >
            ${svgIcon('kofi', 'w-5 h-5', 20)}
          </a>
          <a
            href="${SUITE_URL}"
            title="Volver a la Suite XivIoT"
            aria-label="Volver a la Suite XivIoT"
            class="w-full min-h-[44px] flex flex-col items-center justify-center gap-0.5 rounded-2xl text-[var(--md-on-surface-variant)] hover:bg-[var(--md-surface-container-high)] hover:text-[var(--md-on-surface)] active:scale-[0.97] md-transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--md-primary)]"
          >
            ${svgIcon('arrow-left', 'w-4 h-4', 16)}
            <span class="text-[10px] font-semibold leading-none whitespace-nowrap">Suite</span>
          </a>
        </div>
      </nav>

      <!-- Top App Bar compacta en Móvil y Tablet (< lg) -->
      <header class="lg:hidden fixed inset-x-0 top-0 z-30 pt-safe md-glass border-b border-[var(--md-outline-variant)]/40">
        <div class="h-14 px-3 flex items-center justify-between gap-2">
          <a
            href="${import.meta.env.BASE_URL}"
            id="brand-reset-mobile"
            aria-label="${APP_NAME} — Inicio"
            class="min-w-0 inline-flex items-center gap-2.5 rounded-full pr-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--md-primary)] active:scale-[0.98] md-transition"
          >
            <img src="${logoSrc}" alt="${APP_NAME}" width="32" height="32" class="h-8 w-8 rounded-xl object-cover shrink-0 border border-[var(--md-outline-variant)]/40" />
            <span class="text-[15px] font-bold tracking-tight text-[var(--md-on-surface)] truncate">${APP_NAME}</span>
          </a>

          <div class="flex items-center gap-1 shrink-0">
            <button
              id="pwa-install-btn"
              type="button"
              title="Instalar aplicación"
              aria-label="Instalar aplicación"
              class="hidden h-11 w-11 rounded-full items-center justify-center text-[var(--md-on-surface)] hover:bg-[var(--md-surface-container-high)] active:scale-[0.97] md-transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--md-primary)]"
            >
              ${svgIcon('download', 'w-5 h-5', 20)}
            </button>
            <button
              id="theme-toggle"
              type="button"
              aria-label="Cambiar tema claro u oscuro"
              title="Cambiar tema claro u oscuro"
              class="h-11 w-11 rounded-full flex items-center justify-center text-[var(--md-on-surface)] hover:bg-[var(--md-surface-container-high)] active:scale-[0.97] md-transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--md-primary)]"
            >
              <span class="theme-icon-moon">${svgIcon('moon', 'w-5 h-5', 20)}</span>
              <span class="theme-icon-sun hidden">${svgIcon('sun', 'w-5 h-5', 20)}</span>
            </button>
            <a
              href="${SUITE_URL}"
              aria-label="Volver a la Suite XivIoT"
              title="Volver a la Suite"
              class="h-11 w-11 rounded-full inline-flex items-center justify-center text-[var(--md-on-surface-variant)] hover:bg-[var(--md-surface-container-high)] hover:text-[var(--md-on-surface)] active:scale-[0.97] md-transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--md-primary)]"
            >
              ${svgIcon('arrow-left', 'w-5 h-5', 20)}
            </a>
          </div>
        </div>
      </header>

      <!-- Área Principal Interactiva (Mapa a la derecha en Escritorio, fondo completo en Móvil) -->
      <main class="relative flex-1 h-full w-full overflow-hidden bg-[var(--md-surface)] lg:order-2">
        <!-- Capa mapa base en escala de grises -->
        <canvas id="map-basemap" class="absolute inset-0 block w-full h-full pointer-events-none grayscale"></canvas>
        <!-- Capa interactiva transparente -->
        <canvas id="transit-map" class="relative block w-full h-full touch-none select-none"></canvas>

        <!-- Barra Flotante Superior sobre el Mapa (en móvil bajo Top App Bar) -->
        <div class="pointer-events-none absolute inset-x-0 top-[calc(56px+env(safe-area-inset-top,0px))] lg:top-0 z-20">
          <div class="mx-auto max-w-4xl px-3 md:px-6 pt-2.5 lg:pt-4 flex flex-col gap-2">
            <!-- Fila 1: Selector / buscador rápido + acciones -->
            <div class="flex items-center justify-between gap-2">
              <button
                id="btn-open-quick-modal"
                type="button"
                aria-label="Abrir buscador y selector rápido"
                class="pointer-events-auto min-h-[44px] min-w-0 max-w-md px-4 inline-flex items-center gap-2.5 rounded-full md-glass border border-[var(--md-outline-variant)]/55 text-[var(--md-on-surface)] hover:bg-[var(--md-surface-container-lowest)] active:scale-[0.98] md-transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--md-primary)]"
              >
                <span class="text-[var(--md-on-surface-variant)]">${svgIcon('search', 'w-4 h-4', 16)}</span>
                <span id="quick-selector-label" class="text-[13.5px] sm:text-sm font-semibold truncate">Granada · Red de transporte</span>
                <span class="text-[var(--md-on-surface-variant)]">${svgIcon('chevron-down', 'w-4 h-4', 16)}</span>
              </button>

              <div class="pointer-events-auto flex items-center gap-1.5 shrink-0">
                <button
                  id="btn-open-planner"
                  type="button"
                  title="Cómo llegar · Calcular ruta en Bus y Metro"
                  aria-label="Cómo llegar"
                  class="hidden lg:inline-flex h-11 px-4 rounded-full items-center justify-center gap-2 bg-[var(--md-primary)] text-[var(--md-on-primary)] hover:opacity-92 text-xs font-semibold whitespace-nowrap active:scale-[0.98] md-transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--md-primary)] focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--md-surface)]"
                >
                  ${svgIcon('routes', 'w-4 h-4', 16)}
                  <span>Cómo llegar</span>
                </button>
                <button
                  id="btn-locate"
                  type="button"
                  title="Mi ubicación y paradas cercanas"
                  aria-label="Mi ubicación"
                  class="h-11 w-11 rounded-full flex items-center justify-center md-glass border border-[var(--md-outline-variant)]/55 text-[var(--md-on-surface)] hover:bg-[var(--md-surface-container-lowest)] active:scale-[0.97] md-transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--md-primary)]"
                >
                  ${svgIcon('locate', 'w-5 h-5', 20)}
                </button>
              </div>
            </div>

            <!-- Fila 2: Filtro segmentado de modo (deslizable horizontalmente sin barra visible) -->
            <div class="flex items-center gap-2 overflow-x-auto native-scroll pb-0.5">
              <div
                class="pointer-events-auto inline-flex gap-1 p-1 rounded-full md-glass border border-[var(--md-outline-variant)]/55 shrink-0"
                role="group"
                aria-label="Filtro de red de transporte"
              >
                <button
                  type="button"
                  data-mode="todos"
                  class="mode-btn min-h-[38px] px-3.5 sm:px-4 rounded-full text-xs sm:text-[13px] font-semibold whitespace-nowrap flex items-center justify-center gap-1.5 active:scale-[0.98] md-transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--md-primary)]"
                >
                  Todos
                </button>
                <button
                  type="button"
                  data-mode="urbano"
                  class="mode-btn min-h-[38px] px-3 sm:px-4 rounded-full text-xs sm:text-[13px] font-semibold whitespace-nowrap flex items-center justify-center gap-1.5 active:scale-[0.98] md-transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--md-primary)]"
                >
                  <span class="w-2.5 h-2.5 rounded-full shrink-0" style="background-color:${MODE_COLORS.urbano}"></span>
                  <span>Urbano</span>
                </button>
                <button
                  type="button"
                  data-mode="interurbano"
                  class="mode-btn min-h-[38px] px-3 sm:px-4 rounded-full text-xs sm:text-[13px] font-semibold whitespace-nowrap flex items-center justify-center gap-1.5 active:scale-[0.98] md-transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--md-primary)]"
                >
                  <span class="w-2.5 h-2.5 rounded-full shrink-0" style="background-color:${MODE_COLORS.interurbano}"></span>
                  <span>Interurbano</span>
                </button>
                <button
                  type="button"
                  data-mode="metro"
                  class="mode-btn min-h-[38px] px-3 sm:px-4 rounded-full text-xs sm:text-[13px] font-semibold whitespace-nowrap flex items-center justify-center gap-1.5 active:scale-[0.98] md-transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--md-primary)]"
                >
                  <span class="w-2.5 h-2.5 rounded-full shrink-0" style="background-color:${MODE_COLORS.metro}"></span>
                  <span>Metro</span>
                </button>
              </div>
            </div>

            <!-- Banner de selección de punto en el mapa -->
            <div id="map-pick-banner" class="hidden pointer-events-auto self-start">
              <div class="inline-flex items-center gap-2.5 pl-4 pr-1.5 py-1 rounded-full bg-[var(--md-primary)] text-[var(--md-on-primary)] text-xs font-semibold">
                ${svgIcon('map-pin', 'w-4 h-4', 16)}
                <span id="map-pick-banner-text">Toca un punto en el mapa</span>
                <button
                  id="btn-cancel-map-pick"
                  type="button"
                  class="min-h-[36px] px-3 rounded-full bg-[var(--md-on-primary)]/18 hover:bg-[var(--md-on-primary)]/28 text-xs font-bold cursor-pointer active:scale-[0.97] md-transition"
                >
                  Cancelar
                </button>
              </div>
            </div>

            <!-- Aviso Offline semántico M3 (con icono + texto explícito) -->
            <div id="offline-banner" class="hidden pointer-events-auto self-start">
              <div class="inline-flex items-center gap-2 px-3.5 py-1.5 rounded-full bg-[var(--md-warning-container)] text-[var(--md-on-warning-container)] border border-[var(--md-warning)]/30 text-xs font-semibold">
                ${svgIcon('wifi-off', 'w-3.5 h-3.5', 14)}
                <span id="offline-banner-text">Offline · Sin conexión</span>
              </div>
            </div>
          </div>
        </div>

        <!-- Tooltip flotante en escritorio -->
        <div
          id="map-tooltip"
          class="hidden pointer-events-none absolute top-0 left-0 z-20 px-3 py-1.5 rounded-full bg-[var(--md-on-surface)] text-[var(--md-surface)] text-xs font-semibold max-w-[280px] truncate"
        ></div>

        <!-- Leyenda en escritorio (inferior izquierda) -->
        <div class="hidden lg:flex items-center gap-4 absolute bottom-4 left-4 z-20 px-4 py-2 rounded-full md-glass border border-[var(--md-outline-variant)]/50 text-xs font-medium text-[var(--md-on-surface-variant)]">
          <span class="flex items-center gap-1.5"><span class="w-2.5 h-2.5 rounded-full inline-block" style="background-color:${MODE_COLORS.urbano}"></span>Bus Urbano</span>
          <span class="flex items-center gap-1.5"><span class="w-2.5 h-2.5 rounded-full inline-block" style="background-color:${MODE_COLORS.interurbano}"></span>Interurbano</span>
          <span class="flex items-center gap-1.5"><span class="w-2.5 h-2.5 rounded-full inline-block" style="background-color:${MODE_COLORS.metro}"></span>Metro</span>
        </div>

        <!-- Controles flotantes secundarios en esquina inferior derecha en escritorio -->
        <div class="hidden lg:flex flex-col items-end gap-2 absolute bottom-4 right-4 z-20">
          <div class="flex flex-col gap-1.5">
            <button
              id="btn-zoom-in"
              type="button"
              aria-label="Acercar mapa"
              title="Acercar mapa"
              class="h-11 w-11 rounded-full flex items-center justify-center md-glass border border-[var(--md-outline-variant)]/55 text-[var(--md-on-surface)] hover:bg-[var(--md-surface-container-lowest)] active:scale-[0.97] md-transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--md-primary)]"
            >
              ${svgIcon('plus', 'w-5 h-5', 20)}
            </button>
            <button
              id="btn-zoom-out"
              type="button"
              aria-label="Alejar mapa"
              title="Alejar mapa"
              class="h-11 w-11 rounded-full flex items-center justify-center md-glass border border-[var(--md-outline-variant)]/55 text-[var(--md-on-surface)] hover:bg-[var(--md-surface-container-lowest)] active:scale-[0.97] md-transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--md-primary)]"
            >
              ${svgIcon('minus', 'w-5 h-5', 20)}
            </button>
            <button
              id="btn-reset-view"
              type="button"
              title="Centrar en Granada"
              aria-label="Centrar mapa en Granada"
              class="h-11 w-11 rounded-full flex items-center justify-center md-glass border border-[var(--md-outline-variant)]/55 text-[var(--md-on-surface)] hover:bg-[var(--md-surface-container-lowest)] active:scale-[0.97] md-transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--md-primary)]"
            >
              ${svgIcon('reset', 'w-5 h-5', 20)}
            </button>
          </div>

          <div class="flex items-center gap-2">
            <span class="px-2.5 py-1 rounded-full md-glass border border-[var(--md-outline-variant)]/45 text-[10px] font-medium text-[var(--md-on-surface-variant)]">
              © CARTO · OSM
            </span>
            <div
              id="map-scale"
              class="px-2 py-0.5 text-[11px] font-mono-num font-medium text-[var(--md-on-surface)] border-b-2 border-x border-[var(--md-outline)] md-glass text-center"
            >
              500 m
            </div>
          </div>
        </div>
      </main>

      <!-- Panel Lateral (Escritorio lg+) / Bottom Sheet táctil (< lg) -->
      <aside
        id="side-panel"
        class="
          fixed inset-x-0 z-30
          bottom-[calc(64px+env(safe-area-inset-bottom,0px))] lg:bottom-auto
          h-[76dvh] lg:static lg:h-full lg:w-[392px] xl:w-[416px] lg:shrink-0 lg:order-1
          bg-[var(--md-surface-container-lowest)]
          border-t lg:border-t-0 lg:border-r border-[var(--md-outline-variant)]/45
          rounded-t-[28px] lg:rounded-none
          flex flex-col
          sheet-spring lg:transform-none!
        "
      >
        <!-- Cabecera limpia en Escritorio -->
        <div class="hidden lg:flex items-center justify-between gap-3 px-4 pt-4 pb-2 shrink-0">
          <div class="min-w-0">
            <h1 id="desktop-panel-title" class="text-lg font-bold tracking-tight text-[var(--md-on-surface)] truncate">Explorar</h1>
            <p id="desktop-panel-meta" class="text-xs font-mono-num text-[var(--md-on-surface-variant)] truncate">Granada · Red de transporte</p>
          </div>
        </div>

        <!-- Tirador táctil + título breve en Móvil / Tablet -->
        <div
          id="mobile-sheet-drag-zone"
          class="lg:hidden shrink-0 touch-none select-none cursor-grab active:cursor-grabbing px-4 pt-2.5 pb-2.5 border-b border-[var(--md-outline-variant)]/40"
        >
          <div class="mx-auto h-1 w-10 rounded-full bg-[var(--md-outline-variant)] mb-2"></div>
          <div class="flex items-center justify-between gap-3">
            <span id="sheet-title" class="text-[15px] font-bold text-[var(--md-on-surface)] truncate">Explorar</span>
            <span id="sheet-meta" class="text-xs font-mono-num text-[var(--md-on-surface-variant)] shrink-0">Granada</span>
          </div>
        </div>

        <!-- Buscador limpio en forma de píldora M3 -->
        <div id="panel-search-wrap" class="px-4 py-3 shrink-0">
          <div class="relative flex items-center">
            <span class="text-[var(--md-on-surface-variant)] absolute left-4 pointer-events-none">${svgIcon('search', 'w-4 h-4', 16)}</span>
            <input
              id="search-input"
              type="search"
              autocomplete="off"
              placeholder="Buscar parada, código o línea..."
              class="w-full min-h-[46px] pl-11 pr-11 py-2 text-sm font-medium rounded-full bg-[var(--md-surface-container-low)] text-[var(--md-on-surface)] placeholder:text-[var(--md-on-surface-variant)] border border-[var(--md-outline-variant)]/50 focus:border-[var(--md-primary)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--md-primary)]/30 md-transition"
            />
            <button
              id="search-clear"
              type="button"
              aria-label="Limpiar búsqueda"
              class="hidden absolute right-1 min-w-[44px] min-h-[44px] items-center justify-center text-[var(--md-on-surface-variant)] hover:text-[var(--md-on-surface)] rounded-full cursor-pointer active:scale-[0.96] md-transition"
            >
              ${svgIcon('close', 'w-4 h-4', 16)}
            </button>
          </div>
        </div>

        <!-- Cuerpo desplazable (scroll oculto en móvil, barra fina M3 opcional en escritorio) -->
        <div id="panel-body" class="flex-1 overflow-y-auto native-scroll lg:md-scrollbar px-4 py-2 pb-10 lg:pb-6">
          <div class="py-12 text-center text-sm font-medium text-[var(--md-on-surface-variant)]">Cargando red de transporte de Granada...</div>
        </div>

        <!-- Pie discreto en escritorio -->
        <footer class="hidden lg:flex items-center justify-between gap-3 px-4 py-2.5 shrink-0 border-t border-[var(--md-outline-variant)]/40 bg-[var(--md-surface-container-low)]/60">
          <span class="text-xs font-medium text-[var(--md-on-surface-variant)] truncate">${APP_NAME}</span>
          <a
            href="${KOFI_URL}"
            target="_blank"
            rel="noopener noreferrer"
            aria-label="Donación en Ko-fi"
            class="min-h-[38px] px-3.5 rounded-full inline-flex items-center gap-1.5 bg-[var(--md-secondary-container)] text-[var(--md-on-secondary-container)] hover:opacity-90 text-xs font-semibold whitespace-nowrap shrink-0 active:scale-[0.97] md-transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--md-primary)]"
          >
            ${svgIcon('kofi', 'w-4 h-4', 16)}
            <span>Donación</span>
          </a>
        </footer>
      </aside>

      <!-- Bottom Navigation Bar fija en Móvil y Tablet (< lg) -->
      <nav
        aria-label="Pestañas principales"
        class="lg:hidden fixed inset-x-0 bottom-0 z-40 h-[calc(64px+env(safe-area-inset-bottom,0px))] pb-safe grid grid-cols-4 md-glass border-t border-[var(--md-outline-variant)]/45"
      >
        <button
          type="button"
          data-nav="explorar"
          class="nav-link-mob min-h-[44px] flex flex-col items-center justify-center gap-1 active:scale-[0.97] md-transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--md-primary)]"
        >
          <span class="nav-pill-mob w-14 h-7 rounded-full flex items-center justify-center md-transition">${svgIcon('compass', 'w-5 h-5', 20)}</span>
          <span class="text-[11px] font-semibold leading-none whitespace-nowrap">Explorar</span>
        </button>
        <button
          type="button"
          data-nav-planner="true"
          class="nav-planner-btn-mob min-h-[44px] flex flex-col items-center justify-center gap-1 active:scale-[0.97] md-transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--md-primary)]"
        >
          <span class="nav-pill-mob w-14 h-7 rounded-full flex items-center justify-center md-transition">${svgIcon('routes', 'w-5 h-5', 20)}</span>
          <span class="text-[11px] font-semibold leading-none whitespace-nowrap">Rutas</span>
        </button>
        <button
          type="button"
          data-nav="lineas"
          class="nav-link-mob min-h-[44px] flex flex-col items-center justify-center gap-1 active:scale-[0.97] md-transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--md-primary)]"
        >
          <span class="nav-pill-mob w-14 h-7 rounded-full flex items-center justify-center md-transition">${svgIcon('bus', 'w-5 h-5', 20)}</span>
          <span class="text-[11px] font-semibold leading-none whitespace-nowrap">Líneas</span>
        </button>
        <button
          type="button"
          data-nav="favoritos"
          class="nav-link-mob min-h-[44px] flex flex-col items-center justify-center gap-1 active:scale-[0.97] md-transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--md-primary)]"
        >
          <span class="nav-pill-mob w-14 h-7 rounded-full flex items-center justify-center md-transition">${svgIcon('star', 'w-5 h-5', 20)}</span>
          <span class="text-[11px] font-semibold leading-none whitespace-nowrap">Favoritos</span>
        </button>
      </nav>

      <!-- Modal Selector Rápido (Bottom Sheet en móvil, Diálogo centrado en escritorio) -->
      <div
        id="quick-modal"
        class="hidden fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-[var(--md-scrim)] backdrop-blur-sm sm:p-6 pt-safe"
        role="dialog"
        aria-modal="true"
        aria-label="Selector rápido de paradas y líneas"
      >
        <div class="w-full sm:max-w-2xl max-h-[90dvh] sm:max-h-[82dvh] flex flex-col bg-[var(--md-surface)] rounded-t-[28px] sm:rounded-[28px] border border-[var(--md-outline-variant)]/45 overflow-hidden pb-safe">
          <div class="sm:hidden mx-auto mt-2.5 h-1 w-10 rounded-full bg-[var(--md-outline-variant)] shrink-0"></div>
          <div class="flex items-center justify-between gap-3 px-4 sm:px-6 pt-3.5 pb-3 border-b border-[var(--md-outline-variant)]/40 shrink-0">
            <div class="flex items-center gap-3 min-w-0">
              <img src="${logoSrc}" alt="${APP_NAME}" width="36" height="36" class="h-9 w-9 rounded-xl object-cover shrink-0 border border-[var(--md-outline-variant)]/40" />
              <div class="min-w-0">
                <h2 class="text-base font-bold text-[var(--md-on-surface)] truncate">Buscar en Granada</h2>
                <p class="text-xs text-[var(--md-on-surface-variant)] truncate">Paradas, códigos, municipios y líneas</p>
              </div>
            </div>
            <button
              id="quick-modal-close"
              type="button"
              aria-label="Cerrar selector"
              class="h-11 w-11 rounded-full flex items-center justify-center bg-[var(--md-surface-container-low)] border border-[var(--md-outline-variant)]/45 text-[var(--md-on-surface)] hover:bg-[var(--md-surface-container-high)] active:scale-[0.97] md-transition cursor-pointer shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--md-primary)]"
            >
              ${svgIcon('close', 'w-5 h-5', 20)}
            </button>
          </div>

          <div class="px-4 sm:px-6 py-3 shrink-0">
            <div class="relative flex items-center">
              <span class="text-[var(--md-on-surface-variant)] absolute left-4 pointer-events-none">${svgIcon('search', 'w-4 h-4', 16)}</span>
              <input
                id="quick-modal-search"
                type="search"
                autocomplete="off"
                placeholder="Buscar parada, código, municipio o línea..."
                class="w-full min-h-[46px] pl-11 pr-4 rounded-full bg-[var(--md-surface-container-low)] text-[var(--md-on-surface)] placeholder:text-[var(--md-on-surface-variant)] border border-[var(--md-outline-variant)]/50 focus:border-[var(--md-primary)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--md-primary)]/30 text-sm font-medium md-transition"
              />
            </div>
          </div>

          <div id="quick-modal-body" class="flex-1 overflow-y-auto native-scroll lg:md-scrollbar px-4 sm:px-6 pb-6"></div>
        </div>
      </div>

      <!-- Modal de instalación iOS Safari (Bottom Sheet en móvil, Diálogo en escritorio) -->
      <div
        id="ios-install-modal"
        role="dialog"
        aria-modal="true"
        aria-label="Instalar en iPhone o iPad"
        class="hidden fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-[var(--md-scrim)] backdrop-blur-sm sm:p-6 pt-safe"
      >
        <div class="w-full sm:max-w-sm rounded-t-[28px] sm:rounded-[28px] bg-[var(--md-surface)] border border-[var(--md-outline-variant)]/45 p-6 pb-[calc(1.5rem+env(safe-area-inset-bottom,0px))] sm:pb-6">
          <div class="sm:hidden mx-auto -mt-3 mb-4 h-1 w-10 rounded-full bg-[var(--md-outline-variant)]"></div>
          <div class="flex items-center justify-between gap-2 mb-4">
            <img src="${logoSrc}" alt="${APP_NAME}" width="44" height="44" class="h-11 w-11 rounded-2xl object-cover shrink-0 border border-[var(--md-outline-variant)]/40" />
            <button
              id="ios-install-x"
              type="button"
              aria-label="Cerrar"
              class="h-11 w-11 rounded-full flex items-center justify-center bg-[var(--md-surface-container-low)] border border-[var(--md-outline-variant)]/45 text-[var(--md-on-surface)] hover:bg-[var(--md-surface-container-high)] active:scale-[0.97] md-transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--md-primary)]"
            >
              ${svgIcon('close', 'w-5 h-5', 20)}
            </button>
          </div>
          <h3 class="text-base font-bold text-[var(--md-on-surface)]">Instalar en iPhone o iPad</h3>
          <p class="mt-2 text-sm text-[var(--md-on-surface-variant)] leading-relaxed">
            1. Pulsa el botón <strong class="text-[var(--md-on-surface)]">Compartir</strong> en la barra inferior de Safari.<br />
            2. Desliza y elige <strong class="text-[var(--md-on-surface)]">Añadir a pantalla de inicio</strong>.
          </p>
          <button
            id="ios-install-close"
            type="button"
            class="mt-5 w-full min-h-[44px] rounded-full bg-[var(--md-primary)] text-[var(--md-on-primary)] hover:opacity-92 text-sm font-semibold active:scale-[0.98] md-transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--md-primary)]"
          >
            Entendido
          </button>
        </div>
      </div>

      <!-- Notificación flotante no intrusiva Ko-fi -->
      <div
        id="kofi-floating"
        role="region"
        aria-label="Apoyar el proyecto"
        class="hidden fixed z-40 bottom-[calc(76px+env(safe-area-inset-bottom,0px))] inset-x-3 sm:left-auto sm:right-4 sm:w-[360px] lg:left-[504px] xl:left-[528px] lg:right-auto lg:bottom-5 rounded-[24px] bg-[var(--md-surface-container)] border border-[var(--md-outline-variant)]/55 p-4"
      >
        <div class="flex items-start justify-between gap-2">
          <div class="flex items-start gap-2.5 min-w-0">
            <span class="mt-0.5 text-[var(--md-primary)] shrink-0">${svgIcon('kofi', 'w-5 h-5', 20)}</span>
            <div class="min-w-0">
              <p class="text-sm font-bold text-[var(--md-on-surface)] leading-snug">Apoya ${APP_NAME}</p>
              <p class="mt-0.5 text-xs text-[var(--md-on-surface-variant)] leading-relaxed">
                Si te ayuda en tu día a día, puedes invitarme a un café para mantenerlo gratis y actualizado.
              </p>
            </div>
          </div>
          <button
            id="kofi-close"
            type="button"
            aria-label="Cerrar aviso de donación"
            class="h-11 w-11 -mr-1.5 -mt-1.5 rounded-full flex items-center justify-center text-[var(--md-on-surface-variant)] hover:bg-[var(--md-surface-container-high)] hover:text-[var(--md-on-surface)] shrink-0 active:scale-[0.97] md-transition cursor-pointer"
          >
            ${svgIcon('close', 'w-4 h-4', 16)}
          </button>
        </div>
        <div class="mt-3 flex items-center justify-end gap-2">
          <button
            id="kofi-dismiss"
            type="button"
            class="min-h-[40px] px-4 rounded-full bg-[var(--md-surface-container-lowest)] border border-[var(--md-outline-variant)]/50 text-xs font-semibold text-[var(--md-on-surface-variant)] hover:bg-[var(--md-surface-container-high)] active:scale-[0.97] md-transition cursor-pointer"
          >
            Ahora no
          </button>
          <a
            id="kofi-donate-cta"
            href="${KOFI_URL}"
            target="_blank"
            rel="noopener noreferrer"
            class="min-h-[40px] px-4 rounded-full inline-flex items-center gap-1.5 bg-[var(--md-primary)] text-[var(--md-on-primary)] hover:opacity-92 text-xs font-semibold active:scale-[0.97] md-transition"
          >
            ${svgIcon('kofi', 'w-4 h-4', 16)}
            <span>Donación</span>
          </a>
        </div>
      </div>

      <!-- Toast de feedback M3 -->
      <div
        id="app-toast"
        role="status"
        aria-live="polite"
        class="pointer-events-none hidden fixed top-[168px] lg:top-[128px] left-1/2 -translate-x-1/2 z-50 px-4 py-2.5 rounded-full bg-[var(--md-on-surface)] text-[var(--md-surface)] text-xs font-semibold whitespace-nowrap"
      ></div>
    </div>
  `;
}

async function bootstrap() {
  const root = document.getElementById('app');
  if (!root) return;
  root.innerHTML = buildAppShell();

  initServiceWorker();

  const pwaInstallBtn = document.getElementById('pwa-install-btn') as HTMLButtonElement;
  const pwaInstallBtnRail = document.getElementById('pwa-install-btn-rail') as HTMLButtonElement;
  const iosModal = document.getElementById('ios-install-modal') as HTMLElement;
  const iosCloseBtn = document.getElementById('ios-install-close') as HTMLButtonElement;
  initPWAInstall([pwaInstallBtn, pwaInstallBtnRail].filter(Boolean), iosModal, iosCloseBtn);
  document.getElementById('ios-install-x')?.addEventListener('click', () => {
    iosModal.classList.add('hidden');
  });
  const onlineStatus = initOnlineStatus(document.getElementById('offline-banner') as HTMLElement);

  const savedTheme = localStorage.getItem(THEME_KEY) || localStorage.getItem(LEGACY_THEME_KEY);
  const initialDark =
    savedTheme === 'dark' ||
    (!savedTheme && window.matchMedia('(prefers-color-scheme: dark)').matches);

  const state: AppState = {
    tab: 'explorar',
    modeFilter: 'todos',
    query: '',
    modalQuery: '',
    modalOpen: false,
    stops: [],
    routes: [],
    routesByKey: new Map(),
    stopsByKey: new Map(),
    selectedStop: null,
    selectedRoute: null,
    selectedRouteDir: 0,
    routeTripStartKey: null,
    routeTripEndKey: null,
    routeTripPickTarget: null,
    arrivals: null,
    arrivalsLoading: false,
    lineVehicles: [],
    favorites: loadFavorites(),
    favoriteLabels: loadFavoriteLabels(),
    editingFavLabelKey: null,
    favPreviews: new Map(),
    userPos: null,
    locating: false,
    locationError: null,
    sheetSnap: 'peek',
    darkTheme: initialDark,
    transitGraph: null,
    plannerOpen: false,
    plannerOrigin: null,
    plannerDest: null,
    plannerOriginQuery: '',
    plannerDestQuery: '',
    plannerActiveField: null,
    plannerPickTarget: null,
    plannerSuggestions: [],
    plannerGeocodeLoading: false,
    plannerItineraries: [],
    plannerSelectedIdx: 0,
    plannerWalkOnlyMinutes: 0,
    plannerWalkOnlyMeters: 0,
  };

  const toastEl = document.getElementById('app-toast') as HTMLElement;
  let toastTimer: number | null = null;
  const showToast = (msg: string) => {
    toastEl.textContent = msg;
    toastEl.classList.remove('hidden');
    if (toastTimer !== null) window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => {
      toastEl.classList.add('hidden');
    }, 2400);
  };

  const DEFAULT_META_DESC =
    'Consulta horarios Online y Offline, paradas cercanas y recorridos de Bus Urbano, Interurbano (CTAGR) y Metro de Granada con Transporte by XivIoT.';

  const syncUrlAndTitle = () => {
    const url = new URL(window.location.href);
    url.searchParams.delete('parada');
    url.searchParams.delete('linea');

    const canonicalUrl = new URL(CANONICAL_BASE_URL);

    let nextTitle = DEFAULT_DOC_TITLE;
    let nextDesc = DEFAULT_META_DESC;
    if (state.selectedStop) {
      const key = stopKey(state.selectedStop);
      url.searchParams.set('parada', key);
      canonicalUrl.searchParams.set('parada', key);
      nextTitle = `${state.selectedStop.name} · ${APP_NAME}`;
      nextDesc = `Horarios Online y Offline de la parada ${state.selectedStop.name} (${modeLabel(state.selectedStop.mode)}, Cód. ${state.selectedStop.code}) en ${APP_NAME}.`;
    } else if (state.selectedRoute) {
      const key = routeKey(state.selectedRoute);
      url.searchParams.set('linea', key);
      canonicalUrl.searchParams.set('linea', key);
      nextTitle = `Línea ${state.selectedRoute.id} · ${APP_NAME}`;
      nextDesc = `Recorrido Ida/Vuelta y paradas de la línea ${state.selectedRoute.id} (${state.selectedRoute.name}) en ${APP_NAME}.`;
    }

    document.title = nextTitle;
    const nextUrl = url.toString();
    const nextCanonicalUrl = canonicalUrl.toString();

    const setMeta = (selector: string, content: string) => {
      const el = document.querySelector<HTMLMetaElement>(selector);
      if (el) el.content = content;
    };

    setMeta('meta[name="description"]', nextDesc);
    setMeta('meta[property="og:title"]', nextTitle);
    setMeta('meta[property="og:description"]', nextDesc);
    setMeta('meta[property="og:url"]', nextCanonicalUrl);
    setMeta('meta[name="twitter:title"]', nextTitle);
    setMeta('meta[name="twitter:description"]', nextDesc);
    setMeta('meta[name="twitter:url"]', nextCanonicalUrl);

    let canonical = document.querySelector<HTMLLinkElement>('link[rel="canonical"]');
    if (!canonical) {
      canonical = document.createElement('link');
      canonical.rel = 'canonical';
      document.head.appendChild(canonical);
    }
    canonical.href = nextCanonicalUrl;

    window.history.replaceState(null, '', nextUrl);
  };

  const sidePanel = document.getElementById('side-panel') as HTMLElement;
  const dragZone = document.getElementById('mobile-sheet-drag-zone') as HTMLElement;
  const sheetTitleEl = document.getElementById('sheet-title') as HTMLElement;
  const sheetMetaEl = document.getElementById('sheet-meta') as HTMLElement;
  const quickSelectorLabel = document.getElementById('quick-selector-label') as HTMLElement;
  const panelBody = document.getElementById('panel-body') as HTMLElement;
  const searchInput = document.getElementById('search-input') as HTMLInputElement;
  const searchClear = document.getElementById('search-clear') as HTMLButtonElement;
  const quickModal = document.getElementById('quick-modal') as HTMLElement;
  const quickModalSearch = document.getElementById('quick-modal-search') as HTMLInputElement;
  const quickModalBody = document.getElementById('quick-modal-body') as HTMLElement;

  const isMobile = () => window.innerWidth < 1024;

  const getSheetTranslateY = (snap: SheetSnap): number => {
    const h = sidePanel.offsetHeight || window.innerHeight * 0.78;
    const peekVisiblePx = 64;
    if (snap === 'full') return 0;
    if (snap === 'half') return Math.round(h * 0.42);
    return Math.max(0, h - peekVisiblePx);
  };

  const getMobileBottomClearance = (): number => {
    if (!isMobile()) return 0;
    const h = sidePanel.offsetHeight || window.innerHeight * 0.78;
    const visibleSheet = h - getSheetTranslateY(state.sheetSnap);
    return Math.max(0, visibleSheet + 64);
  };

  const applySheetSnap = (snap: SheetSnap, animate = true) => {
    state.sheetSnap = snap;
    if (!isMobile()) {
      sidePanel.style.transform = '';
      return;
    }
    sidePanel.classList.toggle('sheet-spring', animate);
    const y = getSheetTranslateY(snap);
    sidePanel.style.transform = `translateY(${y}px)`;
  };

  const map = new GranadaTransitMap(
    document.getElementById('map-basemap') as HTMLCanvasElement,
    document.getElementById('transit-map') as HTMLCanvasElement,
    document.getElementById('map-tooltip') as HTMLElement,
    document.getElementById('map-scale'),
    {
      onSelectStop: (stop) => {
        if (state.plannerOpen && state.plannerPickTarget) {
          handleMapPointPicked(stop.lat, stop.lon, stop);
          return;
        }
        if (state.selectedRoute && state.routeTripPickTarget) {
          pickRouteTripStop(stopKey(stop));
          return;
        }
        void selectStop(stop);
      },
      onPickMapPoint: (lat, lon, nearbyStop) => {
        handleMapPointPicked(lat, lon, nearbyStop);
      },
      onMapInteract: () => {
        if (isMobile() && state.sheetSnap !== 'peek') {
          applySheetSnap('peek', true);
        }
      },
    }
  );

  const applyTheme = (dark: boolean) => {
    state.darkTheme = dark;
    document.documentElement.classList.toggle('dark', dark);
    document.querySelectorAll('.theme-icon-moon').forEach((el) => el.classList.toggle('hidden', dark));
    document.querySelectorAll('.theme-icon-sun').forEach((el) => el.classList.toggle('hidden', !dark));
    const themeMeta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
    if (themeMeta) themeMeta.content = dark ? '#0e1514' : '#f4fbf9';
    const appleMeta = document.querySelector<HTMLMetaElement>(
      'meta[name="apple-mobile-web-app-status-bar-style"]'
    );
    if (appleMeta) appleMeta.content = dark ? 'black-translucent' : 'default';
    try {
      localStorage.setItem(THEME_KEY, dark ? 'dark' : 'light');
    } catch {
      // ignorar
    }
    map.setDarkTheme(dark);
  };

  applyTheme(state.darkTheme);

  // Gestos táctiles reales de arrastre para el Bottom Sheet móvil
  let sheetDragging = false;
  let sheetStartY = 0;
  let sheetBaseTranslate = 0;
  let sheetCurrentTranslate = 0;
  let sheetLastY = 0;
  let sheetVelocityY = 0;
  let sheetLastTime = 0;

  dragZone.addEventListener('pointerdown', (e) => {
    if (!isMobile()) return;
    sheetDragging = true;
    sheetStartY = e.clientY;
    sheetLastY = e.clientY;
    sheetLastTime = performance.now();
    sheetVelocityY = 0;
    sheetBaseTranslate = getSheetTranslateY(state.sheetSnap);
    sheetCurrentTranslate = sheetBaseTranslate;
    sidePanel.classList.remove('sheet-spring');
    dragZone.setPointerCapture(e.pointerId);
  });

  dragZone.addEventListener('pointermove', (e) => {
    if (!sheetDragging) return;
    const now = performance.now();
    const dt = Math.max(1, now - sheetLastTime);
    sheetVelocityY = (e.clientY - sheetLastY) / dt;
    sheetLastY = e.clientY;
    sheetLastTime = now;

    const maxT = getSheetTranslateY('peek');
    const raw = sheetBaseTranslate + (e.clientY - sheetStartY);
    sheetCurrentTranslate = Math.max(0, Math.min(maxT, raw));
    sidePanel.style.transform = `translateY(${sheetCurrentTranslate}px)`;
  });

  const endSheetDrag = (e: PointerEvent) => {
    if (!sheetDragging) return;
    sheetDragging = false;
    if (dragZone.hasPointerCapture(e.pointerId)) {
      dragZone.releasePointerCapture(e.pointerId);
    }

    if (Math.abs(e.clientY - sheetStartY) < 6) {
      applySheetSnap(state.sheetSnap === 'peek' ? 'half' : 'peek');
      return;
    }

    const halfT = getSheetTranslateY('half');
    const peekT = getSheetTranslateY('peek');
    const projected = sheetCurrentTranslate + sheetVelocityY * 140;

    const snaps: Array<{ name: SheetSnap; y: number }> = [
      { name: 'full', y: 0 },
      { name: 'half', y: halfT },
      { name: 'peek', y: peekT },
    ];
    snaps.sort((a, b) => Math.abs(a.y - projected) - Math.abs(b.y - projected));
    applySheetSnap(snaps[0].name, true);
  };

  dragZone.addEventListener('pointerup', endSheetDrag);
  dragZone.addEventListener('pointercancel', endSheetDrag);

  window.addEventListener('resize', () => {
    applySheetSnap(state.sheetSnap, false);
  });

  let arrivalsTimer: number | null = null;
  let arrivalsAbort: AbortController | null = null;
  let refreshInFlight = false;

  const stopAutoRefresh = () => {
    if (arrivalsTimer !== null) {
      window.clearInterval(arrivalsTimer);
      arrivalsTimer = null;
    }
    if (arrivalsAbort) {
      arrivalsAbort.abort();
      arrivalsAbort = null;
    }
    refreshInFlight = false;
  };

  const refreshSelectedStopArrivals = async (silent = false) => {
    const stop = state.selectedStop;
    if (!stop) return;
    if (silent && refreshInFlight) return;

    if (arrivalsAbort) {
      arrivalsAbort.abort();
    }
    const controller = new AbortController();
    arrivalsAbort = controller;
    refreshInFlight = true;

    if (!silent) {
      state.arrivalsLoading = true;
      renderPanel();
    }

    try {
      const res = await fetchStopArrivals(stop, state.routesByKey, controller.signal);
      if (controller.signal.aborted) return;
      onlineStatus.setApiOffline(res.source !== 'realtime');
      if (state.selectedStop && stopKey(state.selectedStop) === stopKey(stop)) {
        const prevScroll = panelBody.scrollTop;
        state.arrivals = res;
        state.arrivalsLoading = false;
        map.setVehicles(res.vehicles);
        renderPanel();
        if (silent) panelBody.scrollTop = prevScroll;
      }
    } catch (err) {
      if (controller.signal.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
        return;
      }
      if (state.selectedStop && stopKey(state.selectedStop) === stopKey(stop)) {
        state.arrivalsLoading = false;
        renderPanel();
      }
    } finally {
      if (arrivalsAbort === controller) {
        arrivalsAbort = null;
      }
      refreshInFlight = false;
    }
  };

  const syncRouteMapOverlay = () => {
    if (!state.selectedRoute) return;
    const directions = buildOrderedDirections(state.selectedRoute, state.stops);
    const activeDirIdx = Math.min(state.selectedRouteDir, Math.max(0, directions.length - 1));
    const currentDir = directions[activeDirIdx];
    if (!currentDir) {
      map.setRouteTripOverlay(activeDirIdx, null, null, []);
      return;
    }
    const startIdx = state.routeTripStartKey
      ? currentDir.stops.findIndex((s) => stopKey(s) === state.routeTripStartKey)
      : -1;
    const endIdx = state.routeTripEndKey
      ? currentDir.stops.findIndex((s) => stopKey(s) === state.routeTripEndKey)
      : -1;
    const startStop = startIdx >= 0 ? currentDir.stops[startIdx] : null;
    const endStop = endIdx >= 0 ? currentDir.stops[endIdx] : null;
    const segmentPts =
      startStop && endStop && stopKey(startStop) !== stopKey(endStop)
        ? extractPolylineSegment(currentDir.polyline, startStop, endStop, {
            startAlongHint: currentDir.alongMeters[startIdx],
            endAlongHint: currentDir.alongMeters[endIdx],
            isLoop: currentDir.isLoop,
          })
        : [];
    map.setRouteTripOverlay(activeDirIdx, startStop, endStop, segmentPts);
  };

  const normalizeTripOrder = () => {
    if (!state.selectedRoute || !state.routeTripStartKey || !state.routeTripEndKey) return;
    const directions = buildOrderedDirections(state.selectedRoute, state.stops);
    const activeIdx = Math.min(state.selectedRouteDir, Math.max(0, directions.length - 1));
    const curDir = directions[activeIdx];
    if (!curDir) return;
    const startIdx = curDir.stops.findIndex((s) => stopKey(s) === state.routeTripStartKey);
    const endIdx = curDir.stops.findIndex((s) => stopKey(s) === state.routeTripEndKey);
    if (startIdx >= 0 && endIdx >= 0 && endIdx < startIdx && !curDir.isLoop) {
      const altDir = directions.find((d, idx) => {
        if (idx === activeIdx) return false;
        const a = d.stops.findIndex((s) => stopKey(s) === state.routeTripStartKey);
        const b = d.stops.findIndex((s) => stopKey(s) === state.routeTripEndKey);
        return a >= 0 && b >= 0 && a < b;
      });
      if (altDir) {
        state.selectedRouteDir = altDir.index;
        showToast(`Sentido cambiado a ${altDir.label}`);
      } else {
        const prevStart = state.routeTripStartKey;
        state.routeTripStartKey = state.routeTripEndKey;
        state.routeTripEndKey = prevStart;
        showToast('Paradas ordenadas según el sentido de la línea');
      }
    }
  };

  const pickRouteTripStop = (key: string) => {
    if (!state.selectedRoute || !state.routeTripPickTarget) return;
    const target = state.routeTripPickTarget;
    if (
      (target === 'start' && key === state.routeTripEndKey) ||
      (target === 'end' && key === state.routeTripStartKey)
    ) {
      showToast('Elige dos paradas distintas');
      return;
    }

    const directions = buildOrderedDirections(state.selectedRoute, state.stops);
    const activeIdx = Math.min(state.selectedRouteDir, Math.max(0, directions.length - 1));
    const curDir = directions[activeIdx];
    if (curDir && !curDir.stops.some((s) => stopKey(s) === key)) {
      const otherDir = directions.find((d) => d.stops.some((s) => stopKey(s) === key));
      if (otherDir) {
        state.selectedRouteDir = otherDir.index;
      }
    }

    if (target === 'start') {
      state.routeTripStartKey = key;
      state.routeTripPickTarget = state.routeTripEndKey ? null : 'end';
    } else {
      state.routeTripEndKey = key;
      state.routeTripPickTarget = null;
    }

    normalizeTripOrder();
    syncRouteMapOverlay();

    const finishedBoth = Boolean(state.routeTripStartKey && state.routeTripEndKey && !state.routeTripPickTarget);
    const prevScroll = panelBody.scrollTop;
    renderPanel();
    if (finishedBoth) {
      panelBody.scrollTo({ top: 0, behavior: 'smooth' });
    } else {
      panelBody.scrollTop = prevScroll;
    }
  };

  let geocodeTimer: number | null = null;
  let geocodeAbort: AbortController | null = null;

  const mapPickBanner = document.getElementById('map-pick-banner') as HTMLElement;
  const mapPickBannerText = document.getElementById('map-pick-banner-text') as HTMLElement;

  const ensureTransitGraph = (): TransitGraph => {
    if (!state.transitGraph) {
      state.transitGraph = buildTransitGraph(state.stops, state.routes);
    }
    return state.transitGraph;
  };

  const syncMapPickUi = () => {
    const target = state.plannerPickTarget;
    map.setMapPickMode(target !== null);
    if (target) {
      mapPickBannerText.textContent =
        target === 'origin'
          ? 'Toca el mapa para fijar la salida'
          : 'Toca el mapa para fijar el destino';
      mapPickBanner.classList.remove('hidden');
    } else {
      mapPickBanner.classList.add('hidden');
    }
  };

  const recomputePlannerRoutes = (fitMap = true) => {
    if (!state.plannerOrigin || !state.plannerDest) {
      state.plannerItineraries = [];
      state.plannerSelectedIdx = 0;
      state.plannerWalkOnlyMinutes = 0;
      state.plannerWalkOnlyMeters = 0;
      map.setPlannerOverlay(
        state.plannerOrigin,
        state.plannerDest,
        null,
        fitMap && Boolean(state.plannerOrigin || state.plannerDest),
        getMobileBottomClearance()
      );
      return;
    }

    const graph = ensureTransitGraph();
    const allowedModes =
      state.modeFilter === 'todos'
        ? new Set<TransitMode>(['metro', 'urbano', 'interurbano'])
        : new Set<TransitMode>([state.modeFilter]);

    const solved = solveFastestRoutes(graph, state.plannerOrigin, state.plannerDest, allowedModes);
    state.plannerItineraries = solved.itineraries;
    state.plannerSelectedIdx = 0;
    state.plannerWalkOnlyMinutes = solved.walkOnlyMinutes;
    state.plannerWalkOnlyMeters = solved.walkOnlyMeters;

    const activeIt = state.plannerItineraries[0] ?? null;
    map.setPlannerOverlay(
      state.plannerOrigin,
      state.plannerDest,
      activeIt,
      fitMap,
      getMobileBottomClearance()
    );
  };

  const cancelPendingGeocode = () => {
    if (geocodeTimer !== null) {
      window.clearTimeout(geocodeTimer);
      geocodeTimer = null;
    }
    if (geocodeAbort) {
      geocodeAbort.abort();
      geocodeAbort = null;
    }
    state.plannerGeocodeLoading = false;
  };

  const closePlanner = (clearOverlay = true) => {
    cancelPendingGeocode();
    state.plannerOpen = false;
    state.plannerActiveField = null;
    state.plannerPickTarget = null;
    state.plannerSuggestions = [];
    syncMapPickUi();
    if (clearOverlay) {
      map.setPlannerOverlay(null, null, null, false);
    }
  };

  const openPlanner = (prefillOrigin?: PlannerPoint | null, prefillDest?: PlannerPoint | null) => {
    stopAutoRefresh();
    cancelPendingGeocode();
    state.plannerOpen = true;
    state.plannerActiveField = null;
    state.plannerPickTarget = null;
    state.plannerSuggestions = [];
    state.selectedStop = null;
    state.selectedRoute = null;
    state.selectedRouteDir = 0;
    state.routeTripStartKey = null;
    state.routeTripEndKey = null;
    state.routeTripPickTarget = null;
    state.arrivals = null;
    state.lineVehicles = [];

    if (prefillOrigin !== undefined) {
      state.plannerOrigin = prefillOrigin;
      state.plannerOriginQuery = prefillOrigin ? prefillOrigin.label : '';
    } else if (!state.plannerOrigin && state.userPos) {
      state.plannerOrigin = {
        lat: state.userPos.lat,
        lon: state.userPos.lon,
        label: 'Mi ubicación actual',
        subtitle: 'Geolocalización del dispositivo',
        kind: 'geolocation',
      };
      state.plannerOriginQuery = 'Mi ubicación actual';
    }

    if (prefillDest !== undefined) {
      state.plannerDest = prefillDest;
      state.plannerDestQuery = prefillDest ? prefillDest.label : '';
    }

    syncMapPickUi();
    syncUrlAndTitle();
    map.setSelectedStop(null, false);
    map.setSelectedRoute(null, false);
    map.setVehicles([]);
    applySheetSnap('half');
    recomputePlannerRoutes(true);
    renderPanel();

    if (!state.plannerOrigin) {
      window.setTimeout(() => document.getElementById('planner-origin-input')?.focus(), 40);
    } else if (!state.plannerDest) {
      window.setTimeout(() => document.getElementById('planner-dest-input')?.focus(), 40);
    }
  };

  const handleMapPointPicked = (lat: number, lon: number, nearbyStop: Stop | null) => {
    const target = state.plannerPickTarget;
    if (!target) return;

    const point: PlannerPoint = nearbyStop
      ? {
          lat: nearbyStop.lat,
          lon: nearbyStop.lon,
          label: nearbyStop.name,
          subtitle: `${modeLabel(nearbyStop.mode)} · Cód. ${nearbyStop.code}`,
          kind: 'stop',
          stop: nearbyStop,
        }
      : {
          lat,
          lon,
          label: `Mapa (${lat.toFixed(4)}, ${lon.toFixed(4)})`,
          subtitle: navigator.onLine ? 'Buscando dirección...' : 'Punto seleccionado en el mapa',
          kind: 'map',
        };

    if (target === 'origin') {
      state.plannerOrigin = point;
      state.plannerOriginQuery = point.label;
    } else {
      state.plannerDest = point;
      state.plannerDestQuery = point.label;
    }

    state.plannerPickTarget = null;
    state.plannerActiveField = null;
    state.plannerSuggestions = [];
    syncMapPickUi();
    applySheetSnap('half');
    recomputePlannerRoutes(true);
    renderPanel();

    if (!nearbyStop && navigator.onLine) {
      void reverseGeocodePoint(lat, lon).then((geo) => {
        if (!geo) return;
        const current = target === 'origin' ? state.plannerOrigin : state.plannerDest;
        if (!current || current.lat !== lat || current.lon !== lon || current.kind !== 'map') return;
        current.label = geo.label;
        current.subtitle = geo.subtitle;
        if (target === 'origin') state.plannerOriginQuery = geo.label;
        else state.plannerDestQuery = geo.label;
        if (state.plannerOpen) {
          renderPanel();
        }
      });
    }
  };

  const selectStop = async (stop: Stop) => {
    stopAutoRefresh();
    closePlanner(true);
    state.selectedStop = stop;
    state.selectedRoute = null;
    state.routeTripStartKey = null;
    state.routeTripEndKey = null;
    state.routeTripPickTarget = null;
    state.arrivals = null;
    state.arrivalsLoading = true;
    syncUrlAndTitle();
    applySheetSnap('half');
    map.setSelectedRoute(null, false);
    map.setSelectedStop(stop, true, getMobileBottomClearance());
    renderPanel();

    await refreshSelectedStopArrivals(false);
    if (state.selectedStop && stopKey(state.selectedStop) === stopKey(stop)) {
      arrivalsTimer = window.setInterval(() => {
        void refreshSelectedStopArrivals(true);
      }, 25_000);
    }
  };

  const selectRoute = async (route: Route) => {
    stopAutoRefresh();
    closePlanner(true);
    state.selectedRoute = route;
    state.selectedRouteDir = 0;
    state.routeTripStartKey = null;
    state.routeTripEndKey = null;
    state.routeTripPickTarget = null;
    state.selectedStop = null;
    state.arrivals = null;
    state.lineVehicles = [];
    syncUrlAndTitle();
    applySheetSnap('half');
    map.setSelectedStop(null, false);

    const directions = buildOrderedDirections(route, state.stops);
    const fallbackPolyline = route.shapes.length === 0 ? (directions[0]?.polyline ?? []) : [];
    map.setSelectedRoute(route, true, getMobileBottomClearance(), fallbackPolyline);
    syncRouteMapOverlay();
    renderPanel();

    if (route.mode === 'interurbano') {
      const controller = new AbortController();
      arrivalsAbort = controller;
      const vehicles = await fetchLineVehicles(route, controller.signal);
      if (!controller.signal.aborted && state.selectedRoute && routeKey(state.selectedRoute) === routeKey(route)) {
        state.lineVehicles = vehicles;
        map.setVehicles(vehicles);
        renderPanel();
      }
      if (arrivalsAbort === controller) {
        arrivalsAbort = null;
      }
    } else {
      map.setVehicles([]);
    }
  };

  const clearSelection = () => {
    stopAutoRefresh();
    closePlanner(true);
    onlineStatus.setApiOffline(false);
    state.selectedStop = null;
    state.selectedRoute = null;
    state.selectedRouteDir = 0;
    state.routeTripStartKey = null;
    state.routeTripEndKey = null;
    state.routeTripPickTarget = null;
    state.arrivals = null;
    state.lineVehicles = [];
    syncUrlAndTitle();
    map.setSelectedStop(null, false);
    map.setSelectedRoute(null, false);
    map.setVehicles([]);
    renderPanel();
    if (state.tab === 'favoritos' || state.tab === 'explorar') {
      void loadFavoritePreviews(false);
    }
  };

  const matchesMode = (mode: TransitMode): boolean =>
    state.modeFilter === 'todos' || state.modeFilter === mode;

  const getOrderedFavoriteStops = (respectModeFilter = true): Stop[] => {
    const all = Array.from(state.favorites)
      .map((k) => state.stopsByKey.get(k))
      .filter((s): s is Stop => s !== undefined)
      .filter((s) => !respectModeFilter || matchesMode(s.mode));

    return all.sort((a, b) => {
      const aLabeled = state.favoriteLabels.has(stopKey(a)) ? 0 : 1;
      const bLabeled = state.favoriteLabels.has(stopKey(b)) ? 0 : 1;
      return aLabeled - bLabeled;
    });
  };

  const getKeyFavoriteStops = (limit = 3): Stop[] => getOrderedFavoriteStops(true).slice(0, limit);

  let favPreviewAbort: AbortController | null = null;
  const loadFavoritePreviews = async (force = false) => {
    const targets = getKeyFavoriteStops(3);
    if (targets.length === 0) return;

    const now = Date.now();
    const toFetch = targets.filter((stop) => {
      const entry = state.favPreviews.get(stopKey(stop));
      if (!entry) return true;
      if (entry.loading) return false;
      if (force) return true;
      return now - entry.fetchedAt > 30_000;
    });

    if (toFetch.length === 0) return;

    if (force && favPreviewAbort) {
      favPreviewAbort.abort();
    }
    const controller = new AbortController();
    favPreviewAbort = controller;

    for (const stop of toFetch) {
      const key = stopKey(stop);
      const prev = state.favPreviews.get(key);
      state.favPreviews.set(key, {
        fetchedAt: prev?.fetchedAt ?? 0,
        loading: true,
        result: prev?.result ?? null,
      });
    }

    if (!state.selectedStop && !state.selectedRoute && state.query.trim() === '' && (state.tab === 'favoritos' || state.tab === 'explorar')) {
      const prevScroll = panelBody.scrollTop;
      renderPanel();
      panelBody.scrollTop = prevScroll;
    }

    await Promise.allSettled(
      toFetch.map(async (stop) => {
        const key = stopKey(stop);
        try {
          const result = await fetchStopArrivals(stop, state.routesByKey, controller.signal);
          if (controller.signal.aborted) return;
          if (result.source === 'realtime') {
            onlineStatus.setApiOffline(false);
          }
          state.favPreviews.set(key, {
            fetchedAt: Date.now(),
            loading: false,
            result,
          });
        } catch {
          if (controller.signal.aborted) return;
          const prev = state.favPreviews.get(key);
          state.favPreviews.set(key, {
            fetchedAt: prev?.fetchedAt ?? Date.now(),
            loading: false,
            result: prev?.result ?? null,
          });
        }
      })
    );

    if (favPreviewAbort === controller) {
      favPreviewAbort = null;
    }

    if (!state.selectedStop && !state.selectedRoute && state.query.trim() === '' && (state.tab === 'favoritos' || state.tab === 'explorar')) {
      const prevScroll = panelBody.scrollTop;
      renderPanel();
      panelBody.scrollTop = prevScroll;
    }
  };

  const desktopPanelTitleEl = document.getElementById('desktop-panel-title');
  const desktopPanelMetaEl = document.getElementById('desktop-panel-meta');

  const syncHeaderAndSheetMeta = () => {
    const searchWrap = document.getElementById('panel-search-wrap');
    if (searchWrap) {
      searchWrap.classList.toggle('hidden', state.plannerOpen);
    }

    const setTitles = (title: string, meta: string, quick: string) => {
      sheetTitleEl.textContent = title;
      sheetMetaEl.textContent = meta;
      if (desktopPanelTitleEl) desktopPanelTitleEl.textContent = title;
      if (desktopPanelMetaEl) desktopPanelMetaEl.textContent = meta;
      quickSelectorLabel.textContent = quick;
    };

    if (state.plannerOpen) {
      const selectedIt = state.plannerItineraries[state.plannerSelectedIdx];
      setTitles(
        'Cómo llegar',
        selectedIt
          ? `~${selectedIt.totalMinutes} min · Bus + Metro`
          : state.plannerPickTarget
            ? 'Toca el mapa'
            : 'Bus + Metro',
        'Cómo llegar · Granada'
      );
      return;
    }

    if (state.selectedStop) {
      setTitles(
        state.selectedStop.name,
        `${modeLabel(state.selectedStop.mode)} · ${state.selectedStop.code}`,
        `${state.selectedStop.name} · Cód. ${state.selectedStop.code}`
      );
      return;
    }
    if (state.selectedRoute) {
      setTitles(
        `Línea ${state.selectedRoute.id}`,
        modeLabel(state.selectedRoute.mode),
        `Línea ${state.selectedRoute.id} · ${state.selectedRoute.name}`
      );
      return;
    }

    const quick =
      state.modeFilter === 'todos'
        ? 'Granada · Buscar parada o línea'
        : `${modeLabel(state.modeFilter)} · Buscar`;

    if (state.tab === 'lineas') {
      const count = state.routes.filter((r) => matchesMode(r.mode)).length;
      setTitles('Líneas', `${count} líneas`, quick);
    } else if (state.tab === 'favoritos') {
      const count = getOrderedFavoriteStops(true).length;
      setTitles('Favoritos', `${count} guardadas`, quick);
    } else {
      const count = state.stops.filter((s) => matchesMode(s.mode)).length;
      setTitles(state.userPos ? 'Cerca de ti' : 'Explorar', count > 0 ? `${count} paradas` : 'Granada', quick);
    }
  };

  const updateNavAndModeButtons = () => {
    const applyRailPill = (btn: HTMLButtonElement, active: boolean, pillSelector: string, pillSize: string) => {
      btn.setAttribute('aria-current', active ? 'page' : 'false');
      btn.classList.toggle('text-[var(--md-on-surface)]', active);
      btn.classList.toggle('text-[var(--md-on-surface-variant)]', !active);
      btn.classList.toggle('hover:text-[var(--md-on-surface)]', !active);
      const pill = btn.querySelector<HTMLElement>(pillSelector);
      if (pill) {
        pill.className = active
          ? `${pillSelector.slice(1)} ${pillSize} rounded-full flex items-center justify-center md-transition bg-[var(--md-primary-container)] text-[var(--md-on-primary-container)]`
          : `${pillSelector.slice(1)} ${pillSize} rounded-full flex items-center justify-center md-transition text-current group-hover:bg-[var(--md-surface-container-high)]`;
      }
    };

    document.querySelectorAll<HTMLButtonElement>('.nav-link').forEach((btn) => {
      const active = !state.plannerOpen && btn.dataset.nav === state.tab;
      applyRailPill(btn, active, '.nav-pill', 'w-14 h-8');
    });

    document.querySelectorAll<HTMLButtonElement>('.nav-planner-btn').forEach((btn) => {
      applyRailPill(btn, state.plannerOpen, '.nav-pill', 'w-14 h-8');
    });

    document.querySelectorAll<HTMLButtonElement>('.nav-link-mob').forEach((btn) => {
      const active = !state.plannerOpen && btn.dataset.nav === state.tab;
      applyRailPill(btn, active, '.nav-pill-mob', 'w-14 h-7');
    });

    document.querySelectorAll<HTMLButtonElement>('.nav-planner-btn-mob').forEach((btn) => {
      applyRailPill(btn, state.plannerOpen, '.nav-pill-mob', 'w-14 h-7');
    });

    document.querySelectorAll<HTMLButtonElement>('.mode-btn').forEach((btn) => {
      const mode = btn.dataset.mode as ModeFilter;
      const active = mode === state.modeFilter;
      btn.setAttribute('aria-pressed', String(active));

      if (active) {
        btn.className =
          'mode-btn min-h-[40px] sm:min-h-[42px] px-2.5 sm:px-4 rounded-full text-xs sm:text-sm font-semibold whitespace-nowrap flex items-center justify-center gap-1.5 active:scale-[0.97] md-transition cursor-pointer bg-[var(--md-primary)] text-[var(--md-on-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--md-primary)]';
      } else {
        btn.className =
          'mode-btn min-h-[40px] sm:min-h-[42px] px-2.5 sm:px-4 rounded-full text-xs sm:text-sm font-semibold whitespace-nowrap flex items-center justify-center gap-1.5 active:scale-[0.97] md-transition cursor-pointer text-[var(--md-on-surface-variant)] hover:bg-[var(--md-surface-container-high)] hover:text-[var(--md-on-surface)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--md-primary)]';
      }
    });

    syncHeaderAndSheetMeta();
  };

  // Distintivo de línea usando exclusivamente los 3 colores (#62C74E Metro, #4E8DC7 Interurbano, #C74E4E Urbano)
  const renderLineBadge = (
    id: string,
    mode: TransitMode,
    size: 'compact' | 'normal' | 'large' = 'normal'
  ) => {
    const bg = modeAccentColor(mode);
    const fg = mode === 'metro' ? '#0a1a08' : '#ffffff';
    const sizeCls =
      size === 'large'
        ? 'min-w-[3rem] h-10 px-2.5 rounded-xl text-sm font-bold'
        : size === 'compact'
          ? 'min-w-[2.1rem] h-7 px-2 rounded-lg text-xs font-bold'
          : 'min-w-[2.75rem] h-8 px-2 rounded-lg text-xs font-bold';
    return `<span class="inline-flex items-center justify-center ${sizeCls} font-mono-num shrink-0" style="background-color:${bg};color:${fg}">${escapeHtml(id)}</span>`;
  };

  const renderStopRow = (stop: Stop, distanceMeters?: number) => {
    const key = stopKey(stop);
    const isFav = state.favorites.has(key);
    const favInfo = formatFavLabelInfo(state.favoriteLabels.get(key));
    const dotColor = modeAccentColor(stop.mode);

    const metaParts: string[] = [];
    if (favInfo) metaParts.push(favInfo.text);
    metaParts.push(modeLabel(stop.mode));
    metaParts.push(`Cód. ${stop.code}`);
    if (stop.municipality) metaParts.push(stop.municipality);
    if (distanceMeters !== undefined) {
      metaParts.push(`${formatDistance(distanceMeters)} (${walkingMinutes(distanceMeters)})`);
    }
    if (stop.lines.length > 0) {
      metaParts.push(`L${stop.lines.slice(0, 5).join(', ')}`);
    }

    return `
      <button
        type="button"
        data-stop-key="${escapeHtml(key)}"
        class="stop-row w-full min-h-[62px] py-3 px-4 flex items-center justify-between gap-3 text-left hover:bg-[var(--md-surface-container-low)] active:scale-[0.99] md-transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--md-primary)]"
      >
        <div class="min-w-0 flex-1">
          <div class="flex items-center gap-2.5">
            <span class="w-2.5 h-2.5 rounded-full shrink-0" style="background-color:${dotColor}"></span>
            <span class="text-sm font-semibold text-[var(--md-on-surface)] truncate">${escapeHtml(stop.name)}</span>
          </div>
          <div class="mt-0.5 pl-5 text-xs text-[var(--md-on-surface-variant)] truncate font-mono-num">
            ${escapeHtml(metaParts.join(' · '))}
          </div>
        </div>
        <span class="text-[var(--md-on-surface-variant)] shrink-0">
          ${isFav ? `<span class="text-[var(--md-primary)]">${svgIcon('star-filled', 'w-4 h-4', 16)}</span>` : svgIcon('chevron-right', 'w-4 h-4', 16)}
        </span>
      </button>
    `;
  };

  const renderFavoriteStopRow = (stop: Stop, showLivePreview: boolean, allowLabelEdit = false) => {
    const key = stopKey(stop);
    const labelText = state.favoriteLabels.get(key) || '';
    const favInfo = formatFavLabelInfo(labelText);
    const dotColor = modeAccentColor(stop.mode);
    const preview = showLivePreview ? state.favPreviews.get(key) : undefined;
    const isEditingLabel = allowLabelEdit && state.editingFavLabelKey === key;

    const metaParts: string[] = [];
    if (favInfo) metaParts.push(favInfo.text);
    metaParts.push(modeLabel(stop.mode));
    metaParts.push(`Cód. ${stop.code}`);
    if (stop.municipality) metaParts.push(stop.municipality);

    let previewHtml = '';
    if (showLivePreview) {
      if (!preview || (preview.loading && !preview.result)) {
        previewHtml = `
          <div class="mt-2.5 pl-5 text-xs text-[var(--md-on-surface-variant)]">
            Consultando próximas salidas...
          </div>
        `;
      } else if (preview.result) {
        const res = preview.result;
        const nextItems = res.arrivals.slice(0, 2);
        const isLive = res.source === 'realtime';
        const statusHtml = isLive
          ? `<span class="inline-flex items-center gap-1 text-[11px] font-semibold text-[var(--md-success)] shrink-0">${svgIcon('wifi', 'w-3 h-3', 12)}<span>Online</span></span>`
          : `<span class="inline-flex items-center gap-1 text-[11px] font-semibold text-[var(--md-warning)] shrink-0">${svgIcon('wifi-off', 'w-3 h-3', 12)}<span>Offline</span></span>`;

        if (nextItems.length > 0) {
          previewHtml = `
            <div class="mt-2.5 pl-5 flex items-center justify-between gap-3 flex-wrap">
              <div class="flex items-center gap-3 flex-wrap">
                ${nextItems
                  .map(
                    (item) => `
                  <span class="inline-flex items-center gap-2 text-xs font-semibold text-[var(--md-on-surface)] font-mono-num">
                    ${renderLineBadge(item.lineId, stop.mode, 'compact')}
                    <span>${escapeHtml(formatMinutes(item.minutes))}</span>
                  </span>
                `
                  )
                  .join('')}
              </div>
              ${statusHtml}
            </div>
          `;
        } else {
          previewHtml = `
            <div class="mt-2.5 pl-5 flex items-center justify-between gap-2 text-xs text-[var(--md-on-surface-variant)]">
              <span>Sin salidas próximas ahora</span>
              ${statusHtml}
            </div>
          `;
        }
      }
    }

    const labelEditorHtml = isEditingLabel
      ? `
        <div class="mt-3 pt-3 border-t border-[var(--md-outline-variant)]/35 flex flex-wrap items-center gap-1.5">
          ${PRESET_FAV_LABELS.map((preset) => {
            const active = normalizeText(labelText) === normalizeText(preset);
            return `
              <button
                type="button"
                data-fav-preset-key="${escapeHtml(key)}"
                data-fav-preset-val="${escapeHtml(preset)}"
                class="fav-preset-btn min-h-[40px] px-3.5 rounded-full text-xs font-semibold border inline-flex items-center gap-1.5 cursor-pointer active:scale-[0.97] md-transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--md-primary)] ${
                  active
                    ? 'bg-[var(--md-primary-container)] text-[var(--md-on-primary-container)] border-[var(--md-primary)]/40'
                    : 'bg-[var(--md-surface-container-low)] text-[var(--md-on-surface)] border-[var(--md-outline-variant)]/45 hover:bg-[var(--md-surface-container-high)]'
                }"
              >
                ${svgIcon(favLabelIconName(preset), 'w-3.5 h-3.5', 14)}
                <span>${preset}</span>
              </button>
            `;
          }).join('')}
          ${
            labelText
              ? `<button type="button" data-fav-clear-key="${escapeHtml(key)}" class="fav-clear-btn min-h-[40px] px-3.5 rounded-full text-xs font-semibold bg-[var(--md-surface-container-low)] text-[var(--md-on-surface-variant)] border border-[var(--md-outline-variant)]/45 hover:bg-[var(--md-surface-container-high)] cursor-pointer active:scale-[0.97] md-transition">Quitar</button>`
              : ''
          }
          <form data-fav-custom-form="${escapeHtml(key)}" class="fav-custom-form flex items-center gap-2 w-full mt-1.5">
            <input
              type="text"
              maxlength="24"
              value="${escapeHtml(labelText)}"
              placeholder="Etiqueta personalizada..."
              class="fav-custom-input flex-1 min-h-[44px] px-4 rounded-full text-sm font-medium bg-[var(--md-surface-container-low)] text-[var(--md-on-surface)] placeholder:text-[var(--md-on-surface-variant)] border border-[var(--md-outline-variant)]/50 focus:outline-none focus:border-[var(--md-primary)] focus-visible:ring-2 focus-visible:ring-[var(--md-primary)]/30"
            />
            <button type="submit" class="min-h-[44px] px-5 rounded-full bg-[var(--md-primary)] text-[var(--md-on-primary)] hover:opacity-92 text-xs font-semibold cursor-pointer active:scale-[0.97] md-transition">Guardar</button>
          </form>
        </div>
      `
      : '';

    return `
      <div class="py-3.5 px-4">
        <div class="flex items-start justify-between gap-3">
          <button
            type="button"
            data-stop-key="${escapeHtml(key)}"
            class="stop-row min-w-0 min-h-[44px] flex-1 text-left rounded-xl active:scale-[0.99] md-transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--md-primary)]"
          >
            <div class="flex items-center gap-2.5">
              <span class="w-2.5 h-2.5 rounded-full shrink-0" style="background-color:${dotColor}"></span>
              ${favInfo ? `<span class="text-[var(--md-primary)] shrink-0">${svgIcon(favInfo.iconName, 'w-3.5 h-3.5', 14)}</span>` : ''}
              <span class="text-sm font-semibold text-[var(--md-on-surface)] truncate">${escapeHtml(stop.name)}</span>
            </div>
            <div class="mt-0.5 pl-5 text-xs text-[var(--md-on-surface-variant)] truncate font-mono-num">
              ${escapeHtml(metaParts.join(' · '))}
            </div>
          </button>
          ${
            allowLabelEdit
              ? `
            <button
              type="button"
              data-fav-edit-key="${escapeHtml(key)}"
              aria-label="Editar etiqueta de favorita"
              class="fav-edit-btn min-h-[40px] px-3.5 rounded-full bg-[var(--md-secondary-container)] text-[var(--md-on-secondary-container)] text-xs font-semibold hover:opacity-90 shrink-0 cursor-pointer active:scale-[0.97] md-transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--md-primary)]"
            >
              ${favInfo ? 'Editar' : '+ Etiqueta'}
            </button>
          `
              : `<span class="min-h-[44px] inline-flex items-center text-[var(--md-primary)] shrink-0">${svgIcon('star-filled', 'w-4 h-4', 16)}</span>`
          }
        </div>
        ${previewHtml}
        ${labelEditorHtml}
      </div>
    `;
  };

  const renderRouteRow = (route: Route) => {
    return `
      <button
        type="button"
        data-route-key="${escapeHtml(routeKey(route))}"
        class="route-row w-full min-h-[62px] py-3 px-4 flex items-center gap-3.5 text-left hover:bg-[var(--md-surface-container-low)] active:scale-[0.99] md-transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--md-primary)]"
      >
        ${renderLineBadge(route.id, route.mode)}
        <div class="min-w-0 flex-1">
          <div class="text-sm font-semibold text-[var(--md-on-surface)] truncate">${escapeHtml(route.name)}</div>
          <div class="mt-0.5 text-xs text-[var(--md-on-surface-variant)]">${escapeHtml(modeLabel(route.mode))}</div>
        </div>
        <span class="text-[var(--md-on-surface-variant)] shrink-0">${svgIcon('chevron-right', 'w-4 h-4', 16)}</span>
      </button>
    `;
  };

  const renderArrivalRows = (items: StopArrivalsResult['arrivals'], mode: TransitMode, isTheoretical = false) =>
    `<div class="-mx-4 divide-y divide-[var(--md-outline-variant)]/30 border-y border-[var(--md-outline-variant)]/45">${items
      .map((a) => {
        const urgent = !isTheoretical && a.minutes <= 2;
        const subMeta: string[] = [];
        if (a.timeText) subMeta.push(`${isTheoretical ? 'Hora Offline' : 'Hora'} ${a.timeText}`);
        if (a.inRoute) subMeta.push('En ruta');

        return `
      <div class="min-h-[62px] py-3 px-4 flex items-center justify-between gap-3">
        <div class="flex items-center gap-3.5 min-w-0">
          ${renderLineBadge(a.lineId, mode, 'large')}
          <div class="min-w-0">
            <div class="text-sm font-semibold text-[var(--md-on-surface)] truncate">${escapeHtml(a.destination)}</div>
            ${
              subMeta.length > 0
                ? `<div class="mt-0.5 text-xs text-[var(--md-on-surface-variant)] font-mono-num">${escapeHtml(subMeta.join(' · '))}</div>`
                : ''
            }
          </div>
        </div>
        <div class="text-right shrink-0 pl-2">
          <span class="inline-flex items-center justify-center px-3 py-1 rounded-full text-base font-bold font-mono-num ${
            urgent
              ? 'bg-[var(--md-primary-container)] text-[var(--md-on-primary-container)]'
              : 'text-[var(--md-on-surface)]'
          }">${escapeHtml(formatMinutes(a.minutes))}</span>
        </div>
      </div>
    `;
      })
      .join('')}</div>`;

  const renderStopDetail = (stop: Stop) => {
    const isFav = state.favorites.has(stopKey(stop));
    const mun = stop.municipality ? ` · ${stop.municipality}` : '';

    let arrivalsHtml = '';
    if (state.arrivalsLoading && !state.arrivals) {
      const loadingHint =
        stop.mode === 'interurbano'
          ? 'Consultando horarios Online (puede tardar unos segundos)...'
          : 'Consultando horarios Online...';
      arrivalsHtml = `
        <div class="space-y-2 py-2" aria-busy="true">
          <p class="text-xs font-medium text-[var(--md-on-surface-variant)]">${loadingHint}</p>
          <div class="h-[62px] rounded-2xl md-skeleton"></div>
          <div class="h-[62px] rounded-2xl md-skeleton"></div>
          <div class="h-[62px] rounded-2xl md-skeleton"></div>
        </div>
      `;
    } else if (state.arrivals) {
      const { source, arrivals, gtfsDayLabel, hasGtfsData, vehicles, error } = state.arrivals;
      const isLive = source === 'realtime';
      const sourceText = isLive
        ? 'Online'
        : source === 'gtfs'
          ? `Offline${gtfsDayLabel ? ` · ${gtfsDayLabel}` : ''}`
          : 'Offline';
      const sourceBadgeHtml = isLive
        ? `<span class="inline-flex items-center gap-1.5 text-xs font-semibold text-[var(--md-success)]">${svgIcon('wifi', 'w-3.5 h-3.5', 14)}<span>${escapeHtml(sourceText)}</span></span>`
        : `<span class="inline-flex items-center gap-1.5 text-xs font-semibold text-[var(--md-warning)]">${svgIcon('wifi-off', 'w-3.5 h-3.5', 14)}<span>${escapeHtml(sourceText)}</span></span>`;

      if (arrivals.length === 0) {
        const emptyHint =
          source === 'unavailable' && !hasGtfsData
            ? 'No hay horarios Offline guardados todavía para esta parada.'
            : '';
        arrivalsHtml = `
          <div class="flex items-center justify-between gap-2 mb-2">
            ${sourceBadgeHtml}
            <button id="btn-refresh-arrivals" type="button" class="min-h-[40px] px-3.5 rounded-full bg-[var(--md-surface-container-low)] border border-[var(--md-outline-variant)]/45 text-xs font-semibold text-[var(--md-on-surface)] hover:bg-[var(--md-surface-container-high)] active:scale-[0.97] md-transition cursor-pointer shrink-0 inline-flex items-center gap-1.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--md-primary)]">
              ${svgIcon('refresh', 'w-3.5 h-3.5', 14)}
              <span>${state.arrivalsLoading ? 'Actualizando...' : 'Actualizar'}</span>
            </button>
          </div>
          <div class="py-6 px-4 rounded-2xl bg-[var(--md-surface-container-low)] border border-[var(--md-outline-variant)]/45 text-center space-y-1.5">
            <p class="text-sm font-semibold text-[var(--md-on-surface)]">${escapeHtml(error || 'No hay salidas próximas registradas ahora mismo')}</p>
            ${emptyHint ? `<p class="text-xs text-[var(--md-on-surface-variant)]">${escapeHtml(emptyHint)}</p>` : ''}
            ${
              vehicles.length > 0
                ? `<p class="text-xs font-semibold text-[var(--md-primary)] font-mono-num">${vehicles.length} vehículos activos en el mapa para esta línea.</p>`
                : ''
            }
          </div>
        `;
      } else {
        const isGtfsFallback = source === 'gtfs';
        arrivalsHtml = `
          <div class="flex items-center justify-between gap-2 mb-2">
            ${sourceBadgeHtml}
            <button id="btn-refresh-arrivals" type="button" class="min-h-[40px] px-3.5 rounded-full bg-[var(--md-surface-container-low)] border border-[var(--md-outline-variant)]/45 text-xs font-semibold text-[var(--md-on-surface)] hover:bg-[var(--md-surface-container-high)] active:scale-[0.97] md-transition cursor-pointer shrink-0 inline-flex items-center gap-1.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--md-primary)]">
              ${svgIcon('refresh', 'w-3.5 h-3.5', 14)}
              <span>${state.arrivalsLoading ? 'Actualizando...' : 'Actualizar'}</span>
            </button>
          </div>
          ${
            isGtfsFallback && error
              ? `<p class="mb-2.5 text-xs font-medium text-[var(--md-on-surface-variant)]">${escapeHtml(error)}</p>`
              : ''
          }
          ${renderArrivalRows(arrivals, stop.mode, isGtfsFallback)}
        `;
      }
    }

    const key = stopKey(stop);
    const currentFavLabel = state.favoriteLabels.get(key) || '';
    const shareUrl = buildShareLink('parada', key);
    const waHref = buildWhatsAppShareHref(
      `Mira los horarios de la parada ${stop.name} (${modeLabel(stop.mode)}, Cód. ${stop.code}) en ${APP_NAME}:`,
      shareUrl
    );

    const passingRoutes = stop.lines
      .map((lineId) => state.routesByKey.get(`${stop.mode}:${lineId}`))
      .filter((r): r is Route => Boolean(r));

    return `
      <div class="space-y-4">
        <div class="flex items-center justify-between gap-2 flex-wrap">
          <button id="btn-back-detail" type="button" class="min-h-[40px] px-3.5 inline-flex items-center gap-1.5 rounded-full bg-[var(--md-surface-container-low)] border border-[var(--md-outline-variant)]/45 text-xs font-semibold text-[var(--md-on-surface)] hover:bg-[var(--md-surface-container-high)] active:scale-[0.97] md-transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--md-primary)]">
            ${svgIcon('chevron-left', 'w-4 h-4', 16)}
            <span>Volver</span>
          </button>
          <div class="flex items-center gap-1.5">
            <a
              href="${escapeHtml(waHref)}"
              target="_blank"
              rel="noopener noreferrer"
              title="Enviar parada por WhatsApp"
              class="min-h-[40px] px-3.5 inline-flex items-center gap-1.5 rounded-full bg-[var(--md-secondary-container)] text-[var(--md-on-secondary-container)] hover:opacity-90 text-xs font-semibold active:scale-[0.97] md-transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--md-primary)]"
            >
              ${svgIcon('message', 'w-4 h-4', 16)}
              <span>WhatsApp</span>
            </a>
            <button
              id="btn-share-detail"
              type="button"
              data-share-title="${escapeHtml(stop.name)}"
              data-share-text="${escapeHtml(`Parada ${stop.name} (${modeLabel(stop.mode)}) en ${APP_NAME}`)}"
              data-share-url="${escapeHtml(shareUrl)}"
              title="Copiar o compartir enlace"
              aria-label="Compartir enlace de la parada"
              class="h-10 w-10 inline-flex items-center justify-center rounded-full bg-[var(--md-surface-container-low)] border border-[var(--md-outline-variant)]/45 text-[var(--md-on-surface)] hover:bg-[var(--md-surface-container-high)] active:scale-[0.97] md-transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--md-primary)]"
            >
              ${svgIcon('share', 'w-4 h-4', 16)}
            </button>
            <button id="btn-toggle-fav" type="button" class="min-h-[40px] px-3.5 inline-flex items-center gap-1.5 rounded-full border text-xs font-semibold active:scale-[0.97] md-transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--md-primary)] ${
              isFav
                ? 'bg-[var(--md-primary-container)] text-[var(--md-on-primary-container)] border-[var(--md-primary)]/40'
                : 'bg-[var(--md-surface-container-low)] text-[var(--md-on-surface)] border-[var(--md-outline-variant)]/45 hover:bg-[var(--md-surface-container-high)]'
            }">
              ${isFav ? svgIcon('star-filled', 'w-4 h-4', 16) : svgIcon('star', 'w-4 h-4', 16)}
              <span>${isFav ? 'Guardada' : 'Guardar'}</span>
            </button>
          </div>
        </div>

        <div>
          <div class="flex items-center gap-2.5">
            <span class="w-3 h-3 rounded-full shrink-0" style="background-color:${modeAccentColor(stop.mode)}"></span>
            <h2 class="text-lg font-bold tracking-tight text-[var(--md-on-surface)] leading-snug">${escapeHtml(stop.name)}</h2>
          </div>
          <p class="mt-1 pl-5.5 text-xs font-mono-num text-[var(--md-on-surface-variant)]">
            ${escapeHtml(modeLabel(stop.mode))} · Parada ${escapeHtml(stop.code)}${escapeHtml(mun)}
          </p>
          ${
            isFav
              ? (() => {
                  const isCustomActive =
                    Boolean(currentFavLabel) &&
                    !PRESET_FAV_LABELS.some((p) => normalizeText(p) === normalizeText(currentFavLabel));
                  const isEditingThis = state.editingFavLabelKey === key;
                  return `
            <div class="mt-3 flex flex-wrap items-center gap-1.5">
              ${PRESET_FAV_LABELS.map((preset) => {
                const active = normalizeText(currentFavLabel) === normalizeText(preset);
                return `
                  <button
                    type="button"
                    data-fav-preset-key="${escapeHtml(key)}"
                    data-fav-preset-val="${escapeHtml(preset)}"
                    class="fav-preset-btn min-h-[40px] px-3.5 rounded-full text-xs font-semibold border inline-flex items-center gap-1.5 cursor-pointer active:scale-[0.97] md-transition ${
                      active
                        ? 'bg-[var(--md-primary-container)] text-[var(--md-on-primary-container)] border-[var(--md-primary)]/40'
                        : 'bg-[var(--md-surface-container-low)] text-[var(--md-on-surface)] border-[var(--md-outline-variant)]/45 hover:bg-[var(--md-surface-container-high)]'
                    }"
                  >
                    ${svgIcon(favLabelIconName(preset), 'w-3.5 h-3.5', 14)}
                    <span>${preset}</span>
                  </button>
                `;
              }).join('')}
              <button
                type="button"
                data-fav-edit-key="${escapeHtml(key)}"
                class="fav-edit-btn min-h-[40px] px-3.5 rounded-full text-xs font-semibold border inline-flex items-center gap-1.5 cursor-pointer active:scale-[0.97] md-transition ${
                  isCustomActive || isEditingThis
                    ? 'bg-[var(--md-primary-container)] text-[var(--md-on-primary-container)] border-[var(--md-primary)]/40'
                    : 'bg-[var(--md-surface-container-low)] text-[var(--md-on-surface)] border-[var(--md-outline-variant)]/45 hover:bg-[var(--md-surface-container-high)]'
                }"
              >
                ${svgIcon(isCustomActive ? 'tag' : 'edit', 'w-3.5 h-3.5', 14)}
                <span>${isCustomActive ? escapeHtml(currentFavLabel) : 'Otra'}</span>
              </button>
              ${
                currentFavLabel
                  ? `<button type="button" data-fav-clear-key="${escapeHtml(key)}" class="fav-clear-btn min-h-[40px] px-3.5 rounded-full text-xs font-semibold bg-[var(--md-surface-container-low)] text-[var(--md-on-surface-variant)] border border-[var(--md-outline-variant)]/45 hover:bg-[var(--md-surface-container-high)] cursor-pointer active:scale-[0.97] md-transition">Quitar</button>`
                  : ''
              }
              ${
                isEditingThis
                  ? `
                <form data-fav-custom-form="${escapeHtml(key)}" class="fav-custom-form flex items-center gap-2 w-full mt-1.5">
                  <input
                    type="text"
                    maxlength="24"
                    value="${escapeHtml(currentFavLabel)}"
                    placeholder="Escribe una etiqueta personalizada..."
                    class="fav-custom-input flex-1 min-h-[44px] px-4 rounded-full text-sm font-medium bg-[var(--md-surface-container-low)] text-[var(--md-on-surface)] placeholder:text-[var(--md-on-surface-variant)] border border-[var(--md-outline-variant)]/50 focus:outline-none focus:border-[var(--md-primary)] focus-visible:ring-2 focus-visible:ring-[var(--md-primary)]/30"
                  />
                  <button type="submit" class="min-h-[44px] px-5 rounded-full bg-[var(--md-primary)] text-[var(--md-on-primary)] hover:opacity-92 text-xs font-semibold cursor-pointer active:scale-[0.97] md-transition">Guardar</button>
                </form>
              `
                  : ''
              }
            </div>
          `;
                })()
              : ''
          }
        </div>

        <div class="grid grid-cols-2 gap-2">
          <button
            id="btn-stop-as-origin"
            type="button"
            class="min-h-[44px] px-3.5 rounded-full bg-[var(--md-secondary-container)] text-[var(--md-on-secondary-container)] hover:opacity-90 text-xs font-semibold inline-flex items-center justify-center gap-1.5 active:scale-[0.97] md-transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--md-primary)]"
          >
            ${svgIcon('routes', 'w-3.5 h-3.5', 14)}
            <span>Salir desde aquí</span>
          </button>
          <button
            id="btn-stop-as-dest"
            type="button"
            class="min-h-[44px] px-3.5 rounded-full bg-[var(--md-primary)] text-[var(--md-on-primary)] hover:opacity-92 text-xs font-semibold inline-flex items-center justify-center gap-1.5 active:scale-[0.97] md-transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--md-primary)]"
          >
            ${svgIcon('flag', 'w-3.5 h-3.5', 14)}
            <span>Ir hasta aquí</span>
          </button>
        </div>

        <div class="pt-3 border-t border-[var(--md-outline-variant)]/40">
          ${arrivalsHtml}
        </div>

        ${
          passingRoutes.length > 0
            ? `
          <div class="pt-3 border-t border-[var(--md-outline-variant)]/40">
            <h3 class="text-[11px] font-semibold uppercase tracking-wider text-[var(--md-on-surface-variant)] mb-2">Líneas en esta parada</h3>
            <div class="-mx-4 divide-y divide-[var(--md-outline-variant)]/30 border-t border-[var(--md-outline-variant)]/45">
              ${passingRoutes.map((r) => renderRouteRow(r)).join('')}
            </div>
          </div>
        `
            : ''
        }
      </div>
    `;
  };

  const renderRouteDetail = (route: Route) => {
    const directions = buildOrderedDirections(route, state.stops);
    const activeDirIdx = Math.min(state.selectedRouteDir, Math.max(0, directions.length - 1));
    const currentDir = directions[activeDirIdx];
    const orderedStops = currentDir ? currentDir.stops : [];
    const totalUniqueStops = state.stops.filter(
      (s) => s.mode === route.mode && s.lines.includes(route.id)
    ).length;

    const startIdx = state.routeTripStartKey
      ? orderedStops.findIndex((s) => stopKey(s) === state.routeTripStartKey)
      : -1;
    const endIdx = state.routeTripEndKey
      ? orderedStops.findIndex((s) => stopKey(s) === state.routeTripEndKey)
      : -1;
    const startStop = startIdx >= 0 ? orderedStops[startIdx] : null;
    const endStop = endIdx >= 0 ? orderedStops[endIdx] : null;
    const isWrappedLoop = Boolean(currentDir?.isLoop && startIdx >= 0 && endIdx >= 0 && endIdx < startIdx);
    const wrappedHops = isWrappedLoop ? orderedStops.length - startIdx + endIdx : undefined;
    const wrappedDist =
      isWrappedLoop && currentDir && orderedStops.length >= 2
        ? Math.max(0, (currentDir.alongMeters[orderedStops.length - 1] ?? 0) - (currentDir.alongMeters[startIdx] ?? 0)) +
          haversineMeters(
            orderedStops[orderedStops.length - 1].lat,
            orderedStops[orderedStops.length - 1].lon,
            orderedStops[0].lat,
            orderedStops[0].lon
          ) +
          (currentDir.alongMeters[endIdx] ?? 0)
        : undefined;
    const tripEstimate =
      startStop && endStop && startIdx !== endIdx && currentDir
        ? estimateRouteTrip(
            route.mode,
            currentDir.alongMeters[startIdx] ?? 0,
            currentDir.alongMeters[endIdx] ?? 0,
            startIdx,
            endIdx,
            currentDir.hasShape,
            startStop,
            endStop,
            wrappedDist,
            wrappedHops
          )
        : null;

    const minTripIdx = startIdx >= 0 && endIdx >= 0 ? Math.min(startIdx, endIdx) : -1;
    const maxTripIdx = startIdx >= 0 && endIdx >= 0 ? Math.max(startIdx, endIdx) : -1;

    const rKey = routeKey(route);
    const shareUrl = buildShareLink('linea', rKey);
    const waHref = buildWhatsAppShareHref(
      `Mira el recorrido y paradas de la línea ${route.id} (${route.name}) en ${APP_NAME}:`,
      shareUrl
    );
    const accent = modeAccentColor(route.mode);

    return `
      <div class="space-y-4">
        <div class="flex items-center justify-between gap-2">
          <button id="btn-back-detail" type="button" class="min-h-[40px] px-3.5 inline-flex items-center gap-1.5 rounded-full bg-[var(--md-surface-container-low)] border border-[var(--md-outline-variant)]/45 text-xs font-semibold text-[var(--md-on-surface)] hover:bg-[var(--md-surface-container-high)] active:scale-[0.97] md-transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--md-primary)]">
            ${svgIcon('chevron-left', 'w-4 h-4', 16)}
            <span>Todas las líneas</span>
          </button>
          <div class="flex items-center gap-1.5">
            <a
              href="${escapeHtml(waHref)}"
              target="_blank"
              rel="noopener noreferrer"
              title="Enviar línea por WhatsApp"
              class="min-h-[40px] px-3.5 inline-flex items-center gap-1.5 rounded-full bg-[var(--md-secondary-container)] text-[var(--md-on-secondary-container)] hover:opacity-90 text-xs font-semibold active:scale-[0.97] md-transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--md-primary)]"
            >
              ${svgIcon('message', 'w-4 h-4', 16)}
              <span>WhatsApp</span>
            </a>
            <button
              id="btn-share-detail"
              type="button"
              data-share-title="${escapeHtml(`Línea ${route.id} · ${route.name}`)}"
              data-share-text="${escapeHtml(`Línea ${route.id} (${route.name}) en ${APP_NAME}`)}"
              data-share-url="${escapeHtml(shareUrl)}"
              title="Copiar o compartir enlace"
              aria-label="Compartir enlace de la línea"
              class="h-10 w-10 inline-flex items-center justify-center rounded-full bg-[var(--md-surface-container-low)] border border-[var(--md-outline-variant)]/45 text-[var(--md-on-surface)] hover:bg-[var(--md-surface-container-high)] active:scale-[0.97] md-transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--md-primary)]"
            >
              ${svgIcon('share', 'w-4 h-4', 16)}
            </button>
          </div>
        </div>

        <div class="flex items-center gap-3.5 py-2">
          ${renderLineBadge(route.id, route.mode, 'large')}
          <div class="min-w-0">
            <h2 class="text-base font-bold tracking-tight text-[var(--md-on-surface)] leading-snug">${escapeHtml(route.name)}</h2>
            <p class="mt-0.5 text-xs font-mono-num text-[var(--md-on-surface-variant)]">
              ${escapeHtml(modeLabel(route.mode))} · ${totalUniqueStops} paradas${
                state.lineVehicles.length > 0 ? ` · ${state.lineVehicles.length} buses en ruta` : ''
              }
            </p>
          </div>
        </div>

        ${
          directions.length > 1
            ? `
          <div class="grid grid-cols-2 gap-1 p-1 rounded-full bg-[var(--md-surface-container-low)] border border-[var(--md-outline-variant)]/45">
            ${directions
              .map(
                (dir, idx) => `
              <button
                type="button"
                data-route-dir="${idx}"
                class="route-dir-btn min-h-[40px] px-3 rounded-full text-xs font-semibold cursor-pointer active:scale-[0.97] md-transition font-mono-num ${
                  idx === activeDirIdx
                    ? 'bg-[var(--md-primary)] text-[var(--md-on-primary)]'
                    : 'text-[var(--md-on-surface-variant)] hover:text-[var(--md-on-surface)]'
                }"
              >
                ${escapeHtml(dir.label)} (${dir.stops.length})
              </button>
            `
              )
              .join('')}
          </div>
        `
            : ''
        }

        ${
          orderedStops.length >= 2
            ? `
          <div class="rounded-[24px] border border-[var(--md-outline-variant)]/45 bg-[var(--md-surface-container-low)] p-4 space-y-3">
            <div class="flex items-center justify-between gap-2">
              <div class="flex items-center gap-2 min-w-0">
                <span class="text-[var(--md-primary)]">${svgIcon('clock', 'w-4 h-4', 16)}</span>
                <span class="text-xs font-bold uppercase tracking-wider text-[var(--md-on-surface)] truncate">Calcular tramo en línea</span>
              </div>
              ${
                startStop || endStop
                  ? `
                <button
                  id="btn-clear-trip-stops"
                  type="button"
                  class="min-h-[36px] px-3 rounded-full text-xs font-semibold text-[var(--md-primary)] hover:bg-[var(--md-surface-container-high)] active:scale-[0.97] md-transition cursor-pointer shrink-0"
                >
                  Limpiar
                </button>
              `
                  : ''
              }
            </div>

            <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <button
                id="btn-pick-trip-start"
                type="button"
                aria-pressed="${state.routeTripPickTarget === 'start'}"
                class="min-h-[50px] px-3.5 py-2 rounded-2xl border text-left flex flex-col justify-center active:scale-[0.98] md-transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--md-primary)] ${
                  state.routeTripPickTarget === 'start'
                    ? 'bg-[var(--md-primary-container)] text-[var(--md-on-primary-container)] border-[var(--md-primary)]/45'
                    : 'bg-[var(--md-surface-container-lowest)] border-[var(--md-outline-variant)]/45 text-[var(--md-on-surface)] hover:bg-[var(--md-surface-container-high)]'
                }"
              >
                <span class="text-[10px] font-semibold uppercase tracking-wider ${
                  state.routeTripPickTarget === 'start'
                    ? 'text-[var(--md-on-primary-container)]/80'
                    : 'text-[var(--md-on-surface-variant)]'
                }">Parada inicial</span>
                <span class="text-xs font-semibold truncate w-full">${
                  startStop ? `#${startIdx + 1} · ${escapeHtml(startStop.name)}` : 'Seleccionar parada'
                }</span>
              </button>

              <button
                id="btn-pick-trip-end"
                type="button"
                aria-pressed="${state.routeTripPickTarget === 'end'}"
                class="min-h-[50px] px-3.5 py-2 rounded-2xl border text-left flex flex-col justify-center active:scale-[0.98] md-transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--md-primary)] ${
                  state.routeTripPickTarget === 'end'
                    ? 'bg-[var(--md-primary-container)] text-[var(--md-on-primary-container)] border-[var(--md-primary)]/45'
                    : 'bg-[var(--md-surface-container-lowest)] border-[var(--md-outline-variant)]/45 text-[var(--md-on-surface)] hover:bg-[var(--md-surface-container-high)]'
                }"
              >
                <span class="text-[10px] font-semibold uppercase tracking-wider ${
                  state.routeTripPickTarget === 'end'
                    ? 'text-[var(--md-on-primary-container)]/80'
                    : 'text-[var(--md-on-surface-variant)]'
                }">Parada final</span>
                <span class="text-xs font-semibold truncate w-full">${
                  endStop ? `#${endIdx + 1} · ${escapeHtml(endStop.name)}` : 'Seleccionar parada'
                }</span>
              </button>
            </div>

            ${
              state.routeTripPickTarget
                ? `
              <div class="flex items-center justify-between gap-2 rounded-2xl bg-[var(--md-surface-container-lowest)] border border-[var(--md-primary)]/35 px-3.5 py-2.5">
                <span class="text-xs font-medium text-[var(--md-on-surface-variant)]">
                  Pulsa una parada de la lista para marcarla como <strong class="text-[var(--md-on-surface)]">${
                    state.routeTripPickTarget === 'start' ? 'parada inicial' : 'parada final'
                  }</strong>.
                </span>
                <button
                  id="btn-cancel-trip-pick"
                  type="button"
                  class="min-h-[36px] px-3 rounded-full text-xs font-semibold text-[var(--md-on-surface)] hover:bg-[var(--md-surface-container-high)] shrink-0 active:scale-[0.97] md-transition cursor-pointer"
                >
                  Cancelar
                </button>
              </div>
            `
                : ''
            }

            ${
              tripEstimate && startStop && endStop
                ? `
              <div class="rounded-2xl bg-[var(--md-surface-container-lowest)] border border-[var(--md-outline-variant)]/45 p-3.5 space-y-2.5">
                <div class="grid grid-cols-2 gap-3">
                  <div>
                    <div class="text-[11px] font-medium text-[var(--md-on-surface-variant)]">Paradas entre medias</div>
                    <div class="mt-0.5 text-lg font-extrabold font-mono-num text-[var(--md-on-surface)]">
                      ${tripEstimate.intermediateStops} ${tripEstimate.intermediateStops === 1 ? 'parada' : 'paradas'}
                    </div>
                    <div class="text-[11px] font-mono-num text-[var(--md-on-surface-variant)]">
                      ${tripEstimate.hops} ${tripEstimate.hops === 1 ? 'tramo' : 'tramos'} · #${startIdx + 1} → #${endIdx + 1}
                    </div>
                  </div>
                  <div>
                    <div class="text-[11px] font-medium text-[var(--md-on-surface-variant)]">Tiempo estimado</div>
                    <div class="mt-0.5 text-lg font-extrabold font-mono-num text-[var(--md-primary)]">
                      ~${tripEstimate.estimatedMinutes} min
                    </div>
                    <div class="text-[11px] font-mono-num text-[var(--md-on-surface-variant)]">
                      ${formatDistance(tripEstimate.distanceMeters)} aprox.
                    </div>
                  </div>
                </div>
                <div class="pt-2.5 border-t border-[var(--md-outline-variant)]/35 flex items-center justify-between gap-2">
                  <span class="text-xs text-[var(--md-on-surface-variant)] truncate">
                    ${escapeHtml(startStop.name)} → ${escapeHtml(endStop.name)}
                  </span>
                  <button
                    id="btn-swap-trip-stops"
                    type="button"
                    aria-label="Intercambiar parada inicial y final"
                    class="min-h-[38px] px-3.5 rounded-full inline-flex items-center gap-1.5 bg-[var(--md-secondary-container)] text-[var(--md-on-secondary-container)] hover:opacity-90 text-xs font-semibold shrink-0 active:scale-[0.97] md-transition cursor-pointer"
                  >
                    ${svgIcon('swap', 'w-3.5 h-3.5', 14)}
                    <span>Invertir</span>
                  </button>
                </div>
              </div>
            `
                : ''
            }
          </div>
        `
            : ''
        }

        ${
          currentDir?.subtitle
            ? `<p class="text-xs font-medium text-[var(--md-on-surface-variant)] truncate">${escapeHtml(currentDir.subtitle)}</p>`
            : ''
        }

        <div class="-mx-4 divide-y divide-[var(--md-outline-variant)]/30 border-t border-[var(--md-outline-variant)]/45">
          ${
            orderedStops.length > 0
              ? orderedStops
                  .map((s, idx) => {
                    const isEndpoint = idx === 0 || idx === orderedStops.length - 1;
                    const sKey = stopKey(s);
                    const isTripStart = sKey === state.routeTripStartKey;
                    const isTripEnd = sKey === state.routeTripEndKey;
                    const isBetweenTrip =
                      startIdx >= 0 &&
                      endIdx >= 0 &&
                      (isWrappedLoop ? idx > startIdx || idx < endIdx : minTripIdx >= 0 && idx > minTripIdx && idx < maxTripIdx);
                    const munStr = s.municipality ? ` · ${s.municipality}` : '';
                    const rowBg =
                      isTripStart || isTripEnd
                        ? 'bg-[var(--md-primary-container)]/55'
                        : isBetweenTrip
                          ? 'bg-[var(--md-surface-container-low)]'
                          : '';
                    return `
                      <button
                        type="button"
                        data-stop-key="${escapeHtml(sKey)}"
                        class="stop-row w-full min-h-[62px] py-3 px-4 flex items-center justify-between gap-3 text-left ${rowBg} hover:bg-[var(--md-surface-container-high)]/70 active:scale-[0.99] md-transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--md-primary)]"
                      >
                        <div class="flex items-center gap-3 min-w-0 flex-1">
                          <span
                            class="w-6 h-6 rounded-full flex items-center justify-center text-[11px] font-bold font-mono-num shrink-0"
                            style="background-color:${isEndpoint ? accent : 'transparent'};color:${isEndpoint ? (route.mode === 'metro' ? '#0a1a08' : '#ffffff') : 'inherit'};border:2px solid ${accent}"
                          >${idx + 1}</span>
                          <div class="min-w-0 flex-1">
                            <div class="flex items-center gap-2 min-w-0">
                              <span class="text-sm font-semibold text-[var(--md-on-surface)] truncate">${escapeHtml(s.name)}</span>
                              ${
                                isTripStart
                                  ? `<span class="px-2 py-0.5 rounded-full bg-[var(--md-primary)] text-[var(--md-on-primary)] text-[10px] font-bold shrink-0">Inicio</span>`
                                  : isTripEnd
                                    ? `<span class="px-2 py-0.5 rounded-full bg-[var(--md-primary)] text-[var(--md-on-primary)] text-[10px] font-bold shrink-0">Fin</span>`
                                    : ''
                              }
                            </div>
                            <div class="text-xs text-[var(--md-on-surface-variant)] truncate font-mono-num">Cód. ${escapeHtml(s.code)}${escapeHtml(munStr)}</div>
                          </div>
                        </div>
                        ${
                          state.routeTripPickTarget
                            ? `<span class="text-xs font-semibold text-[var(--md-primary)] shrink-0">${
                                state.routeTripPickTarget === 'start' ? 'Marcar inicio' : 'Marcar fin'
                              }</span>`
                            : `<span class="text-[var(--md-on-surface-variant)] shrink-0">${svgIcon('chevron-right', 'w-4 h-4', 16)}</span>`
                        }
                      </button>
                    `;
                  })
                  .join('')
              : `<p class="py-4 px-4 text-xs font-medium text-[var(--md-on-surface-variant)]">Sin paradas registradas para esta línea.</p>`
          }
        </div>
      </div>
    `;
  };

  const renderMobileFooter = () => `
    <footer class="lg:hidden mt-5 pt-3 border-t border-[var(--md-outline-variant)]/40 flex items-center justify-between gap-3">
      <span class="text-xs font-medium text-[var(--md-on-surface-variant)] truncate">${APP_NAME}</span>
      <a
        href="${KOFI_URL}"
        target="_blank"
        rel="noopener noreferrer"
        aria-label="Donación en Ko-fi"
        class="min-h-[40px] px-4 rounded-full inline-flex items-center gap-1.5 bg-[var(--md-secondary-container)] text-[var(--md-on-secondary-container)] hover:opacity-90 text-xs font-semibold whitespace-nowrap shrink-0 active:scale-[0.97] md-transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--md-primary)]"
      >
        ${svgIcon('kofi', 'w-4 h-4', 16)}
        <span>Donación</span>
      </a>
    </footer>
  `;

  const buildPlannerShareSummary = (it: PlannedItinerary): string => {
    const lines: string[] = [
      `Cómo llegar en Granada (${APP_NAME}):`,
      `Salida: ${it.origin.label}`,
      `Destino: ${it.destination.label}`,
      `Duración aprox.: ~${it.totalMinutes} min (${it.transfers === 0 ? 'Directa' : `${it.transfers} ${it.transfers === 1 ? 'transbordo' : 'transbordos'}`})`,
      '',
    ];
    it.legs.forEach((leg, idx) => {
      if (leg.type === 'walk') {
        lines.push(`${idx + 1}. Camina ~${leg.minutes} min (${formatDistance(leg.distanceMeters)}) hasta ${leg.toLabel}`);
      } else {
        const dirText = leg.directionSubtitle ? ` (${leg.directionSubtitle})` : '';
        lines.push(
          `${idx + 1}. ${modeLabel(leg.route.mode)} L${leg.route.id}${dirText}: Sube en ${leg.boardStop.name} → Bájate en ${leg.alightStop.name} (~${leg.totalLegMinutes} min)`
        );
      }
    });
    return lines.join('\n');
  };

  const renderPlannerSuggestionsHtml = (): string => {
    if (!state.plannerActiveField) return '';
    const items = state.plannerSuggestions;
    if (items.length === 0 && !state.plannerGeocodeLoading) {
      return `
        <div class="rounded-2xl border border-[var(--md-outline-variant)]/45 bg-[var(--md-surface-container-lowest)] p-3.5 text-xs text-[var(--md-on-surface-variant)]">
          No se encontraron paradas o lugares. Prueba otro nombre o pulsa "Mapa".
        </div>
      `;
    }

    return `
      <div class="rounded-2xl border border-[var(--md-outline-variant)]/45 bg-[var(--md-surface-container-lowest)] overflow-hidden divide-y divide-[var(--md-outline-variant)]/30">
        ${items
          .map((item, idx) => {
            const p = item.point;
            const dotColor = p.stop ? modeAccentColor(p.stop.mode) : null;
            return `
              <button
                type="button"
                data-planner-sug-idx="${idx}"
                class="planner-sug-btn w-full min-h-[54px] px-3.5 py-2.5 flex items-center justify-between gap-2.5 text-left hover:bg-[var(--md-surface-container-low)] active:scale-[0.99] md-transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--md-primary)]"
              >
                <div class="min-w-0 flex-1 flex items-center gap-2.5">
                  ${
                    dotColor
                      ? `<span class="w-2.5 h-2.5 rounded-full shrink-0" style="background-color:${dotColor}"></span>`
                      : `<span class="text-[var(--md-primary)] shrink-0">${svgIcon(p.kind === 'geolocation' ? 'locate' : 'map-pin', 'w-4 h-4', 16)}</span>`
                  }
                  <div class="min-w-0">
                    <div class="text-sm font-semibold text-[var(--md-on-surface)] truncate">${escapeHtml(p.label)}</div>
                    ${p.subtitle ? `<div class="text-xs text-[var(--md-on-surface-variant)] truncate font-mono-num">${escapeHtml(p.subtitle)}</div>` : ''}
                  </div>
                </div>
                ${
                  item.badge
                    ? `<span class="text-[11px] font-semibold text-[var(--md-primary)] shrink-0">${escapeHtml(item.badge)}</span>`
                    : ''
                }
              </button>
            `;
          })
          .join('')}
        ${
          state.plannerGeocodeLoading
            ? `<div class="px-3.5 py-2.5 text-[11px] font-medium text-[var(--md-on-surface-variant)]">Buscando calles y lugares en Granada...</div>`
            : ''
        }
      </div>
    `;
  };

  const renderPlannerPanel = (): string => {
    const selectedIt = state.plannerItineraries[state.plannerSelectedIdx] ?? null;
    const hasBoth = Boolean(state.plannerOrigin && state.plannerDest);

    let resultsHtml = '';
    if (!hasBoth) {
      resultsHtml = `
        <div class="rounded-[24px] border border-[var(--md-outline-variant)]/45 bg-[var(--md-surface-container-low)] p-4 space-y-2">
          <div class="text-sm font-bold text-[var(--md-on-surface)]">Elige salida y destino</div>
          <p class="text-xs text-[var(--md-on-surface-variant)] leading-relaxed">
            Escribe una parada, dirección o lugar de Granada, usa tu GPS o toca <strong class="text-[var(--md-on-surface)]">Mapa</strong> para señalar cualquier punto. Calculamos la ruta más rápida combinando Bus Urbano, Interurbano y Metro con los transbordos necesarios.
          </p>
        </div>
      `;
    } else if (!selectedIt) {
      resultsHtml = `
        <div class="rounded-[24px] border border-[var(--md-outline-variant)]/45 bg-[var(--md-surface-container-low)] p-5 text-center space-y-2">
          <span class="inline-flex items-center justify-center w-10 h-10 rounded-full bg-[var(--md-warning-container)] text-[var(--md-on-warning-container)] mx-auto">${svgIcon('alert', 'w-5 h-5', 20)}</span>
          <p class="text-sm font-bold text-[var(--md-on-surface)]">No hay ruta directa o con transbordo cerca</p>
          <p class="text-xs text-[var(--md-on-surface-variant)] leading-relaxed">
            ${
              state.plannerWalkOnlyMeters > 0
                ? `Distancia en línea recta / a pie: ~${state.plannerWalkOnlyMinutes} min (${formatDistance(state.plannerWalkOnlyMeters)}). Prueba mover algún punto más cerca de una parada.`
                : 'Prueba mover el origen o el destino más cerca de una parada de Bus o Metro.'
            }
          </p>
        </div>
      `;
    } else {
      const shareSummary = buildPlannerShareSummary(selectedIt);
      const waHref = buildWhatsAppShareHref(shareSummary, `${window.location.origin}${window.location.pathname}`);
      const legRides = selectedIt.legs.filter((l): l is PlannedRideLeg => l.type === 'ride');
      const lineSummaryBadges = legRides
        .map((l) => renderLineBadge(l.route.id, l.route.mode, 'compact'))
        .join(`<span class="text-[var(--md-on-surface-variant)]">${svgIcon('arrow-right', 'w-3 h-3', 12)}</span>`);

      resultsHtml = `
        <div class="space-y-3">
          ${
            state.plannerItineraries.length > 1
              ? `
            <div class="flex gap-1.5 overflow-x-auto native-scroll pb-0.5">
              ${state.plannerItineraries
                .map((it, idx) => {
                  const active = idx === state.plannerSelectedIdx;
                  const itRides = it.legs.filter((l): l is PlannedRideLeg => l.type === 'ride');
                  return `
                    <button
                      type="button"
                      data-planner-it-idx="${idx}"
                      class="planner-it-btn min-h-[54px] px-3.5 py-2 rounded-2xl border text-left shrink-0 active:scale-[0.97] md-transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--md-primary)] ${
                        active
                          ? 'bg-[var(--md-primary-container)] text-[var(--md-on-primary-container)] border-[var(--md-primary)]/45'
                          : 'bg-[var(--md-surface-container-low)] border-[var(--md-outline-variant)]/45 text-[var(--md-on-surface)] hover:bg-[var(--md-surface-container-high)]'
                      }"
                    >
                      <div class="flex items-center justify-between gap-2">
                        <span class="text-[11px] font-bold">${escapeHtml(it.label)}</span>
                        <span class="text-xs font-extrabold font-mono-num">~${it.totalMinutes} min</span>
                      </div>
                      <div class="mt-1 flex items-center gap-1">
                        ${itRides
                          .map((r) => `<span class="px-1.5 py-0.5 rounded-md text-[10px] font-bold font-mono-num" style="background-color:${modeAccentColor(r.route.mode)};color:${r.route.mode === 'metro' ? '#0a1a08' : '#ffffff'}">${escapeHtml(r.route.id)}</span>`)
                          .join(`<span class="text-[10px] opacity-60">→</span>`)}
                      </div>
                    </button>
                  `;
                })
                .join('')}
            </div>
          `
              : ''
          }

          <!-- Resumen principal del itinerario -->
          <div class="rounded-[24px] border border-[var(--md-outline-variant)]/45 bg-[var(--md-surface-container-low)] p-4 space-y-3">
            <div class="flex items-start justify-between gap-3">
              <div>
                <div class="flex items-baseline gap-2">
                  <span class="text-2xl font-extrabold font-mono-num text-[var(--md-primary)]">~${selectedIt.totalMinutes} min</span>
                  <span class="text-xs font-semibold text-[var(--md-on-surface-variant)]">
                    ${selectedIt.transfers === 0 ? 'Ruta directa' : selectedIt.transfers === 1 ? '1 transbordo' : `${selectedIt.transfers} transbordos`}
                  </span>
                </div>
                <div class="mt-1.5 flex items-center gap-1.5 flex-wrap">
                  ${lineSummaryBadges}
                  <span class="text-xs font-mono-num text-[var(--md-on-surface-variant)] ml-1">
                    · ${selectedIt.walkMinutes > 0 ? `${selectedIt.walkMinutes} min a pie` : 'Sin caminar'}
                  </span>
                </div>
              </div>
              <div class="flex items-center gap-1.5 shrink-0">
                <a
                  href="${escapeHtml(waHref)}"
                  target="_blank"
                  rel="noopener noreferrer"
                  title="Enviar ruta por WhatsApp"
                  aria-label="Enviar ruta por WhatsApp"
                  class="h-10 w-10 rounded-full inline-flex items-center justify-center bg-[var(--md-secondary-container)] text-[var(--md-on-secondary-container)] hover:opacity-90 active:scale-[0.97] md-transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--md-primary)]"
                >
                  ${svgIcon('message', 'w-4 h-4', 16)}
                </a>
                <button
                  id="btn-share-planner"
                  type="button"
                  title="Copiar resumen de ruta"
                  aria-label="Compartir o copiar ruta"
                  class="h-10 w-10 rounded-full inline-flex items-center justify-center bg-[var(--md-surface-container-lowest)] border border-[var(--md-outline-variant)]/45 text-[var(--md-on-surface)] hover:bg-[var(--md-surface-container-high)] active:scale-[0.97] md-transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--md-primary)]"
                >
                  ${svgIcon('share', 'w-4 h-4', 16)}
                </button>
              </div>
            </div>

            ${
              state.plannerWalkOnlyMinutes > 0 && state.plannerWalkOnlyMinutes <= selectedIt.totalMinutes + 4
                ? `
              <div class="px-3.5 py-2.5 rounded-2xl bg-[var(--md-surface-container-lowest)] border border-[var(--md-outline-variant)]/40 flex items-center justify-between gap-2 text-xs">
                <span class="inline-flex items-center gap-1.5 text-[var(--md-on-surface-variant)] font-medium">
                  ${svgIcon('walk', 'w-3.5 h-3.5', 14)}
                  <span>Alternativa caminando directo</span>
                </span>
                <span class="font-bold font-mono-num text-[var(--md-on-surface)]">~${state.plannerWalkOnlyMinutes} min (${formatDistance(state.plannerWalkOnlyMeters)})</span>
              </div>
            `
                : ''
            }
          </div>

          <!-- Paso a paso detallado: dónde subir y dónde bajar -->
          <div class="space-y-2.5">
            ${selectedIt.legs
              .map((leg) => {
                if (leg.type === 'walk') {
                  return `
                    <div class="rounded-2xl border border-dashed border-[var(--md-outline-variant)] bg-[var(--md-surface-container-lowest)] px-3.5 py-3 flex items-center justify-between gap-3">
                      <div class="flex items-center gap-2.5 min-w-0">
                        <span class="w-8 h-8 rounded-full bg-[var(--md-surface-container)] text-[var(--md-on-surface-variant)] flex items-center justify-center shrink-0">
                          ${svgIcon('walk', 'w-4 h-4', 16)}
                        </span>
                        <div class="min-w-0">
                          <div class="text-xs font-bold text-[var(--md-on-surface)] truncate">
                            ${leg.isTransfer ? 'Transbordo a pie' : 'Camina'} hasta ${escapeHtml(leg.toLabel)}
                          </div>
                          <div class="text-[11px] text-[var(--md-on-surface-variant)] font-mono-num">
                            ${formatDistance(leg.distanceMeters)} aprox.
                          </div>
                        </div>
                      </div>
                      <span class="text-xs font-bold font-mono-num text-[var(--md-on-surface)] shrink-0">~${leg.minutes} min</span>
                    </div>
                  `;
                }

                const accent = modeAccentColor(leg.route.mode);
                return `
                  <div class="rounded-2xl border border-[var(--md-outline-variant)]/45 bg-[var(--md-surface-container-lowest)] p-3.5 space-y-3">
                    <div class="flex items-center justify-between gap-2.5">
                      <div class="flex items-center gap-2.5 min-w-0">
                        ${renderLineBadge(leg.route.id, leg.route.mode)}
                        <div class="min-w-0">
                          <div class="text-xs font-bold text-[var(--md-on-surface)] truncate">${escapeHtml(leg.route.name)}</div>
                          <div class="text-[11px] text-[var(--md-on-surface-variant)] truncate">
                            ${escapeHtml(modeLabel(leg.route.mode))}${leg.directionSubtitle ? ` · ${escapeHtml(leg.directionSubtitle)}` : ''}
                          </div>
                        </div>
                      </div>
                      <span class="text-xs font-extrabold font-mono-num text-[var(--md-primary)] shrink-0">~${leg.totalLegMinutes} min</span>
                    </div>

                    <div class="relative pl-4 space-y-2.5">
                      <div class="absolute left-[5px] top-2.5 bottom-2.5 w-0.5 rounded-full" style="background-color:${accent}"></div>

                      <button
                        type="button"
                        data-stop-key="${escapeHtml(stopKey(leg.boardStop))}"
                        class="stop-row w-full text-left flex items-start justify-between gap-2 rounded-xl p-2 -my-1 hover:bg-[var(--md-surface-container-low)] md-transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--md-primary)]"
                      >
                        <div class="min-w-0">
                          <div class="text-[10px] font-extrabold uppercase tracking-wider text-[var(--md-primary)]">Sube en</div>
                          <div class="text-sm font-bold text-[var(--md-on-surface)] truncate">${escapeHtml(leg.boardStop.name)}</div>
                          <div class="text-[11px] font-mono-num text-[var(--md-on-surface-variant)]">
                            Cód. ${escapeHtml(leg.boardStop.code)}${leg.boardStop.municipality ? ` · ${escapeHtml(leg.boardStop.municipality)}` : ''}
                          </div>
                        </div>
                        <span class="text-[var(--md-on-surface-variant)] pt-2 shrink-0">${svgIcon('chevron-right', 'w-4 h-4', 16)}</span>
                      </button>

                      <div class="px-2 py-1 text-[11px] font-mono-num text-[var(--md-on-surface-variant)]">
                        ${leg.hops} ${leg.hops === 1 ? 'parada' : 'paradas'} (${formatDistance(leg.distanceMeters)}) · ~${leg.rideMinutes} min viaje + ~${leg.waitMinutes} min espera
                      </div>

                      <button
                        type="button"
                        data-stop-key="${escapeHtml(stopKey(leg.alightStop))}"
                        class="stop-row w-full text-left flex items-start justify-between gap-2 rounded-xl p-2 -my-1 hover:bg-[var(--md-surface-container-low)] md-transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--md-primary)]"
                      >
                        <div class="min-w-0">
                          <div class="text-[10px] font-extrabold uppercase tracking-wider text-[var(--md-on-surface-variant)]">Bájate en</div>
                          <div class="text-sm font-bold text-[var(--md-on-surface)] truncate">${escapeHtml(leg.alightStop.name)}</div>
                          <div class="text-[11px] font-mono-num text-[var(--md-on-surface-variant)]">
                            Cód. ${escapeHtml(leg.alightStop.code)}${leg.alightStop.municipality ? ` · ${escapeHtml(leg.alightStop.municipality)}` : ''}
                          </div>
                        </div>
                        <span class="text-[var(--md-on-surface-variant)] pt-2 shrink-0">${svgIcon('chevron-right', 'w-4 h-4', 16)}</span>
                      </button>
                    </div>
                  </div>
                `;
              })
              .join('')}
          </div>
        </div>
      `;
    }

    return `
      <div class="space-y-3.5">
        <div class="flex items-center justify-between gap-2">
          <button id="btn-planner-back" type="button" class="min-h-[40px] px-3.5 inline-flex items-center gap-1.5 rounded-full bg-[var(--md-surface-container-low)] border border-[var(--md-outline-variant)]/45 text-xs font-semibold text-[var(--md-on-surface)] hover:bg-[var(--md-surface-container-high)] active:scale-[0.97] md-transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--md-primary)]">
            ${svgIcon('chevron-left', 'w-4 h-4', 16)}
            <span>Volver</span>
          </button>
          <span class="text-sm font-bold text-[var(--md-on-surface)] truncate lg:hidden">Cómo llegar</span>
          ${
            state.plannerOrigin || state.plannerDest || state.plannerOriginQuery || state.plannerDestQuery
              ? `
            <button id="btn-planner-clear" type="button" class="min-h-[40px] px-3.5 rounded-full bg-[var(--md-surface-container-low)] border border-[var(--md-outline-variant)]/45 text-xs font-semibold text-[var(--md-on-surface-variant)] hover:bg-[var(--md-surface-container-high)] hover:text-[var(--md-on-surface)] active:scale-[0.97] md-transition cursor-pointer">
              Limpiar
            </button>
          `
              : `<span class="w-[70px]"></span>`
          }
        </div>

        <!-- Formulario Salida y Destino -->
        <div class="rounded-[24px] border border-[var(--md-outline-variant)]/45 bg-[var(--md-surface-container-low)] p-3.5 space-y-2.5">
          <!-- Salida -->
          <div class="flex items-center gap-1.5">
            <div class="relative flex-1 flex items-center min-w-0">
              <span class="w-2.5 h-2.5 rounded-full bg-[var(--md-primary)] absolute left-3.5 pointer-events-none"></span>
              <input
                id="planner-origin-input"
                type="search"
                autocomplete="off"
                value="${escapeHtml(state.plannerOriginQuery)}"
                placeholder="Salida: parada, calle o ubicación..."
                class="w-full min-h-[44px] pl-9 pr-3.5 rounded-full bg-[var(--md-surface-container-lowest)] text-[var(--md-on-surface)] placeholder:text-[var(--md-on-surface-variant)] border border-[var(--md-outline-variant)]/50 focus:border-[var(--md-primary)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--md-primary)]/30 text-sm font-medium md-transition"
              />
            </div>
            <button
              id="btn-planner-gps"
              type="button"
              title="Usar mi ubicación actual como salida"
              aria-label="Usar mi ubicación"
              class="h-11 w-11 rounded-full flex items-center justify-center bg-[var(--md-surface-container-lowest)] border border-[var(--md-outline-variant)]/50 text-[var(--md-primary)] hover:bg-[var(--md-surface-container-high)] shrink-0 active:scale-[0.97] md-transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--md-primary)]"
            >
              ${svgIcon('locate', 'w-4 h-4', 16)}
            </button>
            <button
              id="btn-planner-pick-origin"
              type="button"
              title="Señalar salida en el mapa"
              class="min-h-[44px] px-3 rounded-full flex items-center justify-center gap-1 border text-xs font-semibold shrink-0 active:scale-[0.97] md-transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--md-primary)] ${
                state.plannerPickTarget === 'origin'
                  ? 'bg-[var(--md-primary)] text-[var(--md-on-primary)] border-[var(--md-primary)]'
                  : 'bg-[var(--md-surface-container-lowest)] border-[var(--md-outline-variant)]/50 text-[var(--md-on-surface)] hover:bg-[var(--md-surface-container-high)]'
              }"
            >
              ${svgIcon('map-pin', 'w-3.5 h-3.5', 14)}
              <span>Mapa</span>
            </button>
          </div>

          <div class="flex items-center justify-end pr-1 -my-1">
            <button
              id="btn-planner-swap"
              type="button"
              aria-label="Invertir salida y destino"
              class="min-h-[36px] px-3 rounded-full inline-flex items-center gap-1 text-[11px] font-semibold text-[var(--md-primary)] hover:bg-[var(--md-surface-container-high)] active:scale-[0.97] md-transition cursor-pointer"
            >
              ${svgIcon('swap', 'w-3.5 h-3.5', 14)}
              <span>Invertir</span>
            </button>
          </div>

          <!-- Destino -->
          <div class="flex items-center gap-1.5">
            <div class="relative flex-1 flex items-center min-w-0">
              <span class="text-[var(--md-on-surface)] absolute left-3 pointer-events-none">${svgIcon('flag', 'w-3.5 h-3.5', 14)}</span>
              <input
                id="planner-dest-input"
                type="search"
                autocomplete="off"
                value="${escapeHtml(state.plannerDestQuery)}"
                placeholder="Destino: parada, calle o lugar..."
                class="w-full min-h-[44px] pl-9 pr-3.5 rounded-full bg-[var(--md-surface-container-lowest)] text-[var(--md-on-surface)] placeholder:text-[var(--md-on-surface-variant)] border border-[var(--md-outline-variant)]/50 focus:border-[var(--md-primary)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--md-primary)]/30 text-sm font-medium md-transition"
              />
            </div>
            <button
              id="btn-planner-pick-dest"
              type="button"
              title="Señalar destino en el mapa"
              class="min-h-[44px] px-3 rounded-full flex items-center justify-center gap-1 border text-xs font-semibold shrink-0 active:scale-[0.97] md-transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--md-primary)] ${
                state.plannerPickTarget === 'destination'
                  ? 'bg-[var(--md-primary)] text-[var(--md-on-primary)] border-[var(--md-primary)]'
                  : 'bg-[var(--md-surface-container-lowest)] border-[var(--md-outline-variant)]/50 text-[var(--md-on-surface)] hover:bg-[var(--md-surface-container-high)]'
              }"
            >
              ${svgIcon('map-pin', 'w-3.5 h-3.5', 14)}
              <span>Mapa</span>
            </button>
          </div>

          <div id="planner-suggestions-box" class="${state.plannerActiveField ? '' : 'hidden'}">
            ${renderPlannerSuggestionsHtml()}
          </div>
        </div>

        ${resultsHtml}
      </div>
    `;
  };

  const renderPanel = () => {
    updateNavAndModeButtons();

    if (state.plannerOpen) {
      panelBody.innerHTML = renderPlannerPanel() + renderMobileFooter();
      wireDynamicHandlers();
      return;
    }

    if (state.selectedStop) {
      panelBody.innerHTML = renderStopDetail(state.selectedStop) + renderMobileFooter();
      wireDynamicHandlers();
      return;
    }

    if (state.selectedRoute) {
      panelBody.innerHTML = renderRouteDetail(state.selectedRoute) + renderMobileFooter();
      wireDynamicHandlers();
      return;
    }

    const q = normalizeText(state.query);

    if (q.length > 0) {
      const matchedRoutes = state.routes
        .filter(
          (r) =>
            matchesMode(r.mode) &&
            (normalizeText(r.id).includes(q) || normalizeText(r.name).includes(q))
        )
        .slice(0, 12);

      const matchedStops = state.stops
        .filter(
          (s) =>
            matchesMode(s.mode) &&
            (normalizeText(s.name).includes(q) ||
              normalizeText(s.code).includes(q) ||
              (s.municipality && normalizeText(s.municipality).includes(q)))
        )
        .slice(0, 40);

      let html = '';
      if (matchedRoutes.length > 0) {
        html += `<h3 class="text-[11px] font-semibold uppercase tracking-wider text-[var(--md-on-surface-variant)] mb-2 font-mono-num">Líneas · ${matchedRoutes.length}</h3>`;
        html += `<div class="-mx-4 mb-4 divide-y divide-[var(--md-outline-variant)]/30 border-y border-[var(--md-outline-variant)]/45">${matchedRoutes.map(renderRouteRow).join('')}</div>`;
      }
      if (matchedStops.length > 0) {
        html += `<h3 class="text-[11px] font-semibold uppercase tracking-wider text-[var(--md-on-surface-variant)] mb-2 font-mono-num">Paradas · ${matchedStops.length}</h3>`;
        html += `<div class="-mx-4 divide-y divide-[var(--md-outline-variant)]/30 border-y border-[var(--md-outline-variant)]/45">${matchedStops.map((s) => renderStopRow(s)).join('')}</div>`;
      }
      if (!html) {
        html = `<div class="py-10 text-center text-sm text-[var(--md-on-surface-variant)]">No se encontraron líneas ni paradas en Granada para "${escapeHtml(state.query)}".</div>`;
      }
      panelBody.innerHTML = html + renderMobileFooter();
      wireDynamicHandlers();
      return;
    }

    if (state.tab === 'favoritos') {
      const favStops = getOrderedFavoriteStops(true);

      if (favStops.length === 0) {
        panelBody.innerHTML = `
          <div class="py-10 px-5 rounded-[24px] bg-[var(--md-surface-container-low)] border border-[var(--md-outline-variant)]/45 text-center space-y-2">
            <span class="inline-flex items-center justify-center w-11 h-11 rounded-full bg-[var(--md-primary-container)] text-[var(--md-on-primary-container)] mx-auto">${svgIcon('star', 'w-5 h-5', 20)}</span>
            <p class="text-sm font-bold text-[var(--md-on-surface)]">Aún no tienes paradas guardadas</p>
            <p class="text-xs text-[var(--md-on-surface-variant)] max-w-xs mx-auto leading-relaxed">Toca cualquier parada en el mapa o en el buscador y pulsa "Guardar" para ver sus próximas salidas sin abrirlas.</p>
          </div>
          ${renderMobileFooter()}
        `;
      } else {
        const keyLimit = Math.min(3, favStops.length);
        panelBody.innerHTML = `
          <div class="mb-2 flex items-center justify-between gap-2">
            <span class="text-[11px] font-semibold uppercase tracking-wider text-[var(--md-on-surface-variant)] font-mono-num">
              Próximas salidas · ${keyLimit} ${keyLimit === 1 ? 'parada clave' : 'paradas clave'}
            </span>
            <button id="btn-refresh-favs" type="button" class="min-h-[38px] px-3.5 rounded-full bg-[var(--md-surface-container-low)] border border-[var(--md-outline-variant)]/45 text-xs font-semibold text-[var(--md-on-surface)] hover:bg-[var(--md-surface-container-high)] active:scale-[0.97] md-transition cursor-pointer inline-flex items-center gap-1.5">
              ${svgIcon('refresh', 'w-3.5 h-3.5', 14)}
              <span>Actualizar</span>
            </button>
          </div>
          <div class="-mx-4 divide-y divide-[var(--md-outline-variant)]/30 border-y border-[var(--md-outline-variant)]/45">
            ${favStops.map((s, idx) => renderFavoriteStopRow(s, idx < 3, true)).join('')}
          </div>
          ${renderMobileFooter()}
        `;
        wireDynamicHandlers();
      }
      return;
    }

    if (state.tab === 'lineas') {
      const filteredRoutes = state.routes.filter((r) => matchesMode(r.mode));
      panelBody.innerHTML = `
        <div class="mb-2 text-[11px] font-semibold uppercase tracking-wider text-[var(--md-on-surface-variant)] font-mono-num">${filteredRoutes.length} líneas en Granada</div>
        <div class="-mx-4 divide-y divide-[var(--md-outline-variant)]/30 border-y border-[var(--md-outline-variant)]/45">
          ${filteredRoutes.map(renderRouteRow).join('')}
        </div>
        ${renderMobileFooter()}
      `;
      wireDynamicHandlers();
      return;
    }

    let html = `
      <div class="mb-4 p-4 rounded-[24px] bg-[var(--md-surface-container-low)] border border-[var(--md-outline-variant)]/45 flex items-center justify-between gap-3">
        <div class="min-w-0">
          <div class="text-sm font-bold text-[var(--md-on-surface)]">Cómo llegar</div>
          <div class="text-xs text-[var(--md-on-surface-variant)] truncate">Ruta más rápida en Bus y Metro con transbordos</div>
        </div>
        <button id="btn-explore-planner" type="button" class="min-h-[42px] px-4 rounded-full bg-[var(--md-primary)] text-[var(--md-on-primary)] hover:opacity-92 text-xs font-semibold inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 active:scale-[0.97] md-transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--md-primary)]">
          ${svgIcon('routes', 'w-4 h-4', 16)}
          <span>Calcular</span>
        </button>
      </div>
    `;

    const quickFavs = getKeyFavoriteStops(3);
    if (quickFavs.length > 0) {
      html += `
        <div class="mb-4">
          <div class="mb-1 flex items-center justify-between gap-2">
            <h3 class="text-[11px] font-semibold uppercase tracking-wider text-[var(--md-on-surface-variant)]">Acceso rápido · Favoritas</h3>
            <button id="btn-refresh-favs" type="button" class="min-h-[38px] px-2.5 rounded-full text-xs font-semibold text-[var(--md-primary)] hover:bg-[var(--md-surface-container-low)] active:scale-[0.97] md-transition cursor-pointer">Actualizar</button>
          </div>
          <div class="-mx-4 divide-y divide-[var(--md-outline-variant)]/30 border-y border-[var(--md-outline-variant)]/45">
            ${quickFavs.map((s) => renderFavoriteStopRow(s, true, false)).join('')}
          </div>
        </div>
      `;
    }

    if (state.userPos) {
      const nearby = state.stops
        .filter((s) => matchesMode(s.mode))
        .map((s) => ({
          stop: s,
          dist: haversineMeters(state.userPos!.lat, state.userPos!.lon, s.lat, s.lon),
        }))
        .sort((a, b) => a.dist - b.dist)
        .slice(0, 15);

      html += `
        <div class="mb-2 flex items-center justify-between">
          <h3 class="text-[11px] font-semibold uppercase tracking-wider text-[var(--md-on-surface-variant)]">Paradas cercanas a ti</h3>
        </div>
        <div class="-mx-4 divide-y divide-[var(--md-outline-variant)]/30 border-y border-[var(--md-outline-variant)]/45">
          ${nearby.map((n) => renderStopRow(n.stop, n.dist)).join('')}
        </div>
      `;
    } else {
      const metroStops = state.stops.filter((s) => s.mode === 'metro' && matchesMode('metro'));
      const featuredUrban = state.stops
        .filter((s) => s.mode === 'urbano' && matchesMode('urbano') && s.lines.length >= 4)
        .slice(0, 12);
      const featuredCtagr = state.stops
        .filter((s) => s.mode === 'interurbano' && matchesMode('interurbano'))
        .slice(0, 10);

      html += `
        <div class="mb-4 p-4 rounded-[24px] bg-[var(--md-surface-container-low)] border border-[var(--md-outline-variant)]/45 flex items-center justify-between gap-3">
          <div class="min-w-0">
            <div class="text-sm font-semibold text-[var(--md-on-surface)]">Paradas cerca de ti</div>
            <div class="text-xs text-[var(--md-on-surface-variant)]">Tiempos y distancia caminando</div>
          </div>
          <button id="btn-locate-inline" type="button" class="min-h-[42px] px-4 rounded-full bg-[var(--md-secondary-container)] text-[var(--md-on-secondary-container)] hover:opacity-90 text-xs font-semibold whitespace-nowrap shrink-0 active:scale-[0.97] md-transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--md-primary)]">
            ${state.locating ? 'Buscando...' : 'Ubicar'}
          </button>
        </div>
        ${
          state.locationError
            ? `<p class="mb-3 flex items-center gap-1.5 text-xs font-medium text-[var(--md-error)]">${svgIcon('alert', 'w-3.5 h-3.5 shrink-0', 14)}<span>${escapeHtml(state.locationError)}</span></p>`
            : ''
        }
      `;

      const list = [...metroStops.slice(0, 8), ...featuredUrban, ...featuredCtagr].slice(0, 25);
      html += `
        <div class="mb-2 flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-[var(--md-on-surface-variant)] font-mono-num">
          <span>Red de Granada</span>
          <span>${state.stops.filter((s) => matchesMode(s.mode)).length} paradas</span>
        </div>
        <div class="-mx-4 divide-y divide-[var(--md-outline-variant)]/30 border-y border-[var(--md-outline-variant)]/45">
          ${list.map((s) => renderStopRow(s)).join('')}
        </div>
      `;
    }

    panelBody.innerHTML = html + renderMobileFooter();
    wireDynamicHandlers();
  };

  const renderQuickModal = () => {
    const q = normalizeText(state.modalQuery);
    const matchingRoutes = state.routes
      .filter(
        (r) =>
          matchesMode(r.mode) &&
          (q.length === 0 || normalizeText(r.id).includes(q) || normalizeText(r.name).includes(q))
      )
      .slice(0, q.length === 0 ? 8 : 14);

    const baseStops =
      q.length === 0
        ? [
            ...getOrderedFavoriteStops(true),
            ...state.stops.filter((s) => matchesMode(s.mode)).slice(0, 12),
          ]
        : state.stops.filter(
            (s) =>
              matchesMode(s.mode) &&
              (normalizeText(s.name).includes(q) ||
                normalizeText(s.code).includes(q) ||
                (s.municipality && normalizeText(s.municipality).includes(q)))
          );

    const uniqueStops: Stop[] = [];
    const seenStops = new Set<string>();
    for (const s of baseStops) {
      const k = stopKey(s);
      if (seenStops.has(k)) continue;
      seenStops.add(k);
      uniqueStops.push(s);
      if (uniqueStops.length >= (q.length === 0 ? 12 : 24)) break;
    }

    let html = '';

    if (uniqueStops.length > 0) {
      html += `<h3 class="text-[11px] font-semibold uppercase tracking-wider text-[var(--md-on-surface-variant)] mb-2 font-mono-num">${q.length === 0 ? 'Paradas destacadas' : `Paradas · ${uniqueStops.length}`}</h3>`;
      html += `<div class="grid grid-cols-1 sm:grid-cols-2 gap-2 mb-5">`;
      html += uniqueStops
        .map((s) => {
          const k = stopKey(s);
          const metaParts: string[] = [modeLabel(s.mode), `Cód. ${s.code}`];
          if (s.municipality) metaParts.push(s.municipality);
          return `
            <button
              type="button"
              data-modal-stop="${escapeHtml(k)}"
              class="modal-stop-card min-h-[62px] p-3.5 rounded-2xl bg-[var(--md-surface-container-low)] border border-[var(--md-outline-variant)]/45 hover:border-[var(--md-primary)]/50 hover:bg-[var(--md-surface-container-high)]/70 text-left flex items-center justify-between gap-2.5 active:scale-[0.98] md-transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--md-primary)]"
            >
              <div class="min-w-0 flex-1">
                <div class="flex items-center gap-2">
                  <span class="w-2.5 h-2.5 rounded-full shrink-0" style="background-color:${modeAccentColor(s.mode)}"></span>
                  <span class="text-sm font-semibold text-[var(--md-on-surface)] truncate">${escapeHtml(s.name)}</span>
                </div>
                <div class="mt-0.5 pl-4.5 text-xs text-[var(--md-on-surface-variant)] truncate font-mono-num">${escapeHtml(metaParts.join(' · '))}</div>
              </div>
              <span class="text-[var(--md-on-surface-variant)] shrink-0">${svgIcon('chevron-right', 'w-4 h-4', 16)}</span>
            </button>
          `;
        })
        .join('');
      html += `</div>`;
    }

    if (matchingRoutes.length > 0) {
      html += `<h3 class="text-[11px] font-semibold uppercase tracking-wider text-[var(--md-on-surface-variant)] mb-2 font-mono-num">${q.length === 0 ? 'Líneas principales' : `Líneas · ${matchingRoutes.length}`}</h3>`;
      html += `<div class="grid grid-cols-1 sm:grid-cols-2 gap-2">`;
      html += matchingRoutes
        .map(
          (r) => `
          <button
            type="button"
            data-modal-route="${escapeHtml(routeKey(r))}"
            class="modal-route-card min-h-[62px] p-3.5 rounded-2xl bg-[var(--md-surface-container-low)] border border-[var(--md-outline-variant)]/45 hover:border-[var(--md-primary)]/50 hover:bg-[var(--md-surface-container-high)]/70 text-left flex items-center gap-3 active:scale-[0.98] md-transition cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--md-primary)]"
          >
            ${renderLineBadge(r.id, r.mode)}
            <div class="min-w-0 flex-1">
              <div class="text-sm font-semibold text-[var(--md-on-surface)] truncate">${escapeHtml(r.name)}</div>
              <div class="mt-0.5 text-xs text-[var(--md-on-surface-variant)]">${escapeHtml(modeLabel(r.mode))}</div>
            </div>
          </button>
        `
        )
        .join('');
      html += `</div>`;
    }

    if (!html) {
      html = `<div class="py-12 text-center text-sm text-[var(--md-on-surface-variant)]">Sin resultados para "${escapeHtml(state.modalQuery)}".</div>`;
    }

    quickModalBody.innerHTML = html;

    quickModalBody.querySelectorAll<HTMLButtonElement>('.modal-stop-card').forEach((btn) => {
      btn.addEventListener('click', () => {
        const k = btn.dataset.modalStop;
        if (!k) return;
        const stop = state.stopsByKey.get(k);
        closeQuickModal();
        if (stop) void selectStop(stop);
      });
    });

    quickModalBody.querySelectorAll<HTMLButtonElement>('.modal-route-card').forEach((btn) => {
      btn.addEventListener('click', () => {
        const k = btn.dataset.modalRoute;
        if (!k) return;
        const route = state.routesByKey.get(k);
        closeQuickModal();
        if (route) void selectRoute(route);
      });
    });
  };

  const openQuickModal = () => {
    state.modalOpen = true;
    state.modalQuery = '';
    quickModalSearch.value = '';
    quickModal.classList.remove('hidden');
    renderQuickModal();
    window.setTimeout(() => quickModalSearch.focus(), 40);
  };

  const closeQuickModal = () => {
    state.modalOpen = false;
    quickModal.classList.add('hidden');
  };

  const wireDynamicHandlers = () => {
    panelBody.querySelectorAll<HTMLElement>('.stop-row').forEach((el) => {
      el.addEventListener('click', () => {
        const key = el.dataset.stopKey;
        if (!key) return;

        if (state.selectedRoute && state.routeTripPickTarget) {
          pickRouteTripStop(key);
          return;
        }

        const stop = state.stopsByKey.get(key);
        if (stop) void selectStop(stop);
      });
    });

    panelBody.querySelectorAll<HTMLElement>('.route-row').forEach((el) => {
      el.addEventListener('click', () => {
        const key = el.dataset.routeKey;
        if (!key) return;
        const route = state.routesByKey.get(key);
        if (route) void selectRoute(route);
      });
    });

    document.getElementById('btn-back-detail')?.addEventListener('click', clearSelection);
    document.getElementById('btn-refresh-arrivals')?.addEventListener('click', () => {
      void refreshSelectedStopArrivals(false);
    });
    document.getElementById('btn-refresh-favs')?.addEventListener('click', () => {
      void loadFavoritePreviews(true);
    });

    document.getElementById('btn-pick-trip-start')?.addEventListener('click', () => {
      state.routeTripPickTarget = state.routeTripPickTarget === 'start' ? null : 'start';
      const prevScroll = panelBody.scrollTop;
      renderPanel();
      panelBody.scrollTop = prevScroll;
    });

    document.getElementById('btn-pick-trip-end')?.addEventListener('click', () => {
      state.routeTripPickTarget = state.routeTripPickTarget === 'end' ? null : 'end';
      const prevScroll = panelBody.scrollTop;
      renderPanel();
      panelBody.scrollTop = prevScroll;
    });

    document.getElementById('btn-cancel-trip-pick')?.addEventListener('click', () => {
      state.routeTripPickTarget = null;
      const prevScroll = panelBody.scrollTop;
      renderPanel();
      panelBody.scrollTop = prevScroll;
    });

    document.getElementById('btn-clear-trip-stops')?.addEventListener('click', () => {
      state.routeTripStartKey = null;
      state.routeTripEndKey = null;
      state.routeTripPickTarget = null;
      syncRouteMapOverlay();
      renderPanel();
    });

    document.getElementById('btn-swap-trip-stops')?.addEventListener('click', () => {
      if (!state.routeTripStartKey || !state.routeTripEndKey || !state.selectedRoute) return;
      const oldStart = state.routeTripStartKey;
      const oldEnd = state.routeTripEndKey;
      state.routeTripStartKey = oldEnd;
      state.routeTripEndKey = oldStart;

      const directions = buildOrderedDirections(state.selectedRoute, state.stops);
      const activeIdx = Math.min(state.selectedRouteDir, Math.max(0, directions.length - 1));
      const altDir = directions.find((d, idx) => {
        if (idx === activeIdx) return false;
        const a = d.stops.findIndex((s) => stopKey(s) === state.routeTripStartKey);
        const b = d.stops.findIndex((s) => stopKey(s) === state.routeTripEndKey);
        return a >= 0 && b >= 0 && a < b;
      });
      if (altDir) {
        state.selectedRouteDir = altDir.index;
        showToast(`Sentido cambiado a ${altDir.label}`);
      }
      syncRouteMapOverlay();
      renderPanel();
    });

    panelBody.querySelectorAll<HTMLButtonElement>('.route-dir-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const dir = Number(btn.dataset.routeDir || '0');
        state.selectedRouteDir = dir;
        state.routeTripStartKey = null;
        state.routeTripEndKey = null;
        state.routeTripPickTarget = null;
        syncRouteMapOverlay();
        renderPanel();
      });
    });

    document.getElementById('btn-share-detail')?.addEventListener('click', async (e) => {
      const btn = e.currentTarget as HTMLButtonElement;
      const title = btn.dataset.shareTitle || APP_NAME;
      const text = btn.dataset.shareText || APP_NAME;
      const url = btn.dataset.shareUrl || window.location.href;

      if (navigator.share) {
        try {
          await navigator.share({ title, text, url });
          return;
        } catch {
          // si cancela o falla Share API, copiar enlace como alternativa
        }
      }
      try {
        await navigator.clipboard.writeText(url);
        showToast('Enlace copiado al portapapeles');
      } catch {
        showToast('Comparte desde la barra de direcciones');
      }
    });

    document.getElementById('btn-toggle-fav')?.addEventListener('click', () => {
      if (!state.selectedStop) return;
      const key = stopKey(state.selectedStop);
      if (state.favorites.has(key)) {
        state.favorites.delete(key);
        state.favoriteLabels.delete(key);
        saveFavoriteLabels(state.favoriteLabels);
      } else {
        state.favorites.add(key);
        if (state.arrivals) {
          state.favPreviews.set(key, {
            fetchedAt: Date.now(),
            loading: false,
            result: state.arrivals,
          });
        }
      }
      saveFavorites(state.favorites);
      renderPanel();
    });

    panelBody.querySelectorAll<HTMLButtonElement>('.fav-edit-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const key = btn.dataset.favEditKey;
        if (!key) return;
        const opening = state.editingFavLabelKey !== key;
        state.editingFavLabelKey = opening ? key : null;
        const prevScroll = panelBody.scrollTop;
        renderPanel();
        panelBody.scrollTop = prevScroll;
        if (opening) {
          const input = panelBody.querySelector<HTMLInputElement>('.fav-custom-input');
          input?.focus();
        }
      });
    });

    panelBody.querySelectorAll<HTMLButtonElement>('.fav-preset-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const key = btn.dataset.favPresetKey;
        const val = btn.dataset.favPresetVal;
        if (!key || !val) return;
        const current = state.favoriteLabels.get(key);
        if (current && normalizeText(current) === normalizeText(val)) {
          state.favoriteLabels.delete(key);
        } else {
          state.favoriteLabels.set(key, val);
        }
        state.editingFavLabelKey = null;
        saveFavoriteLabels(state.favoriteLabels);
        renderPanel();
        void loadFavoritePreviews(false);
      });
    });

    panelBody.querySelectorAll<HTMLButtonElement>('.fav-clear-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const key = btn.dataset.favClearKey;
        if (!key) return;
        state.favoriteLabels.delete(key);
        state.editingFavLabelKey = null;
        saveFavoriteLabels(state.favoriteLabels);
        renderPanel();
      });
    });

    panelBody.querySelectorAll<HTMLFormElement>('.fav-custom-form').forEach((form) => {
      form.addEventListener('submit', (e) => {
        e.preventDefault();
        const key = form.dataset.favCustomForm;
        const input = form.querySelector('input');
        if (!key || !input) return;
        const val = input.value.trim().slice(0, 24);
        if (val) {
          state.favoriteLabels.set(key, val);
        } else {
          state.favoriteLabels.delete(key);
        }
        state.editingFavLabelKey = null;
        saveFavoriteLabels(state.favoriteLabels);
        renderPanel();
        void loadFavoritePreviews(false);
      });
    });

    document.getElementById('btn-locate-inline')?.addEventListener('click', requestUserLocation);

    document.getElementById('btn-explore-planner')?.addEventListener('click', () => {
      openPlanner();
    });

    document.getElementById('btn-stop-as-origin')?.addEventListener('click', () => {
      if (!state.selectedStop) return;
      const stop = state.selectedStop;
      openPlanner(
        {
          lat: stop.lat,
          lon: stop.lon,
          label: stop.name,
          subtitle: `${modeLabel(stop.mode)} · Cód. ${stop.code}`,
          kind: 'stop',
          stop,
        },
        state.plannerDest
      );
    });

    document.getElementById('btn-stop-as-dest')?.addEventListener('click', () => {
      if (!state.selectedStop) return;
      const stop = state.selectedStop;
      openPlanner(undefined, {
        lat: stop.lat,
        lon: stop.lon,
        label: stop.name,
        subtitle: `${modeLabel(stop.mode)} · Cód. ${stop.code}`,
        kind: 'stop',
        stop,
      });
    });

    document.getElementById('btn-planner-back')?.addEventListener('click', () => {
      clearSelection();
    });

    document.getElementById('btn-planner-clear')?.addEventListener('click', () => {
      cancelPendingGeocode();
      state.plannerOrigin = null;
      state.plannerDest = null;
      state.plannerOriginQuery = '';
      state.plannerDestQuery = '';
      state.plannerActiveField = null;
      state.plannerPickTarget = null;
      state.plannerSuggestions = [];
      state.plannerItineraries = [];
      state.plannerSelectedIdx = 0;
      syncMapPickUi();
      map.setPlannerOverlay(null, null, null, false);
      renderPanel();
    });

    document.getElementById('btn-planner-swap')?.addEventListener('click', () => {
      cancelPendingGeocode();
      const prevO = state.plannerOrigin;
      const prevOQ = state.plannerOriginQuery;
      state.plannerOrigin = state.plannerDest;
      state.plannerOriginQuery = state.plannerDestQuery;
      state.plannerDest = prevO;
      state.plannerDestQuery = prevOQ;
      state.plannerActiveField = null;
      recomputePlannerRoutes(true);
      renderPanel();
    });

    document.getElementById('btn-planner-pick-origin')?.addEventListener('click', () => {
      state.plannerPickTarget = state.plannerPickTarget === 'origin' ? null : 'origin';
      state.plannerActiveField = null;
      syncMapPickUi();
      if (state.plannerPickTarget && isMobile()) {
        applySheetSnap('peek');
      }
      renderPanel();
    });

    document.getElementById('btn-planner-pick-dest')?.addEventListener('click', () => {
      state.plannerPickTarget = state.plannerPickTarget === 'destination' ? null : 'destination';
      state.plannerActiveField = null;
      syncMapPickUi();
      if (state.plannerPickTarget && isMobile()) {
        applySheetSnap('peek');
      }
      renderPanel();
    });

    document.getElementById('btn-planner-gps')?.addEventListener('click', () => {
      if (!navigator.geolocation) {
        showToast('Tu navegador no soporta geolocalización');
        return;
      }
      showToast('Obteniendo ubicación actual...');
      navigator.geolocation.getCurrentPosition(
        (pos) => {
          state.userPos = { lat: pos.coords.latitude, lon: pos.coords.longitude };
          state.plannerOrigin = {
            lat: pos.coords.latitude,
            lon: pos.coords.longitude,
            label: 'Mi ubicación actual',
            subtitle: 'Geolocalización del dispositivo',
            kind: 'geolocation',
          };
          state.plannerOriginQuery = 'Mi ubicación actual';
          state.plannerActiveField = null;
          map.setUserLocation(pos.coords.latitude, pos.coords.longitude, false);
          recomputePlannerRoutes(true);
          renderPanel();
        },
        () => {
          showToast('No se pudo obtener tu ubicación');
        },
        { enableHighAccuracy: true, timeout: 8000 }
      );
    });

    const wirePlannerSuggestionButtons = () => {
      panelBody.querySelectorAll<HTMLButtonElement>('.planner-sug-btn').forEach((btn) => {
        btn.addEventListener('click', () => {
          const idx = Number(btn.dataset.plannerSugIdx ?? '-1');
          const sug = state.plannerSuggestions[idx];
          if (!sug) return;
          const field = state.plannerActiveField;
          cancelPendingGeocode();
          if (field === 'origin') {
            state.plannerOrigin = sug.point;
            state.plannerOriginQuery = sug.point.label;
          } else {
            state.plannerDest = sug.point;
            state.plannerDestQuery = sug.point.label;
          }
          state.plannerActiveField = null;
          state.plannerSuggestions = [];
          recomputePlannerRoutes(true);
          renderPanel();
          if (field === 'origin' && !state.plannerDest) {
            window.setTimeout(() => document.getElementById('planner-dest-input')?.focus(), 20);
          }
        });
      });
    };

    const updateSuggestionsDom = () => {
      const box = document.getElementById('planner-suggestions-box');
      if (!box) return;
      if (!state.plannerActiveField) {
        box.classList.add('hidden');
        box.innerHTML = '';
        return;
      }
      box.classList.remove('hidden');
      box.innerHTML = renderPlannerSuggestionsHtml();
      wirePlannerSuggestionButtons();
    };

    const triggerPlannerSearch = (field: 'origin' | 'destination', queryText: string) => {
      cancelPendingGeocode();
      state.plannerActiveField = field;
      const offline = searchOfflinePlaces(
        queryText,
        state.stops,
        state.favorites,
        state.favoriteLabels,
        state.userPos
      );
      state.plannerSuggestions = offline;

      const trimmed = queryText.trim();
      if (navigator.onLine && trimmed.length >= 3) {
        state.plannerGeocodeLoading = true;
        updateSuggestionsDom();
        const ctrl = new AbortController();
        geocodeAbort = ctrl;
        geocodeTimer = window.setTimeout(async () => {
          try {
            const remote = await geocodePlacesGranada(trimmed, ctrl.signal);
            if (ctrl.signal.aborted || state.plannerActiveField !== field) return;
            state.plannerGeocodeLoading = false;
            const existingLabels = new Set(offline.map((x) => normalizeText(x.point.label)));
            const merged = [...offline];
            for (const r of remote) {
              if (!existingLabels.has(normalizeText(r.point.label))) {
                merged.push(r);
              }
            }
            state.plannerSuggestions = merged.slice(0, 10);
            updateSuggestionsDom();
          } catch {
            if (!ctrl.signal.aborted) {
              state.plannerGeocodeLoading = false;
              updateSuggestionsDom();
            }
          }
        }, 350);
      } else {
        updateSuggestionsDom();
      }
    };

    const originInput = document.getElementById('planner-origin-input') as HTMLInputElement | null;
    const destInput = document.getElementById('planner-dest-input') as HTMLInputElement | null;

    originInput?.addEventListener('focus', () => {
      triggerPlannerSearch('origin', originInput.value);
    });
    originInput?.addEventListener('input', () => {
      state.plannerOriginQuery = originInput.value;
      if (state.plannerOrigin && originInput.value.trim() !== state.plannerOrigin.label) {
        state.plannerOrigin = null;
        map.setPlannerOverlay(null, state.plannerDest, null, false);
      }
      triggerPlannerSearch('origin', originInput.value);
    });

    destInput?.addEventListener('focus', () => {
      triggerPlannerSearch('destination', destInput.value);
    });
    destInput?.addEventListener('input', () => {
      state.plannerDestQuery = destInput.value;
      if (state.plannerDest && destInput.value.trim() !== state.plannerDest.label) {
        state.plannerDest = null;
        map.setPlannerOverlay(state.plannerOrigin, null, null, false);
      }
      triggerPlannerSearch('destination', destInput.value);
    });

    wirePlannerSuggestionButtons();

    panelBody.querySelectorAll<HTMLButtonElement>('.planner-it-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = Number(btn.dataset.plannerItIdx ?? '0');
        if (idx < 0 || idx >= state.plannerItineraries.length) return;
        state.plannerSelectedIdx = idx;
        map.setPlannerOverlay(
          state.plannerOrigin,
          state.plannerDest,
          state.plannerItineraries[idx],
          true,
          getMobileBottomClearance()
        );
        renderPanel();
      });
    });

    document.getElementById('btn-share-planner')?.addEventListener('click', async () => {
      const selectedIt = state.plannerItineraries[state.plannerSelectedIdx];
      if (!selectedIt) return;
      const summary = buildPlannerShareSummary(selectedIt);
      const url = `${window.location.origin}${window.location.pathname}`;
      if (navigator.share) {
        try {
          await navigator.share({ title: `Cómo llegar · ${APP_NAME}`, text: summary, url });
          return;
        } catch {
          // continuar a portapapeles
        }
      }
      try {
        await navigator.clipboard.writeText(`${summary}\n\n${url}`);
        showToast('Ruta copiada al portapapeles');
      } catch {
        showToast('No se pudo copiar la ruta');
      }
    });
  };

  const requestUserLocation = () => {
    if (!navigator.geolocation) {
      state.locationError = 'Tu navegador no soporta geolocalización.';
      renderPanel();
      return;
    }
    state.locating = true;
    state.locationError = null;
    renderPanel();

    navigator.geolocation.getCurrentPosition(
      (pos) => {
        state.locating = false;
        state.userPos = { lat: pos.coords.latitude, lon: pos.coords.longitude };
        if (state.plannerOpen) {
          state.plannerOrigin = {
            lat: pos.coords.latitude,
            lon: pos.coords.longitude,
            label: 'Mi ubicación actual',
            subtitle: 'Geolocalización del dispositivo',
            kind: 'geolocation',
          };
          state.plannerOriginQuery = 'Mi ubicación actual';
          map.setUserLocation(pos.coords.latitude, pos.coords.longitude, false);
          recomputePlannerRoutes(true);
          renderPanel();
          return;
        }
        state.tab = 'explorar';
        state.selectedStop = null;
        state.selectedRoute = null;
        state.routeTripStartKey = null;
        state.routeTripEndKey = null;
        state.routeTripPickTarget = null;
        map.setSelectedRoute(null, false);
        applySheetSnap('half');
        map.setUserLocation(
          pos.coords.latitude,
          pos.coords.longitude,
          true,
          getMobileBottomClearance()
        );
        renderPanel();
      },
      () => {
        state.locating = false;
        state.locationError = 'No se pudo obtener tu ubicación. Revisa los permisos.';
        renderPanel();
      },
      { enableHighAccuracy: true, timeout: 8000 }
    );
  };

  document.getElementById('btn-open-quick-modal')?.addEventListener('click', openQuickModal);
  document.getElementById('quick-modal-close')?.addEventListener('click', closeQuickModal);
  quickModal.addEventListener('click', (e) => {
    if (e.target === quickModal) closeQuickModal();
  });
  quickModalSearch.addEventListener('input', () => {
    state.modalQuery = quickModalSearch.value;
    renderQuickModal();
  });
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && state.modalOpen) {
      closeQuickModal();
    }
  });

  const handleBrandReset = (e: Event) => {
    e.preventDefault();
    state.tab = 'explorar';
    state.query = '';
    searchInput.value = '';
    searchClear.classList.add('hidden');
    searchClear.classList.remove('flex');
    clearSelection();
    applySheetSnap('peek');
    map.resetView();
  };

  document.getElementById('brand-reset')?.addEventListener('click', handleBrandReset);
  document.getElementById('brand-reset-mobile')?.addEventListener('click', handleBrandReset);

  const handleThemeToggle = () => {
    applyTheme(!state.darkTheme);
    renderPanel();
  };
  document.getElementById('theme-toggle')?.addEventListener('click', handleThemeToggle);
  document.getElementById('theme-toggle-rail')?.addEventListener('click', handleThemeToggle);

  document.getElementById('btn-open-planner')?.addEventListener('click', () => {
    openPlanner();
  });
  document.querySelectorAll<HTMLButtonElement>('[data-nav-planner]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (state.plannerOpen && isMobile()) {
        applySheetSnap(state.sheetSnap === 'peek' ? 'half' : 'peek');
        return;
      }
      openPlanner();
    });
  });

  document.getElementById('btn-cancel-map-pick')?.addEventListener('click', () => {
    state.plannerPickTarget = null;
    syncMapPickUi();
    if (isMobile()) applySheetSnap('half');
    renderPanel();
  });

  document.querySelectorAll<HTMLButtonElement>('[data-nav]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.dataset.nav as ActiveTab;
      if (state.tab === target && !state.selectedStop && !state.selectedRoute && !state.plannerOpen && isMobile()) {
        applySheetSnap(state.sheetSnap === 'peek' ? 'half' : 'peek');
        return;
      }
      closePlanner(true);
      state.tab = target;
      state.selectedStop = null;
      state.selectedRoute = null;
      state.selectedRouteDir = 0;
      state.routeTripStartKey = null;
      state.routeTripEndKey = null;
      state.routeTripPickTarget = null;
      stopAutoRefresh();
      syncUrlAndTitle();
      map.setSelectedStop(null, false);
      map.setSelectedRoute(null, false);
      map.setVehicles([]);
      applySheetSnap('half');
      renderPanel();
      if (target === 'favoritos' || target === 'explorar') {
        void loadFavoritePreviews(false);
      }
    });
  });

  document.querySelectorAll<HTMLButtonElement>('[data-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const clicked = btn.dataset.mode as ModeFilter;
      const nextMode: ModeFilter = clicked !== 'todos' && state.modeFilter === clicked ? 'todos' : clicked;
      state.modeFilter = nextMode;
      const visible =
        nextMode === 'todos'
          ? new Set<TransitMode>(['urbano', 'interurbano', 'metro'])
          : new Set<TransitMode>([nextMode]);
      map.setVisibleModes(visible);
      if (state.plannerOpen && state.plannerOrigin && state.plannerDest) {
        recomputePlannerRoutes(false);
      }
      renderPanel();
      if (state.modalOpen) renderQuickModal();
      if (!state.selectedStop && !state.selectedRoute && !state.plannerOpen && (state.tab === 'favoritos' || state.tab === 'explorar')) {
        void loadFavoritePreviews(false);
      }
    });
  });

  searchInput.addEventListener('focus', () => {
    if (isMobile() && state.sheetSnap === 'peek') {
      applySheetSnap('half');
    }
  });

  searchInput.addEventListener('input', () => {
    state.query = searchInput.value;
    const hasQuery = state.query.length > 0;
    searchClear.classList.toggle('hidden', !hasQuery);
    searchClear.classList.toggle('flex', hasQuery);
    if (hasQuery) {
      closePlanner(true);
      state.selectedStop = null;
      state.selectedRoute = null;
      state.routeTripStartKey = null;
      state.routeTripEndKey = null;
      state.routeTripPickTarget = null;
      map.setSelectedRoute(null, false);
      map.setSelectedStop(null, false);
      if (isMobile() && state.sheetSnap === 'peek') {
        applySheetSnap('half');
      }
    }
    renderPanel();
  });

  searchClear.addEventListener('click', () => {
    state.query = '';
    searchInput.value = '';
    searchClear.classList.add('hidden');
    searchClear.classList.remove('flex');
    renderPanel();
    searchInput.focus();
  });

  document.getElementById('btn-locate')?.addEventListener('click', requestUserLocation);
  document.getElementById('btn-zoom-in')?.addEventListener('click', () => map.zoomBy(1.1, getMobileBottomClearance()));
  document.getElementById('btn-zoom-out')?.addEventListener('click', () => map.zoomBy(-1.1, getMobileBottomClearance()));
  document.getElementById('btn-reset-view')?.addEventListener('click', () => map.resetView());

  // Notificación flotante Ko-fi: 2 min inicial (120.000 ms), repetir cada 10 min (600.000 ms) tras cerrar o interactuar
  const kofiFloating = document.getElementById('kofi-floating') as HTMLElement | null;
  if (kofiFloating) {
    const KOFI_INITIAL_MS = 120_000;
    const KOFI_REPEAT_MS = 600_000;
    let kofiTimer: number | null = null;
    let kofiNextAt = Date.now() + KOFI_INITIAL_MS;
    let kofiVisible = false;

    const clearKofiTimer = () => {
      if (kofiTimer !== null) {
        window.clearTimeout(kofiTimer);
        kofiTimer = null;
      }
    };

    const showKofiFloating = () => {
      if (kofiVisible) return;
      if (document.visibilityState !== 'visible') return;
      clearKofiTimer();
      kofiFloating.classList.remove('hidden');
      kofiVisible = true;
    };

    const scheduleKofiFloating = (delayMs: number) => {
      clearKofiTimer();
      kofiNextAt = Date.now() + delayMs;
      kofiTimer = window.setTimeout(() => {
        showKofiFloating();
      }, delayMs);
    };

    const dismissKofiFloating = () => {
      kofiFloating.classList.add('hidden');
      kofiVisible = false;
      scheduleKofiFloating(KOFI_REPEAT_MS);
    };

    document.getElementById('kofi-close')?.addEventListener('click', dismissKofiFloating);
    document.getElementById('kofi-dismiss')?.addEventListener('click', dismissKofiFloating);
    document.getElementById('kofi-donate-cta')?.addEventListener('click', dismissKofiFloating);

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'visible' || kofiVisible) return;
      const remaining = kofiNextAt - Date.now();
      if (remaining <= 0) {
        showKofiFloating();
      } else {
        clearKofiTimer();
        kofiTimer = window.setTimeout(() => {
          showKofiFloating();
        }, remaining);
      }
    });

    scheduleKofiFloating(KOFI_INITIAL_MS);
  }

  const autoCenterIfPermitted = async () => {
    if (!navigator.geolocation || !navigator.permissions?.query) return;
    try {
      const status = await navigator.permissions.query({ name: 'geolocation' });
      if (status.state !== 'granted') return;
      navigator.geolocation.getCurrentPosition(
        (pos) => {
          state.userPos = { lat: pos.coords.latitude, lon: pos.coords.longitude };
          if (!state.selectedStop && !state.selectedRoute) {
            map.setUserLocation(
              pos.coords.latitude,
              pos.coords.longitude,
              true,
              getMobileBottomClearance()
            );
          } else {
            map.setUserLocation(pos.coords.latitude, pos.coords.longitude, false);
          }
          renderPanel();
        },
        () => {
          // ignorar si falla en segundo plano
        },
        { enableHighAccuracy: true, timeout: 8000, maximumAge: 60_000 }
      );
    } catch {
      // ignorar si el navegador no soporta permissions.query
    }
  };

  const initialParams = new URLSearchParams(window.location.search);
  const hasInitialDeepLink = Boolean(initialParams.get('parada') || initialParams.get('linea'));

  applySheetSnap('peek', false);
  if (!hasInitialDeepLink) {
    void autoCenterIfPermitted();
  }

  try {
    const network = await loadNetworkData();
    state.stops = network.stops;
    state.routes = network.routes.sort((a, b) => {
      const order: Record<TransitMode, number> = { metro: 0, urbano: 1, interurbano: 2 };
      if (order[a.mode] !== order[b.mode]) return order[a.mode] - order[b.mode];
      return a.id.localeCompare(b.id, 'es', { numeric: true });
    });

    for (const s of state.stops) state.stopsByKey.set(stopKey(s), s);
    for (const r of state.routes) state.routesByKey.set(routeKey(r), r);

    map.setData(state.stops, state.routes);
    state.transitGraph = buildTransitGraph(state.stops, state.routes);

    const paradaParam = initialParams.get('parada')?.trim();
    const lineaParam = initialParams.get('linea')?.trim();

    if (paradaParam) {
      const matchedStop =
        state.stopsByKey.get(paradaParam) ||
        state.stops.find(
          (s) => s.id === paradaParam || s.code === paradaParam || s.apiId === paradaParam
        );
      if (matchedStop) {
        await selectStop(matchedStop);
      } else {
        renderPanel();
        void loadFavoritePreviews(false);
      }
    } else if (lineaParam) {
      const matchedRoute =
        state.routesByKey.get(lineaParam) ||
        state.routes.find((r) => r.id === lineaParam);
      if (matchedRoute) {
        await selectRoute(matchedRoute);
      } else {
        renderPanel();
        void loadFavoritePreviews(false);
      }
    } else {
      renderPanel();
      void loadFavoritePreviews(false);
    }
  } catch {
    panelBody.innerHTML = `
      <div class="py-10 px-4 text-center space-y-2">
        <span class="inline-flex items-center justify-center w-10 h-10 rounded-full bg-[var(--md-error-container)] text-[var(--md-on-error-container)] mx-auto">${svgIcon('alert', 'w-5 h-5', 20)}</span>
        <p class="text-sm font-semibold text-[var(--md-error)]">
          No se pudo cargar la red de transporte. Recarga la página.
        </p>
      </div>
    `;
  }
}

void bootstrap();
