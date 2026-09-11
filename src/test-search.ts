import path from 'node:path';
import { indexFolder } from './indexer.js';
import { searchNotes } from './search.js';

const dir = path.join(process.cwd(), 'sample-notes');
const count = await indexFolder(dir);
console.log(`Indexed ${count} files from ${dir}`);

const results = await searchNotes('why is MCP useful', 2);
for (const r of results) {
  console.log(`\n--- ${r.filePath} (score ${r.score.toFixed(3)}) ---`);
  console.log(r.text.trim());
}
