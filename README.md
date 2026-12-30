# <img src="icons/icon128.png" alt="Twitch Drop Tracker icon" width="32" height="32" align="absmiddle" /> Twitch Drop Tracker

A Chrome extension for the [Twitch Drops Campaigns](https://www.twitch.tv/drops/campaigns) page that helps you cut through noise and catch drops for games you actually care about.

## Features

- **On-Page Campaign Filtering & Controls (`/drops/campaigns`)**: Automatically hides ignored games across reloads and SPA navigations; injects mutually exclusive **Follow** / **Ignore** controls associated with each game row without toggling Twitch's accordion; falls back to DOM parsing when logged out.
- **Popup Dashboard & Temporary View Toggles**: Shows active campaigns for followed games with end dates, drop progress pills, click-to-scroll deep links, and **Watch** buttons opening Drops-enabled streams; includes in-memory page toggles (**Temporarily show hidden** and **Temporarily only show followed**) that reset on page refresh.
- **Tab-Free Background Scanning & Notifications**: Manual **Refresh** button and configurable periodic background scans (`chrome.alarms`, default 30 min) query Twitch's GraphQL API using your logged-in session cookie without opening a tab; updates the toolbar badge (purple, or amber when expiring soon) and sends desktop notifications for newly active followed campaigns.
- **Visual Status Highlights (Popup & Campaigns Page)**: Purple glow on followed games with uncollected watch-time drops, amber border glow and countdown for uncollected campaigns ending within 48 hours (stackable), and dimming with a `Collected` pill once all watch-time drops are claimed or 100% earned (excluding sub-only drops).
- **Dedicated Settings Page**: Instant auto-save controls for filtering, notifications, and scan interval; searchable **Followed** and **Ignored** game lists with manual add, move/remove with inline **Undo**, live `Active drop` badges, sharded `chrome.storage.sync` persistence, and JSON export/import backup.

## Local Development & Build

This extension uses strict TypeScript, `esbuild`, and Vitest with `jsdom` (Manifest V3). Compiled output is written to `dist/`.

```bash
npm install
npm run build            # Dev build into dist/ (stamped version_name + "(Dev)" label)
npm run build:release    # Clean release build into dist/ for Chrome Web Store
npm run package:release  # Build release and create release/twitch-drop-tracker-v<version>.zip
npm run watch            # Watch TS/assets and re-stamp dist/manifest.json on rebuild
npm run typecheck        # Run strict TypeScript typechecking
npm test                 # Run Vitest unit tests
```

## Loading in Chrome

1. Run `npm run build` to generate the `dist/` directory. (Dev builds append `(Dev)` to the extension name so they can sit side by side with a release install, and stamp `version_name` as `<version> (<short-sha>[*] • HH:MM:SS)` so each rebuild is easy to spot in `chrome://extensions`.)
2. Open Google Chrome and navigate to `chrome://extensions`.
3. Toggle **Developer mode** on in the top-right corner.
4. Click **Load unpacked** and select the `dist/` directory.
5. Click the puzzle-piece Extensions icon in Chrome's toolbar and **pin** **Twitch Drop Tracker (Dev)** so its icon stays visible.
6. After making code edits, rebuild (`npm run build` or leave `npm run watch` running), click the **Reload** icon on the extension card in `chrome://extensions`, and refresh any open Twitch tab so the updated content script attaches.

## Status

Version `0.3.0` (Manifest V3) — **Feature-complete through Phase 5**. All core requirements (`REQ-01`–`REQ-09`) are implemented and verified, along with follow-up UX enhancements including campaign end dates in the popup, clearer per-game row controls, temporary followed-only filtering, and refreshed extension icons.

- **Automated checks**: Strict TypeScript typechecking (`npm run typecheck`) and **180 passing unit/`jsdom` tests across 12 test suites** (`background`, `campaignEvaluator`, `content`, `domParser`, `manifestVersion`, `normalize`, `options`, `popup`, `rowVisibility`, `sanitizeFixture`, `storage`, `twitchGql`). GitHub Actions CI (`.github/workflows/ci.yml`) runs `typecheck`, `test`, and `build:release` on pushes to `main` and pull requests.
- **Fixtures**: See [docs/FIXTURES.md](docs/FIXTURES.md) for capturing and sanitizing live Twitch DOM/GQL payloads (`scripts/sanitizeFixture.mjs`).
- **Architecture & history**: See [docs/DESIGN.md](docs/DESIGN.md) for the specification, data contracts, and phase-by-phase progress tracker.
