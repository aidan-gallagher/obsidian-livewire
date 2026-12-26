# Livewire

Livewire syncs an [Obsidian](https://obsidian.md) vault between your devices as you type, like Google Docs. Your notes stay as ordinary Markdown files on each device, and they sync through a server you own, on Cloudflare.

**[See it work, and set it up](https://obsidian-livewire-site.aidangallagher.workers.dev)**

Livewire is an early version. It syncs notes and other text files, without pictures or version history. Try it on test notes first, and keep a backup.

## Set it up

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/aidan-gallagher/obsidian-livewire)

1. Press the button above to start your own server.
2. In Obsidian, install **BRAT** from Community plugins, then use it to add `aidan-gallagher/obsidian-livewire`. Pick **Latest version**, because BRAT does nothing without one.
3. In **Settings → Livewire**, press **No, this is my first**. Enter the server's address, which ends in `workers.dev`, and press **Start**, then **Sync this vault**.
4. To add a phone or tablet, press **Show QR code** and scan it. To add a computer, press **Show link** and open the link on it.

[The website](https://obsidian-livewire-site.aidangallagher.workers.dev/set-up) has each step in detail, and explains [how Livewire works](https://obsidian-livewire-site.aidangallagher.workers.dev/how-it-works).

### Start the server from a terminal

This replaces step 1, and doesn't need a GitHub account. You need Node.js 22.18 or later.

```bash
git clone https://github.com/aidan-gallagher/obsidian-livewire
cd obsidian-livewire
npm install
npx cf auth login
npm run deploy   # prints your server's address
```

### Update your server

BRAT updates the plugin by itself, but not the server. An update keeps your notes and connected devices.

If you started the server with the button, Cloudflare put a separate copy of the code in your GitHub account. In a clone of that copy, replace its code with the latest. Cloudflare then puts it online:

```bash
git remote add upstream https://github.com/aidan-gallagher/obsidian-livewire   # only the first time
git fetch upstream
git reset --hard upstream/main   # discards any changes of your own
git push --force
```

If you started the server from a terminal, run `git pull && npm install && npm run deploy` in the folder you cloned.

### Sync more than one vault

One server can hold several vaults, and a device in one can't read the others. In a vault that already syncs, go to **Settings → Livewire** and press **Add another vault**. Then open the other vault, install Livewire there, press **Yes, connect to it** and paste the link.

### What syncs

| Files | What happens |
|---|---|
| Notes (`.md`) | Edits merge, and appear on other devices as you type |
| Other text files, such as `.txt`, `.csv`, `.html` and code | Edits merge, and appear when the file is saved |
| Pictures, PDFs, canvases and everything else | They stay on the device they are on |
| Files and folders that start with a dot, such as `.obsidian` | They stay on the device they are on |

A text file also stays where it is if it's larger than 5 MB, or isn't saved as UTF-8. **Settings → Livewire** lists those.

### Keep notes out of the sync

Put a file named `.livewireignore` in the top folder of your vault, and list what shouldn't sync. It works like [`.gitignore`](https://git-scm.com/docs/gitignore#_pattern_format), except that upper and lower case count as the same:

```gitignore
private/
*.draft.md
```

The file itself syncs, so one is enough for all your devices. Obsidian doesn't show files that start with a dot, so make it in another program.

- Ignoring a note deletes nothing. The server and your other devices keep the copy they already have.
- Moving a note into an ignored folder removes it from your other devices, and the server erases it after 30 days.
- Update [your server](#update-your-server) and the plugin on every device first. Versions before 0.4 don't know the file, and keep syncing everything.

## Sync a folder without Obsidian

The `livewire` command syncs a plain folder once and exits, for a server or an AI agent. In **Settings → Livewire** in Obsidian, press **Show link** and copy it, then:

```bash
curl -LO https://github.com/aidan-gallagher/obsidian-livewire/releases/latest/download/livewire.mjs
node livewire.mjs pair notes '<link>'
node livewire.mjs sync notes
```

It needs Node.js 22 or later. The website shows [how to set it up for an agent](https://obsidian-livewire-site.aidangallagher.workers.dev/set-up#agent).

## How it works

Each vault has one Durable Object, which stores every note's edits and passes them on. Every device keeps all the notes, so everything works offline and is merged later.

```mermaid
flowchart LR
    L[Laptop: Obsidian plugin] <-->|WebSocket| W[Worker + one Durable Object per vault]
    P[Phone: Obsidian plugin] <-->|WebSocket| W
    C[Server or agent: livewire command] <-->|HTTP| W
```

| Folder | What it is |
|---|---|
| `src/` | The server: a Worker, and the `Vault` Durable Object |
| `client/` | The sync engine shared by the plugin and the command: merging, offline edits, moves, deletions |
| `plugin/` | The Obsidian plugin |
| `cli/` | The `livewire` command |
| `site/` | The website, which is a separate Worker |
| `tests/` | Tests of the engine and command against the real server, running locally |
| `e2e/` | Tests with three real Obsidian apps |
| `scripts/` | Making a vault with the plugin in it, making a server's key, and releasing the plugin |

## Who can read the notes

- A **pairing link** (the QR code) adds one device to a vault. It works once, for ten minutes.
- Each device then has its own **token**, kept outside the vault. To cut a device off, remove it in **Settings → Livewire**. The device keeps the notes it already has.
- The **first device** needs only the server's address. Once it has connected, nobody else gets in that way. Connect it soon after you start the server, because until then anyone who finds the address could go first.
- The server signs all of the above with a **key** that it makes for itself and never shows. If you gave it a `SERVER_KEY`, it uses that instead.

Notes are encrypted on the way to Cloudflare, but not from Cloudflare: the Worker can read them.

The server keeps a deleted note for 30 days, so a device that was offline can still merge its edits. It then erases the note's text and name when a device next connects.

### If you lose every device

Nobody can make a pairing link any more, so you give the server a key of your own:

1. In the [Cloudflare dashboard](https://dash.cloudflare.com/?to=/:account/workers-and-pages), open the Worker, then **Settings → Variables and Secrets → Add**.
2. Choose the type **Secret**, name it `SERVER_KEY`, and enter at least 32 random characters. Save them in your password manager, because whoever has them can open every vault.
3. In Obsidian, connect as if it's your first device. Livewire then asks for the key.

This starts a new, empty vault. The old notes are still on the server, but Livewire can't fetch them yet, so keep a backup. Adding or changing `SERVER_KEY` also disconnects every device.

## Develop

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

- **Server:** `npm run deploy`. Each push to `main` also deploys it, if the tests pass.
- **Website:** `npm install` and `npm run deploy` in `site/`, or `npm run dev` to see changes as you make them. It's built with [Astro](https://astro.build). Each push to `main` that changes `site/` also deploys it.
- **Plugin:** raise `version` in `manifest.json`, commit, push, and run `scripts/release-plugin.sh`. BRAT then updates it on each device.

## Not done yet

- Pictures, canvases and other files that are not text
- Getting your notes back from the server after losing every device
- Version history, and a readable copy of the notes in R2
- Empty folders, and names that differ only in upper and lower case, are not handled

## Licence

[MIT](LICENSE). The plugin contains [Yjs](https://github.com/yjs/yjs) and a few other libraries, whose licences are in [THIRD-PARTY-LICENCES.txt](THIRD-PARTY-LICENCES.txt).

Livewire is an independent project, not made or endorsed by Obsidian, Cloudflare or Google.
