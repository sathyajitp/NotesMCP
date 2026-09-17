# knowledge-base-mcp

A local [Model Context Protocol](https://modelcontextprotocol.io) server that gives an MCP client
(e.g. Claude Desktop) semantic search over a folder of your personal Markdown/text notes.

It runs entirely on your machine: notes are chunked and embedded locally with
`Xenova/all-MiniLM-L6-v2` (no third-party API calls), indexed into a flat JSON file
(`~/.kb-index.json`), and kept in sync with a filesystem watcher. See [DESIGN.md](DESIGN.md) for
the full architecture writeup.

## Requirements

- Node.js 18+
- An MCP client, e.g. [Claude Desktop](https://claude.ai/download)

## Setup

1. Install dependencies:

   ```bash
   npm install
   ```

2. Build the TypeScript source:

   ```bash
   npm run build
   ```

3. Point the server at your notes folder. Create a `.env` file (or set the env var another way)
   with:

   ```
   NOTES_DIR = /path/to/your/notes
   ```

   If `NOTES_DIR` isn't set, the server defaults to the current working directory.

## Running standalone

```bash
npm start
```

This indexes `NOTES_DIR`, starts watching it for changes, and runs the MCP server over stdio. On
first run it downloads and caches the embedding model (~90MB), so the first indexing pass will be
slower than subsequent ones.

To sanity-check search without an MCP client, use:

```bash
npm run test:search
```

## Wiring it into Claude Desktop

Add an entry to your Claude Desktop MCP config (`claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "knowledge-base": {
      "command": "node",
      "args": ["D:/Projects/NotesMCP/dist/index.js"],
      "env": {
        "NOTES_DIR": "/path/to/your/notes"
      }
    }
  }
}
```

Restart Claude Desktop afterward. The server starts as a child process per session, indexes your
notes folder, and stays running for the life of the conversation window.

## Available tools

Once connected, the MCP client can call:

- **`search_notes`** — semantic search over your notes. Args: `query` (string, required), `limit`
  (number, optional, default 5). Returns the most relevant chunks with their source file path and
  similarity score.
- **`get_note`** — fetch the full contents of a specific note by path (use a path returned from
  `search_notes`).
- **`reindex`** — force a full reindex of the notes folder. Not usually needed since the watcher
  reindexes on file changes automatically; useful if the index gets out of sync.

## Notes on scope

This is built for a single user, single instance, thousands-of-notes scale — not a distributed or
multi-tenant system. Running two instances against the same notes folder at once isn't supported
(last writer wins on the index file). See [DESIGN.md](DESIGN.md) for the reasoning behind these
tradeoffs and where they'd stop holding up at larger scale.
