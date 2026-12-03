import type { Config } from 'tailwindcss'

const SHADES = [50, 100, 200, 300, 400, 500, 600, 700, 800, 900, 950] as const

const accentScale = Object.fromEntries(SHADES.map((shade) => [shade, `rgb(var(--accent-${shade}) / <alpha-value>)`]))

const accentLines = {
  ...accentScale,
  ...Object.fromEntries([300, 400, 500, 600, 700].map((shade) => [shade, `rgb(var(--accent-line-${shade}) / <alpha-value>)`])),
}

const config: Config = {
  darkMode: 'class',
  content: [
    './app/**/*.{js,ts,jsx,tsx,mdx}',
    './components/**/*.{js,ts,jsx,tsx,mdx}',
    '../../packages/ui/src/**/*.{js,ts,jsx,tsx,mdx}',
  ],
  theme: {
    extend: {
      colors: {
        navy: {
          50: '#F0F3F7',
          100: '#D9DFE8',
          200: '#B3BFD1',
          300: '#8D9FBA',
          400: '#677FA3',
          500: '#455B7A',
          600: '#334562',
          700: '#253549',
          800: '#1B2838',
          900: '#111B27',
          950: '#0A1018',
        },
        // Emerald and teal (teal is the same green) follow the accent scale in
        // globals.css, which is stock emerald unless Settings > Experimental stores
        // another preset in this browser.
        emerald: accentScale,
        teal: accentScale,
        // Status green (synced, done, success): stock emerald, never follows the accent.
        success: {
          50: '#ecfdf5',
          100: '#d1fae5',
          200: '#a7f3d0',
          300: '#6ee7b7',
          400: '#34d399',
          500: '#10b981',
          600: '#059669',
          700: '#047857',
          800: '#065f46',
          900: '#064e3b',
          950: '#022c22',
        },
      },
      // Lines (borders, rings, outlines) switch to the tested focus-ring colour once
      // an appearance is chosen; originally they are the scale shade.
      borderColor: { emerald: accentLines, teal: accentLines },
      ringColor: { emerald: accentLines, teal: accentLines },
      outlineColor: { emerald: accentLines, teal: accentLines },
      // The solid teal buttons (white text) move to the strong shades once an
      // appearance is chosen.
      backgroundColor: {
        teal: {
          500: 'rgb(var(--accent-solid) / <alpha-value>)',
          600: 'rgb(var(--accent-solid-hover) / <alpha-value>)',
        },
      },
      // Text only: the light emerald/red shades fail 4.5:1 as text on the light
      // theme, so text-emerald-400/500/600 and text-red-400/500/600 resolve to
      // theme-aware tokens from globals.css (emerald-700/red-700 on light,
      // emerald-400/red-400 on dark). Teal text keeps its scale shade originally
      // and uses the same text role once an appearance is chosen. The status
      // greens use the fixed --success-text role.
      textColor: {
        emerald: {
          400: 'rgb(var(--primary-text) / <alpha-value>)',
          500: 'rgb(var(--primary-text) / <alpha-value>)',
          600: 'rgb(var(--primary-text) / <alpha-value>)',
          700: 'rgb(var(--accent-text-700) / <alpha-value>)',
        },
        teal: {
          400: 'rgb(var(--accent-teal-text-400) / <alpha-value>)',
          500: 'rgb(var(--accent-teal-text-500) / <alpha-value>)',
          600: 'rgb(var(--accent-teal-text-600) / <alpha-value>)',
        },
        success: {
          400: 'rgb(var(--success-text) / <alpha-value>)',
          500: 'rgb(var(--success-text) / <alpha-value>)',
          600: 'rgb(var(--success-text) / <alpha-value>)',
        },
        red: {
          400: 'rgb(var(--danger-text) / <alpha-value>)',
          500: 'rgb(var(--danger-text) / <alpha-value>)',
          600: 'rgb(var(--danger-text) / <alpha-value>)',
        },
      },
      fontFamily: {
        // One variable per Inter subset file (app/fonts/inter-font.ts); the browser takes
        // each character from the first family whose range covers it.
        sans: [
          'var(--font-inter-latin-ext)',
          'var(--font-inter-cyrillic)',
          'var(--font-inter-cyrillic-ext)',
          'var(--font-inter-greek)',
          'var(--font-inter-greek-ext)',
          'var(--font-inter-vietnamese)',
          // Last: this variable also names the metric-adjusted Arial fallback, which
          // covers every character and must not come before another Inter subset.
          'var(--font-inter-latin)',
          'system-ui',
          'sans-serif',
        ],
      },
    },
  },
  plugins: [require('tailwindcss-animate')],
}
export default config
