# Capturing & Sanitizing Live Twitch Fixtures

`tests/domParser.test.ts` and `tests/twitchGql.test.ts` rely on static fixtures so CI runs offline without Twitch credentials. When Twitch updates its `/drops/campaigns` markup or GraphQL response shape, refresh a fixture using the sanitizer script instead of committing raw responses.

> **Never commit raw cookies, `Authorization` headers, `auth-token` values, `Client-Integrity` tokens, or personal user IDs/logins.**

## 1. Twitch GQL Responses (`tests/twitchGql.test.ts`)

1. Open `https://www.twitch.tv/drops/campaigns` while logged in and open Chrome DevTools → **Network**.
2. Filter by `gql`, reload the page, and locate the `POST https://gql.twitch.tv/gql` batch responses for `ViewerDropsDashboard`, `Inventory`, and `DropCampaignDetails`.
3. Copy the response JSON body (never the request headers) into a temporary file outside the repo, e.g. `/tmp/raw-gql.json`.
4. Sanitize it:
   ```bash
   node scripts/sanitizeFixture.mjs --type gql /tmp/raw-gql.json /tmp/clean-gql.json
   ```
5. Review `/tmp/clean-gql.json` to confirm no tokens, emails, or account identifiers remain (`currentUser.id`, `currentUser.login`, and `currentUser.displayName` are redacted).
6. Trim the payload down to the minimal campaigns/drops needed to reproduce the schema change and fold it into `tests/twitchGql.test.ts`.
7. Delete the temporary files (`/tmp/raw-gql.json`, `/tmp/clean-gql.json`) and run `npm test`.

## 2. Campaigns Page DOM (`tests/domParser.test.ts`)

1. On `https://www.twitch.tv/drops/campaigns`, wait for campaign rows to render, open DevTools → **Elements**, right-click `<main>`, and select **Copy → Copy outerHTML**.
2. Save it to `/tmp/raw-dom.html`.
3. Sanitize it:
   ```bash
   node scripts/sanitizeFixture.mjs --type dom /tmp/raw-dom.html /tmp/clean-dom.html
   ```
   This extracts `<main>…</main>`, strips `<script>`, `<style>`, `<noscript>`, HTML comments, inline `on*=` handlers, user-identifying `data-*` attributes, and token-like strings.
4. Keep only 1–2 representative campaign rows, replace box-art URLs with placeholder filenames if desired, and add the fixture to `tests/domParser.test.ts`.
5. Delete the temporary files and run `npm test`.
