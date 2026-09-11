import chokidar, { type FSWatcher } from 'chokidar';
import { indexFile } from './indexer.js';
import { saveStore } from './store.js';

export function watchFolder(rootDir: string): FSWatcher {
  const watcher = chokidar.watch(rootDir, {
    ignored: /(^|[/\\])\../, // dotfiles/dotfolders
    persistent: true,
    ignoreInitial: true, // indexFolder() already handled the initial pass
  });

  async function handleChange(filePath: string) {
    if (!filePath.endsWith('.md') && !filePath.endsWith('.txt')) return;
    await indexFile(filePath);
    await saveStore();
    console.error(`[kb] reindexed ${filePath}`);
  }

  watcher.on('add', handleChange).on('change', handleChange);
  return watcher;
}
