export type CloudFile = { id: string; rev: string };

export interface CloudProvider {
  list(): Promise<CloudFile[]>;
  /** ファイルがなければ CloudConflictError（一覧の取得後に消されたとみなす） */
  get(id: string): Promise<{ body: string; rev: string }>;
  /**
   * 保存先の rev が expectedRev と違えば CloudConflictError。
   * null は「まだ存在しないこと」を条件にする
   */
  put(id: string, body: string, expectedRev: string | null): Promise<string>;
  /** 既に存在しなければ成功扱い。rev が違えば CloudConflictError */
  delete(id: string, expectedRev: string): Promise<void>;
}

export class CloudConflictError extends Error {
  override name = "CloudConflictError";
}

export type CloudErrorKind = "auth" | "quota" | "network";

export class CloudError extends Error {
  override name = "CloudError";
  readonly kind: CloudErrorKind;

  constructor(kind: CloudErrorKind, message: string = kind) {
    super(message);
    this.kind = kind;
  }
}
