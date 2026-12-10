# Contacts map data

`countries.json`, `outlines.json` and `cities.json` are generated from Natural Earth, which is in the public domain
(<https://www.naturalearthdata.com/about/terms-of-use/>). This directory is therefore not covered by the repository
licence in `NOTICE`; the generator script is.

Source: `nvkelso/natural-earth-vector`, tag `v5.1.2`, commit `f1890d9f152c896d250a77557a5751a93d494776`.
Files read from `https://raw.githubusercontent.com/nvkelso/natural-earth-vector/f1890d9f152c896d250a77557a5751a93d494776/geojson/<file>`:

| File | SHA-256 |
|---|---|
| `ne_50m_admin_0_countries.geojson` | `3e458fc036ad0a66411f2c1e6cac49c5d7bfb81cb1123bc513b22511a2b7fdeb` |
| `ne_10m_admin_0_countries.geojson` | `239eec57ac17f100a11e2536cffc56752c318b50ae765b0918ff7aab4ce8f255` |
| `ne_10m_populated_places.geojson` | `9b8e3de09048ef00dfc70357dbb9fa324493f214b5e0ae4daf1aa79a8d10116b` |

Regenerate (the script refuses files whose digests differ):

```sh
node apps/web/scripts/build-contacts-map-data.mjs <directory holding the three files>
```

What the generator does:

- `outlines`: every 1:50m country outline except Antarctica, as rings of longitude/latitude in hundredths of a degree,
  each point stored as the difference from the previous one. Latitudes are clamped to 85° N/S, where Web Mercator ends.
- `countries`: one entry per valid `ISO_A2_EH` code in the 1:10m countries file, at its `LABEL_X`/`LABEL_Y`. A code
  the file repeats keeps its most populous record. Tests pin the result: France 2.6, 46.7 (not Clipperton);
  Kazakhstan 68.7, 49.1 (not Baikonur); Brazil −49.6, −12.1 (not Brazilian I.); Australia 134, −24.1 (not its
  dependencies). Codes that only appear in populated places (GF, GP, MQ, RE, SJ, YT) sit at their lowest-`SCALERANK`
  place, with their ISO alpha-3 codes (GUF, GLP, MTQ, REU, SJM, MYT) from a fixed table in the generator, since Natural
  Earth files them under FRA/NOR. `-99` records get no entry, though their outlines are still drawn. Antarctica keeps
  its 1:10m entry; its marker sits near the bottom of the map, below the drawn outlines.
- `cities`: every populated place with a valid `ISO_A2`, with `NAME`, `NAMEASCII`, `NAME_EN`, `NAME_DE`, `NAME_FR`,
  `NAME_ES` and `NAME_IT`, coordinates rounded to 0.1°.
