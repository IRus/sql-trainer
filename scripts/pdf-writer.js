// Минимальный генератор PDF без внешних зависимостей.
// Умеет ровно то, что нужно печатной шпаргалке: встроить подмножество TrueType-шрифта
// (иначе кириллица в PDF не отображается), нарисовать прямоугольники, линии и текст.
// Система координат наружу — экранная: начало в левом верхнем углу, ось Y вниз.

import { readFileSync, writeFileSync } from "node:fs";
import { deflateSync } from "node:zlib";

const BEZIER_CIRCLE = 0.5522847498;

function pad4(buffer) {
  const remainder = buffer.length % 4;
  return remainder === 0 ? buffer : Buffer.concat([buffer, Buffer.alloc(4 - remainder)]);
}

function tableChecksum(buffer) {
  const padded = pad4(buffer);
  let sum = 0;
  for (let offset = 0; offset < padded.length; offset += 4) {
    sum = (sum + padded.readUInt32BE(offset)) >>> 0;
  }
  return sum;
}

function num(value) {
  const rounded = Math.round(value * 1000) / 1000;
  return Object.is(rounded, -0) ? "0" : String(rounded);
}

function parseColor(value) {
  const hex = String(value).replace("#", "");
  const full = hex.length === 3 ? [...hex].map((char) => char + char).join("") : hex;
  const int = Number.parseInt(full, 16);
  return [(int >> 16) & 255, (int >> 8) & 255, int & 255].map((channel) => num(channel / 255)).join(" ");
}

function pdfString(value) {
  return `(${String(value).replaceAll("\\", "\\\\").replaceAll("(", "\\(").replaceAll(")", "\\)")})`;
}

// Кириллица и типографские знаки не помещаются в PDFDocEncoding, поэтому такие строки
// метаданных пишутся как UTF-16BE с обязательной меткой порядка байтов.
function pdfTextString(value) {
  const text = String(value);
  if (/^[\x20-\x7e]*$/.test(text)) return pdfString(text);
  const bytes = Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(text, "utf16le").swap16()]);
  return `<${bytes.toString("hex")}>`;
}

class TrueTypeFont {
  #buffer;
  #tables;
  #loca;
  #lookupGlyph;

  constructor(buffer, family) {
    this.#buffer = buffer;
    this.family = family;

    const version = buffer.readUInt32BE(0);
    if (version === 0x74746366) throw new Error(`${family}: TrueType-коллекции (.ttc) не поддерживаются`);
    if (version !== 0x00010000 && version !== 0x74727565) {
      throw new Error(`${family}: ожидался TrueType-шрифт с таблицами glyf/loca`);
    }

    this.#tables = {};
    const numTables = buffer.readUInt16BE(4);
    for (let index = 0; index < numTables; index += 1) {
      const entry = 12 + index * 16;
      this.#tables[buffer.toString("latin1", entry, entry + 4)] = {
        offset: buffer.readUInt32BE(entry + 8),
        length: buffer.readUInt32BE(entry + 12)
      };
    }

    const head = this.#table("head");
    this.unitsPerEm = buffer.readUInt16BE(head.offset + 18);
    this.indexToLocFormat = buffer.readInt16BE(head.offset + 50);
    this.bbox = [36, 38, 40, 42].map((shift) => buffer.readInt16BE(head.offset + shift));

    this.numGlyphs = buffer.readUInt16BE(this.#table("maxp").offset + 4);

    const hhea = this.#table("hhea");
    this.ascent = buffer.readInt16BE(hhea.offset + 4);
    this.descent = buffer.readInt16BE(hhea.offset + 6);
    this.numberOfHMetrics = buffer.readUInt16BE(hhea.offset + 34);

    const os2 = this.#tables["OS/2"];
    const os2Version = os2 ? buffer.readUInt16BE(os2.offset) : 0;
    this.weightClass = os2 ? buffer.readUInt16BE(os2.offset + 4) : 400;
    this.capHeight = os2 && os2Version >= 2 && os2.length >= 90
      ? buffer.readInt16BE(os2.offset + 88)
      : Math.round(this.unitsPerEm * 0.7);

    const post = this.#tables.post;
    this.italicAngle = post ? buffer.readInt32BE(post.offset + 4) / 65536 : 0;

    this.#lookupGlyph = this.#buildCmapLookup();
    this.#loca = this.#readLoca();
  }

  #table(tag) {
    const table = this.#tables[tag];
    if (!table) throw new Error(`${this.family}: в шрифте нет обязательной таблицы ${tag}`);
    return table;
  }

  #readLoca() {
    const loca = this.#table("loca");
    const offsets = new Uint32Array(this.numGlyphs + 1);
    for (let index = 0; index <= this.numGlyphs; index += 1) {
      offsets[index] = this.indexToLocFormat === 0
        ? this.#buffer.readUInt16BE(loca.offset + index * 2) * 2
        : this.#buffer.readUInt32BE(loca.offset + index * 4);
    }
    return offsets;
  }

  #buildCmapLookup() {
    const cmap = this.#table("cmap");
    const buffer = this.#buffer;
    const count = buffer.readUInt16BE(cmap.offset + 2);

    let best = null;
    let bestScore = -1;
    for (let index = 0; index < count; index += 1) {
      const record = cmap.offset + 4 + index * 8;
      const platform = buffer.readUInt16BE(record);
      const encoding = buffer.readUInt16BE(record + 2);
      const subtable = cmap.offset + buffer.readUInt32BE(record + 4);
      const format = buffer.readUInt16BE(subtable);
      if (format !== 4 && format !== 12) continue;

      const score = platform === 3 && encoding === 10 ? 4
        : platform === 0 && encoding >= 4 ? 3
          : platform === 3 && encoding === 1 ? 2
            : platform === 0 ? 1 : 0;
      if (score > bestScore) {
        bestScore = score;
        best = { subtable, format };
      }
    }

    if (!best) throw new Error(`${this.family}: подходящая таблица cmap (формат 4 или 12) не найдена`);
    return best.format === 12 ? this.#format12Lookup(best.subtable) : this.#format4Lookup(best.subtable);
  }

  #format4Lookup(base) {
    const buffer = this.#buffer;
    const segCountX2 = buffer.readUInt16BE(base + 6);
    const endOffset = base + 14;
    const startOffset = endOffset + segCountX2 + 2;
    const deltaOffset = startOffset + segCountX2;
    const rangeOffset = deltaOffset + segCountX2;

    return (codePoint) => {
      if (codePoint > 0xffff) return 0;
      for (let segment = 0; segment < segCountX2; segment += 2) {
        if (buffer.readUInt16BE(endOffset + segment) < codePoint) continue;
        const start = buffer.readUInt16BE(startOffset + segment);
        if (start > codePoint) return 0;

        const delta = buffer.readInt16BE(deltaOffset + segment);
        const range = buffer.readUInt16BE(rangeOffset + segment);
        if (range === 0) return (codePoint + delta) & 0xffff;

        const glyphAddress = rangeOffset + segment + range + (codePoint - start) * 2;
        const glyph = buffer.readUInt16BE(glyphAddress);
        return glyph === 0 ? 0 : (glyph + delta) & 0xffff;
      }
      return 0;
    };
  }

  #format12Lookup(base) {
    const buffer = this.#buffer;
    const groups = buffer.readUInt32BE(base + 12);

    return (codePoint) => {
      let low = 0;
      let high = groups - 1;
      while (low <= high) {
        const middle = (low + high) >> 1;
        const group = base + 16 + middle * 12;
        const start = buffer.readUInt32BE(group);
        const end = buffer.readUInt32BE(group + 4);
        if (codePoint < start) high = middle - 1;
        else if (codePoint > end) low = middle + 1;
        else return buffer.readUInt32BE(group + 8) + (codePoint - start);
      }
      return 0;
    };
  }

  glyphId(codePoint) {
    return this.#lookupGlyph(codePoint);
  }

  advance(glyphId) {
    const hmtx = this.#table("hmtx");
    const index = Math.min(glyphId, this.numberOfHMetrics - 1);
    return this.#buffer.readUInt16BE(hmtx.offset + index * 4);
  }

  glyphData(glyphId) {
    const glyf = this.#table("glyf");
    const start = this.#loca[glyphId];
    const end = this.#loca[glyphId + 1];
    if (!(end > start)) return Buffer.alloc(0);
    return this.#buffer.subarray(glyf.offset + start, glyf.offset + end);
  }

  // Составные глифы (например «Й» или «ё») ссылаются на другие глифы,
  // поэтому в подмножество нужно затащить и их части.
  #components(glyphId) {
    const data = this.glyphData(glyphId);
    if (data.length < 10 || data.readInt16BE(0) >= 0) return [];

    const parts = [];
    let cursor = 10;
    let more = true;
    while (more && cursor + 4 <= data.length) {
      const flags = data.readUInt16BE(cursor);
      parts.push(data.readUInt16BE(cursor + 2));
      cursor += 4;
      cursor += flags & 0x0001 ? 4 : 2;
      if (flags & 0x0008) cursor += 2;
      else if (flags & 0x0040) cursor += 4;
      else if (flags & 0x0080) cursor += 8;
      more = Boolean(flags & 0x0020);
    }
    return parts;
  }

  // Разрежённое подмножество: номера глифов сохраняются, данные неиспользованных
  // просто отсутствуют. Так не нужно переписывать ссылки и /CIDToGIDMap остаётся Identity.
  subset(usedGlyphIds) {
    const keep = new Set([0, ...usedGlyphIds]);
    const queue = [...keep];
    while (queue.length > 0) {
      for (const component of this.#components(queue.pop())) {
        if (keep.has(component)) continue;
        keep.add(component);
        queue.push(component);
      }
    }

    const chunks = [];
    const offsets = new Uint32Array(this.numGlyphs + 1);
    let total = 0;
    for (let glyphId = 0; glyphId < this.numGlyphs; glyphId += 1) {
      offsets[glyphId] = total;
      if (!keep.has(glyphId)) continue;
      const padded = pad4(this.glyphData(glyphId));
      if (padded.length === 0) continue;
      chunks.push(padded);
      total += padded.length;
    }
    offsets[this.numGlyphs] = total;

    const loca = Buffer.alloc((this.numGlyphs + 1) * 4);
    offsets.forEach((offset, index) => loca.writeUInt32BE(offset, index * 4));

    const head = Buffer.from(this.#raw("head"));
    head.writeUInt32BE(0, 8); // checkSumAdjustment считается по готовому файлу
    head.writeInt16BE(1, 50); // длинный формат loca

    const tables = {
      glyf: Buffer.concat(chunks),
      head,
      hhea: this.#raw("hhea"),
      hmtx: this.#raw("hmtx"),
      loca,
      maxp: this.#raw("maxp")
    };
    for (const optional of ["cvt ", "fpgm", "prep"]) {
      if (this.#tables[optional]) tables[optional] = this.#raw(optional);
    }

    return this.#buildSfnt(tables);
  }

  #raw(tag) {
    const table = this.#table(tag);
    return this.#buffer.subarray(table.offset, table.offset + table.length);
  }

  #buildSfnt(tables) {
    const tags = Object.keys(tables).sort();
    const entrySelector = Math.floor(Math.log2(tags.length));
    const searchRange = 2 ** entrySelector * 16;

    const directory = Buffer.alloc(12 + tags.length * 16);
    directory.writeUInt32BE(0x00010000, 0);
    directory.writeUInt16BE(tags.length, 4);
    directory.writeUInt16BE(searchRange, 6);
    directory.writeUInt16BE(entrySelector, 8);
    directory.writeUInt16BE(tags.length * 16 - searchRange, 10);

    const parts = [directory];
    let offset = directory.length;
    tags.forEach((tag, index) => {
      const entry = 12 + index * 16;
      const data = tables[tag];
      directory.write(tag.padEnd(4, " "), entry, 4, "latin1");
      directory.writeUInt32BE(tableChecksum(data), entry + 4);
      directory.writeUInt32BE(offset, entry + 8);
      directory.writeUInt32BE(data.length, entry + 12);
      const padded = pad4(data);
      parts.push(padded);
      offset += padded.length;
    });

    const font = Buffer.concat(parts);
    const headOffset = directory.readUInt32BE(12 + tags.indexOf("head") * 16 + 8);
    font.writeUInt32BE((0xb1b0afba - tableChecksum(font)) >>> 0, headOffset + 8);
    return font;
  }
}

export function loadFont(filePath, family) {
  return new TrueTypeFont(readFileSync(filePath), family);
}

class EmbeddedFont {
  constructor(font, index) {
    this.font = font;
    this.resourceName = `F${index}`;
    this.glyphs = new Map();
  }

  encode(text) {
    const missing = [];
    let hex = "";
    let width = 0;

    for (const character of String(text)) {
      const codePoint = character.codePointAt(0);
      let glyphId = this.font.glyphId(codePoint);
      if (glyphId === 0 && character !== " ") {
        missing.push(character);
        glyphId = this.font.glyphId(0x003f); // «?» вместо отсутствующего знака
      }
      this.glyphs.set(glyphId, codePoint);
      hex += glyphId.toString(16).padStart(4, "0");
      width += this.font.advance(glyphId);
    }

    return { hex, width, missing };
  }

  scale(units, size) {
    return (units / this.font.unitsPerEm) * size;
  }
}

export class PdfDocument {
  #objects = [];
  #operators = [];
  #fonts = [];
  #missing = new Set();

  constructor({ width, height, title, subject, author, keywords, info = {} }) {
    this.width = width;
    this.height = height;
    this.meta = { title, subject, author, keywords, info };
  }

  embedFont(font) {
    const embedded = new EmbeddedFont(font, this.#fonts.length + 1);
    this.#fonts.push(embedded);
    return embedded;
  }

  get missingCharacters() {
    return [...this.#missing];
  }

  #y(value) {
    return this.height - value;
  }

  #push(...operators) {
    this.#operators.push(...operators);
  }

  // Рисование во временный буфер: нужно, когда высота подложки становится
  // известна только после отрисовки содержимого.
  capture(callback) {
    const outer = this.#operators;
    this.#operators = [];
    const result = callback();
    const operators = this.#operators;
    this.#operators = outer;
    return { result, operators };
  }

  emit(operators) {
    this.#push(...operators);
  }

  measure(text, { font, size, tracking = 0 }) {
    const { width, missing } = font.encode(text);
    missing.forEach((character) => this.#missing.add(character));
    const glyphs = [...String(text)].length;
    return font.scale(width, size) + Math.max(glyphs - 1, 0) * tracking;
  }

  lineHeight(font, size) {
    return font.scale(font.font.ascent - font.font.descent, size);
  }

  text(value, x, y, { font, size, color = "#000000", align = "left", tracking = 0 }) {
    const { hex, missing } = font.encode(value);
    missing.forEach((character) => this.#missing.add(character));

    const width = this.measure(value, { font, size, tracking });
    const left = align === "center" ? x - width / 2 : align === "right" ? x - width : x;

    this.#push(
      "BT",
      `${parseColor(color)} rg`,
      `/${font.resourceName} ${num(size)} Tf`,
      `${num(tracking)} Tc`,
      `1 0 0 1 ${num(left)} ${num(this.#y(y))} Tm`,
      `<${hex}> Tj`,
      "ET"
    );

    return width;
  }

  // Базовая линия так, чтобы прописные буквы визуально центрировались по yCenter.
  textMiddle(value, x, yCenter, options) {
    const capHeight = options.font.scale(options.font.font.capHeight, options.size);
    return this.text(value, x, yCenter + capHeight / 2, options);
  }

  paragraph(value, x, y, { font, size, width, lineHeight, color = "#000000", align = "left" }) {
    const words = String(value).split(/\s+/).filter(Boolean);
    const lines = [];
    let current = "";

    for (const word of words) {
      const candidate = current ? `${current} ${word}` : word;
      if (current && this.measure(candidate, { font, size }) > width) {
        lines.push(current);
        current = word;
      } else {
        current = candidate;
      }
    }
    if (current) lines.push(current);

    lines.forEach((line, index) => {
      this.text(line, x, y + index * lineHeight, { font, size, color, align });
    });

    return y + Math.max(lines.length - 1, 0) * lineHeight;
  }

  #paint({ fill, stroke, lineWidth = 1, dash }) {
    const setup = [];
    if (fill) setup.push(`${parseColor(fill)} rg`);
    if (stroke) setup.push(`${parseColor(stroke)} RG`, `${num(lineWidth)} w`);
    setup.push(dash ? `[${dash.map(num).join(" ")}] 0 d` : "[] 0 d");
    return {
      setup,
      operator: fill && stroke ? "B" : fill ? "f" : "S"
    };
  }

  rect(x, y, width, height, options = {}) {
    const { setup, operator } = this.#paint(options);
    const radius = options.radius ?? 0;
    this.#push(...setup);

    if (!radius) {
      this.#push(`${num(x)} ${num(this.#y(y + height))} ${num(width)} ${num(height)} re`, operator);
      return;
    }

    const [tl, tr, br, bl] = Array.isArray(radius) ? radius : [radius, radius, radius, radius];
    const right = x + width;
    const bottom = y + height;
    const c = BEZIER_CIRCLE;
    const move = (px, py) => `${num(px)} ${num(this.#y(py))} m`;
    const line = (px, py) => `${num(px)} ${num(this.#y(py))} l`;
    const curve = (x1, y1, x2, y2, x3, y3) =>
      `${num(x1)} ${num(this.#y(y1))} ${num(x2)} ${num(this.#y(y2))} ${num(x3)} ${num(this.#y(y3))} c`;

    this.#push(
      move(x + tl, y),
      line(right - tr, y),
      curve(right - tr + tr * c, y, right, y + tr - tr * c, right, y + tr),
      line(right, bottom - br),
      curve(right, bottom - br + br * c, right - br + br * c, bottom, right - br, bottom),
      line(x + bl, bottom),
      curve(x + bl - bl * c, bottom, x, bottom - bl + bl * c, x, bottom - bl),
      line(x, y + tl),
      curve(x, y + tl - tl * c, x + tl - tl * c, y, x + tl, y),
      "h",
      operator
    );
  }

  polyline(points, options = {}) {
    const { setup, operator } = this.#paint({ ...options, fill: options.fill });
    this.#push(...setup);
    points.forEach(([x, y], index) => {
      this.#push(`${num(x)} ${num(this.#y(y))} ${index === 0 ? "m" : "l"}`);
    });
    this.#push(operator);
  }

  line(x1, y1, x2, y2, options = {}) {
    this.polyline([[x1, y1], [x2, y2]], { stroke: options.color ?? "#000000", ...options });
  }

  // Стрелка по ломаной: последний сегмент задаёт направление наконечника.
  arrow(points, { color = "#000000", lineWidth = 1, head = 6, dash } = {}) {
    this.polyline(points, { stroke: color, lineWidth, dash });

    const [fromX, fromY] = points.at(-2);
    const [toX, toY] = points.at(-1);
    const angle = Math.atan2(toY - fromY, toX - fromX);
    const wing = (offset) => [
      toX - head * Math.cos(angle - offset),
      toY - head * Math.sin(angle - offset)
    ];

    this.polyline([wing(0.42), [toX, toY], wing(-0.42)], { fill: color });
  }

  #addObject(body) {
    this.#objects.push(body);
    return this.#objects.length;
  }

  #addStream(dictionary, data) {
    const compressed = deflateSync(data, { level: 9 });
    const header = `<< ${dictionary} /Length ${compressed.length} /Filter /FlateDecode >>`;
    return this.#addObject(Buffer.concat([
      Buffer.from(`${header}\nstream\n`, "latin1"),
      compressed,
      Buffer.from("\nendstream", "latin1")
    ]));
  }

  #subsetTag(embedded) {
    let hash = 0x811c9dc5;
    for (const code of `${embedded.font.family}:${embedded.glyphs.size}`) {
      hash = Math.imul(hash ^ code.codePointAt(0), 0x01000193) >>> 0;
    }
    let tag = "";
    for (let index = 0; index < 6; index += 1) {
      tag += String.fromCharCode(65 + (hash >>> (index * 5)) % 26);
    }
    return tag;
  }

  #widthsArray(embedded, glyphIds) {
    const scale = 1000 / embedded.font.unitsPerEm;
    const parts = [];
    let index = 0;
    while (index < glyphIds.length) {
      const start = glyphIds[index];
      const run = [Math.round(embedded.font.advance(start) * scale)];
      while (index + run.length < glyphIds.length && glyphIds[index + run.length] === start + run.length) {
        run.push(Math.round(embedded.font.advance(start + run.length) * scale));
      }
      parts.push(`${start} [${run.join(" ")}]`);
      index += run.length;
    }
    return parts.join(" ");
  }

  #toUnicodeCMap(embedded, glyphIds) {
    const entries = glyphIds.map((glyphId) => {
      const codePoint = embedded.glyphs.get(glyphId);
      const value = Buffer.from(String.fromCodePoint(codePoint), "utf16le").swap16().toString("hex");
      return `<${glyphId.toString(16).padStart(4, "0")}> <${value}>`;
    });

    const blocks = [];
    for (let index = 0; index < entries.length; index += 100) {
      const chunk = entries.slice(index, index + 100);
      blocks.push(`${chunk.length} beginbfchar\n${chunk.join("\n")}\nendbfchar`);
    }

    return `/CIDInit /ProcSet findresource begin
12 dict begin
begincmap
/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def
/CMapName /Adobe-Identity-UCS def
/CMapType 2 def
1 begincodespacerange
<0000> <FFFF>
endcodespacerange
${blocks.join("\n")}
endcmap
CMapName currentdict /CMap defineresource pop
end
end`;
  }

  #writeFont(embedded) {
    const glyphIds = [...embedded.glyphs.keys()].sort((a, b) => a - b);
    const font = embedded.font;
    const subset = font.subset(glyphIds);
    const tag = this.#subsetTag(embedded);
    const postScriptName = `${tag}+${font.family.replaceAll(/\s+/g, "")}`;
    const scale = 1000 / font.unitsPerEm;

    const fileRef = this.#addStream(`/Length1 ${subset.length}`, subset);
    const descriptorRef = this.#addObject(`<< /Type /FontDescriptor /FontName /${postScriptName}`
      + ` /Flags 4 /FontBBox [${font.bbox.map((value) => Math.round(value * scale)).join(" ")}]`
      + ` /ItalicAngle ${num(font.italicAngle)} /Ascent ${Math.round(font.ascent * scale)}`
      + ` /Descent ${Math.round(font.descent * scale)} /CapHeight ${Math.round(font.capHeight * scale)}`
      + ` /StemV ${font.weightClass >= 600 ? 160 : 80} /FontFile2 ${fileRef} 0 R >>`);
    const toUnicodeRef = this.#addStream("", Buffer.from(this.#toUnicodeCMap(embedded, glyphIds), "latin1"));
    const cidRef = this.#addObject(`<< /Type /Font /Subtype /CIDFontType2 /BaseFont /${postScriptName}`
      + " /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >>"
      + ` /FontDescriptor ${descriptorRef} 0 R /DW 1000 /W [${this.#widthsArray(embedded, glyphIds)}]`
      + " /CIDToGIDMap /Identity >>");

    return this.#addObject(`<< /Type /Font /Subtype /Type0 /BaseFont /${postScriptName}`
      + ` /Encoding /Identity-H /DescendantFonts [${cidRef} 0 R] /ToUnicode ${toUnicodeRef} 0 R >>`);
  }

  save(filePath) {
    const contentRef = this.#addStream("", Buffer.from(this.#operators.join("\n"), "latin1"));
    const fontRefs = this.#fonts.map((embedded) => `/${embedded.resourceName} ${this.#writeFont(embedded)} 0 R`);

    const pagesRef = this.#objects.length + 1;
    const pageRef = pagesRef + 1;
    this.#addObject(`<< /Type /Pages /Kids [${pageRef} 0 R] /Count 1 >>`);
    this.#addObject(`<< /Type /Page /Parent ${pagesRef} 0 R`
      + ` /MediaBox [0 0 ${num(this.width)} ${num(this.height)}]`
      + ` /Resources << /Font << ${fontRefs.join(" ")} >> >> /Contents ${contentRef} 0 R >>`);
    const catalogRef = this.#addObject(`<< /Type /Catalog /Pages ${pagesRef} 0 R /Lang ${pdfString("ru-RU")}`
      + " /ViewerPreferences << /DisplayDocTitle true >> >>");
    const extraInfo = Object.entries(this.meta.info)
      .map(([key, value]) => ` /${key} ${pdfTextString(value)}`)
      .join("");
    const infoRef = this.#addObject(`<< /Title ${pdfTextString(this.meta.title ?? "")}`
      + ` /Subject ${pdfTextString(this.meta.subject ?? "")}`
      + ` /Author ${pdfTextString(this.meta.author ?? "")}`
      + ` /Keywords ${pdfTextString(this.meta.keywords ?? "")}`
      + ` /Producer ${pdfTextString("sql-nastya/scripts/pdf-writer.js")}${extraInfo} >>`);

    const chunks = [Buffer.from("%PDF-1.7\n%\xe2\xe3\xcf\xd3\n", "latin1")];
    const offsets = [0];
    let position = chunks[0].length;

    this.#objects.forEach((body, index) => {
      const payload = Buffer.isBuffer(body) ? body : Buffer.from(body, "latin1");
      const object = Buffer.concat([
        Buffer.from(`${index + 1} 0 obj\n`, "latin1"),
        payload,
        Buffer.from("\nendobj\n", "latin1")
      ]);
      offsets.push(position);
      position += object.length;
      chunks.push(object);
    });

    const total = this.#objects.length + 1;
    const xref = [`xref\n0 ${total}\n`, "0000000000 65535 f \n"];
    for (let index = 1; index < total; index += 1) {
      xref.push(`${String(offsets[index]).padStart(10, "0")} 00000 n \n`);
    }
    chunks.push(Buffer.from(xref.join(""), "latin1"));
    chunks.push(Buffer.from(`trailer\n<< /Size ${total} /Root ${catalogRef} 0 R /Info ${infoRef} 0 R >>\n`
      + `startxref\n${position}\n%%EOF\n`, "latin1"));

    const pdf = Buffer.concat(chunks);
    writeFileSync(filePath, pdf);
    return pdf.length;
  }
}
