import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { API_VERSION_HEADER } from "../../shared/api";
import { getDb } from "../db/client";
import {
  apiApp,
  asTaskRow,
  at,
  errorBody,
  mutateBody,
  mutationBatch,
  resetSyncTables,
  taskInput,
} from "../test/sync-app";

const db = getDb(env.DB);

beforeEach(async () => {
  await resetSyncTables(db);
});

const DONE_AT = "2026-12-17T01:00:00.000Z";

/** 1つのまとまりを送り、確定したタスクの行（最後の1行）を返す */
async function mutateOk(
  post: ReturnType<typeof apiApp>["post"],
  mutations: unknown[],
  headers = {},
) {
  const res = await post("/api/mutate", mutationBatch(mutations), headers);
  expect(res.status).toBe(200);
  const { rows } = await mutateBody(res);
  return asTaskRow(at(rows, rows.length - 1));
}

describe("作業状態と Gate（API の版 4）", () => {
  it("作成は既定で todo・Gate なし。状態と Gate を置き換えられ、Ready for Review と Gate を同時に持てる", async () => {
    const { post } = apiApp();
    const task = taskInput();
    const created = await mutateOk(post, [{ type: "task.create", task }]);
    expect(created).toMatchObject({ state: "todo", gate: null, gateStatus: null });

    const working = await mutateOk(post, [
      { type: "task.update", id: task.id, changes: { state: "working" } },
    ]);
    expect(working.state).toBe("working");

    const review = await mutateOk(post, [
      {
        type: "task.update",
        id: task.id,
        changes: { state: "ready_for_review", gate: "deploy", gateStatus: "pending" },
      },
    ]);
    expect(review).toMatchObject({
      state: "ready_for_review",
      gate: "deploy",
      gateStatus: "pending",
      completedAt: null,
    });

    const approved = await mutateOk(post, [
      { type: "task.update", id: task.id, changes: { gateStatus: "approved" } },
    ]);
    expect(approved).toMatchObject({
      state: "ready_for_review",
      gate: "deploy",
      gateStatus: "approved",
    });

    const cleared = await mutateOk(post, [
      {
        type: "task.update",
        id: task.id,
        changes: { state: "blocked", gate: null, gateStatus: null },
      },
    ]);
    expect(cleared).toMatchObject({ state: "blocked", gate: null, gateStatus: null });
  });

  it("done は completedAt と同時に置く。片方だけなら state_mismatch。Gate の片方だけなら gate_mismatch", async () => {
    const { post } = apiApp();
    const task = taskInput();
    await mutateOk(post, [{ type: "task.create", task }]);

    const lonelyDone = await post(
      "/api/mutate",
      mutationBatch([{ type: "task.update", id: task.id, changes: { state: "done" } }]),
    );
    expect(lonelyDone.status).toBe(400);
    expect((await errorBody(lonelyDone)).reason).toBe("state_mismatch");

    const lonelyGate = await post(
      "/api/mutate",
      mutationBatch([{ type: "task.update", id: task.id, changes: { gate: "external_send" } }]),
    );
    expect(lonelyGate.status).toBe(400);
    expect((await errorBody(lonelyGate)).reason).toBe("gate_mismatch");

    const createDone = await post(
      "/api/mutate",
      mutationBatch([{ type: "task.create", task: taskInput({ state: "done" }) }]),
    );
    expect((await errorBody(createDone)).reason).toBe("state_mismatch");

    const done = await mutateOk(post, [
      { type: "task.update", id: task.id, changes: { state: "done", completedAt: DONE_AT } },
    ]);
    expect(done).toMatchObject({ state: "done", completedAt: DONE_AT });
    const reopened = await mutateOk(post, [
      { type: "task.update", id: task.id, changes: { state: "todo", completedAt: null } },
    ]);
    expect(reopened).toMatchObject({ state: "todo", completedAt: null });
  });

  it("版 3 の nagi が completedAt だけを送ると、state をそろえる（完了は done、取り消しは todo。Working は保つ）", async () => {
    const { post } = apiApp();
    const v3 = { [API_VERSION_HEADER]: "3" };
    const task = taskInput();
    await mutateOk(post, [{ type: "task.create", task }], v3);
    const done = await mutateOk(
      post,
      [{ type: "task.update", id: task.id, changes: { completedAt: DONE_AT } }],
      v3,
    );
    expect(done.state).toBe("done");
    const undone = await mutateOk(
      post,
      [{ type: "task.update", id: task.id, changes: { completedAt: null } }],
      v3,
    );
    expect(undone.state).toBe("todo");
  });
});
