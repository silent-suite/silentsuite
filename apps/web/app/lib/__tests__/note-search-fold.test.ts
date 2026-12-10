import { afterEach, describe, expect, it, vi } from 'vitest'
import { foldForSearch, noteMatchesFoldedQuery } from '../note-search-fold'

const char = (...codes: number[]) => String.fromCharCode(...codes)

function matches(text: string, query: string): boolean {
  return noteMatchesFoldedQuery({ title: '', content: text }, foldForSearch(query))
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('foldForSearch', () => {
  it('gives composed and decomposed accents the same form', () => {
    const composed = 'caf' + char(0xe9)
    const decomposed = 'cafe' + char(0x301)
    expect(composed).not.toBe(decomposed)
    expect(decomposed.normalize('NFC')).toBe(composed)
    expect(foldForSearch(composed)).toBe('cafe')
    expect(foldForSearch(decomposed)).toBe('cafe')
  })

  it('drops Latin, Greek and Cyrillic accents and folds case', () => {
    expect(foldForSearch('CITT' + char(0xc0))).toBe('citta')
    expect(foldForSearch('Na' + char(0xef) + 've')).toBe('naive')
    // Greek alpha with tonos.
    expect(foldForSearch(char(0x3ac))).toBe(char(0x3b1))
    // Cyrillic io folds to ie.
    expect(foldForSearch(char(0x401, 0x436))).toBe(char(0x435, 0x436))
  })

  it('maps letters that do not decompose to their plain spelling', () => {
    expect(foldForSearch('Stra' + char(0xdf) + 'e')).toBe('strasse')
    // Capital sharp s.
    expect(foldForSearch('STRA' + char(0x1e9e) + 'E')).toBe('strasse')
    expect(foldForSearch(char(0xd8) + 'rsted s' + char(0xf8) + 'ren')).toBe('orsted soren')
    expect(foldForSearch(char(0x141) + char(0xf3) + 'd' + char(0x17a))).toBe('lodz')
    expect(foldForSearch(char(0x110) + 'or' + char(0x111) + 'e')).toBe('dorde')
    expect(foldForSearch(char(0xc6) + 'ble c' + char(0x153) + 'ur')).toBe('aeble coeur')
  })

  it('folds Turkish dotted and dotless i to i without a locale', () => {
    // Capital I with dot above, and dotless i.
    expect(foldForSearch(char(0x130) + 'stanbul')).toBe('istanbul')
    expect(foldForSearch('I' + char(0x15f, 0x131) + 'k')).toBe('isik')
  })

  it('folds Greek final sigma to sigma, so an upper-case query matches mid-word', () => {
    const upper = char(0x39f, 0x394, 0x39f, 0x3a3) // capital omicron delta omicron sigma
    const word = char(0x3bf, 0x3b4, 0x3bf, 0x3c3, 0x3b7) // the same letters plus eta, lower case
    expect(matches(word, upper)).toBe(true)
    expect(foldForSearch(char(0x3c2))).toBe(char(0x3c3))
  })

  it('turns compatibility forms into plain letters', () => {
    // fi ligature and full-width ABC.
    expect(foldForSearch(char(0xfb01) + 'le')).toBe('file')
    expect(foldForSearch(char(0xff21, 0xff22, 0xff23))).toBe('abc')
  })

  it('keeps marks that change the letter in other scripts', () => {
    // Katakana ga is not ka; Devanagari ki is not ka.
    expect(foldForSearch(char(0x30ac))).not.toBe(foldForSearch(char(0x30ab)))
    expect(foldForSearch(char(0x915, 0x93f))).not.toBe(foldForSearch(char(0x915)))
    // Composed and decomposed ga still match each other.
    expect(foldForSearch(char(0x30ac))).toBe(foldForSearch(char(0x30ab, 0x3099)))
  })

  it('does not let a base letter match the start of a different letter', () => {
    // Katakana ka in ga; Hangul ga in gak; Arabic alef in alef with madda.
    expect(matches(char(0x30ac), char(0x30ab))).toBe(false)
    expect(matches(char(0xac01), char(0xac00))).toBe(false)
    expect(matches(char(0x622), char(0x627))).toBe(false)
    // Each letter still finds itself, composed or decomposed.
    expect(matches(char(0x30ab, 0x3099), char(0x30ac))).toBe(true)
    expect(matches(char(0x1100, 0x1161, 0x11a8), char(0xac01))).toBe(true)
  })

  it('returns an empty string for empty input', () => {
    expect(foldForSearch('')).toBe('')
  })

  it('folds long input', () => {
    const long = ('caf' + char(0xe9) + ' ').repeat(250_000)
    expect(foldForSearch(long)).toBe('cafe '.repeat(250_000))
  })
})

describe('noteMatchesFoldedQuery', () => {
  it('matches accents in either direction', () => {
    expect(matches('Caff' + char(0xe8) + ' in citt' + char(0xe0), 'citta')).toBe(true)
    expect(matches('cafe', 'Caf' + char(0xe9))).toBe(true)
    expect(matches('cafe' + char(0x301), 'caf' + char(0xe9))).toBe(true)
    expect(matches('cafe', 'tea')).toBe(false)
  })

  it('matches the title and the text', () => {
    const note = { title: 'Gr' + char(0xfc) + 'n', content: 'Stra' + char(0xdf) + 'e' }
    expect(noteMatchesFoldedQuery(note, foldForSearch('GRUN'))).toBe(true)
    expect(noteMatchesFoldedQuery(note, foldForSearch('strasse'))).toBe(true)
    expect(noteMatchesFoldedQuery(note, foldForSearch('rot'))).toBe(false)
  })

  it('matches every note for an empty query', () => {
    expect(noteMatchesFoldedQuery({ title: 'a', content: 'b' }, '')).toBe(true)
  })

  it('folds a note once, not on every query', () => {
    const normalize = vi.spyOn(String.prototype, 'normalize')
    const note = { title: 'Alpha', content: 'Beta' }
    noteMatchesFoldedQuery(note, 'a')
    noteMatchesFoldedQuery(note, 'al')
    noteMatchesFoldedQuery(note, 'alp')
    // Title and text, folded once each (NFKD and NFC).
    expect(normalize).toHaveBeenCalledTimes(4)
  })

  it('folds again when a note changes', () => {
    const note = { title: 'Alpha', content: 'old text' }
    expect(noteMatchesFoldedQuery(note, 'new')).toBe(false)
    note.content = 'new text'
    expect(noteMatchesFoldedQuery(note, 'new')).toBe(true)
  })
})
