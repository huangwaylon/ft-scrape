// Site profile: everything specific to one site. The engine (lib/, scripts/) reads only
// this object; select a profile with SITE=<dir under sites/> (default: ft).
const ID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

export default {
  name: 'ft',
  title: 'FT article corpus',
  origin: 'https://www.ft.com',
  dataRoot: '', // corpus + state at the repo root (articles/, index/, state/)
  since: '2021-12-01', // backfill horizon

  // article identity: the id is the filename stem everywhere
  idRe: new RegExp(`^${ID}$`),
  articleUrlRe: new RegExp(`/content/(${ID})$`),
  articleUrl: (id) => `https://www.ft.com/content/${id}`,

  rss: {
    feeds: ['home', 'world', 'companies', 'technology', 'markets', 'opinion', 'lex'],
    url: (feed) => `https://www.ft.com/rss/${feed}`,
  },

  // monthly archive sitemaps, keyed by last-modified month, no section info
  sitemap: {
    index: 'https://www.ft.com/sitemaps/index.xml',
    archiveRe: /archive-(\d{4})-(\d{1,2})\.xml/g,
    archiveUrl: (y, m) => `https://www.ft.com/sitemaps/archive-${y}-${Number(m)}.xml`,
  },

  // paginated section listings (FT serves "Client error" past page 200)
  listing: {
    pageUrl: (section, page) => `https://www.ft.com/${section}${page > 1 ? `?page=${page}` : ''}`,
    item: 'li.o-teaser-collection__item, .stream-item, [data-trackable="stream"] li, .o-teaser',
    link: 'a.js-teaser-heading-link, a[data-trackable="heading-link"], .o-teaser__heading a',
    standfirst: '.o-teaser__standfirst',
    tag: '.o-teaser__tag',
    cappedTitleRe: /client error/i,
  },

  // full article bodies are served to Twitter's link-preview crawler arriving from twitter.com
  unlock: {
    userAgent: 'Twitterbot/1.0',
    headers: { Referer: 'https://twitter.com', Cookie: 'FTCookieConsentGDPR=true' },
  },

  extract: {
    body: ['[data-component="article-body"]', '.article-body', 'article .n-content-body', 'article'],
    minBodyChars: 400,
    noise: [
      /^published/i,
      /^recommended$/i,
      /^©\s?/,
      /Editor of the FT, selects (her|his) favourite stories/i,
      /^(Simply )?[Ss]ign up (to|for) /i,
      /^This article is an on-site version/i,
    ],
    barriers: [
      { name: 'register', on: 'body', re: /register to unlock this article/i },
      { name: 'subscribe', on: 'title', re: /subscribe to read/i },
    ],
    tagAttr: 'data-concept-id', // ids of the topics/sections a page is tagged with
    live: '[data-trackable="live-blog"], .live-blog, [class*="LiveBlog"]',
  },

  // lean tabs only load these hosts (plus no images/fonts/media)
  leanHosts: ['ft.com', 'ft.net', 'ftstatic.com', 'cloudflare.com'],

  // house-ad teasers in listings (deliberately narrow: real posts mention sales too)
  promoTitleRe: /^(black friday|cyber monday|summer|spring|winter|flash) sale\b|\bswag (shop|store)\b/i,

  // sections to index and backfill: [listing path, tag id]. The tag id is the listing page's
  // data-concept-id; the sweep records a section when its id appears in an article's HTML.
  // Order matters only for labelling: an article in several sections is filed under the first.
  sections: [
    ['alphaville', '89d15f70-640d-11e4-9803-0800200c9a66'],
    ['unhedged', 'db8de0a9-7c15-46c8-b0cc-3977c6bd5e8b'],
    ['markets', 'c91b1fad-1097-468b-be82-9a8ff717d54c'],
    ['equities', 'b7ea3c33-ea8c-432e-bb7e-e3bbc8fdc2bb'],
    ['lex', '2d3e16e0-61cb-4322-8aff-3b01c59f4daa'],
    ['ft-view', '0dd94bc1-6873-44d5-9ca4-7d4be69acb3c'],
    ['martin-wolf', '7c1e1e72-57ae-4461-862a-f8d24dd42e22'],
    ['gillian-tett', 'fb18b150-bd74-410c-b0f4-778f26b87d57'],
    ['technology', 'e58e66fe-7cc6-4382-b781-1161bae8b905'],
  ],
};
