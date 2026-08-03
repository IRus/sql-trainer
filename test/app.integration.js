import test from "node:test";
import assert from "node:assert/strict";
import { getLessons } from "../src/lessons.js";

const baseUrl = process.env.APP_URL ?? "http://127.0.0.1:3000";

async function json(path, options) {
  const response = await fetch(`${baseUrl}${path}`, options);
  const payload = await response.json();
  return { response, payload };
}

test("приложение и PostgreSQL сообщают о готовности", async () => {
  const { response, payload } = await json("/api/health");
  assert.equal(response.status, 200);
  assert.deepEqual(payload, { status: "ok", database: true });
});

test("стартовое решение каждого из 21 урока проходит реальную проверку", async (context) => {
  const { response, payload: catalog } = await json("/api/catalog");
  assert.equal(response.status, 200);
  assert.equal(catalog.lessons.length, 21);
  assert.ok(catalog.lessons.every((lesson) => !("solutionSql" in lesson.task)));
  const lessons = getLessons();
  assert.deepEqual(catalog.lessons.map((lesson) => lesson.id), lessons.map((lesson) => lesson.id));

  for (const lesson of lessons) {
    await context.test(`${lesson.number}. ${lesson.title}`, async () => {
      const result = await json(`/api/lessons/${lesson.id}/check`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sql: lesson.task.solutionSql })
      });
      assert.equal(result.response.status, 200, JSON.stringify(result.payload));
      assert.equal(result.payload.passed, true, result.payload.message);
    });
  }
});

test("заготовки требуют самостоятельного исправления", async (context) => {
  const lessons = getLessons();
  for (const lesson of lessons) {
    await context.test(`${lesson.number}. ${lesson.title}`, async () => {
      const result = await json(`/api/lessons/${lesson.id}/check`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sql: lesson.task.starterSql })
      });
      assert.notEqual(result.payload.passed, true, "заготовка не должна быть готовым решением");
    });
  }
});

test("API отклоняет опасный SQL", async () => {
  const { response, payload } = await json("/api/lessons/select-from/check", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sql: "DROP TABLE products;" })
  });
  assert.equal(response.status, 400);
  assert.equal(payload.error.code, "UNSAFE_SQL");
});

test("изменения одного запуска не попадают в следующий", async () => {
  const update = await json("/api/lessons/update/run", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sql: "UPDATE products SET stock = 0 WHERE id = 1;" })
  });
  assert.equal(update.response.status, 200);
  assert.equal(update.payload.rowCount, 1);

  const freshRead = await json("/api/lessons/select-from/run", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sql: "SELECT stock FROM products WHERE id = 1;" })
  });
  assert.equal(freshRead.response.status, 200);
  assert.deepEqual(freshRead.payload.rows, [[12]]);
});

test("первый урок не принимает случайный порядок без ORDER BY id", async () => {
  const { response, payload } = await json("/api/lessons/relational-model/check", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sql: "SELECT id, name, city FROM customers;" })
  });
  assert.equal(response.status, 200);
  assert.equal(payload.passed, false);
  assert.match(payload.message, /ORDER BY id/i);
});

test("примеры второго урока находят схему archive и её customers", async () => {
  const lesson = getLessons()[1];
  const schemas = await json(`/api/lessons/${lesson.id}/run`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sql: lesson.examples[0].sql })
  });
  assert.equal(schemas.response.status, 200, JSON.stringify(schemas.payload));
  assert.ok(schemas.payload.rows.some((row) => row[0] === "archive"));

  const tables = await json(`/api/lessons/${lesson.id}/run`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sql: lesson.examples[1].sql })
  });
  assert.equal(tables.response.status, 200, JSON.stringify(tables.payload));
  assert.ok(tables.payload.rows.some((row) => row[0] === "archive" && row[1] === "customers"));
});

test("все примеры выполняются, но ни один не принимается как решение", async (context) => {
  for (const lesson of getLessons()) {
    for (const [index, example] of lesson.examples.entries()) {
      await context.test(`${lesson.number}.${index + 1} ${example.title}`, async () => {
        const result = await json(`/api/lessons/${lesson.id}/check`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ sql: example.sql })
        });
        assert.equal(result.response.status, 200, JSON.stringify(result.payload));
        assert.equal(result.payload.passed, false, "пример не должен быть готовым ответом");
      });
    }
  }
});

test("главная страница и статические ресурсы доступны", async () => {
  for (const path of ["/", "/styles.css", "/app.js", "/favicon.svg"]) {
    const response = await fetch(`${baseUrl}${path}`);
    assert.equal(response.status, 200, path);
    assert.ok((await response.text()).length > 100, path);
  }
});
