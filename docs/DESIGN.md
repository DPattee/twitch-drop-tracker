# Twitch Drop Tracker — Design & Implementation Specification

| Field | Value |
|---|---|
| **Project** | `twitch-drop-tracker` (Chrome Extension, Manifest V3) |
| **Current Version** | `0.3.0` (SemVer source of truth in `package.json`; stamped into `dist/manifest.json` at build time) |
| **Status** | Implemented — Feature-complete through Phase 5 |
| **Toolchain** | TypeScript (strict) · `esbuild` · Vitest · `jsdom` · `@types/chrome` |
| **Build Output** | `dist/` (loaded unpacked in `chrome://extensions`) |
| **Visual Overview** | [Spacefast Design Plan](https://twitch-drop-tracker-design-implementation-plan.space.fast/) *(private team Space)* |
| **Last Updated** | 2026-12-29 |

---

## Orchestrator Execution Protocol

> **How future Antigravity Orchestrator conversations should work through this document:**

1. **Read Sections 1–3 before touching code.** Section 1 locks the requirements and architectural invariants. Section 2 locks the exact TypeScript interfaces, storage keys, GQL contracts, and CSS classes. Do not re-debate decided items unless a Section 6 trigger occurs.
2. **Execute strictly in dependency order:**
   - **Sequential spine:** `Phase 0` → `Phase 1`
   - **Parallelizable after Phase 1:** `Phase 2` (GQL + Service Worker) and `Phase 3` (DOM Parser + Content Script) touch disjoint files and may run concurrently via subagents.
   - **Parallelizable after Phase 1 (verify against Phase 2 & 3 message contracts):** `Slice 4A` (Popup UI) and `Slice 4B` (Settings Page) touch disjoint files and may run concurrently.
   - **Final gate:** `Phase 5` (Clean build, full test pass, manual Chrome QA matrix).
3. **One phase/slice per unit of work.** Run that slice's exact **Exit Gate Commands** and confirm exit code `0` before marking it complete in the **Progress Tracker** (Section 3.2).
4. **Update checkboxes in `docs/DESIGN.md` as slices land** so the next Orchestrator session can resume cleanly from the first unchecked slice.
5. **Respect repository hygiene:**
   - Never delete/modify unrelated files.
   - Never add dependencies not listed in Phase 0 without user confirmation.
   - Never commit or push automatically unless the user asks in that conversation.
6. **When blocked, stop and re-plan.** If any condition in **Section 6 (Hard Stops & Re-plan Triggers)** occurs, stop immediately and report the finding instead of improvising a workaround.

---

## 1. Requirements & Locked Invariants

### 1.1 Functional Requirements

| ID | User Goal | Acceptance Criteria |
|---|---|---|
| `REQ-01` | When the Campaigns page is open, automatically hide rows for games marked as `hide` / `ignore` | On `https://www.twitch.tv/drops/campaigns`, when `enableFiltering === true`, every campaign row matching an `ignored` game receives `.tdt-hidden-row` (`display: none !important`). Persists across reloads and SPA navigations. |
| `REQ-02` | For each game row, have a `follow / ignore` control | Every campaign row renders two compact, mutually exclusive game-level toggle buttons (`Follow`/`Following` and `Ignore`/`Ignored` or `Un-ignore`). Clicking either stops propagation/default so Twitch's accordion never toggles, updates sharded `chrome.storage.sync`, and re-reconciles immediately. |
| `REQ-03` | Plugin menu has temporary view toggles (`show hidden`, `only followed`) that only last until the page is refreshed | Popup displays `Temporarily show hidden (N)` (`SET_TEMP_SHOW_HIDDEN`) and `Temporarily only show followed` (`SET_TEMP_ONLY_FOLLOWED`, toggling to `Show all games`) in a 2-column control row when on `/drops/campaigns`. The two modes are mutually exclusive (managed in `src/content/rowVisibility.ts`). Revealed ignored rows get `.tdt-temp-revealed` (dashed border + `Hidden` pill + `Un-ignore`). Both flags live strictly in memory inside the content script — never persisted — and reset to `false` on reload or leaving `/drops/campaigns`. **Deep-link unhide side effect:** invoking `scrollToGame` (via popup card, notification, or `#tdt-game=...` deep link) on a currently hidden row clears `tempOnlyFollowed` and sets `tempShowHidden = true` in memory so the target row is visible before scrolling. |
| `REQ-04` | Plugin menu has a Settings page listing all followed and ignored games with `un-follow` / `un-ignore` buttons | Dedicated `options.html` tab opened from the popup **Settings** button. Instant auto-save, shared search filter, manual “Add game” input, separate **Followed Games** and **Ignored Games** lists with `Un-follow` / `Un-ignore` (+ secondary Move action), inline **Undo** toast on removal, JSON import/export, and live sync via `chrome.storage.onChanged`. |
| `REQ-05` | `followed` items with an open campaign appear in the plugin menu list | Popup renders active (`status === "ACTIVE"` and `msRemaining > 0` when `endAt` is valid/parseable) campaigns for `followed` games, sorted: ending `<48h` & uncollected → other uncollected → all collected / neutral at bottom. Clicking a card focuses an existing `/drops/campaigns` tab (`SCROLL_TO_GAME` with `{ gameKey, campaignId }`) or opens a new tab with `#tdt-game=<key>&tdt-campaign=<id>` scrolled to that campaign (clearing the `#tdt-` hash after scrolling); secondary **Watch** icon opens Drops-enabled streams (`https://www.twitch.tv/directory/category/<slug>?filter=drops`, search fallback if slug absent). |
| `REQ-06` | A `refresh` button in the plugin menu scans the Campaigns page for `followed` entries without loading the Campaigns page in a browser tab | Clicking **Refresh** sends `REFRESH_CAMPAIGNS` to the service worker, which queries `https://gql.twitch.tv/gql` using Twitch's `auth-token` cookie (no tab opened), caches snapshot in `chrome.storage.local`, updates the **campaign-based** toolbar badge (counting active followed *campaigns* with uncollected watch-time drops, not deduplicated by game), and notifies open `/drops/campaigns` tabs. Periodic `chrome.alarms` scan (default 30 min) uses the same code path. |
| `REQ-07` | If a `followed` game has an active campaign with an item not yet collected, its name should glow | Apply `.tdt-glow-followed` (purple text-glow) to the game name in **both** the popup list and `/drops/campaigns` when active (`status === "ACTIVE"` and `msRemaining > 0` when `endAt` is valid/parseable) and uncollected. Suppressed if `allCollected === true`. |
| `REQ-08` | Game campaigns where all items are collected should be dimmed | When all watch-time drops are claimed (`allCollected && unclaimedEarnedWatchDrops === 0`), apply `.tdt-dimmed` (~45% opacity, hover raises readability) and a `Collected` pill (`.tdt-pill-collected`) in **both** the popup list and `/drops/campaigns`. When all watch-time drops are 100% earned but still unclaimed (`allCollected && unclaimedEarnedWatchDrops > 0`), suppress both glows and render a `Ready to claim` pill (`.tdt-pill-claim`) **without** dimming so the user does not miss claimable rewards. |
| `REQ-09` | Game campaigns with uncollected items ending in the next 48 hours should glow | Apply `.tdt-glow-expiring` (warm amber/orange border & box-shadow glow) and an amber `Ends in Xh` pill in **both** the popup list and `/drops/campaigns` when `hasUncollected && 0 < msRemaining <= 48h`. Stacks cleanly with `REQ-07` when a followed game is also ending soon. |

### 1.2 Locked Architectural Invariants

- **Hybrid data strategy:** Twitch web GraphQL API (`gql.twitch.tv/gql`) via the logged-in session cookie is primary for background Refresh, collected-item status, and exact end times. DOM parsing on `/drops/campaigns` is the fallback for row discovery, hiding, and visible end-date parsing when GQL is unavailable or the user is logged out.
  - **DOM fallback date scope & localization:** `parseFallbackEndDate` is scoped to **English-only** month names and weekday prefixes (Twitch GQL covers all Twitch locales with ISO timestamps). When a visible DOM date string lacks an explicit timezone suffix, it resolves in the **user's local timezone** (instead of defaulting to UTC). Numeric slash dates (`A/B(/YYYY)`) disambiguate `MM/DD` vs `DD/MM` via unambiguous values (`> 12`), range-level disambiguation across start/end tokens, and finally `Intl.DateTimeFormat(locale).formatToParts(...)` day-vs-month ordering.
- **Collected-drop definition:**
  - Evaluate **watch-time drops (`timeBasedDrops`) only**. Subscription-only / `eventBasedDrops` are excluded from collected math (`ignoredSubDropCount` is informational only).
  - A watch-time drop counts as **collected** when **any** of the following holds:
    1. `isClaimed === true`, **OR**
    2. `requiredMinutesWatched > 0 && currentMinutesWatched >= requiredMinutesWatched` (100% earned & ready to claim), **OR**
    3. Every benefit ID in `benefitEdges[].benefit.id` appears in `Inventory.gameEventDrops` with `lastAwardedAt >= campaign.startAt`.
  - **Zero watch-drop neutrality:** If `totalWatchDrops === 0` (e.g., sub-only campaign), then `hasUncollected = false`, `allCollected = false`, `shouldDim = false`, and both glows are `false`.
- **Game-level preference scope:** `followed` and `ignored` are tracked **per game**, not per individual campaign, and are mutually exclusive.
- **48-hour threshold:** `ENDING_SOON_MS = 48 * 60 * 60 * 1000` (`172_800_000`). Triggers only when `hasUncollected === true` and `0 < msRemaining <= ENDING_SOON_MS`.
- **Visual precedence & stacking:**
  - `allCollected === true` → `.tdt-dimmed` only (both glows forced `false`).
  - `hasUncollected === true`: `.tdt-glow-followed` (if followed) and `.tdt-glow-expiring` (if `isEndingSoon`) apply independently and **stack** when both are true.
- **Degraded-mode fallback rules (no matching GQL `CampaignSnapshot`, `logged_out`, or `detailsUnavailable`):**
  - `REQ-01`, `REQ-02`, `REQ-03` (row hiding with `.tdt-hidden-row`, Follow/Ignore controls with `.tdt-controls-followed`/`.tdt-controls-ignored`, Temp Show Hidden / Temp Only Followed): remain **fully active** using synced `GamePreference`.
  - `REQ-08` (`shouldDim`): forced **`false`** (cannot verify all watch-time drops are collected without GQL inventory).
  - `REQ-09` (`shouldGlowExpiring`): forced **`false`** (unknown-status rows must never falsely glow amber with `.tdt-glow-expiring` or `.tdt-pill-urgent`).
  - `REQ-07` (`shouldGlowFollowed`): forced **`false`** (consistent with `REQ-09`: glows require confirmed uncollected watch-time drops; followed rows retain `.tdt-controls-followed` purple accent and the active `"Following"` button).
  - **Unified active check (`isCampaignActive`):** All active-campaign consumers (evaluation, popup list, toolbar badge, notifications, notification seeding, Options `"Active drop"` badges, and content row tie-breaking) use `isCampaignActive(campaign, nowMs)` (`status === "ACTIVE"` and `endAt` is unparseable or `> nowMs`).
  - **Informational fallback pills (both `/drops/campaigns` and popup):** When drop collection status is unavailable (`detailsUnavailable: true` / `isDropStatusUnknown: true`), render a plain `.tdt-pill` `"Drop status unknown"` badge and, if `endAt`/`fallbackEndAt` resolves within `0 < msRemaining <= 48h`, a non-urgent plain `.tdt-pill` `"Ends in Xh"` badge (never `.tdt-pill-urgent` or `.is-urgent`).
- **Storage boundaries:**
  - `chrome.storage.sync`: `ExtensionSettings` + sharded `GamePreference[]` records (each shard strictly `<= 6500` UTF-8 bytes to stay safely beneath Chrome's `8192`-byte `QUOTA_BYTES_PER_ITEM` limit).
  - **Serialized write queue, diff-only shard writes, coalescing & quota guards:** All `chrome.storage.sync` read-modify-write operations execute sequentially through an in-process mutex (`withSyncLock` using unlocked internal readers/writers to prevent deadlocks). Concurrent `setGamePreference` / `removeGamePreference` calls coalesce into a single batched read-modify-write, and `writeGamePreferencesUnlocked` skips unchanged active shards (still clearing shrinking tail shards with `[]` before `remove` so cold-wake service workers observe `oldValue` in `onStorageChanged`). `GamePreference` fields are sanitized (`key` and `displayName` capped at `200` chars, `slug` at `200` chars, `twitchGameId` at `64` chars), single-item shard sizes are guarded against `8,192` bytes, and total sync payload size (`tdt_settings` + `tdt_games_meta` + shards) is checked against Chrome's `102,400`-byte `QUOTA_BYTES` limit before calling `chrome.storage.sync.set` (throwing `SyncQuotaError` on overflow).
  - **Serialized notification-map updates (`withNotifiedLock`):** `markCampaignsNotified` runs inside an in-process mutex (`withNotifiedLock`) so concurrent scans, notification-toggle seeding, and newly-followed seeding cannot overwrite each other in `chrome.storage.local`.
  - **Non-resurrecting metadata backfill & `twitchGameId` deduplication:** Background `backfillGameMetadata` applies updates via `patchExistingGamePreferences`, which re-reads current synced preferences inside `withSyncLock` and skips any key removed while a scan was in flight. When Twitch renames a game sharing an existing `twitchGameId`, `backfillGameMetadata`, `setGamePreference`, `mergeGamePreferences`, and manual add in Options update the single canonical record (removing stale duplicate keys) instead of creating conflicting `followed`/`ignored` entries.
  - **Deterministic JSON import & scan-interval clamping:** `mergeGamePreferences` and JSON backup import deduplicate by `key` and `twitchGameId` using newest-`updatedAt` conflict resolution (imported entries lacking a positive `updatedAt` default to `0` so newer local edits win). `normalizeScanInterval` maps `scanIntervalMinutes` onto `0 | 15 | 30 | 60` (positive values map to the nearest of `15`, `30`, `60`, preventing tiny floats such as `0.001` from snapping to `0` or injecting custom `<option>` elements).
  - **Graceful UI quota/rate-limit handling:** `content.ts` (`.tdt-toast` rendered via `textContent` + immediate re-reconcile) and `options.ts` (`setFeedback` while keeping undo state and UI inputs consistent with storage) catch sync quota and `MAX_WRITE_OPERATIONS_PER_MINUTE` rejections instead of throwing unhandled rejections.
  - `chrome.storage.local`: `CampaignCache` (`tdt_campaign_cache` / `tdt_campaign_cache_incognito`) + `tdt_notified_campaigns` / `tdt_notified_campaigns_incognito` (partitioned by `chrome.extension.inIncognitoContext` under `"incognito": "split"`; entries older than 30 days are pruned on write unless the campaign is still `ACTIVE` in the latest cache). Never store campaign snapshots or notification maps in `sync`.
  - Notification lifecycle: notifications fire for newly discovered active followed campaigns with uncollected watch-time drops (including expiring campaigns, which do not fire a separate expiring-only notification); enabling `enableNotifications` (`false -> true`) or newly following a game seeds matching currently `ACTIVE` cached campaign IDs into `tdt_notified_campaigns` to prevent burst spam (reconstructing shard unions across changed `tdt_games_*` keys); scans with more than 3 newly discovered campaigns cap output at 2 individual notifications + 1 summary notification (`MAX_NOTIFICATIONS_PER_SCAN = 3`) while marking all discovered IDs notified; `chrome.notifications.onClicked` focuses/opens `/drops/campaigns` even if the campaign is no longer cached and always calls `chrome.notifications.clear(notificationId)`.
  - Legacy `v0.1.0` migration: On first read/install, migrate top-level `enableFiltering` and `enableNotifications` keys into `tdt_settings` if `tdt_settings` is absent.
- **Permissions & security invariants:**
  - `permissions`: `["storage", "cookies", "alarms", "notifications"]`
  - `host_permissions`: `["https://www.twitch.tv/*", "https://gql.twitch.tv/*"]`
  - `"incognito": "split"`: isolates incognito service workers, cookie stores, and local campaign/notification cache keys (`getCampaignCacheKey()`, `getNotifiedCampaignsKey()`) so regular-session Twitch cookies and Drops progress never leak into incognito windows.
  - `"cookies"` privacy & Chrome Web Store justification: used exclusively to read Twitch's `auth-token` cookie in memory for `https://gql.twitch.tv/gql` `Authorization: OAuth <token>` requests (supporting optional `storeId` in split incognito contexts); never logged, persisted to storage, or transmitted to any third-party endpoint.
  - Do **NOT** request broad `"tabs"` permission (`host_permissions` for `https://www.twitch.tv/*` already grants Twitch tab URL access).
  - Never log, persist, or send Twitch's `auth-token` cookie anywhere except the `Authorization: OAuth <token>` header to `https://gql.twitch.tv/gql`.
  - Never render untrusted Twitch text with `innerHTML`; always use `textContent` and DOM APIs.
- **Toolchain & bundle rules:**
  - TypeScript (`strict: true`, `target: "ES2022"`, `moduleResolution: "bundler"`).
  - `esbuild` outputs to `dist/` (`background.js` as ESM with `"type": "module"`, `content.js` as **IIFE** for MV3 content-script compatibility, `popup/popup.js` and `options/options.js` as ESM).
  - `package.json` (`version`) is the single SemVer source of truth; `scripts/build.mjs` and `scripts/manifestVersion.mjs` stamp `dist/manifest.json` on every build and `--watch` rebuild without ever mutating the tracked `manifest.json`.
  - Vitest runs pure unit and `jsdom` tests without touching Chrome runtime.

---

## 2. Canonical Contracts

### 2.1 Domain Types (`src/shared/types.ts`)

```ts
export type GamePreferenceStatus = "followed" | "ignored";

export interface GamePreference {
  /** Normalized key derived from displayName via normalizeGameKey(). */
  key: string;
  /** Human-readable display name shown in Popup and Settings. */
  displayName: string;
  status: GamePreferenceStatus;
  /** Backfilled from Twitch GQL when matched; checked first during lookup. */
  twitchGameId?: string;
  /** Twitch directory slug (e.g. "valorant") for Drops-enabled Watch links. */
  slug?: string;
  updatedAt: number;
}

export interface ExtensionSettings {
  enableFiltering: boolean;
  enableNotifications: boolean;
  /** Background polling interval in minutes (0 = manual only). Default: 30. */
  scanIntervalMinutes: number;
}

export interface WatchDropStatus {
  id: string;
  name: string;
  requiredMinutesWatched: number;
  currentMinutesWatched: number;
  isClaimed: boolean;
  /** True when isClaimed || currentMinutesWatched >= requiredMinutesWatched || benefitAwarded. */
  isCollected: boolean;
}

export interface CampaignSnapshot {
  id: string;
  name: string;
  status: "ACTIVE" | "UPCOMING" | "EXPIRED";
  gameId: string;
  gameKey: string;
  gameName: string;
  gameSlug?: string;
  startAt: string; // ISO-8601
  endAt: string;   // ISO-8601
  /** Watch-time drops only; subscription-only drops are excluded. */
  watchDrops: WatchDropStatus[];
  /** Informational count of excluded sub-only / event-based drops. */
  ignoredSubDropCount: number;
  /** True when Stage 2 failed to load drop details for an unexpanded active campaign. */
  detailsUnavailable?: boolean;
}

export interface EvaluatedCampaign {
  campaign: CampaignSnapshot;
  preference: GamePreferenceStatus | "neutral";
  /** True when status === "ACTIVE" and (endAt is invalid/unparseable or msRemaining > 0). */
  isActive: boolean;
  totalWatchDrops: number;
  collectedWatchDrops: number;
  claimedWatchDrops: number;
  unclaimedEarnedWatchDrops: number;
  hasUncollected: boolean;
  allCollected: boolean;
  msRemaining: number;
  /** hasUncollected && msRemaining > 0 && msRemaining <= 48h. */
  isEndingSoon: boolean;
  /** isActive && !shouldDim && preference === "followed" && hasUncollected. */
  shouldGlowFollowed: boolean;
  /** !shouldDim && isEndingSoon. */
  shouldGlowExpiring: boolean;
  /** allCollected && totalWatchDrops > 0 && unclaimedEarnedWatchDrops === 0. */
  shouldDim: boolean;
}

export interface CampaignCache {
  fetchedAt: number;
  source: "gql";
  authState: "authenticated" | "logged_out" | "error";
  errorMessage?: string;
  partialFailure?: boolean;
  warningMessage?: string;
  lastAttemptedAt?: number;
  lastErrorAt?: number;
  campaigns: CampaignSnapshot[];
}

export interface GamesMeta {
  version: 2;
  shardCount: number;
  updatedAt: number;
}

export interface BadgeSummary {
  count: number;
  hasExpiring: boolean;
}

export interface BackupPayload {
  version: 2;
  exportedAt: string;
  settings: ExtensionSettings;
  games: GamePreference[];
}
```

### 2.2 Runtime & Tab Message Union (`src/shared/messages.ts`)

```ts
import type { CampaignCache } from "./types";

export interface PageStatusResponse {
  ok: true;
  url: string;
  pathname: string;
  isDropsCampaignsPage: boolean;
  hiddenCount: number;
  visibleCount: number;
  followedCount: number;
  nonFollowedCount: number;
  tempShowHidden: boolean;
  tempOnlyFollowed: boolean;
}

export interface RefreshCampaignsResponse {
  ok: true;
  cache: CampaignCache;
}

export type RuntimeRequest =
  | { type: "GET_PAGE_STATUS" }
  | { type: "SET_TEMP_SHOW_HIDDEN"; enabled: boolean }
  | { type: "SET_TEMP_ONLY_FOLLOWED"; enabled: boolean }
  | { type: "SCROLL_TO_GAME"; gameKey: string; campaignId?: string }
  | { type: "REFRESH_CAMPAIGNS" }
  | { type: "CAMPAIGN_DATA_UPDATED"; fetchedAt: number }
  | { type: "FOCUS_OR_OPEN_CAMPAIGNS"; gameKey?: string; campaignId?: string };
```

`SCROLL_TO_GAME` responds with `{ ok: true, found: boolean, queued: boolean }`.

### 2.3 Storage Key Contract (`src/shared/storage.ts`)

| Storage Area | Key | Value Type | Notes |
|---|---|---|---|
| `sync` | `tdt_settings` | `ExtensionSettings` | Defaults: `{ enableFiltering: true, enableNotifications: false, scanIntervalMinutes: 30 }` |
| `sync` | `tdt_games_meta` | `GamesMeta` | `{ version: 2, shardCount, updatedAt }` |
| `sync` | `tdt_games_<index>` | `GamePreference[]` | 0-indexed shards; each UTF-8 serialized item `<= 6500` bytes; remove tail shards where `index >= shardCount` |
| `local` | `tdt_campaign_cache` *(or `tdt_campaign_cache_incognito`)* | `CampaignCache` | Written by service worker on every scan; partitioned by `inIncognitoContext` |
| `local` | `tdt_notified_campaigns` *(or `tdt_notified_campaigns_incognito`)* | `Record<string, number>` | `campaignId -> notifiedAtMs`; partitioned by `inIncognitoContext`; entries older than 30 days are pruned on write unless the campaign is still `ACTIVE` in the latest cache |

Legacy `v0.1.0` keys migrated and removed after successful write to `tdt_settings`:
- `enableFiltering` (boolean)
- `enableNotifications` (boolean)

### 2.4 Twitch GraphQL Contract (`src/shared/twitchGql.ts`)

- **Endpoint:** `POST https://gql.twitch.tv/gql`
- **Headers:**
  - `Client-Id: kimne78kx3ncx6brgo4mv6wki5h1ko` (Twitch's public web client ID)
  - `Authorization: OAuth <auth-token>` (from `chrome.cookies.get({ url: "https://www.twitch.tv", name: "auth-token" })`)
  - `Content-Type: application/json`
- **Timeout & bounded retries:**
  - Every `fetch` request is guarded by an `AbortController` timeout (`DEFAULT_GQL_TIMEOUT_MS = 15_000`).
  - Transient failures (`HTTP 429`, `HTTP 5xx`, network errors, and timeouts/`AbortError`) are retried up to `MAX_GQL_RETRIES = 2` times using `Retry-After` (seconds or HTTP-date, clamped to `30_000` ms) when present, or exponential backoff (`500ms * 2^attempt`).
  - `HTTP 401` and `logged_out` errors fail immediately without retries.
- **Stage 1 (single batched POST of 2 operations):**
  1. `ViewerDropsDashboard` — active campaigns list (id, name, status, game `{ id, name, slug }`, `startAt`, `endAt`, `timeBasedDrops`, `eventBasedDrops`) and `currentUser.login`.
  2. `Inventory` — `currentUser.inventory { dropCampaignsInProgress { ... timeBasedDrops ... } gameEventDrops { id, lastAwardedAt } }`.
  *(Unused fields `boxArtURL`, `owner`, and `self.isAccountConnected` are intentionally omitted from all 3 queries.)*
- **Stage 2 (batched POSTs of up to 25 operations per request):**
  - For every `ACTIVE` campaign in Stage 1 that is **not** already fully expanded in `dropCampaignsInProgress` or `ViewerDropsDashboard`, request `DropCampaignDetails` (`channelLogin` / `dropID`) to retrieve its complete `timeBasedDrops` and `eventBasedDrops` definitions.
  - **Missing `viewerLogin` guard:** If `currentUser.login` is absent/empty while unexpanded active campaigns exist, Stage 2 network requests are skipped and affected campaigns are flagged `detailsUnavailable: true` with `partialFailure: true` on `CampaignCache`.
  - **Partial Stage 2 failure tracking:** Non-auth Stage 2 batch failures or per-campaign envelope errors/`null` `dropCampaign` results preserve Stage 1 campaigns while marking affected unexpanded campaigns `detailsUnavailable: true` and setting `partialFailure: true` + `warningMessage` on `CampaignCache` (surfaced as `.banner.warning` in the popup).
- **Error classification & cache lifecycle:**
  - Missing `auth-token` cookie, HTTP `401`, or GQL error message indicating unauthenticated/invalid token → `authState: "logged_out"`.
  - Network failure, timeout, non-2xx (non-401), invalid JSON, or missing expected root shapes → `authState: "error"` with human-readable `errorMessage`, **preserving the prior successful `fetchedAt`** (and prior `campaigns`) while recording `lastAttemptedAt` and `lastErrorAt`.
  - **`chrome.cookies.onChanged` invalidation:** Watches `auth-token` on `twitch.tv` / `*.twitch.tv` scoped to the current profile's `cookie.storeId` (`isCookieInCurrentStore` via `chrome.cookies.getAllCookieStores()`, ignoring transient `cause === "overwrite"` removal events) to clear cached user progress on logout and invalidate + trigger a fresh scan on login/account switch without ever logging or persisting the cookie value or cross-invalidating incognito/regular caches.

### 2.5 CSS Class & Theme Token Contract (`content.css` & `popup.css`)

| Class | Meaning | Visual Spec |
|---|---|---|
| `.tdt-hidden-row` | Ignored game while filtering on & `!tempShowHidden` | `display: none !important;` |
| `.tdt-temp-revealed` | Ignored game while `tempShowHidden === true` | Dashed border (`1px dashed rgba(173, 173, 184, 0.55)`), `opacity: 0.78` |
| `.tdt-glow-followed` | Followed + active + uncollected watch-time drops (`REQ-07`) | Applied to game name: `color: #e4ccff; text-shadow: 0 0 8px rgba(169, 112, 255, 0.95), 0 0 18px rgba(145, 71, 255, 0.55);` |
| `.tdt-glow-expiring` | Uncollected watch-time drops + `<= 48h` left (`REQ-09`) | Applied to row/card: `border: 1px solid rgba(255, 179, 0, 0.85) !important; box-shadow: 0 0 12px rgba(255, 160, 0, 0.45), inset 0 0 10px rgba(255, 160, 0, 0.12);` |
| `.tdt-dimmed` | All watch-time drops collected (`REQ-08`) | `opacity: 0.45; filter: saturate(0.5);` (`:hover { opacity: 0.78; }`); suppresses both glows |
| `.tdt-pill` / `.tdt-pill-urgent` / `.tdt-pill-collected` / `.tdt-pill-claim` / `.tdt-pill-hidden` | Status pills | Compact `999px` badges for drop count (`1/3 drops`), `Ends in Xh`, `Collected`, `Ready to claim` / `N ready to claim`, `Sub-only drops`, `Drop status unknown`, and `Hidden` |
| `.tdt-controls-followed` / `.tdt-controls-ignored` | Row control bar accent | Left border accent (`#9147ff` followed, muted gray ignored) on `.tdt-row-controls` |
| `.tdt-row-game-label` | Row game header strip | Compact `▲ <Game Name>` indicator associating `.tdt-row-controls` with its campaign row |
| `.tdt-toast` | Content error toast | Fixed bottom-right error notification rendered via `textContent` on sync quota/rate-limit rejections |
| `.campaign-end-date` / `.campaign-end-date.is-urgent` | Popup end date label | Compact formatted end date (`Ends Dec 28`, amber when `<48h` uncollected) with full-date tooltip |
| `.tdt-focus-pulse` | Scroll target feedback from popup click / notification | Short keyframe purple ring pulse on the target row |

### 2.6 Build & Versioning Contract (`scripts/manifestVersion.mjs` & `scripts/build.mjs`)

| Field / Behavior | Dev Builds (`npm run build` / `npm run watch`) | Release Builds (`npm run build:release`) |
|---|---|---|
| `version` | `<baseVersion>.<gitCommitCount>` (e.g., `0.3.0.27`); falls back to `<baseVersion>` | `<baseVersion>` (e.g., `0.3.0`) |
| `version_name` | `<baseVersion> (<shortSha>[*] • HH:MM:SS)` (e.g., `0.3.0 (0c49a16 • 20:53:26)`) | Omitted (Chrome displays clean `version`) |
| `name` / `action.default_title` | Appends ` (Dev)` for side-by-side install visibility (e.g., `Twitch Drop Tracker (Dev)`) | Kept clean (no ` (Dev)` suffix) |
| `sourcemap` | Enabled in `--watch` mode (`isWatch && !isRelease`) | Disabled |

- **`version` validation:** Base version from `package.json` must be 1–4 dot-separated integers in `0..65535`. Dev builds append the total git commit count (`git rev-list --count HEAD`) only when the base version has fewer than 4 segments and `0 <= commitCount <= 65535`; otherwise they fall back to `<baseVersion>`.
- **`version_name` formatting:** Uses local 24-hour zero-padded `HH:MM:SS`, appends `*` to the short git SHA when `git status --porcelain` is non-empty, and falls back to `local` when git SHA is unavailable. Placed immediately after `version` in `dist/manifest.json` and stripped on release builds.
- **Side-by-side dev naming:** `applyDevDisplayName()` appends ` (Dev)` idempotently to both `manifest.name` and `manifest.action.default_title` without double-appending if already present.
- **Watch mode re-stamping:** A debounced esbuild `onEnd` plugin (`createManifestStampPlugin`, 50ms shared debounce) across all 4 entrypoints re-stamps `dist/manifest.json` on every successful rebuild (skipping the redundant initial build). `package.json`, `manifest.json`, and static assets are also watched, and static asset syncs never copy the raw source `manifest.json` over the stamped output.
- **Tests & typing:** Unit tests live in `tests/manifestVersion.test.ts` with matching declarations in `scripts/manifestVersion.d.mts`.

---

## 3. Dependency Graph & Progress Tracker

### 3.1 Phase Dependency Graph

```mermaid
flowchart LR
  P0["Phase 0\nTooling & Manifest"] --> P1["Phase 1\nShared Core & Tests"]
  P1 --> P2["Phase 2\nGQL Client & Service Worker"]
  P1 --> P3["Phase 3\nDOM Parser & Content Script"]
  P2 --> P4A["Slice 4A\nPopup UI"]
  P3 --> P4A
  P1 --> P4B["Slice 4B\nSettings Page"]
  P4A --> P5["Phase 5\nIntegration & Manual QA"]
  P4B --> P5
```

### 3.2 Implementation Progress Tracker

Update each row from `[ ]` to `[x]` only after its Exit Gate passes.

| Status | Slice | Scope | Primary Owner | Exit Gate |
|---|---|---|---|---|
| `[x]` | **Phase 0** | TypeScript + `esbuild` + Vitest + `manifest.json` + `.gitignore` + `README.md` | Sequential | `npm run typecheck && npm run build` |
| `[x]` | **Phase 1** | `types.ts`, `messages.ts`, `normalize.ts`, `storage.ts`, `campaignEvaluator.ts` + unit tests | Sequential | `npm run typecheck && npm test` |
| `[x]` | **Phase 2** | `twitchGql.ts`, `background.ts` (removes `background.js`) + `twitchGql.test.ts` | Parallelizable w/ Phase 3 | `npm run typecheck && npm test && npm run build` |
| `[x]` | **Phase 3** | `domParser.ts`, `content.ts`, `content.css` (removes `content.js`, `content.css`) + `domParser.test.ts` | Parallelizable w/ Phase 2 | `npm run typecheck && npm test && npm run build` |
| `[x]` | **Slice 4A** | `popup.html`, `popup.css`, `popup.ts` (removes `popup.js`) | Parallelizable w/ Slice 4B | `npm run typecheck && npm test && npm run build` |
| `[x]` | **Slice 4B** | `options.html`, `options.css`, `options.ts` (removes `options.js`) | Parallelizable w/ Slice 4A | `npm run typecheck && npm test && npm run build` |
| `[x]` | **Phase 5** | Clean build, Chrome unpacked load, full manual QA across `REQ-01`–`REQ-09` & logged-out state | Final Gate | All automated & manual checks pass |

---

## 4. Detailed Phased Slices

### Phase 0 — Toolchain, Build Pipeline & Manifest

- **Goal:** Establish strict TypeScript, `esbuild` bundling to `dist/`, Vitest test runner, and updated MV3 `manifest.json` without breaking the repo structure.
- **Depends On:** None (baseline `177c2e7`).
- **Files:**
  - `[NEW]` `package.json` — devDeps: `typescript`, `esbuild`, `vitest`, `@types/chrome`, `jsdom`. Scripts: `build`, `build:release`, `package:release`, `watch`, `typecheck`, `test`.
  - `[NEW]` `tsconfig.json` — `strict: true`, `target: "ES2022"`, `module: "ESNext"`, `moduleResolution: "bundler"`, `noEmit: true`, `types: ["chrome", "vitest/globals"]` (or explicit imports in tests).
  - `[NEW]` `vitest.config.ts` — include `tests/**/*.test.ts`.
  - `[NEW]` `scripts/build.mjs` — cleans `dist/`, builds 4 entry points via `esbuild`:
    - `src/background/background.ts` → `dist/background.js` (`format: "esm"`)
    - `src/content/content.ts` → `dist/content.js` (`format: "iife"`)
    - `src/popup/popup.ts` → `dist/popup/popup.js` (`format: "esm"`)
    - `src/options/options.ts` → `dist/options/options.js` (`format: "esm"`)
    - Supports `--watch` / `--release`, copies static assets (`icons/`, `src/content/content.css` → `dist/content.css`, `src/popup/{popup.html,popup.css}` → `dist/popup/`, `src/options/{options.html,options.css}` → `dist/options/`), and stamps `dist/manifest.json` via `scripts/manifestVersion.mjs` (never copying raw `manifest.json` over it; see Section 2.6).
  - `[NEW]` `scripts/packageZip.mjs` — validates a release `dist/manifest.json` and writes `release/twitch-drop-tracker-v<version>.zip`.
  - `[NEW]` `scripts/sanitizeFixture.mjs` (+ `.d.mts`) & `docs/FIXTURES.md` — CLI/library sanitizer and capture workflow for live Twitch DOM/GQL test fixtures.
  - `[NEW]` `.github/workflows/ci.yml` — runs `npm ci`, `npm run typecheck`, `npm test`, and `npm run build:release` on pushes to `main` and pull requests.
  - `[NEW]` `.gitignore` — ignore `node_modules/`, `dist/`, `release/`, and `.DS_Store`.
  - `[MODIFY]` `manifest.json` — version `0.3.0`, `"incognito": "split"`, `permissions`: `["storage", "cookies", "alarms", "notifications"]`, `host_permissions`: `["https://www.twitch.tv/*", "https://gql.twitch.tv/*"]`, `"background": { "service_worker": "background.js", "type": "module" }`, paths to `content.js`, `content.css`, `popup/popup.html`, `options/options.html`.
  - `[MODIFY]` `README.md` — document `npm install`, `npm run build`, `npm run watch`, `npm test`, and loading `dist/` in `chrome://extensions`.
- **Note for Phase 0 build script:** Until Phases 2–4 create the `.ts` entry points, keep stub or minimal pass-through entries if validating `npm run build` in Phase 0, OR create minimal compiling `.ts` shells that Phase 2–4 populate (preferred: avoids deleting `.js` prematurely).
- **Exit Gate Commands:**
  ```bash
  npm install
  npm run typecheck
  ```
- **Done Criteria:** `package.json`, `tsconfig.json`, `vitest.config.ts`, `scripts/build.mjs`, `.gitignore`, and `manifest.json` are in place; `npm run typecheck` exits `0`.

---

### Phase 1 — Shared Core Modules & Unit Tests

- **Goal:** Implement all pure domain logic, types, message contracts, and sharded `chrome.storage` wrapper with full unit-test coverage.
- **Depends On:** Phase 0.
- **Files:**
  - `[NEW]` `src/shared/types.ts` — exact interfaces from Section 2.1.
  - `[NEW]` `src/shared/messages.ts` — exact message union from Section 2.2.
  - `[NEW]` `src/shared/normalize.ts`:
    - `normalizeGameKey(name: string): string` — Unicode NFKD diacritic stripping, lowercase, trim, normalize punctuation/apostrophes, collapse internal whitespace.
    - `matchGamePreference(game: { id?: string; name: string }, prefs: Record<string, GamePreference>): GamePreference | undefined` — checks `twitchGameId` match first, falls back to `normalizeGameKey(game.name)`.
    - `formatTimeRemaining(ms: number): string` — returns `"Ended"`, `"< 1m"`, `"45m"`, `"4h 12m"`, `"1d 18h"`, `"5d"`.
    - `formatRelativeTime(timestampMs: number, nowMs?: number): string` — returns `"just now"`, `"4m ago"`, `"2h ago"`, etc. for popup timestamp.
    - `formatEndDate(endAt, nowMs?, options?)` / `formatEndDateFull(endAt, options?)` — compact end-date label (`"Dec 28"`, `"Jan 5, 2027"`) and full tooltip date/time for popup cards.
  - `[NEW]` `src/shared/storage.ts`:
    - Constants: `DEFAULT_SETTINGS`, `ALLOWED_SCAN_INTERVALS`, `MAX_SHARD_BYTES = 6500`, `MAX_SYNC_ITEM_BYTES = 8192`, `MAX_SYNC_TOTAL_BYTES = 102400`, `NOTIFIED_TTL_MS = 30 * 24 * 60 * 60 * 1000`.
    - Error & locking helpers: `SyncQuotaError`, `formatStorageErrorMessage(err)`, `withSyncLock(fn)`, `withNotifiedLock(fn)`, `normalizeScanInterval(value)`.
    - Incognito-split key helpers: `isIncognitoContext()`, `getCampaignCacheKey()`, `getNotifiedCampaignsKey()`.
    - Pure exported helpers: `sanitizeGamePreference(entry)`, `dedupePreferencesByTwitchGameId(entries)`, `packShards(entries, maxBytes?)`, `unpackShards(shards)`, `pruneNotifiedMap(raw, nowMs, activeCampaignIds?)`.
    - Settings API: `getSettings()`, `saveSettings(partial)`, `resetSettings()`, `migrateLegacySettings()`.
    - Game prefs API: `getGamePreferences()`, `setGamePreference(entry)`, `removeGamePreference(key)`, `replaceAllGamePreferences(entries)` (deduped by `twitchGameId`), `mergeGamePreferences(entries)`, `patchExistingGamePreferences(patches)` (diff-only active shard writes, shrinking tail `[]` clear + `remove`, in-flight mutation coalescing).
    - Local cache API: `getCampaignCache()`, `saveCampaignCache(cache)`, `getNotifiedCampaignIds(nowMs?, activeCampaignIds?)`, `markCampaignsNotified(ids, nowMs?, activeCampaignIds?)` (serialized via `withNotifiedLock`).
    - `onStorageChanged(cb)` helper subscribing to `chrome.storage.onChanged`.
  - `[NEW]` `src/shared/campaignEvaluator.ts` — pure functions (zero Chrome API calls):
    - `ENDING_SOON_MS = 48 * 60 * 60 * 1000`.
    - `isCampaignActive(campaign, nowMs?): boolean`
    - `evaluateCampaign(campaign, prefs, nowMs): EvaluatedCampaign`
    - `evaluateAllCampaigns(campaigns, prefs, nowMs): EvaluatedCampaign[]`
    - `getActiveFollowedCampaigns(evaluated): EvaluatedCampaign[]` (filtered to `preference === "followed" && item.isActive`, sorted expiring `<48h` → other uncollected → all collected / neutral).
    - `getBadgeSummary(evaluated): BadgeSummary` (`count` = active followed campaigns with `hasUncollected === true`, `hasExpiring` = any of those has `isEndingSoon === true`).
  - `[NEW]` `tests/normalize.test.ts`
  - `[NEW]` `tests/storage.test.ts` — includes 500+ synthetic games verifying every serialized shard is strictly `< 8192` bytes, stale tail shard removal, round-trip integrity, and `v0.1.0` migration using mocked `chrome.storage`.
  - `[NEW]` `tests/campaignEvaluator.test.ts` — covers `REQ-07`/`REQ-08`/`REQ-09`: claimed vs 100% earned, sub-only drop exclusion, zero watch-drop neutrality, `47h59m` vs `48h01m` boundary, stacked glows, popup sort order, and badge summary.
- **Exit Gate Commands:**
  ```bash
  npm run typecheck && npm test
  ```
- **Done Criteria:** All Phase 1 unit tests pass with exit code `0`.

---

### Phase 2 — Twitch GQL Client & Background Service Worker

- **Goal:** Implement tab-free Twitch GraphQL fetching, inventory evaluation, periodic scanning via `chrome.alarms`, toolbar badge updates, desktop notifications, and runtime message routing.
- **Depends On:** Phase 1. *(Can run in parallel with Phase 3.)*
- **Files:**
  - `[NEW]` `src/shared/twitchGql.ts`:
    - `getTwitchAuthToken(storeId?): Promise<string | null>` via `chrome.cookies.get({ url: "https://www.twitch.tv", name: "auth-token", storeId? })`.
    - `TwitchGqlError`, `GqlFetchOptions`, `GqlFetchResult`, `fetchCampaignsWithDiagnostics(...)`.
    - `parseGqlResponses(dashboardData, inventoryData, detailsData): CampaignSnapshot[]` (pure exported parser for tests; handles `dropCampaignsInProgress` overlap, `gameEventDrops` award matching where `lastAwardedAt >= startAt`, `isClaimed || currentMinutesWatched >= requiredMinutesWatched`, and null/missing fields defensively).
    - `fetchActiveCampaignsAndInventory(authToken: string): Promise<CampaignSnapshot[]>` — Stage 1 batched POST (`ViewerDropsDashboard` + `Inventory`), Stage 2 batched POSTs of max 25 `DropCampaignDetails` ops.
    - Classifies failures cleanly into `logged_out` vs `error`.
  - `[NEW]` `src/background/background.ts`
  - `[DELETE]` `src/background.js`
  - `[NEW]` `tests/twitchGql.test.ts`, `tests/background.test.ts` — fixture and service-worker lifecycle tests covering active campaigns, overlapping progress + `gameEventDrops` claims, multi-campaign games, sub-only drops, retries/timeouts, cookie store isolation, stale-ACTIVE filtering, and notification seeding/batching.
- **Service Worker Behaviors:**
  - `onInstalled` / `onStartup`: migrate defaults, configure alarm `"tdt-periodic-scan"` (`scanIntervalMinutes`, cleared when `0`; preserved without resetting timer on `onStartup` when `periodInMinutes` already matches), update badge from existing cache, and schedule `"tdt-badge-refresh"` (`BADGE_REFRESH_ALARM_NAME`) for the next upcoming 48h or expiry transition (`computeNextBadgeTransitionMs`).
  - `runCampaignScan(trigger: "manual" | "alarm"): Promise<CampaignCache>`:
    - Deduplicates concurrent in-flight scans (shared promise) and guards against stale writes across auth-cookie transitions via `scanGeneration` / `latestInvalidation` / `restoreSupersededCache`.
    - Serializes async badge updates via `badgeUpdateSeq` and tracks shard state across changes via `knownShards`.
    - Backfills missing `twitchGameId` / `slug` on matched `GamePreference` records.
    - Saves `CampaignCache` to `chrome.storage.local` (under `getCampaignCacheKey()`).
    - Updates `chrome.action.setBadgeText` & `setBadgeBackgroundColor` using the **campaign-based** badge count (active followed *campaigns* with `hasUncollected === true`, not deduplicated by game; `#ffb300` amber if `hasExpiring`, `#9147ff` purple otherwise, empty string when `count === 0`) and updates `"tdt-badge-refresh"` alarm (which also triggers `updateBadgeFromState()` with zero network calls when fired).
    - When `enableNotifications === true`, creates one-time `chrome.notifications.create` notifications for newly discovered active (`item.isActive`) followed campaigns with `hasUncollected === true` (capped at `MAX_NOTIFICATIONS_PER_SCAN = 3`, batching `> 3` into 2 individual + 1 summary notification), recording all discovered IDs in `tdt_notified_campaigns` (serialized via `withNotifiedLock`) and retaining active campaign IDs past 30 days.
    - Sends `CAMPAIGN_DATA_UPDATED` to open `https://www.twitch.tv/drops/campaigns*` tabs (ignoring tabs without a listening receiver).
  - `chrome.notifications.onClicked`: focuses/opens `/drops/campaigns` (scrolled to that campaign's game when present in cache, or `/drops/campaigns` as fallback) and always calls `chrome.notifications.clear(notificationId)`.
  - `handleAuthCookieChanged`: ignores non-`auth-token`, non-Twitch, transient `overwrite`, and mismatched `cookie.storeId` events (`isCookieInCurrentStore`).
  - Handles `REFRESH_CAMPAIGNS` and `FOCUS_OR_OPEN_CAMPAIGNS` (reuses an existing `/drops/campaigns` tab when present and sends `SCROLL_TO_GAME`, or creates a new tab with `#tdt-game=<encodedKey>&tdt-campaign=<encodedCampaignId>` when `campaignId` is provided).
  - Reacts to `chrome.storage.onChanged` to immediately update badge and alarm schedule when preferences/settings change.
- **Exit Gate Commands:**
  ```bash
  npm run typecheck && npm test && npm run build
  ```
- **Done Criteria:** `tests/twitchGql.test.ts` passes and `dist/background.js` builds cleanly as ESM.

---

### Phase 3 — DOM Parser & Content Script (`/drops/campaigns`)

- **Goal:** Implement resilient row discovery, fallback end-date parsing, Follow/Ignore controls, row hiding, temporary reveal, purple/amber glows, dimming, and deep-link scrolling.
- **Depends On:** Phase 1. *(Can run in parallel with Phase 2.)*
- **Files:**
  - `[NEW]` `src/content/domParser.ts`:
    - `ParsedCampaignRow` type (`rowEl`, `titleEl`, `mountEl`, `gameName`, `gameKey`, `campaignName?`, `fallbackEndAt?`).
    - `findCampaignRowElements(root: ParentNode): ParsedCampaignRow[]` — uses semantic/structural heuristics inside `main` (accordion headers/buttons with game title, box art, and date range text) avoiding volatile hashed Twitch CSS classes.
    - `mountRowControls(row, state, handlers)` — idempotently mounts/updates `.tdt-row-controls` with `▲ <Game Name>` label (`.tdt-row-game-label`), status pills (`Hidden`, `Collected`, `Ready to claim`, `N ready to claim`, `Sub-only drops`, `Ends in Xh`, `Drop status unknown`, `1/3 drops`), and `Follow`/`Ignore` buttons handling `click`/`mousedown`/`pointerdown`/`pointerup` and `Enter`/`Space`.
    - `pruneOrphanedControls(activeControls, root?)` — removes stale sibling `.tdt-row-controls` elements when Twitch unmounts rows.
    - `parseFallbackEndDate(text: string, referenceNowMs?: number, options?: { locale?: string }): string | null` — parses visible English-format end-date ranges (e.g., `"Mon, Dec 28, 11:59 PM PST"`, ISO/slash dates) into ISO-8601 UTC strings when GQL data is absent/logged out. Resolves timezone-less dates in the user's local timezone, disambiguates `MM/DD` vs `DD/MM` slash dates (unambiguous `> 12`, range-level consistency, then `Intl.DateTimeFormat(locale).formatToParts(...)`), and documents English-only month/weekday fallback scope (Twitch GQL covers all Twitch locales).
  - `[NEW]` `src/content/rowVisibility.ts` — pure visibility helpers (`computeRowVisibility`, `applyTempShowHidden`, `applyTempOnlyFollowed`) enforcing mutual exclusivity between temporary view modes.
  - `[NEW]` `src/content/content.ts`
  - `[DELETE]` `src/content.js`
  - `[NEW]` `src/content/content.css`
  - `[DELETE]` `src/content.css`
  - `[NEW]` `tests/domParser.test.ts`, `tests/rowVisibility.test.ts`, `tests/content.test.ts` — `jsdom` fixtures verifying row discovery, game title extraction, fallback date parsing, mutual-exclusivity visibility state, idempotent control mounting, storage-error toast, observer lifecycle, deep links, and sibling control mirroring.
- **Content Script Behaviors:**
  - Lightweight SPA route detection (`window.navigation` `'navigatesuccess'`/`'navigate'` when available, plus `popstate`/`hashchange` and a minimal `1000ms` URL-check fallback only when `window.navigation` is absent, cleaned up on `pagehide` and via `cleanupContentScript()`).
  - `/drops/campaigns`-only `MutationObserver`: attaches via `attachObserver()` to `document.body ?? document.documentElement` (`{ childList: true, subtree: true }`, ignoring mutations inside `.tdt-root` / `.tdt-row-controls`) ONLY while on `/drops/campaigns` (zero `MutationObserver`s on non-Drops Twitch pages). Leaving `/drops/campaigns` calls `detachObserver()` to `disconnect()`, clears `reconcileTimer` and `activePulseTimer`, resets transient page state, and removes `.tdt-focus-pulse`.
  - Resets `tempShowHidden = false` and `tempOnlyFollowed = false` on page load and whenever navigating off `/drops/campaigns`.
  - `reconcilePage()` (100ms debounced, serialized via `inFlightReconcile` / `rerunRequested`):
    - Loads `ExtensionSettings`, `GamePreference` map, and `CampaignCache`.
    - Matches each DOM row to GQL `CampaignSnapshot`s (by `twitchGameId` / `gameKey`, disambiguating multi-campaign games by normalized `campaignName` exact/substring match, then `fallbackEndAt` proximity — smallest `|Date.parse(c.endAt) - Date.parse(row.fallbackEndAt)|` within 24 hours, breaking ties in favor of `isCampaignActive(c, nowMs)` — before falling back to `isCampaignActive` / first candidate), falling back to `fallbackEndAt` when GQL snapshot is missing. Stamps `data-tdt-game-key` and `data-tdt-campaign-id` on matched row elements.
    - Applies `.tdt-hidden-row` vs `.tdt-temp-revealed` (`REQ-01`, `REQ-03`).
    - Applies `.tdt-dimmed` (`REQ-08`), `.tdt-glow-followed` (`REQ-07`), `.tdt-glow-expiring` (`REQ-09`), and compact pills (`1/3 drops`, `Ends in Xh`, `Collected`, `Hidden`).
    - Injects/updates idempotent `.tdt-row-controls` (`Follow`/`Following`, `Ignore`/`Un-ignore`) with `stopPropagation()` (covering `click`, `mousedown`, `pointerdown`, and `pointerup`) and `preventDefault()` (`REQ-02`). Never uses `innerHTML` for Twitch strings.
    - When `.tdt-row-controls` is mounted as a sibling outside a `<button>` row, mirrors `.tdt-hidden-row`, `.tdt-temp-revealed`, and `.tdt-dimmed` onto the sibling control wrapper, and prunes orphaned `.tdt-row-controls` via `pruneOrphanedControls(activeControls, document)` when Twitch unmounts rows.
    - Respects `@media (prefers-reduced-motion: reduce)` in `content.css` by replacing the `.tdt-focus-pulse` animation with a static ring and disabling `.tdt-dimmed` / `.tdt-btn` transitions.
  - Handles `GET_PAGE_STATUS`, `SET_TEMP_SHOW_HIDDEN`, `SCROLL_TO_GAME` (queueing `{ gameKey, campaignId, expiresAt }` into `pendingDeepLink` with a 15s TTL and returning `{ ok: true, found, queued: true }` if rows haven't rendered yet), and initial `#tdt-game=<key>&tdt-campaign=<id>` deep-link hashes:
    - `scrollToGame` unhide side effect: if the target row is currently hidden (`.tdt-hidden-row`), clears `tempOnlyFollowed` and sets `tempShowHidden = true` in memory before scrolling with `.tdt-focus-pulse`.
    - `clearDeepLinkHash` clears `#tdt-game=...` / `#tdt-campaign=...` via `window.history.replaceState` after a successful deep-link scroll so page refreshes do not re-trigger the scroll.
  - Handles `CAMPAIGN_DATA_UPDATED` by re-running `reconcilePage()`.
  - If cache is missing/stale on first `/drops/campaigns` visit, triggers a non-blocking `REFRESH_CAMPAIGNS` request without delaying initial DOM hiding.
- **Exit Gate Commands:**
  ```bash
  npm run typecheck && npm test && npm run build
  ```
- **Done Criteria:** `tests/domParser.test.ts` passes and `dist/content.js` builds cleanly as IIFE alongside `dist/content.css`.

---

### Slice 4A — Popup Menu UI

- **Goal:** Build the compact, responsive 360px popup implementing `REQ-03`, `REQ-05`, `REQ-06`, `REQ-07`, `REQ-08`, and `REQ-09`.
- **Depends On:** Phase 1 (and message contracts from Phases 2 & 3). *(Can run in parallel with Slice 4B.)*
- **Files:**
  - `[MODIFY]` `src/popup/popup.html`
  - `[MODIFY]` `src/popup/popup.css`
  - `[NEW]` `src/popup/popup.ts`
  - `[DELETE]` `src/popup/popup.js`
- **UI Layout & Behaviors:**
  - **Header:** Brand + **Refresh** button (spin animation while disabled/scanning) + **Settings** button.
  - **Status & Page Controls:** Active tab status dot + text + `"Last updated Xm ago"` timestamp (with `title` tooltip showing `lastAttemptedAt` / `lastErrorAt` when present); conditional auth/error/partial-failure banner linking to `https://www.twitch.tv/login`; 2-column `.page-controls-row` containing **"Temporarily show hidden (N)"** (toggling to **"Re-hide ignored (N)"**) and **"Temporarily only show followed"** (toggling to **"Show all games"**), disabled with hint when not on `/drops/campaigns` or no matching rows exist.
  - **Active Followed Campaigns List:** Scrollable (`max-height: 280px`) list rendered via safe DOM APIs (no `innerHTML` for game/campaign names):
    - Valid ARIA card structure: non-interactive `<div class="campaign-card">` containing a sibling `<button type="button" class="campaign-card-trigger">` (title, subtitle, pills) and `<div class="campaign-card-aside">` (formatted end date `.campaign-end-date` via `formatEndDate` with `formatEndDateFull` tooltip + `<button type="button" class="watch-btn">`), avoiding nested interactive controls.
    - Quick link `#inventory-link` to `https://www.twitch.tv/drops/inventory` in the section header so users can claim earned drops immediately.
    - Purple `.tdt-glow-followed` on game name when uncollected (`REQ-07`).
    - Amber `.tdt-glow-expiring` card border + `Ends in Xh` pill (and `.campaign-end-date.is-urgent`) when uncollected & `<48h` (`REQ-09`).
    - Degraded-mode fallback pills when `detailsUnavailable === true`: plain `.tdt-pill` `"Drop status unknown"` and, when `0 < msRemaining <= 48h`, non-urgent plain `"Ends in Xh"` (no glows or dimming).
    - Distinguishes earned & ready-to-claim drops (`unclaimedEarnedWatchDrops > 0`, rendering `"Ready to claim"` **undimmed** when all drops are earned, or `"N ready to claim"` on partial progress, via `.tdt-pill-claim`) from fully claimed drops (`"Collected"` `.tdt-pill-collected` alongside `.tdt-dimmed`, `REQ-08`), and shows `"Sub-only drops"` when `totalWatchDrops === 0 && ignoredSubDropCount > 0`.
    - Clicking `.campaign-card-trigger` sends `FOCUS_OR_OPEN_CAMPAIGNS` with `{ gameKey, campaignId }`.
    - Secondary **Watch** button opens `https://www.twitch.tv/directory/category/<slug>?filter=drops` (fallback: Twitch search URL if `slug` absent).
    - Distinct empty states: no followed games yet vs. no currently active campaigns for followed games.
  - **Live Updates & Reduced Motion:**
    - Refreshes `#last-updated`, card `Ends in Xh` countdowns, and `<48h` / expiry boundary classes **in place** every `30_000ms` (via `data-tdt-fetched-at`, `data-tdt-end-at`, `data-tdt-card-end-at`, and `data-tdt-uncollected` attributes without calling `replaceChildren()` on `#campaigns-list`, preserving keyboard focus) and clears the interval on `pagehide`.
    - Respects `@media (prefers-reduced-motion: reduce)` in `popup.css` by disabling `.spinning` animation and UI transitions.
  - **Footer:** Compact Filtering/Notifications badges + **Open Drops Campaigns** primary button.
  - Subscribes to `chrome.storage.onChanged` for live updates while open.
- **Exit Gate Commands:**
  ```bash
  npm run typecheck && npm test && npm run build
  ```
- **Done Criteria:** `dist/popup/popup.html`, `dist/popup/popup.css`, and `dist/popup/popup.js` build cleanly with zero errors.

---

### Slice 4B — Settings Page UI

- **Goal:** Build the dedicated `options.html` page implementing `REQ-04` with instant auto-save, undo, manual add, and JSON backup/restore.
- **Depends On:** Phase 1. *(Can run in parallel with Slice 4A.)*
- **Files:**
  - `[MODIFY]` `src/options/options.html`
  - `[MODIFY]` `src/options/options.css`
  - `[NEW]` `src/options/options.ts`
  - `[DELETE]` `src/options/options.js`
- **UI Layout & Behaviors:**
  - **General Settings** (instant auto-save with transient `"Saved"` indicator and dedicated inline `#settings-feedback` error slot):
    - Enable campaign filtering on `/drops/campaigns`
    - Enable active campaign notifications
    - Background scan interval selector (`0` Manual only / `15` / `30` / `60` min, strictly clamped via `normalizeScanInterval`)
  - **Followed & Ignored Games:**
    - Search input filtering both lists live by display name.
    - Manual **Add game** input with `Add to Followed` and `Add to Ignored` buttons (normalizes key via `normalizeGameKey` and deduplicates by `twitchGameId` from `tdt_campaign_cache` / existing preferences).
    - Cache status bar (`#cache-status-text` + `#refresh-campaigns-btn`, refreshed every `30_000ms`) near `"Active drop"` badges displaying Twitch auth/partial-failure/last-scanned status (with `lastAttemptedAt` / `lastErrorAt` tooltip) and triggering `REFRESH_CAMPAIGNS`.
    - Responsive two-column layout (stacked on narrow screens):
      - **Followed Games (count):** display name, live `"Active drop"` badge if matching an active (`isCampaignActive`) campaign in `tdt_campaign_cache`, `Un-follow` button, secondary `Move to Ignored` button.
      - **Ignored Games (count):** display name, `Un-ignore` button, secondary `Move to Followed` button.
    - Inline **Undo** toast banner backed by a multi-step `undoStack` supporting sequential removals and `Clear All Games` restoration.
  - **Backup & Reset:**
    - `Export JSON` (downloads `twitch-drop-tracker-backup.json` matching `BackupPayload`).
    - `Import JSON` (validates schema, clamps `scanIntervalMinutes` to `0 | 15 | 30 | 60`, deduplicates by `key`/`twitchGameId`, and merges via `mergeGamePreferences` with newest `updatedAt` winning).
    - `Reset Settings` (toggles/interval only) and separate guarded `Clear All Games` (inline confirmation noting Undo availability).
  - Subscribes to `chrome.storage.onChanged` so Follow/Ignore clicks on an open `/drops/campaigns` tab appear live.
- **Exit Gate Commands:**
  ```bash
  npm run typecheck && npm test && npm run build
  ```
- **Done Criteria:** `dist/options/options.html`, `dist/options/options.css`, and `dist/options/options.js` build cleanly with zero errors.

---

### Phase 5 — Integration, Manual QA & Hardening

- **Goal:** Run a clean end-to-end build and test pass, verify the extension live in Chrome against all 9 requirements, and fix any selector/GQL/CSS edge cases uncovered.
- **Depends On:** Phases 0–3, Slice 4A, Slice 4B.
- **Automated Gate:**
  ```bash
  rm -rf dist && npm run typecheck && npm test && npm run build
  ```
- **Manual Chrome Verification Script:**
  1. Open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, select `dist/`. Confirm zero manifest/service-worker errors.
  2. Navigate to `https://www.twitch.tv/drops/campaigns`. Confirm `Follow`/`Ignore` buttons render on each row without toggling Twitch's accordion (`REQ-02`).
  3. Click `Ignore` on a game → row hides immediately; reload page → row remains hidden (`REQ-01`).
  4. Open popup on `/drops/campaigns` → click **Temporarily show hidden (N)** → ignored rows reappear with dashed outline & `Hidden` badge; refresh page → hidden again (`REQ-03`).
  5. Open **Settings** → confirm Followed and Ignored lists match, test search filter, `Un-follow` / `Un-ignore` + Undo, manual Add, JSON Export/Import, and verify changes reflect live on an open `/drops/campaigns` tab (`REQ-04`).
  6. Close all Twitch tabs → open popup and click **Refresh** → confirm active followed campaigns populate with no tab opened, timestamp & toolbar badge update (`REQ-05`, `REQ-06`).
  7. Click a followed campaign in popup → confirm `/drops/campaigns` opens/focuses and scrolls to that game. Click its **Watch** icon → confirm Drops-enabled directory opens (`REQ-05`).
  8. Inspect visual states across **both** popup and `/drops/campaigns`: purple name-glow for followed + uncollected (`REQ-07`), undimmed `Ready to claim` (`.tdt-pill-claim`) when 100% earned but unclaimed, dimmed ~45% with `Collected` pill once all watch-time drops are claimed (`REQ-08`), amber glow + `Ends in Xh` pill for uncollected ending `<48h` (`REQ-09`), stacked combo when followed + `<48h`, and `Sub-only drops` when `totalWatchDrops === 0 && ignoredSubDropCount > 0`.
  9. Test in a Chrome profile logged out of Twitch → confirm popup shows the “Log in to Twitch” banner gracefully and `/drops/campaigns` still hides ignored games via DOM fallback with non-urgent `"Drop status unknown"` pills.
  10. Test **Temporarily only show followed** (`Show all games` active label) and verify mutual exclusivity with **Temporarily show hidden** and reset on refresh.
  11. Verify **split incognito isolation**: log in on a regular window and stay logged out (or use a different account) in an incognito window; confirm cache, badges, and `auth-token` cookie change events never leak between contexts.
  12. Verify Stage 2 partial-failure warning banner and non-urgent `"Drop status unknown"` / `"Ends in Xh"` pills in both popup and Options cache status bar.
  13. Verify multi-step Undo and **Clear All Games** → Undo restoration in Options.
- **Done Criteria:** Automated gate exits `0` and all 13 manual checks pass. Mark Phase 5 `[x]` in Section 3.2.

---

## 5. Requirement Verification Matrix

| Req ID | Implementing Files | Automated Tests | Manual QA Step |
|---|---|---|---|
| `REQ-01` | `src/content/content.ts`, `src/content/domParser.ts`, `src/content/rowVisibility.ts`, `src/content/content.css`, `src/shared/storage.ts` | `tests/domParser.test.ts`, `tests/rowVisibility.test.ts`, `tests/content.test.ts`, `tests/storage.test.ts` | Step 3 |
| `REQ-02` | `src/content/content.ts`, `src/content/domParser.ts`, `src/content/content.css` | `tests/domParser.test.ts`, `tests/content.test.ts`, `tests/normalize.test.ts` | Step 2 |
| `REQ-03` | `src/content/content.ts`, `src/content/rowVisibility.ts`, `src/popup/popup.ts`, `src/popup/popup.html` | `tests/rowVisibility.test.ts`, `tests/content.test.ts`, `tests/popup.test.ts` | Steps 4, 10 |
| `REQ-04` | `src/options/options.ts`, `src/options/options.html`, `src/options/options.css`, `src/shared/storage.ts` | `tests/options.test.ts`, `tests/storage.test.ts`, `tests/normalize.test.ts` | Steps 5, 13 |
| `REQ-05` | `src/popup/popup.ts`, `src/background/background.ts`, `src/shared/campaignEvaluator.ts` | `tests/campaignEvaluator.test.ts`, `tests/popup.test.ts`, `tests/background.test.ts` | Steps 6–7 |
| `REQ-06` | `src/shared/twitchGql.ts`, `src/background/background.ts`, `src/popup/popup.ts` | `tests/twitchGql.test.ts`, `tests/background.test.ts`, `tests/popup.test.ts`, `tests/sanitizeFixture.test.ts` | Steps 6, 11–12 |
| `REQ-07` | `src/shared/campaignEvaluator.ts`, `src/content/content.ts`, `src/content/content.css`, `src/popup/popup.ts`, `src/popup/popup.css` | `tests/campaignEvaluator.test.ts`, `tests/content.test.ts`, `tests/popup.test.ts` | Step 8 |
| `REQ-08` | `src/shared/campaignEvaluator.ts`, `src/content/content.ts`, `src/content/domParser.ts`, `src/content/content.css`, `src/popup/popup.ts`, `src/popup/popup.css` | `tests/campaignEvaluator.test.ts`, `tests/domParser.test.ts`, `tests/content.test.ts`, `tests/popup.test.ts` | Step 8 |
| `REQ-09` | `src/shared/campaignEvaluator.ts`, `src/content/domParser.ts`, `src/content/content.ts`, `src/content/content.css`, `src/popup/popup.ts`, `src/popup/popup.css` | `tests/campaignEvaluator.test.ts`, `tests/domParser.test.ts`, `tests/popup.test.ts` | Steps 8–9 |
| Build & Release | `scripts/build.mjs`, `scripts/manifestVersion.mjs`, `scripts/packageZip.mjs`, `.github/workflows/ci.yml` | `tests/manifestVersion.test.ts` | Step 1 |

---

## 6. Hard Stops & Re-plan Triggers

Stop execution and consult the user rather than improvising if any of the following occurs:

1. **Twitch GQL rejection:** Live `https://gql.twitch.tv/gql` rejects raw GraphQL query bodies (e.g., enforces persisted-query SHA-256 hashes only) or requires a `Client-Integrity` header. Capture and sanitize live fixtures via [FIXTURES.md](FIXTURES.md).
2. **DOM incompatibility:** Live `https://www.twitch.tv/drops/campaigns` renders campaign rows inside Shadow DOM or uses virtualized recycling lists that break `domParser.ts` row discovery / hiding. Capture and sanitize live markup via [FIXTURES.md](FIXTURES.md).
3. **Sync quota / rate limiting (mitigated — monitor at scale):** `storage.ts` now handles typical limits via `withSyncLock`, diff-only active shard writes, in-flight mutation coalescing, pre-write `102,400`-byte checks (`SyncQuotaError`), and UI error feedback. Re-plan only if real usage still hits `MAX_WRITE_OPERATIONS_PER_MINUTE` or `QUOTA_BYTES` despite those guards.
4. **Additional permissions:** Any feature appears to require a Chrome permission outside `["storage", "cookies", "alarms", "notifications"]` or host permission outside `["https://www.twitch.tv/*", "https://gql.twitch.tv/*"]`.
5. **Test/verification failures persisting twice:** Fix once; if the same verification fails a second time, hand back / re-plan.
