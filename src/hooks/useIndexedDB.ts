import type { BackupRecord, Memo } from "../types";

const DB_NAME = "nanoka";
const DB_VERSION = 2;
const STORE_NAME = "memos";
const BACKUP_STORE_NAME = "backup";

export function openDB(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    let blocked = false;

    req.onupgradeneeded = (e) => {
      const db = (e.target as IDBOpenDBRequest).result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        const store = db.createObjectStore(STORE_NAME, { keyPath: "id" });
        store.createIndex("updatedAt", "updatedAt");
      }
      if (!db.objectStoreNames.contains(BACKUP_STORE_NAME)) {
        db.createObjectStore(BACKUP_STORE_NAME, { keyPath: "id" });
      }
    };

    req.onblocked = () => {
      blocked = true;
      reject(
        new Error(
          "他のタブでこのアプリが開いています。他のタブを閉じてから、再読み込みしてください",
        ),
      );
    };

    req.onsuccess = (e) => {
      const db = (e.target as IDBOpenDBRequest).result;
      // エラーを返した後でも、他のタブが閉じれば接続は成立する。使い手がいないので残さない
      if (blocked) {
        db.close();
        return;
      }
      // 開いたままだと、新しい版を開いた別タブの更新を待たせ続けてしまう
      db.onversionchange = () => db.close();
      resolve(db);
    };
    req.onerror = (e) => reject((e.target as IDBOpenDBRequest).error);
  });
}

export function getAllMemos(db: IDBDatabase): Promise<Memo[]> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readonly");
    const store = tx.objectStore(STORE_NAME);
    const index = store.index("updatedAt");
    const req = index.getAll();

    req.onsuccess = (e) => {
      const memos: Memo[] = (e.target as IDBRequest<Memo[]>).result;
      resolve(memos.reverse());
    };
    req.onerror = (e) => reject((e.target as IDBRequest).error);
  });
}

export function putMemo(db: IDBDatabase, memo: Memo): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    const store = tx.objectStore(STORE_NAME);
    store.put(memo);

    tx.oncomplete = () => resolve();
    tx.onabort = (e) => reject((e.target as IDBTransaction).error);
    tx.onerror = (e) => reject((e.target as IDBTransaction).error);
  });
}

export function deleteMemo(db: IDBDatabase, id: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    const store = tx.objectStore(STORE_NAME);
    store.delete(id);

    tx.oncomplete = () => resolve();
    tx.onabort = (e) => reject((e.target as IDBTransaction).error);
    tx.onerror = (e) => reject((e.target as IDBTransaction).error);
  });
}

export type BackupState = {
  memos: Memo[];
  records: BackupRecord[];
};

/** 別々に読むと、間に入った変更でメモと記録が食い違うため、同じトランザクションで読む */
export function getBackupState(db: IDBDatabase): Promise<BackupState> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction([STORE_NAME, BACKUP_STORE_NAME], "readonly");
    const memos: IDBRequest<Memo[]> = tx.objectStore(STORE_NAME).getAll();
    const records: IDBRequest<BackupRecord[]> = tx
      .objectStore(BACKUP_STORE_NAME)
      .getAll();

    tx.oncomplete = () =>
      resolve({ memos: memos.result, records: records.result });
    tx.onabort = () => reject(tx.error);
  });
}

export function putBackupRecord(
  db: IDBDatabase,
  record: BackupRecord,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(BACKUP_STORE_NAME, "readwrite");
    tx.objectStore(BACKUP_STORE_NAME).put(record);

    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
  });
}

export function deleteBackupRecord(db: IDBDatabase, id: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(BACKUP_STORE_NAME, "readwrite");
    tx.objectStore(BACKUP_STORE_NAME).delete(id);

    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
  });
}

/** 同じ id のメモが既にあれば、手元の編集を上書きしないよう、記録も変えずに失敗する */
export function addMemoWithBackupRecord(
  db: IDBDatabase,
  memo: Memo,
  record: BackupRecord,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction([STORE_NAME, BACKUP_STORE_NAME], "readwrite");
    tx.objectStore(STORE_NAME).add(memo);
    tx.objectStore(BACKUP_STORE_NAME).put(record);

    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
  });
}
