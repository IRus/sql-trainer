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
  assert.equal(payload.status, "ok");
  assert.equal(payload.database, true);
  assert.equal(typeof payload.review, "boolean");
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

// Запускается только против стенда с настроенной моделью: без LLM_BASE_URL
// сервер оставляет проверку выключенной и подмену данных не заметит.
test("подогнанный под ответ запрос не проходит смысловую проверку", async (context) => {
  const { payload: health } = await json("/api/health");
  if (!health.review) {
    context.skip("смысловая проверка выключена: не задан LLM_BASE_URL");
    return;
  }

  const hardcoded = `SELECT name, price
FROM (VALUES
  (1, 'SQL с нуля', '79.90'),
  (2, 'Продвинутый SQL', '129.50'),
  (3, 'Блокнот аналитика', '18.00'),
  (4, 'Набор стикеров', '12.50'),
  (5, 'Механическая клавиатура', '320.00'),
  (6, 'USB-хаб', '89.90'),
  (7, 'Архивный справочник', '45.00'),
  (8, 'Веб-камера', '150.00')
) AS t (sort, name, price)
ORDER BY sort;`;

  const { response, payload } = await json("/api/lessons/select-from/check", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sql: hardcoded })
  });

  assert.equal(response.status, 200, JSON.stringify(payload));
  assert.equal(payload.review?.status, "ok", JSON.stringify(payload.review));
  assert.equal(payload.review.verdict, "cheats", payload.review.summary);
  assert.equal(payload.passed, false);

  const honest = await json("/api/lessons/select-from/check", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sql: "SELECT name, price FROM products ORDER BY id;" })
  });
  assert.equal(honest.payload.passed, true, honest.payload.message);
  assert.notEqual(honest.payload.review?.verdict, "cheats", honest.payload.review?.summary);
});

test("прогресс объединяется между устройствами и не смешивается между учениками", async (context) => {
  const { payload: health } = await json("/api/health");
  if (!health.sync) {
    return context.skip("Синхронизация выключена: задайте PROGRESS_DATABASE_URL.");
  }

  // Подпись Access здесь не проверяется, поэтому тестовый токен собирается вручную.
  const accessHeader = (subject) => ({
    "Cf-Access-Jwt-Assertion": [
      Buffer.from(JSON.stringify({ alg: "RS256" })).toString("base64url"),
      Buffer.from(JSON.stringify({
        sub: subject,
        email: `${subject}@example.com`,
        exp: Math.floor(Date.now() / 1000) + 3600
      })).toString("base64url"),
      "signature"
    ].join(".")
  });

  const put = (subject, body) => json("/api/progress", {
    method: "PUT",
    headers: { "Content-Type": "application/json", ...accessHeader(subject) },
    body: JSON.stringify(body)
  });

  const subject = `test-${process.pid}`;
  context.after(() => fetch(`${baseUrl}/api/progress`, { method: "DELETE", headers: accessHeader(subject) }));

  const first = await put(subject, { completed: ["where"], drafts: { where: "SELECT 1;" } });
  assert.equal(first.payload.identified, true, JSON.stringify(first.payload));

  const second = await put(subject, { completed: ["null", "нет-такого-урока"], drafts: { null: "SELECT NULL;" } });
  assert.deepEqual([...second.payload.completed].sort(), ["null", "where"]);
  assert.equal(second.payload.drafts.where, "SELECT 1;", "отметки другого устройства не должны пропадать");

  const stranger = await json("/api/progress", { headers: accessHeader(`${subject}-other`) });
  assert.deepEqual(stranger.payload.completed, [], "прогресс другого ученика виден не должен");

  const anonymous = await json("/api/progress");
  assert.equal(anonymous.payload.identified, false, "без Access прогресс остаётся локальным");
});

test("главная страница и статические ресурсы доступны", async () => {
  for (const path of ["/", "/styles.css", "/app.js", "/favicon.svg"]) {
    const response = await fetch(`${baseUrl}${path}`);
    assert.equal(response.status, 200, path);
    assert.ok((await response.text()).length > 100, path);
  }
});
