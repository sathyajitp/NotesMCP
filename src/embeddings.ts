import { pipeline, type FeatureExtractionPipeline } from '@xenova/transformers';

let embedder: FeatureExtractionPipeline | null = null;

// Loads a ~90MB model on first use, then caches it in memory for the life
// of the process. All-MiniLM-L6-v2 is small, fast, and good enough for
// personal-notes-scale search (thousands of chunks, not millions).
async function getEmbedder(): Promise<FeatureExtractionPipeline> {
  if (!embedder) {
    embedder = await pipeline('feature-extraction', 'Xenova/all-MiniLM-L6-v2');
  }
  return embedder;
}

export async function embed(text: string): Promise<number[]> {
  const model = await getEmbedder();
  // mean-pool the token embeddings into one vector, normalize so that
  // cosine similarity reduces to a plain dot product later.
  const output = await model(text, { pooling: 'mean', normalize: true });
  return Array.from(output.data as Float32Array);
}

export function cosineSimilarity(a: number[], b: number[]): number {
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += a[i] * b[i];
  return dot; // safe because embed() already normalizes both vectors
}
