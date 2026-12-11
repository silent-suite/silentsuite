# Notes Markdown Profile

What a note body may contain and how every SilentSuite client shows it. The web preview follows this profile. It uses `remark-gfm` with its literal autolinks and footnotes turned off, and shows task list checkboxes read-only. The Android reading view, which has no Markdown rendering yet, will follow it in its own change and run the same test vectors. This is version 1.

A note body is untrusted input. It can come from another member of a shared notebook or from another app. The profile therefore decides what is shown, and everything it does not list is shown as plain text or not at all.

## How a note is stored

- The item content is the note's Markdown as UTF-8 text. The title and the dates are in the item metadata.
- A client keeps every metadata field it does not know, on every write. Other Etebase notes clients write their own fields.
- The collection type is [`etebase.md.note`](https://docs.etebase.com/type-specs/notes), the same one EteSync Notes uses.

## Syntax

[CommonMark 0.31](https://spec.commonmark.org/0.31.2/) plus three GitHub Flavored Markdown extensions:

- tables
- task list items (`- [ ]` and `- [x]`)
- strikethrough (`~~text~~`, and `~text~`)

Nothing else: no footnotes, no math, no wiki links, no definition lists, no HTML.

## Links

A link is live only when its target starts with `http://`, `https://` or `mailto:`. The comparison ignores case and is made on the target as the Markdown parser hands it over, after it has decoded entities and backslash escapes (on the web, react-markdown has also percent-encoded the characters that cannot appear in a URL by then, which does not change the result for this check). Percent escapes are not decoded: `https%3A//example.com` is a relative URL to a browser, so it is not live. The two slashes are required: a browser resolves `https:settings` and `https:/settings` against the address of the page, so they would be links back into the app.

Everything else is shown as the link text, with no link: other schemes (`javascript:`, `data:`, `vbscript:`, `file:`, `intent:`, `content:`, `irc:`, `xmpp:` and the rest), `https:` with no `//`, relative paths, `//host/path`, `#fragments`, and empty or missing targets. This holds for inline links, reference links and `<...>` autolinks alike. A live link opens in a new tab or the system handler, never inside the app.

The profile does not rewrite a target: `HTTPS://Example.com/Path` keeps its case. A client may still percent-encode characters that cannot appear in a URL (the web does: a space becomes `%20` and a non-ASCII letter becomes `%XX` escapes), so the vectors use only targets that need no encoding.

Links between notes come after 1.0 and will need their own rule.

## Images

Never loaded and never an image element. Where an image stands, a placeholder shows its alt text. The URL is not shown and is never requested, so a note cannot tell a remote host that it was opened.

## Raw HTML

Shown as literal text, in blocks and inline, including comments. It is never parsed into elements. Markdown inside a raw HTML block stays literal too (`<div>**x**</div>` shows the asterisks).

## Line breaks

CommonMark rules. A single newline is a soft break and is shown as a space. Two trailing spaces or a trailing backslash make a hard break. Many notes apps turn every newline into a break, so this is the choice most likely to surprise someone; it is kept so that both clients and other Etebase clients agree. Not checked: what other Etebase notes clients do with a single newline.

## Frontmatter

Not interpreted in 1.0. A leading `---` block is ordinary Markdown: a thematic break, then text. The export writes frontmatter into files only, never into a note body. Tags in frontmatter may come later and would then hide the block.

## Limits

- **Size:** the profile sets no limit. Each client should keep a 1 MB body from blocking input, and its pull request records the time it takes. The web's bound is described in [How the web client keeps to these limits](#how-the-web-client-keeps-to-these-limits).
- **Nesting:** up to 100 levels must render as Markdown. Past 100 on any line, a client may show the body as plain text, or degrade in another way, but it must not crash and the text must stay visible.
  - A line's level is its container markers (`>`, or a bullet or number followed by a space or tab) plus half the whitespace on the line that is not a marker's single separator, with a tab counted as four columns and a leading U+FEFF skipped.
  - So `- - - ...`, a list indented deeper on every line, and whitespace after a `>` all count.
- **Table cells:** up to 10,000 cells over all the tables in a note must render as Markdown. Over 10,000 a client may show the whole body as plain text, or degrade in another way, but it must not crash and the text must stay visible.
  - A table has its delimiter row's number of columns in every row, and every line after the delimiter row up to a blank line or another block is a row, so its cells are columns times rows while the note grows only with their sum.
  - The count uses the padded width, not the cells written, and includes the header row.
  - 10,000 cells is 100 rows of 100 columns or 500 rows of 20.
- **Characters:** U+0000 never reaches the output (CommonMark replaces it with U+FFFD). Lone surrogates must not crash a client.

### How the web client keeps to these limits

The web bounds the parser's cost with a worker, a time budget and two structural guards (nesting and table cells). Each behavior below is separate.

- **Worker first.** A worker parses the body first, with the same plugins and link rule as the page (`note-markdown-probe.ts`, `note-markdown-profile.ts`). The page formats the body only if the worker answers within 250 ms with a tree of at most 20,000 React elements.
- **When the 250 ms counts.** It counts from the moment the worker is asked, after the worker has loaded. Loading has its own 5 second limit.
- **What the budget allows.** In a Chromium run of the built app, the worker parsed 50 KB of dense mixed Markdown in 126 to 195 ms and 100 KB in 258 to 391 ms, so the budget allows something between 50 and 100 KB of such text on that machine.
- **Plain text fallback.** A slower or larger body, a parse that throws, and a browser or policy that does not allow the worker all show the body as plain text, with a one-line notice above it.
- **Format anyway.** When the body was too slow or too large, or no working worker was available (the browser or a policy does not allow one, or it failed to load), the notice has a Format anyway button. 
  - It parses that body on the page, with a line saying the tab may stop responding while it does.
  - A body whose worker parse threw gets no button.
- **Guards on a forced parse.** The forced parse keeps every structural guard: the nesting guard runs first, the cell budget runs in the plugin, and a parse that throws shows plain text. After that the button is not offered again for that body.
- **A body built to be slow.** Format anyway on such a body, for example the nested images or runs of asterisks in the table below, holds the main thread for as long as that parse takes, since only the reader's choice stands between it and the page.
- **A body that passes.** It is parsed once more on the page, so it can still hold the main thread for that parse and for React drawing the elements.
- **A busy processor.** The budget is wall-clock time on the same device, so a machine whose processor is busy with other work can still send a body that is normal for it to plain text. Format anyway is the way out.
- **Opening Preview again** tries again, except for the last body whose forced parse failed, which stays plain text and is not parsed again.
- **What the web keeps in memory.**
  - The last body that passed.
  - The choice to format anyway, for the last body chosen.
  - The last body whose forced parse failed.
  - All three are decrypted text, held in memory only. They are dropped at sign-out and at any account change, and an answer or a choice that comes after one is not kept at all.
  - Any other body is timed each time it opens.
- **Nesting guard.** The web shows the whole body as plain text, with the one-line notice and no Format anyway button, when a line measures over 100, and also when the parser throws.
- **Inline nesting.** The nesting guard does not see nesting of inline constructs (nested images, runs of asterisks), which costs more still. The worker ends such a parse at its time budget, long before the parser overflows its stack, so the page shows plain text without parsing the body itself.
- **The nesting measure** is made without parsing, so it can show plain text for a body the parser would render. Measured with the web's own function, these go plain (none is a realistic note):
  - bullet lists indented 4 columns per level, at 51 levels
  - ordered lists indented 3 columns per level, at 68 levels
  - a spaced rule such as `- - - ...` of 102 or more dashes
  - any line of 202 or more spaces (or 51 tabs) anywhere in the note, a blank line or a line of code included
- **Table cells.** The web counts on the parsed tree before it builds any cell, in the plugin that both the worker and the page run (`remarkNotesProfile`).
  - The worker answers `ok: false` and the page shows the body as plain text, with the one-line notice and no Format anyway button.
  - If the worker ran out of time first and the reader chooses Format anyway, the page's own parse stops at the same count and shows plain text.

### Parser cost without these limits

The parser's time grows faster than linearly with the number of list items and with the nesting depth, so a smaller body can be worse than a large mixed one. That is the parser's cost, not the profile's. The times are from Node unless the row says otherwise.

| Input | Time |
|---|---|
| 1 MB of dense mixed Markdown, on the browser's main thread | 2.4 to 6 s |
| A flat list of 20,000 items (78 KB) | 2.7 to 3.3 s |
| A flat list of 40,000 items (156 KB) | 10.4 s |
| 500 lines that each open 100 nested bullets (101 KB) | 6.3 s |
| 1,000 such lines (202 KB) | 34.9 s |
| 10,000 nesting markers on one line (20 KB) | 15 s |
| 20,000 nesting markers on one line | 92 s |
| 2,000 nested images `![![...` (12 KB) | 2.6 s |
| 4,000 nested images (24 KB) | 12.3 s |
| 16,000 asterisks on each side of one letter (32 KB) | 10 to 36 s in two runs, then a stack overflow |
| 59 KB of `a~ ` with `remark-gfm` (Node 22, parse only) | 2.2 to 2.6 s |
| 59 KB of `a* ` without `remark-gfm` (Node 22, parse only) | 1.7 to 2.0 s |
| A table of 500 columns and 2,000 one-character lines (6 KB), about 1,000,000 cells (Node 22, server render, plain `remark-gfm`) | 5.7 to 5.9 s, and it did not throw |
| Tables at the 10,000-cell limit, eight shapes, five runs each (Node 22, server render); one column of 10,000 rows was the slowest | 0.17 to 0.58 s |

The parser overflows its stack at a few thousand levels of nesting. With `remark-gfm` on, mixed notes parse about 10 to 20 percent slower in Node, and runs of `~` cost about what runs of `*` already did.

## Decisions made for 1.0

Each can be reopened with the maintainer.

1. **Bare URLs are not links.** `https://example.com` and `www.example.com` written in plain text stay text. GFM's literal autolinks are outside the three extensions above. `<https://example.com>` is a CommonMark autolink and follows the link rule. Bare-URL linking can come later on both clients together.
2. **Line breaks follow CommonMark** (above).
3. **Frontmatter is not interpreted** (above).

## Known limits

- **Deceptive link text:** text such as `https://bank.example` can point somewhere else, and the profile does not compare text with target. Whether a client asks before opening a link is not part of the profile. The web opens it in a new tab at once, and the browser shows the real address only on hover.
- **Mail links:** a `mailto:` target is kept as written, query string included (`?body=`, `?attach=`). What a mail client does with the query is its own rule, and the profile does not strip it.
- **Bidirectional controls:** the profile does not change text, so a right-to-left override (U+202E) in link text is kept. The vector `link-text-with-right-to-left-override` pins this, so changing it is a profile change.

## Shared test vectors

[`contracts/notes-markdown/v1-vectors.json`](https://github.com/silentsuite-io/silentsuite/blob/main/contracts/notes-markdown/v1-vectors.json) holds the cases. A client's tests read the file in place, as Android's Birthdays test does with `contracts/birthday-calendar/v1-vectors.json`. The file has `"contract": "silentsuite.notes.markdown"` and `"version": 1`; each reader checks both. The web test exists now; Android's comes with its reading view.

Each case has:

| Field | Meaning |
|---|---|
| `id` | A unique name, lower case with hyphens. |
| `since` | `commonmark` or `gfm`. A client that has not added the GFM extensions yet skips the `gfm` cases by name. |
| `markdown` | The note body, exact. Characters that are hard to see (controls, bidi overrides, lone surrogates) are written as escapes (`\u` and `\t`), so the file holds the exact code units. |
| `expect` | What the client's own result must show (below). |
| `note` | Optional. Why the case exists. |

`expect` is compared with a small extractor each client writes from its own output: the DOM on the web, the block model on Android before any view is built. The vectors name no markup, so neither client's tests depend on the other's.

| Field | Meaning |
|---|---|
| `blocks` | The top-level blocks in order: `heading:1` to `heading:6`, `paragraph`, `list:bullet`, `list:ordered`, `list:task`, `table:RxC` (the header row counts in R), `code`, `quote`, `rule`, and `html` for a raw HTML block shown as literal text. Omitted when a client may degrade. |
| `links` | Every live link, in order, as `{text, href}`. The text is the visible text without image placeholders. A case with `[]` proves that nothing became live. |
| `images` | The alt text of each image placeholder, in order (`""` for none). Its length is the number of images. No image URL may appear anywhere in the output. |
| `text` | Substrings that must appear in the visible text. |
| `textAbsent` | Substrings that must not appear in the visible text. |
| `absent` | Substrings that must not appear in any link target, image URL or attribute the renderer produces. They may still appear as visible text. |
| `inline` | The `em`, `strong`, `code` and `del` spans in document order (an outer span before the span inside it), as `{kind, text}`. |
| `hardBreaks` | The number of hard line breaks. |
| `tasks` | `checked` or `unchecked` for each task item, in document order. |

A client also holds every case to these rules without listing them: no element that can load a resource or run script, no event or style attribute, and every live link opens in a new tab with `rel="noopener noreferrer"`.

## Changing the profile

A change to what is shown is a change to this page and to the vectors in the same pull request, and bumps `version` only when an existing case changes meaning. Adding a case does not.

The Android workflow runs on `android/**`, not on `contracts/**`. No Android test reads these vectors yet, so a change to them alone misses nothing today. The Android reading-view change adds that reader, and adds `contracts/notes-markdown/**` to the workflow's path filters in the same pull request.

## Format changes

No note carries a format marker today, and neither client reads one. Both read a note's Markdown and its `type`, `name` and `mtime`. They keep the metadata fields they do not know when they save or move a note, but a copy they make after a conflict gets only `name` and `mtime`. These rules change nothing a client does now; they bind the first change that needs a marker.

A format change is a change to what a note stores that a client without it could lose or break by saving the note, such as a metadata field whose value must match the body (a list of the files a note uses, for example). A change only to how a body is shown is a profile change (above) and needs no marker. Neither the profile's version at the top of this page nor the `version` field of the vectors file is a note's format.

The marker will be a number in the item metadata. A note without it is in the format this page describes. The marker is not the item `type`: the Etebase notes spec tells clients to skip items that have a type, and both clients do, so such a note would disappear from every current client instead of opening read-only.

1. **Upgrades never rewrite notes.**
   - A client that learns a new format converts no existing note, not when the app updates, syncs or opens one.
   - A save raises a note's marker only when the note now holds something its current format cannot, so a note that uses nothing new stays editable in every client.
   - A copy made from a note, such as a conflict copy, carries that note's marker and every field its format ties to the text.
2. **A newer marker opens the note read-only.**
   - A client that meets a marker newer than it knows, or one it cannot read, shows the note under this profile, says that the note uses a newer format than this version of the app reads, and never saves or moves it.
   - Clients older than the marker cannot follow this rule: they edit such a note as if it had none and keep the marker, but a conflict copy they make of it has no marker.
   - So the code that reads the marker and opens such a note read-only is in a release of every SilentSuite client before any client writes a marker, and the proposal (rule 3) says what an older client's edit and conflict copy do to a note in the new format.
3. **Format changes go to etebase-docs first.** Each one starts as a pull request to the [Etebase notes type spec](https://github.com/etesync/etebase-docs/blob/master/docs/type-specs/notes.md), so EteSync Notes and other Etebase clients can learn it. No SilentSuite client writes a new format before that proposal is open, and the SilentSuite pull request links it.

The first format change brings that reader to both clients, with a shared test vector: a note with a newer marker, which each client must open read-only.
