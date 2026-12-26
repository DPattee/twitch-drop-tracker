import { describe, expect, it } from "vitest";
import {
  applyDevDisplayName,
  buildManifest,
  buildVersion,
  buildVersionName
} from "../scripts/manifestVersion.mjs";

describe("manifestVersion", () => {
  describe("buildVersion", () => {
    it("appends commit count for dev builds", () => {
      expect(buildVersion("0.3.0", { isRelease: false, commitCount: 26 })).toBe("0.3.0.26");
    });

    it("keeps base SemVer for release builds", () => {
      expect(buildVersion("0.3.0", { isRelease: true, commitCount: 26 })).toBe("0.3.0");
    });

    it("falls back to base version when commit count is unavailable or out of range", () => {
      expect(buildVersion("0.3.0", { isRelease: false, commitCount: null })).toBe("0.3.0");
      expect(buildVersion("0.3.0", { isRelease: false, commitCount: 65536 })).toBe("0.3.0");
      expect(buildVersion("0.3.0", { isRelease: false, commitCount: -1 })).toBe("0.3.0");
    });

    it("does not append a fifth segment when base version already has four segments", () => {
      expect(buildVersion("0.3.0.7", { isRelease: false, commitCount: 26 })).toBe("0.3.0.7");
    });

    it("throws on invalid base versions", () => {
      expect(() => buildVersion("", { isRelease: false, commitCount: 1 })).toThrow();
      expect(() => buildVersion("0.3.0-beta", { isRelease: false, commitCount: 1 })).toThrow();
      expect(() => buildVersion("0.3.70000", { isRelease: false, commitCount: 1 })).toThrow();
      expect(() => buildVersion("1.2.3.4.5", { isRelease: false, commitCount: 1 })).toThrow();
    });
  });

  describe("buildVersionName", () => {
    it("formats dev clean tree with zero-padded local time", () => {
      const date = new Date(2026, 11, 25, 9, 5, 3);
      expect(
        buildVersionName("0.3.0", { isRelease: false, sha: "2cf3270", dirty: false, now: date })
      ).toBe("0.3.0 (2cf3270 • 09:05:03)");
    });

    it("marks dirty trees with an asterisk", () => {
      const date = new Date(2026, 11, 25, 20, 31, 12);
      expect(
        buildVersionName("0.3.0", { isRelease: false, sha: "2cf3270", dirty: true, now: date })
      ).toBe("0.3.0 (2cf3270* • 20:31:12)");
    });

    it("falls back to local when git sha is missing", () => {
      const date = new Date(2026, 11, 25, 20, 31, 12);
      expect(
        buildVersionName("0.3.0", { isRelease: false, sha: null, dirty: false, now: date })
      ).toBe("0.3.0 (local • 20:31:12)");
    });

    it("returns undefined for release builds", () => {
      expect(
        buildVersionName("0.3.0", { isRelease: true, sha: "2cf3270", dirty: false })
      ).toBeUndefined();
    });
  });

  describe("applyDevDisplayName", () => {
    it("appends (Dev) once without duplicating it", () => {
      expect(applyDevDisplayName("Twitch Drop Tracker")).toBe("Twitch Drop Tracker (Dev)");
      expect(applyDevDisplayName("Twitch Drop Tracker (Dev)")).toBe("Twitch Drop Tracker (Dev)");
    });
  });

  describe("buildManifest", () => {
    it("stamps dev manifest with version_name and (Dev) labels without mutating source", () => {
      const source = {
        manifest_version: 3,
        name: "Twitch Drop Tracker",
        version: "0.3.0",
        description: "Track drops.",
        action: {
          default_title: "Twitch Drop Tracker",
          default_popup: "popup/popup.html"
        }
      };
      const snapshot = structuredClone(source);
      const date = new Date(2026, 11, 25, 20, 31, 12);

      const stamped = buildManifest(source, {
        baseVersion: "0.3.0",
        isRelease: false,
        sha: "2cf3270",
        commitCount: 26,
        dirty: true,
        now: date
      });

      expect(stamped.name).toBe("Twitch Drop Tracker (Dev)");
      expect(stamped.version).toBe("0.3.0.26");
      expect(stamped.version_name).toBe("0.3.0 (2cf3270* • 20:31:12)");
      expect((stamped.action as { default_title: string }).default_title).toBe(
        "Twitch Drop Tracker (Dev)"
      );
      expect(Object.keys(stamped).indexOf("version_name")).toBe(
        Object.keys(stamped).indexOf("version") + 1
      );
      expect(source).toEqual(snapshot);
    });

    it("does not double-append (Dev) if source name already ends with (Dev)", () => {
      const source = {
        manifest_version: 3,
        name: "Twitch Drop Tracker (Dev)",
        version: "0.3.0",
        action: {
          default_title: "Twitch Drop Tracker (Dev)"
        }
      };

      const stamped = buildManifest(source, {
        baseVersion: "0.3.0",
        isRelease: false,
        sha: "2cf3270",
        commitCount: 26,
        dirty: false,
        now: new Date(2026, 11, 25, 20, 31, 12)
      });

      expect(stamped.name).toBe("Twitch Drop Tracker (Dev)");
      expect((stamped.action as { default_title: string }).default_title).toBe(
        "Twitch Drop Tracker (Dev)"
      );
    });

    it("produces a clean release manifest without version_name or (Dev) labels", () => {
      const source = {
        manifest_version: 3,
        name: "Twitch Drop Tracker",
        version: "0.2.0",
        version_name: "0.2.0 (stale • 01:02:03)",
        action: {
          default_title: "Twitch Drop Tracker",
          default_popup: "popup/popup.html"
        }
      };

      const stamped = buildManifest(source, {
        baseVersion: "0.3.0",
        isRelease: true,
        sha: "2cf3270",
        commitCount: 26,
        dirty: true
      });

      expect(stamped.name).toBe("Twitch Drop Tracker");
      expect(stamped.version).toBe("0.3.0");
      expect("version_name" in stamped).toBe(false);
      expect((stamped.action as { default_title: string }).default_title).toBe(
        "Twitch Drop Tracker"
      );
    });
  });
});
