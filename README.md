# Livewire

Syncs an Obsidian vault between devices as you type, through a Cloudflare Worker. Early prototype: **use fake notes only**.

Every device keeps all its notes as ordinary Markdown files, so everything works offline and is merged later.

```mermaid
flowchart LR
    L[Laptop: Obsidian plugin] <-->|WebSocket| W[Worker + one Durable Object per vault]
    P[Phone: Obsidian plugin] <-->|WebSocket| W
    M[Muse: livewire command] <-->|HTTP| W
```

| Folder | What it is |
|---|---|
| `src/` | The Worker and the `Vault` Durable Object, which stores each note's edits and passes them on |
| `client/` | The sync engine shared by the plugin and the command: merging, offline edits, moves, deletions |
| `plugin/` | The Obsidian plugin |
| `cli/` | `livewire`, which syncs a plain folder once and exits |
| `tests/` | Tests of the engine and command against the real Worker, running locally |
| `e2e/` | Tests with three real Obsidian apps |
| `scripts/` | Making a vault with the plugin in it, and printing the setup code |

## Connect your devices

1. On each device, install **BRAT** from Community plugins, then use it to add `aidan-gallagher/obsidian-livewire-plugin`.
2. Print the setup code, which only the first device needs:
   ```bash
   npm run --silent setup-code
   ```
3. On the first device, go to **Settings → Livewire**, enter the server's address and the setup code, then press **Start**.
4. To add another device, press **Show QR code** on the first one and scan it.

To try local changes to the plugin, `scripts/new-vault.sh <folder>` makes a vault with your own build in it.

To sync a folder without Obsidian, press **Show QR code**, then **Copy link**:

```bash
npm run build
node dist/livewire.mjs pair ./some-folder '<link>'
node dist/livewire.mjs sync ./some-folder
```

## Who can read the notes

- The **setup code** lets someone start a new vault, but not open yours.
- A **pairing link** (the QR code) adds one device to a vault. It works once, for ten minutes.
- Each device then has its own **token**, kept outside the vault. To cut a device off, remove it in **Settings → Livewire**. The device keeps the notes it already has.
- The Worker's `SERVER_KEY` signs all of these. Whoever has the key can open every vault, and changing it disconnects every device.

Notes are encrypted on the way to Cloudflare, but not from Cloudflare: the Worker can read them.

## Deploy

Each push to `main` deploys the Worker, if the type check and `npm test` pass. Cloudflare runs the build, so its log is in the Cloudflare dashboard under the Worker's **Deployments**. The plugin is released separately.

To release the plugin, raise `version` in `plugin/manifest.json`, commit, and run `scripts/release-plugin.sh`. It goes to [a public repository](https://github.com/aidan-gallagher/obsidian-livewire-plugin) that holds only the built plugin, and BRAT updates it on each device.

To set up a new server, make a key and deploy with it once by hand:

```bash
npm run --silent setup-code    # makes ~/.config/obsidian-livewire/secrets.json
npm run deploy -- --secrets-file ~/.config/obsidian-livewire/secrets.json
```

## Test

```bash
npm test
npm run typecheck
e2e/run.sh   # needs Obsidian. Use a spare machine, because it closes Obsidian and Node first
```

To run the Obsidian tests over the internet, deploy a separate copy of the server with its own key:

```bash
code=$(npm run --silent setup-code -- /tmp/e2e-secrets.json)
npm run deploy -- --mode e2e --secrets-file /tmp/e2e-secrets.json
E2E_SERVER=https://obsidian-livewire-e2e.<your subdomain>.workers.dev E2E_SETUP_CODE=$code e2e/run.sh
```

## Not done yet

- R2, attachments and history
- Empty folders, and names that differ only in upper and lower case, are not handled
