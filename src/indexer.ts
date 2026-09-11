import fs from 'node:fs/promises';
import path from 'node:path';
import { embed } from './embeddings.js';
import { addChunks, removeChunksForFile, getFileMtime, saveStore, loadStore } from './store.js';
import type { Chunk } from './store.js';

const CHUNK_SIZE = 800; // characters, not tokens -- good enough for markdown notes
const CHUNK_OVERLAP = 100; // avoid losing context at chunk boundaries

function chunkText(text: string): string[] {
  const pieces: string[] = [];
  let start = 0;
  while (start < text.length) {
    const end = Math.min(start + CHUNK_SIZE, text.length);
    pieces.push(text.slice(start, end));
    start += CHUNK_SIZE - CHUNK_OVERLAP;
  }
  return pieces.length ? pieces : [text];
}

async function walk(dir: string): Promise<string[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      files.push(...(await walk(full)));
    } else if (entry.name.endsWith('.md') || entry.name.endsWith('.txt')) {
      files.push(full);
    }
  }
  return files;
}

export async function indexFile(filePath: string): Promise<void> {
  const stat = await fs.stat(filePath);
  const existingMtime = getFileMtime(filePath);
  if (existingMtime && existingMtime >= stat.mtimeMs) {
    return; // unchanged since last index -- skip re-embedding (this is the expensive step)
  }
  removeChunksForFile(filePath);
  const content = await fs.readFile(filePath, 'utf-8');
  const pieces = chunkText(content);
  const newChunks: Chunk[] = [];
  for (let i = 0; i < pieces.length; i++) {
    const embedding = await embed(pieces[i]);
    newChunks.push({
      id: `${filePath}#${i}`,
      filePath,
      text: pieces[i],
      embedding,
      mtimeMs: stat.mtimeMs,
    });
  }
  addChunks(newChunks);
}

export async function indexFolder(rootDir: string): Promise<number> {
  await loadStore();
  const files = await walk(rootDir);
  for (const file of files) {
    await indexFile(file);
  }
  await saveStore();
  return files.length;
}
