// Прогресс хранится отдельным подключением под ролью sql_trainer_app: роль
// ученика намеренно не видит схему app, иначе чужие отметки читались бы
// обычным SELECT прямо из урока.

import pg from "pg";

const { Pool } = pg;

export const MAX_DRAFT_LENGTH = 4_000;
export const MAX_DRAFTS = 64;

export function syncConfig(env = process.env) {
  const connectionString = (env.PROGRESS_DATABASE_URL ?? "").trim();
  const switchedOff = (env.PROGRESS_SYNC ?? "").trim().toLowerCase() === "off";

  return {
    enabled: connectionString !== "" && !switchedOff,
    connectionString
  };
}

let cachedConfig;
let pool;

export function progressConfig() {
  cachedConfig ??= syncConfig();
  return cachedConfig;
}

function progressPool(config) {
  pool ??= new Pool({
    connectionString: config.connectionString,
    max: 4,
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 15_000,
    application_name: "sql-trainer-progress"
  });
  return pool;
}

/**
 * Приводит присланное браузером состояние к тому, что готовы хранить: только
 * существующие уроки, ограниченные по длине черновики, без лишних полей.
 */
export function sanitizeProgress({ completed, drafts }, { knownLesson }) {
  const lessons = Array.isArray(completed) ? completed : [];
  const entries = drafts && typeof drafts === "object" ? Object.entries(drafts) : [];

  return {
    completed: [...new Set(lessons.filter((id) => typeof id === "string" && knownLesson(id)))],
    drafts: Object.fromEntries(
      entries
        .filter(([id, sql]) => typeof sql === "string" && knownLesson(id))
        .slice(0, MAX_DRAFTS)
        .map(([id, sql]) => [id, sql.slice(0, MAX_DRAFT_LENGTH)])
    )
  };
}

function toProgress(row) {
  return {
    completed: Array.isArray(row?.completed) ? row.completed : [],
    drafts: row?.drafts && typeof row.drafts === "object" ? row.drafts : {},
    updatedAt: row?.updated_at instanceof Date ? row.updated_at.toISOString() : null
  };
}

export async function readProgress(subject, { config = progressConfig() } = {}) {
  const result = await progressPool(config).query(
    "SELECT completed, drafts, updated_at FROM app.progress WHERE subject = $1",
    [subject]
  );
  return toProgress(result.rows[0]);
}

/**
 * Пройденные уроки объединяются, а не заменяются: устройство, которое давно не
 * открывали, не должно стирать то, что было пройдено на другом. Черновики
 * перетирает последняя запись — по одному уроку за раз.
 */
export async function mergeProgress(subject, { email = "", completed, drafts }, { config = progressConfig() } = {}) {
  const result = await progressPool(config).query(
    `INSERT INTO app.progress AS existing (subject, email, completed, drafts)
     VALUES ($1, $2, $3::jsonb, $4::jsonb)
     ON CONFLICT (subject) DO UPDATE SET
       email = COALESCE(NULLIF(EXCLUDED.email, ''), existing.email),
       completed = COALESCE((
         SELECT jsonb_agg(DISTINCT lesson)
         FROM jsonb_array_elements(existing.completed || EXCLUDED.completed) AS lessons(lesson)
       ), '[]'::jsonb),
       drafts = existing.drafts || EXCLUDED.drafts,
       updated_at = now()
     RETURNING completed, drafts, updated_at`,
    [subject, email, JSON.stringify(completed), JSON.stringify(drafts)]
  );
  return toProgress(result.rows[0]);
}

export async function clearProgress(subject, { config = progressConfig() } = {}) {
  await progressPool(config).query("DELETE FROM app.progress WHERE subject = $1", [subject]);
}

export async function progressHealth({ config = progressConfig() } = {}) {
  if (!config.enabled) return false;
  const result = await progressPool(config).query("SELECT 1 AS ok FROM app.progress LIMIT 0");
  return result.rowCount === 0;
}

export async function closeProgress() {
  if (!pool) return;
  await pool.end();
  pool = undefined;
}
