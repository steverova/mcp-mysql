/**
 * Yes/no answer parsing, independent from readline so it can be tested.
 * Accepts s/sí/si/y/yes and n/no; anything else falls back to the default.
 */
export function parseYesNo(answer, fallback = true) {
  const value = String(answer ?? "").trim().toLowerCase();
  if (!value) return fallback;
  const first = value[0];
  if (first === "s" || first === "y") return true;
  if (first === "n") return false;
  return fallback;
}
