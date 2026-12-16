# FT article corpus

9582 articles, filed by publication date (UTC) as `YYYY/MM/DD/<ft-content-uuid>.md`.

| Year | Articles |
|---|---|
| [2026](2026/) | 8256 |
| [2025](2025/) | 1270 |
| [2024](2024/) | 56 |

## Filtering

Every month has a `manifest.jsonl` (one JSON object per article): `id`, `date`, `published`, `title`,
`feed`, `sections`, `source`, `words`, `paragraphs`, `bytes`. The article file is `YYYY/MM/DD/<id>.md`.

- `sections`: which of the tracked sections (`sections.txt`) the article belongs to. Listing articles
  have their section; sweep articles list every tracked section whose id appears on the page
  (may include sidebar links); `[]` = none; `null` = not recorded (older files).
- `source`: `listing` (section stream page), `sweep` (FT archive sitemaps), `poll` (RSS), `null` = older files.
- Article frontmatter also has `concepts` (the FT concept ids tagged on the page), the stricter signal.

```sh
cat articles/*/*/manifest.jsonl | jq -c 'select(.sections != null and (.sections | index("markets")))'
```

```python
import glob, pandas as pd
df = pd.concat(pd.read_json(f, lines=True) for f in glob.glob('articles/*/*/manifest.jsonl'))
```
