# Twitch Drop Tracker

A Chrome extension for the [Twitch Drops Campaigns](https://www.twitch.tv/drops/campaigns) page that helps you cut through noise and catch drops for games you actually care about.

## Planned Features

- **Campaign Filtering**: Add filters directly to `https://www.twitch.tv/drops/campaigns` to hide games you are not interested in.
- **Active Campaign Notifications**: Follow specific games and receive browser notifications whenever a followed game has an active Drops campaign.

## Local Development & Testing

This extension uses plain HTML, CSS, and JavaScript (Manifest V3) with no build step required.

1. Open Google Chrome and navigate to `chrome://extensions`.
2. Toggle **Developer mode** on in the top-right corner.
3. Click **Load unpacked** and select this repository folder (`/Users/x-caiver/github/twitch-drop-tracker`).
4. Click the puzzle-piece Extensions icon in Chrome's toolbar and **pin** **Twitch Drop Tracker** so its icon stays visible.
5. Click the **Twitch Drop Tracker** icon to open the popup:
   - Verify the popup displays the current tab status and settings summary.
   - Click **Settings** to open the options page in a new tab, toggle either checkbox, click **Save Settings**, and reopen the popup to confirm the summary updates.
6. Visit `https://www.twitch.tv/` (or `https://www.twitch.tv/drops/campaigns`):
   - Open DevTools Console (`Cmd+Option+J` on macOS) and confirm you see `[Twitch Drop Tracker] Active on ...`.
   - Reopen the popup and verify the status dot turns green (`Active on twitch.tv` or `Active on Drops Campaigns`).
7. After making code edits, click the **Reload** (circular arrow) icon on the extension card in `chrome://extensions` and refresh any open Twitch tab so the updated content script attaches.

## Status

This project is in early development. See [docs/DESIGN.md](docs/DESIGN.md) for the approved architecture, data contracts, and phased implementation plan.

