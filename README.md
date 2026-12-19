# TorrentClaw — a Kino plugin

Movies and series from more than 30 torrent sources, through the [TorrentClaw](https://torrentclaw.com) Stremio addon, with the
catalog from TMDB. It needs Kino 0.9.66 or newer.

TorrentClaw answers with torrents (no debrid account needed), so everything opens in the **Torcino** app, which plays the
torrent while it downloads (and converts what the device cannot open).

## You need the Torcino app

Download it here: **<https://github.com/torcino/torcino/releases/latest>**

Kino can also offer to download it for you: the first time you play a torrent, Kino asks to install Torcino (it downloads
the universal APK from that release and checks its sha256 before handing it to Android's installer). The sha256 pinned in
this plugin's manifest is for `torcino-0.1.1-universal.apk`.

On a computer (Kino for Windows, Linux or macOS) the manifest's `desktop` entry names the matching Torcino package from release `v0.1.2` (`torcino-0.1.2-windows.zip`, `-linux.zip`, `-macos.zip`); Kino downloads it, checks its sha256 and keeps it, and runs it as a background process that ends when idle.

## Install the plugin in Kino

Plugins → **+** → type the repository address (`owner/repo`) → accept. Settings:

| Setting | What it does |
| --- | --- |
| Audio language | *Spanish and English, Spanish first* (default), *Spanish only* or *All languages*. Only the audio flags count; the subtitle flags do not. |
| **With Torcino**: Maximum quality, Maximum size | A torrent plays while it downloads, so Torcino gets a light one with many seeders: within these limits (1080p and 8 GB by default). If nothing fits, the smallest is offered. |

## What to expect

- There is more English than Spanish, and little Latin American dubbing. For Spanish (Castilian) see Peerflix ES.
- The Home is the same as Torcino HD's: fourteen TMDB rows, each browsable with "Ver más".

## Series: which file of a torrent

TorrentClaw never says which file of a torrent is an episode, and Torcino, given none, plays the biggest video: in a season
pack that is the wrong episode. So an episode is only offered from:

1. a torrent whose name says it (`S02E05`, `2x05`), or
2. a pack whose file index **Torrentio** knows for the same torrent (one extra request to `torrentio.strem.fun` per episode, best
   effort: if it does not answer, only the first kind is offered).

Other packs are left out. For recent shows most results name the episode; for old ones the packs Torrentio knows make up the rest.

## How it picks for Torcino

1. Spanish audio first, then torrents within the quality and size limits, most seeders first, then the better picture, then the smaller file.
2. The best one is handed to Torcino; the next four are offered as copies in Kino's copies menu.
3. The trackers are the ones TorrentClaw gives.

## Develop

```
node --test test/plugin.test.mjs    # offline: a fake TorrentClaw and Torrentio, no network
node sdk/validate.mjs .             # the manifest, as Kino checks it
```

`sdk/` is the Kino SDK kit at apiVersion 42 (Kino 1.1.0). Developer mode pushes this plugin to a device over adb: `node sdk/dev.mjs push .` (add `--watch` to push on every save). An SDK MCP server for AI assistants is in `sdk/mcp/README.md`.

`sdk/` and `contract.json` are Kino's open test kit (Apache-2.0). Use this plugin with content you have the right to watch.
