import test from "node:test";
import assert from "node:assert/strict";
import { identify, decodeAccessToken, readAccessToken } from "../src/identity.js";
import { sanitizeProgress, syncConfig, MAX_DRAFT_LENGTH } from "../src/progress-store.js";

function accessToken(payload) {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${encode({ alg: "RS256", kid: "test" })}.${encode(payload)}.signature`;
}

const future = Math.floor(Date.now() / 1000) + 3600;

test("ученика опознаёт токен Cloudflare Access", () => {
  const identity = identify({
    "cf-access-jwt-assertion": accessToken({ sub: "user-1", email: "Ученик@Example.COM", exp: future })
  });

  assert.equal(identity.subject, "user-1");
  assert.equal(identity.email, "ученик@example.com");
});

test("токен читается и из cookie, которую Access ставит браузеру", () => {
  const token = accessToken({ sub: "user-2", exp: future });
  const identity = identify({ cookie: `theme=dark; CF_Authorization=${token}; other=1` });

  assert.equal(readAccessToken({ cookie: `CF_Authorization=${token}` }), token);
  assert.equal(identity.subject, "user-2");
});

test("без Access прогресс остаётся локальным", () => {
  assert.equal(identify({}), null);
  assert.equal(identify({ cookie: "theme=dark" }), null);
  assert.equal(identify({ "cf-access-jwt-assertion": "не-jwt" }), null);
  assert.equal(decodeAccessToken("a.b"), null);
});

test("просроченный токен не опознаётся", () => {
  const expired = accessToken({ sub: "user-3", exp: Math.floor(Date.now() / 1000) - 10 });
  assert.equal(identify({ "cf-access-jwt-assertion": expired }), null);
});

test("при отсутствии JWT подходит заголовок с почтой", () => {
  const identity = identify({ "cf-access-authenticated-user-email": "student@example.com" });
  assert.equal(identity.subject, "email:student@example.com");
  assert.equal(identity.email, "student@example.com");
});

test("присланное состояние очищается от неизвестных уроков и длинных черновиков", () => {
  const knownLesson = (id) => ["where", "null"].includes(id);
  const clean = sanitizeProgress(
    {
      completed: ["where", "where", "выдуманный-урок", 42],
      drafts: { where: "x".repeat(MAX_DRAFT_LENGTH + 500), "выдуманный-урок": "SELECT 1", null: 7 }
    },
    { knownLesson }
  );

  assert.deepEqual(clean.completed, ["where"]);
  assert.deepEqual(Object.keys(clean.drafts), ["where"]);
  assert.equal(clean.drafts.where.length, MAX_DRAFT_LENGTH);
});

test("синхронизация выключена, пока не задана база, и отключается флагом", () => {
  assert.equal(syncConfig({}).enabled, false);
  assert.equal(syncConfig({ PROGRESS_DATABASE_URL: "postgres://x/y" }).enabled, true);
  assert.equal(syncConfig({ PROGRESS_DATABASE_URL: "postgres://x/y", PROGRESS_SYNC: "off" }).enabled, false);
});
