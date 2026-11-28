/**
 * Local web form test (cross-platform, no real browser).
 *
 *   npm run test:form
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const DIR = path.join(os.tmpdir(), "mcp-mysql-test");
const STORE = path.join(DIR, "webform.json");
const URLFILE = path.join(DIR, "webform.url");

process.env.MCP_MYSQL_STORE = STORE;
process.env.MCP_MYSQL_NO_BROWSER = "1";
process.env.MCP_MYSQL_LANG = "en";
process.env.MCP_MYSQL_FORM_URL_FILE = URLFILE;

fs.rmSync(STORE, { force: true });
fs.rmSync(URLFILE, { force: true });

const { openForm } = await import("../src/webform.js");
const { loadStore } = await import("../src/store.js");

let failures = 0;
const check = (name, condicion, detalle = "") => {
  console.log(`${condicion ? "OK   " : "FAIL"} ${name}${detalle ? " -> " + detalle : ""}`);
  if (!condicion) failures++;
};

let resolver;
const alTerminar = new Promise((r) => {
  resolver = r;
});

const form = await openForm({
  prefill: { name: "local", host: "127.0.0.1", port: 3306 },
  connections: [],
  onDone: (result) => resolver(result),
});

check(
  "devuelve una URL local con token",
  /^http:\/\/127\.0\.0\.1:\d+\/\?token=[0-9a-f]{32}$/.test(form.url),
  form.url,
);
check("test mode does not open a browser", form.browserOpened === false);
check("writes the URL file for scripts", fs.existsSync(URLFILE));

const base = `http://127.0.0.1:${form.port}`;
const token = new URL(form.url).searchParams.get("token");

const missingToken = await fetch(`${base}/`);
check("GET without token -> 403", missingToken.status === 403, String(missingToken.status));

const conToken = await fetch(form.url);
const html = await conToken.text();
check("the form is served with the token", conToken.status === 200 && html.includes("New MySQL connection"));

const postInvalido = await fetch(`${base}/save`, {
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded" },
  body: "token=falso&name=x&host=h&port=3306&user=u",
});
check("POST with a foreign token -> 403", postInvalido.status === 403, String(postInvalido.status));

const missingUser = await fetch(`${base}/save`, {
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams({ token, name: "ventas", host: "db", port: "3306", user: "" }).toString(),
});
check("POST without user -> 400", missingUser.status === 400, String(missingUser.status));

const invalidName = await fetch(`${base}/save`, {
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams({ token, name: "mal;name", host: "db", port: "3306", user: "mcp" }).toString(),
});
check("POST with invalid name -> 400", invalidName.status === 400, String(invalidName.status));

// Test button endpoint: it validates and connects but never saves.
const badTokenTest = await fetch(`${base}/test`, {
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded" },
  body: "token=falso&name=x&host=h&port=3306&user=u",
});
const badTokenJson = await badTokenTest.json();
check("POST /test with a foreign token -> 403", badTokenTest.status === 403 && badTokenJson.ok === false);

const failedTest = await fetch(`${base}/test`, {
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams({
    token,
    name: "ventas",
    host: "127.0.0.1",
    port: "1",
    user: "mcp",
    password: "x",
  }).toString(),
});
const failedJson = await failedTest.json();
check(
  "POST /test reports a failed connection",
  failedTest.status === 200 && failedJson.ok === false && /refused|connect/i.test(failedJson.message),
  failedJson.message,
);
check("POST /test does not save the connection", !loadStore().connections.ventas);

const good = await fetch(`${base}/save`, {
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams({
    token,
    name: "ventas",
    host: "db.interna",
    port: "3307",
    user: "mcp",
    password: "secreto",
    database: "ventas",
    ssl: "1",
  }).toString(),
});
const htmlOk = await good.text();
check("valid POST -> 200 with confirmation", good.status === 200 && /Connection saved/.test(htmlOk));

const result = await Promise.race([
  alTerminar,
  new Promise((_, rechazar) => setTimeout(() => rechazar(new Error("timeout waiting onDone")), 5000)),
]);
check("onDone reports the connection", result.ok === true && result.name === "ventas");

const store = loadStore();
check("the connection was saved", store.connections.ventas?.user === "mcp", JSON.stringify(store.connections.ventas));
check("became active", store.active === "ventas", store.active);
check("saved TLS and database", store.connections.ventas.ssl === true && store.connections.ventas.database === "ventas");

const waitFor = (promise) =>
  Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error("timeout waiting onDone")), 5000)),
  ]);

const openEditForm = async () => {
  let resolveDone;
  const done = new Promise((resolve) => {
    resolveDone = resolve;
  });
  const edit = await openForm({
    prefill: {
      name: "ventas",
      host: "db.interna",
      port: 3307,
      user: "mcp",
      database: "ventas",
      ssl: true,
      hasPassword: true,
    },
    connections: ["ventas"],
    onDone: (result) => resolveDone(result),
  });
  return { edit, done, base: `http://127.0.0.1:${edit.port}`, token: new URL(edit.url).searchParams.get("token") };
};

// Editing prefills everything except the password and keeps it if left blank.
const firstEdit = await openEditForm();
const editHtml = await (await fetch(firstEdit.edit.url)).text();
check(
  "editing prefills the saved connection",
  editHtml.includes('value="db.interna"') && editHtml.includes('value="mcp"'),
  editHtml.replace(/\s+/g, " ").slice(0, 80),
);
check("editing shows the keep-password hint", /keep the saved one/i.test(editHtml));

const keepPassword = await fetch(`${firstEdit.base}/save`, {
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams({
    token: firstEdit.token,
    name: "ventas",
    host: "db.interna",
    port: "3307",
    user: "mcp",
    password: "",
    database: "ventas",
    ssl: "1",
  }).toString(),
});
check("saving with a blank password succeeds", keepPassword.status === 200, String(keepPassword.status));
const keepResult = await waitFor(firstEdit.done);
check("the edit form reports success", keepResult.ok === true);
check(
  "a blank password keeps the stored one",
  loadStore().connections.ventas.password === "secreto",
  loadStore().connections.ventas.password,
);

// The explicit checkbox is the only way to clear it.
const secondEdit = await openEditForm();
const clearPassword = await fetch(`${secondEdit.base}/save`, {
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams({
    token: secondEdit.token,
    name: "ventas",
    host: "db.interna",
    port: "3307",
    user: "mcp",
    password: "",
    clear_password: "1",
    database: "ventas",
    ssl: "1",
  }).toString(),
});
check("clearing the password succeeds", clearPassword.status === 200, String(clearPassword.status));
await waitFor(secondEdit.done);
check("clear_password really clears it", loadStore().connections.ventas.password === "", JSON.stringify(loadStore().connections.ventas.password));

// Unix socket connections do not need host/port.
let resolveSocket;
const socketDone = new Promise((resolve) => {
  resolveSocket = resolve;
});
const socketForm = await openForm({
  prefill: { name: "socketdb" },
  connections: ["ventas"],
  onDone: (result) => resolveSocket(result),
});
const socketToken = new URL(socketForm.url).searchParams.get("token");
const socketSave = await fetch(`http://127.0.0.1:${socketForm.port}/save`, {
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams({
    token: socketToken,
    name: "socketdb",
    host: "",
    port: "",
    socket_path: "/tmp/mysql.sock",
    user: "mcp",
    password: "x",
  }).toString(),
});
check("saving a socket connection succeeds", socketSave.status === 200, String(socketSave.status));
await waitFor(socketDone);
const socketCreds = loadStore().connections.socketdb;
check(
  "the socket path is stored with default host/port",
  socketCreds?.socketPath === "/tmp/mysql.sock" &&
    socketCreds?.host === "127.0.0.1" &&
    socketCreds?.port === 3306,
  JSON.stringify(socketCreds),
);

fs.rmSync(STORE, { force: true });
fs.rmSync(URLFILE, { force: true });

console.log("");
if (failures) {
  console.error(`${failures} test(s) failed`);
  process.exit(1);
}
console.log("All tests passed");
