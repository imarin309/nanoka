import {
  addMemoWithBackupRecord,
  deleteBackupRecord,
  getBackupState,
  putBackupRecord,
} from "../hooks/useIndexedDB";
import type { BackupRecord, DiaryEntry, Memo, TaskSection } from "../types";
import {
  CloudConflictError,
  CloudError,
  type CloudErrorKind,
  type CloudProvider,
} from "./cloudProvider";
import { generateId } from "./id";

const LOCK_NAME = "nanoka-backup";

export type BackupFailure = {
  id: string;
  reason: CloudErrorKind | "conflict" | "invalid" | "unknown";
  error: unknown;
};

export type BackupResult = {
  restored: Memo[];
  conflictCopies: Memo[];
  failures: BackupFailure[];
  /** 途中で打ち切った理由。最後まで処理したときは null */
  aborted: CloudErrorKind | null;
};

class InvalidBackupError extends Error {
  override name = "InvalidBackupError";
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isArrayOf(value: unknown, isItem: (item: unknown) => boolean) {
  return Array.isArray(value) && value.every(isItem);
}

function isEntry(value: unknown): value is DiaryEntry {
  return (
    isObject(value) &&
    typeof value.id === "string" &&
    typeof value.date === "string" &&
    typeof value.content === "string"
  );
}

function isSection(value: unknown): value is TaskSection {
  return (
    isObject(value) &&
    typeof value.id === "string" &&
    typeof value.title === "string" &&
    isArrayOf(
      value.items,
      (item) =>
        isObject(item) &&
        typeof item.id === "string" &&
        typeof item.text === "string" &&
        typeof item.done === "boolean",
    )
  );
}

function isMemo(value: unknown): value is Memo {
  return (
    isObject(value) &&
    typeof value.id === "string" &&
    typeof value.title === "string" &&
    typeof value.content === "string" &&
    Number.isFinite(value.createdAt) &&
    Number.isFinite(value.updatedAt) &&
    (value.mode === undefined ||
      value.mode === "normal" ||
      value.mode === "diary" ||
      value.mode === "task") &&
    (value.entries === undefined || isArrayOf(value.entries, isEntry)) &&
    (value.sections === undefined || isArrayOf(value.sections, isSection))
  );
}

function parseMemo(id: string, body: string): Memo {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch (cause) {
    throw new InvalidBackupError("JSON として読めません", { cause });
  }
  if (!isMemo(value) || value.id !== id) {
    throw new InvalidBackupError("メモの形式ではありません");
  }
  return value;
}

/** キーの並びは保存した経路によって変わるため、揃えてから比べる */
function contentKey(memo: Memo): string {
  return JSON.stringify({ ...memo, updatedAt: undefined }, (_, value) =>
    isObject(value) && !Array.isArray(value)
      ? Object.fromEntries(
          Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)),
        )
      : value,
  );
}

function failureReason(error: unknown): BackupFailure["reason"] {
  if (error instanceof CloudError) return error.kind;
  if (error instanceof CloudConflictError) return "conflict";
  if (error instanceof InvalidBackupError) return "invalid";
  return "unknown";
}

/**
 * 複数のタブで同時に動くと、互いの途中の状態を読んで、
 * 競合コピーの重複や削除したメモの復活が起きるため、1つずつ実行する
 */
export async function runBackup(
  db: IDBDatabase,
  provider: CloudProvider,
): Promise<BackupResult> {
  // HTTPS か localhost 以外では使えない。ロックなしで動かすとメモを壊しうるので、実行しない
  if (!navigator.locks) {
    throw new Error("Web Locks が使えないため、バックアップできません");
  }
  return navigator.locks.request(LOCK_NAME, () => runExclusively(db, provider));
}

async function runExclusively(
  db: IDBDatabase,
  provider: CloudProvider,
): Promise<BackupResult> {
  const result: BackupResult = {
    restored: [],
    conflictCopies: [],
    failures: [],
    aborted: null,
  };

  async function fetchMemo(id: string) {
    const { body, rev } = await provider.get(id);
    return { memo: parseMemo(id, body), rev };
  }

  async function send(memo: Memo, expectedRev: string | null) {
    const rev = await provider.put(memo.id, JSON.stringify(memo), expectedRev);
    await putBackupRecord(db, { id: memo.id, rev, updatedAt: memo.updatedAt });
  }

  async function restore(id: string) {
    const { memo, rev } = await fetchMemo(id);
    await addMemoWithBackupRecord(db, memo, {
      id,
      rev,
      updatedAt: memo.updatedAt,
    });
    result.restored.push(memo);
  }

  async function reconcile(memo: Memo) {
    const remote = await fetchMemo(memo.id);
    // 前回の送信が、成功したのに応答だけ届かなかった場合もここに来る
    if (contentKey(remote.memo) === contentKey(memo)) {
      await putBackupRecord(db, {
        id: memo.id,
        rev: remote.rev,
        updatedAt: memo.updatedAt,
      });
      return;
    }
    const copy: Memo = { ...remote.memo, id: generateId() };
    // この後の送信に失敗しても次回は rev が一致し、コピーが重複しない
    await addMemoWithBackupRecord(db, copy, {
      id: memo.id,
      rev: remote.rev,
      updatedAt: null,
    });
    result.conflictCopies.push(copy);
    await send(memo, remote.rev);
  }

  async function syncMissingMemo(
    id: string,
    record: BackupRecord | undefined,
    remoteRev: string | undefined,
  ) {
    if (remoteRev === undefined) {
      await deleteBackupRecord(db, id);
    } else if (record?.rev === remoteRev) {
      await provider.delete(id, remoteRev);
      await deleteBackupRecord(db, id);
    } else {
      await restore(id);
    }
  }

  async function syncMemo(
    memo: Memo,
    record: BackupRecord | undefined,
    remoteRev: string | undefined,
  ) {
    if (remoteRev === undefined) {
      await send(memo, null);
    } else if (!record) {
      await reconcile(memo);
    } else if (record.updatedAt !== memo.updatedAt) {
      if (record.rev === remoteRev) await send(memo, remoteRev);
      else await reconcile(memo);
    }
  }

  /** 続けても同じ理由で失敗するエラーなら false を返す */
  async function attempt(id: string, task: () => Promise<void>) {
    try {
      await task();
    } catch (error) {
      result.failures.push({ id, reason: failureReason(error), error });
      if (error instanceof CloudError) {
        result.aborted = error.kind;
        return false;
      }
    }
    return true;
  }

  let remoteRevs: Map<string, string>;
  try {
    const files = await provider.list();
    remoteRevs = new Map(files.map(({ id, rev }) => [id, rev]));
  } catch (error) {
    if (!(error instanceof CloudError)) throw error;
    result.aborted = error.kind;
    return result;
  }

  // 一覧より先に読むと、その間に別タブが送ったメモを「手元にない」と誤判定する
  const state = await getBackupState(db);
  const records = new Map(state.records.map((r) => [r.id, r]));
  const memoIds = new Set(state.memos.map((m) => m.id));
  const missingIds = [
    ...new Set([...records.keys(), ...remoteRevs.keys()]),
  ].filter((id) => !memoIds.has(id));

  // 送信を先にすると、容量不足で打ち切られて削除に進めず、空きが増えない
  for (const id of missingIds) {
    const ok = await attempt(id, () =>
      syncMissingMemo(id, records.get(id), remoteRevs.get(id)),
    );
    if (!ok) return result;
  }
  for (const memo of state.memos) {
    const ok = await attempt(memo.id, () =>
      syncMemo(memo, records.get(memo.id), remoteRevs.get(memo.id)),
    );
    if (!ok) return result;
  }
  for (const copy of result.conflictCopies) {
    if (!(await attempt(copy.id, () => send(copy, null)))) return result;
  }
  return result;
}
