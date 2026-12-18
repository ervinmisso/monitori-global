/**
 * MissoTech (MT-WM-028): Google live traffic for the focused zone only.
 *
 * A 🚦 button under the zoom controls. On: read the browser's GPS position
 * (falls back to the map centre), fly there at street zoom, and draw Google
 * roadmap + live traffic tiles inside a small box around that point only.
 * Tiles come from /api/mt-traffic-tile, which holds the key server-side and
 * enforces a monthly cap. Google attribution is shown while the layer is on,
 * as the Map Tiles API policies require.
 */
import type { Map as MlMap, RasterTileSource } from 'maplibre-gl';

const SRC = 'mt-gtraffic';
const LAYER = 'mt-gtraffic-layer';
const ME_SRC = 'mt-gtraffic-me';
const ME_LAYER = 'mt-gtraffic-me-layer';
const ENDPOINT = '/api/mt-traffic-tile';
const FOCUS_ZOOM = 14;
const MIN_ZOOM = 11;
const HALF_LAT = 0.07; // ~8 km north/south
const HALF_LNG = 0.09; // ~7.5 km east/west at Albanian latitudes
const REFRESH_MS = 5 * 60 * 1000;

type GetMap = () => MlMap | null;

interface Focus { lat: number; lng: number; fromGps: boolean }

function getPosition(): Promise<Focus | null> {
  return new Promise((resolve) => {
    if (typeof navigator === 'undefined' || !navigator.geolocation) { resolve(null); return; }
    navigator.geolocation.getCurrentPosition(
      (p) => resolve({ lat: p.coords.latitude, lng: p.coords.longitude, fromGps: true }),
      () => resolve(null),
      { enableHighAccuracy: true, timeout: 10_000, maximumAge: 60_000 },
    );
  });
}

export class MtTrafficControl {
  readonly button: HTMLButtonElement;
  private readonly badge: HTMLDivElement;
  private active = false;
  private busy = false;
  private focus: Focus | null = null;
  private stamp = Date.now();
  private refreshTimer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly getMap: GetMap, private readonly host: HTMLElement) {
    this.button = document.createElement('button');
    this.button.type = 'button';
    this.button.className = 'map-btn mt-traffic-btn';
    this.button.textContent = '\u{1F6A6}';
    this.button.title = 'Trafiku live (Google) — zona ku ndodhesh';
    this.button.setAttribute('aria-label', 'Trafiku live (Google)');
    this.button.setAttribute('aria-pressed', 'false');
    this.button.addEventListener('click', (e) => {
      e.stopPropagation();
      void this.toggle();
    });

    this.badge = document.createElement('div');
    this.badge.className = 'mt-traffic-badge';
    this.badge.hidden = true;
  }

  private say(text: string, isError = false): void {
    if (!this.badge.isConnected) this.host.appendChild(this.badge);
    this.badge.hidden = false;
    this.badge.classList.toggle('mt-traffic-badge--error', isError);
    this.badge.replaceChildren();
    const brand = document.createElement('strong');
    brand.textContent = 'Google Maps';
    const msg = document.createElement('span');
    msg.textContent = text;
    this.badge.append(brand, msg);
  }

  async toggle(): Promise<void> {
    if (this.busy) return;
    if (this.active) { this.disable(); return; }
    this.busy = true;
    this.button.classList.add('mt-traffic-btn--busy');
    try {
      const status = await fetch(`${ENDPOINT}?status=1`, { cache: 'no-store' })
        .then((r) => r.json())
        .catch(() => null) as { configured?: boolean; exhausted?: boolean } | null;
      if (!status?.configured) { this.say('· çelësi i Google nuk është vendosur ende në server.', true); return; }
      if (status.exhausted) { this.say('· kuota falas e këtij muaji mbaroi.', true); return; }

      const map = this.getMap();
      if (!map) return;
      this.say('· po marr pozicionin…');
      const gps = await getPosition();
      const c = map.getCenter();
      this.focus = gps ?? { lat: c.lat, lng: c.lng, fromGps: false };
      this.active = true;
      this.stamp = Date.now();
      this.button.classList.add('mt-traffic-btn--on');
      this.button.setAttribute('aria-pressed', 'true');
      map.flyTo({ center: [this.focus.lng, this.focus.lat], zoom: Math.max(map.getZoom(), FOCUS_ZOOM), speed: 1.6 });
      this.apply();
      void this.updateAttribution();
      this.refreshTimer = setInterval(() => this.refresh(), REFRESH_MS);
    } catch (err) {
      console.warn('[mt-traffic] enable failed:', err);
      this.say('· trafiku nuk u ngarkua.', true);
    } finally {
      this.busy = false;
      this.button.classList.remove('mt-traffic-btn--busy');
    }
  }

  disable(): void {
    this.active = false;
    if (this.refreshTimer) { clearInterval(this.refreshTimer); this.refreshTimer = null; }
    this.button.classList.remove('mt-traffic-btn--on');
    this.button.setAttribute('aria-pressed', 'false');
    this.badge.hidden = true;
    const map = this.getMap();
    if (!map) return;
    try {
      if (map.getLayer(ME_LAYER)) map.removeLayer(ME_LAYER);
      if (map.getLayer(LAYER)) map.removeLayer(LAYER);
      if (map.getSource(ME_SRC)) map.removeSource(ME_SRC);
      if (map.getSource(SRC)) map.removeSource(SRC);
    } catch (err) {
      console.warn('[mt-traffic] remove failed:', err);
    }
  }

  /** Re-adds the layers after a basemap style change. */
  reapply(): void {
    if (this.active) this.apply();
  }

  private bounds(): [number, number, number, number] | null {
    if (!this.focus) return null;
    const { lat, lng } = this.focus;
    return [lng - HALF_LNG, lat - HALF_LAT, lng + HALF_LNG, lat + HALF_LAT];
  }

  private tileUrl(): string {
    return `${location.origin}${ENDPOINT}?z={z}&x={x}&y={y}&t=${this.stamp}`;
  }

  private apply(): void {
    const map = this.getMap();
    const b = this.bounds();
    if (!map || !b || !this.focus) return;
    if (!map.isStyleLoaded()) { map.once('style.load', () => this.apply()); return; }
    try {
      if (!map.getSource(SRC)) {
        map.addSource(SRC, {
          type: 'raster',
          tiles: [this.tileUrl()],
          tileSize: 256,
          minzoom: MIN_ZOOM,
          maxzoom: 20,
          bounds: b,
          attribution: 'Google Maps',
        });
      }
      if (!map.getLayer(LAYER)) {
        map.addLayer({ id: LAYER, type: 'raster', source: SRC, minzoom: MIN_ZOOM, paint: { 'raster-opacity': 1, 'raster-fade-duration': 150 } });
      }
      const point = { type: 'Feature' as const, properties: {}, geometry: { type: 'Point' as const, coordinates: [this.focus.lng, this.focus.lat] } };
      if (!map.getSource(ME_SRC)) map.addSource(ME_SRC, { type: 'geojson', data: point });
      if (!map.getLayer(ME_LAYER)) {
        map.addLayer({
          id: ME_LAYER,
          type: 'circle',
          source: ME_SRC,
          paint: { 'circle-radius': 7, 'circle-color': '#1a73e8', 'circle-stroke-color': '#ffffff', 'circle-stroke-width': 2.5 },
        });
      }
    } catch (err) {
      console.warn('[mt-traffic] apply failed:', err);
    }
  }

  private refresh(): void {
    const map = this.getMap();
    if (!this.active || !map) return;
    if (document.hidden) return;
    this.stamp = Date.now();
    try {
      const src = map.getSource(SRC) as (RasterTileSource & { setTiles?: (t: string[]) => void }) | undefined;
      if (src?.setTiles && map.isSourceLoaded(SRC)) src.setTiles([this.tileUrl()]);
    } catch (err) {
      console.warn('[mt-traffic] refresh failed:', err);
    }
  }

  private async updateAttribution(): Promise<void> {
    const b = this.bounds();
    if (!b) return;
    const where = this.focus?.fromGps ? 'pozicioni yt (GPS)' : 'qendra e hartës (GPS-i nuk u lejua)';
    this.say(`· trafik live · ${where}`);
    try {
      const qs = new URLSearchParams({ attr: '1', z: String(FOCUS_ZOOM), w: String(b[0]), s: String(b[1]), e: String(b[2]), n: String(b[3]) });
      const r = await fetch(`${ENDPOINT}?${qs}`, { cache: 'no-store' });
      const data = await r.json().catch(() => null) as { copyright?: string; error?: string } | null;
      if (!this.active) return;
      if (r.status === 429) { this.say('· kuota falas e këtij muaji mbaroi.', true); return; }
      const copy = data?.copyright ? ` · ${data.copyright}` : '';
      this.say(`· trafik live · ${where}${copy}`);
    } catch {
      /* keep the plain "Google Maps" credit */
    }
  }
}
