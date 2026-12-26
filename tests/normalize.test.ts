import { describe, expect, it } from "vitest";
import {
  formatEndDate,
  formatEndDateFull,
  formatRelativeTime,
  formatTimeRemaining,
  matchGamePreference,
  normalizeGameKey
} from "../src/shared/normalize";
import type { GamePreference } from "../src/shared/types";

describe("normalizeGameKey", () => {
  it("strips trademark, registered, and copyright symbols before NFKD", () => {
    expect(normalizeGameKey("Warframe™")).toBe("warframe");
    expect(normalizeGameKey("Call of Duty®: Warzone©")).toBe(
      "call of duty warzone"
    );
    expect(normalizeGameKey("Overwatch™ 2")).toBe("overwatch 2");
  });

  it("strips diacritics and lowercases", () => {
    expect(normalizeGameKey("Pokémon Scarlet")).toBe("pokemon scarlet");
    expect(normalizeGameKey("Clair Obscur: Expédition 33")).toBe(
      "clair obscur expedition 33"
    );
  });

  it("strips straight and curly apostrophes without splitting words", () => {
    expect(normalizeGameKey("Baldur's Gate 3")).toBe("baldurs gate 3");
    expect(normalizeGameKey("Tom Clancy’s Rainbow Six Siege")).toBe(
      "tom clancys rainbow six siege"
    );
    expect(normalizeGameKey("Assassin‘s Creed")).toBe("assassins creed");
  });

  it("collapses punctuation and whitespace cleanly", () => {
    expect(normalizeGameKey("  Counter-Strike:   2  ")).toBe(
      "counter strike 2"
    );
    expect(normalizeGameKey("Dota—2 / Ranked!")).toBe("dota 2 ranked");
  });

  it("preserves non-Latin scripts", () => {
    expect(normalizeGameKey("原神")).toBe("原神");
    expect(normalizeGameKey("ブルーアーカイブ™")).toBe("フルーアーカイフ".normalize("NFKD").replace(/\p{M}/gu, ""));
  });

  it("returns empty string for blank or symbol-only input", () => {
    expect(normalizeGameKey("   ™®  ")).toBe("");
    expect(normalizeGameKey("")).toBe("");
  });
});

describe("matchGamePreference", () => {
  const prefs: Record<string, GamePreference> = {
    valorant: {
      key: "valorant",
      displayName: "VALORANT",
      status: "followed",
      twitchGameId: "516575",
      slug: "valorant",
      updatedAt: 100
    },
    "baldurs gate 3": {
      key: "baldurs gate 3",
      displayName: "Baldur's Gate 3",
      status: "ignored",
      updatedAt: 200
    },
    "legacy key": {
      key: "legacy key",
      displayName: "Apex Legends™",
      status: "followed",
      updatedAt: 300
    }
  };

  it("prefers twitchGameId match even if name changed", () => {
    const matched = matchGamePreference(
      { id: "516575", name: "Totally Different Title" },
      prefs
    );
    expect(matched?.key).toBe("valorant");
    expect(matched?.status).toBe("followed");
  });

  it("falls back to direct normalized key lookup", () => {
    const matched = matchGamePreference(
      { id: "999999", name: "Baldur’s Gate 3™" },
      prefs
    );
    expect(matched?.key).toBe("baldurs gate 3");
    expect(matched?.status).toBe("ignored");
  });

  it("falls back to comparing normalized displayName when map key differs", () => {
    const matched = matchGamePreference({ name: "apex legends" }, prefs);
    expect(matched?.key).toBe("legacy key");
  });

  it("returns undefined when unmatched or empty", () => {
    expect(matchGamePreference({ name: "Unknown Game" }, prefs)).toBeUndefined();
    expect(matchGamePreference({ name: "   " }, prefs)).toBeUndefined();
  });
});

describe("formatTimeRemaining", () => {
  const min = 60_000;
  const hour = 60 * min;
  const day = 24 * hour;

  it("handles ended, invalid, and sub-minute values", () => {
    expect(formatTimeRemaining(0)).toBe("Ended");
    expect(formatTimeRemaining(-5000)).toBe("Ended");
    expect(formatTimeRemaining(Number.NaN)).toBe("Ended");
    expect(formatTimeRemaining(30_000)).toBe("< 1m");
  });

  it("formats minutes, hours, and days", () => {
    expect(formatTimeRemaining(45 * min)).toBe("45m");
    expect(formatTimeRemaining(4 * hour)).toBe("4h");
    expect(formatTimeRemaining(4 * hour + 12 * min)).toBe("4h 12m");
    expect(formatTimeRemaining(1 * day + 18 * hour)).toBe("1d 18h");
    expect(formatTimeRemaining(2 * day)).toBe("2d");
    expect(formatTimeRemaining(5 * day + 6 * hour)).toBe("5d");
  });
});

describe("formatRelativeTime", () => {
  const now = 1_700_000_000_000;

  it("handles never, just now, minutes, hours, and days ago", () => {
    expect(formatRelativeTime(0, now)).toBe("never");
    expect(formatRelativeTime(Number.NaN, now)).toBe("never");
    expect(formatRelativeTime(now - 10_000, now)).toBe("just now");
    expect(formatRelativeTime(now + 5_000, now)).toBe("just now");
    expect(formatRelativeTime(now - 4 * 60_000, now)).toBe("4m ago");
    expect(formatRelativeTime(now - 2 * 60 * 60_000, now)).toBe("2h ago");
    expect(formatRelativeTime(now - 3 * 24 * 60 * 60_000, now)).toBe("3d ago");
  });
});

describe("formatEndDate", () => {
  const refNow = Date.UTC(2026, 11, 25, 18, 0, 0); // Dec 25, 2026 UTC

  it("returns null for invalid or empty strings", () => {
    expect(formatEndDate("", refNow)).toBeNull();
    expect(formatEndDate("not-a-date", refNow)).toBeNull();
  });

  it("omits the year when end date is in the same calendar year", () => {
    expect(
      formatEndDate("2026-12-28T23:59:00.000Z", refNow, {
        locale: "en-US",
        timeZone: "UTC"
      })
    ).toBe("Dec 28");
  });

  it("includes the year when end date falls in a different calendar year", () => {
    expect(
      formatEndDate("2027-01-05T23:59:00.000Z", refNow, {
        locale: "en-US",
        timeZone: "UTC"
      })
    ).toBe("Jan 5, 2027");
  });

  it("compares years in the provided time zone", () => {
    // 2027-01-01T02:00:00Z is still Dec 31, 2026 6:00 PM in America/Los_Angeles
    expect(
      formatEndDate("2027-01-01T02:00:00.000Z", refNow, {
        locale: "en-US",
        timeZone: "America/Los_Angeles"
      })
    ).toBe("Dec 31");
    expect(
      formatEndDate("2027-01-01T02:00:00.000Z", refNow, {
        locale: "en-US",
        timeZone: "UTC"
      })
    ).toBe("Jan 1, 2027");
  });
});

describe("formatEndDateFull", () => {
  it("returns null for invalid or empty strings", () => {
    expect(formatEndDateFull("")).toBeNull();
    expect(formatEndDateFull("invalid")).toBeNull();
  });

  it("formats a valid timestamp with date, year, and time", () => {
    const formatted = formatEndDateFull("2026-12-28T23:59:00.000Z", {
      locale: "en-US",
      timeZone: "UTC"
    });
    expect(formatted).toContain("Dec 28, 2026");
    expect(formatted).toContain("11:59");
    expect(formatted).toContain("PM");
  });
});
