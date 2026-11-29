const SI_PREFIX_EXPONENTS: Readonly<Record<string, number>> = {
  p: -12,
  n: -9,
  u: -6,
  "\u00b5": -6,
  "\u03bc": -6,
  m: -3,
  "": 0,
  k: 3,
  K: 3,
  M: 6,
  G: 9,
}

/** Parses a passive value into SI base units without accepting prose or guessed defaults. */
export function parseApplicationEngineeringValue(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) && value > 0 ? value : undefined
  if (typeof value !== "string") return undefined
  const normalized = value.trim().replace(/\s+/g, "")
  const match = normalized.match(
    /^([+]?(?:\d+(?:\.\d*)?|\.\d+))(?:[eE]([+-]?\d+))?([pnu\u00b5\u03bcmkKMG]?)(?:[FfHh]|[Oo][Hh][Mm][Ss]?|[\u03a9\u2126])?$/,
  )
  if (!match) return undefined
  const prefixExponent = SI_PREFIX_EXPONENTS[match[3] ?? ""]
  if (prefixExponent === undefined) return undefined
  const scientificExponent = match[2] === undefined ? 0 : Number.parseInt(match[2], 10)
  if (!Number.isSafeInteger(scientificExponent)) return undefined
  // Parsing one decimal scientific-notation string avoids multiplication noise
  // (for example 0.47 * 1e-6) becoming part of the canonical contract digest.
  const result = Number(`${match[1]}e${scientificExponent + prefixExponent}`)
  return Number.isFinite(result) && result > 0 ? result : undefined
}
