import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { indexFolder } from './indexer.js';
import { searchNotes } from './search.js';
import { watchFolder } from './watcher.js';

// Point this at your real notes folder via env var when you wire it into
// Claude Desktop's config. Defaults to cwd so `npm start` works standalone.
const NOTES_DIR = process.env.NOTES_DIR || process.cwd();

const server = new Server(
  { name: 'knowledge-base-mcp', version: '0.1.0' },
  { capabilities: { tools: {} } }
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: 'search_notes',
      description: 'Semantic search over your personal notes folder. Returns the most relevant chunks with their source file.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'What to search for' },
          limit: { type: 'number', description: 'Max results (default 5)' },
        },
        required: ['query'],
      },
    },
    {
      name: 'get_note',
      description: 'Get the full contents of a specific note file by path (as returned by search_notes).',
      inputSchema: {
        type: 'object',
        properties: { path: { type: 'string', description: 'File path from a search_notes result' } },
        required: ['path'],
      },
    },
    {
      name: 'reindex',
      description: 'Force a full reindex of the notes folder (usually not needed -- the watcher does this automatically).',
      inputSchema: { type: 'object', properties: {} },
    },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;

  if (name === 'search_notes') {
    const query = args?.query as string;
    const limit = (args?.limit as number) || 5;
    const results = await searchNotes(query, limit);
    if (results.length === 0) {
      return { content: [{ type: 'text', text: 'No matches found.' }] };
    }
    const text = results
      .map((r) => `[${r.filePath}] (score: ${r.score.toFixed(3)})\n${r.text}`)
      .join('\n\n---\n\n');
    return { content: [{ type: 'text', text }] };
  }

  if (name === 'get_note') {
    const notePath = args?.path as string;
    const resolved = path.resolve(NOTES_DIR, notePath);
    const relative = path.relative(NOTES_DIR, resolved);
    if (relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new Error('path must be within the notes folder');
    }
    const content = await fs.readFile(resolved, 'utf-8');
    return { content: [{ type: 'text', text: content }] };
  }

  if (name === 'reindex') {
    const count = await indexFolder(NOTES_DIR);
    return { content: [{ type: 'text', text: `Reindexed ${count} files.` }] };
  }

  throw new Error(`Unknown tool: ${name}`);
});

async function main() {
  await indexFolder(NOTES_DIR);
  watchFolder(NOTES_DIR);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(`[kb] MCP server running, watching ${NOTES_DIR}`);
}

main().catch((err) => {
  console.error('[kb] fatal error', err);
  process.exit(1);
});
