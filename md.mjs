// md.mjs — render a fetched FT article record as a readable markdown file,
// and rebuild the corpus index (articles/README.md).
//
// The markdown corpus is what gets committed to GitHub: frontmatter carries
// the metadata, the body is plain paragraphs, figures are hotlinked to
// imgs.ft.com (GitHub renders them via its image proxy).

import { mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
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

// Publication-date directory for an article: articles/<YYYY-MM-DD>/.
export function pubDateDir(article, rss = {}, fallback = new Date()) {
  const d = article?.published || rss?.pubDate || '';
  // Always normalize through Date parsing so offset timestamps like
  // '2024-03-06T00:30:00+01:00' file under the UTC date, same as the RSS path.
  return !Number.isNaN(Date.parse(d)) ? new Date(d).toISOString().slice(0, 10)
    : fallback.toISOString().slice(0, 10);
}

// Rebuild the corpus index:
//   articles/README.md          months, newest first, with counts
//   articles/index/YYYY-MM.md   that month's articles by day: title, section
// (one flat list of a 5-year archive is too big for GitHub to render)
export function rebuildIndex(outDir) {
  let dates = [];
  try {
    dates = readdirSync(outDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && /^\d{4}-\d{2}-\d{2}$/.test(d.name))
      .map((d) => d.name).sort().reverse();
  } catch {
    return 0;
  }
  const months = new Map(); // YYYY-MM -> [{date, line}]
  let total = 0;
  for (const date of dates) {
    const dir = join(outDir, date);
    for (const f of readdirSync(dir).filter((f) => f.endsWith('.md')).sort()) {
      const text = readFileSync(join(dir, f), 'utf8');
      const title = (text.match(/^# (.+)$/m)?.[1] ?? f).replace(/[\[\]\\]/g, '');
      const feed = text.match(/^feed: "(.*)"$/m)?.[1] ?? '';
      const m = date.slice(0, 7);
      if (!months.has(m)) months.set(m, []);
      months.get(m).push({ date, line: `- [${title}](../${date}/${f})${feed ? ` · *${feed}*` : ''}` });
      total++;
    }
  }
  const idxDir = join(outDir, 'index');
  mkdirSync(idxDir, { recursive: true });
  const keep = new Set();
  for (const [m, items] of months) {
    const out = [`# ${m}`, '', `${items.length} articles · [all months](../README.md)`, ''];
    let day = '';
    for (const it of items) {
      if (it.date !== day) { day = it.date; out.push('', `## ${day}`, ''); }
      out.push(it.line);
    }
    writeFileSync(join(idxDir, `${m}.md`), out.join('\n') + '\n');
    keep.add(`${m}.md`);
  }
  for (const f of readdirSync(idxDir)) if (!keep.has(f)) unlinkSync(join(idxDir, f));
  const lines = ['# FT article corpus', '', `${total} articles across ${months.size} months, newest first.`, '',
    '| Month | Articles |', '|---|---|',
    ...[...months].map(([m, items]) => `| [${m}](index/${m}.md) | ${items.length} |`), ''];
  writeFileSync(join(outDir, 'README.md'), lines.join('\n'));
  return total;
}
