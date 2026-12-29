// What a person wrote stays on this device, in the browser's own database, until the server has it: messages
// (./outbox.ts) and notes (./noteDrafts.ts). It is no safe: nothing of a private chat and no password comes here.
import { lsGet } from "./util";

/**
 * Whether something was ever kept there. (localStorage alone can't tell: a browser that crashes loses what was put
 * there in the last seconds, and the words themselves are safe.)
 */
export const wasKept = async (flag: string, name: string) =>
  !!lsGet(flag, 0) || !!(await indexedDB.databases?.().catch(() => []))?.some((d) => d.name === name);

/** A database with one kind of thing in it. What is asked runs in that order: kept and at once forgotten is gone. */
export function keptHere(name: string, store: string, keyPath: string) {
  let opened: Promise<IDBDatabase> | undefined;
  const db = () => opened ??= new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(name, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(store, { keyPath });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  }).catch((e) => { opened = undefined; throw e; });
  return async <T>(mode: IDBTransactionMode, act: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> => {
    const tx = (await db()).transaction(store, mode), req = act(tx.objectStore(store));
    return new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve(req.result);
      tx.onabort = tx.onerror = () => reject(tx.error);
    });
  };
}
