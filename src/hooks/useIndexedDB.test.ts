import { describe, expect, it, vi } from "vitest";
import type { Memo } from "../types";
import {
  addMemoWithBackupRecord,
  deleteMemo,
  getAllMemos,
  getBackupState,
  openDB,
  putBackupRecord,
  putMemo,
} from "./useIndexedDB";

function memo(id: string, updatedAt: number): Memo {
  return {
    id,
    title: `title-${id}`,
    content: `content-${id}`,
    createdAt: updatedAt,
    updatedAt,
  };
}

function openV1(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open("nanoka", 1);
    req.onupgradeneeded = () => {
      req.result
        .createObjectStore("memos", { keyPath: "id" })
        .createIndex("updatedAt", "updatedAt");
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

describe("v1 からの移行", () => {
  it("既存のメモを変えずに backup ストアを足す", async () => {
    const v1 = await openV1();
    const diary: Memo = {
      ...memo("b", 2),
      mode: "diary",
      entries: [{ id: "e", date: "2026-01-01", content: "x" }],
    };
    await putMemo(v1, memo("a", 1));
    await putMemo(v1, diary);
    v1.close();

    const db = await openDB();

    expect(db.version).toBe(2);
    expect(await getAllMemos(db)).toEqual([diary, memo("a", 1)]);
    expect((await getBackupState(db)).records).toEqual([]);
    db.close();
  });

  it("古いタブに待たされたらエラーにし、閉じれば開き直せる", async () => {
    const v1 = await openV1();
    await putMemo(v1, memo("a", 1));

    await expect(openDB()).rejects.toThrow("他のタブを閉じて");
    v1.close();

    const db = await openDB();
    expect(await getAllMemos(db)).toEqual([memo("a", 1)]);
    db.close();
  });

  it("エラーを返した後に成立した接続は、次の更新を妨げない", async () => {
    const v1 = await openV1();
    await expect(openDB()).rejects.toThrow();
    v1.close();

    const onblocked = vi.fn();
    await new Promise<void>((resolve, reject) => {
      const req = indexedDB.open("nanoka", 3);
      req.onblocked = onblocked;
      req.onsuccess = () => {
        req.result.close();
        resolve();
      };
      req.onerror = () => reject(req.error);
    });
    expect(onblocked).not.toHaveBeenCalled();
  });
});

describe("addMemoWithBackupRecord", () => {
  it("同じ id のメモがあれば、メモも記録も変えずに失敗する", async () => {
    const db = await openDB();
    const record = { id: "a", rev: "r1", updatedAt: null };
    await putMemo(db, memo("a", 1));
    await putBackupRecord(db, record);

    await expect(
      addMemoWithBackupRecord(db, memo("a", 2), { ...record, rev: "r2" }),
    ).rejects.toThrow();

    expect(await getBackupState(db)).toEqual({
      memos: [memo("a", 1)],
      records: [record],
    });
    db.close();
  });
});

describe("openDB", () => {
  it("新しい版が開かれたら、接続を閉じて更新を妨げない", async () => {
    await openDB();
    const onblocked = vi.fn();

    const next = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open("nanoka", 3);
      req.onblocked = onblocked;
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });

    expect(next.version).toBe(3);
    expect(onblocked).not.toHaveBeenCalled();
    next.close();
  });

  it("memos ストアと updatedAt インデックスを作る", async () => {
    const db = await openDB();

    expect(db.objectStoreNames.contains("memos")).toBe(true);
    const index = db
      .transaction("memos", "readonly")
      .objectStore("memos")
      .index("updatedAt");
    expect(index.keyPath).toBe("updatedAt");

    db.close();
  });

  it("既存 DB を再度開いてもデータが残る", async () => {
    const db = await openDB();
    await putMemo(db, memo("a", 1));
    db.close();

    const reopened = await openDB();
    expect(await getAllMemos(reopened)).toHaveLength(1);
    reopened.close();
  });
});

describe("getAllMemos", () => {
  it("updatedAt の降順で返す", async () => {
    const db = await openDB();
    await putMemo(db, memo("old", 100));
    await putMemo(db, memo("new", 300));
    await putMemo(db, memo("mid", 200));

    const memos = await getAllMemos(db);

    expect(memos.map((m) => m.id)).toEqual(["new", "mid", "old"]);
    db.close();
  });

  it("空の DB では空配列を返す", async () => {
    const db = await openDB();
    expect(await getAllMemos(db)).toEqual([]);
    db.close();
  });
});

describe("putMemo", () => {
  it("メモを保存する", async () => {
    const db = await openDB();
    await putMemo(db, memo("a", 1));

    expect(await getAllMemos(db)).toEqual([memo("a", 1)]);
    db.close();
  });

  it("同じ id は上書きする", async () => {
    const db = await openDB();
    await putMemo(db, memo("a", 1));
    await putMemo(db, { ...memo("a", 2), title: "updated" });

    const memos = await getAllMemos(db);
    expect(memos).toHaveLength(1);
    expect(memos[0].title).toBe("updated");
    db.close();
  });
});

describe("deleteMemo", () => {
  it("指定した id だけ削除する", async () => {
    const db = await openDB();
    await putMemo(db, memo("a", 1));
    await putMemo(db, memo("b", 2));

    await deleteMemo(db, "a");

    expect((await getAllMemos(db)).map((m) => m.id)).toEqual(["b"]);
    db.close();
  });

  it("存在しない id でも失敗しない", async () => {
    const db = await openDB();
    await expect(deleteMemo(db, "missing")).resolves.toBeUndefined();
    db.close();
  });
});
