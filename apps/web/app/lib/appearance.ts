// Experimental appearance choices (Settings > Experimental): an accent preset and
// Increase contrast. Both are saved per browser and applied as attributes on <html>,
// which app/globals.css reads. No stored choice means the original look.

export const ACCENT_PRESETS = ['emerald', 'cyan', 'blue', 'violet', 'pink', 'graphite'] as const
export type AccentPreset = (typeof ACCENT_PRESETS)[number]
export const DEFAULT_ACCENT: AccentPreset = 'emerald'

export const ACCENT_STORAGE_KEY = 'silentsuite-experimental-accent-v1'
export const CONTRAST_STORAGE_KEY = 'silentsuite-experimental-contrast-v1'
const CONTRAST_MORE = 'more'

export interface Appearance {
  accent: AccentPreset
  increaseContrast: boolean
}

export const DEFAULT_APPEARANCE: Appearance = { accent: DEFAULT_ACCENT, increaseContrast: false }

export function isAccentPreset(value: unknown): value is AccentPreset {
  return typeof value === 'string' && (ACCENT_PRESETS as readonly string[]).includes(value)
}

/** The stored choices, or the original look for anything missing, unknown or unreadable. */
export function readAppearance(storage: Pick<Storage, 'getItem'> | undefined = safeLocalStorage()): Appearance {
  try {
    const accent = storage?.getItem(ACCENT_STORAGE_KEY)
    return {
      accent: isAccentPreset(accent) ? accent : DEFAULT_ACCENT,
      increaseContrast: storage?.getItem(CONTRAST_STORAGE_KEY) === CONTRAST_MORE,
    }
  } catch {
    return DEFAULT_APPEARANCE
  }
}

/**
 * Saves only the choices given, so a change made in another tab survives; the original
 * value removes the key. Throws when storage is unavailable.
 */
export function saveAppearance(change: Partial<Appearance>, storage: Pick<Storage, 'setItem' | 'removeItem'> = localStorage): void {
  if (change.accent === DEFAULT_ACCENT) storage.removeItem(ACCENT_STORAGE_KEY)
  else if (change.accent !== undefined) storage.setItem(ACCENT_STORAGE_KEY, change.accent)
  if (change.increaseContrast === true) storage.setItem(CONTRAST_STORAGE_KEY, CONTRAST_MORE)
  else if (change.increaseContrast === false) storage.removeItem(CONTRAST_STORAGE_KEY)
}

export function applyAppearance(appearance: Appearance, root: HTMLElement = document.documentElement): void {
  if (appearance.accent === DEFAULT_ACCENT) root.removeAttribute('data-accent')
  else root.setAttribute('data-accent', appearance.accent)
  if (appearance.increaseContrast) root.setAttribute('data-contrast', CONTRAST_MORE)
  else root.removeAttribute('data-contrast')
}

function safeLocalStorage(): Storage | undefined {
  try {
    return typeof window === 'undefined' ? undefined : window.localStorage
  } catch {
    return undefined
  }
}

/**
 * Runs inline before the first paint (app/layout.tsx), so a reload shows the stored
 * look straight away. It is a constant string: the Android bundle allows it by hash.
 */
export const APPEARANCE_INIT_SCRIPT = `(function(){try{var d=document.documentElement,s=window.localStorage,a=s.getItem(${JSON.stringify(ACCENT_STORAGE_KEY)}),c=s.getItem(${JSON.stringify(CONTRAST_STORAGE_KEY)});if(a&&a!==${JSON.stringify(DEFAULT_ACCENT)}&&${JSON.stringify(ACCENT_PRESETS)}.indexOf(a)>-1)d.setAttribute('data-accent',a);if(c===${JSON.stringify(CONTRAST_MORE)})d.setAttribute('data-contrast',${JSON.stringify(CONTRAST_MORE)})}catch(e){}})()`
