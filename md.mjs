// md.mjs — render a fetched FT article record as a readable markdown file,
// the corpus layout (articles/YYYY/MM/DD/<uuid>.md) and its generated indexes.
//
// The markdown corpus is what gets committed to GitHub: frontmatter carries
// the metadata, the body is plain paragraphs, figures are hotlinked to
// imgs.ft.com (GitHub renders them via its image proxy).

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// JSON.stringify gives a safe YAML double-quoted scalar.
const yamlStr = (s) => JSON.stringify(String(s ?? ''));

export function articleToMarkdown(article, rss = {}) {
  const a = article ?? {};
  const fm = [
    '---',
    `title: ${yamlStr(a.title)}`,
    `url: ${yamlStr(a.url)}`,
    `published: ${yamlStr(a.published)}`,
    `modified: ${yamlStr(a.modified)}`,
    `feed: ${yamlStr(rss.feed)}`,
    `rss_title: ${yamlStr(rss.title)}`,
    `rss_pub_date: ${yamlStr(rss.pubDate)}`,
    `barrier: ${a.barrier === null || a.barrier === undefined ? 'null' : yamlStr(a.barrier)}`,
    `word_count: ${a.jsonld?.wordCount === null || a.jsonld?.wordCount === undefined ? 'null' : yamlStr(a.jsonld.wordCount)}`,
    `paragraphs: ${a.paragraphCount ?? 0}`,
    `fetched_at: ${yamlStr(a.fetchedAt)}`,
    // optional, for filtering later (JSON arrays are valid YAML flow sequences):
    // sections = which sections.txt sections list/tag it (may be empty for sweep articles),
    // concepts = FT concept ids on the page, source = listing | sweep | poll
    ...(rss.sections ? [`sections: ${JSON.stringify(rss.sections)}`] : []),
    ...(rss.concepts ? [`concepts: ${JSON.stringify(rss.concepts)}`] : []),
    ...(rss.source ? [`source: ${yamlStr(rss.source)}`] : []),
    '---',
  ];

  const lines = [...fm, '', `# ${a.title ?? '(untitled)'}`, ''];
  const facts = [];
  if (a.url) facts.push(`[ft.com](${a.url})`);
  if (a.published) facts.push(`Published ${a.published}`);
  if (a.jsonld?.wordCount) facts.push(`${a.jsonld.wordCount} words`);
  if (a.barrier) facts.push(`barrier: ${a.barrier}`);
  if (facts.length) lines.push(`*${facts.join(' · ')}*`, '');

  for (const m of a.media ?? []) {
    lines.push(`![${m.alt || 'image'}](${m.src})`);
    if (m.caption) lines.push(`*${m.caption}*`);
    lines.push('');
  }

  for (const p of String(a.body ?? '').split('\n\n')) {
    if (p.trim()) lines.push(p.trim(), '');
  }
  return lines.join('\n');
}

// ---------- corpus layout ----------
// articles/YYYY/MM/DD/<uuid>.md, filed by publication date (UTC). Year/month/day keeps
// every directory well under GitHub's 1,000-entry listing limit at ~220K articles.
// Generated alongside (see rebuildIndex): README.md at every level and
// articles/YYYY/MM/manifest.jsonl (one JSON line per article, for filtering).

// Publication-date directory for an article, relative to articles/: 'YYYY/MM/DD'.
export function pubDateDir(article, rss = {}, fallback = new Date()) {
  const d = article?.published || rss?.pubDate || '';
  // Always normalize through Date parsing so offset timestamps like
  // '2024-03-06T00:30:00+01:00' file under the UTC date, same as the RSS path.
  const iso = (!Number.isNaN(Date.parse(d)) ? new Date(d) : fallback).toISOString();
  return `${iso.slice(0, 4)}/${iso.slice(5, 7)}/${iso.slice(8, 10)}`;
}

const UUID_MD = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[^/]+)\.md$/;
const lsDirs = (dir, re) => { try { return readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory() && re.test(d.name)).map((d) => d.name).sort(); } catch { return []; } };

// Every article file under outDir: { id, date: 'YYYY-MM-DD', rel: 'YYYY/MM/DD/<id>.md', file }.
// Also yields legacy flat articles/YYYY-MM-DD/<id>.md files (until normalizeLayout runs).
export function* walkArticles(outDir) {
  for (const y of lsDirs(outDir, /^\d{4}$/)) for (const m of lsDirs(join(outDir, y), /^\d{2}$/)) for (const d of lsDirs(join(outDir, y, m), /^\d{2}$/)) {
    const dir = join(outDir, y, m, d);
    for (const f of readdirSync(dir).sort()) {
      if (f === 'README.md' || !f.endsWith('.md')) continue;
      yield { id: f.slice(0, -3), date: `${y}-${m}-${d}`, rel: `${y}/${m}/${d}/${f}`, file: join(dir, f) };
    }
  }
  for (const day of lsDirs(outDir, /^\d{4}-\d{2}-\d{2}$/)) {
    for (const f of readdirSync(join(outDir, day)).sort()) {
      if (!UUID_MD.test(f)) continue;
      yield { id: f.slice(0, -3), date: day, rel: `${day}/${f}`, file: join(outDir, day, f), legacy: true };
    }
  }
}

// Ids of every article listed in the per-month manifests (cheap: no article files needed).
export function corpusIds(outDir) {
  const ids = new Set();
  for (const y of lsDirs(outDir, /^\d{4}$/)) for (const m of lsDirs(join(outDir, y), /^\d{2}$/)) {
    const mf = join(outDir, y, m, 'manifest.jsonl');
    if (!existsSync(mf)) continue;
    for (const line of readFileSync(mf, 'utf8').split('\n')) { const id = line.match(/^\{"id":"([^"]+)"/)?.[1]; if (id) ids.add(id); }
  }
  return ids;
}

// Move legacy articles/YYYY-MM-DD/* into articles/YYYY/MM/DD/ and drop the old
// articles/index/ month pages. Idempotent; returns the number of files moved.
export function normalizeLayout(outDir) {
  let moved = 0;
  for (const day of lsDirs(outDir, /^\d{4}-\d{2}-\d{2}$/)) {
    const src = join(outDir, day);
    const dst = join(outDir, day.slice(0, 4), day.slice(5, 7), day.slice(8, 10));
    mkdirSync(dst, { recursive: true });
    for (const f of readdirSync(src)) {
      if (existsSync(join(dst, f))) unlinkSync(join(src, f)); // already migrated: the new-layout copy wins
      else renameSync(join(src, f), join(dst, f));
      moved++;
    }
    rmSync(src, { recursive: true, force: true });
  }
  rmSync(join(outDir, 'index'), { recursive: true, force: true });
  return moved;
}

// The frontmatter fields the indexes need (articleToMarkdown's format).
export function readMeta(text) {
  const fm = text.startsWith('---\n') ? text.slice(4, text.indexOf('\n---', 4)) : '';
  const get = (k) => { const m = fm.match(new RegExp(`^${k}: (.*)$`, 'm')); if (!m) return undefined; try { return JSON.parse(m[1]); } catch { return m[1]; } };
  const num = (v) => (v === null || v === undefined || v === '' || Number.isNaN(Number(v)) ? null : Number(v));
  return {
    title: String(get('title') ?? text.match(/^# (.+)$/m)?.[1] ?? ''),
    published: get('published') || null,
    feed: get('feed') || null,
    sections: Array.isArray(get('sections')) ? get('sections') : null,
    source: get('source') || null,
    words: num(get('word_count')),
    paragraphs: num(get('paragraphs')),
  };
}

const writeIfChanged = (file, content) => {
  try { if (readFileSync(file, 'utf8') === content) return false; } catch { /* new */ }
  writeFileSync(file, content);
  return true;
};
const mdTitle = (t) => String(t || '(untitled)').replace(/[\[\]\\]/g, '').replace(/\s+/g, ' ').trim();
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

// Rebuild every generated file from the article tree:
//   articles/README.md, articles/YYYY/README.md, articles/YYYY/MM/README.md,
//   articles/YYYY/MM/DD/README.md and articles/YYYY/MM/manifest.jsonl.
// Manifests double as the cache: an entry is reused while its file size matches,
// so only new/changed articles are read. Files are written only when changed.
// Returns the number of articles.
export function rebuildIndex(outDir) {
  if (!existsSync(outDir)) return 0;
  normalizeLayout(outDir);
  const cache = new Map();
  for (const y of lsDirs(outDir, /^\d{4}$/)) for (const m of lsDirs(join(outDir, y), /^\d{2}$/)) {
    const mf = join(outDir, y, m, 'manifest.jsonl');
    if (!existsSync(mf)) continue;
    for (const line of readFileSync(mf, 'utf8').split('\n')) { try { const e = JSON.parse(line); cache.set(`${e.date}/${e.id}`, e); } catch { /* blank */ } }
  }
  const byMonth = new Map(); // 'YYYY/MM' -> entries
  let total = 0;
  for (const it of walkArticles(outDir)) {
    const bytes = statSync(it.file).size;
    let e = cache.get(`${it.date}/${it.id}`);
    if (!e || e.bytes !== bytes) e = { id: it.id, date: it.date, ...readMeta(readFileSync(it.file, 'utf8')), bytes };
    const ym = `${it.date.slice(0, 4)}/${it.date.slice(5, 7)}`;
    (byMonth.get(ym) ?? byMonth.set(ym, []).get(ym)).push(e);
    total++;
  }
  const byYear = new Map();
  for (const [ym, items] of byMonth) {
    items.sort((a, b) => (a.date + (a.published ?? '') + a.id < b.date + (b.published ?? '') + b.id ? -1 : 1));
    const [y, m] = ym.split('/');
    const monthName = `${MONTHS[Number(m) - 1]} ${y}`;
    (byYear.get(y) ?? byYear.set(y, []).get(y)).push([m, items]);
    // manifest
    const keys = ['id', 'date', 'published', 'title', 'feed', 'sections', 'source', 'words', 'paragraphs', 'bytes'];
    writeIfChanged(join(outDir, y, m, 'manifest.jsonl'), items.map((e) => JSON.stringify(Object.fromEntries(keys.map((k) => [k, e[k] ?? null])))).join('\n') + '\n');
    // day pages
    const days = new Map();
    for (const e of items) (days.get(e.date) ?? days.set(e.date, []).get(e.date)).push(e);
    for (const [date, list] of days) {
      const lines = [`# ${date}`, '', `${list.length} articles · [${monthName}](../README.md)`, '',
        ...list.map((e) => `- [${mdTitle(e.title)}](${e.id}.md)${e.feed ? ` · *${e.feed}*` : ''}${e.sections?.length > 1 ? ` (${e.sections.slice(1).join(', ')})` : ''}`), ''];
      writeIfChanged(join(outDir, y, m, date.slice(8, 10), 'README.md'), lines.join('\n'));
    }
    // month page
    const sec = new Map();
    for (const e of items) for (const s of (e.sections?.length ? e.sections : ['(none)'])) sec.set(s, (sec.get(s) ?? 0) + 1);
    const src = new Map();
    for (const e of items) src.set(e.source ?? '(unknown)', (src.get(e.source ?? '(unknown)') ?? 0) + 1);
    const mlines = [`# ${monthName}`, '', `${items.length} articles · [${y}](../README.md) · [manifest.jsonl](manifest.jsonl)`, '',
      '| Day | Articles |', '|---|---|',
      ...[...days].reverse().map(([date, list]) => `| [${date}](${date.slice(8, 10)}/) | ${list.length} |`), '',
      '**By section** (an article can be in several): ' + [...sec].sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(' · '), '',
      '**By source**: ' + [...src].sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(' · '), ''];
    writeIfChanged(join(outDir, y, m, 'README.md'), mlines.join('\n'));
  }
  // year pages
  for (const [y, months] of byYear) {
    months.sort((a, b) => (a[0] < b[0] ? 1 : -1));
    const n = months.reduce((s, [, items]) => s + items.length, 0);
    const lines = [`# ${y}`, '', `${n} articles · [all years](../README.md)`, '', '| Month | Articles |', '|---|---|',
      ...months.map(([m, items]) => `| [${MONTHS[Number(m) - 1]}](${m}/) | ${items.length} |`), ''];
    writeIfChanged(join(outDir, y, 'README.md'), lines.join('\n'));
  }
  // drop generated files left in directories that no longer hold articles
  for (const y of lsDirs(outDir, /^\d{4}$/)) {
    for (const m of lsDirs(join(outDir, y), /^\d{2}$/)) {
      for (const d of lsDirs(join(outDir, y, m), /^\d{2}$/)) {
        const dir = join(outDir, y, m, d);
        if (!readdirSync(dir).some((f) => f !== 'README.md')) rmSync(dir, { recursive: true, force: true });
      }
      if (!byMonth.has(`${y}/${m}`)) rmSync(join(outDir, y, m), { recursive: true, force: true });
    }
    if (!byYear.has(y)) rmSync(join(outDir, y), { recursive: true, force: true });
  }
  // top page
  const years = [...byYear].sort((a, b) => (a[0] < b[0] ? 1 : -1));
  const top = ['# FT article corpus', '',
    `${total} articles, filed by publication date (UTC) as \`YYYY/MM/DD/<ft-content-uuid>.md\`.`, '',
    '| Year | Articles |', '|---|---|',
    ...years.map(([y, months]) => `| [${y}](${y}/) | ${months.reduce((s, [, items]) => s + items.length, 0)} |`), '',
    '## Filtering', '',
    'Every month has a `manifest.jsonl` (one JSON object per article): `id`, `date`, `published`, `title`,',
    '`feed`, `sections`, `source`, `words`, `paragraphs`, `bytes`. The article file is `YYYY/MM/DD/<id>.md`.', '',
    '- `sections`: which of the tracked sections (`sections.txt`) the article belongs to. Listing articles',
    '  have their section; sweep articles list every tracked section whose id appears on the page',
    '  (may include sidebar links); `[]` = none; `null` = not recorded (older files).',
    '- `source`: `listing` (section stream page), `sweep` (FT archive sitemaps), `poll` (RSS), `null` = older files.',
    '- Article frontmatter also has `concepts` (the FT concept ids tagged on the page), the stricter signal.', '',
    '```sh', "cat articles/*/*/manifest.jsonl | jq -c 'select(.sections != null and (.sections | index(\"markets\")))'", '```', '',
    '```python', 'import glob, pandas as pd',
    "df = pd.concat(pd.read_json(f, lines=True) for f in glob.glob('articles/*/*/manifest.jsonl'))", '```', ''];
  writeIfChanged(join(outDir, 'README.md'), top.join('\n'));
  return total;
}
