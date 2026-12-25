# Livewire

An Obsidian plugin that syncs notes between your devices as you type, through your own Cloudflare Worker.

This is an early prototype for personal use. It only works with a Livewire server, which isn't public. This repository holds the built plugin and nothing else.

## Install

1. In Obsidian, go to **Settings → Community plugins** and install **BRAT**.
2. In BRAT's settings, choose **Add beta plugin** and enter `aidan-gallagher/obsidian-livewire-plugin`.
3. On a device that already syncs, go to **Settings → Livewire**, press **Show QR code** and scan it.

## Other people's code

The plugin contains these libraries. Their licences are in [THIRD-PARTY-LICENCES.txt](THIRD-PARTY-LICENCES.txt).

- [Yjs](https://github.com/yjs/yjs), [lib0](https://github.com/dmonad/lib0), [y-protocols](https://github.com/yjs/y-protocols) and [y-codemirror.next](https://github.com/yjs/y-codemirror.next) (MIT)
- [qrcode-generator](https://github.com/kazuhikoarase/qrcode-generator) (MIT)
- [fast-diff](https://github.com/jhchen/fast-diff) (Apache 2.0)
