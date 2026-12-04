'use client'

import { createContext } from 'react'
import type { AppLocale } from './locale'

export const DesktopLocaleContext = createContext<((locale: AppLocale) => void) | null>(null)
