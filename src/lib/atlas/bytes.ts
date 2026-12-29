import { ethers } from "ethers";

/**
 * ATLAS's binary encoding: fixed widths, big-endian, no padding or names. One
 * wrong byte shifts everything after it, so every helper checks its range and
 * throws instead of truncating.
 */

/** Decimal places each kind of number is signed at. */
export const SCALE = { quantity: 8, price: 10, amount: 12, feeBps: 8 } as const;

/**
 * A decimal string as its exact integer mantissa. A digit past the scale is
 * refused, never rounded: ATLAS does the same, and rounding here would sign a
 * number the user did not see.
 */
export function toMantissa(value: string, scale: number): bigint {
  const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(value);
  if (!m) throw new Error(`"${value}" is not a plain decimal number.`);
  const frac = m[3] ?? "";
  if (frac.length > scale && /[1-9]/.test(frac.slice(scale)))
    throw new Error(`"${value}" has more than ${scale} decimal places.`);
  const n = BigInt(m[2] + frac.slice(0, scale).padEnd(scale, "0"));
  return m[1] ? -n : n;
}

export function uint(value: bigint | number, bytes: number): string {
  const n = BigInt(value);
  if (n < BigInt(0) || n >= BigInt(1) << BigInt(bytes * 8))
    throw new Error(`${n} does not fit in ${bytes} unsigned bytes.`);
  return n.toString(16).padStart(bytes * 2, "0");
}

export function int(value: bigint, bytes: number): string {
  const half = BigInt(1) << BigInt(bytes * 8 - 1);
  if (value < -half || value >= half)
    throw new Error(`${value} does not fit in ${bytes} signed bytes.`);
  return uint(value < BigInt(0) ? value + half * BigInt(2) : value, bytes);
}

export const bool = (v: boolean): string => (v ? "01" : "00");

export function address(v: string): string {
  if (!ethers.isAddress(v)) throw new Error(`"${v}" is not an address.`);
  return v.slice(2).toLowerCase();
}

/** Hex of exactly `bytes` bytes. */
export function fixed(v: string, bytes: number): string {
  if (!ethers.isHexString(v, bytes)) throw new Error(`Expected ${bytes} bytes of hex.`);
  return v.slice(2).toLowerCase();
}

/** A count: 7 bits a byte, most significant first, high bit on all but the last. */
export function vlq(n: number): string {
  if (!Number.isInteger(n) || n < 0 || n > 0xffffffff) throw new Error(`Bad count ${n}.`);
  let out = uint(n % 128, 1);
  for (let r = Math.floor(n / 128); r > 0; r = Math.floor(r / 128))
    out = uint((r % 128) + 128, 1) + out;
  return out;
}

/** Variable-length bytes: a count, then the bytes. */
export function counted(hex: string): string {
  if (!ethers.isHexString(hex) || hex.length % 2) throw new Error("Expected whole bytes of hex.");
  return vlq((hex.length - 2) / 2) + hex.slice(2).toLowerCase();
}

export const text = (s: string): string => counted(ethers.hexlify(ethers.toUtf8Bytes(s)));
