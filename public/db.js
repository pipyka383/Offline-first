const DB_NAME = 'offline-tracker-db';
const DB_VERSION = 1;

let dbPromise = null;

export function openDB() {
  if (dbPromise) return dbPromise;

  dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains('tasks')) {
        db.createObjectStore('tasks', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('outbox')) {
        db.createObjectStore('outbox', { keyPath: 'opId', autoIncrement: true });
      }
    };

    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => db.close();
      resolve(db);
    };
    request.onerror = () => reject(request.error);
  });

  dbPromise.catch(() => {
    dbPromise = null;
  });

  return dbPromise;
}

// Хелпер для выполнения одной операции в транзакции.
// Важно: внутри action нельзя делать await fetch — транзакция закроется.
export async function runStore(storeName, mode, action) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, mode);
    const store = tx.objectStore(storeName);
    const req = action(store);

    let result;
    req.onsuccess = () => {
      result = req.result;
    };
    tx.oncomplete = () => resolve(result);
    tx.onerror = () => reject(tx.error || req.error);
    tx.onabort = () => reject(tx.error || req.error);
  });
}

/* ------------------------------ tasks ------------------------------ */

export function getAllTasks() {
  return runStore('tasks', 'readonly', (store) => store.getAll());
}

export function getTask(id) {
  return runStore('tasks', 'readonly', (store) => store.get(id));
}

export function putTask(task) {
  return runStore('tasks', 'readwrite', (store) => store.put(task));
}

export function deleteTaskLocal(id) {
  return runStore('tasks', 'readwrite', (store) => store.delete(id));
}

/**
 * Заменяет локальный список задач данными сервера, но сохраняет записи
 * со статусом pending: их ещё не отправили, терять их нельзя.
 */
export async function replaceAllSyncedTasks(serverTasks) {
  const db = await openDB();

  return new Promise((resolve, reject) => {
    const tx = db.transaction('tasks', 'readwrite');
    const store = tx.objectStore('tasks');
    const request = store.getAll();

    request.onsuccess = () => {
      const localTasks = request.result || [];
      const merged = new Map();

      for (const task of serverTasks) {
        merged.set(task.id, { ...task, syncStatus: 'synced' });
      }
      for (const task of localTasks) {
        if (task.syncStatus === 'pending') {
          merged.set(task.id, task);
        }
      }

      store.clear();
      for (const task of merged.values()) {
        store.put(task);
      }
    };

    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || request.error);
    tx.onabort = () => reject(tx.error || request.error);
  });
}

/* ------------------------------ outbox ----------------------------- */

export function enqueueOp(op) {
  return runStore('outbox', 'readwrite', (store) => store.add(op));
}

// getAll по autoIncrement-ключу возвращает операции в порядке добавления (FIFO).
export function getOutbox() {
  return runStore('outbox', 'readonly', (store) => store.getAll());
}

export function removeOp(opId) {
  return runStore('outbox', 'readwrite', (store) => store.delete(opId));
}

export function updateOp(op) {
  return runStore('outbox', 'readwrite', (store) => store.put(op));
}
