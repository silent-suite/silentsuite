'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { useTheme } from 'next-themes'
import type { Contact } from '@silentsuite/core'
import { getInitials, isEmbeddedPhoto, nameColor } from '@/app/lib/contact-avatar'
import {
  buildCityIndex,
  buildCountryIndex,
  countryLabel,
  outlinePolygons,
  placeContacts,
  type CityRow,
  type CountryData,
  type OutlineData,
} from '@/app/lib/contacts-map/resolve'
import type { ContactsMapView, MapPin } from '@/app/components/contacts-map-engine'

// Experimental contacts map (#50). The place data and the map library are bundled with the app and loaded as
// same-origin chunks; addresses are matched here in the browser and never sent anywhere.

type Load<T> = { state: 'loading' } | { state: 'failed' } | { state: 'ready'; data: T }

function useBundledData<T>(load: (() => Promise<T>) | null): Load<T> {
  const [result, setResult] = useState<Load<T>>({ state: 'loading' })
  useEffect(() => {
    if (!load) return
    let active = true
    load().then(
      (data) => { if (active) setResult({ state: 'ready', data }) },
      () => { if (active) setResult({ state: 'failed' }) },
    )
    // A result that arrives after this view closed is dropped.
    return () => { active = false }
  }, [load])
  return result
}

// Named chunks: the service worker leaves them out of its install-time cache and keeps them after first use
// (CONTACTS_MAP_DATA_CHUNK in pwa-runtime-caching.js).
const loadCountries = () => import(/* webpackChunkName: "contacts-map-countries" */ '@/app/lib/contacts-map/data/countries.json').then((m) => m.default as unknown as CountryData)
const loadCities = () => import(/* webpackChunkName: "contacts-map-cities" */ '@/app/lib/contacts-map/data/cities.json').then((m) => m.default.cities as unknown as CityRow[])
const loadOutlines = () => import(/* webpackChunkName: "contacts-map-outlines" */ '@/app/lib/contacts-map/data/outlines.json').then((m) => outlinePolygons(m.default as unknown as OutlineData))
const loadEngine = () => import(/* webpackChunkName: "contacts-map-engine" */ '@/app/components/contacts-map-engine')

export function ContactsMap({
  contacts,
  showCities,
  onOpenContact,
}: {
  contacts: readonly Contact[]
  showCities: boolean
  onOpenContact: (id: string) => void
}) {
  const locale = useLocale()
  const t = useTranslations('ContactsMap')
  const { resolvedTheme } = useTheme()
  const dark = resolvedTheme === 'dark'
  const countries = useBundledData(loadCountries)
  const cities = useBundledData(showCities ? loadCities : null)
  const outlines = useBundledData(loadOutlines)
  const engine = useBundledData(loadEngine)

  const countryIndex = useMemo(() => {
    if (countries.state !== 'ready') return null
    const languages = typeof navigator === 'undefined' ? [] : navigator.languages ?? []
    return buildCountryIndex(countries.data.countries, [locale, ...languages])
  }, [countries, locale])
  const cityRows = showCities && cities.state === 'ready' ? cities.data : null
  const cityIndex = useMemo(() => (cityRows ? buildCityIndex(cityRows) : null), [cityRows])

  const pins = useMemo<MapPin[] | null>(() => {
    if (!countryIndex || countries.state !== 'ready' || (showCities && !cityIndex)) return null
    const entries = new Map(countries.data.countries.map((entry) => [entry.code, entry]))
    return placeContacts(contacts, countryIndex, cityIndex).map(({ contact: index, country, city }) => {
      const contact = contacts[index]!
      const entry = entries.get(country)!
      const countryName = countryLabel(entry, locale)
      const row = city === null ? null : cityRows![city]!
      return {
        contactId: contact.id,
        name: contact.displayName,
        // Canonical names only, never the contact's own address text.
        place: row ? `${row[1]}, ${countryName}` : countryName,
        lon: row ? row[2] : entry.lon,
        lat: row ? row[3] : entry.lat,
        initials: getInitials(contact),
        color: nameColor(contact.displayName),
        photo: isEmbeddedPhoto(contact.photoUrl) ? contact.photoUrl : null,
      }
    })
  }, [contacts, countryIndex, cityIndex, cityRows, countries, showCities, locale])

  // The map is created once per mount; later changes go through the view.
  const container = useRef<HTMLDivElement>(null)
  const view = useRef<ContactsMapView | null>(null)
  const latest = useRef({ pins, dark, onOpenContact })
  latest.current = { pins, dark, onOpenContact }
  const ready = engine.state === 'ready' && outlines.state === 'ready'
  // MapLibre throws when the browser cannot give it WebGL.
  const [unavailable, setUnavailable] = useState(false)
  useEffect(() => {
    if (!ready || !container.current) return
    let created: ContactsMapView
    try {
      created = engine.data.createContactsMap(container.current, {
        outlines: outlines.data,
        dark: latest.current.dark,
        text: {
          title: t('mapTitle'),
          zoomIn: t('zoomIn'),
          zoomOut: t('zoomOut'),
          close: t('close'),
          attribution: t('attribution'),
          toggleAttribution: t('toggleAttribution'),
          openContact: t('openContact'),
          contactsHere: (count) => t('contactsHere', { count }),
        },
        onOpen: (id) => latest.current.onOpenContact(id),
        onFail: () => {
          view.current?.destroy()
          setUnavailable(true)
        },
      })
    } catch {
      setUnavailable(true)
      return
    }
    if (latest.current.pins) created.setPins(latest.current.pins)
    view.current = created
    return () => {
      view.current = null
      created.destroy()
    }
    // Created once; theme and pins are applied through the view, text is set at creation.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready])
  useEffect(() => { if (pins) view.current?.setPins(pins) }, [pins])
  useEffect(() => { view.current?.setDark(dark) }, [dark])

  if (unavailable) return <p role="alert" className="text-sm text-[rgb(var(--foreground))]">{t('unavailable')}</p>
  if (countries.state === 'failed' || outlines.state === 'failed' || engine.state === 'failed' || (showCities && cities.state === 'failed')) {
    return <p role="alert" className="text-sm text-[rgb(var(--foreground))]">{t('loadFailed')}</p>
  }
  const loading = !ready || !pins

  return (
    <div className="relative h-full min-h-[360px]" data-testid="contacts-map">
      <div
        ref={container}
        className="h-full min-h-[360px] w-full overflow-hidden rounded-lg border border-[rgb(var(--border))] bg-sky-100 dark:bg-slate-950"
      />
      {loading && (
        <p role="status" className="absolute inset-0 flex items-center justify-center text-sm text-[rgb(var(--muted))]">{t('loading')}</p>
      )}
      {pins && (
        // The same contacts as the markers, for keyboard and screen-reader use; grouped markers hide some of them.
        // Hidden until a button in it has focus, then shown over the map so the focused button is visible.
        <ul
          className="sr-only focus-within:not-sr-only focus-within:absolute focus-within:left-2 focus-within:top-2 focus-within:z-10 focus-within:max-h-[calc(100%-1rem)] focus-within:overflow-auto focus-within:rounded-lg focus-within:border focus-within:border-[rgb(var(--border))] focus-within:bg-[rgb(var(--background))] focus-within:p-1 focus-within:shadow-md"
          aria-label={t('listLabel', { count: pins.length })}
        >
          {pins.map((pin, index) => (
            <li key={`${pin.contactId}:${index}`}>
              <button
                type="button"
                onClick={() => onOpenContact(pin.contactId)}
                className="w-full rounded-md px-2 py-1 text-left text-sm text-[rgb(var(--foreground))] focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[rgb(var(--focus-ring))]"
              >{`${pin.name}, ${pin.place}`}</button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
