import type { GamePreferenceStatus } from "../shared/types";

export interface TempFilterState {
  tempShowHidden: boolean;
  tempOnlyFollowed: boolean;
}

export interface RowVisibilityInput extends TempFilterState {
  preference: GamePreferenceStatus | "neutral";
  enableFiltering: boolean;
}

export interface RowVisibilityResult {
  isIgnoredHidden: boolean;
  isHidden: boolean;
  isTempRevealed: boolean;
}

export function computeRowVisibility(
  input: RowVisibilityInput
): RowVisibilityResult {
  const isIgnoredHidden = input.enableFiltering && input.preference === "ignored";
  const isHiddenByOnlyFollowed =
    input.tempOnlyFollowed && input.preference !== "followed";
  const isHidden =
    isHiddenByOnlyFollowed || (isIgnoredHidden && !input.tempShowHidden);
  const isTempRevealed =
    !input.tempOnlyFollowed && isIgnoredHidden && input.tempShowHidden;

  return {
    isIgnoredHidden,
    isHidden,
    isTempRevealed
  };
}

export function applyTempShowHidden(
  current: TempFilterState,
  enabled: boolean
): TempFilterState {
  if (enabled) {
    return {
      tempShowHidden: true,
      tempOnlyFollowed: false
    };
  }
  return {
    ...current,
    tempShowHidden: false
  };
}

export function applyTempOnlyFollowed(
  current: TempFilterState,
  enabled: boolean
): TempFilterState {
  if (enabled) {
    return {
      tempShowHidden: false,
      tempOnlyFollowed: true
    };
  }
  return {
    ...current,
    tempOnlyFollowed: false
  };
}
