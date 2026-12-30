# release-dl

Zero-dependency Node.js CLI script that downloads all platform assets from the latest GitHub releases of configured games, organizes them into OS folders (`linux/`, `windows/`, `macos/`, `android/`, `other/`), extracts archives safely, and atomically swaps each game folder so Syncthing never syncs partial files to your Steam Deck or other devices.

## Requirements

- Node.js 20+
- System `tar` (built into Windows 10/11 as `bsdtar`, and standard on Linux/macOS; `unzip` is also used for `.zip` on POSIX if available)
- For private repositories or higher rate limits: `gh auth login` (uses `gh auth token` automatically) or `GITHUB_TOKEN` / `GH_TOKEN` environment variable

## Install

Run one-off without installing:

```bash
npx github:tcneuen/release-dl --dry-run
```

Install globally from a release tag:

```bash
npm install -g github:tcneuen/release-dl#v1.0.0
release-dl --dry-run
```

Or download the `.tgz` archive from [GitHub Releases](https://github.com/tcneuen/release-dl/releases) and install it locally:

```bash
npm install -g ./release-dl-1.0.0.tgz
```

## Quick start

1. Copy `games.example.json` to `games.json` (`games.json` is gitignored so your personal game list stays local).
2. Point `outputDir` to your Syncthing folder (or pass `--output <dir>`).
3. Preview what will happen without downloading:

   ```bash
   node src/cli.js --dry-run
   ```

4. Run the sync:

   ```bash
   npm run sync
   ```

## CLI flags

| Flag | Description |
| --- | --- |
| `-c, --config <path>` | Path to config file (default: `./games.json`) |
| `-o, --output <dir>` | Override `outputDir` from config |
| `-g, --game <name>` | Sync only the specified game (repeatable) |
| `-n, --dry-run` | Check releases and print planned actions without changing files or state |
| `-f, --force` | Re-download and replace even if already up to date |
| `-h, --help` | Show usage help |

## Configuration (`games.json`)

```json
{
  "outputDir": "D:/Syncthing/Games",
  "games": [
    { "name": "nebula-quest", "repo": "owner/nebula-quest" },
    { "name": "pixel-drifter", "repo": "owner/pixel-drifter" },
    { "name": "star-forge", "repo": "owner/star-forge" }
  ]
}
```

Optional top-level keys:
- `exclude`: array of glob or `/regex/` patterns (default skips `*.sha256`, `*.sha512`, `*.md5`, `*.sig`, `*.asc`, `*.blockmap`, `*.zsync`, `*CHECKSUMS*`, `*SHA256SUMS*`).

Optional per-game keys:
- `include`: array of glob or `/regex/` patterns (only matching assets are kept).
- `exclude`: overrides top-level `exclude` for this game.
- `prerelease`: include pre-releases when selecting the latest non-draft release (default: `false`).
- `extract`: extract `.zip`, `.tar.gz`, `.tgz`, `.tar` archives (default: `true`).
- `flatten`: unwrap a single top-level directory inside an extracted archive (default: `true`).
- `enabled`: set to `false` to skip this game (default: `true`).

## Output layout & Syncthing notes

Each game is placed under `<outputDir>/<game>/<os>/`:
- If a platform folder has a single extractable archive, it is extracted directly into `<outputDir>/<game>/<os>/` (flattening a single top-level archive folder by default so paths stay stable across updates).
- If multiple assets share the same platform folder, archives extract into `<os>/<archive-name>/` and standalone files keep their filenames inside `<os>/` so nothing collides.
- Downloads and extractions are staged in a sibling folder outside `outputDir` (`<parent-of-outputDir>/.release-dl-staging`) and atomically swapped in after verification. If `outputDir` is a drive root (e.g. `D:\`), staging falls back to `<outputDir>/.release-dl-staging` and warns you to add it to `.stignore`.
- Version state and GitHub ETags are stored in `state.json` beside `games.json` (outside the Syncthing folder).
- **Steam Deck executable bit caveat:** When running on Windows NTFS and syncing via Syncthing to SteamOS, NTFS does not store POSIX `+x` permissions. You may need to run `chmod +x` on Linux binaries on the Steam Deck after syncing (when running this script directly on Linux/SteamOS, standalone `.AppImage` and extensionless binaries are automatically marked executable).

## Authentication

Token lookup order:
1. `GITHUB_TOKEN` environment variable
2. `GH_TOKEN` environment variable
3. `gh auth token` CLI output (if `gh` is installed and logged in)

Tokens are never logged and are never forwarded to cross-origin redirect hosts when downloading release assets.

## Tests

```bash
npm test
```

## Cutting a release

1. Bump `"version"` in `package.json` and merge the change to `main`.
2. Tag the release commit with a matching `vX.Y.Z` tag and push it:

   ```bash
   git tag v1.0.0
   git push origin v1.0.0
   ```

The release workflow verifies the tag matches `package.json`, runs tests on Linux and Windows (Node 20 & 22), packages the `.tgz` tarball and `SHA256SUMS.txt`, and publishes a GitHub Release with auto-generated notes. Tags containing a hyphen (for example `v1.0.0-rc.1`) are automatically marked as pre-releases.
