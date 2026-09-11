import { embed, cosineSimilarity } from './embeddings.js';
import { allChunks, loadStore } from './store.js';

export interface SearchResult {
  filePath: string;
  text: string;
  score: number;
}

export async function searchNotes(query: string, limit = 5): Promise<SearchResult[]> {
  await loadStore();
  const queryEmbedding = await embed(query);
  const scored = allChunks().map((c) => ({
    filePath: c.filePath,
    text: c.text,
    score: cosineSimilarity(queryEmbedding, c.embedding),
  }));
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit);
}
