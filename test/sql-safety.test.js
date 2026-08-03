import test from "node:test";
import assert from "node:assert/strict";
import { assertSqlAllowed, splitSqlStatements, SqlSafetyError, statementKinds, stripSqlLiterals } from "../src/sql-safety.js";

test("определяет базовые виды учебных команд", () => {
  assert.deepEqual(statementKinds("SELECT 1; UPDATE products SET stock = 1;"), ["select", "update"]);
  assert.deepEqual(statementKinds("CREATE TABLE reviews (id integer); CREATE INDEX i ON reviews(id);"), ["create-table", "create-index"]);
  assert.deepEqual(statementKinds("BEGIN; ROLLBACK;"), ["begin", "rollback"]);
  assert.deepEqual(statementKinds("WITH totals AS (SELECT 1) SELECT * FROM totals"), ["select"]);
});

test("разрешает ожидаемый запрос и не реагирует на ключевое слово внутри строки", () => {
  assert.doesNotThrow(() => assertSqlAllowed("SELECT 'DROP TABLE' AS example", ["select"]));
  assert.doesNotThrow(() => assertSqlAllowed("SELECT table_schema, table_name FROM information_schema.tables", ["select"]));
  assert.match(stripSqlLiterals("SELECT '-- not a comment'"), /SELECT/);
});

test("блокирует команды вне задания", () => {
  assert.throws(
    () => assertSqlAllowed("UPDATE products SET stock = 0", ["select"]),
    (error) => error instanceof SqlSafetyError && /разрешены команды/i.test(error.message)
  );
});

test("не даёт спрятать команду за комментарием внутри строки", () => {
  // `--` внутри строкового литерала раньше съедал остаток строки и прятал DROP.
  assert.deepEqual(
    statementKinds("SELECT '--' ; DROP TABLE customers"),
    ["select", "drop"]
  );
  assert.throws(
    () => assertSqlAllowed("SELECT '--' ; DROP TABLE customers", ["select"]),
    SqlSafetyError
  );
  assert.deepEqual(splitSqlStatements("SELECT 'a;b'; SELECT 2"), ["SELECT 'a;b'", "SELECT 2"]);
});

test("распознаёт изменяющий данные CTE как запись, а не SELECT", () => {
  assert.deepEqual(
    statementKinds("WITH x AS (DELETE FROM orders RETURNING *) SELECT * FROM x"),
    ["delete"]
  );
  assert.throws(
    () => assertSqlAllowed("WITH x AS (DELETE FROM orders RETURNING *) SELECT * FROM x", ["select"]),
    (error) => error instanceof SqlSafetyError && /разрешены команды/i.test(error.message)
  );
  assert.doesNotThrow(
    () => assertSqlAllowed("WITH totals AS (SELECT 1) SELECT * FROM totals", ["select"])
  );
});

test("блокирует административные команды и системные функции", () => {
  for (const sql of [
    "DROP TABLE products",
    "COPY products TO '/tmp/products.csv'",
    "SELECT pg_sleep(10)",
    "SELECT * FROM pg_catalog.pg_roles",
    "SET statement_timeout = 0"
  ]) {
    assert.throws(() => assertSqlAllowed(sql, ["select", "create-table"]), SqlSafetyError, sql);
  }
});
