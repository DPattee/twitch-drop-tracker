import { describe, expect, it } from "vitest";
import {
  applyTempOnlyFollowed,
  applyTempShowHidden,
  computeRowVisibility
} from "../src/content/rowVisibility";

describe("computeRowVisibility", () => {
  it("applies default filtering rules when no temporary override is active", () => {
    expect(
      computeRowVisibility({
        preference: "followed",
        enableFiltering: true,
        tempShowHidden: false,
        tempOnlyFollowed: false
      })
    ).toEqual({ isIgnoredHidden: false, isHidden: false, isTempRevealed: false });

    expect(
      computeRowVisibility({
        preference: "neutral",
        enableFiltering: true,
        tempShowHidden: false,
        tempOnlyFollowed: false
      })
    ).toEqual({ isIgnoredHidden: false, isHidden: false, isTempRevealed: false });

    expect(
      computeRowVisibility({
        preference: "ignored",
        enableFiltering: true,
        tempShowHidden: false,
        tempOnlyFollowed: false
      })
    ).toEqual({ isIgnoredHidden: true, isHidden: true, isTempRevealed: false });

    expect(
      computeRowVisibility({
        preference: "ignored",
        enableFiltering: false,
        tempShowHidden: false,
        tempOnlyFollowed: false
      })
    ).toEqual({ isIgnoredHidden: false, isHidden: false, isTempRevealed: false });
  });

  it("reveals ignored rows when tempShowHidden is enabled", () => {
    expect(
      computeRowVisibility({
        preference: "ignored",
        enableFiltering: true,
        tempShowHidden: true,
        tempOnlyFollowed: false
      })
    ).toEqual({ isIgnoredHidden: true, isHidden: false, isTempRevealed: true });

    expect(
      computeRowVisibility({
        preference: "neutral",
        enableFiltering: true,
        tempShowHidden: true,
        tempOnlyFollowed: false
      })
    ).toEqual({ isIgnoredHidden: false, isHidden: false, isTempRevealed: false });

    expect(
      computeRowVisibility({
        preference: "followed",
        enableFiltering: true,
        tempShowHidden: true,
        tempOnlyFollowed: false
      })
    ).toEqual({ isIgnoredHidden: false, isHidden: false, isTempRevealed: false });

    expect(
      computeRowVisibility({
        preference: "ignored",
        enableFiltering: false,
        tempShowHidden: true,
        tempOnlyFollowed: false
      })
    ).toEqual({ isIgnoredHidden: false, isHidden: false, isTempRevealed: false });
  });

  it("hides ignored and neutral rows when tempOnlyFollowed is enabled regardless of enableFiltering", () => {
    for (const enableFiltering of [true, false]) {
      expect(
        computeRowVisibility({
          preference: "followed",
          enableFiltering,
          tempShowHidden: false,
          tempOnlyFollowed: true
        })
      ).toEqual({
        isIgnoredHidden: false,
        isHidden: false,
        isTempRevealed: false
      });

      expect(
        computeRowVisibility({
          preference: "neutral",
          enableFiltering,
          tempShowHidden: false,
          tempOnlyFollowed: true
        })
      ).toEqual({
        isIgnoredHidden: false,
        isHidden: true,
        isTempRevealed: false
      });

      expect(
        computeRowVisibility({
          preference: "ignored",
          enableFiltering,
          tempShowHidden: false,
          tempOnlyFollowed: true
        })
      ).toEqual({
        isIgnoredHidden: enableFiltering,
        isHidden: true,
        isTempRevealed: false
      });
    }
  });

  it("prefers tempOnlyFollowed over tempShowHidden if both flags are passed", () => {
    expect(
      computeRowVisibility({
        preference: "ignored",
        enableFiltering: true,
        tempShowHidden: true,
        tempOnlyFollowed: true
      })
    ).toEqual({ isIgnoredHidden: true, isHidden: true, isTempRevealed: false });

    expect(
      computeRowVisibility({
        preference: "neutral",
        enableFiltering: true,
        tempShowHidden: true,
        tempOnlyFollowed: true
      })
    ).toEqual({ isIgnoredHidden: false, isHidden: true, isTempRevealed: false });
  });
});

describe("temporary filter transitions", () => {
  it("enabling tempShowHidden clears tempOnlyFollowed", () => {
    expect(
      applyTempShowHidden({ tempShowHidden: false, tempOnlyFollowed: true }, true)
    ).toEqual({ tempShowHidden: true, tempOnlyFollowed: false });

    expect(
      applyTempShowHidden({ tempShowHidden: true, tempOnlyFollowed: false }, false)
    ).toEqual({ tempShowHidden: false, tempOnlyFollowed: false });
  });

  it("enabling tempOnlyFollowed clears tempShowHidden", () => {
    expect(
      applyTempOnlyFollowed(
        { tempShowHidden: true, tempOnlyFollowed: false },
        true
      )
    ).toEqual({ tempShowHidden: false, tempOnlyFollowed: true });

    expect(
      applyTempOnlyFollowed(
        { tempShowHidden: false, tempOnlyFollowed: true },
        false
      )
    ).toEqual({ tempShowHidden: false, tempOnlyFollowed: false });
  });
});
