# mcp-mysql

MySQL MCP server for Kiro and OpenCode: **multiple named connections**, free reads, and writes that always
require confirmation. Cross-platform, no native dependencies.

## Install (binary, recommended)

Download the file for your platform from
[the latest release](https://github.com/steverova/mcp-mysql/releases/latest):

| Platform | File |
|---|---|
| Windows x64 | `mysql-mcp-windows-x64.exe` |
| Linux x64 | `mysql-mcp-linux-x64` |
| macOS Apple Silicon | `mysql-mcp-darwin-arm64` |
| macOS Intel | `mysql-mcp-darwin-x64` |

No Node, no `npm install`: the runtime and dependencies are inside the file.

### Windows

```powershell
New-Item -ItemType Directory -Force C:\Tools\mcp-mysql
Move-Item "$env:USERPROFILE\Downloads\mysql-mcp-windows-x64.exe" C:\Tools\mcp-mysql\mysql-mcp.exe
Unblock-File C:\Tools\mcp-mysql\mysql-mcp.exe          # clears the SmartScreen mark

$dir = "C:\Tools\mcp-mysql"
if (([Environment]::GetEnvironmentVariable("Path","User")) -split ';' -notcontains $dir) {
  [Environment]::SetEnvironmentVariable("Path", "$([Environment]::GetEnvironmentVariable('Path','User'));$dir", "User")
}
```

Open a new terminal afterwards.

### macOS / Linux

```bash
mkdir -p ~/.local/bin
mv ~/Downloads/mysql-mcp-darwin-arm64 ~/.local/bin/mysql-mcp
chmod +x ~/.local/bin/mysql-mcp
xattr -d com.apple.quarantine ~/.local/bin/mysql-mcp   # macOS only
export PATH="$HOME/.local/bin:$PATH"                    # add to ~/.zshrc or ~/.bashrc
```

### Then, once

```bash
mysql-mcp add          # create the first connection (opens the browser)
mysql-mcp doctor       # verify it connects
mysql-mcp kiro         # register the MCP in Kiro (kiro-cli / IDE)
mysql-mcp opencode     # register the MCP in OpenCode
```

With OpenCode V2 the registration is applied live; restart only if you are still on V1. The first
time it touches data it asks:

```
Current DB: local → local@127.0.0.1:3306/demo
Do you want to continue with this one?
```

Answer yes and it calls `confirm_connection`. Nothing runs before you confirm.

> If you skip the PATH step, use the full path (`C:\Tools\mcp-mysql\mysql-mcp.exe status`). OpenCode
> never needs the PATH: `mysql-mcp opencode` writes the absolute path into its config.

---

## Commands

| Command | What it does |
|---|---|
| `mysql-mcp status` | Selected database, server, TLS |
| `mysql-mcp list` | All connections (`*` = active) |
| `mysql-mcp add [name]` | Create or edit a connection (browser) |
| `mysql-mcp use [name]` | Activate one (no name: picker) |
| `mysql-mcp remove [name]` | Delete one (no name: picker) |
| `mysql-mcp doctor [--all]` | Test connections |
| `mysql-mcp kiro` | Register in Kiro (kiro-cli / IDE); `--project`, `--dry-run` |
| `mysql-mcp opencode` | Register in OpenCode; `--project`, `--dry-run`, `--v1` / `--v2` to force the format |
| `mysql-mcp path` | Where connections are stored |

`add --tui` uses a terminal wizard instead of the browser. `remove --all` deletes everything.

On OpenCode V2 the registration writes the server under `mcp.servers.mysql` with `codemode: false`
(tools exposed directly, matching the permission rules) and a 120 s execution timeout. Remove
`codemode` from the entry if you prefer Code Mode.

## In Kiro

```bash
mysql-mcp kiro            # ~/.kiro/settings/mcp.json
mysql-mcp kiro --project  # .kiro/settings/mcp.json of the current project
```

It writes `mcpServers.mysql` and puts only the read tools and `propose_*` in `autoApprove`. Kiro asks
before every `confirm_*`, `use_connection`, `save_connection`, `remove_connection` and `reset_credentials`
call, and the command removes them from `autoApprove` if you added them. Restart kiro-cli or run `/mcp`.
In a custom agent, set `"includeMcpJson": true` or declare the server in its `mcpServers`.

## In OpenCode

| You say | It calls |
|---|---|
| "which connections do I have?" | `list_connections` |
| "which database are you on?" | `connection_info` |
| "yes, continue" | `confirm_connection` |
| "connect to sales" | `use_connection` then `confirm_connection` |
| "show me the tables / the views" | `list_tables` (`type=table|view`) |
| "where is the column `email`?" | `search_schema` |
| "give me the DDL of `clientes`" | `show_create` |
| "dump the whole schema" | `export_schema` |
| "list the stored procedures" | `list_routines` |
| "why is this query slow?" | `explain_query` (`analyze=true` to measure) |
| "how many customers are there?" | `query_read` |

Any data tool accepts `connection` to target another connection without switching:

> "query sales without changing the active connection"

### One selection per window

Each OpenCode window keeps its own active connection. `mysql-mcp use` only changes the **default for
new windows**; a window that already confirmed keeps working with its own. Restart a window to pick
up a new default. The confirmation expires after 30 min of inactivity by default
(`MCP_MYSQL_SESSION_TTL_SECONDS`, sliding); activity keeps it alive.

## Tools

| Tool | Writes? |
|---|---|
| `connection_info`, `list_connections` | No |
| `list_databases`, `list_tables` (paged with `limit`/`offset`), `describe_table`, `search_schema` | No |
| `list_routines`, `show_create`, `export_schema`, `explain_query` | No |
| `validate_sql` (`PREPARE` + `EXPLAIN`: checks without running) | No |
| `query_read` (`SELECT`/`SHOW`/`DESCRIBE`/`EXPLAIN`, `READ ONLY`) | No |
| `propose_write` (validates, estimates impact, returns a token) | **No** |
| `confirm_write` (runs only with a valid token) | Yes |
| `propose_script` (plans a multi-statement migration, returns a token) | **No** |
| `confirm_script` (runs the approved script, stops at the first error) | Yes |
| `save_connection`, `use_connection`, `confirm_connection`, `remove_connection`, `reset_credentials` | No (config) |

### Getting to know a database

```
list_databases                      schemas, charset, collation
search_schema({ term: "factura" })  tables, columns, routines and triggers by name
describe_table                       columns, indexes, foreign keys
show_create({ type, name })          exact DDL of table/view/procedure/function/trigger/event
export_schema                        the whole schema as one runnable script
list_tables({ type, limit, offset })  tables/views, paged (total + hasMore)
explain_query({ sql, analyze })      plan + hints (full scan, no index, filesort)
validate_sql({ sql })                syntax, tables, columns and the plan: nothing runs
```

`export_schema` is the one to hand to an agent (or to commit): it emits `CREATE TABLE`, `CREATE
VIEW`, routines, triggers and events with `DELIMITER ;;` where a body needs it. The result is
accepted directly by `propose_script` (the splitter understands `DELIMITER`), so a dump can be
re-applied without going line by line.

### Writes take two steps

```
propose_write(sql)  ->  { token, impact, warnings }   nothing changed
        ↓ you confirm
confirm_write(sql, token)  ->  { status: "EXECUTED", affected: N }
```

The token is single-use, expires after 300 s, is bound to the statement **and its literals** and the
connection, and `UPDATE`/`DELETE` without `WHERE` needs `allow_full_table=true`. The guard looks
at top-level SQL: a `where` inside a string or a CTE does not hide a whole-table mutation.

### Stored routines, views and indexes

One statement per call still applies to everything, **except** `CREATE PROCEDURE` / `FUNCTION` /
`TRIGGER` / `EVENT`: their `BEGIN ... END` body needs internal semicolons, so they are allowed as a
single statement. The body must close with `END` and carry nothing after it (`... END; DROP TABLE x`
is rejected), and the connection runs with `multipleStatements: false`, so a trailing statement can
never execute either.

`CALL` is accepted through `propose_write` + `confirm_write` (it runs stored code, so it counts as a
write). `CREATE VIEW`, `CREATE INDEX`, `ALTER VIEW` and `DROP ...` go through the same two steps.

### Migrations: many statements, one confirmation

```
propose_script(script)  ->  { plan: [...], warnings, token }   nothing changed
        ↓ you confirm
confirm_script(script, token)  ->  { executed: N, results: [...], failedAt }
```

Each statement is classified on its own (a read inside the script is rejected), semicolons inside
string literals or `BEGIN ... END` bodies are not treated as separators, and execution stops at the
first error telling you exactly where. Every statement runs on **the same connection**, so `SET`,
`USE` and temporary tables keep their state across the script. When every statement is DML the whole
script runs in one transaction and rolls back together on error; DDL cannot be rolled back, so the
proposal says so. `DELIMITER` directives are honoured, and `MYSQL_MAX_SCRIPT_STATEMENTS` (100 by
default) caps the size. The connection is discarded afterwards, so `SET`/`USE` and temporary
tables cannot leak into later queries.

---

## Where credentials live

`%APPDATA%\mcp-mysql\connections.json` on Windows, `~/.config/mcp-mysql/connections.json`
elsewhere. It is created with **user-only permissions** (`0600`, ACL on Windows).

**The password is stored in plain text.** No encryption. Same as `~/.aws/credentials`. Anyone
running as your user can read it, and it lands in backups. Mitigate it with a least-privilege MySQL
user (`SELECT, INSERT, UPDATE, DELETE` on your schema only), or skip the file entirely with
`MYSQL_USER` / `MYSQL_PASSWORD` environment variables.

TLS certificates are **verified** by default. For a self-signed server set `MYSQL_SSL_VERIFY=false`
(or `sslVerify:false` in the connection) and pin the CA with `MYSQL_SSL_CA` (PEM text or a path).
`MYSQL_WRITE_ENABLED=false` makes everything read-only, and `MYSQL_QUERY_TIMEOUT_MS` (30 s by
default) cancels runaway reads. A Unix socket can be used instead of host/port with `MYSQL_SOCKET`
(or the socket field in the form); TLS is verified by default.

### Audit log

Every proposed/executed write, script and connection change is appended to a JSONL file next to the
connections file (`audit.jsonl`). Override it with `MCP_MYSQL_AUDIT_LOG=/path/audit.jsonl`, rotate
with `MCP_MYSQL_AUDIT_MAX_BYTES` (5 MB by default, keeps one backup), or disable it with
`MCP_MYSQL_AUDIT_LOG=off`. Passwords are never logged; statements are, so a literal can contain
sensitive data. `connection_info` returns the audit path.

## Language

Messages exist in Spanish and English, chosen from your OS regional settings. Force one with
`MCP_MYSQL_LANG=es` or `MCP_MYSQL_LANG=en`. Texts live in `src/locales/{es,en}.json`.

---

## From source (alternative)

Only needed if you want to modify the code:

```bash
npm install
npm link          # same `mysql-mcp` command, running on Node
npm run test:all    # config, i18n, audit, classifier, protocol, store, form and OpenCode config: no MySQL needed
npm run test:live   # integration against a real database (views, routines, EXPLAIN; cleans up)
npm run test:docker # starts MySQL 8.4 in Docker, runs test:live and removes it
npm run build       # rebuild the binary for your platform
```

For `test:live`, either export `MYSQL_USER` / `MYSQL_PASSWORD` / `MYSQL_DATABASE`, or point
`MCP_MYSQL_STORE` at a `connections.json`. Run it against a development database: it creates and
drops `mcp_live_*` objects. `npm run test:docker` does all of that with a disposable MySQL 8.4
container (port 3307) and the seed in `test/docker/init.sql`.

## More

- [`USAGE.md`](USAGE.md) — step-by-step guide (Spanish, more detail)
- `LICENSE` — MIT
- `mysql-mcp opencode --dry-run` — see exactly what would change in your OpenCode config
