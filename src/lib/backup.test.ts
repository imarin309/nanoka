import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  deleteMemo,
  getBackupState,
  openDB,
  putBackupRecord,
  putMemo,
} from "../hooks/useIndexedDB";
import { FakeCloudProvider } from "../test/fakeCloudProvider";
import type { Memo } from "../types";
import { runBackup } from "./backup";
import { CloudConflictError, CloudError } from "./cloudProvider";

function memo(id: string, updatedAt: number, content = `content-${id}`): Memo {
  return { id, title: `title-${id}`, content, createdAt: 1, updatedAt };
}

const EMPTY = {
  restored: [],
  conflictCopies: [],
  failures: [],
  aborted: null,
};

let db: IDBDatabase;
let cloud: FakeCloudProvider;

/** jsdom は Web Locks を実装していないため、先着順に1つずつ実行する部分だけ再現する */
function createFakeLocks() {
  let last: Promise<unknown> = Promise.resolve();
  return {
    request<T>(_name: string, task: () => Promise<T>): Promise<T> {
      const run = last.then(task);
      last = run.catch(() => {});
      return run;
    },
  };
}

function setLocks(value: unknown) {
  Object.defineProperty(navigator, "locks", { configurable: true, value });
}

beforeEach(async () => {
  setLocks(createFakeLocks());
  db = await openDB();
  cloud = new FakeCloudProvider();
});

afterEach(() => db.close());

function seedRemote(m: Memo) {
  return cloud.seed(m.id, JSON.stringify(m));
}

function remoteMemo(id: string): Memo | undefined {
  const file = cloud.files.get(id);
  return file && JSON.parse(file.body);
}

function opsExceptList() {
  return cloud.calls.filter((c) => c.op !== "list");
}

async function localMemo(id: string) {
  return (await getBackupState(db)).memos.find((m) => m.id === id);
}

async function recordOf(id: string) {
  return (await getBackupState(db)).records.find((r) => r.id === id);
}

/** 手元・記録・保存先が揃った、送信済みの状態を作る */
async function backedUp(m: Memo) {
  await putMemo(db, m);
  const rev = seedRemote(m);
  await putBackupRecord(db, { id: m.id, rev, updatedAt: m.updatedAt });
  return rev;
}

describe("手元にメモがある", () => {
  it("記録も保存先もなければ送信する", async () => {
    await putMemo(db, memo("a", 10));

    expect(await runBackup(db, cloud)).toEqual(EMPTY);

    expect(remoteMemo("a")).toEqual(memo("a", 10));
    expect(await recordOf("a")).toEqual({
      id: "a",
      rev: cloud.files.get("a")?.rev,
      updatedAt: 10,
    });
  });

  it("記録がなく保存先と内容が同じなら、記録だけ作る", async () => {
    await putMemo(db, memo("a", 10));
    const { id, title, content, createdAt } = memo("a", 10);
    const rev = cloud.seed(
      "a",
      JSON.stringify({ updatedAt: 5, createdAt, content, title, id }),
    );

    expect(await runBackup(db, cloud)).toEqual(EMPTY);

    expect(opsExceptList()).toEqual([{ op: "get", id: "a" }]);
    expect(await recordOf("a")).toEqual({ id: "a", rev, updatedAt: 10 });
  });

  it("記録がなく保存先と内容が違えば、保存先の版を別メモに残して手元の版を送る", async () => {
    await putMemo(db, memo("a", 10, "手元"));
    seedRemote(memo("a", 20, "保存先"));

    const result = await runBackup(db, cloud);

    expect(result.conflictCopies).toHaveLength(1);
    const [copy] = result.conflictCopies;
    expect(copy).toEqual({ ...memo("a", 20, "保存先"), id: copy.id });
    expect(copy.id).not.toBe("a");
    expect(await localMemo(copy.id)).toEqual(copy);
    expect(await localMemo("a")).toEqual(memo("a", 10, "手元"));
    expect(remoteMemo("a")).toEqual(memo("a", 10, "手元"));
    expect(remoteMemo(copy.id)).toEqual(copy);

    cloud.calls.length = 0;
    expect(await runBackup(db, cloud)).toEqual(EMPTY);
    expect(opsExceptList()).toEqual([]);
  });

  it("記録があるのに保存先になければ送り直す", async () => {
    await backedUp(memo("a", 10));
    cloud.files.clear();

    expect(await runBackup(db, cloud)).toEqual(EMPTY);

    expect(remoteMemo("a")).toEqual(memo("a", 10));
    expect((await recordOf("a"))?.rev).toBe(cloud.files.get("a")?.rev);
  });

  it("編集済みで rev が一致すれば送信する", async () => {
    await backedUp(memo("a", 10));
    await putMemo(db, memo("a", 20, "編集後"));

    expect(await runBackup(db, cloud)).toEqual(EMPTY);

    expect(remoteMemo("a")).toEqual(memo("a", 20, "編集後"));
    expect((await recordOf("a"))?.updatedAt).toBe(20);
  });

  it("編集済みで rev も違えば競合として両方残す", async () => {
    await backedUp(memo("a", 10));
    await putMemo(db, memo("a", 20, "手元"));
    seedRemote(memo("a", 30, "保存先"));

    const result = await runBackup(db, cloud);

    expect(result.conflictCopies.map((m) => m.content)).toEqual(["保存先"]);
    expect(remoteMemo("a")?.content).toBe("手元");
    expect((await recordOf("a"))?.updatedAt).toBe(20);
  });

  it("送信の応答だけ失われた後は、コピーを作らず記録を直す", async () => {
    await backedUp(memo("a", 10));
    await putMemo(db, memo("a", 20, "編集後"));
    const rev = seedRemote(memo("a", 20, "編集後"));

    expect(await runBackup(db, cloud)).toEqual(EMPTY);

    expect(await recordOf("a")).toEqual({ id: "a", rev, updatedAt: 20 });
    expect(opsExceptList()).toEqual([{ op: "get", id: "a" }]);
  });

  it("変更がなければ、rev が違っても何もしない", async () => {
    await backedUp(memo("same", 10));
    const oldRev = await backedUp(memo("changed", 10));
    seedRemote(memo("changed", 30, "保存先"));

    expect(await runBackup(db, cloud)).toEqual(EMPTY);

    expect(opsExceptList()).toEqual([]);
    expect(await localMemo("changed")).toEqual(memo("changed", 10));
    expect((await recordOf("changed"))?.rev).toBe(oldRev);
  });
});

describe("手元にメモがない", () => {
  it("記録があり rev が一致すれば保存先から削除する", async () => {
    await backedUp(memo("a", 10));
    await deleteMemo(db, "a");

    expect(await runBackup(db, cloud)).toEqual(EMPTY);

    expect(cloud.files.size).toBe(0);
    expect(await recordOf("a")).toBeUndefined();
  });

  it("記録があり rev が違えば、削除せず復元する", async () => {
    await backedUp(memo("a", 10));
    await deleteMemo(db, "a");
    const rev = seedRemote(memo("a", 30, "保存先"));

    expect(await runBackup(db, cloud)).toEqual({
      ...EMPTY,
      restored: [memo("a", 30, "保存先")],
    });

    expect(await localMemo("a")).toEqual(memo("a", 30, "保存先"));
    expect(await recordOf("a")).toEqual({ id: "a", rev, updatedAt: 30 });
    expect(cloud.files.has("a")).toBe(true);
  });

  it("記録がなければ保存先から復元し、次回は何もしない", async () => {
    const diary: Memo = {
      ...memo("d", 10),
      mode: "diary",
      entries: [{ id: "e", date: "2026-01-01", content: "日記" }],
    };
    const task: Memo = {
      ...memo("t", 20),
      mode: "task",
      sections: [
        {
          id: "s",
          title: "見出し",
          items: [{ id: "i", text: "やる", done: true }],
        },
      ],
    };
    seedRemote(diary);
    seedRemote(task);

    expect((await runBackup(db, cloud)).restored).toEqual([diary, task]);
    expect((await getBackupState(db)).memos).toEqual([diary, task]);

    cloud.calls.length = 0;
    expect(await runBackup(db, cloud)).toEqual(EMPTY);
    expect(opsExceptList()).toEqual([]);
  });

  it("保存先にもなければ記録だけ消す", async () => {
    await putBackupRecord(db, { id: "a", rev: "r", updatedAt: 10 });

    expect(await runBackup(db, cloud)).toEqual(EMPTY);

    expect(await recordOf("a")).toBeUndefined();
    expect(opsExceptList()).toEqual([]);
  });
});

describe("処理中の割り込みと失敗", () => {
  it("競合直後の送信に失敗しても、次回にコピーが重複しない", async () => {
    await putMemo(db, memo("a", 10, "手元"));
    const rev = seedRemote(memo("a", 20, "保存先"));
    cloud.before = (op) => {
      if (op === "put") throw new CloudError("network");
    };

    const first = await runBackup(db, cloud);

    expect(first.aborted).toBe("network");
    expect(first.conflictCopies).toHaveLength(1);
    expect(await recordOf("a")).toEqual({ id: "a", rev, updatedAt: null });

    cloud.before = () => {};
    expect(await runBackup(db, cloud)).toEqual(EMPTY);
    expect((await getBackupState(db)).memos).toHaveLength(2);
    expect(remoteMemo("a")?.content).toBe("手元");
    expect(remoteMemo(first.conflictCopies[0].id)?.content).toBe("保存先");
  });

  it("送信中の編集は次回に送る", async () => {
    await putMemo(db, memo("a", 10));
    cloud.before = async (op) => {
      if (op === "put") await putMemo(db, memo("a", 20, "送信中の編集"));
    };
    await runBackup(db, cloud);
    expect((await recordOf("a"))?.updatedAt).toBe(10);

    cloud.before = () => {};
    await runBackup(db, cloud);

    expect(remoteMemo("a")?.content).toBe("送信中の編集");
  });

  it("一覧の取得中に別タブが送ったメモを、復元で上書きしない", async () => {
    cloud.before = async (op) => {
      if (op === "list") await backedUp(memo("a", 10));
    };

    expect(await runBackup(db, cloud)).toEqual(EMPTY);
    expect(opsExceptList()).toEqual([]);
  });

  it("一覧の取得後に保存先が変わったら、上書きせず次回に競合として扱う", async () => {
    const rev = await backedUp(memo("a", 10));
    await putMemo(db, memo("a", 20, "手元"));
    cloud.before = (op) => {
      if (op === "put") seedRemote(memo("a", 30, "保存先"));
    };

    const first = await runBackup(db, cloud);

    expect(first.failures).toMatchObject([{ id: "a", reason: "conflict" }]);
    expect(remoteMemo("a")?.content).toBe("保存先");
    expect(await recordOf("a")).toEqual({ id: "a", rev, updatedAt: 10 });

    cloud.before = () => {};
    const second = await runBackup(db, cloud);
    expect(second.conflictCopies.map((m) => m.content)).toEqual(["保存先"]);
  });

  it("削除の直前に保存先が変わったら、消さずに次回復元する", async () => {
    await backedUp(memo("a", 10));
    await deleteMemo(db, "a");
    cloud.before = (op) => {
      if (op === "delete") seedRemote(memo("a", 30, "保存先"));
    };

    const first = await runBackup(db, cloud);
    expect(first.failures).toMatchObject([{ id: "a", reason: "conflict" }]);

    cloud.before = () => {};
    const second = await runBackup(db, cloud);
    expect(second.restored).toEqual([memo("a", 30, "保存先")]);
  });

  it.each([
    ["conflict", new CloudConflictError()],
    ["unknown", new Error("想定外")],
  ])("1件の失敗（%s）では、残りのメモを止めない", async (reason, error) => {
    await putMemo(db, memo("a", 10));
    await putMemo(db, memo("b", 20));
    cloud.before = (op, id) => {
      if (op === "put" && id === "a") throw error;
    };

    expect(await runBackup(db, cloud)).toEqual({
      ...EMPTY,
      failures: [{ id: "a", reason, error }],
    });
    expect(await recordOf("a")).toBeUndefined();
    expect(remoteMemo("b")).toEqual(memo("b", 20));
  });

  it.each(["auth", "quota", "network"] as const)(
    "%s のエラーでは残りを中断し、送信済みにしない",
    async (kind) => {
      await putMemo(db, memo("a", 10));
      await putMemo(db, memo("b", 20));
      cloud.before = (op) => {
        if (op === "put") throw new CloudError(kind);
      };

      const result = await runBackup(db, cloud);

      expect(result.aborted).toBe(kind);
      expect(result.failures).toMatchObject([{ id: "a", reason: kind }]);
      expect(opsExceptList()).toEqual([{ op: "put", id: "a" }]);
      expect((await getBackupState(db)).records).toEqual([]);
    },
  );

  it("一覧を取得できなければ何もせず中断する", async () => {
    await backedUp(memo("a", 10));
    await deleteMemo(db, "a");
    cloud.before = () => {
      throw new CloudError("auth");
    };

    expect(await runBackup(db, cloud)).toEqual({ ...EMPTY, aborted: "auth" });
    expect(await recordOf("a")).toBeDefined();
  });

  it("容量不足で送信できなくても、削除は先に済ませる", async () => {
    await putMemo(db, memo("a", 10));
    await backedUp(memo("z", 10));
    await deleteMemo(db, "z");
    cloud.before = (op) => {
      if (op === "put") throw new CloudError("quota");
    };

    expect((await runBackup(db, cloud)).aborted).toBe("quota");
    expect(cloud.files.has("z")).toBe(false);
  });
});

describe("複数タブの同時実行", () => {
  let otherDb: IDBDatabase;

  beforeEach(async () => {
    otherDb = await openDB();
  });

  afterEach(() => otherDb.close());

  it("同じ競合を同時に処理しても、コピーは1つで記録も巻き戻らない", async () => {
    await putMemo(db, memo("a", 10, "手元"));
    seedRemote(memo("a", 20, "保存先"));

    const results = await Promise.all([
      runBackup(db, cloud),
      runBackup(otherDb, cloud),
    ]);

    expect(results.flatMap((r) => r.conflictCopies)).toHaveLength(1);
    expect(results.flatMap((r) => r.failures)).toEqual([]);
    expect(await recordOf("a")).toEqual({
      id: "a",
      rev: cloud.files.get("a")?.rev,
      updatedAt: 10,
    });
  });

  it("一覧の取得直後に別タブが送信して削除しても、メモが復活しない", async () => {
    await putMemo(db, memo("a", 10));
    const list = cloud.list.bind(cloud);
    let otherTab: Promise<void> | undefined;
    cloud.list = async () => {
      const files = await list();
      if (!otherTab) {
        otherTab = runBackup(otherDb, cloud).then(() =>
          deleteMemo(otherDb, "a"),
        );
        // 直列化されていれば別タブはこの実行の終了を待つので、終わるまでは待てない
        await Promise.race([otherTab, new Promise((r) => setTimeout(r, 50))]);
      }
      return files;
    };

    await runBackup(db, cloud);
    await otherTab;
    const last = await runBackup(db, cloud);

    expect(last.restored).toEqual([]);
    expect(await localMemo("a")).toBeUndefined();
    expect(cloud.files.has("a")).toBe(false);
  });

  it("前の実行が例外で終わっても、次の実行は進む", async () => {
    await putMemo(db, memo("a", 10));
    cloud.before = () => {
      throw new Error("想定外");
    };
    await expect(runBackup(db, cloud)).rejects.toThrow("想定外");

    cloud.before = () => {};
    expect(await runBackup(otherDb, cloud)).toEqual(EMPTY);
  });

  it("Web Locks が使えなければ、何もせず失敗する", async () => {
    setLocks(undefined);
    await putMemo(db, memo("a", 10));

    await expect(runBackup(db, cloud)).rejects.toThrow("Web Locks");
    expect(cloud.calls).toEqual([]);
  });
});

describe("壊れたバックアップ", () => {
  const broken: [string, string][] = [
    ["JSON ではない", "{"],
    ["オブジェクトではない", "null"],
    ["必須の項目がない", JSON.stringify({ id: "a", title: "t" })],
    ["id がファイルと違う", JSON.stringify(memo("other", 1))],
    ["知らない mode", JSON.stringify({ ...memo("a", 1), mode: "future" })],
    ["entries の形が違う", JSON.stringify({ ...memo("a", 1), entries: [{}] })],
    [
      "sections の項目の形が違う",
      JSON.stringify({
        ...memo("a", 1),
        sections: [{ id: "s", title: "", items: [{ id: "i" }] }],
      }),
    ],
  ];

  it.each(broken)("%s なら取り込まず、残りは続ける", async (_, body) => {
    cloud.seed("a", body);
    seedRemote(memo("b", 10));

    const result = await runBackup(db, cloud);

    expect(result.failures).toMatchObject([{ id: "a", reason: "invalid" }]);
    expect(result.restored).toEqual([memo("b", 10)]);
    expect(await localMemo("a")).toBeUndefined();
    expect(await recordOf("a")).toBeUndefined();
    expect(cloud.files.get("a")?.body).toBe(body);
  });

  it("競合の相手が壊れていれば、上書きも記録の変更もしない", async () => {
    const rev = await backedUp(memo("a", 10));
    await putMemo(db, memo("a", 20, "手元"));
    cloud.seed("a", "{");

    const result = await runBackup(db, cloud);

    expect(result.failures).toMatchObject([{ id: "a", reason: "invalid" }]);
    expect(result.conflictCopies).toEqual([]);
    expect(cloud.files.get("a")?.body).toBe("{");
    expect(await recordOf("a")).toEqual({ id: "a", rev, updatedAt: 10 });
  });
});
