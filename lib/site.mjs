// site.mjs — load the active site profile (SITE env var, default 'ft') from sites/<name>/site.mjs.
import { join } from 'node:path';
import { HERE } from './util.mjs';

const NAME = process.env.SITE || 'ft';
if (!/^[a-z0-9-]+$/.test(NAME)) throw new Error(`bad SITE ${NAME}`);
export const site = (await import(`../sites/${NAME}/site.mjs`)).default;

export const dataDir = (...p) => join(HERE, site.dataRoot ?? '', ...p);
export const slugOf = (url) => String(url ?? '').split(/[?#]/)[0].match(site.articleUrlRe)?.[1] ?? null;
export const sectionTable = () => site.sections.map(([name, id]) => ({ name, id }));
// An explicit comma list, or 'all'/empty = every section in the profile.
export const resolveSections = (arg) => (arg && arg !== 'all'
  ? arg.split(',').map((x) => x.trim()).filter(Boolean)
  : sectionTable().map((r) => r.name));
