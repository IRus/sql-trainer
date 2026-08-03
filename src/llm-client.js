const DEFAULT_MODEL = "gpt-5-mini";
const DEFAULT_REASONING = "low";
const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_MAX_OUTPUT_TOKENS = 1_200;
const RETRY_DELAY_MS = 250;

export class LlmError extends Error {
  constructor(message, { retryable = false } = {}) {
    super(message);
    this.name = "LlmError";
    this.retryable = retryable;
  }
}

function boundedInteger(raw, fallback, minimum, maximum) {
  if (raw === undefined || String(raw).trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    throw new Error(`Ожидалось целое число от ${minimum} до ${maximum}, получено «${raw}».`);
  }
  return value;
}

export function llmConfig(env = process.env) {
  const baseUrl = (env.LLM_BASE_URL ?? "").trim().replace(/\/+$/, "");
  const switchedOff = (env.LLM_REVIEW ?? "").trim().toLowerCase() === "off";

  return {
    enabled: baseUrl !== "" && !switchedOff,
    baseUrl,
    apiKey: (env.LLM_API_KEY ?? "").trim(),
    model: (env.LLM_MODEL ?? "").trim() || DEFAULT_MODEL,
    reasoning: (env.LLM_REASONING ?? "").trim() || DEFAULT_REASONING,
    timeoutMs: boundedInteger(env.LLM_TIMEOUT_MS, DEFAULT_TIMEOUT_MS, 1_000, 120_000),
    maxOutputTokens: boundedInteger(env.LLM_MAX_OUTPUT_TOKENS, DEFAULT_MAX_OUTPUT_TOKENS, 256, 32_000)
  };
}

// Responses API отдаёт текст либо готовым полем, либо элементами output[].content[].
function structuredText(body) {
  if (typeof body?.output_text === "string" && body.output_text.trim()) {
    return body.output_text;
  }

  const output = Array.isArray(body?.output) ? body.output : [];
  return output
    .flatMap((item) => (Array.isArray(item?.content) ? item.content : []))
    .filter((part) => part?.type === "output_text" || part?.type === "text")
    .map((part) => part.text)
    .find((text) => typeof text === "string" && text.trim());
}

function parseStructuredOutput(body) {
  if (body?.status && body.status !== "completed") {
    throw new LlmError(`Модель не завершила ответ (status=${body.status}).`);
  }

  const text = structuredText(body);
  if (!text) throw new LlmError("Ответ модели не содержит структурированного результата.");

  try {
    return JSON.parse(text);
  } catch {
    throw new LlmError("Модель вернула не JSON.");
  }
}

async function attemptRequest(request, { config, fetcher }) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), config.timeoutMs);

  try {
    const response = await fetcher(`${config.baseUrl}/responses`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {})
      },
      body: JSON.stringify({
        model: config.model,
        instructions: request.system,
        input: request.input,
        text: {
          format: {
            type: "json_schema",
            name: request.schemaName,
            strict: true,
            schema: request.jsonSchema
          }
        },
        max_output_tokens: config.maxOutputTokens,
        store: false,
        ...(config.reasoning ? { reasoning: { effort: config.reasoning } } : {})
      }),
      signal: controller.signal
    });

    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw new LlmError(
        `LLM ответил ${response.status}: ${body.slice(0, 300)}`,
        { retryable: response.status === 429 || response.status >= 500 }
      );
    }

    return parseStructuredOutput(await response.json());
  } catch (error) {
    // Повторять запрос после таймаута бессмысленно: ученик уже ждёт ответа.
    if (error?.name === "AbortError") {
      throw new LlmError(`LLM не ответил за ${config.timeoutMs} мс.`);
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

export async function requestStructuredOutput(request, { config, fetcher = fetch, attempts = 2 } = {}) {
  let lastError;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await attemptRequest(request, { config, fetcher });
    } catch (error) {
      lastError = error instanceof LlmError
        ? error
        : new LlmError(`Не удалось обратиться к LLM: ${error.message}`, { retryable: true });

      if (!lastError.retryable || attempt === attempts) throw lastError;
      await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS * attempt));
    }
  }

  throw lastError;
}
