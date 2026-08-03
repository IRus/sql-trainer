// Ученика опознаёт Cloudflare Access: он проверяет вход и добавляет к каждому
// проходящему запросу подписанный JWT. Подпись здесь намеренно не проверяется.
//
// Приложение доступно только через контейнер cloudflared внутри docker-сети:
// порт наружу не публикуется, поэтому подделать заголовок может лишь тот, кто
// уже внутри сети сервера, а цена вопроса — отметки о пройденных уроках.
// Если приложение когда-нибудь начнут публиковать напрямую, проверку подписи
// нужно вернуть: заголовок подделывается одной строкой curl.

const TOKEN_HEADER = "cf-access-jwt-assertion";
const EMAIL_HEADER = "cf-access-authenticated-user-email";
const TOKEN_COOKIE = "CF_Authorization";

function readCookie(header, name) {
  const match = String(header ?? "").match(new RegExp(`(?:^|;\\s*)${name}=([^;]*)`));
  if (!match) return "";
  try {
    return decodeURIComponent(match[1]).trim();
  } catch {
    return match[1].trim();
  }
}

export function readAccessToken(headers = {}) {
  const assertion = headers[TOKEN_HEADER];
  if (typeof assertion === "string" && assertion.trim()) return assertion.trim();
  return readCookie(headers.cookie, TOKEN_COOKIE);
}

export function decodeAccessToken(token) {
  const parts = String(token ?? "").split(".");
  if (parts.length !== 3) return null;

  try {
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    return payload && typeof payload === "object" ? payload : null;
  } catch {
    return null;
  }
}

function normalizeEmail(value) {
  return typeof value === "string" ? value.trim().toLowerCase().slice(0, 320) : "";
}

/**
 * Возвращает устойчивый идентификатор ученика или null, если запрос пришёл без
 * Access — при локальном запуске это норма, прогресс тогда живёт только в браузере.
 */
export function identify(headers = {}, { now = Date.now } = {}) {
  const payload = decodeAccessToken(readAccessToken(headers));

  // Просроченный токен Access до приложения не доходит, но cookie клиент
  // присылает сам, поэтому срок всё же проверяем.
  if (typeof payload?.exp === "number" && payload.exp * 1000 < now()) return null;

  const email = normalizeEmail(payload?.email ?? headers[EMAIL_HEADER]);
  const subject = typeof payload?.sub === "string" && payload.sub.trim()
    ? payload.sub.trim().slice(0, 128)
    : email ? `email:${email}` : "";

  return subject ? { subject, email } : null;
}
