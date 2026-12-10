// The interactive part of the experimental contacts map (#50), loaded only when the map opens.
// MapLibre draws the bundled country outlines and nothing else: the style has no tile, glyph or sprite URL, so the
// map makes no requests. Contact markers are DOM elements; their photos are only ones embedded in the card.
import 'maplibre-gl/dist/maplibre-gl.css'
import {
  AttributionControl,
  Map as MapLibreMap,
  Marker,
  NavigationControl,
  Popup,
  setWorkerUrl,
  type GeoJSONSource,
  type LngLatLike,
} from 'maplibre-gl'

// MapLibre runs its worker from a separate file. This is that file from the package, emitted with the app's own
// assets and served from the app's origin (see the worker rule in next.config.js).
setWorkerUrl(new URL('maplibre-gl/dist/maplibre-gl-worker.mjs', import.meta.url).href)

export interface MapPin {
  contactId: string
  name: string
  /** Canonical place label, e.g. "Munich, Germany". */
  place: string
  lon: number
  lat: number
  initials: string
  /** Background class for the initials. */
  color: string
  /** An embedded (data: or blob:) photo, or null. */
  photo: string | null
}

export interface MapText {
  title: string
  zoomIn: string
  zoomOut: string
  close: string
  attribution: string
  toggleAttribution: string
  openContact: string
  contactsHere: (count: number) => string
}

export interface ContactsMapView {
  setPins(pins: readonly MapPin[]): void
  setDark(dark: boolean): void
  destroy(): void
}

const MAX_ZOOM = 8
const COLORS = {
  light: { water: '#e0f2fe', land: '#cbd5e1', border: '#ffffff' },
  dark: { water: '#020617', land: '#475569', border: '#0f172a' },
}

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

function samePins(a: readonly MapPin[], b: readonly MapPin[]): boolean {
  if (a.length !== b.length) return false
  return a.every((pin, index) => {
    const other = b[index]!
    return (Object.keys(pin) as (keyof MapPin)[]).every((key) => pin[key] === other[key])
  })
}

function avatar(pin: MapPin, size: string): HTMLElement {
  if (pin.photo) {
    const img = element('img', `${size} rounded-full object-cover`)
    img.alt = ''
    img.referrerPolicy = 'no-referrer'
    img.src = pin.photo
    return img
  }
  return element('span', `${size} flex items-center justify-center rounded-full text-xs font-semibold text-white ${pin.color}`, pin.initials)
}

export function createContactsMap(
  container: HTMLElement,
  options: {
    outlines: number[][][][]
    dark: boolean
    text: MapText
    onOpen: (contactId: string) => void
    /** Called when the map fails before it first draws, e.g. its worker cannot start. */
    onFail: () => void
  },
): ContactsMapView {
  const { text, onOpen, onFail } = options
  const palette = (isDark: boolean) => (isDark ? COLORS.dark : COLORS.light)
  let dark = options.dark
  const colors = palette(dark)
  const land = {
    type: 'FeatureCollection' as const,
    features: options.outlines.map((coordinates) => ({ type: 'Feature' as const, properties: {}, geometry: { type: 'Polygon' as const, coordinates } })),
  }

  const map = new MapLibreMap({
    container,
    style: {
      version: 8,
      sources: {
        land: { type: 'geojson', data: land, attribution: text.attribution },
        contacts: { type: 'geojson', data: { type: 'FeatureCollection', features: [] }, cluster: true, clusterRadius: 44 },
      },
      layers: [
        { id: 'water', type: 'background', paint: { 'background-color': colors.water } },
        { id: 'land', type: 'fill', source: 'land', paint: { 'fill-color': colors.land } },
        { id: 'borders', type: 'line', source: 'land', paint: { 'line-color': colors.border, 'line-width': 0.75 } },
        // Never visible; it only makes MapLibre build the clusters that the HTML markers below are placed from.
        { id: 'contacts', type: 'circle', source: 'contacts', paint: { 'circle-radius': 0, 'circle-opacity': 0, 'circle-stroke-width': 0 } },
      ],
    },
    center: [10, 30],
    zoom: 1,
    minZoom: 0,
    maxZoom: MAX_ZOOM,
    dragRotate: false,
    pitchWithRotate: false,
    touchPitch: false,
    attributionControl: false,
    locale: {
      'Map.Title': text.title,
      'NavigationControl.ZoomIn': text.zoomIn,
      'NavigationControl.ZoomOut': text.zoomOut,
      'Popup.Close': text.close,
      'AttributionControl.ToggleAttribution': text.toggleAttribution,
    },
  })
  map.touchZoomRotate.disableRotation()
  map.keyboard.disableRotation()
  map.addControl(new NavigationControl({ showCompass: false }), 'top-right')
  map.addControl(new AttributionControl({ compact: true }), 'bottom-right')

  let pins: readonly MapPin[] = []
  let fitted = false
  let markers = new Map<string, Marker>()
  const popup = new Popup({ closeButton: true, maxWidth: '280px', offset: 22 })

  const showPopup = (at: LngLatLike, items: readonly MapPin[]) => {
    const body = element('div', 'max-h-64 space-y-2 overflow-y-auto pr-4 text-sm text-slate-900')
    if (items.length > 1) body.append(element('p', 'text-xs font-medium text-slate-600', text.contactsHere(items.length)))
    for (const pin of items) {
      // The popup is white in every theme, so its ring is a fixed dark green: emerald-* and --focus-ring follow the
      // chosen accent and theme and can fall under 3:1 on white.
      const row = element('button', 'flex w-full items-center gap-2 rounded-md p-1 text-left hover:bg-slate-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[#047857]')
      row.type = 'button'
      row.setAttribute('aria-label', `${text.openContact}: ${pin.name}, ${pin.place}`)
      const label = element('span', 'min-w-0')
      label.append(element('span', 'block truncate font-medium', pin.name), element('span', 'block truncate text-xs text-slate-600', pin.place))
      row.append(avatar(pin, 'h-8 w-8 shrink-0'), label)
      row.addEventListener('click', () => {
        popup.remove()
        onOpen(pin.contactId)
      })
      body.append(row)
    }
    popup.setLngLat(at).setDOMContent(body).addTo(map)
  }

  // Markers repeat rounded-full under focus-visible: the app's global *:focus-visible rule otherwise squares them to 4px.
  const contactMarker = (pin: MapPin) => {
    const button = element('button', 'rounded-full border-2 border-white shadow-md focus:outline-none focus-visible:ring-2 focus-visible:rounded-full focus-visible:ring-[rgb(var(--focus-ring))] dark:border-slate-900')
    button.type = 'button'
    button.setAttribute('aria-label', `${pin.name}, ${pin.place}`)
    button.append(avatar(pin, 'h-9 w-9'))
    button.addEventListener('click', (event) => {
      event.stopPropagation()
      showPopup([pin.lon, pin.lat], [pin])
    })
    return new Marker({ element: button }).setLngLat([pin.lon, pin.lat])
  }

  const clusterMarker = (id: number, count: number, at: [number, number]) => {
    const button = element('button', 'flex h-10 min-w-10 items-center justify-center rounded-full border-2 border-white bg-emerald-700 px-2 text-sm font-semibold text-white shadow-md focus:outline-none focus-visible:ring-2 focus-visible:rounded-full focus-visible:ring-[rgb(var(--focus-ring))] dark:border-slate-900', String(count))
    button.type = 'button'
    button.setAttribute('aria-label', text.contactsHere(count))
    button.addEventListener('click', async (event) => {
      event.stopPropagation()
      const source = map.getSource<GeoJSONSource>('contacts')
      if (!source) return
      try {
        const zoom = await source.getClusterExpansionZoom(id)
        // Contacts at one place never separate; list them instead.
        if (zoom <= MAX_ZOOM) {
          // The cluster's marker is replaced as the map zooms; keep keyboard focus on the map instead of losing it.
          if (document.activeElement === button) map.getCanvas().focus({ preventScroll: true })
          map.easeTo({ center: at, zoom })
        }
        else {
          const leaves = await source.getClusterLeaves(id, count, 0)
          showPopup(at, leaves.map((leaf) => pins[leaf.properties!.pin as number]!).filter(Boolean))
        }
      } catch {
        // New pins replaced this cluster, or the map closed, while it was being read; the click has nothing left to do.
      }
    })
    return new Marker({ element: button }).setLngLat(at)
  }

  // Places the HTML markers for the clusters and pins MapLibre currently draws.
  const sync = () => {
    if (!map.getSource('contacts') || !map.isSourceLoaded('contacts')) return
    const next = new Map<string, Marker>()
    for (const feature of map.querySourceFeatures('contacts')) {
      const props = feature.properties
      const at = (feature.geometry as { coordinates: number[] }).coordinates as [number, number]
      const key = props.cluster ? `c${props.cluster_id}` : `p${props.pin}`
      if (next.has(key)) continue
      let marker = markers.get(key)
      if (!marker) {
        if (props.cluster) marker = clusterMarker(props.cluster_id as number, props.point_count as number, at)
        else {
          const pin = pins[props.pin as number]
          if (!pin) continue
          marker = contactMarker(pin)
        }
        marker.addTo(map)
      }
      next.set(key, marker)
    }
    for (const [key, marker] of markers) if (!next.has(key)) marker.remove()
    markers = next
  }
  map.on('render', sync)

  const apply = () => {
    const source = map.getSource<GeoJSONSource>('contacts')
    if (!source) return
    // Cluster ids are reused for different groups after new data, so every marker is rebuilt.
    for (const marker of markers.values()) marker.remove()
    markers = new Map()
    popup.remove()
    // Only an index goes to MapLibre's worker; names and photos stay on this thread.
    source.setData({
      type: 'FeatureCollection',
      features: pins.map((pin, index) => ({ type: 'Feature', properties: { pin: index }, geometry: { type: 'Point', coordinates: [pin.lon, pin.lat] } })),
    })
    if (!fitted && pins.length > 0) {
      fitted = true
      const lons = pins.map((pin) => pin.lon)
      const lats = pins.map((pin) => pin.lat)
      map.fitBounds([[Math.min(...lons), Math.min(...lats)], [Math.max(...lons), Math.max(...lats)]], { padding: 56, maxZoom: 4, duration: 0 })
    }
  }
  const paint = () => {
    const { water, land: fill, border } = palette(dark)
    map.setPaintProperty('water', 'background-color', water)
    map.setPaintProperty('land', 'fill-color', fill)
    map.setPaintProperty('borders', 'line-color', border)
  }
  let loaded = false
  let destroyed = false
  // Without this, a map that fails to start stays blank; later errors leave the drawn map as it is. Any error before
  // the first draw counts as fatal because the style loads nothing over the network; revisit if a remote source is added.
  map.on('error', () => {
    if (!loaded && !destroyed) onFail()
  })
  map.on('load', () => {
    loaded = true
    paint()
    apply()
  })

  return {
    setPins(next) {
      // A sync that changed nothing on the map keeps an open popup and the markers as they are.
      if (samePins(pins, next)) return
      pins = next
      if (loaded) apply()
    },
    setDark(next) {
      dark = next
      if (loaded) paint()
    },
    destroy() {
      if (destroyed) return
      destroyed = true
      for (const marker of markers.values()) marker.remove()
      popup.remove()
      map.remove()
    },
  }
}
