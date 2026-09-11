import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

export interface Chunk {
  id: string;
  filePath: string;
  text: string;
  embedding: number[];
  mtimeMs: number;
}

const STORE_PATH = path.join(os.homedir(), '.kb-index.json');

let chunks: Chunk[] = [];
let loaded = false;

export async function loadStore(): Promise<void> {
  if (loaded) return;
  try {
    const raw = await fs.readFile(STORE_PATH, 'utf-8');
    chunks = JSON.parse(raw);
  } catch {
    chunks = []; // first run, no index file yet
  }
  loaded = true;
}

export async function saveStore(): Promise<void> {
  await fs.writeFile(STORE_PATH, JSON.stringify(chunks));
}

export function removeChunksForFile(filePath: string): void {
  chunks = chunks.filter((c) => c.filePath !== filePath);
}

export function addChunks(newChunks: Chunk[]): void {
  chunks.push(...newChunks);
}

export function allChunks(): Chunk[] {
  return chunks;
}

export function getFileMtime(filePath: string): number | undefined {
  return chunks.find((c) => c.filePath === filePath)?.mtimeMs;
}
