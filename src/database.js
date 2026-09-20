import pg from "pg";

const { Pool, types } = pg;

// DATE не содержит времени и часового пояса. Оставляем его строкой YYYY-MM-DD,
// чтобы результат был одинаковым в браузере, на хосте и внутри UTC-контейнера.
types.setTypeParser(1082, (value) => value);

const connectionString =
  process.env.DATABASE_URL ?? "postgres://sql_trainer:sql_trainer@localhost:5432/sql_trainer";

export const pool = new Pool({
  connectionString,
  max: 12,
  connectionTimeoutMillis: 5_000,
  idleTimeoutMillis: 15_000,
  application_name: "sql-trainer"
});

pool.on("error", (error) => {
  console.error("Неожиданная ошибка свободного подключения PostgreSQL", error);
});

const SEED_SQL = `
  INSERT INTO customers (id, name, city, email, registered_at) VALUES
    (1, 'Анна Соколова', 'Минск',   'anna@example.com',  '2024-01-15'),
    (2, 'Борис Кравцов', 'Брест',  'boris@example.com', '2024-02-20'),
    (3, 'Вера Лебедева', 'Минск',  'vera@example.com',  '2024-03-05'),
    (4, 'Глеб Миронов',  'Гродно', NULL,                '2024-04-18'),
    (5, 'Дина Орлова',   'Витебск','dina@example.com',  '2024-05-22'),
    (6, 'Егор Волков',   'Могилёв',NULL,                '2024-06-30');

  INSERT INTO products (id, name, category, price, stock, discontinued_at) VALUES
    (1, 'SQL с нуля',               'Книги',        79.90, 12, NULL),
    (2, 'Продвинутый SQL',          'Книги',       129.50,  7, NULL),
    (3, 'Блокнот аналитика',        'Канцелярия',   18.00, 35, NULL),
    (4, 'Набор стикеров',           'Канцелярия',   12.50,  0, NULL),
    (5, 'Механическая клавиатура',  'Техника',     320.00,  4, NULL),
    (6, 'USB-хаб',                   'Техника',      89.90,  9, NULL),
    (7, 'Архивный справочник',      'Книги',        45.00,  0, '2025-01-01'),
    (8, 'Веб-камера',               'Техника',     150.00,  6, NULL);

  INSERT INTO orders (id, customer_id, order_date, status, total) VALUES
    (101, 1, '2025-01-10', 'paid',      125.50),
    (102, 2, '2025-01-12', 'new',        89.90),
    (103, 1, '2025-02-01', 'shipped',   210.00),
    (104, 3, '2025-02-03', 'cancelled',  55.00),
    (105, 4, '2025-02-10', 'paid',      320.00),
    (106, 2, '2025-02-15', 'paid',       45.00),
    (107, 5, '2025-03-01', 'shipped',   150.00),
    (108, 3, '2025-03-05', 'paid',       99.90);

  INSERT INTO order_items (order_id, product_id, quantity, unit_price) VALUES
    (101, 1, 1,  79.90),
    (101, 3, 2,  18.00),
    (102, 6, 1,  89.90),
    (103, 2, 1, 129.50),
    (103, 4, 2,  12.50),
    (104, 7, 1,  45.00),
    (105, 5, 1, 320.00),
    (106, 7, 1,  45.00),
    (107, 1, 1,  79.90),
    (108, 6, 1,  89.90);
`;

function tableSql(onCommit) {
  return `
    CREATE TEMP TABLE customers (
      id            INTEGER PRIMARY KEY,
      name          TEXT NOT NULL,
      city          TEXT NOT NULL,
      email         TEXT,
      registered_at DATE NOT NULL
    ) ON COMMIT ${onCommit};

    CREATE TEMP TABLE products (
      id              INTEGER PRIMARY KEY,
      name            TEXT NOT NULL,
      category        TEXT NOT NULL,
      price           NUMERIC(10, 2) NOT NULL,
      stock           INTEGER NOT NULL,
      discontinued_at DATE
    ) ON COMMIT ${onCommit};

    CREATE TEMP TABLE orders (
      id          INTEGER PRIMARY KEY,
      customer_id INTEGER NOT NULL REFERENCES customers(id),
      order_date  DATE NOT NULL,
      status      TEXT NOT NULL,
      total       NUMERIC(10, 2) NOT NULL
    ) ON COMMIT ${onCommit};

    CREATE TEMP TABLE order_items (
      order_id  INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
      product_id INTEGER NOT NULL REFERENCES products(id),
      quantity   INTEGER NOT NULL,
      unit_price NUMERIC(10, 2) NOT NULL,
      PRIMARY KEY (order_id, product_id)
    ) ON COMMIT ${onCommit};
  `;
}

async function configureTransaction(client) {
  await client.query("SET LOCAL statement_timeout = '3500ms'");
  await client.query("SET LOCAL lock_timeout = '750ms'");
  await client.query("SET LOCAL idle_in_transaction_session_timeout = '5000ms'");
}

async function seed(client, onCommit = "DROP") {
  await client.query(tableSql(onCommit));
  await client.query("SET LOCAL search_path = pg_temp");
  await client.query(SEED_SQL);
}

export async function withSandbox(work) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await configureTransaction(client);
    await seed(client, "DROP");
    return await work(client);
  } finally {
    try {
      await client.query("ROLLBACK");
    } catch {
      // Соединение всё равно будет уничтожено, если ученик изменил состояние транзакции.
    }
    client.release(true);
  }
}

export async function withTransactionLesson(work) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await configureTransaction(client);
    await seed(client, "PRESERVE ROWS");
    await client.query("COMMIT");
    await client.query("SET statement_timeout = '3500ms'");
    await client.query("SET lock_timeout = '750ms'");
    await client.query("SET search_path = pg_temp");
    return await work(client);
  } finally {
    // Подключение уничтожается, а PostgreSQL автоматически откатывает любую
    // оставленную учеником транзакцию и удаляет временные таблицы.
    client.release(true);
  }
}

export async function databaseHealth() {
  const result = await pool.query("SELECT 1 AS ok");
  return result.rows[0]?.ok === 1;
}

export async function closeDatabase() {
  await pool.end();
}
