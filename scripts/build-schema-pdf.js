// Собирает public/schema.pdf — печатную схему учебной базы.
// Источник данных — dataset из src/lessons.js, поэтому диалог в интерфейсе
// и PDF описывают одни и те же таблицы. Запуск: npm run build:schema-pdf

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dataset } from "../src/lessons.js";
import { loadFont, PdfDocument } from "./pdf-writer.js";

const OUTPUT = fileURLToPath(new URL("../public/schema.pdf", import.meta.url));

// Отпечаток попадает в метаданные PDF: по нему тест видит, что файл
// собран из текущего dataset, а не остался от прошлой версии схемы.
export function datasetFingerprint() {
  return createHash("sha1").update(JSON.stringify(dataset)).digest("hex");
}

const PAGE = { width: 595.28, height: 841.89 };
const MARGIN = { top: 44, right: 44, bottom: 40, left: 44 };

const COLOR = {
  ink: "#17201b",
  inkSoft: "#2a352e",
  muted: "#69736d",
  faint: "#99a49c",
  line: "#d9d5c8",
  hairline: "#e7e3d7",
  paper: "#f6f4ec",
  white: "#ffffff",
  green: "#2d7d50",
  lime: "#d9f24f"
};

const BOX = { header: 26, row: 15.5, footer: 7, radius: 9 };

// Порядок цепочки: покупатель → заказ → позиции ← товар.
// Таблицы, которых здесь нет, уходят в правую колонку как отдельные.
const CHAIN = ["customers", "orders", "order_items", "products"];

const RELATION_NOTES = new Map([
  ["customers.id → orders.customer_id", "у одного покупателя может быть много заказов"],
  ["orders.id → order_items.order_id", "заказ состоит из строк-позиций"],
  ["products.id → order_items.product_id", "один товар встречается во многих заказах"]
]);

const LEGEND = [
  ["PK", "первичный ключ: уникально определяет строку таблицы"],
  ["FK", "внешний ключ: ссылка на строку другой таблицы"],
  ["NULL", "столбец может остаться пустым"],
  ["→", "стрелка ведёт от ключа к столбцу, который на него ссылается"]
];

const TYPE_NOTES = new Map([
  ["integer", "целое число: идентификаторы, количество, остаток"],
  ["text", "строка любой длины: имена, города, статусы"],
  ["date", "дата без времени в формате ГГГГ-ММ-ДД"],
  ["numeric", "точное число с копейками, без ошибок округления"]
]);

const REMINDERS = [
  "Учебные customers, orders, products и order_items создаются заново перед каждым запуском, поэтому эксперименты никому не мешают.",
  "Полное имя таблицы пишется как schema.table и не зависит от search_path: archive.customers — это не та customers, что видна по короткому имени.",
  "У order_items первичный ключ составной: пара order_id и product_id. Одна и та же позиция в заказе не повторяется.",
  "Удаление заказа каскадно удаляет его позиции в order_items — одна команда затрагивает две таблицы."
];

const FONT_CANDIDATES = {
  display: [
    process.env.SCHEMA_PDF_FONT_DISPLAY,
    "/System/Library/Fonts/Supplemental/Georgia.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSerif.ttf",
    "/usr/share/fonts/truetype/liberation/LiberationSerif-Regular.ttf"
  ],
  sans: [
    process.env.SCHEMA_PDF_FONT_SANS,
    "/System/Library/Fonts/Supplemental/Arial.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    "/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf"
  ],
  sansBold: [
    process.env.SCHEMA_PDF_FONT_SANS_BOLD,
    "/System/Library/Fonts/Supplemental/Arial Bold.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
    "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf"
  ],
  mono: [
    process.env.SCHEMA_PDF_FONT_MONO,
    "/System/Library/Fonts/Supplemental/Andale Mono.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf",
    "/usr/share/fonts/truetype/liberation/LiberationMono-Regular.ttf"
  ]
};

function resolveFont(role) {
  const found = FONT_CANDIDATES[role].find((path) => path && existsSync(path));
  if (!found) {
    throw new Error(`Не найден шрифт для роли «${role}». Укажите путь в SCHEMA_PDF_FONT_${role.toUpperCase()}.`);
  }
  return loadFont(found, `SqlTrainer-${role}`);
}

function plural(count, forms) {
  const tens = count % 100;
  const ones = count % 10;
  if (ones === 1 && tens !== 11) return forms[0];
  if (ones >= 2 && ones <= 4 && (tens < 12 || tens > 14)) return forms[1];
  return forms[2];
}

function splitReference(reference) {
  const dot = reference.lastIndexOf(".");
  return { table: reference.slice(0, dot), column: reference.slice(dot + 1) };
}

function parseRelation(relation) {
  const [from, to] = relation.split("→").map((part) => part.trim());
  if (!from || !to) return null;
  return { relation, from: splitReference(from), to: splitReference(to) };
}

function tableHeight(table) {
  return BOX.header + table.columns.length * BOX.row + BOX.footer;
}

function drawTableCard(doc, fonts, { table, x, y, width, dashed = false }) {
  const height = tableHeight(table);

  doc.rect(x, y, width, height, {
    fill: COLOR.white,
    stroke: dashed ? COLOR.muted : COLOR.line,
    lineWidth: 0.7,
    radius: BOX.radius,
    dash: dashed ? [3.2, 2.4] : undefined
  });
  doc.rect(x, y, width, BOX.header, {
    fill: COLOR.ink,
    radius: [BOX.radius, BOX.radius, 0, 0]
  });

  doc.textMiddle(table.name, x + 13, y + BOX.header / 2, {
    font: fonts.mono,
    size: 9.4,
    color: COLOR.white
  });
  doc.textMiddle(table.label, x + width - 13, y + BOX.header / 2, {
    font: fonts.sans,
    size: 7.4,
    color: COLOR.faint,
    align: "right"
  });

  table.columns.forEach(([name, type, tag], index) => {
    const top = y + BOX.header + index * BOX.row;
    if (index > 0) {
      doc.line(x + 12, top, x + width - 12, top, { color: COLOR.hairline, lineWidth: 0.5 });
    }

    const middle = top + BOX.row / 2;
    doc.textMiddle(name, x + 13, middle, { font: fonts.mono, size: 8, color: COLOR.inkSoft });
    doc.textMiddle(type, x + width - 60, middle, {
      font: fonts.sans,
      size: 7.2,
      color: COLOR.muted,
      align: "right"
    });
    if (tag) {
      doc.textMiddle(tag, x + width - 13, middle, {
        font: fonts.sansBold,
        size: 6.8,
        color: tag === "NULL" ? COLOR.muted : COLOR.green,
        align: "right"
      });
    }
  });

  return { x, y, width, height, bottom: y + height };
}

function drawRelation(doc, fonts, { relation, boxes, channelX, labelWidth }) {
  const source = boxes.get(relation.from.table);
  const target = boxes.get(relation.to.table);
  if (!source || !target) return false;

  const downwards = target.y > source.y;
  const start = downwards ? source.bottom : source.y;
  const end = downwards ? target.y : target.bottom;

  doc.arrow([[channelX, start + (downwards ? 2 : -2)], [channelX, end + (downwards ? -3 : 3)]], {
    color: COLOR.ink,
    lineWidth: 0.9,
    head: 5.5
  });

  const top = Math.min(start, end);
  const labelX = channelX + 13;
  doc.text(relation.relation, labelX, top + 15.5, {
    font: fonts.mono,
    size: 7.2,
    color: COLOR.inkSoft
  });

  const note = RELATION_NOTES.get(relation.relation);
  if (note) {
    doc.paragraph(note, labelX, top + 27, {
      font: fonts.sans,
      size: 7.4,
      width: labelWidth,
      lineHeight: 9.5,
      color: COLOR.muted
    });
  }

  return true;
}

function drawCard(doc, fonts, { x, y, width, title, render }) {
  const padding = 13;
  const titleBaseline = y + padding + 8;

  const { result, operators } = doc.capture(() => {
    doc.text(title, x + padding, titleBaseline, {
      font: fonts.sansBold,
      size: 8.4,
      color: COLOR.ink,
      tracking: 0.3
    });
    return render(x + padding, titleBaseline + 15, width - padding * 2);
  });

  const bottom = result + padding;
  doc.rect(x, y, width, bottom - y, {
    fill: COLOR.paper,
    stroke: COLOR.line,
    lineWidth: 0.7,
    radius: BOX.radius
  });
  doc.emit(operators);

  return bottom;
}

function drawTermCard(doc, fonts, { x, y, width, title, terms, termWidth }) {
  return drawCard(doc, fonts, {
    x,
    y,
    width,
    title,
    render: (innerX, innerY, innerWidth) => {
      let cursor = innerY;
      for (const [term, description] of terms) {
        doc.text(term, innerX, cursor, { font: fonts.mono, size: 7.6, color: COLOR.green });
        const last = doc.paragraph(description, innerX + termWidth, cursor, {
          font: fonts.sans,
          size: 7.4,
          width: innerWidth - termWidth,
          lineHeight: 9.6,
          color: COLOR.inkSoft
        });
        cursor = last + 12.5;
      }
      return cursor - 12.5 + 2;
    }
  });
}

function drawReminders(doc, fonts, { x, y, width }) {
  return drawCard(doc, fonts, {
    x,
    y,
    width,
    title: "ПОЛЕЗНО ПОМНИТЬ",
    render: (innerX, innerY, innerWidth) => {
      let cursor = innerY;
      for (const reminder of REMINDERS) {
        doc.rect(innerX + 1, cursor - 3.4, 3, 3, { fill: COLOR.green, radius: 1.5 });
        const last = doc.paragraph(reminder, innerX + 11, cursor, {
          font: fonts.sans,
          size: 7.4,
          width: innerWidth - 11,
          lineHeight: 9.6,
          color: COLOR.inkSoft
        });
        cursor = last + 12.5;
      }
      return cursor - 12.5 + 2;
    }
  });
}

function drawHeader(doc, fonts, { x, width, tableCount, relationCount }) {
  const markSize = 30;
  doc.rect(x + width - markSize, MARGIN.top, markSize, markSize, { fill: COLOR.lime, radius: 9 });
  doc.textMiddle("S;", x + width - markSize / 2, MARGIN.top + markSize / 2, {
    font: fonts.display,
    size: 14,
    color: COLOR.ink,
    align: "center"
  });

  doc.text("ТРЕНАЖЁР «SQL, ПОЖАЛУЙСТА» · ШПАРГАЛКА", x, MARGIN.top + 10, {
    font: fonts.sansBold,
    size: 6.8,
    color: COLOR.muted,
    tracking: 1.3
  });
  doc.text("Схема учебных данных", x, MARGIN.top + 27, {
    font: fonts.display,
    size: 21,
    color: COLOR.ink
  });

  const counts = `${tableCount} ${plural(tableCount, ["таблица", "таблицы", "таблиц"])}`
    + ` · ${relationCount} ${plural(relationCount, ["связь", "связи", "связей"])}`;
  doc.text(`${dataset.name} · ${counts}`, x, MARGIN.top + 54, {
    font: fonts.sans,
    size: 8.6,
    color: COLOR.inkSoft
  });
  const descriptionBottom = doc.paragraph(dataset.description, x, MARGIN.top + 68, {
    font: fonts.sans,
    size: 7.6,
    width: width * 0.74,
    lineHeight: 10,
    color: COLOR.muted
  });

  const ruleY = descriptionBottom + 12;
  doc.line(x, ruleY, x + width, ruleY, { color: COLOR.line, lineWidth: 0.7 });
  return ruleY + 22;
}

function drawFooter(doc, fonts, { x, width }) {
  const y = PAGE.height - MARGIN.bottom - 12;
  doc.line(x, y, x + width, y, { color: COLOR.line, lineWidth: 0.7 });
  doc.text("Учебная база тренажёра «SQL, пожалуйста» · PostgreSQL", x, y + 12, {
    font: fonts.sans,
    size: 7,
    color: COLOR.muted
  });
  doc.text("Схема данных · A4 для печати", x + width, y + 12, {
    font: fonts.sans,
    size: 7,
    color: COLOR.muted,
    align: "right"
  });
}

function build() {
  const doc = new PdfDocument({
    width: PAGE.width,
    height: PAGE.height,
    title: "Схема учебных данных — SQL, пожалуйста",
    subject: `${dataset.name}: таблицы, столбцы и связи учебной базы PostgreSQL`,
    author: "Тренажёр «SQL, пожалуйста»",
    keywords: "SQL, PostgreSQL, схема данных, учебная база",
    info: { DatasetFingerprint: datasetFingerprint() }
  });

  const fonts = {
    display: doc.embedFont(resolveFont("display")),
    sans: doc.embedFont(resolveFont("sans")),
    sansBold: doc.embedFont(resolveFont("sansBold")),
    mono: doc.embedFont(resolveFont("mono"))
  };

  const contentX = MARGIN.left;
  const contentWidth = PAGE.width - MARGIN.left - MARGIN.right;
  const leftWidth = 252;
  const rightX = contentX + leftWidth + 24;
  const rightWidth = contentX + contentWidth - rightX;

  const byName = new Map(dataset.tables.map((table) => [table.name, table]));
  const chain = CHAIN.map((name) => byName.get(name)).filter(Boolean);
  const aside = dataset.tables.filter((table) => !chain.includes(table));
  const relations = dataset.relations.map(parseRelation).filter(Boolean);

  const top = drawHeader(doc, fonts, {
    x: contentX,
    width: contentWidth,
    tableCount: dataset.tables.length,
    relationCount: dataset.relations.length
  });

  const boxes = new Map();
  const gap = 42;
  let cursor = top;
  for (const table of chain) {
    boxes.set(table.name, drawTableCard(doc, fonts, { table, x: contentX, y: cursor, width: leftWidth }));
    cursor += tableHeight(table) + gap;
  }
  const chainBottom = cursor - gap;

  const drawn = relations.filter((relation) => drawRelation(doc, fonts, {
    relation,
    boxes,
    channelX: contentX + 30,
    labelWidth: leftWidth - 56
  }));

  let asideCursor = top;
  for (const table of aside) {
    drawTableCard(doc, fonts, { table, x: rightX, y: asideCursor, width: rightWidth, dashed: true });
    asideCursor += tableHeight(table) + 10;
    asideCursor = doc.paragraph(
      `Таблица ${table.name} лежит в отдельной схеме и доступна только для чтения. Обратиться к ней можно лишь по полному имени.`,
      rightX,
      asideCursor + 6,
      { font: fonts.sans, size: 7.4, width: rightWidth, lineHeight: 9.6, color: COLOR.muted }
    ) + 22;
  }

  asideCursor = drawTermCard(doc, fonts, {
    x: rightX,
    y: asideCursor,
    width: rightWidth,
    title: "КАК ЧИТАТЬ СХЕМУ",
    terms: LEGEND,
    termWidth: 34
  }) + 16;

  const usedTypes = [...new Set(dataset.tables.flatMap((table) => table.columns.map(([, type]) => type)))];
  asideCursor = drawTermCard(doc, fonts, {
    x: rightX,
    y: asideCursor,
    width: rightWidth,
    title: "ТИПЫ СТОЛБЦОВ",
    terms: usedTypes.map((type) => [type, TYPE_NOTES.get(type) ?? "тип данных PostgreSQL"]),
    termWidth: 46
  }) + 16;

  asideCursor = drawReminders(doc, fonts, { x: rightX, y: asideCursor, width: rightWidth });

  drawFooter(doc, fonts, { x: contentX, width: contentWidth });

  const bytes = doc.save(OUTPUT);
  const missed = relations.length - drawn.length;

  console.log(`Схема сохранена: public/schema.pdf (${(bytes / 1024).toFixed(1)} КБ)`);
  console.log(`Таблиц: ${dataset.tables.length}, связей нарисовано: ${drawn.length} из ${relations.length}`);
  if (missed > 0) console.warn("Часть связей не нарисована: обе таблицы должны быть на схеме.");
  if (doc.missingCharacters.length > 0) {
    console.warn(`В шрифте нет знаков: ${doc.missingCharacters.join(" ")}`);
  }
  if (Math.max(chainBottom, asideCursor) > PAGE.height - MARGIN.bottom - 24) {
    console.warn("Содержимое почти не помещается на страницу — проверьте вёрстку.");
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) build();
