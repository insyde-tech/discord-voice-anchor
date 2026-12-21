# Changelog

All notable changes to this project will be documented in this file.
The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- YouTube cookie injection for VPS/datacenter hosting — set `YOUTUBE_COOKIES` (raw header, Netscape cookies.txt, or JSON array) or `YOUTUBE_COOKIES_FILE` to bypass YouTube bot verification. Supports `YOUTUBE_COOKIES_1..N` split parts for hosts with env value caps.
- Safe interaction replies — `safeReply`/`safeEditReply` wrappers catch `DiscordAPIError[10062]` (Unknown interaction) when the interaction token expires before a slow lookup finishes, logging a warning instead of crashing.

### Fixed
- Cookie source no longer auto-loads from `scripts/.env.youtube` — cookies are read only from `YOUTUBE_COOKIES`, `YOUTUBE_COOKIES_1..N`, or `YOUTUBE_COOKIES_FILE` environment variables.

## [1.1.0] - 2026-12-14

### Fixed
- **Duplicate slash commands** — removed the `guildCreate` handler that re-registered commands for every server on startup (which ran alongside `ClientReady`, causing each command to appear twice in the command panel). Commands now register once in a single scope (global or guild). On startup, all existing global and guild-scoped commands are cleared before re-registering with the latest definitions, so stale/duplicate commands are removed.
- **`/next` double-consumption** — the queue entry is now removed (`shift`) before `playUrl` is called, so if `advanceQueue` triggers on player state change the same track isn't consumed twice.
- **`state.currentUrl` → `state.current`** — fixed property name mismatch where playback code referenced `currentUrl` but the `GuildQueueState` interface uses `current`.
- **Spotify playback without API credentials** — Spotify track metadata is now resolved from the public track page/oEmbed instead of the authorized Spotify API, so no Spotify credentials or `play-dl` authorization setup are required.
- **SoundCloud preview/404 playback failures** — Spotify and SoundCloud links now resolve to matching YouTube audio instead of streaming SoundCloud results, which are often 30-second previews or protected streams that return 404 or stop after ~20 seconds.
- **Playback stopping after the first track** — the queue now auto-advances when a track ends naturally, moving the finished track into history.
- **Auto-next "Now playing" message** — when `advanceQueue` starts the next track automatically (after the current one ends), it sends a `"Now playing: ..."` message to the same text channel where `/play` was invoked, so users see what's playing without needing to run `/play` again.
- **Spotify playlist startup delay** — `/play` on a Spotify playlist/album now resolves and starts playing the first track immediately (~2 HTTP requests), then resolves the remaining tracks in the background and adds them to the queue as they complete. Previously every track was resolved sequentially before any playback started, taking minutes for large playlists.

### Added
- Music queue commands: `/play`, `/pause`, `/resume`, `/next`, `/previous`, `/queue`, `/help`
- Link-only `/play` with automatic source detection for YouTube, Spotify, and SoundCloud links (no platform option)
- Playlist queueing: YouTube playlists queue every video, Spotify playlists/albums queue every embedded track (up to 50), and SoundCloud playlists play their first track only
- Auto-advance to the next queued track when playback ends, with per-guild history tracking for `/previous`
- Titled now-playing messages and `/queue` listing (Spotify/SoundCloud metadata titles preferred; YouTube titles cleaned of official-video suffixes)
- Per-guild playback state and history tracking (`GuildQueueState` with titled `QueueEntry` items)
- YouTube, Spotify, and SoundCloud link resolution and streaming via `@distube/ytdl-core`, with audio transcoding via the bundled `ffmpeg-static` binary; `play-dl` is retained only for SoundCloud metadata
- Startup voice dependency report (`generateDependencyReport`) and player state-change logging for diagnosing voice/ffmpeg issues

## [1.0.0] - 2026-12-11

### Added
- Persistent Discord voice bot that joins a voice channel with `/connect` and stays indefinitely until `/disconnect`
- Auto-reconnect on brief Discord voice drops (`VoiceConnectionStatus.Disconnected` → `entersState` race, 5s)
- Guild-scoped slash command registration via `GUILD_ID` for instant command availability
- `guildCreate` event listener: commands register instantly when the bot joins a new server (no more waiting up to 1 hour for global commands)
- Permission check before joining: replies `"I do not have permission to connect to that voice channel."` if the bot lacks `Connect` permission in the target channel
- `deferReply` / `editReply` pattern so voice-connection readiness (up to 10s) doesn't expire the Discord interaction (3s limit)
- Bot presence/status: Listening to `ah ah ah ah staying alive. staying alive..`
- Strict TypeScript configuration (`strict`, `noImplicitAny`, `strictNullChecks`, `noUnusedLocals`, `noUnusedParameters`, `noFallthroughCasesInSwitch`, `noImplicitReturns`)
- ESLint flat config with `@typescript-eslint` rules (`no-explicit-any`, 4-space indentation, single quotes, semicolons, trailing commas)
- Prettier configuration (4 spaces, single quotes, trailing commas, LF line endings)
- `pnpm` as package manager with locked `pnpm-lock.yaml`

### Scripts
- `pnpm start` — run bot with `nodemon` + `ts-node` (auto-restarts on file changes)
- `pnpm build` — compile TypeScript to `dist/`
- `pnpm start:prod` — run compiled bot from `dist/`
- `pnpm typecheck` — `tsc --noEmit`
- `pnpm lint` — ESLint on `src/`
- `pnpm lint:fix` — ESLint auto-fix
- `pnpm format` — Prettier format
- `pnpm format:check` — Prettier check

### Requirements
- Node.js v18 or newer
- pnpm
- Discord account with Administrator/Manage Server permissions
- Bot token and Application ID from Discord Developer Portal
