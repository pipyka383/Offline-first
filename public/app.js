import {
  getAllTasks,
  getTask,
  putTask,
  deleteTaskLocal,
  enqueueOp,
  getOutbox,
  replaceAllSyncedTasks,
} from './db.js';
import { syncOutbox } from './sync.js';

const PRIORITY_LABELS = { high: 'Высокий', medium: 'Средний', low: 'Низкий' };
const MAX_LOG_ITEMS = 40;

const els = {
  networkStatus: document.getElementById('networkStatus'),
  queueCount: document.getElementById('queueCount'),
  syncBtn: document.getElementById('syncBtn'),
  form: document.getElementById('taskForm'),
  title: document.getElementById('taskTitle'),
  priority: document.getElementById('taskPriority'),
  list: document.getElementById('taskList'),
  empty: document.getElementById('emptyState'),
  log: document.getElementById('syncLog'),
};

let isPulling = false;
let syncInFlight = null;
let syncAgain = false;

function log(message) {
  const time = new Date().toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
  const item = document.createElement('li');
  item.className = 'log__item';

  const timeEl = document.createElement('span');
  timeEl.className = 'log__time';
  timeEl.textContent = time;

  const textEl = document.createElement('span');
  textEl.textContent = message;

  item.append(timeEl, textEl);
  els.log.prepend(item);

  while (els.log.children.length > MAX_LOG_ITEMS) {
    els.log.lastElementChild.remove();
  }
}

function guard(handler) {
  return (...args) =>
    Promise.resolve(handler(...args)).catch((error) => {
      console.error(error);
      log(`Ошибка: ${error.message}`);
    });
}

function updateNetworkStatus() {
  const online = navigator.onLine;
  els.networkStatus.textContent = online ? 'Онлайн' : 'Офлайн';
  els.networkStatus.classList.toggle('net-status--online', online);
  els.networkStatus.classList.toggle('net-status--offline', !online);
}

function render(tasks) {
  els.list.replaceChildren();

  const sorted = [...tasks].sort((a, b) =>
    String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''))
  );

  els.empty.hidden = sorted.length > 0;

  for (const task of sorted) {
    const item = document.createElement('li');
    item.className = 'task';
    item.dataset.id = task.id;
    if (task.done) item.classList.add('task--done');

    const main = document.createElement('label');
    main.className = 'task__main';

    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.className = 'task__checkbox';
    checkbox.dataset.action = 'toggle';
    checkbox.checked = Boolean(task.done);

    const title = document.createElement('span');
    title.className = 'task__title';
    title.textContent = task.title;

    main.append(checkbox, title);

    const priority = document.createElement('span');
    priority.className = `priority priority--${task.priority || 'medium'}`;
    priority.textContent = PRIORITY_LABELS[task.priority] || PRIORITY_LABELS.medium;

    const synced = task.syncStatus === 'synced';
    const badge = document.createElement('span');
    badge.className = `badge ${synced ? 'badge--synced' : 'badge--pending'}`;
    badge.textContent = synced ? 'Синхронизировано' : 'Ожидает отправки';

    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'btn btn--danger';
    remove.dataset.action = 'delete';
    remove.textContent = 'Удалить';

    item.append(main, priority, badge, remove);
    els.list.append(item);
  }
}

async function updateQueueCount() {
  const queue = await getOutbox();
  els.queueCount.textContent = String(queue.length);
}

async function refresh() {
  const [tasks, queue] = await Promise.all([getAllTasks(), getOutbox()]);
  render(tasks);
  els.queueCount.textContent = String(queue.length);
}

function describeOp(op) {
  const title = op.payload && op.payload.title;
  return title ? `«${title}»` : op.taskId.slice(0, 8);
}

async function pullFromServer() {
  if (isPulling || !navigator.onLine) return;
  isPulling = true;

  try {
    const response = await fetch('/api/tasks', { headers: { Accept: 'application/json' } });
    if (!response.ok) throw new Error(`сервер ответил ${response.status}`);

    const serverTasks = await response.json();
    if (!Array.isArray(serverTasks)) throw new Error('неожиданный формат ответа');

    await replaceAllSyncedTasks(serverTasks);
    log(`С сервера получено задач: ${serverTasks.length}`);
  } catch (error) {
    log(`Не удалось получить список с сервера: ${error.message}`);
  } finally {
    isPulling = false;
  }
}

async function syncNow() {
  if (!navigator.onLine) {
    updateNetworkStatus();
    return;
  }
  if (syncInFlight) {
    // Действие пользователя пришлось на идущую синхронизацию:
    // после её завершения проверим очередь ещё раз.
    syncAgain = true;
    return syncInFlight;
  }

  syncInFlight = (async () => {
    els.syncBtn.disabled = true;
    let networkFailed = false;

    try {
      while (navigator.onLine) {
        const stats = await syncOutbox(({ op, result }) => {
          if (result.status === 'ok') {
            log(`Отправлено ${op.type}: ${describeOp(op)}`);
          } else if (result.status === 'drop') {
            log(`${op.type} отклонена сервером: ${result.message}`);
          } else {
            log(`Ошибка сети при ${op.type}: ${result.message}. Очередь остановлена`);
          }
          updateQueueCount();
        });

        if (stats.skipped) break;

        if (stats.sent || stats.dropped || stats.failed) {
          log(`Итог: отправлено ${stats.sent}, ошибок ${stats.failed + stats.dropped}`);
        }

        if (stats.failed) {
          networkFailed = true;
          break;
        }

        const queue = await getOutbox();
        if (!queue.length) break;
      }

      if (!networkFailed && navigator.onLine) {
        await pullFromServer();
      }
    } catch (error) {
      console.error(error);
      log(`Ошибка синхронизации: ${error.message}`);
    } finally {
      els.syncBtn.disabled = false;
      await refresh();
      syncInFlight = null;

      if (syncAgain) {
        syncAgain = false;
        const pending = await getOutbox();
        if (pending.length && navigator.onLine) {
          syncNow();
        }
      }
    }
  })();

  return syncInFlight;
}

async function handleCreate(event) {
  event.preventDefault();

  const title = els.title.value.trim();
  if (!title) {
    els.title.focus();
    return;
  }

  const task = {
    id: crypto.randomUUID(),
    title,
    priority: els.priority.value,
    done: false,
    updatedAt: new Date().toISOString(),
    syncStatus: 'pending',
  };

  await putTask(task);
  await enqueueOp({
    type: 'CREATE',
    taskId: task.id,
    payload: task,
    createdAt: Date.now(),
    retries: 0,
  });

  log(`${navigator.onLine ? 'Онлайн' : 'Офлайн'}: операция CREATE добавлена в очередь — «${task.title}»`);
  els.form.reset();
  await refresh();
  await syncNow();
}

async function handleToggle(id) {
  const task = await getTask(id);
  if (!task) return;

  task.done = !task.done;
  task.updatedAt = new Date().toISOString();
  task.syncStatus = 'pending';

  await putTask(task);
  await enqueueOp({
    type: 'UPDATE',
    taskId: task.id,
    payload: task,
    createdAt: Date.now(),
    retries: 0,
  });

  log(`${navigator.onLine ? 'Онлайн' : 'Офлайн'}: операция UPDATE добавлена в очередь — «${task.title}»`);
  await refresh();
  await syncNow();
}

async function handleDelete(id) {
  const task = await getTask(id);

  await deleteTaskLocal(id);
  await enqueueOp({
    type: 'DELETE',
    taskId: id,
    payload: { id },
    createdAt: Date.now(),
    retries: 0,
  });

  log(`${navigator.onLine ? 'Онлайн' : 'Офлайн'}: операция DELETE добавлена в очередь${task ? ` — «${task.title}»` : ''}`);
  await refresh();
  await syncNow();
}

async function init() {
  updateNetworkStatus();

  els.form.addEventListener('submit', guard(handleCreate));
  els.syncBtn.addEventListener(
    'click',
    guard(async () => {
      if (!navigator.onLine) {
        updateNetworkStatus();
        log('Офлайн: синхронизация недоступна, очередь отправится при восстановлении сети');
        return;
      }
      log('Ручной запуск синхронизации');
      await syncNow();
    })
  );

  window.addEventListener(
    'online',
    guard(async () => {
      updateNetworkStatus();
      log('Сеть восстановлена: отправляю очередь');
      await syncNow();
    })
  );

  window.addEventListener('offline', () => {
    updateNetworkStatus();
    log('Офлайн: изменения сохраняются локально');
  });

  els.list.addEventListener(
    'change',
    guard(async (event) => {
      const checkbox = event.target.closest('input[data-action="toggle"]');
      if (!checkbox) return;
      const item = checkbox.closest('.task');
      if (item) await handleToggle(item.dataset.id);
    })
  );

  els.list.addEventListener(
    'click',
    guard(async (event) => {
      const button = event.target.closest('button[data-action="delete"]');
      if (!button) return;
      const item = button.closest('.task');
      if (item) await handleDelete(item.dataset.id);
    })
  );

  // Сначала показываем локальные данные — экран не пустой даже в офлайне.
  await refresh();
  log('Локальные данные загружены из IndexedDB');

  if ('serviceWorker' in navigator) {
    try {
      await navigator.serviceWorker.register('/sw.js');
    } catch (error) {
      log(`Service Worker не зарегистрирован: ${error.message}`);
    }
  }

  if (navigator.onLine) {
    await syncNow();
  } else {
    log('Офлайн-режим: работаем с данными из IndexedDB');
  }
}

init().catch((error) => {
  console.error(error);
  log(`Ошибка инициализации: ${error.message}`);
});
