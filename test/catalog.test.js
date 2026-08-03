import test from "node:test";
import assert from "node:assert/strict";
import { blocks, getLessons, publicCatalog, publicLesson } from "../src/lessons.js";

test("каталог содержит все 21 темы из семи блоков", () => {
  const lessons = getLessons();
  assert.equal(blocks.length, 7);
  assert.equal(lessons.length, 21);
  assert.deepEqual(lessons.map((lesson) => lesson.number), Array.from({ length: 21 }, (_, index) => index + 1));
  assert.equal(new Set(lessons.map((lesson) => lesson.id)).size, 21);
  assert.ok(lessons.every((lesson) => blocks.some((block) => block.id === lesson.blockId)));
});

test("каждый урок проходит путь подробное объяснение → пример → проверяемое задание", () => {
  for (const lesson of getLessons()) {
    assert.ok(lesson.summary.length > 20, `summary урока ${lesson.number}`);
    assert.ok(lesson.intro.length > 200, `intro урока ${lesson.number}`);
    assert.ok(lesson.goals.length >= 3, `goals урока ${lesson.number}`);
    assert.ok(lesson.theory.length >= 4, `theory урока ${lesson.number}`);
    assert.ok(
      lesson.theory.reduce((length, item) => length + item.text.length, 0) > 900,
      `подробность theory урока ${lesson.number}`
    );
    assert.ok(
      lesson.theory.every((item) => item.title.length > 5 && item.text.length > 150),
      `полнота карточек theory урока ${lesson.number}`
    );
    assert.ok(lesson.examples.length >= 1, `examples урока ${lesson.number}`);
    assert.ok(lesson.examples.every((example) => example.sql && example.explanation));
    assert.ok(lesson.task.prompt.length > 20, `task prompt урока ${lesson.number}`);
    assert.ok(lesson.task.starterSql.length > 5, `starter SQL урока ${lesson.number}`);
    assert.ok(lesson.task.solutionSql.length > 5, `solution SQL урока ${lesson.number}`);
    assert.notEqual(lesson.task.starterSql, lesson.task.solutionSql, `заготовка не должна выдавать ответ урока ${lesson.number}`);
    assert.ok(lesson.task.hints.length >= 2, `hints урока ${lesson.number}`);
    assert.ok(lesson.task.allowedStatements.length >= 1, `allowed statements урока ${lesson.number}`);
    assert.ok(lesson.validation?.type, `validation урока ${lesson.number}`);
  }
});

test("каждый урок рассказывает историю из практики тестировщика", () => {
  for (const lesson of getLessons()) {
    const story = lesson.story;
    assert.ok(story, `story урока ${lesson.number}`);
    assert.ok(story.title.length > 10, `заголовок story урока ${lesson.number}`);
    assert.ok(story.paragraphs.length >= 2, `объём story урока ${lesson.number}`);
    assert.ok(
      story.paragraphs.every((paragraph) => paragraph.length > 120),
      `подробность story урока ${lesson.number}`
    );
    assert.ok(
      story.artifact.title.length > 5 && story.artifact.body.length > 60,
      `наглядный артефакт story урока ${lesson.number}`
    );
    assert.ok(story.takeaway.length > 60, `вывод story урока ${lesson.number}`);
  }

  const indexesStory = getLessons().find((lesson) => lesson.id === "indexes").story;
  assert.match(indexesStory.artifact.body, /create\s+index/i, "история про индексы показывает CREATE INDEX");
  assert.match(indexesStory.artifact.body, /customer_id/i, "история про индексы показывает индексируемый столбец");
});

test("секреты проверки не выдаются публичным API-каталогом", () => {
  const lesson = getLessons()[0];
  assert.equal(publicLesson(lesson).validation, undefined);
  assert.equal(publicLesson(lesson).task.solutionSql, undefined);
  const catalog = publicCatalog();
  assert.equal(catalog.totalLessons, 21);
  assert.ok(catalog.totalMinutes > 180);
  assert.ok(catalog.lessons.every((item) => !("validation" in item)));
  assert.ok(catalog.lessons.every((item) => !("solutionSql" in item.task)));
});

test("курс действительно покрывает JOIN, изменение структуры и транзакции", () => {
  const ids = new Set(getLessons().map((lesson) => lesson.id));
  for (const required of [
    "inner-join", "left-join", "right-full-join", "insert", "update", "delete",
    "create-table", "indexes", "subqueries", "transactions"
  ]) {
    assert.ok(ids.has(required), `нет обязательного урока ${required}`);
  }
});

test("первый пример объясняет приём, но не повторяет решение задания", () => {
  const firstLesson = getLessons()[0];
  assert.notEqual(firstLesson.examples[0].sql, firstLesson.task.solutionSql);
  assert.match(firstLesson.examples[0].sql, /SELECT name, city/i);
  assert.match(firstLesson.examples[0].sql, /FROM customers/i);
  assert.match(firstLesson.task.solutionSql, /FROM customers/i);
});

test("второй урок показывает метаданные и требует полное имя таблицы", () => {
  const lesson = getLessons()[1];
  assert.ok(lesson.examples.some((example) => /information_schema\.schemata/i.test(example.sql)));
  assert.ok(lesson.examples.some((example) => /information_schema\.tables/i.test(example.sql)));
  assert.match(lesson.task.solutionSql, /archive\.customers/i);
  assert.doesNotMatch(lesson.task.starterSql, /archive\.customers/i);
});

test("четвёртый урок показывает каждый заявленный способ фильтрации", () => {
  const lesson = getLessons()[3];
  const examplesSql = lesson.examples.map((example) => example.sql).join("\n");

  for (const operator of [
    /\band\b/i,
    /\bor\b/i,
    /\bin\s*\(/i,
    /\bbetween\b/i,
    /\blike\b/i
  ]) {
    assert.match(examplesSql, operator);
  }
});

test("ни один пример не совпадает с эталонным решением", () => {
  const normalizeSql = (sql) => sql
    .replace(/--[^\n\r]*/g, " ")
    .replace(/\s+/g, " ")
    .replace(/;+$/, "")
    .trim()
    .toLowerCase();

  for (const lesson of getLessons()) {
    const solution = normalizeSql(lesson.task.solutionSql);
    for (const [index, example] of lesson.examples.entries()) {
      assert.notEqual(
        normalizeSql(example.sql),
        solution,
        `пример ${index + 1} урока ${lesson.number} повторяет решение`
      );
    }
  }
});
