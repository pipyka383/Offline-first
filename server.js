const express = require('express');
const fsp = require('fs').promises;
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;

const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_DIR = path.join(__dirname, 'data');
const DATA_FILE = path.join(DATA_DIR, 'tasks.json');

let tasks = [];
let writeChain = Promise.resolve();

async function loadTasks() {
  await fsp.mkdir(DATA_DIR, { recursive: true });
  try {
    const raw = await fsp.readFile(DATA_FILE, 'utf8');
    const parsed = raw.trim() ? JSON.parse(raw) : [];
    tasks = Array.isArray(parsed) ? parsed : [];
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    tasks = [];
    await persist();
  }
}

// Записи в файл выполняются строго последовательно, чтобы параллельные
// запросы не перезаписали друг друга и не повредили JSON.
function persist() {
  const snapshot = JSON.stringify(tasks, null, 2);
  writeChain = writeChain
    .catch(() => {})
    .then(() => fsp.writeFile(DATA_FILE, `${snapshot}\n`, 'utf8'));
  return writeChain;
}

function asyncHandler(handler) {
  return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
}

app.use(express.json({ limit: '1mb' }));
app.use(express.static(PUBLIC_DIR));

app.get('/api/tasks', (req, res) => {
  res.json(tasks);
});

// Идемпотентное создание: повторный POST с тем же id не создаёт дубликат,
// а возвращает уже существующую запись (200 вместо 201).
app.post(
  '/api/tasks',
  asyncHandler(async (req, res) => {
    const body = req.body || {};
    const id = typeof body.id === 'string' ? body.id.trim() : '';

    if (!id) {
      return res.status(400).json({ error: 'Поле id обязательно и должно быть строкой' });
    }

    const existing = tasks.find((task) => task.id === id);
    if (existing) {
      return res.status(200).json(existing);
    }

    if (typeof body.title !== 'string' || !body.title.trim()) {
      return res.status(400).json({ error: 'Поле title обязательно' });
    }

    const task = {
      id,
      title: body.title.trim(),
      priority: ['high', 'medium', 'low'].includes(body.priority) ? body.priority : 'medium',
      done: Boolean(body.done),
      updatedAt: typeof body.updatedAt === 'string' ? body.updatedAt : new Date().toISOString(),
    };

    tasks.push(task);
    await persist();
    res.status(201).json(task);
  })
);

app.patch(
  '/api/tasks/:id',
  asyncHandler(async (req, res) => {
    const task = tasks.find((item) => item.id === req.params.id);
    if (!task) {
      return res.status(404).json({ error: 'Задача не найдена' });
    }

    const body = req.body || {};
    if (typeof body.title === 'string' && body.title.trim()) {
      task.title = body.title.trim();
    }
    if (['high', 'medium', 'low'].includes(body.priority)) {
      task.priority = body.priority;
    }
    if (typeof body.done === 'boolean') {
      task.done = body.done;
    }
    task.updatedAt = typeof body.updatedAt === 'string' ? body.updatedAt : new Date().toISOString();

    await persist();
    res.json(task);
  })
);

// Удаление идемпотентно: повторный DELETE для уже удалённой задачи
// также возвращает 204 и не ломает повторную синхронизацию.
app.delete(
  '/api/tasks/:id',
  asyncHandler(async (req, res) => {
    const index = tasks.findIndex((item) => item.id === req.params.id);
    if (index !== -1) {
      tasks.splice(index, 1);
      await persist();
    }
    res.status(204).end();
  })
);

app.use('/api', (req, res) => {
  res.status(404).json({ error: 'Маршрут не найден' });
});

app.use((error, req, res, next) => {
  console.error(error);
  if (error.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'Некорректный JSON в теле запроса' });
  }
  res.status(500).json({ error: 'Внутренняя ошибка сервера' });
});

loadTasks()
  .then(() => {
    app.listen(PORT, () => {
      console.log(`Сервер запущен: http://localhost:${PORT}`);
    });
  })
  .catch((error) => {
    console.error('Не удалось загрузить data/tasks.json:', error);
    process.exit(1);
  });
