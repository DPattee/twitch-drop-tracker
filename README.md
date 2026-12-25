# Twitch Drop Tracker

A Chrome extension for the [Twitch Drops Campaigns](https://www.twitch.tv/drops/campaigns) page that helps you cut through noise and catch drops for games you actually care about.

## Planned Features

- **Campaign Filtering**: Add filters directly to `https://www.twitch.tv/drops/campaigns` to hide games you are not interested in.
- **Active Campaign Notifications**: Follow specific games and receive browser notifications whenever a followed game has an active Drops campaign.

## Local Development & Build

This extension uses strict TypeScript, `esbuild`, and Vitest (Manifest V3). Compiled output is written to `dist/`.

```bash
npm install
npm run build      # One-off production build into dist/
npm run watch      # Rebuild dist/ on source and asset changes
npm run typecheck  # Run strict TypeScript typechecking
npm test           # Run Vitest unit tests
```

## Loading in Chrome

1. Run `npm run build` to generate the `dist/` directory.
2. Open Google Chrome and navigate to `chrome://extensions`.
3. Toggle **Developer mode** on in the top-right corner.
4. Click **Load unpacked** and select the `dist/` directory (`/Users/x-caiver/github/twitch-drop-tracker/dist`).
5. Click the puzzle-piece Extensions icon in Chrome's toolbar and **pin** **Twitch Drop Tracker** so its icon stays visible.
6. After making code edits, rebuild (`npm run build` or leave `npm run watch` running), click the **Reload** icon on the extension card in `chrome://extensions`, and refresh any open Twitch tab so the updated content script attaches.

## Status

This project is in active development. See [docs/DESIGN.md](docs/DESIGN.md) for the approved architecture, data contracts, and phased implementation plan.
