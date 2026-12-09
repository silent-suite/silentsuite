/**
 * Folds text for Notes search so a query matches whatever accents and Unicode
 * normalization form the note or the query was typed in. The same fold runs on
 * the note and on the query:
 *
 * 1. NFKD: composed and decomposed accents become the same base letter plus
 *    marks, and compatibility forms (ligatures, full-width letters) become
 *    their plain letters.
 * 2. toLowerCase(): the Unicode default case mapping, which does not depend on
 *    the browser's locale.
 * 3. Drop the combining diacritical marks (U+0300 to U+036F), the accents of
 *    Latin, Greek and Cyrillic. Marks of other scripts (Indic vowel signs,
 *    Hebrew and Arabic points, Japanese voicing marks) are kept, because there
 *    they change the letter.
 * 4. Map the letters that have no decomposition to their usual plain spelling:
 *    sharp s to "ss", ae and oe ligatures to "ae" and "oe", slashed o to "o",
 *    stroked l and d to "l" and "d", dotless i to "i", Greek final sigma to
 *    sigma.
 * 5. NFC: put back together what step 1 split and step 3 kept, such as Korean
 *    syllables and Japanese voiced kana, so a query that ends on a bare base
 *    letter does not match the start of a different letter.
 *
 * The folded text is kept per note object, so a note is folded once after it
 * changes and each keystroke in the search box costs only the substring scan.
 */

const COMBINING_DIACRITICS = new RegExp(`[${String.fromCharCode(0x300)}-${String.fromCharCode(0x36f)}]`, 'g')

const LETTER_FOLDS = new Map<string, string>([
  [String.fromCharCode(0xdf), 'ss'], // sharp s
  [String.fromCharCode(0xe6), 'ae'], // ae ligature
  [String.fromCharCode(0x153), 'oe'], // oe ligature
  [String.fromCharCode(0xf8), 'o'], // o with stroke
  [String.fromCharCode(0x142), 'l'], // l with stroke
  [String.fromCharCode(0x111), 'd'], // d with stroke
  [String.fromCharCode(0x131), 'i'], // dotless i
  [String.fromCharCode(0x3c2), String.fromCharCode(0x3c3)], // final sigma to sigma
])

const FOLDED_LETTERS = new RegExp(`[${[...LETTER_FOLDS.keys()].join('')}]`, 'g')

export function foldForSearch(text: string): string {
  if (!text) return ''
  return text
    .normalize('NFKD')
    .toLowerCase()
    .replace(COMBINING_DIACRITICS, '')
    .replace(FOLDED_LETTERS, (letter) => LETTER_FOLDS.get(letter) ?? letter)
    .normalize('NFC')
}

interface SearchableNote {
  title: string
  content: string
}

interface FoldedNote {
  title: string
  content: string
  foldedTitle: string
  foldedContent: string
}

// Keyed by the note object, so the folded text goes away with the note. The
// store replaces a note object when it changes; the source check also covers a
// note whose fields change in place.
const foldedNotes = new WeakMap<SearchableNote, FoldedNote>()

function foldedNote(note: SearchableNote): FoldedNote {
  const cached = foldedNotes.get(note)
  if (cached && cached.title === note.title && cached.content === note.content) return cached
  const folded = {
    title: note.title,
    content: note.content,
    foldedTitle: foldForSearch(note.title),
    foldedContent: foldForSearch(note.content),
  }
  foldedNotes.set(note, folded)
  return folded
}

/** True when the note's title or text contains the query, both folded. Pass the query through foldForSearch first. */
export function noteMatchesFoldedQuery(note: SearchableNote, foldedQuery: string): boolean {
  if (!foldedQuery) return true
  const folded = foldedNote(note)
  return folded.foldedTitle.includes(foldedQuery) || folded.foldedContent.includes(foldedQuery)
}
