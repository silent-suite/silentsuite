'use client'

import Link from 'next/link'
import type { ComponentProps } from 'react'
import { desktopBrowserDestination, isDesktopBundle, openDesktopBrowser } from '@/app/lib/desktop-bundle'

type Props = Omit<ComponentProps<typeof Link>, 'href'> & { href: string }

/** Keep Next navigation for bundled pages and hand browser-only links to the shell. */
export function DesktopBrowserLink({ href, onClick, ...props }: Props) {
  const destination = isDesktopBundle && desktopBrowserDestination(href)
  if (!destination) return <Link href={href} onClick={onClick} {...props} />

  return (
    <a
      {...props}
      href={destination}
      target="_blank"
      rel="noopener"
      onClick={event => {
        onClick?.(event)
        if (event.defaultPrevented) return
        event.preventDefault()
        openDesktopBrowser(destination)
      }}
    />
  )
}
