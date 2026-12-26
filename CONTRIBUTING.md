# Working on Livewire

Each vault has one Durable Object, which stores every note's edits and passes them on. Files that aren't text go to an R2 bucket, and the Durable Object keeps the list of them. Every device keeps all the files, so everything works offline and is merged later. [The website](https://obsidian-livewire-site.aidangallagher.workers.dev/how-it-works) explains how the merging works.

```mermaid
flowchart LR
    L[Laptop: Obsidian plugin] <-->|WebSocket| W[Worker + one Durable Object per vault]
    P[Phone: Obsidian plugin] <-->|WebSocket| W
    C[Server or agent: livewire command] <-->|HTTP| W
    W <-->|Pictures and other files| R[R2 bucket]
```

| Folder | What it is |
|---|---|
| `src/` | The server: a Worker, and the `Vault` Durable Object |
| `client/` | What the plugin and the command share. `engine.ts` syncs text, and `attachments.ts` syncs everything else |
| `plugin/` | The Obsidian plugin |
| `cli/` | The `livewire` command |
| `site/` | The website, which is a separate Worker |
| `tests/` | Tests of the engine and command against the real server, running locally |
| `e2e/` | Tests with three real Obsidian apps |
| `scripts/` | Making a vault with the plugin in it, making a server's key, and releasing the plugin |

## Test it

You need Node.js 22.18 or later.

```bash
npm install
npm run typecheck
npm test
npm run test:random   # about a minute of random edits on three devices. Run it after changing how notes sync
scripts/new-vault.sh ~/test-vault   # makes a vault with your own build of the plugin in it
e2e/run.sh   # needs Obsidian. Use a spare machine, because it closes Obsidian and Node first
```

To run the Obsidian tests over the internet, deploy a separate copy of the server with its own key:

```bash
key=$(npm run --silent key -- /tmp/e2e-secrets.json)
npm run deploy -- --mode e2e --secrets-file /tmp/e2e-secrets.json
E2E_SERVER=https://obsidian-livewire-e2e.<your subdomain>.workers.dev E2E_KEY=$key e2e/run.sh
```

## Release it

- **Server:** `npm run deploy`. Each push to `main` also deploys it, if the tests pass.
- **Website:** `npm install` and `npm run deploy` in `site/`, or `npm run dev` to see changes as you make them. It's built with [Astro](https://astro.build). Each push to `main` that changes `site/` also deploys it.
- **Plugin:** raise `version` in `manifest.json`, commit, push, and run `scripts/release-plugin.sh`. BRAT then updates it on each device.

## Update your server

BRAT updates the plugin by itself, but not the server. An update keeps your notes and connected devices.

If your server is from before Livewire synced pictures, [turn on R2](https://dash.cloudflare.com/?to=/:account/r2/overview) first. Until you do, the update fails and the old version keeps running.

**If you started the server with the button,** Cloudflare put a separate copy of the code in your GitHub account. In a clone of that copy, replace its code with the latest. This discards any changes of your own. Cloudflare then puts it online. You need the first line only the first time:

```bash
git remote add upstream https://github.com/aidan-gallagher/obsidian-livewire
git fetch upstream
git reset --hard upstream/main
git push --force
```

**If you started the server from a terminal,** run this in the folder you cloned:

```bash
git pull && npm install && npm run deploy
```
