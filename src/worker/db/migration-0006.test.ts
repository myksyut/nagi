import { applyD1Migrations, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

/**
 * migrations/0006_work_state.sql の確認。DB とは別の空の D1（MIGRATION_0006_TEST_DB）に 0005 まで当てて
 * いろいろなタスク（未完了・進行中・完了・削除済み）を入れてから、0006 を当てる。
 * 行は1つも消えず、未完了は todo、完了は done、Gate はなし。ほかの列（bucket・seq など）は変わらない
 */
describe("マイグレーション 0006：作業状態と Gate", () => {
  it("未完了は todo、完了は done になり、行もほかの列も変わらない。Gate は対でしか入らない", async () => {
    const raw = env.MIGRATION_0006_TEST_DB;
    const all = async (sql: string) => (await raw.prepare(sql).all()).results;

    await applyD1Migrations(raw, env.TEST_MIGRATIONS.slice(0, 6));
    expect((await all("PRAGMA table_info(tasks)")).map((row) => row.name)).not.toContain("state");

    const at = "2026-01-01T00:00:00.000Z";
    const insert = (id: string, seq: number, extra: string, values: unknown[]) =>
      raw
        .prepare(
          `INSERT INTO tasks (user_id, id, title, bucket, rank, created_at, updated_at, seq${extra}) VALUES ('owner', ?, ?, ?, ?, ?, ?, ?${", ?".repeat(values.length)})`,
        )
        .bind(id, `タスク ${seq}`, "today", `a${seq}`, at, at, seq, ...values)
        .run();
    await insert("open", 1, "", []);
    await insert("started", 2, ", started_at", [at]);
    await insert("completed", 3, ", completed_at", [at]);
    await insert("deleted-open", 4, ", deleted_at", [at]);
    await insert("deleted-completed", 5, ", completed_at, deleted_at", [at, at]);
    const before = await all(
      "SELECT id, bucket, seq, completed_at, deleted_at FROM tasks ORDER BY id",
    );

    await applyD1Migrations(raw, env.TEST_MIGRATIONS);

    expect(
      await all("SELECT id, bucket, seq, completed_at, deleted_at FROM tasks ORDER BY id"),
    ).toEqual(before);
    expect(await all("SELECT id, state, gate, gate_status FROM tasks ORDER BY seq")).toEqual([
      { id: "open", state: "todo", gate: null, gate_status: null },
      { id: "started", state: "todo", gate: null, gate_status: null },
      { id: "completed", state: "done", gate: null, gate_status: null },
      { id: "deleted-open", state: "todo", gate: null, gate_status: null },
      { id: "deleted-completed", state: "done", gate: null, gate_status: null },
    ]);

    // CHECK：Gate は対で、決まった値だけ。Ready for Review と同時に持てる
    await raw
      .prepare(
        "UPDATE tasks SET state = 'ready_for_review', gate = 'deploy', gate_status = 'pending' WHERE id = 'open'",
      )
      .run();
    await expect(
      raw.prepare("UPDATE tasks SET gate = 'deploy' WHERE id = 'started'").run(),
    ).rejects.toThrow();
    await expect(
      raw
        .prepare("UPDATE tasks SET gate = 'other', gate_status = 'pending' WHERE id = 'started'")
        .run(),
    ).rejects.toThrow();
    await expect(
      raw.prepare("UPDATE tasks SET state = 'review' WHERE id = 'started'").run(),
    ).rejects.toThrow();
  });
});
