/**
 * Yes/no parsing used by the terminal wizard.
 *
 *   npm run test:prompt
 */
process.env.MCP_MYSQL_LANG = "en";

const { parseYesNo } = await import("../src/prompt.js");

let failures = 0;
const check = (name, condition, detail = "") => {
  console.log(`${condition ? "OK   " : "FAIL"} ${name}${detail ? " -> " + detail : ""}`);
  if (!condition) failures++;
};

check("s is yes", parseYesNo("s") === true);
check("sí is yes", parseYesNo("sí") === true);
check("si is yes", parseYesNo("si") === true);
check("y is yes", parseYesNo("y") === true);
check("yes is yes", parseYesNo("YES") === true);
check("n is no", parseYesNo("n") === false);
check("no is no", parseYesNo("No") === false);
check("empty uses the default (true)", parseYesNo("", true) === true);
check("empty uses the default (false)", parseYesNo("", false) === false);
check("unknown uses the default", parseYesNo("quizá", false) === false);

console.log(failures === 0 ? "\nAll prompt tests passed." : `\n${failures} failure(s).`);
process.exit(failures === 0 ? 0 : 1);
