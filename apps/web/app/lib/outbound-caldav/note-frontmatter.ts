/**
 * A YAML double-quoted scalar. Quotes, backslashes, control characters, line
 * separators and other characters YAML does not allow unescaped are escaped,
 * so any title reads back exactly (a lone surrogate, which no synced title can
 * hold, becomes U+FFFD).
 */
export function yamlQuote(value: string): string {
  let out = '"'
  for (const char of value) {
    const codePoint = char.codePointAt(0)!
    if (char === '"') out += '\\"'
    else if (char === '\\') out += '\\\\'
    else if (char === '\n') out += '\\n'
    else if (char === '\r') out += '\\r'
    else if (char === '\t') out += '\\t'
    else if (codePoint >= 0xd800 && codePoint <= 0xdfff) out += '\\ufffd'
    else if (
      codePoint < 0x20
      || (codePoint >= 0x7f && codePoint <= 0x9f)
      || codePoint === 0x2028
      || codePoint === 0x2029
      || codePoint === 0xfeff
      || codePoint === 0xfffe
      || codePoint === 0xffff
    ) {
      out += `\\u${codePoint.toString(16).padStart(4, '0')}`
    } else {
      out += char
    }
  }
  return `${out}"`
}

/**
 * The frontmatter block written before the body: the title and modification
 * time, from the two metadata fields SilentSuite writes (`name`, `mtime`).
 * Other fields other clients keep in the metadata are not exported. A missing
 * or unusable value is left out rather than guessed.
 */
export function noteFrontmatter(note: { title: string | null; mtime: number | null }): string {
  const lines = ['---']
  if (note.title !== null) lines.push(`title: ${yamlQuote(note.title)}`)
  if (note.mtime !== null) lines.push(`modified: ${new Date(note.mtime).toISOString()}`)
  lines.push('---', '')
  return lines.join('\n')
}
