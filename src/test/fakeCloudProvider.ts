import { CloudConflictError, type CloudProvider } from "../lib/cloudProvider";

type Operation = keyof CloudProvider;

export class FakeCloudProvider implements CloudProvider {
  readonly files = new Map<string, { body: string; rev: string }>();
  readonly calls: { op: Operation; id?: string }[] = [];
  /** 各操作の直前に呼ばれる。投げれば失敗を、待てば処理中の割り込みを再現できる */
  before: (op: Operation, id?: string) => void | Promise<void> = () => {};
  private revCount = 0;

  /** 別の端末からの書き込みを再現する */
  seed(id: string, body: string): string {
    const rev = `rev-${++this.revCount}`;
    this.files.set(id, { body, rev });
    return rev;
  }

  async list() {
    await this.enter("list");
    return [...this.files].map(([id, { rev }]) => ({ id, rev }));
  }

  async get(id: string) {
    await this.enter("get", id);
    const file = this.files.get(id);
    if (!file) throw new CloudConflictError();
    return { ...file };
  }

  async put(id: string, body: string, expectedRev: string | null) {
    await this.enter("put", id);
    if ((this.files.get(id)?.rev ?? null) !== expectedRev) {
      throw new CloudConflictError();
    }
    return this.seed(id, body);
  }

  async delete(id: string, expectedRev: string) {
    await this.enter("delete", id);
    const file = this.files.get(id);
    if (!file) return;
    if (file.rev !== expectedRev) throw new CloudConflictError();
    this.files.delete(id);
  }

  private async enter(op: Operation, id?: string) {
    this.calls.push({ op, id });
    await this.before(op, id);
  }
}
