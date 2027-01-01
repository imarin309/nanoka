export type MemoMode = "normal" | "diary" | "task";

export type DiaryEntry = {
  id: string;
  /** ローカル日付の YYYY-MM-DD */
  date: string;
  content: string;
};

export type TaskItem = {
  id: string;
  text: string;
  done: boolean;
};

export type TaskSection = {
  id: string;
  title: string;
  items: TaskItem[];
};

export type Memo = {
  id: string;
  title: string;
  content: string;
  createdAt: number;
  updatedAt: number;
  // 日記モード導入前に保存されたメモは mode を持たないので、未設定は通常メモとして扱う
  mode?: MemoMode;
  entries?: DiaryEntry[];
  sections?: TaskSection[];
};

export type MemoPatch = Partial<
  Pick<Memo, "title" | "content" | "entries" | "sections">
>;

export type BackupRecord = {
  id: string;
  rev: string;
  /** 最後に送信したメモの updatedAt。未送信の変更があるときは null */
  updatedAt: number | null;
};
