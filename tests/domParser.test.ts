// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  findCampaignRowElements,
  mountRowControls,
  parseFallbackEndDate,
  pruneOrphanedControls
} from "../src/content/domParser";

describe("parseFallbackEndDate", () => {
  const refNow = Date.UTC(2026, 11, 25, 18, 0, 0); // Dec 25, 2026 18:00 UTC

  it("parses date ranges with explicit timezone abbreviations using the end date", () => {
    // Mon, Dec 28, 11:59 PM PST -> 2026-12-29T07:59:00.000Z
    expect(
      parseFallbackEndDate("Mon, Dec 21 - Mon, Dec 28, 11:59 PM PST", refNow)
    ).toBe("2026-12-29T07:59:00.000Z");

    // Dec 21, 9:00 AM - Dec 28, 11:59 PM UTC
    expect(
      parseFallbackEndDate("Dec 21, 9:00 AM - Dec 28, 11:59 PM UTC", refNow)
    ).toBe("2026-12-28T23:59:00.000Z");

    // EDT (UTC-4)
    expect(parseFallbackEndDate("Jul 1 - Jul 5, 2026 8:00 PM EDT", refNow)).toBe(
      "2026-07-06T00:00:00.000Z"
    );

    // CET (UTC+1)
    expect(parseFallbackEndDate("Dec 28, 2026 6:30 PM CET", refNow)).toBe(
      "2026-12-28T17:30:00.000Z"
    );

    // JST (UTC+9)
    expect(parseFallbackEndDate("Dec 28, 2026 9:00 AM JST", refNow)).toBe(
      "2026-12-28T00:00:00.000Z"
    );
  });

  it("handles explicit year formats including slash and en-dash ranges in local time", () => {
    expect(parseFallbackEndDate("Dec 21 – Dec 28, 2026", refNow)).toBe(
      new Date(2026, 11, 28, 23, 59, 59).toISOString()
    );
    expect(parseFallbackEndDate("12/21/2026 - 12/28/2026", refNow)).toBe(
      new Date(2026, 11, 28, 23, 59, 59).toISOString()
    );
    expect(parseFallbackEndDate("2026-12-21 - 2026-12-28", refNow)).toBe(
      new Date(2026, 11, 28, 23, 59, 59).toISOString()
    );
  });

  it("resolves timezone-less timestamps in local time while honoring explicit UTC suffixes", () => {
    expect(parseFallbackEndDate("Dec 28, 2026 11:59 PM", refNow)).toBe(
      new Date(2026, 11, 28, 23, 59, 0).toISOString()
    );
    expect(parseFallbackEndDate("Dec 28, 2026 11:59 PM UTC", refNow)).toBe(
      "2026-12-28T23:59:00.000Z"
    );
  });

  it("disambiguates DD/MM vs MM/DD slash dates by value, range context, and locale", () => {
    // Unambiguous DD/MM (day > 12)
    expect(parseFallbackEndDate("21/12/2026 - 28/12/2026", refNow)).toBe(
      new Date(2026, 11, 28, 23, 59, 59).toISOString()
    );

    // Range-disambiguated DD/MM (15/12 proves day-first across range)
    expect(parseFallbackEndDate("05/12/2026 - 15/12/2026", refNow)).toBe(
      new Date(2026, 11, 15, 23, 59, 59).toISOString()
    );
    expect(parseFallbackEndDate("15/11/2026 - 05/12/2026", refNow)).toBe(
      new Date(2026, 11, 5, 23, 59, 59).toISOString()
    );

    // Ambiguous slash dates guarded by locale day-vs-month ordering
    expect(
      parseFallbackEndDate("05/06/2026", refNow, { locale: "en-US" })
    ).toBe(new Date(2026, 4, 6, 23, 59, 59).toISOString());
    expect(
      parseFallbackEndDate("05/06/2026", refNow, { locale: "en-GB" })
    ).toBe(new Date(2026, 5, 5, 23, 59, 59).toISOString());
  });

  it("infers year rollover cleanly for yearless Dec -> Jan ranges", () => {
    expect(
      parseFallbackEndDate("Mon, Dec 21 - Tue, Jan 5, 11:59 PM UTC", refNow)
    ).toBe("2027-01-05T23:59:00.000Z");

    const earlyJan = Date.UTC(2027, 0, 2, 12, 0, 0);
    expect(
      parseFallbackEndDate("Mon, Dec 21 - Tue, Jan 5, 11:59 PM UTC", earlyJan)
    ).toBe("2027-01-05T23:59:00.000Z");
  });

  it("extracts an end date when embedded inside larger row text", () => {
    const rowText =
      "VALORANT VCT Masters Drops Mon, Dec 21 - Mon, Dec 28, 11:59 PM UTC Details";
    expect(parseFallbackEndDate(rowText, refNow)).toBe(
      "2026-12-28T23:59:00.000Z"
    );
  });

  it("returns null for invalid or non-date strings", () => {
    expect(parseFallbackEndDate("", refNow)).toBeNull();
    expect(parseFallbackEndDate("VALORANT", refNow)).toBeNull();
    expect(parseFallbackEndDate("1/3 drops", refNow)).toBeNull();
    expect(parseFallbackEndDate("Watch for 2 hours", refNow)).toBeNull();
    expect(parseFallbackEndDate("Feb 30, 2026", refNow)).toBeNull();
    expect(parseFallbackEndDate("13/13/2026", refNow)).toBeNull();
    expect(parseFallbackEndDate("25/14/2026", refNow)).toBeNull();
    expect(parseFallbackEndDate("Not a date at all", refNow)).toBeNull();
  });
});

describe("findCampaignRowElements", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
  });

  it("discovers Twitch-like accordion rows inside main, skips nav/header, and avoids nested <button> mountEl", () => {
    document.body.innerHTML = `
      <header>
        <button aria-expanded="false">
          <img src="logo.png" alt="Twitch" />
          <h3>Header Menu</h3>
        </button>
      </header>
      <nav>
        <button aria-expanded="false">
          <img src="icon.png" alt="Nav" />
          <h3>Sidebar Item</h3>
        </button>
      </nav>
      <main>
        <h1>Drops &amp; Rewards</h1>
        <section>
          <h2>All Campaigns</h2>
          <div class="accordion-item" data-testid="row-1">
            <div class="accordion-header">
              <button aria-expanded="false" class="hashed-tw-btn-xyz">
                <img src="box1.jpg" alt="VALORANT" />
                <div>
                  <h3>VALORANT™</h3>
                  <p>VCT Masters Drops</p>
                  <span>Mon, Dec 21 - Mon, Dec 28, 11:59 PM UTC</span>
                </div>
              </button>
            </div>
            <div class="accordion-panel">Reward details</div>
          </div>
          <div class="accordion-item" data-testid="row-2">
            <div role="button" aria-expanded="false" class="hashed-tw-div-abc">
              <img src="box2.jpg" alt="Tom Clancy's Rainbow Six" />
              <div>
                <h4>Tom Clancy’s Rainbow Six® Siege</h4>
                <p>Winter Event</p>
                <span>Dec 22 – Dec 30, 2026</span>
              </div>
            </div>
          </div>
        </section>
      </main>
    `;

    const rows = findCampaignRowElements(document);
    expect(rows).toHaveLength(2);

    expect(rows[0].gameName).toBe("VALORANT™");
    expect(rows[0].gameKey).toBe("valorant");
    expect(rows[0].campaignName).toBe("VCT Masters Drops");
    expect(rows[0].fallbackEndAt).toBe("2026-12-28T23:59:00.000Z");
    expect(rows[0].mountEl.tagName).not.toBe("BUTTON");
    expect(rows[0].mountEl.closest("button")).toBeNull();
    expect(rows[0].rowEl.getAttribute("data-testid")).toBe("row-1");

    expect(rows[1].gameName).toBe("Tom Clancy’s Rainbow Six® Siege");
    expect(rows[1].gameKey).toBe("tom clancys rainbow six siege");
    expect(rows[1].campaignName).toBe("Winter Event");
    expect(rows[1].fallbackEndAt).toBe(
      new Date(2026, 11, 30, 23, 59, 59).toISOString()
    );
    expect(rows[1].mountEl.tagName).not.toBe("BUTTON");
    expect(rows[1].mountEl.closest("button")).toBeNull();
    expect(rows[1].rowEl.getAttribute("data-testid")).toBe("row-2");
  });

  it("deduplicates rows and ignores controls inside .tdt-root", () => {
    document.body.innerHTML = `
      <main>
        <div class="row-wrapper">
          <button aria-expanded="true">
            <img src="box.jpg" alt="Rust" />
            <h3>Rust</h3>
            <span>Dec 21 - Dec 28, 2026</span>
          </button>
          <div class="tdt-root tdt-row-controls">
            <button type="button" class="tdt-btn">Follow</button>
          </div>
        </div>
      </main>
    `;

    const firstPass = findCampaignRowElements(document);
    expect(firstPass).toHaveLength(1);
    expect(firstPass[0].gameName).toBe("Rust");
    expect(firstPass[0].gameKey).toBe("rust");
  });
});

describe("mountRowControls", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
  });

  it("is idempotent, updates labels and pills in place, and invokes only latest handler once", () => {
    document.body.innerHTML = `
      <main>
        <div class="row">
          <button aria-expanded="false" id="accordion-trigger">
            <img src="box.jpg" alt="Rust" />
            <h3>Rust</h3>
            <span>Dec 21 - Dec 28, 2026</span>
          </button>
        </div>
      </main>
    `;

    const [row] = findCampaignRowElements(document);
    const parentClick = vi.fn();
    row.rowEl.addEventListener("click", parentClick);

    const follow1 = vi.fn();
    const ignore1 = vi.fn();
    const follow2 = vi.fn();
    const ignore2 = vi.fn();
    const follow3 = vi.fn();
    const ignore3 = vi.fn();

    mountRowControls(
      row,
      {
        preference: "neutral",
        isTempRevealed: false,
        shouldDim: false,
        isEndingSoon: true,
        msRemaining: 2 * 60 * 60 * 1000,
        totalWatchDrops: 3,
        collectedWatchDrops: 1,
        gameName: "Rust"
      },
      { onToggleFollow: follow1, onToggleIgnore: ignore1 }
    );

    mountRowControls(
      row,
      {
        preference: "followed",
        isTempRevealed: false,
        shouldDim: true,
        isEndingSoon: true,
        msRemaining: 2 * 60 * 60 * 1000,
        totalWatchDrops: 3,
        collectedWatchDrops: 3,
        gameName: "Rust"
      },
      { onToggleFollow: follow2, onToggleIgnore: ignore2 }
    );

    const controlsEl = mountRowControls(
      row,
      {
        preference: "ignored",
        isTempRevealed: true,
        shouldDim: false,
        isEndingSoon: true,
        msRemaining: 5 * 60 * 60 * 1000,
        totalWatchDrops: 3,
        collectedWatchDrops: 1,
        gameName: "Rust"
      },
      { onToggleFollow: follow3, onToggleIgnore: ignore3 }
    );

    expect(row.rowEl.querySelectorAll(".tdt-row-controls")).toHaveLength(1);
    expect(controlsEl.querySelectorAll(".tdt-btn-follow")).toHaveLength(1);
    expect(controlsEl.querySelectorAll(".tdt-btn-ignore")).toHaveLength(1);
    expect(controlsEl.closest("button")).toBeNull();

    const followBtn = controlsEl.querySelector<HTMLButtonElement>(".tdt-btn-follow")!;
    const ignoreBtn = controlsEl.querySelector<HTMLButtonElement>(".tdt-btn-ignore")!;

    expect(followBtn.textContent).toBe("Follow");
    expect(followBtn.getAttribute("aria-pressed")).toBe("false");
    expect(ignoreBtn.textContent).toBe("Un-ignore");
    expect(ignoreBtn.getAttribute("aria-pressed")).toBe("true");

    const pillsText = Array.from(controlsEl.querySelectorAll(".tdt-pill")).map(
      (el) => el.textContent
    );
    expect(pillsText).toEqual(["Hidden", "Ends in 5h", "1/3 drops"]);

    const gameLabelEl = controlsEl.querySelector<HTMLElement>(".tdt-row-game-label");
    expect(gameLabelEl).not.toBeNull();
    expect(gameLabelEl?.classList.contains("tdt-pill")).toBe(false);
    expect(gameLabelEl?.title).toBe("Rust");
    expect(gameLabelEl?.querySelector(".tdt-row-game-arrow")?.textContent).toBe("▲");
    expect(gameLabelEl?.querySelector(".tdt-row-game-name")?.textContent).toBe("Rust");
    expect(controlsEl.classList.contains("tdt-controls-ignored")).toBe(true);
    expect(controlsEl.classList.contains("tdt-controls-followed")).toBe(false);

    // Re-scanning after mounting must not pick up .tdt-row-game-label as a row.
    const rediscovered = findCampaignRowElements(document);
    expect(rediscovered).toHaveLength(1);
    expect(rediscovered[0].gameName).toBe("Rust");

    const clickEvent = new MouseEvent("click", { bubbles: true, cancelable: true });
    followBtn.dispatchEvent(clickEvent);
    expect(clickEvent.defaultPrevented).toBe(true);
    expect(parentClick).not.toHaveBeenCalled();
    expect(follow1).not.toHaveBeenCalled();
    expect(follow2).not.toHaveBeenCalled();
    expect(follow3).toHaveBeenCalledTimes(1);

    ignoreBtn.dispatchEvent(
      new MouseEvent("click", { bubbles: true, cancelable: true })
    );
    expect(parentClick).not.toHaveBeenCalled();
    expect(ignore1).not.toHaveBeenCalled();
    expect(ignore2).not.toHaveBeenCalled();
    expect(ignore3).toHaveBeenCalledTimes(1);

    // Verify collected pill suppresses urgent & drop-count pills.
    mountRowControls(
      row,
      {
        preference: "followed",
        isTempRevealed: false,
        shouldDim: true,
        isEndingSoon: true,
        msRemaining: 1000 * 60 * 30,
        totalWatchDrops: 2,
        collectedWatchDrops: 2,
        gameName: "Rust"
      },
      { onToggleFollow: follow3, onToggleIgnore: ignore3 }
    );

    expect(followBtn.textContent).toBe("Following");
    expect(followBtn.getAttribute("aria-pressed")).toBe("true");
    expect(ignoreBtn.textContent).toBe("Ignore");
    expect(ignoreBtn.getAttribute("aria-pressed")).toBe("false");
    expect(controlsEl.classList.contains("tdt-controls-followed")).toBe(true);
    expect(controlsEl.classList.contains("tdt-controls-ignored")).toBe(false);
    expect(
      Array.from(controlsEl.querySelectorAll(".tdt-pill")).map(
        (el) => el.textContent
      )
    ).toEqual(["Collected"]);
  });

  it("renders untrusted game names safely without innerHTML", () => {
    document.body.innerHTML = `
      <main>
        <div class="row">
          <div role="button" aria-expanded="false">
            <img src="box.jpg" alt="safe" />
            <h3>Game Title</h3>
            <span>Dec 21 - Dec 28, 2026</span>
          </div>
        </div>
      </main>
    `;

    const [row] = findCampaignRowElements(document);
    const maliciousName = `<img src=x onerror="window.__xss=1">`;

    const controlsEl = mountRowControls(
      row,
      {
        preference: "neutral",
        isTempRevealed: false,
        shouldDim: false,
        isEndingSoon: false,
        msRemaining: 0,
        totalWatchDrops: 1,
        collectedWatchDrops: 0,
        gameName: maliciousName
      },
      { onToggleFollow: vi.fn(), onToggleIgnore: vi.fn() }
    );

    expect(controlsEl.querySelector("img")).toBeNull();
    expect(controlsEl.querySelector(".tdt-row-game-name")?.textContent).toBe(
      maliciousName
    );
    expect(controlsEl.querySelector(".tdt-row-game-label")?.getAttribute("title")).toBe(
      maliciousName
    );
    expect(controlsEl.getAttribute("aria-label")).toContain(maliciousName);
    expect(
      controlsEl.querySelector(".tdt-btn-follow")?.getAttribute("aria-label")
    ).toContain(maliciousName);
  });

  it("renders non-urgent informational Ends in Xh and Drop status unknown pills when isDropStatusUnknown is true", () => {
    document.body.innerHTML = `
      <main>
        <div class="row">
          <button aria-expanded="false">
            <img src="box.jpg" alt="VALORANT" />
            <h3>VALORANT</h3>
            <span>Dec 21 - Dec 28, 2026</span>
          </button>
        </div>
      </main>
    `;

    const [row] = findCampaignRowElements(document);
    const controlsEl = mountRowControls(
      row,
      {
        preference: "followed",
        isTempRevealed: false,
        shouldDim: false,
        isEndingSoon: false,
        isDropStatusUnknown: true,
        msRemaining: 6 * 60 * 60 * 1000,
        totalWatchDrops: 0,
        collectedWatchDrops: 0,
        gameName: "VALORANT"
      },
      { onToggleFollow: vi.fn(), onToggleIgnore: vi.fn() }
    );

    const pills = Array.from(controlsEl.querySelectorAll(".tdt-pill"));
    expect(pills.map((el) => el.textContent)).toEqual([
      "Ends in 6h",
      "Drop status unknown"
    ]);
    expect(controlsEl.querySelector(".tdt-pill-urgent")).toBeNull();
    expect(pills[0].classList.contains("tdt-pill-urgent")).toBe(false);

    // When msRemaining is beyond 48h, only Drop status unknown pill renders.
    mountRowControls(
      row,
      {
        preference: "neutral",
        isTempRevealed: false,
        shouldDim: false,
        isEndingSoon: false,
        isDropStatusUnknown: true,
        msRemaining: 72 * 60 * 60 * 1000,
        totalWatchDrops: 0,
        collectedWatchDrops: 0,
        gameName: "VALORANT"
      },
      { onToggleFollow: vi.fn(), onToggleIgnore: vi.fn() }
    );

    expect(
      Array.from(controlsEl.querySelectorAll(".tdt-pill")).map(
        (el) => el.textContent
      )
    ).toEqual(["Drop status unknown"]);
    expect(controlsEl.querySelector(".tdt-pill-urgent")).toBeNull();
  });

  it("stops pointerdown and pointerup propagation on controlsEl and buttons", () => {
    document.body.innerHTML = `
      <main>
        <div class="row-wrapper">
          <button aria-expanded="false">
            <img src="box.jpg" alt="Rust" />
            <h3>Rust</h3>
            <span>Dec 21 - Dec 28, 2026</span>
          </button>
        </div>
      </main>
    `;

    const [row] = findCampaignRowElements(document);
    const parentPointerDown = vi.fn();
    const parentPointerUp = vi.fn();
    row.mountEl.addEventListener("pointerdown", parentPointerDown);
    row.mountEl.addEventListener("pointerup", parentPointerUp);

    const controlsEl = mountRowControls(
      row,
      {
        preference: "neutral",
        isTempRevealed: false,
        shouldDim: false,
        isEndingSoon: false,
        msRemaining: 0,
        totalWatchDrops: 1,
        collectedWatchDrops: 0,
        gameName: "Rust"
      },
      { onToggleFollow: vi.fn(), onToggleIgnore: vi.fn() }
    );

    const followBtn = controlsEl.querySelector<HTMLButtonElement>(".tdt-btn-follow")!;
    const ignoreBtn = controlsEl.querySelector<HTMLButtonElement>(".tdt-btn-ignore")!;

    for (const target of [controlsEl, followBtn, ignoreBtn]) {
      target.dispatchEvent(new Event("pointerdown", { bubbles: true, cancelable: true }));
      target.dispatchEvent(new Event("pointerup", { bubbles: true, cancelable: true }));
    }

    expect(parentPointerDown).not.toHaveBeenCalled();
    expect(parentPointerUp).not.toHaveBeenCalled();
  });

  it("pruneOrphanedControls removes unreferenced .tdt-row-controls while keeping active ones", () => {
    document.body.innerHTML = `
      <main>
        <div id="c1" class="tdt-root tdt-row-controls"></div>
        <div id="c2" class="tdt-root tdt-row-controls"></div>
        <div id="c3" class="tdt-root tdt-row-controls"></div>
      </main>
    `;

    const c1 = document.getElementById("c1")!;
    const c2 = document.getElementById("c2")!;
    const c3 = document.getElementById("c3")!;

    pruneOrphanedControls(new Set([c2]), document);

    expect(c1.isConnected).toBe(false);
    expect(c2.isConnected).toBe(true);
    expect(c3.isConnected).toBe(false);
    expect(document.querySelectorAll(".tdt-row-controls")).toHaveLength(1);
  });

  it("renders Ready to claim, N ready to claim, and Sub-only drops pills consistently with popup", () => {
    document.body.innerHTML = `
      <main>
        <div class="row">
          <button aria-expanded="false">
            <img src="box.jpg" alt="Rust" />
            <h3>Rust</h3>
            <span>Dec 21 - Dec 28, 2026</span>
          </button>
        </div>
      </main>
    `;

    const [row] = findCampaignRowElements(document);

    // 100% earned, unclaimed -> Ready to claim (.tdt-pill-claim)
    const controlsEl = mountRowControls(
      row,
      {
        preference: "followed",
        isTempRevealed: false,
        shouldDim: false,
        allCollected: true,
        unclaimedEarnedWatchDrops: 2,
        isEndingSoon: false,
        msRemaining: 0,
        totalWatchDrops: 2,
        collectedWatchDrops: 2,
        gameName: "Rust"
      },
      { onToggleFollow: vi.fn(), onToggleIgnore: vi.fn() }
    );
    expect(
      Array.from(controlsEl.querySelectorAll(".tdt-pill")).map((el) => ({
        text: el.textContent,
        claim: el.classList.contains("tdt-pill-claim")
      }))
    ).toEqual([{ text: "Ready to claim", claim: true }]);

    // Partial earned, unclaimed -> N ready to claim + collected/total
    mountRowControls(
      row,
      {
        preference: "followed",
        isTempRevealed: false,
        shouldDim: false,
        allCollected: false,
        unclaimedEarnedWatchDrops: 1,
        isEndingSoon: false,
        msRemaining: 0,
        totalWatchDrops: 3,
        collectedWatchDrops: 1,
        gameName: "Rust"
      },
      { onToggleFollow: vi.fn(), onToggleIgnore: vi.fn() }
    );
    expect(
      Array.from(controlsEl.querySelectorAll(".tdt-pill")).map((el) => el.textContent)
    ).toEqual(["1 ready to claim", "1/3 drops"]);

    // Sub-only drops
    mountRowControls(
      row,
      {
        preference: "followed",
        isTempRevealed: false,
        shouldDim: false,
        allCollected: false,
        unclaimedEarnedWatchDrops: 0,
        ignoredSubDropCount: 2,
        isEndingSoon: false,
        isDropStatusUnknown: false,
        msRemaining: 0,
        totalWatchDrops: 0,
        collectedWatchDrops: 0,
        gameName: "Rust"
      },
      { onToggleFollow: vi.fn(), onToggleIgnore: vi.fn() }
    );
    expect(
      Array.from(controlsEl.querySelectorAll(".tdt-pill")).map((el) => el.textContent)
    ).toEqual(["Sub-only drops"]);
  });
});
