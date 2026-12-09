# Web release notes

Update `current.json` in the same change that bumps `DISPLAY_VERSION` in
`app/lib/constants.ts`. Use the version from the release tag without its leading
`v`. The web app bundles this file and links to the full release on GitHub.

For each of `en`, `it` and `de`, write three to five short `changes` bullets in
plain language about what people can do in the web app. Leave Android, Bridge,
self-hosting and build changes in the full release notes. Under `experimental`,
give each opt-in feature a short `text` and an `href` to its control on
`/settings/experimental`. Use an empty array when there are no new experiments.
