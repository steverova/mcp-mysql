/**
 * Environment number validation: a typo must fall back to the default
 * instead of producing NaN (which used to disable limits/expiry).
 *
 *   npm run test:config
 */
const { envInt, bool } = await import("../src/config.js");

let failures = 0;
const check = (name, condition, detail = "") => {
  console.log(`${condition ? "OK   " : "FAIL"} ${name}${detail ? " -> " + detail : ""}`);
  if (!condition) failures++;
};

check("missing value uses the default", envInt(undefined, 300) === 300);
check("empty value uses the default", envInt("", 300) === 300);
check("NaN uses the default", envInt("abc", 300) === 300);
check("Infinity uses the default", envInt("Infinity", 300) === 300);
check("a valid value is kept", envInt("42", 300) === 42);
check("the minimum is enforced", envInt("5", 300, 10) === 10);
check("zero is allowed when min is 0", envInt("0", 100, 0) === 0);
check("decimals are truncated", envInt("12.9", 100) === 12);

check("bool defaults", bool(undefined, true) === true && bool(undefined, false) === false);
check("bool accepts true forms", ["1", "true", "yes", "on", "TRUE"].every((v) => bool(v, false)));
check("bool rejects false forms", bool("0", true) === false && bool("no", true) === false);

const { CONFIG } = await import("../src/config.js");
check("CONFIG numbers are finite", Object.values(CONFIG).filter((v) => typeof v === "number").every(Number.isFinite));

console.log(failures === 0 ? "\nAll config tests passed." : `\n${failures} failure(s).`);
process.exit(failures === 0 ? 0 : 1);
