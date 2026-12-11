const STORAGE_KEYS = {
  completed: "sql-trainer.completed.v1",
  drafts: "sql-trainer.drafts.v1"
};

// Ключи переехали вместе с именем проекта. Без переноса ученик потерял бы
// черновики: они живут только в браузере и на сервер не уходят.
const LEGACY_STORAGE_KEYS = {
  completed: "sql-nastya.completed.v1",
  drafts: "sql-nastya.drafts.v1"
};

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

// A tab running the old app.js can write to a legacy key after migration.
// Keep completed lessons from both keys. If both have a draft for the same
// lesson, keep the draft from the current key.
function mergeLegacyValue(legacyValue, currentValue) {
  if (currentValue === null) return legacyValue;
  try {
    const legacy = JSON.parse(legacyValue);
    const current = JSON.parse(currentValue);
    if (Array.isArray(legacy) && Array.isArray(current)) {
      return JSON.stringify([...new Set([...legacy, ...current])]);
    }
    if (isPlainObject(legacy) && isPlainObject(current)) {
      return JSON.stringify({ ...legacy, ...current });
    }
    return null;
  } catch {
    return null;
  }
}

function migrateLegacyStorage() {
  try {
    for (const [name, legacyKey] of Object.entries(LEGACY_STORAGE_KEYS)) {
      const legacyValue = localStorage.getItem(legacyKey);
      if (legacyValue === null) continue;
      const merged = mergeLegacyValue(legacyValue, localStorage.getItem(STORAGE_KEYS[name]));
      if (merged !== null) localStorage.setItem(STORAGE_KEYS[name], merged);
      localStorage.removeItem(legacyKey);
    }
  } catch {
    // Браузер запретил localStorage: переносить нечего.
  }
}

migrateLegacyStorage();

const SYNC_DELAY_MS = 1500;

const state = {
  catalog: null,
  currentLesson: null,
  completed: new Set(readStorage(STORAGE_KEYS.completed, [])),
  drafts: readStorage(STORAGE_KEYS.drafts, {}),
  hintIndex: -1,
  busy: false,
  codeEditor: null,
  toastTimer: null,
  sync: { enabled: false, email: "" },
  syncTimer: null
};

const elements = {
  courseNav: document.querySelector("#course-nav"),
  lessonContent: document.querySelector("#lesson-content"),
  breadcrumb: document.querySelector("#breadcrumb"),
  progressText: document.querySelector("#progress-text"),
  progressTrack: document.querySelector("#progress-track"),
  progressFill: document.querySelector("#progress-fill"),
  progressNote: document.querySelector("#progress-note"),
  databaseStatus: document.querySelector("#database-status"),
  schemaDialog: document.querySelector("#schema-dialog"),
  schemaDescription: document.querySelector("#schema-description"),
  schemaGrid: document.querySelector("#schema-grid"),
  relationsList: document.querySelector("#relations-list"),
  toast: document.querySelector("#toast")
};

function readStorage(key, fallback) {
  try {
    const value = JSON.parse(localStorage.getItem(key));
    return value ?? fallback;
  } catch {
    return fallback;
  }
}

function writeStorage(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Прогресс остаётся в памяти, даже если браузер запретил localStorage.
  }
}

function saveProgressLocally() {
  writeStorage(STORAGE_KEYS.completed, [...state.completed]);
  writeStorage(STORAGE_KEYS.drafts, state.drafts);
}

function adoptProgress({ completed, drafts }) {
  completed?.forEach((id) => state.completed.add(id));

  // Свой черновик приоритетнее серверного: ученик сидит именно за этим
  // устройством, и подменять текст в открытом редакторе нельзя. Уроки, которых
  // здесь ещё не касались, черновик с сервера получают.
  state.drafts = { ...(drafts ?? {}), ...state.drafts };
  saveProgressLocally();
}

/**
 * Отправка отложена: за один зачёт или правку черновика уходит один запрос,
 * а не по одному на каждое нажатие клавиши. Сбой синхронизации курс не ломает —
 * браузер продолжает хранить прогресс локально.
 */
function scheduleSync() {
  if (!state.sync.enabled) return;
  window.clearTimeout(state.syncTimer);
  state.syncTimer = window.setTimeout(pushProgress, SYNC_DELAY_MS);
}

async function pushProgress() {
  if (!state.sync.enabled) return;
  try {
    const stored = await api("/api/progress", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ completed: [...state.completed], drafts: state.drafts })
    });
    adoptProgress(stored);
    renderNavigation();
    renderProgress();
  } catch {
    // Молча: отметки уже сохранены локально и уедут при следующем изменении.
  }
}

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

async function api(path, options) {
  const response = await fetch(path, options);
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(payload.error?.message || "Не удалось связаться с приложением.");
    Object.assign(error, payload.error);
    throw error;
  }
  return payload;
}

function currentBlock() {
  return state.catalog?.blocks.find((block) => block.id === state.currentLesson?.blockId);
}

function formatLessonNumber(number) {
  return String(number).padStart(2, "0");
}

function highlightSqlBlocks(root = document) {
  if (!window.CodeMirror?.runMode) return;

  root.querySelectorAll("[data-sql-highlight]").forEach((code) => {
    const sql = code.textContent;
    code.textContent = "";
    window.CodeMirror.runMode(sql, "text/x-pgsql", code);
  });
}

function renderNavigation() {
  if (!state.catalog) return;
  elements.courseNav.innerHTML = state.catalog.blocks.map((block) => {
    const lessons = state.catalog.lessons.filter((lesson) => lesson.blockId === block.id);
    return `
      <section class="nav-block" aria-labelledby="nav-${escapeHtml(block.id)}">
        <h2 class="nav-block-title" id="nav-${escapeHtml(block.id)}">
          <span>${block.number}</span>${escapeHtml(block.title)}
        </h2>
        ${lessons.map((lesson) => {
          const active = lesson.id === state.currentLesson?.id;
          const completed = state.completed.has(lesson.id);
          return `
            <a class="lesson-link${active ? " active" : ""}${completed ? " completed" : ""}"
               href="#${escapeHtml(lesson.id)}"${active ? ' aria-current="page"' : ""}>
              <span class="lesson-number">${formatLessonNumber(lesson.number)}</span>
              <span class="lesson-label">${escapeHtml(lesson.title)}</span>
              <span class="lesson-check" aria-label="${completed ? "Пройден" : "Не пройден"}">✓</span>
            </a>`;
        }).join("")}
      </section>`;
  }).join("");
}

function renderProgress() {
  if (!state.catalog) return;
  const total = state.catalog.totalLessons;
  const count = [...state.completed].filter((id) => state.catalog.lessons.some((lesson) => lesson.id === id)).length;
  const percent = total ? Math.round((count / total) * 100) : 0;
  elements.progressText.textContent = `${count} / ${total}`;
  elements.progressTrack.setAttribute("aria-valuemax", String(total));
  elements.progressTrack.setAttribute("aria-valuenow", String(count));
  elements.progressFill.style.width = `${percent}%`;

  if (count === 0) elements.progressNote.textContent = "Начните с первой таблицы";
  else if (count === total) elements.progressNote.textContent = "Курс пройден — прекрасная работа";
  else if (count >= 14) elements.progressNote.textContent = "Финиш уже близко";
  else if (count >= 7) elements.progressNote.textContent = "Хороший темп — продолжайте";
  else elements.progressNote.textContent = "Основа уже складывается";
}

function renderSchema() {
  const dataset = state.catalog?.dataset;
  if (!dataset) return;
  elements.schemaDescription.textContent = dataset.description;
  elements.schemaGrid.innerHTML = dataset.tables.map((table) => `
    <section class="schema-table">
      <header class="schema-table-header">
        <strong>${escapeHtml(table.name)}</strong>
        <span>${escapeHtml(table.label)}</span>
      </header>
      ${table.columns.map(([name, type, tag]) => `
        <div class="schema-column">
          <code>${escapeHtml(name)}</code>
          <span>${escapeHtml(type)}</span>
          <em>${escapeHtml(tag)}</em>
        </div>`).join("")}
    </section>`).join("");
  elements.relationsList.innerHTML = dataset.relations
    .map((relation) => `<span class="relation-chip">${escapeHtml(relation)}</span>`)
    .join("");
}

function lessonTemplate(lesson) {
  const block = state.catalog.blocks.find((item) => item.id === lesson.blockId);
  const index = state.catalog.lessons.findIndex((item) => item.id === lesson.id);
  const previous = state.catalog.lessons[index - 1];
  const next = state.catalog.lessons[index + 1];
  const draft = state.drafts[lesson.id] ?? lesson.task.starterSql;
  const completed = state.completed.has(lesson.id);

  return `
    <article class="lesson-page" data-lesson-id="${escapeHtml(lesson.id)}">
      <header class="lesson-hero">
        <div class="hero-copy">
          <span class="lesson-kicker">Урок ${formatLessonNumber(lesson.number)} · ${escapeHtml(lesson.eyebrow)}</span>
          <h1>${escapeHtml(lesson.title)}</h1>
          <p class="lesson-intro">${escapeHtml(lesson.intro)}</p>
          <div class="hero-meta">
            <span class="meta-pill">≈ ${lesson.duration} минут</span>
            <span class="meta-pill">PostgreSQL</span>
            <span class="meta-pill">${escapeHtml(block.title)}</span>
          </div>
        </div>
        <div class="hero-number" aria-hidden="true">${formatLessonNumber(lesson.number)}</div>
      </header>

      <section class="learning-goals" aria-label="После урока вы сможете">
        ${lesson.goals.map((goal, goalIndex) => `
          <div class="goal-card"><span>${goalIndex + 1}</span>${escapeHtml(goal)}</div>`).join("")}
      </section>

      <section class="content-section" aria-labelledby="theory-heading">
        <div class="section-heading">
          <div>
            <span class="section-kicker">Сначала смысл</span>
            <h2 id="theory-heading">Разберёмся без магии</h2>
          </div>
          <p>${escapeHtml(lesson.summary)}</p>
        </div>
        <div class="theory-grid">
          ${lesson.theory.map((item, theoryIndex) => `
            <article class="theory-card">
              <span class="theory-index">${formatLessonNumber(theoryIndex + 1)}</span>
              <h3>${escapeHtml(item.title)}</h3>
              <p>${escapeHtml(item.text)}</p>
            </article>`).join("")}
        </div>
      </section>

      ${lesson.story ? `
      <section class="content-section story-section" aria-labelledby="story-heading">
        <div class="section-heading">
          <div>
            <span class="section-kicker">Зачем это тестировщику</span>
            <h2 id="story-heading">${escapeHtml(lesson.story.title)}</h2>
          </div>
          <p>История из будней QA: имена вымышленные, ситуация — типовая.</p>
        </div>
        <div class="story-card">
          <div class="story-copy">
            ${lesson.story.paragraphs.map((paragraph) => `<p>${escapeHtml(paragraph)}</p>`).join("")}
            <p class="story-takeaway">${escapeHtml(lesson.story.takeaway)}</p>
          </div>
          <aside class="story-artifact" aria-label="Иллюстрация к истории">
            <header class="code-toolbar">
              <span class="window-dots" aria-hidden="true"><i></i><i></i><i></i></span>
              <strong>${escapeHtml(lesson.story.artifact.title)}</strong>
            </header>
            <pre><code class="sql-code" data-sql-highlight>${escapeHtml(lesson.story.artifact.body)}</code></pre>
          </aside>
        </div>
      </section>` : ""}

      <section class="content-section" aria-labelledby="examples-heading">
        <div class="section-heading">
          <div>
            <span class="section-kicker">Теперь пример</span>
            <h2 id="examples-heading">Посмотрим на SQL</h2>
          </div>
          <p>Любой пример можно перенести в редактор, изменить и запустить на настоящем PostgreSQL.</p>
        </div>
        <div class="example-stack">
          ${lesson.examples.map((example, exampleIndex) => `
            <article class="example-card">
              <header class="code-toolbar">
                <span class="window-dots" aria-hidden="true"><i></i><i></i><i></i></span>
                <strong>${escapeHtml(example.title)}</strong>
                <button class="use-example" data-example-index="${exampleIndex}">В редактор ↓</button>
              </header>
              <div class="code-body">
                <pre><code class="sql-code" data-sql-highlight>${escapeHtml(example.sql)}</code></pre>
                <p class="code-note">${escapeHtml(example.explanation)}</p>
              </div>
            </article>`).join("")}
        </div>
      </section>

      <section class="practice-section" id="practice" aria-labelledby="practice-heading">
        <div class="practice-card">
          <div class="practice-copy">
            <div>
              <span class="section-kicker">Закрепляем руками</span>
              <h2 id="practice-heading">${escapeHtml(lesson.task.title)}</h2>
              <p>${escapeHtml(lesson.task.prompt)}</p>
            </div>
            <span class="practice-badge">Тест · ${formatLessonNumber(lesson.number)}</span>
          </div>

          <div class="editor-shell">
            <div class="editor-toolbar">
              <span class="window-dots" aria-hidden="true"><i></i><i></i><i></i></span>
              <span class="language-tag">solution.sql</span>
              <span class="keyboard-hint"><kbd>⌘</kbd> + <kbd>Enter</kbd> проверить</span>
              <button class="editor-reset" id="editor-reset">Вернуть шаблон</button>
            </div>
            <label class="skip-link" for="sql-editor">SQL-редактор</label>
            <textarea class="sql-editor" id="sql-editor" spellcheck="false" autocapitalize="off" autocomplete="off" wrap="off">${escapeHtml(draft)}</textarea>
            <div class="editor-actions">
              <button class="secondary-button" id="run-button"><span aria-hidden="true">▷</span> Запустить</button>
              <button class="primary-button" id="check-button"><span aria-hidden="true">✓</span> Проверить решение</button>
              <button class="hint-button" id="hint-button"><span aria-hidden="true">✦</span> Нужна подсказка</button>
            </div>
          </div>

          <div class="hint-panel" id="hint-panel" aria-live="polite"></div>
          <div class="result-panel" id="result-panel" aria-live="polite"></div>
        </div>
      </section>

      <footer class="lesson-footer">
        ${previous ? `<a class="lesson-nav-link" href="#${escapeHtml(previous.id)}">← <span>${escapeHtml(previous.title)}</span></a>` : "<span></span>"}
        <span class="completion-note${completed ? " done" : ""}" id="completion-note">${completed ? "✓ Урок пройден" : "Проверка ещё впереди"}</span>
        ${next ? `<a class="lesson-nav-link" href="#${escapeHtml(next.id)}"><span>${escapeHtml(next.title)}</span> →</a>` : `<span class="lesson-nav-link"><span>Финиш курса</span> ◆</span>`}
      </footer>
    </article>`;
}

function bindLessonEvents() {
  const textarea = document.querySelector("#sql-editor");
  if (!textarea) return;

  highlightSqlBlocks(elements.lessonContent);

  const saveDraft = (sql) => {
    state.drafts[state.currentLesson.id] = sql;
    writeStorage(STORAGE_KEYS.drafts, state.drafts);
    scheduleSync();
  };

  let setEditorValue = (sql) => {
    textarea.value = sql;
    textarea.dispatchEvent(new Event("input"));
  };
  let focusEditor = () => textarea.focus();

  if (window.CodeMirror?.fromTextArea && window.CodeMirror.mimeModes?.["text/x-pgsql"]) {
    const codeEditor = window.CodeMirror.fromTextArea(textarea, {
      mode: "text/x-pgsql",
      lineNumbers: true,
      lineWrapping: false,
      indentUnit: 2,
      tabSize: 2,
      indentWithTabs: false,
      extraKeys: {
        Tab(instance) {
          if (instance.somethingSelected()) instance.indentSelection("add");
          else instance.replaceSelection("  ", "end", "+input");
        },
        "Cmd-Enter": () => executeSql("check"),
        "Ctrl-Enter": () => executeSql("check")
      }
    });
    codeEditor.getInputField().setAttribute("aria-label", "SQL-редактор");
    codeEditor.on("change", (instance) => saveDraft(instance.getValue()));
    state.codeEditor = codeEditor;
    setEditorValue = (sql) => codeEditor.setValue(sql);
    focusEditor = () => codeEditor.focus();
    window.requestAnimationFrame(() => codeEditor.refresh());
  } else {
    state.codeEditor = null;
    textarea.addEventListener("input", () => saveDraft(textarea.value));
    textarea.addEventListener("keydown", (event) => {
      if (event.key === "Tab") {
        event.preventDefault();
        const start = textarea.selectionStart;
        const end = textarea.selectionEnd;
        textarea.setRangeText("  ", start, end, "end");
        textarea.dispatchEvent(new Event("input"));
      }
      if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        executeSql("check");
      }
    });
  }

  document.querySelector("#run-button").addEventListener("click", () => executeSql("run"));
  document.querySelector("#check-button").addEventListener("click", () => executeSql("check"));
  document.querySelector("#hint-button").addEventListener("click", showNextHint);
  document.querySelector("#editor-reset").addEventListener("click", () => {
    setEditorValue(state.currentLesson.task.starterSql);
    focusEditor();
    showToast("Шаблон задания восстановлен");
  });

  document.querySelectorAll(".use-example").forEach((button) => {
    button.addEventListener("click", () => {
      const example = state.currentLesson.examples[Number(button.dataset.exampleIndex)];
      setEditorValue(example.sql);
      document.querySelector("#practice").scrollIntoView({ behavior: "smooth", block: "start" });
      window.setTimeout(focusEditor, 350);
    });
  });
}

function selectLessonFromLocation({ focus = false } = {}) {
  if (!state.catalog) return;
  const requested = location.hash.replace(/^#/, "");
  const fallback = state.catalog.lessons.find((lesson) => !state.completed.has(lesson.id)) ?? state.catalog.lessons[0];
  const lesson = state.catalog.lessons.find((item) => item.id === requested) ?? fallback;
  if (!requested || lesson.id !== requested) history.replaceState(null, "", `#${lesson.id}`);

  state.currentLesson = lesson;
  state.hintIndex = -1;
  elements.lessonContent.innerHTML = lessonTemplate(lesson);
  const block = currentBlock();
  elements.breadcrumb.innerHTML = `<span>Блок ${block.number}</span><b>·</b><strong>${escapeHtml(lesson.title)}</strong>`;
  document.title = `${lesson.number}. ${lesson.title} — SQL, пожалуйста`;
  renderNavigation();
  bindLessonEvents();
  closeSidebar();
  window.scrollTo({ top: 0, behavior: "auto" });
  if (focus) elements.lessonContent.focus({ preventScroll: true });
}

function setBusy(busy, mode) {
  state.busy = busy;
  const runButton = document.querySelector("#run-button");
  const checkButton = document.querySelector("#check-button");
  if (!runButton || !checkButton) return;
  runButton.disabled = busy;
  checkButton.disabled = busy;
  if (busy) {
    const button = mode === "check" ? checkButton : runButton;
    button.dataset.original = button.innerHTML;
    button.innerHTML = `<span class="button-spinner"></span>${mode === "check" ? "Проверяем" : "Выполняем"}`;
  } else {
    if (runButton.dataset.original) runButton.innerHTML = runButton.dataset.original;
    if (checkButton.dataset.original) checkButton.innerHTML = checkButton.dataset.original;
  }
}

async function executeSql(mode) {
  if (state.busy) return;
  const editor = document.querySelector("#sql-editor");
  const sql = state.codeEditor?.getValue() ?? editor?.value ?? "";
  setBusy(true, mode);
  try {
    const payload = await api(`/api/lessons/${state.currentLesson.id}/${mode}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sql })
    });
    renderResult(payload, mode);
    if (mode === "check" && payload.passed) completeCurrentLesson();
  } catch (error) {
    renderError(error);
  } finally {
    setBusy(false, mode);
  }
}

function renderResult(payload, mode) {
  const checked = mode === "check";
  const passed = checked ? payload.passed : null;
  const execution = checked ? payload.execution : payload;
  const panel = document.querySelector("#result-panel");
  if (!panel) return;

  const messageClass = passed === true ? "success" : passed === false ? "error" : "info";
  const icon = passed === true ? "✓" : passed === false ? "!" : "›";
  const title = passed === true ? "Решение принято" : passed === false ? "Почти получилось" : "Запрос выполнен";
  const message = checked
    ? payload.message
    : "Это пробный запуск. Посмотрите на результат и нажмите «Проверить решение», когда будете готовы.";

  panel.innerHTML = `
    <div class="result-message ${messageClass}">
      <span class="result-icon">${icon}</span>
      <div><strong>${title}</strong><p>${escapeHtml(message)}</p></div>
    </div>
    ${checked ? reviewHtml(payload.review, passed) : ""}
    ${executionHtml(execution)}`;
  panel.classList.add("visible");
  panel.scrollIntoView({ behavior: "smooth", block: "nearest" });
}

// Вердикт cheats уже попал в основное сообщение, поэтому здесь остаются только
// разбор замечаний и подсказка.
function reviewHtml(review, passed) {
  if (!review || review.status === "off") return "";

  if (review.status === "skipped") {
    return `<div class="result-review muted">
      <strong>Смысловая проверка запроса</strong>
      <p>${escapeHtml(review.reason)} Результат сверен только с эталонными данными.</p>
    </div>`;
  }

  const details = [...(review.issues ?? []), review.hint].filter(Boolean);
  if (review.verdict === "solves" && !details.length) return "";

  const title = passed === false
    ? "Почему решение не засчитано"
    : review.verdict === "warn"
      ? "Замечание к запросу"
      : "Разбор запроса";

  return `<div class="result-review${passed === false ? " warning" : ""}">
    <strong>${title}</strong>
    ${passed === false ? "" : `<p>${escapeHtml(review.summary)}</p>`}
    ${details.length ? `<ul>${details.map((item) => `<li>${escapeHtml(item)}</li>`).join("")}</ul>` : ""}
  </div>`;
}

function executionHtml(execution) {
  if (!execution) return "";
  const count = execution.rows?.length ?? 0;
  const meta = `
    <div class="result-meta">
      <span>${escapeHtml(execution.command || "QUERY")}</span>
      <span>${execution.rowCount ?? count} стр.</span>
      ${execution.truncated ? "<span>показаны первые 100</span>" : ""}
    </div>`;

  if (!execution.columns?.length) {
    return `${meta}<div class="command-result">Команда выполнена · затронуто строк: ${execution.rowCount ?? 0}</div>`;
  }

  return `${meta}
    <div class="table-scroll">
      <table class="result-table">
        <thead><tr>${execution.columns.map((column) => `<th scope="col">${escapeHtml(column)}</th>`).join("")}</tr></thead>
        <tbody>
          ${execution.rows.map((row) => `<tr>${row.map((value) => value === null
            ? '<td><span class="null-value">NULL</span></td>'
            : `<td>${escapeHtml(value)}</td>`).join("")}</tr>`).join("")}
        </tbody>
      </table>
    </div>`;
}

function renderError(error) {
  const panel = document.querySelector("#result-panel");
  if (!panel) return;
  const extras = [
    error.position ? `Позиция в запросе: ${error.position}.` : "",
    error.detail || "",
    error.hint || ""
  ].filter(Boolean).join(" ");
  panel.innerHTML = `
    <div class="result-message error">
      <span class="result-icon">!</span>
      <div>
        <strong>PostgreSQL просит поправить запрос</strong>
        <p>${escapeHtml(error.message)}${extras ? ` ${escapeHtml(extras)}` : ""}</p>
      </div>
    </div>`;
  panel.classList.add("visible");
  panel.scrollIntoView({ behavior: "smooth", block: "nearest" });
}

function completeCurrentLesson() {
  const lessonId = state.currentLesson.id;
  if (!state.completed.has(lessonId)) {
    state.completed.add(lessonId);
    writeStorage(STORAGE_KEYS.completed, [...state.completed]);
    scheduleSync();
    showToast(state.completed.size === state.catalog.totalLessons ? "Весь курс пройден! Вы уже говорите с базой на SQL." : "Урок пройден — прогресс сохранён");
  }
  const note = document.querySelector("#completion-note");
  if (note) {
    note.textContent = "✓ Урок пройден";
    note.classList.add("done");
  }
  renderNavigation();
  renderProgress();
}

function showNextHint() {
  const hints = state.currentLesson.task.hints;
  state.hintIndex = Math.min(state.hintIndex + 1, hints.length - 1);
  const panel = document.querySelector("#hint-panel");
  if (!panel) return;
  panel.innerHTML = `<strong>${state.hintIndex + 1}/${hints.length}</strong><span>${escapeHtml(hints[state.hintIndex])}</span>`;
  panel.classList.add("visible");
  const button = document.querySelector("#hint-button");
  if (button) button.innerHTML = state.hintIndex === hints.length - 1
    ? '<span aria-hidden="true">✦</span> Все подсказки открыты'
    : '<span aria-hidden="true">✦</span> Ещё подсказка';
}

function showToast(message) {
  window.clearTimeout(state.toastTimer);
  elements.toast.textContent = message;
  elements.toast.classList.add("visible");
  state.toastTimer = window.setTimeout(() => elements.toast.classList.remove("visible"), 2800);
}

function openSidebar() {
  document.body.classList.add("sidebar-open");
}

function closeSidebar() {
  document.body.classList.remove("sidebar-open");
}

async function checkHealth() {
  try {
    await api("/api/health");
    elements.databaseStatus.classList.remove("offline");
    elements.databaseStatus.classList.add("online");
    elements.databaseStatus.title = "Учебная база PostgreSQL готова";
  } catch {
    elements.databaseStatus.classList.remove("online");
    elements.databaseStatus.classList.add("offline");
    elements.databaseStatus.title = "PostgreSQL пока недоступен";
  }
}

function bindGlobalEvents() {
  document.querySelector("#menu-button").addEventListener("click", openSidebar);
  document.querySelector("#sidebar-close").addEventListener("click", closeSidebar);
  document.querySelector("#sidebar-scrim").addEventListener("click", closeSidebar);
  document.querySelector("#open-schema").addEventListener("click", () => {
    if (state.catalog) elements.schemaDialog.showModal();
  });
  document.querySelector("#close-schema").addEventListener("click", () => elements.schemaDialog.close());
  elements.schemaDialog.addEventListener("click", (event) => {
    const bounds = elements.schemaDialog.getBoundingClientRect();
    const inside = event.clientX >= bounds.left && event.clientX <= bounds.right && event.clientY >= bounds.top && event.clientY <= bounds.bottom;
    if (!inside) elements.schemaDialog.close();
  });
  document.querySelector("#reset-progress").addEventListener("click", async () => {
    const everywhere = state.sync.enabled ? " на всех устройствах" : "";
    if (!window.confirm(`Сбросить отметки о пройденных уроках и черновики запросов${everywhere}?`)) return;
    state.completed.clear();
    state.drafts = {};
    window.clearTimeout(state.syncTimer);
    localStorage.removeItem(STORAGE_KEYS.completed);
    localStorage.removeItem(STORAGE_KEYS.drafts);
    renderProgress();
    selectLessonFromLocation();

    // Сброс нельзя отправлять обычным слиянием: оно объединяет отметки и вернуло
    // бы всё обратно, поэтому строка на сервере удаляется целиком.
    if (state.sync.enabled) {
      try {
        await api("/api/progress", { method: "DELETE" });
      } catch {
        showToast("Локально сброшено, но сервер не ответил");
        return;
      }
    }
    showToast("Прогресс и черновики сброшены");
  });
  window.addEventListener("hashchange", () => selectLessonFromLocation({ focus: true }));
}

/**
 * Прогресс с сервера объединяется с локальным, а не заменяет его: на новом
 * устройстве подтягиваются пройденные уроки, а на старом ничего не теряется.
 * Отличия отправляются обратно, чтобы устройства сошлись за один заход.
 */
async function restoreProgress() {
  let remote;
  try {
    remote = await api("/api/progress");
  } catch {
    return;
  }

  if (!remote.enabled || !remote.identified) return;
  state.sync = { enabled: true, email: remote.email ?? "" };
  renderSyncState();

  const behind = [...state.completed].some((id) => !remote.completed?.includes(id))
    || Object.entries(state.drafts).some(([id, sql]) => sql !== remote.drafts?.[id]);

  adoptProgress(remote);
  if (behind) await pushProgress();
}

function renderSyncState() {
  const note = document.querySelector("#sync-note");
  if (!note) return;
  note.hidden = !state.sync.enabled;
  note.textContent = state.sync.email
    ? `Синхронизируется · ${state.sync.email}`
    : "Синхронизируется между устройствами";
}

async function initialise() {
  bindGlobalEvents();
  checkHealth();
  try {
    state.catalog = await api("/api/catalog");
    renderSchema();
    await restoreProgress();
    renderProgress();
    selectLessonFromLocation();
  } catch (error) {
    elements.lessonContent.innerHTML = `
      <section class="fatal-error">
        <h1>Курс пока не загрузился</h1>
        <p>${escapeHtml(error.message)} Проверьте, что приложение запущено, и попробуйте ещё раз.</p>
        <button id="retry-button">Повторить</button>
      </section>`;
    document.querySelector("#retry-button").addEventListener("click", () => location.reload());
  }
}

initialise();
