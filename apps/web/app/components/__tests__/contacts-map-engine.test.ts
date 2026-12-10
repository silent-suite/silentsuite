import { beforeEach, describe, expect, it, vi } from 'vitest'

// jsdom has no WebGL, so MapLibre is replaced by a small stand-in that records what the engine asks of it.
const maplibre = vi.hoisted(() => {
  type Handler = (...args: unknown[]) => void
  const state = {
    maps: [] as FakeMap[],
    popups: [] as FakePopup[],
    markers: [] as FakeMarker[],
  }
  class FakeMap {
    handlers = new Map<string, Handler[]>()
    data: { features: { properties: { pin: number } }[] } | null = null
    setDataCalls = 0
    eased: unknown[] = []
    removed = 0
    features: { properties: Record<string, unknown>; geometry: { coordinates: number[] } }[] = []
    expansionZoom: () => Promise<number> = async () => 3
    leaves: () => Promise<{ properties: { pin: number } }[]> = async () => []
    canvas = Object.assign(document.createElement('canvas'), { tabIndex: 0 })
    touchZoomRotate = { disableRotation: () => {} }
    keyboard = { disableRotation: () => {} }
    constructor(readonly options: { container: HTMLElement }) {
      options.container.append(this.canvas)
      state.maps.push(this)
    }
    on(event: string, handler: Handler) { this.handlers.set(event, [...(this.handlers.get(event) ?? []), handler]) }
    emit(event: string, ...args: unknown[]) { for (const handler of this.handlers.get(event) ?? []) handler(...args) }
    addControl() {}
    getSource() {
      return {
        setData: (data: FakeMap['data']) => { this.data = data; this.setDataCalls += 1 },
        getClusterExpansionZoom: () => this.expansionZoom(),
        getClusterLeaves: () => this.leaves(),
      }
    }
    isSourceLoaded() { return true }
    querySourceFeatures() { return this.features }
    setPaintProperty() {}
    fitBounds() {}
    easeTo(options: unknown) { this.eased.push(options) }
    getCanvas() { return this.canvas }
    remove() { this.removed += 1 }
  }
  class FakeMarker {
    added = false
    constructor(readonly options: { element: HTMLElement }) { state.markers.push(this) }
    setLngLat() { return this }
    addTo() { this.added = true; document.body.append(this.options.element); return this }
    remove() { this.added = false; this.options.element.remove(); return this }
  }
  class FakePopup {
    content: HTMLElement | null = null
    open = false
    constructor() { state.popups.push(this) }
    setLngLat() { return this }
    setDOMContent(content: HTMLElement) { this.content = content; return this }
    addTo() { this.open = true; return this }
    remove() { this.open = false; return this }
  }
  return { state, FakeMap, FakeMarker, FakePopup }
})

vi.mock('maplibre-gl/dist/maplibre-gl.css', () => ({}))
vi.mock('maplibre-gl', () => ({
  Map: maplibre.FakeMap,
  Marker: maplibre.FakeMarker,
  Popup: maplibre.FakePopup,
  NavigationControl: class {},
  AttributionControl: class {},
  setWorkerUrl: () => {},
}))

import { createContactsMap, type MapPin } from '../contacts-map-engine'

const text = {
  title: 'Map', zoomIn: 'Zoom in', zoomOut: 'Zoom out', close: 'Close', attribution: 'Natural Earth',
  toggleAttribution: 'Credits', openContact: 'Open contact', contactsHere: (count: number) => `${count} contacts here`,
}
const pin = (contactId: string, place = 'Berlin, Germany'): MapPin => ({
  contactId, name: contactId.toUpperCase(), place, lon: 13.4, lat: 52.5, initials: contactId.slice(0, 2).toUpperCase(), color: 'bg-sky-600', photo: null,
})

function open() {
  const onOpen = vi.fn()
  const onFail = vi.fn()
  const container = document.body.appendChild(document.createElement('div'))
  const view = createContactsMap(container, { outlines: [], dark: false, text, onOpen, onFail })
  const map = maplibre.state.maps.at(-1)!
  return { view, map, onOpen, onFail, popup: () => maplibre.state.popups.at(-1)! }
}

function clusterButton(map: InstanceType<typeof maplibre.FakeMap>, count: number) {
  map.features = [{ properties: { cluster: true, cluster_id: 7, point_count: count }, geometry: { coordinates: [13.4, 52.5] } }]
  map.emit('render')
  return document.body.querySelector<HTMLButtonElement>(`button[aria-label="${count} contacts here"]`)!
}

beforeEach(() => {
  maplibre.state.maps.length = 0
  maplibre.state.popups.length = 0
  maplibre.state.markers.length = 0
  document.body.replaceChildren()
})

describe('contacts map engine', () => {
  it('sends MapLibre only an index per pin, never names, places or photos', () => {
    const { view, map } = open()
    map.emit('load')
    view.setPins([{ ...pin('ada'), photo: 'data:image/png;base64,AAAA' }])
    expect(JSON.stringify(map.data)).not.toMatch(/ADA|Berlin|data:image/)
    expect(map.data!.features[0]!.properties).toEqual({ pin: 0 })
  })

  it('keeps an open popup when new pins are the same as the shown ones', () => {
    const { view, map, popup } = open()
    map.emit('load')
    view.setPins([pin('ada'), pin('bob')])
    map.features = [{ properties: { pin: 0 }, geometry: { coordinates: [13.4, 52.5] } }]
    map.emit('render')
    document.body.querySelector<HTMLButtonElement>('button[aria-label="ADA, Berlin, Germany"]')!.click()
    expect(popup().open).toBe(true)

    const sent = map.setDataCalls
    view.setPins([pin('ada'), pin('bob')])
    expect(popup().open).toBe(true)
    expect(map.setDataCalls).toBe(sent)

    view.setPins([pin('ada'), pin('bob', 'Munich, Germany')])
    expect(popup().open).toBe(false)
    expect(map.setDataCalls).toBe(sent + 1)
  })

  it('zooms into a cluster and keeps keyboard focus on the map', async () => {
    const { view, map } = open()
    map.emit('load')
    view.setPins([pin('ada'), pin('bob')])
    const cluster = clusterButton(map, 2)
    cluster.focus()
    cluster.click()
    await vi.waitFor(() => expect(map.eased).toEqual([{ center: [13.4, 52.5], zoom: 3 }]))
    expect(document.activeElement).toBe(map.canvas)
  })

  it('lists the contacts of a cluster that never separates, and opens the chosen one', async () => {
    const { view, map, onOpen, popup } = open()
    map.emit('load')
    view.setPins([pin('ada'), pin('bob')])
    map.expansionZoom = async () => 20
    map.leaves = async () => [{ properties: { pin: 0 } }, { properties: { pin: 1 } }]
    clusterButton(map, 2).click()
    await vi.waitFor(() => expect(popup().open).toBe(true))
    const rows = [...popup().content!.querySelectorAll('button')]
    expect(rows.map((row) => row.getAttribute('aria-label'))).toEqual(['Open contact: ADA, Berlin, Germany', 'Open contact: BOB, Berlin, Germany'])
    rows[1]!.click()
    expect(onOpen).toHaveBeenCalledWith('bob')
    expect(map.eased).toEqual([])
  })

  it('ignores a cluster that new pins replaced while it was being read', async () => {
    const { view, map } = open()
    map.emit('load')
    view.setPins([pin('ada'), pin('bob')])
    const unhandled = vi.fn()
    process.on('unhandledRejection', unhandled)
    try {
      map.expansionZoom = async () => { throw new Error('No cluster with the specified id.') }
      clusterButton(map, 2).click()
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(unhandled).not.toHaveBeenCalled()
      expect(map.eased).toEqual([])
    } finally {
      process.off('unhandledRejection', unhandled)
    }
  })

  it('reports a map that fails before it first draws, and not later errors', () => {
    const first = open()
    first.map.emit('error', { error: new Error('worker failed') })
    expect(first.onFail).toHaveBeenCalledTimes(1)

    const second = open()
    second.map.emit('load')
    second.map.emit('error', { error: new Error('later') })
    expect(second.onFail).not.toHaveBeenCalled()

    const third = open()
    third.view.destroy()
    third.map.emit('error', { error: new Error('late, after the map closed') })
    expect(third.onFail).not.toHaveBeenCalled()
  })

  it('can be destroyed twice', () => {
    const { view, map } = open()
    view.destroy()
    view.destroy()
    expect(map.removed).toBe(1)
  })
})
