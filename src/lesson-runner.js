import pg from "pg";
import {
  assertSqlAllowed,
  splitSqlStatements,
  statementKinds,
  stripSqlLiterals
} from "./sql-safety.js";
import { withSandbox, withTransactionLesson } from "./database.js";
import { applyReview, reviewSolution } from "./llm-review.js";

const { Query } = pg;
const RESULT_ROW_LIMIT = 100;
const RESULT_FETCH_LIMIT = RESULT_ROW_LIMIT + 1;

function resultList(queryResult) {
  return Array.isArray(queryResult) ? queryResult : [queryResult];
}

function queryWithBoundedBuffer(client, statement) {
  const query = new Query(statement);
  const rowsSeen = new WeakMap();

  query.on("row", (row, result) => {
    const seen = (rowsSeen.get(result) ?? 0) + 1;
    rowsSeen.set(result, seen);

    if (seen <= RESULT_FETCH_LIMIT) {
      result.addRow(row);
    }
  });

  return new Promise((resolve, reject) => {
    query.once("error", reject);
    query.once("end", resolve);
    client.query(query);
  });
}

async function querySelectWithLimit(client, statement) {
  const ownTransaction = client.getTransactionStatus() === "I";

  if (ownTransaction) {
    await client.query("BEGIN");
  }

  try {
    await client.query(
      `DECLARE sql_trainer_result NO SCROLL CURSOR FOR ${statement}`
    );
    const result = await client.query(
      `FETCH FORWARD ${RESULT_FETCH_LIMIT} FROM sql_trainer_result`
    );
    await client.query("CLOSE sql_trainer_result");

    if (ownTransaction) {
      await client.query("COMMIT");
    }

    result.command = "SELECT";
    result.rowCount = result.rows.length;
    return result;
  } catch (error) {
    if (ownTransaction) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // Подключение будет уничтожено внешней обёрткой песочницы.
      }
    }
    throw error;
  }
}

async function executeStudentSql(client, sql) {
  const statements = splitSqlStatements(sql);
  const kinds = statementKinds(sql);

  if (statements.length === 0) {
    return queryWithBoundedBuffer(client, sql);
  }

  const results = [];
  for (const [index, statement] of statements.entries()) {
    const result = kinds[index] === "select"
      ? await querySelectWithLimit(client, statement)
      : await queryWithBoundedBuffer(client, statement);
    results.push(result);
  }

  return results.length === 1 ? results[0] : results;
}

function lastUsefulResult(queryResult) {
  const results = resultList(queryResult);
  return [...results].reverse().find((result) => result?.fields?.length) ?? results.at(-1);
}

function displayValue(value) {
  if (value instanceof Date) {
    const iso = value.toISOString();
    return iso.endsWith("T00:00:00.000Z") ? iso.slice(0, 10) : iso;
  }
  if (typeof value === "bigint") return value.toString();
  if (Buffer.isBuffer(value)) return `[binary: ${value.length} bytes]`;
  return value;
}

function canonicalValue(value) {
  const displayed = displayValue(value);
  if (displayed === null || displayed === undefined) return null;
  if (typeof displayed === "object") return JSON.stringify(displayed);
  return String(displayed);
}

function resultMatrix(queryResult) {
  const result = lastUsefulResult(queryResult);
  const columns = result?.fields?.map((field) => field.name) ?? [];
  const rows = (result?.rows ?? []).map((row) => columns.map((column) => row[column]));
  return { columns, rows };
}

export function formatExecution(queryResult) {
  const results = resultList(queryResult);
  const result = lastUsefulResult(queryResult);
  const columns = result?.fields?.map((field) => field.name) ?? [];
  const allRows = result?.rows ?? [];
  const rows = allRows
    .slice(0, RESULT_ROW_LIMIT)
    .map((row) => columns.map((column) => displayValue(row[column])));

  return {
    command: result?.command ?? "QUERY",
    rowCount: result?.rowCount ?? allRows.length ?? 0,
    columns,
    rows,
    truncated: allRows.length > rows.length,
    statements: results.map((item) => ({ command: item.command, rowCount: item.rowCount ?? 0 }))
  };
}

function compareMatrix(actualResult, expected) {
  const actual = resultMatrix(actualResult);
  const expectedColumns = expected.columns;
  const actualColumns = actual.columns;

  if (JSON.stringify(actualColumns) !== JSON.stringify(expectedColumns)) {
    return {
      passed: false,
      message: `Проверьте столбцы и псевдонимы. Ожидалось: ${expectedColumns.join(", ")}; получено: ${actualColumns.join(", ") || "нет столбцов"}.`
    };
  }

  const actualRows = actual.rows.map((row) => row.map(canonicalValue));
  const expectedRows = expected.rows.map((row) => row.map(canonicalValue));

  if (!expected.ordered) {
    const byJson = (left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right));
    actualRows.sort(byJson);
    expectedRows.sort(byJson);
  }

  if (actualRows.length !== expectedRows.length) {
    return {
      passed: false,
      message: `Число строк пока не совпало: ожидалось ${expectedRows.length}, получено ${actualRows.length}. Проверьте фильтр, JOIN или группировку.`
    };
  }

  for (let rowIndex = 0; rowIndex < expectedRows.length; rowIndex += 1) {
    for (let columnIndex = 0; columnIndex < expectedColumns.length; columnIndex += 1) {
      if (actualRows[rowIndex][columnIndex] !== expectedRows[rowIndex][columnIndex]) {
        return {
          passed: false,
          message: `Первое отличие — строка ${rowIndex + 1}, столбец ${expectedColumns[columnIndex]}. Ожидалось «${expectedRows[rowIndex][columnIndex] ?? "NULL"}», получено «${actualRows[rowIndex][columnIndex] ?? "NULL"}».`
        };
      }
    }
  }

  return { passed: true };
}

async function validateTableShape(client, validation) {
  const columnsResult = await client.query(
    `SELECT column_name, data_type, is_nullable
       FROM information_schema.columns
      WHERE table_schema LIKE 'pg_temp_%'
        AND table_name = $1
      ORDER BY ordinal_position`,
    [validation.table]
  );

  const expectedColumns = [
    { column_name: "id", data_type: "integer", is_nullable: "NO" },
    { column_name: "product_id", data_type: "integer", is_nullable: "NO" },
    { column_name: "rating", data_type: "integer", is_nullable: "NO" }
  ];

  if (JSON.stringify(columnsResult.rows) !== JSON.stringify(expectedColumns)) {
    return {
      passed: false,
      message: "Структура reviews пока отличается. Нужны ровно три INTEGER-столбца: id, product_id и rating; все обязательные."
    };
  }

  const primaryKeyResult = await client.query(
    `SELECT string_agg(a.attname::text, ',' ORDER BY key_position.ordinality) AS columns
       FROM pg_index i
       CROSS JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS key_position(attnum, ordinality)
       JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = key_position.attnum
      WHERE i.indrelid = to_regclass($1)
        AND i.indisprimary`,
    [validation.table]
  );

  const primaryColumns = primaryKeyResult.rows[0]?.columns;
  if (primaryColumns !== "id") {
    return { passed: false, message: "Добавьте PRIMARY KEY именно столбцу id." };
  }

  return { passed: true };
}

async function validateIndex(client, validation) {
  const result = await client.query(
    `SELECT EXISTS (
       SELECT 1
         FROM pg_index i
         JOIN pg_class t ON t.oid = i.indrelid
         JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = ANY(i.indkey)
        WHERE t.oid = to_regclass($1)
          AND a.attname = $2
          AND NOT i.indisprimary
     ) AS exists`,
    [validation.table, validation.column]
  );

  return result.rows[0]?.exists
    ? { passed: true }
    : { passed: false, message: `Индекс на ${validation.table}.${validation.column} пока не найден.` };
}

async function checkInsideSandbox(client, lesson, sql) {
  const executionResult = await executeStudentSql(client, sql);
  const validation = lesson.validation;
  let verdict;

  const cleanedSql = stripSqlLiterals(sql);
  const missingRequirement = validation.requiredSql?.find((requirement) => {
    const matches = cleanedSql.match(requirement.pattern) ?? [];
    return matches.length < (requirement.minimum ?? 1);
  });

  if (missingRequirement) {
    return {
      passed: false,
      message: missingRequirement.message,
      execution: formatExecution(executionResult)
    };
  }

  if (validation.type === "result" || validation.type === "transaction") {
    verdict = compareMatrix(executionResult, validation);
  } else if (validation.type === "state") {
    const stateResult = await client.query(validation.query);
    verdict = compareMatrix(stateResult, validation);
  } else if (validation.type === "table-shape") {
    verdict = await validateTableShape(client, validation);
  } else if (validation.type === "index") {
    verdict = await validateIndex(client, validation);
  } else {
    throw new Error(`Неизвестный тип проверки: ${validation.type}`);
  }

  return {
    ...verdict,
    message: verdict.passed ? lesson.task.successMessage : verdict.message,
    execution: formatExecution(executionResult)
  };
}

function assertTransactionShape(sql, lesson) {
  if (lesson.validation.type !== "transaction") return;
  const kinds = statementKinds(sql);
  let cursor = -1;
  for (const required of lesson.validation.requiredKinds) {
    cursor = kinds.indexOf(required, cursor + 1);
    if (cursor === -1) {
      const names = lesson.validation.requiredKinds.map((kind) => kind.toUpperCase()).join(" → ");
      const error = new Error(`Сохраните порядок команд: ${names}.`);
      error.statusCode = 400;
      error.code = "TRANSACTION_SHAPE";
      throw error;
    }
  }
}

export async function runLessonSql(lesson, sql) {
  assertSqlAllowed(sql, lesson.task.allowedStatements);
  assertTransactionShape(sql, lesson);
  const sandbox = lesson.validation.type === "transaction" ? withTransactionLesson : withSandbox;
  return sandbox(async (client) => (
    formatExecution(await executeStudentSql(client, sql))
  ));
}

export async function checkLessonSql(lesson, sql, reviewOptions = {}) {
  assertSqlAllowed(sql, lesson.task.allowedStatements);
  assertTransactionShape(sql, lesson);
  const sandbox = lesson.validation.type === "transaction" ? withTransactionLesson : withSandbox;
  const result = await sandbox((client) => checkInsideSandbox(client, lesson, sql));

  // Неверный результат разбирать у модели незачем: подсказка уже конкретнее.
  // Смысловое ревью идёт вне песочницы, чтобы не держать подключение к базе.
  if (!result.passed) return result;

  const review = await reviewSolution({ lesson, sql, execution: result.execution }, reviewOptions);
  return applyReview(result, review);
}
