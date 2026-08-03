import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { databaseHealth, closeDatabase } from "./database.js";
import { getLesson, publicCatalog, publicLesson } from "./lessons.js";
import { runLessonSql, checkLessonSql } from "./lesson-runner.js";
import { reviewConfig } from "./llm-review.js";
import { identify } from "./identity.js";
import {
  clearProgress,
  closeProgress,
  mergeProgress,
  progressConfig,
  readProgress,
  sanitizeProgress
} from "./progress-store.js";

const port = Number(process.env.PORT ?? 3000);
const host = process.env.HOST ?? "0.0.0.0";
// Настройки LLM разбираются на старте: ошибка в переменных окружения должна
// остановить запуск, а не всплыть посреди проверки задания.
const review = reviewConfig();
const sync = progressConfig();
const publicDirectory = fileURLToPath(new URL("../public/", import.meta.url));
const MAX_BODY_BYTES = 32 * 1024;

const contentTypes = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".pdf": "application/pdf",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon"
};

function securityHeaders(response) {
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("X-Frame-Options", "DENY");
  response.setHeader("Referrer-Policy", "no-referrer");
  response.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; style-src 'self' https://cdn.jsdelivr.net; script-src 'self' https://cdn.jsdelivr.net; img-src 'self' data:; connect-src 'self'; font-src 'self'"
  );
}

function sendJson(response, status, payload) {
  securityHeaders(response);
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  response.end(JSON.stringify(payload));
}

async function readJson(request) {
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      const error = new Error("Тело запроса слишком большое.");
      error.statusCode = 413;
      error.code = "BODY_TOO_LARGE";
      throw error;
    }
    chunks.push(chunk);
  }

  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  } catch {
    const error = new Error("Ожидался корректный JSON.");
    error.statusCode = 400;
    error.code = "BAD_JSON";
    throw error;
  }
}

function postgresMessage(error) {
  const friendly = {
    "42601": "PostgreSQL не смог разобрать синтаксис запроса.",
    "42P01": "Таблица с таким именем не найдена. Проверьте схему данных и опечатки.",
    "42703": "Столбец с таким именем не найден. Проверьте названия и псевдонимы таблиц.",
    "42702": "Имя столбца неоднозначно. Уточните таблицу, например o.id или c.id.",
    "42803": "При GROUP BY выбран негруппированный столбец. Добавьте его в GROUP BY или агрегат.",
    "42883": "Оператор или функция не подходят к этим типам данных.",
    "23505": "Нарушена уникальность: такое значение ключа уже существует.",
    "23502": "Обязательный столбец получил NULL.",
    "23503": "Нарушена связь внешнего ключа.",
    "57014": "Запрос остановлен: учебный лимит выполнения — 3,5 секунды."
  };
  return friendly[error.code] ?? error.message ?? "Не удалось выполнить запрос.";
}

function isPostgresError(error) {
  return (
    typeof error?.code === "string"
    && /^[0-9A-Z]{5}$/.test(error.code)
    && (
      typeof error.severity === "string"
      || typeof error.routine === "string"
    )
  );
}

function errorPayload(error) {
  const postgresError = isPostgresError(error);
  const appError = (
    Number.isInteger(error?.statusCode)
    && error.statusCode < 500
  );

  return {
    error: {
      code: postgresError
        ? error.code
        : appError
          ? error.code ?? "REQUEST_ERROR"
          : "INTERNAL_ERROR",
      message: postgresError
        ? postgresMessage(error)
        : appError
          ? error.message
          : "Внутренняя ошибка сервера.",
      detail: postgresError && error.detail ? error.detail : undefined,
      position: postgresError && error.position ? Number(error.position) : undefined,
      hint: postgresError ? error.hint : undefined
    }
  };
}

/**
 * Прогресс синхронизируется только когда задана база и Cloudflare Access
 * опознал ученика. В обоих случаях отказ не считается ошибкой: браузер просто
 * продолжает хранить отметки локально, поэтому ответ всегда 200 с флагами.
 */
async function handleProgress(request, response) {
  if (!sync.enabled) return sendJson(response, 200, { enabled: false, identified: false });

  const identity = identify(request.headers);
  if (!identity) return sendJson(response, 200, { enabled: true, identified: false });

  const answer = (progress) => sendJson(response, 200, {
    enabled: true,
    identified: true,
    email: identity.email,
    ...progress
  });

  if (request.method === "GET") {
    return answer(await readProgress(identity.subject));
  }

  if (request.method === "PUT") {
    const body = await readJson(request);
    const incoming = sanitizeProgress(body, { knownLesson: (id) => Boolean(getLesson(id)) });
    return answer(await mergeProgress(identity.subject, { email: identity.email, ...incoming }));
  }

  if (request.method === "DELETE") {
    await clearProgress(identity.subject);
    return answer({ completed: [], drafts: {}, updatedAt: null });
  }

  return sendJson(response, 405, { error: { code: "METHOD_NOT_ALLOWED", message: "Метод не поддерживается." } });
}

async function handleApi(request, response, url) {
  if (request.method === "GET" && url.pathname === "/api/health") {
    try {
      const database = await databaseHealth();
      return sendJson(response, database ? 200 : 503, {
        status: database ? "ok" : "degraded",
        database,
        review: review.enabled,
        sync: sync.enabled
      });
    } catch {
      return sendJson(response, 503, {
        status: "degraded",
        database: false,
        review: review.enabled,
        sync: sync.enabled
      });
    }
  }

  if (request.method === "GET" && url.pathname === "/api/catalog") {
    return sendJson(response, 200, publicCatalog());
  }

  if (url.pathname === "/api/progress") {
    return handleProgress(request, response);
  }

  const lessonMatch = url.pathname.match(/^\/api\/lessons\/([a-z0-9-]+)(?:\/(run|check))?$/);
  if (!lessonMatch) return sendJson(response, 404, { error: { code: "NOT_FOUND", message: "API-маршрут не найден." } });

  const lesson = getLesson(lessonMatch[1]);
  if (!lesson) return sendJson(response, 404, { error: { code: "LESSON_NOT_FOUND", message: "Урок не найден." } });

  if (request.method === "GET" && !lessonMatch[2]) {
    return sendJson(response, 200, publicLesson(lesson));
  }

  if (request.method !== "POST" || !lessonMatch[2]) {
    return sendJson(response, 405, { error: { code: "METHOD_NOT_ALLOWED", message: "Метод не поддерживается." } });
  }

  const body = await readJson(request);
  const result = lessonMatch[2] === "check"
    ? await checkLessonSql(lesson, body.sql)
    : await runLessonSql(lesson, body.sql);
  return sendJson(response, 200, result);
}

async function serveStatic(response, pathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    sendJson(response, 400, { error: { code: "BAD_PATH", message: "Некорректный путь." } });
    return;
  }

  const relativePath = decoded === "/" ? "index.html" : decoded.replace(/^\/+/, "");
  const filePath = path.resolve(publicDirectory, relativePath);
  if (!filePath.startsWith(publicDirectory)) {
    sendJson(response, 403, { error: { code: "FORBIDDEN", message: "Доступ запрещён." } });
    return;
  }

  try {
    const contents = await readFile(filePath);
    securityHeaders(response);
    response.writeHead(200, {
      "Content-Type": contentTypes[path.extname(filePath)] ?? "application/octet-stream",
      "Cache-Control": path.extname(filePath) === ".html" ? "no-cache" : "public, max-age=3600"
    });
    response.end(contents);
  } catch (error) {
    if (error.code === "ENOENT") {
      sendJson(response, 404, { error: { code: "NOT_FOUND", message: "Файл не найден." } });
      return;
    }
    throw error;
  }
}

const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url, `http://${request.headers.host ?? "localhost"}`);
    if (url.pathname.startsWith("/api/")) {
      await handleApi(request, response, url);
    } else if (request.method === "GET" || request.method === "HEAD") {
      await serveStatic(response, url.pathname);
    } else {
      sendJson(response, 405, { error: { code: "METHOD_NOT_ALLOWED", message: "Метод не поддерживается." } });
    }
  } catch (error) {
    const status = error?.statusCode ?? (isPostgresError(error) ? 400 : 500);
    if (status >= 500) console.error(error);
    if (!response.headersSent) sendJson(response, status, errorPayload(error));
    else response.destroy();
  }
});

server.listen(port, host, () => {
  const displayHost = host === "0.0.0.0" ? "localhost" : host;
  console.log(`SQL, пожалуйста: http://${displayHost}:${port} (listen ${host})`);
  console.log(
    review.enabled
      ? `Смысловая проверка решений включена: модель ${review.model} на ${review.baseUrl}`
      : "Смысловая проверка решений выключена: задайте LLM_BASE_URL, чтобы включить её."
  );
  console.log(
    sync.enabled
      ? "Синхронизация прогресса включена: ученика опознаёт Cloudflare Access."
      : "Синхронизация прогресса выключена: задайте PROGRESS_DATABASE_URL, чтобы включить её."
  );
});

async function shutdown(signal) {
  console.log(`Получен ${signal}, завершаем работу…`);
  server.close(async () => {
    await closeDatabase();
    await closeProgress();
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 8_000).unref();
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
