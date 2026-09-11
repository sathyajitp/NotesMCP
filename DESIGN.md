# Design Documentation — Knowledge Base MCP Server

`knowledge-base-mcp` is a local [Model Context Protocol](https://modelcontextprotocol.io) server
that gives an MCP client (e.g. Claude Desktop) semantic search over a folder of personal
Markdown/text notes. It's a single Node.js process, no network service, no database server, no
multi-tenancy. The design decisions below are all scoped to that reality — this is not a
distributed system, and pretending otherwise would misrepresent it.

Stack (from `package.json` / source): TypeScript on Node.js (ES2022, NodeNext modules),
`@modelcontextprotocol/sdk` for the server/transport, `@xenova/transformers` running
`Xenova/all-MiniLM-L6-v2` locally for embeddings, `chokidar` for filesystem watching, and a flat
JSON file (`~/.kb-index.json`) as the only persistence layer.

## 1. Component Communication

There are two "links" in this system, and both are in-process or local-machine only — there is no
network hop:

- **MCP client ↔ server**: `StdioServerTransport` (`src/index.ts:82`) — JSON-RPC over stdin/stdout,
  the standard MCP transport for a locally-spawned tool process. This is synchronous
  request/response from the client's point of view; there's no queue, no async callback, no retry
  logic on either side. If a tool call throws (e.g. `Unknown tool` at `src/index.ts:76`, or the new
  path-traversal rejection in `get_note`), the error propagates back as the RPC response — there is
  no partial-failure or retry semantics because MCP tool calls are treated as one-shot.
- **Watcher → indexer → store** (`src/watcher.ts`, `src/indexer.ts`, `src/store.ts`): `chokidar`
  fires `add`/`change` events, each of which calls `indexFile()` then `saveStore()` synchronously
  in the event handler (`src/watcher.ts:12-17`). This is fire-and-forget from chokidar's
  perspective — there's no debounce, no batching, and no error handling around `handleChange`. If
  `indexFile` throws (e.g. a file is deleted between the event firing and the `fs.stat` call), the
  promise rejects unhandled and Node will crash the process on an unhandled rejection. That's a
  real gap, not a stylistic one: a single racy file-delete-during-save can take down the whole MCP
  server.

**What wasn't chosen:** a job queue (BullMQ/etc.) or debounced batch reindex. For a single-user,
thousands-of-notes-scale tool that reruns on every keystroke-adjacent save, that would be pure
overhead — the right call here. What *should* have been added regardless of scale is a try/catch
around `handleChange` so one bad event doesn't kill the process; that's a correctness gap, not a
scale tradeoff.

## 2. Why Built This Way

- **Single process, no server, stdio transport**: the consumer is a desktop MCP client running the
  tool as a child process. There's no reason to run an HTTP server, manage ports, or handle
  concurrent remote clients — the alternative (an HTTP-based MCP server) would add TLS/auth/CORS
  concerns for zero benefit to a single local user. Stdio is the correct choice for this
  deployment shape.
- **Local embedding model instead of an API call**: `@xenova/transformers` runs
  `all-MiniLM-L6-v2` in-process (`src/embeddings.ts:10`). The alternative — calling
  OpenAI/Cohere/etc. for embeddings — was explicitly *not* chosen. Given the content being
  embedded is the user's personal notes, sending every chunk to a third-party API on every
  file save is a privacy cost this project's whole premise (a *personal* knowledge base) argues
  against. The tradeoff accepted: a ~90MB model load on first use and CPU-bound embedding instead
  of network latency — reasonable for "thousands of chunks, not millions" (the comment at
  `src/embeddings.ts:7` is honest about the target scale).
- **Flat JSON file instead of a real vector DB** (`src/store.ts:13`, `~/.kb-index.json`): no
  SQLite, no Postgres+pgvector, no dedicated vector store (Chroma/Qdrant/etc.). For a single-user
  index in the low thousands of chunks, a vector DB is over-engineering — the whole file loads into
  memory once (`loadStore`) and every search is a linear scan (`src/search.ts:13-17`). This is the
  right call at current scale, but it's a decision that stops being right well before "millions" —
  see §7.
- **Whole-file JSON overwrite on every save** (`saveStore`, `src/store.ts:29-31`): the entire
  in-memory array is serialized and written on *every* watcher event, not just at shutdown. This
  was presumably chosen for simplicity (no dirty-tracking, no explicit flush lifecycle) at the cost
  of an O(n) write on every single-file change — acceptable at "thousands of files," a real
  bottleneck earlier than the linear-scan search problem is.

## 3. Data Modeling / Schema Design

The "schema" is a single flat array of `Chunk` objects (`src/store.ts:5-11`):

```ts
{ id, filePath, text, embedding: number[], mtimeMs }
```

Access patterns and how the shape maps to them:

- **"find chunks for file X" (on reindex/delete)** — `removeChunksForFile` (`src/store.ts:33-35`)
  is a full-array `.filter()`. There is no index on `filePath`; every incremental reindex touches
  every chunk in memory. No normalization here at all — `filePath` is duplicated across every
  chunk that came from that file, `id` is `${filePath}#${i}` (a manufactured composite key, not
  stored as separate fields), and there's no separate "files" table/collection even though a
  file→chunks relationship clearly exists. For a personal notes tool this denormalization is fine
  (nobody is running JOINs), but it does mean any per-file metadata (e.g. "last indexed at") would
  have to be reconstructed by scanning chunks rather than looked up directly.
- **"find nearest chunks to query embedding" (search)** — no index at all; `allChunks()` is
  scanned linearly and every embedding gets a cosine similarity computed (`src/search.ts:13-16`).
  There is no ANN index (no HNSW/IVF), which is the single biggest scalability ceiling in this
  codebase — see §5/§6.
- **Change detection** — `mtimeMs` stored per-chunk and compared against `fs.stat().mtimeMs`
  (`src/indexer.ts:38-40`) to skip re-embedding unchanged files. This is a reasonable, cheap
  heuristic for a local filesystem; it's not tamper-proof (a touch without a content change forces
  a needless re-embed, and a fast content change within the same mtime granularity could be missed)
  but those are non-issues for a single-user tool watching their own notes.

## 4. Consistency vs Availability

There is exactly one datastore — a JSON file on local disk — so CAP in the distributed-systems
sense (network partitions between replicas) doesn't really apply; there is no replica to partition
from. The relevant version of the question here is **read-your-writes consistency between the
in-memory `chunks` array and the on-disk file, and between the index and the actual filesystem
state**:

- Within a single process, `chunks` (in-memory) is the source of truth once loaded; `saveStore()`
  is called after every mutation the app knows about, so the on-disk file should track memory
  closely — but "should" is doing work here, because there's no fsync/durability guarantee and no
  write-ahead log. A process crash between `addChunks()` and the next `saveStore()` call loses that
  chunk permanently until the next watcher event or manual `reindex`.
- **Multiple processes are a real, currently-unhandled hazard**: nothing prevents two instances of
  this MCP server (e.g. Claude Desktop restarted while an old process hadn't exited, or the server
  wired into two different MCP clients simultaneously) from both loading `~/.kb-index.json`,
  mutating in-memory copies independently, and each calling `saveStore()` — last writer wins, and
  the other process's updates are silently lost. There's no file locking, no version/ETag check
  before the overwrite in `saveStore()` (`src/store.ts:29-31`). For strict single-user, single-
  instance usage this is invisible; it stops being invisible the moment the server is launched
  twice.
- The project favors **availability over consistency** by design: `search_notes` will happily
  return stale results (a note edited seconds ago, mid-reindex) rather than block waiting for the
  index to catch up. That's correct for this use case — a search tool that blocks user queries on
  eventual-consistency guarantees for personal notes would be worse UX than "occasionally slightly
  stale."

## 5. Latency vs Throughput

Two places this tension actually shows up in this code, not in the abstract:

- **Indexing (throughput-oriented, correctly)**: `indexFolder` (`src/indexer.ts:59-67`) processes
  files sequentially, `await`-ing each `indexFile` in a `for` loop — no `Promise.all` concurrency.
  Given `embed()` calls into a shared, single in-memory model instance, this is actually the right
  choice: the local ONNX runtime backing `@xenova/transformers` is CPU-bound and parallel calls
  into the same model instance wouldn't reliably improve throughput on typical laptop hardware
  (and could contend for the same threads); sequential keeps memory and CPU predictable. The cost:
  a full reindex of a large notes vault blocks the "no-op fast path" — see below — from running for
  every other file until this one finishes.
- **Search (latency-oriented, and this is the real tension)**: every `search_notes` call
  recomputes a fresh query embedding (network-free but still a forward pass through the model,
  `src/embeddings.ts:15-20`) and then does an O(n) scan with a full sort over *all* chunks
  (`src/search.ts:13-18`) even though only the top `limit` (default 5) are returned. There's no
  early-exit, no top-k heap — `Array.sort()` sorts the entire array to return five results. At
  "thousands of chunks" this is unmeasurable; it is the first thing that would need to change if
  this ever pointed at a notes vault an order of magnitude larger.

## 6. Performance vs Cost

Back-of-envelope, explicitly estimated (no production telemetry exists — see §10):

- **Storage**: `all-MiniLM-L6-v2` produces 384-dim `Float32` vectors, but they're serialized as
  JSON number arrays (`src/store.ts:30`, `JSON.stringify`), not a binary format — each embedding
  costs roughly 384 × ~9-12 bytes (fully-elaborated JSON floats, e.g. `-0.03421567`) ≈ 4-5 KB per
  chunk *just for the embedding*, plus the raw chunk text (≤800 chars) and `filePath` repeated per
  chunk. For "thousands of chunks" (the stated target, `src/embeddings.ts:7`) that's tens of MB —
  the current `.kb-index.json` in this repo is ~20 KB for the bundled `sample-notes` (10 short
  files), which is consistent with that estimate at this tiny scale. JSON-encoding floats instead
  of a binary format (e.g. base64'd `Float32Array` buffers) is a real, easy cost win the project
  hasn't taken — probably a 3-4x reduction in on-disk size — but it wasn't worth doing at
  kilobyte-to-low-megabyte scale.
- **Compute cost**: zero marginal dollar cost per query — no API billed per token/request, because
  embedding is local. The cost instead is paid in CPU time and the one-time ~90MB model download/
  load. That's the entire point of the local-model decision in §2: it trades a recurring API bill
  (real dollars, scales with usage) for a fixed local compute cost (a few hundred ms per embed on
  CPU, paid by the user's own machine). For a personal tool with no revenue model, this is
  unambiguously the right trade.
- **Memory**: the *entire* index lives in a single in-memory array for the life of the process
  (`src/store.ts:15`) — there is no paging or lazy-loading. At "thousands of chunks" this is
  low-single-digit MB, trivial. It stops being trivial only at a scale this project doesn't target.

## 7. What Breaks Under Load

This is a single-process, single-user tool, so "load" here means "notes vault grows" or "watcher
fires rapidly," not concurrent users:

- **Search becomes the bottleneck first**: linear scan + full sort over all chunks (§5) is O(n log
  n) per query with no ANN index. At tens of thousands of chunks this is still probably fine
  (sub-second); at hundreds of thousands it would noticeably degrade every single search.
- **Unhandled promise rejection can kill the whole server**: as noted in §1, `handleChange` in
  `src/watcher.ts:12-17` has no try/catch. A single transient filesystem error (file deleted mid-
  event, permission hiccup, a note saved by an editor that does delete-then-recreate rather than
  in-place write) can throw inside an unhandled async event handler and crash the Node process —
  taking down search for the whole MCP client session, not just failing that one reindex. This is
  the single most fragile point in the codebase and isn't a scale problem at all — it can happen on
  day one with a single unlucky file save.
- **Whole-file JSON rewrite on every change** (§2): a rapid sequence of watcher events (e.g. a
  vault-wide find-and-replace touching 200 files) triggers 200 full serialize-and-write passes of
  the *entire* index, each blocking the event loop briefly. No debouncing exists to coalesce
  bursts.
- **No cap on `walk()` recursion or file count** (`src/indexer.ts:21-34`): a notes folder pointed
  at something unexpectedly large (e.g. `NOTES_DIR` misconfigured to a home directory) would
  recurse and attempt to index every `.md`/`.txt` file found, with no limit, no timeout, and no
  progress reporting back to the MCP client beyond the final count.

## 8. Redundancy / Failure Handling

There is no redundancy anywhere in this system, and for a single-user local tool, most of that is
appropriate rather than a gap:

- **The index file is a single point of failure with no backup/versioning** — one corrupted write
  (e.g. process killed mid-`writeFile`) and `loadStore()`'s catch-all (`src/store.ts:23-25`)
  silently treats *any* read/parse failure as "first run, no index file yet" and resets to an empty
  array. That's a real risk: a corrupted file doesn't surface an error to the user, it silently
  discards the entire index and starts over on the next `indexFolder` call (which will rebuild it,
  slowly, since `getFileMtime` now returns `undefined` for everything). Acceptable for a personal
  tool where the source of truth is still the actual notes on disk (nothing is lost, just the
  cache) — but it fails silently when a loud warning would cost nothing.
- **No retry logic anywhere** — not on file reads, not on embedding calls, not on the MCP
  transport. Consistent with the "one-shot local tool" nature of the project; a real gap only if
  this were ever extended to depend on anything over a network.
- **The `NOTES_DIR` itself has no redundancy** — it's whatever local folder the user points at
  (`src/index.ts:11`), commonly synced via OneDrive per the `.env` in this repo. Durability of the
  actual notes is entirely outsourced to that sync tool; this project makes no attempt at, and
  doesn't need, its own backup story since it never mutates the user's notes, only reads them.

## 9. Caching, Queues, DB Pattern Usage

- **Caching**: the entire embedding index *is* a cache — `getFileMtime` + the `mtimeMs` check in
  `indexFile` (`src/indexer.ts:38-41`) is a classic cache-invalidation-by-timestamp pattern,
  avoiding the expensive re-embed step for unchanged files. There's no TTL and no LRU eviction —
  correct, because the "cache" here is also the only copy of the computed embeddings; evicting an
  entry doesn't save meaningful memory at this scale and would just force a full re-embed on next
  access.
- **Queues**: none, and correctly so — see §1. `chokidar` events are handled synchronously
  in-order per event; there's no producer/consumer decoupling because there's exactly one consumer
  (the same process) and no need to survive consumer downtime (if the server isn't running, the
  watcher isn't either, and the next `indexFolder()` full-scan on startup catches up via the mtime
  check).
- **Database**: no real DB — a JSON file standing in for one, discussed at length in §2/§3/§6.
  The one DB-adjacent pattern conspicuously *absent* is any kind of index/B-tree on `filePath`,
  which would make `removeChunksForFile` and `getFileMtime` O(log n) or O(1) instead of O(n); at
  current scale this doesn't matter, and it's the first structural change worth making if the
  vault size grows an order of magnitude.

## 10. Observability

There is effectively none, and this is the section where "conspicuously absent" is the honest
description rather than a defensible tradeoff:

- **Logging**: a handful of `console.error` calls (`src/index.ts:84`, `src/watcher.ts:16`,
  `src/index.ts:88`) — enough to see "server started" and "file X reindexed" in whatever terminal
  is running the process, and the fatal top-level catch at `src/index.ts:87-90`. There is no log
  level, no structured logging, no correlation between a `search_notes` call and the reindex events
  that may have raced it.
- **Metrics**: none. No count of chunks indexed over time, no search latency, no embed-call
  duration, no memory footprint tracking.
- **Tracing**: none — not applicable at this scale/shape, but worth naming: there's no way to tell,
  after the fact, why a given `search_notes` call returned the results it did (which chunks scored
  highest and why) beyond re-running it.
- **What would currently go undetected**: the unhandled-rejection crash path in `watchFolder`
  (§7) — if the MCP server process dies from an uncaught error in `handleChange`, the *only*
  signal is that the MCP client's tool calls start failing (or the process silently vanishes from
  the process list); nothing logs "the watcher crashed the whole server" as a distinguishable
  event from a normal exit. Similarly, a silently-reset corrupted index (§8) produces no warning at
  all — the user would only notice because searches temporarily return worse/no results after a
  full slow reindex, with no log line pointing at "the index file was corrupt and got discarded."

---

*This document reflects the codebase as of the current `src/` tree, including the `get_note`
path-traversal fix and `.gitignore` addition made in this session. It intentionally does not cover
section 11 ("why this feature matters at scale") since no single feature was singled out — the
whole system is small enough that the scale discussion above already covers where each part of it
would first need to change.*
