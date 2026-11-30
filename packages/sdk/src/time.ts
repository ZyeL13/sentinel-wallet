/**
 * Sentinel Wallet — POSIX time helpers.
 *
 * On-chain time is POSIX milliseconds only (Aiken `validity_range`).
 * Cardano slots are 1 second since Shelley, so slot <-> ms conversion
 * is exact arithmetic off-chain; the SDK does it, the validator never sees a slot.
 * Shelley start (mainnet): slot 0 = 2017-09-23T21:44:51Z = 1506203091000 ms.
 * Preprod start: 2022-06-01T00:00:00Z = 1654041600000 ms (Shelley genesis).
 * Both are constants the caller supplies per network — never guess them.
 */

export const SHELLEY_START_MS_MAINNET = 1_506_203_091_000;
export const SHELLEY_START_MS_PREPROD = 1_654_041_600_000;

/** Slot number -> POSIX ms (Shelley-era, 1 slot = 1 s). */
export function slotToPosixMs(slot: number, shelleyStartMs: number): number {
  return shelleyStartMs + slot * 1000;
}

/** POSIX ms -> enclosing slot number. */
export function posixMsToSlot(posixMs: number, shelleyStartMs: number): number {
  return Math.floor((posixMs - shelleyStartMs) / 1000);
}

/** True when the whole validity interval ends before `expiryMs`. */
export function intervalEntirelyBefore(
  validityUpperMs: number | null,
  expiryMs: number,
): boolean {
  // Unbounded above means the tx could execute after expiry — not allowed.
  if (validityUpperMs === null) return false;
  return validityUpperMs <= expiryMs;
}

/** True when the validity interval starts at or after `earliestMs`. */
export function intervalStartsAtOrAfter(
  validityLowerMs: number | null,
  earliestMs: number,
): boolean {
  if (validityLowerMs === null) return false;
  return validityLowerMs >= earliestMs;
}
