import { getOutbox, removeOp, updateOp, putTask, getTask } from './db.js';

let isSyncing = false;

export function isSyncingNow() {
  return isSyncing;
}

async function registerFailure(op, message) {
  await updateOp({
    ...op,
    retries: (op.retries || 0) + 1,
    lastAttempt: Date.now(),
    lastError: message,
  });
}

/**
 * Отправляет одну операцию на сервер.
 * Возвращает:
 *   { status: 'ok' }    — 2xx, операцию можно убрать из очереди;
 *   { status: 'retry' } — сеть/5xx, нужно остановить цикл и повторить позже;
 *   { status: 'drop' }  — 4xx, повторять бессмысленно, операция снимается.
 */
async function sendOperationToServer(op) {
  const headers = { 'Content-Type': 'application/json' };
  let response;

  try {
    if (op.type === 'CREATE') {
      response = await fetch('/api/tasks', {
        method: 'POST',
        headers,
        body: JSON.stringify(op.payload),
      });
    } else if (op.type === 'UPDATE') {
      response = await fetch(`/api/tasks/${encodeURIComponent(op.taskId)}`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify(op.payload),
      });
    } else if (op.type === 'DELETE') {
      response = await fetch(`/api/tasks/${encodeURIComponent(op.taskId)}`, {
        method: 'DELETE',
      });
    } else {
      return { status: 'drop', message: `неизвестный тип операции: ${op.type}` };
    }
  } catch (error) {
    const message = `сетевая ошибка: ${error.message}`;
    await registerFailure(op, message);
    return { status: 'retry', message };
  }

  if (response.ok) {
    return { status: 'ok' };
  }

  const message = `сервер ответил ${response.status}`;

  if (response.status >= 500 || response.status === 408 || response.status === 429) {
    await registerFailure(op, message);
    return { status: 'retry', message };
  }

  // Логическая ошибка (400/404 и т.п.) — повторять нечего.
  return { status: 'drop', message };
}

/**
 * Помечает задачу как synced, только если для неё больше нет операций
 * в очереди. Иначе более новая локальная версия была бы объявлена
 * синхронизированной раньше времени.
 */
async function markTaskSyncedIfNoNewerOps(taskId) {
  const queue = await getOutbox();
  if (queue.some((op) => op.taskId === taskId)) return;

  const task = await getTask(taskId);
  if (!task || task.syncStatus !== 'pending') return;

  task.syncStatus = 'synced';
  await putTask(task);
}

/**
 * Последовательно (FIFO) отправляет очередь Outbox.
 * При сетевой ошибке останавливается, чтобы не нарушить порядок операций.
 */
export async function syncOutbox(onProgress) {
  const stats = { skipped: false, sent: 0, failed: 0, dropped: 0, stopped: false };

  if (isSyncing) {
    return { ...stats, skipped: true, reason: 'already-running' };
  }
  if (!navigator.onLine) {
    return { ...stats, skipped: true, reason: 'offline' };
  }

  isSyncing = true;

  try {
    const queue = await getOutbox();

    for (const op of queue) {
      const result = await sendOperationToServer(op);

      if (result.status === 'retry') {
        stats.failed += 1;
        stats.stopped = true;
        if (onProgress) onProgress({ op, result, stats });
        break;
      }

      // Успех или логическая ошибка — операция больше не нужна в очереди.
      await removeOp(op.opId);

      if (result.status === 'drop') {
        stats.dropped += 1;
      } else {
        stats.sent += 1;
        await markTaskSyncedIfNoNewerOps(op.taskId);
      }

      if (onProgress) onProgress({ op, result, stats });
    }
  } finally {
    isSyncing = false;
  }

  return stats;
}
