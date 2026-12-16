// Integration test for .github/scripts/commit-corpus.sh against real git repos:
// a bare "origin" and two clones racing to push. Run: node --test test/*.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HERE } from '../ft_lib.mjs';

const SCRIPT = join(HERE, '.github', 'scripts', 'commit-corpus.sh');
const git = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const commitCorpus = (cwd, msg, ...paths) =>
  execFileSync('bash', [SCRIPT, msg, ...paths], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const article = (title) => `---\ntitle: "${title}"\nfeed: "markets"\n---\n\n# ${title}\n\nBody.\n`;

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'ft-commit-'));
  const origin = join(root, 'origin.git');
  git(root, 'init', '-q', '--bare', '-b', 'main', origin);
  const seed = join(root, 'seed');
  git(root, 'clone', '-q', origin, seed);
  git(seed, 'config', 'user.name', 't'); git(seed, 'config', 'user.email', 't@t');
  copyFileSync(join(HERE, 'md.mjs'), join(seed, 'md.mjs'));
  mkdirSync(join(seed, 'articles', '2024', '01', '01'), { recursive: true });
  mkdirSync(join(seed, 'index'));
  writeFileSync(join(seed, 'articles', '2024', '01', '01', 'a.md'), article('A'));
  writeFileSync(join(seed, 'articles', 'latest.log'), '{"ranAt":"1"}\n');
  writeFileSync(join(seed, 'index', 'markets.jsonl'), '{"url":"u1"}\n');
  writeFileSync(join(seed, 'index', 'state.json'), '{"v":0}\n');
  execFileSync('node', ['--input-type=module', '-e', "import { rebuildIndex } from './md.mjs'; rebuildIndex('articles')"], { cwd: seed });
  git(seed, 'add', '-A'); git(seed, 'commit', '-q', '-m', 'seed'); git(seed, 'push', '-q', 'origin', 'main');
  const clone = (name) => { const d = join(root, name); git(root, 'clone', '-q', origin, d); return d; };
  return { root, origin, a: clone('a'), b: clone('b'), cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test('concurrent pushers: union-merges logs/jsonl, keeps every article, regenerates the index', () => {
  const { a, b, origin, root, cleanup } = setup();
  try {
    // A: new article + log line + index line, pushed first
    mkdirSync(join(a, 'articles', '2024', '01', '02'), { recursive: true });
    writeFileSync(join(a, 'articles', '2024', '01', '02', 'b.md'), article('B'));
    appendFileSync(join(a, 'articles', 'latest.log'), '{"ranAt":"2"}\n');
    appendFileSync(join(a, 'index', 'markets.jsonl'), '{"url":"u2"}\n');
    commitCorpus(a, 'a', 'articles', 'index');
    // B (stale checkout): different article, log line, index line; state.json changed only here
    mkdirSync(join(b, 'articles', '2024', '01', '03'), { recursive: true });
    writeFileSync(join(b, 'articles', '2024', '01', '03', 'c.md'), article('C'));
    appendFileSync(join(b, 'articles', 'latest.log'), '{"ranAt":"3"}');           // no trailing newline
    appendFileSync(join(b, 'index', 'markets.jsonl'), '{"url":"u3"}\n');
    writeFileSync(join(b, 'index', 'state.json'), '{"v":1}\n');
    const out = commitCorpus(b, 'b', 'articles', 'index');
    assert.match(out, /pushed: b/);

    const check = join(root, 'check');
    git(root, 'clone', '-q', origin, check);
    assert.equal(readFileSync(join(check, 'articles', 'latest.log'), 'utf8'), '{"ranAt":"1"}\n{"ranAt":"2"}\n{"ranAt":"3"}\n');
    assert.equal(readFileSync(join(check, 'index', 'markets.jsonl'), 'utf8'), '{"url":"u1"}\n{"url":"u2"}\n{"url":"u3"}\n');
    assert.equal(readFileSync(join(check, 'index', 'state.json'), 'utf8'), '{"v":1}\n');
    for (const p of ['2024/01/01/a.md', '2024/01/02/b.md', '2024/01/03/c.md']) assert.ok(existsSync(join(check, 'articles', p)), p);
    assert.match(readFileSync(join(check, 'articles', 'README.md'), 'utf8'), /3 articles/);
    assert.equal(git(check, 'status', '--porcelain'), '');
  } finally { cleanup(); }
});

test('modify/delete conflict on a generated file does not abort the script', () => {
  const { a, b, origin, root, cleanup } = setup();
  try {
    // A adds a January article (rewrites 2024/01's README + manifest); B, from a
    // stale checkout, removes January's only article, so its regen deletes those
    // generated files -> modify/delete conflict on rebase
    writeFileSync(join(a, 'articles', '2024', '01', '01', 'b.md'), article('B'));
    commitCorpus(a, 'a', 'articles');
    git(b, 'rm', '-q', 'articles/2024/01/01/a.md');
    execFileSync('node', ['--input-type=module', '-e', "import { rebuildIndex } from './md.mjs'; rebuildIndex('articles')"], { cwd: b });
    const out = commitCorpus(b, 'b', 'articles');
    assert.match(out, /pushed: b/);
    const check = join(root, 'check');
    git(root, 'clone', '-q', origin, check);
    assert.ok(!existsSync(join(check, 'articles', '2024', '01', '01', 'a.md')));
    assert.ok(existsSync(join(check, 'articles', '2024', '01', '01', 'b.md')));
    // the regen restores the generated files from the merged tree
    assert.match(readFileSync(join(check, 'articles', '2024', '01', '01', 'README.md'), 'utf8'), /\[B\]/);
    assert.match(readFileSync(join(check, 'articles', '2024', '01', 'manifest.jsonl'), 'utf8'), /"id":"b"/);
    assert.match(readFileSync(join(check, 'articles', 'README.md'), 'utf8'), /1 articles/);
  } finally { cleanup(); }
});

test('a change the index regen reverts leaves nothing to push and exits 0', () => {
  const { a, origin, root, cleanup } = setup();
  try {
    appendFileSync(join(a, 'articles', 'README.md'), 'hand edit\n');
    assert.match(commitCorpus(a, 'a', 'articles'), /nothing to push/);
    const check = join(root, 'check');
    git(root, 'clone', '-q', origin, check);
    assert.equal(git(check, 'log', '--format=%s'), 'seed');
  } finally { cleanup(); }
});

test('nothing staged: exits cleanly without committing', () => {
  const { a, cleanup } = setup();
  try {
    const before = git(a, 'rev-parse', 'HEAD');
    assert.match(commitCorpus(a, 'noop', 'articles'), /nothing to commit/);
    assert.equal(git(a, 'rev-parse', 'HEAD'), before);
  } finally { cleanup(); }
});

test('legacy flat articles/YYYY-MM-DD/ files from older code are moved into YYYY/MM/DD on commit', () => {
  const { a, origin, root, cleanup } = setup();
  try {
    mkdirSync(join(a, 'articles', '2024-01-04'), { recursive: true });
    writeFileSync(join(a, 'articles', '2024-01-04', 'd.md'), article('D'));
    commitCorpus(a, 'legacy', 'articles');
    const check = join(root, 'check2');
    git(root, 'clone', '-q', origin, check);
    assert.ok(existsSync(join(check, 'articles', '2024', '01', '04', 'd.md')));
    assert.ok(!existsSync(join(check, 'articles', '2024-01-04')));
    assert.match(readFileSync(join(check, 'articles', '2024', '01', 'manifest.jsonl'), 'utf8'), /"id":"d"/);
    assert.match(readFileSync(join(check, 'articles', 'README.md'), 'utf8'), /2 articles/);
  } finally { cleanup(); }
});
