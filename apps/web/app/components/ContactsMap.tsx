'use client'

import { useEffect, useMemo, useState } from 'react'
import { useLocale } from 'next-intl'
import type { Contact } from '@silentsuite/core'
import {
  aggregate,
  buildCityIndex,
  buildCountryIndex,
  countryLabel,
  project,
  type CityRow,
  type CountryData,
} from '@/app/lib/contacts-map/resolve'

// Experimental contacts map (#50). The place data is bundled with the app and loaded as a
// same-origin chunk; addresses are matched here in the browser and never sent anywhere.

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

// In map units (tenths of a degree); large enough to read at phone width, where 3600 units are about 340 px.
function circleRadius(count: number): number {
  return Math.min(200, 45 + 25 * Math.sqrt(count))
}

function plural(count: number): string {
  return count === 1 ? '1 contact' : `${count} contacts`
}

export function ContactsMap({ contacts, showCities }: { contacts: readonly Contact[]; showCities: boolean }) {
  const locale = useLocale()
  const countries = useBundledData(loadCountries)
  const cities = useBundledData(showCities ? loadCities : null)

  const countryIndex = useMemo(() => {
    if (countries.state !== 'ready') return null
    const languages = typeof navigator === 'undefined' ? [] : navigator.languages ?? []
    return buildCountryIndex(countries.data.countries, [locale, ...languages])
  }, [countries, locale])
  const cityRows = showCities && cities.state === 'ready' ? cities.data : null
  const cityIndex = useMemo(() => (cityRows ? buildCityIndex(cityRows) : null), [cityRows])
  const counts = useMemo(
    () => (countryIndex ? aggregate(contacts, countryIndex, cityIndex) : null),
    [contacts, countryIndex, cityIndex],
  )

  if (countries.state === 'failed' || (showCities && cities.state === 'failed')) {
    return <p role="alert" className="text-sm text-[rgb(var(--foreground))]">Could not load the map data. Reload the page and try again.</p>
  }
  if (countries.state !== 'ready' || !counts || (showCities && !cityRows)) {
    return <p role="status" className="text-sm text-[rgb(var(--muted))]">Loading map…</p>
  }

  const { width, height, land } = countries.data
  const entries = new Map(countries.data.countries.map((entry) => [entry.code, entry]))
  const byName = (a: string, b: string) => a.localeCompare(b, locale)
  const countryRows = [...counts.countries]
    .map(([code, count]) => ({ entry: entries.get(code)!, label: countryLabel(entries.get(code)!, locale), count }))
    .sort((a, b) => b.count - a.count || byName(a.label, b.label))
  const cityTableRows = cityRows
    ? [...counts.cities]
        .map(([id, count]) => {
          const [code, name, lon, lat] = cityRows[id]!
          return { id, name, lon, lat, country: countryLabel(entries.get(code)!, locale), count }
        })
        .sort((a, b) => b.count - a.count || byName(a.name, b.name) || byName(a.country, b.country))
    : []
  const placed = counts.total - counts.unplaced

  return (
    <div className="space-y-4" data-testid="contacts-map">
      <svg
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-label={`Map of your contacts: ${plural(placed)} in ${countryRows.length === 1 ? '1 country' : `${countryRows.length} countries`}.`}
        className="h-auto w-full rounded-lg border border-[rgb(var(--border))] bg-sky-100 dark:bg-slate-950"
      >
        {/* Fixed map colours: the theme's surface and background are too close to tell land from sea. */}
        <path d={land} className="fill-slate-300 stroke-white dark:fill-slate-600 dark:stroke-slate-900" strokeWidth={0.75} vectorEffect="non-scaling-stroke" />
        {countryRows.map(({ entry, label, count }) => {
          const { x, y } = project(entry.lon, entry.lat)
          return (
            <circle key={entry.code} cx={x} cy={y} r={circleRadius(count)} className="fill-emerald-600 stroke-emerald-900 dark:fill-emerald-400 dark:stroke-emerald-950" fillOpacity={0.75} strokeWidth={1.5} vectorEffect="non-scaling-stroke">
              <title>{`${label}: ${plural(count)}`}</title>
            </circle>
          )
        })}
        {cityTableRows.map(({ id, name, country, lon, lat, count }) => {
          const { x, y } = project(lon, lat)
          return (
            <circle key={id} cx={x} cy={y} r={18} className="fill-slate-900 stroke-white dark:fill-white dark:stroke-slate-900" strokeWidth={1.5} vectorEffect="non-scaling-stroke">
              <title>{`${name}, ${country}: ${plural(count)}`}</title>
            </circle>
          )
        })}
      </svg>

      <p className="text-sm text-[rgb(var(--muted))]">
        A contact with addresses in more than one country is counted once in each, so these numbers can add up to more
        than {plural(counts.total)}.
      </p>
      {counts.unplaced > 0 && (
        <p className="text-sm text-[rgb(var(--muted))]" data-testid="contacts-map-unplaced">
          {counts.unplaced === 1 ? '1 contact is' : `${counts.unplaced} contacts are`} not on the map: no country, or one
          that could not be matched exactly.
        </p>
      )}

      {countryRows.length > 0 && (
        <table className="w-full text-sm">
          <caption className="mb-2 text-left font-medium text-[rgb(var(--foreground))]">Contacts by country</caption>
          <thead>
            <tr className="text-left text-[rgb(var(--muted))]">
              <th scope="col" className="py-1 font-normal">Country</th>
              <th scope="col" className="py-1 text-right font-normal">Contacts</th>
            </tr>
          </thead>
          <tbody>
            {countryRows.map(({ entry, label, count }) => (
              <tr key={entry.code} className="border-t border-[rgb(var(--border))] text-[rgb(var(--foreground))]">
                <th scope="row" className="py-1 text-left font-normal">{label}</th>
                <td className="py-1 text-right tabular-nums">{count}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {showCities && (
        <>
          <p className="text-sm text-[rgb(var(--muted))]">A city is shown only when it matches one place in the map data exactly.</p>
          {cityTableRows.length > 0 && (
            <table className="w-full text-sm">
              <caption className="mb-2 text-left font-medium text-[rgb(var(--foreground))]">Contacts by city</caption>
              <thead>
                <tr className="text-left text-[rgb(var(--muted))]">
                  <th scope="col" className="py-1 font-normal">City</th>
                  <th scope="col" className="py-1 font-normal">Country</th>
                  <th scope="col" className="py-1 text-right font-normal">Contacts</th>
                </tr>
              </thead>
              <tbody>
                {cityTableRows.map(({ id, name, country, count }) => (
                  <tr key={id} className="border-t border-[rgb(var(--border))] text-[rgb(var(--foreground))]">
                    <th scope="row" className="py-1 text-left font-normal">{name}</th>
                    <td className="py-1">{country}</td>
                    <td className="py-1 text-right tabular-nums">{count}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </>
      )}

      <p className="text-xs text-[rgb(var(--muted))]">Map data: Natural Earth (public domain).</p>
    </div>
  )
}
