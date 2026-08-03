const MAX_SQL_LENGTH = 12_000;

const ALWAYS_FORBIDDEN = [
  { pattern: /\\/, message: "Команды psql с обратной косой чертой здесь недоступны." },
  { pattern: /\b(?:copy|grant|revoke|alter|drop|truncate|vacuum|analyze|cluster|reindex)\b/i, message: "Эта административная команда отключена в учебной среде." },
  { pattern: /(?:^|;)\s*(?:set|reset|show)\b|\b(?:listen|notify|load|discard|lock)\b/i, message: "Управление сессией отключено в учебной среде." },
  { pattern: /\b(?:call|do|execute|prepare|deallocate)\b/i, message: "Выполнение процедур и подготовленных команд отключено." },
  { pattern: /\bcreate\s+(?:role|user|database|schema|extension|function|procedure|trigger|tablespace|server|publication|subscription)\b/i, message: "Можно создавать только объекты, указанные в задании." },
  { pattern: /\b(?:public|pg_catalog|pg_toast)\s*\./i, message: "Обращение к закрытым системным и постоянным схемам отключено." },
  { pattern: /\b(?:set_config|pg_sleep|pg_read_file|pg_read_binary_file|pg_ls_dir|pg_stat_file|pg_terminate_backend|pg_cancel_backend|dblink|lo_import|lo_export)\s*\(/i, message: "Эта функция отключена в учебной среде." }
];

/**
 * Убирает комментарии и строковые литералы, сохраняя ключевые слова SQL.
 * Это не полноценный парсер: настоящая граница безопасности дополнительно
 * обеспечивается непривилегированной ролью и временной схемой PostgreSQL.
 */
function hasIdentifierBefore(sql, index) {
  return /[\p{L}\p{N}_$]$/u.test(sql.slice(0, index));
}

function dollarDelimiterAt(sql, index) {
  if (sql[index] !== "$" || hasIdentifierBefore(sql, index)) return null;
  return sql.slice(index).match(/^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/)?.[0] ?? null;
}

function usesBackslashEscapes(sql, quoteIndex) {
  const prefixIndex = quoteIndex - 1;
  return (
    (sql[prefixIndex] === "e" || sql[prefixIndex] === "E")
    && !hasIdentifierBefore(sql, prefixIndex)
  );
}

function scanSql(sql) {
  let cleaned = "";
  let index = 0;
  let statementStart = 0;
  let statementHasContent = false;
  const statements = [];

  const finishStatement = (end) => {
    if (statementHasContent) {
      statements.push(sql.slice(statementStart, end).trim());
    }
    statementStart = end + 1;
    statementHasContent = false;
  };

  while (index < sql.length) {
    if (sql[index] === "-" && sql[index + 1] === "-") {
      cleaned += " ";
      index += 2;
      while (index < sql.length && sql[index] !== "\n" && sql[index] !== "\r") {
        index += 1;
      }
      continue;
    }

    if (sql[index] === "/" && sql[index + 1] === "*") {
      cleaned += " ";
      index += 2;
      let depth = 1;

      while (index < sql.length && depth > 0) {
        if (sql[index] === "/" && sql[index + 1] === "*") {
          depth += 1;
          index += 2;
        } else if (sql[index] === "*" && sql[index + 1] === "/") {
          depth -= 1;
          index += 2;
        } else {
          index += 1;
        }
      }
      continue;
    }

    if (sql[index] === "'") {
      cleaned += "''";
      statementHasContent = true;
      const backslashEscapes = usesBackslashEscapes(sql, index);
      index += 1;

      while (index < sql.length) {
        if (sql[index] === "'" && sql[index + 1] === "'") {
          index += 2;
        } else if (backslashEscapes && sql[index] === "\\" && index + 1 < sql.length) {
          index += 2;
        } else if (sql[index] === "'") {
          index += 1;
          break;
        } else {
          index += 1;
        }
      }
      continue;
    }

    if (sql[index] === '"') {
      cleaned += '"identifier"';
      statementHasContent = true;
      index += 1;

      while (index < sql.length) {
        if (sql[index] === '"' && sql[index + 1] === '"') {
          index += 2;
        } else if (sql[index] === '"') {
          index += 1;
          break;
        } else {
          index += 1;
        }
      }
      continue;
    }

    const dollarDelimiter = dollarDelimiterAt(sql, index);
    if (dollarDelimiter) {
      cleaned += "''";
      statementHasContent = true;
      const closingIndex = sql.indexOf(
        dollarDelimiter,
        index + dollarDelimiter.length
      );
      index = closingIndex === -1
        ? sql.length
        : closingIndex + dollarDelimiter.length;
      continue;
    }

    const character = sql[index];
    cleaned += character;

    if (character === ";") {
      finishStatement(index);
    } else if (!/\s/.test(character)) {
      statementHasContent = true;
    }

    index += 1;
  }

  if (statementHasContent) {
    statements.push(sql.slice(statementStart).trim());
  }

  return { cleaned, statements };
}

export function stripSqlLiterals(sql) {
  return scanSql(sql).cleaned;
}

export function splitSqlStatements(sql) {
  return scanSql(sql).statements;
}

export function statementKinds(sql) {
  const cleaned = stripSqlLiterals(sql);
  return cleaned
    .split(";")
    .map((part) => part.trim())
    .filter(Boolean)
    .map((statement) => {
      const match = statement.match(/^([A-Za-z]+)/);
      if (!match) return "unknown";

      const first = match[1].toLowerCase();
      if (first === "with") {
        const modifying = statement.match(/\b(insert|update|delete|merge)\b/i);
        return modifying ? modifying[1].toLowerCase() : "select";
      }
      if (first === "start") return "begin";
      if (first === "create") {
        if (/^create\s+(?:unique\s+)?index\b/i.test(statement)) return "create-index";
        if (/^create\s+(?:temporary\s+|temp\s+)?table\b/i.test(statement)) return "create-table";
        return "create-other";
      }
      return first;
    });
}

export function assertSqlAllowed(sql, allowedStatements = ["select"]) {
  if (typeof sql !== "string" || !sql.trim()) {
    throw new SqlSafetyError("Введите SQL-запрос.");
  }

  if (sql.length > MAX_SQL_LENGTH) {
    throw new SqlSafetyError(`Запрос слишком длинный. Максимум — ${MAX_SQL_LENGTH} символов.`);
  }

  const cleaned = stripSqlLiterals(sql);
  for (const rule of ALWAYS_FORBIDDEN) {
    if (rule.pattern.test(cleaned)) {
      throw new SqlSafetyError(rule.message);
    }
  }

  const kinds = statementKinds(sql);
  const unexpected = kinds.find((kind) => !allowedStatements.includes(kind));
  if (unexpected) {
    throw new SqlSafetyError(
      `В этом задании разрешены команды: ${allowedStatements.join(", ").toUpperCase()}.`
    );
  }

  if (kinds.length > 8) {
    throw new SqlSafetyError("Разбейте эксперимент на несколько запусков: не больше 8 команд за раз.");
  }

  return kinds;
}

export class SqlSafetyError extends Error {
  constructor(message) {
    super(message);
    this.name = "SqlSafetyError";
    this.statusCode = 400;
    this.code = "UNSAFE_SQL";
  }
}
