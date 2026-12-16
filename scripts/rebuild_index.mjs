#!/usr/bin/env node
// rebuild_index.mjs — regenerate the corpus READMEs + manifests from the article tree.
import { rebuildIndex } from '../lib/corpus.mjs';
import { dataDir, site } from '../lib/site.mjs';

console.log(`index: ${rebuildIndex(dataDir('articles'), { title: site.title })} articles`);
