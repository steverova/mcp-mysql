/**
 * Statement classification test: reads, writes and stored routines.
 *
 *   npm run test:classify
 *
 * The interesting case is `CREATE PROCEDURE ... BEGIN ... END`: it is ONE
 * statement but needs internal semicolons, so it must be allowed while
 * chained statements (`... END; DROP TABLE x`) must still be rejected.
 */
process.env.MCP_MYSQL_LANG = "en";
process.env.MCP_MYSQL_STORE = "";

const { classify, isRoutineDefinition, isUpdateWithoutWhere } = await import("../src/index.js");
const { normalizeSql, splitScript } = await import("../src/sqltext.js");

let failures = 0;
const check = (name, fn, expected) => {
  let result;
  let error = null;
  try {
    result = fn();
  } catch (caught) {
    error = caught;
  }
  const ok = expected === "throw" ? Boolean(error) : result === expected;
  const detail = error ? `threw: ${error.message}` : `got: ${result}`;
  console.log(`${ok ? "OK   " : "FAIL"} ${name}${ok ? "" : ` -> ${detail}`}`);
  if (!ok) failures++;
};

const PROCEDURE = `CREATE DEFINER = 'admin'@'%' PROCEDURE ladmar_F1.SP_DEMO(
    IN p_id INT,
    OUT p_total INT
)
BEGIN
    DECLARE v_points INT DEFAULT 0;

    SELECT points INTO v_points FROM tb_game_sessions WHERE id_session = p_id;
    SET p_total = v_points + 1;
END`;

check("SELECT is a read", () => classify("SELECT 1"), "read");
check("WITH ... SELECT is a read", () => classify("WITH x AS (SELECT 1) SELECT * FROM x"), "read");
check("UPDATE is a write", () => classify("UPDATE t SET a = 1 WHERE id = 2"), "write");

check("CREATE PROCEDURE with BEGIN...END is a write", () => classify(PROCEDURE), "write");
check("...with trailing semicolon is a write", () => classify(`${PROCEDURE};`), "write");
check("...with CLI-style double semicolon is a write", () => classify(`${PROCEDURE};;`), "write");
check(
  "single-statement procedure is a write",
  () => classify("CREATE PROCEDURE p() SELECT 1"),
  "write",
);
check(
  "trigger with BEGIN...END is a write",
  () =>
    classify(
      "CREATE TRIGGER t BEFORE INSERT ON x FOR EACH ROW BEGIN SET NEW.a = 1; SET NEW.b = 2; END",
    ),
  "write",
);
check(
  "function with DEFINER is a write",
  () => classify("CREATE DEFINER=CURRENT_USER FUNCTION f() RETURNS INT BEGIN RETURN 1; END"),
  "write",
);

check("chained statement after END is rejected", () => classify(`${PROCEDURE}; DROP TABLE x`), "throw");
check("DROP after END with trailing ; is rejected", () => classify(`${PROCEDURE}; DROP TABLE x;`), "throw");
check("two plain statements are rejected", () => classify("UPDATE t SET a = 1; DELETE FROM t"), "throw");
check("routine without END is rejected", () => classify("CREATE PROCEDURE p() BEGIN SET @a = 1;"), "throw");
check("payload is not a routine", () => classify("CREATE TABLE x (a INT); DROP TABLE y"), "throw");
check("SET NAMES is a session write", () => classify("SET NAMES utf8mb4"), "write");
check("SET @var is a session write", () => classify("SET @x = 1"), "write");
check("SET GLOBAL is rejected", () => classify("SET GLOBAL sql_mode = ''"), "throw");
check("SET @@GLOBAL is rejected", () => classify("SET @@GLOBAL.sql_mode = ''"), "throw");
check("SET PASSWORD is rejected", () => classify("SET PASSWORD = 'x'"), "throw");
check("USE is a write", () => classify("USE other_database"), "write");

// Literales: un `;` o un comentario dentro de una cadena no es SQL.
check("semicolon inside a literal is a read", () => classify("SELECT 'a;b' AS texto"), "read");
check("comment marker inside a literal is a read", () => classify("SELECT 'hola--mundo'"), "read");
check("write with a semicolon in a literal", () => classify("UPDATE t SET a = 'x;y' WHERE id = 1"), "write");
check("literal containing 'insert' is still a read", () => classify("SELECT 'insert into t values (1)'"), "read");
check("FOR UPDATE is still rejected", () => classify("SELECT * FROM t FOR UPDATE"), "throw");
check(
  "WITH ... SELECT FOR UPDATE is rejected",
  () => classify("WITH c AS (SELECT 1) SELECT * FROM c FOR UPDATE"),
  "throw",
);
check(
  "WITH ... SELECT INTO OUTFILE is rejected",
  () => classify("WITH c AS (SELECT 1) SELECT * FROM c INTO OUTFILE '/tmp/x'"),
  "throw",
);
check("WITH ... DELETE is a write", () => classify("WITH c AS (SELECT 1) DELETE FROM t"), "write");
check("procedure whose body has a literal with ';' is a write", () => classify("CREATE PROCEDURE p() SELECT 'a;b'"), "write");

// CALL: se ejecuta con confirmación, así que cuenta como escritura.
check("CALL is a write", () => classify("CALL sp_demo(1, @total)"), "write");
check("CALL is not a read", () => classify("CALL sp_demo()") !== "read", true);

// normalizeSql: la huella no puede ignorar el contenido de los literales.
check("hash keeps literal whitespace", () => normalizeSql("INSERT INTO t VALUES ('a    b')"), "INSERT INTO t VALUES ('a    b')");
check(
  "hash still collapses whitespace outside literals",
  () => normalizeSql("SELECT   1,\n 2"),
  "SELECT 1, 2",
);
check(
  "hash drops comments but keeps literals",
  () => normalizeSql("SELECT /* x */ 1 -- fin\n FROM t"),
  "SELECT 1 FROM t",
);

// Guarda de "tabla completa": literales y CTE no pueden ocultar el WHERE.
check(
  "a 'where' inside a literal does not hide a full-table update",
  () => isUpdateWithoutWhere("UPDATE t SET nota = 'sin where'"),
  true,
);
check(
  "a real WHERE is respected",
  () => isUpdateWithoutWhere("UPDATE t SET nota = 'x' WHERE id = 1"),
  false,
);
check(
  "a CTE with its own WHERE does not protect the main DELETE",
  () => isUpdateWithoutWhere("WITH c AS (SELECT * FROM x WHERE id = 1) DELETE FROM t"),
  true,
);
check(
  "a CTE with a top-level WHERE is not flagged",
  () => isUpdateWithoutWhere("WITH c AS (SELECT 1) DELETE FROM t WHERE id = 1"),
  false,
);
check(
  "a subquery WHERE after the main WHERE is not flagged",
  () => isUpdateWithoutWhere("DELETE FROM t WHERE id IN (SELECT id FROM x)"),
  false,
);
check("UPDATE without WHERE is flagged", () => isUpdateWithoutWhere("UPDATE t SET a = 1"), true);
check("INSERT is not a full-table mutation", () => isUpdateWithoutWhere("INSERT INTO t VALUES (1)"), false);

// Scripts con DELIMITER (así exporta export_schema).
const dump = [
  "DELIMITER ;;",
  "CREATE PROCEDURE p() BEGIN SELECT 1; END;;",
  "DELIMITER ;",
  "INSERT INTO t VALUES (1);",
].join("\n");
const scriptParts = splitScript(dump);
check("splitScript honours DELIMITER", () => scriptParts.length, 2);
check(
  "splitScript keeps a routine body whole",
  () => scriptParts[0].includes("BEGIN SELECT 1; END") && isRoutineDefinition(scriptParts[0]),
  true,
);
check("splitScript keeps the next statement", () => scriptParts[1], "INSERT INTO t VALUES (1)");
check("splitScript keeps a semicolon inside a literal", () => splitScript("SELECT 'a;b'; SELECT 2").length, 2);

check(
  "isRoutineDefinition: procedure body",
  () => isRoutineDefinition(PROCEDURE),
  true,
);
check(
  "isRoutineDefinition: plain create table",
  () => isRoutineDefinition("CREATE TABLE t (a INT)"),
  false,
);

console.log(failures === 0 ? "\nAll classify tests passed." : `\n${failures} failure(s).`);
process.exit(failures === 0 ? 0 : 1);
