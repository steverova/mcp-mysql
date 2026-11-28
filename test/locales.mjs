/**
 * i18n completeness: every t("key") used in src/ and bin/ must exist in both
 * languages, with the same {placeholders}, and no literal backslash-n may
 * reach the model prompt.
 *
 *   npm run test:locales
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const es = JSON.parse(fs.readFileSync(path.join(ROOT, "src/locales/es.json"), "utf8"));
const en = JSON.parse(fs.readFileSync(path.join(ROOT, "src/locales/en.json"), "utf8"));

const keys = new Set();
for (const directory of ["src", "bin"]) {
  for (const file of fs.readdirSync(path.join(ROOT, directory))) {
    if (!file.endsWith(".js")) continue;
    const source = fs.readFileSync(path.join(ROOT, directory, file), "utf8");
    const regex = /\bt\(\s*"([^"]+)"/g;
    let match;
    while ((match = regex.exec(source))) keys.add(match[1]);
  }
}

let failures = 0;
const check = (name, condition, detail = "") => {
  console.log(`${condition ? "OK   " : "FAIL"} ${name}${detail ? " -> " + detail : ""}`);
  if (!condition) failures++;
};

const missingEs = [...keys].filter((key) => !(key in es));
const missingEn = [...keys].filter((key) => !(key in en));
check("every key exists in Spanish", missingEs.length === 0, missingEs.join(", "));
check("every key exists in English", missingEn.length === 0, missingEn.join(", "));

const placeholders = (value) =>
  [...String(value).matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort().join(",");

const mismatched = [...keys].filter(
  (key) => key in es && key in en && placeholders(es[key]) !== placeholders(en[key]),
);
check("placeholders match between languages", mismatched.length === 0, mismatched.join(", "));

const literalNewlines = Object.entries({ ...es, ...en }).filter(
  ([, value]) => typeof value === "string" && value.includes("\\n"),
);
check("no literal backslash-n in translations", literalNewlines.length === 0, literalNewlines.map(([k]) => k).join(", "));

check(
  "both dictionaries have the same keys",
  Object.keys(es).length === Object.keys(en).length,
  `es=${Object.keys(es).length} en=${Object.keys(en).length}`,
);

console.log(failures === 0 ? "\nAll locale tests passed." : `\n${failures} failure(s).`);
process.exit(failures === 0 ? 0 : 1);
