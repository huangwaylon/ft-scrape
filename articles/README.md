# FT article corpus

16226 articles, filed by publication date (UTC) as `YYYY/MM/DD/<id>.md`.

| Year | Articles |
|---|---|
| [2026](2026/) | 9780 |
| [2025](2025/) | 3937 |
| [2024](2024/) | 2286 |
| [2023](2023/) | 223 |

## Filtering

Every month has a `manifest.jsonl` (one JSON object per article): `id`, `date`, `published`, `title`,
`feed`, `sections`, `source`, `words`, `paragraphs`, `bytes`. The article file is `YYYY/MM/DD/<id>.md`.

- `sections`: which of the tracked sections (the site profile) the article belongs to. Listing articles
  have their section; sweep articles list every tracked section whose id appears on the page
  (may include sidebar links); `[]` = none; `null` = not recorded (older files).
- `source`: `listing` (section listing page), `sweep` (archive sitemaps), `poll` (RSS), `null` = older files.
- Article frontmatter also has `tags` (the topic/section ids tagged on the page), the stricter signal.

```sh
cat articles/*/*/manifest.jsonl | jq -c 'select(.sections != null and (.sections | index("markets")))'
```

```python
import glob, pandas as pd
df = pd.concat(pd.read_json(f, lines=True) for f in glob.glob('articles/*/*/manifest.jsonl'))
```
