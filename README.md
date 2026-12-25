# obsidian-sync

Syncs an Obsidian vault between devices as you type, through a Cloudflare Worker. Early prototype: **use fake notes only**. The server has no login yet, so don't deploy it.

Every device keeps all its notes as ordinary Markdown files, so everything works offline and is merged later.

```mermaid
flowchart LR
    L[Laptop: Obsidian plugin] <-->|WebSocket| W[Worker + one Durable Object per vault]
    P[Phone: Obsidian plugin] <-->|WebSocket| W
    M[Muse: notes-sync command] <-->|HTTP| W
```

| Folder | What it is |
|---|---|
| `src/` | The Worker and the `Vault` Durable Object, which stores each note's edits and passes them on |
| `client/` | The sync engine shared by the plugin and the command: merging, offline edits, moves, deletions |
| `plugin/` | The Obsidian plugin |
| `cli/` | `notes-sync`, which syncs a plain folder once and exits |
| `tests/` | Tests of the engine and command against the real Worker, running locally |
| `e2e/` | Tests with three real Obsidian apps |

## Try it

```bash
npm install
npm run dev      # the server
npm run build    # dist/plugin and dist/notes-sync.mjs
node dist/notes-sync.mjs ./some-folder --server http://localhost:5173 --vault test
```

## Test

```bash
npm test
npm run typecheck
e2e/run.sh   # needs Obsidian. Use a spare machine, because it closes Obsidian and Node first
```

## Not done yet

- Login and pairing devices
- R2, attachments and history
- Empty folders, and names that differ only in upper and lower case, are not handled
