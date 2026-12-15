// md.mjs — render a fetched FT article record as a readable markdown file,
// and rebuild the corpus index (articles/README.md).
//
// The markdown corpus is what gets committed to GitHub: frontmatter carries
// the metadata, the body is plain paragraphs, figures are hotlinked to
// imgs.ft.com (GitHub renders them via its image proxy).

import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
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
    `word_count: ${a.jsonld?.wordCount ?? 'null'}`,
    `paragraphs: ${a.paragraphCount ?? 0}`,
    `fetched_at: ${yamlStr(a.fetchedAt)}`,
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

// Rebuild articles/README.md: newest-first index of every .md in date dirs.
export function rebuildIndex(outDir) {
  const entries = [];
  let dates = [];
  try {
    dates = readdirSync(outDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && /^\d{4}-\d{2}-\d{2}$/.test(d.name))
      .map((d) => d.name)
      .sort()
      .reverse();
  } catch {
    return;
  }
  for (const date of dates) {
    const dir = join(outDir, date);
    for (const f of readdirSync(dir).filter((f) => f.endsWith('.md')).sort()) {
      const text = readFileSync(join(dir, f), 'utf8');
      const title = text.match(/^# (.+)$/m)?.[1] ?? f;
      const feed = text.match(/^feed: "(.*)"$/m)?.[1] ?? '';
      entries.push(`- [${title}](${date}/${f}) — ${date}${feed ? ` · ${feed}` : ''}`);
    }
  }
  writeFileSync(
    join(outDir, 'README.md'),
    ['# FT article corpus', '', `${entries.length} articles, newest first.`, '', ...entries, ''].join('\n'),
  );
  return entries.length;
}
