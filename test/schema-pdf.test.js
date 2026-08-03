import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { datasetFingerprint } from "../scripts/build-schema-pdf.js";

const pdf = readFileSync(fileURLToPath(new URL("../public/schema.pdf", import.meta.url)));

test("печатная схема лежит в public и является корректным PDF", () => {
  assert.equal(pdf.subarray(0, 5).toString("latin1"), "%PDF-");
  assert.ok(pdf.subarray(-1024).toString("latin1").includes("%%EOF"), "PDF должен заканчиваться маркером %%EOF");
  assert.ok(pdf.length > 10_000, "в PDF должны быть встроены подмножества шрифтов");
});

test("печатная схема собрана из текущего описания учебных данных", () => {
  const fingerprint = pdf.toString("latin1").match(/\/DatasetFingerprint \(([0-9a-f]+)\)/)?.[1];
  assert.equal(
    fingerprint,
    datasetFingerprint(),
    "public/schema.pdf устарел: пересоберите его командой npm run build:schema-pdf"
  );
});
