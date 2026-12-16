import { and, count, eq, inArray, isNull, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import type { InvalidRequestReason } from "../../shared/api";
import {
  isOpenTask,
  isScheduleConsistent,
  isStartConsistent,
  type Project,
  type SyncRow,
  sameChecklist,
  type Task,
} from "../../shared/model";
import type { ParsedMutationBatch, ProjectChanges, TaskChanges } from "../../shared/mutations";
import { isGateConsistent, isStateConsistent } from "../../shared/work-state";
import type { Db } from "../db/client";
import { appliedMutations, meta, projects, tasks } from "../db/schema";
import { metaRow } from "./meta";
import { chunk, projectColumns, readRowsByIds, taskColumns, toSyncRows } from "./rows";
import { advanceSeq, seqFor } from "./seq";

/** 利用者ごとの行の上限。論理削除した行も数える（30 日で物理削除される） */
export const MAX_TASKS_PER_USER = 20000;
export const MAX_PROJECTS_PER_USER = 500;

export type MutateOutcome =
  | { ok: true; rows: SyncRow[]; duplicate: boolean }
  | { ok: false; reason: InvalidRequestReason; mutationIndex: number };

/** 検証に使うタスクの項目 */
type TaskFacts = Pick<
  Task,
  | "bucket"
  | "scheduledOn"
  | "projectId"
  | "checklist"
  | "completedAt"
  | "startedAt"
  | "deletedAt"
  | "state"
  | "gate"
  | "gateStatus"
>;

/**
 * completedAt だけを変える操作（API の版 3 の nagi の完了・完了の取り消し）に、そろう state を足す。
 * state を送ってくる操作はそのまま（そろっていなければ、あとの検証で state_mismatch）
 */
function withConsistentState(current: TaskFacts, changes: TaskChanges): TaskChanges {
  if (changes.completedAt === undefined || changes.state !== undefined) return changes;
  if (changes.completedAt !== null) return { ...changes, state: "done" };
  return current.state === "done" ? { ...changes, state: "todo" } : changes;
}
type ProjectFacts = { archivedAt: string | null; deletedAt: string | null };

type NewTask = Omit<typeof tasks.$inferInsert, "userId" | "createdAt" | "updatedAt" | "seq">;
type NewProject = Omit<typeof projects.$inferInsert, "userId" | "createdAt" | "updatedAt" | "seq">;

/**
 * 1つの行への書き込み。同じまとまりで同じ行に何度か操作したときは1つにまとめる
 * （作成のあとの更新は作成に、更新のあとの更新は変える項目に重ねる）
 */
type PendingWrite =
  | { kind: "task"; id: string; create: NewTask | null; changes: TaskChanges }
  | { kind: "project"; id: string; create: NewProject | null; changes: ProjectChanges };

/** current の項目のうち、changes で送られてきたものだけを差し替える */
function overlay<T extends object>(current: T, changes: Partial<T>): T {
  const next = { ...current };
  for (const key of Object.keys(current) as (keyof T)[]) {
    const value = changes[key];
    if (value !== undefined) next[key] = value as T[keyof T];
  }
  return next;
}

class Rejection extends Error {
  constructor(
    readonly reason: InvalidRequestReason,
    readonly mutationIndex: number,
  ) {
    super(reason);
  }
}

/** 操作の対象になった行の ID（作成と更新の対象） */
function targetIds(batch: ParsedMutationBatch) {
  const taskIds = new Set<string>();
  const projectIds = new Set<string>();
  for (const mutation of batch.mutations) {
    switch (mutation.type) {
      case "task.create":
        taskIds.add(mutation.task.id);
        break;
      case "task.update":
        taskIds.add(mutation.id);
        break;
      case "project.create":
        projectIds.add(mutation.project.id);
        break;
      case "project.update":
        projectIds.add(mutation.id);
        break;
    }
  }
  return { taskIds: [...taskIds], projectIds: [...projectIds] };
}

async function isApplied(db: Db, userId: string, batchId: string): Promise<boolean> {
  const row = await db
    .select({ id: appliedMutations.id })
    .from(appliedMutations)
    .where(and(eq(appliedMutations.userId, userId), eq(appliedMutations.id, batchId)))
    .get();
  return row !== undefined;
}

/**
 * 検証に要る、利用者の今の行を読む。まとまりの書き込みより前に読む（1人の利用者が使う画面は
 * 少ないので、読んでから書くまでのあいだの変更は割り切る）。ほかの利用者の行は、ID が同じでも読まない
 * - 操作の対象のタスクとプロジェクト、タスクに付けるプロジェクト
 * - アーカイブするプロジェクトの、未完了・未削除のタスク
 * チェックリストは、読んだときの文字列（D1 に入っているそのまま）も返す（バッチの中の守りで比べる）
 */
async function loadFacts(db: Db, userId: string, batch: ParsedMutationBatch) {
  const { taskIds, projectIds } = targetIds(batch);
  const referencedProjectIds = new Set(projectIds);
  const archivingProjectIds: string[] = [];
  for (const mutation of batch.mutations) {
    if (mutation.type === "task.create" && mutation.task.projectId) {
      referencedProjectIds.add(mutation.task.projectId);
    }
    if (mutation.type === "task.update" && mutation.changes.projectId) {
      referencedProjectIds.add(mutation.changes.projectId);
    }
    if (mutation.type === "project.update" && mutation.changes.archivedAt) {
      archivingProjectIds.push(mutation.id);
    }
  }

  const factColumns = {
    id: tasks.id,
    bucket: tasks.bucket,
    scheduledOn: tasks.scheduledOn,
    projectId: tasks.projectId,
    // JSON に読み替えずに、入っている文字列のまま読む
    checklistText: sql<string>`${tasks.checklist}`,
    completedAt: tasks.completedAt,
    startedAt: tasks.startedAt,
    deletedAt: tasks.deletedAt,
    state: tasks.state,
    gate: tasks.gate,
    gateStatus: tasks.gateStatus,
  };
  const createsTask = batch.mutations.some((mutation) => mutation.type === "task.create");
  const createsProject = batch.mutations.some((mutation) => mutation.type === "project.create");
  const [targetTasks, openTasks, projectRows, taskCount, projectCount] = await Promise.all([
    Promise.all(
      chunk(taskIds).map((ids) =>
        db
          .select(factColumns)
          .from(tasks)
          .where(and(eq(tasks.userId, userId), inArray(tasks.id, ids))),
      ),
    ),
    Promise.all(
      chunk(archivingProjectIds).map((ids) =>
        db
          .select(factColumns)
          .from(tasks)
          .where(
            and(
              eq(tasks.userId, userId),
              inArray(tasks.projectId, ids),
              isNull(tasks.completedAt),
              isNull(tasks.deletedAt),
            ),
          ),
      ),
    ),
    Promise.all(
      chunk([...referencedProjectIds]).map((ids) =>
        db
          .select({
            id: projects.id,
            archivedAt: projects.archivedAt,
            deletedAt: projects.deletedAt,
          })
          .from(projects)
          .where(and(eq(projects.userId, userId), inArray(projects.id, ids))),
      ),
    ),
    createsTask ? countRows(db, tasks, userId) : 0,
    createsProject ? countRows(db, projects, userId) : 0,
  ]);

  const taskFacts = new Map<string, TaskFacts>();
  const checklistTexts = new Map<string, string>();
  for (const { id, checklistText, ...facts } of [...targetTasks.flat(), ...openTasks.flat()]) {
    taskFacts.set(id, { ...facts, checklist: JSON.parse(checklistText) });
    checklistTexts.set(id, checklistText);
  }
  const projectFacts = new Map<string, ProjectFacts>();
  for (const { id, ...facts } of projectRows.flat()) projectFacts.set(id, facts);
  return { taskFacts, projectFacts, checklistTexts, taskCount, projectCount };
}

async function countRows(db: Db, table: typeof tasks | typeof projects, userId: string) {
  const row = await db.select({ n: count() }).from(table).where(eq(table.userId, userId)).get();
  return row?.n ?? 0;
}

/**
 * 作る行を足すと上限を超えるとき、最初の作成の位置を返す（超えなければ null）。
 * すでにある ID の作成は、作成にならない（task_exists で別に断る）ので数えない
 */
function quotaViolation(
  batch: ParsedMutationBatch,
  taskFacts: Map<string, TaskFacts>,
  projectFacts: Map<string, ProjectFacts>,
  counts: { taskCount: number; projectCount: number },
): number | null {
  const newTasks: number[] = [];
  const newProjects: number[] = [];
  batch.mutations.forEach((mutation, index) => {
    if (mutation.type === "task.create" && !taskFacts.has(mutation.task.id)) {
      newTasks.push(index);
    } else if (mutation.type === "project.create" && !projectFacts.has(mutation.project.id)) {
      newProjects.push(index);
    }
  });
  const over = [
    counts.taskCount + newTasks.length > MAX_TASKS_PER_USER ? newTasks[0] : undefined,
    counts.projectCount + newProjects.length > MAX_PROJECTS_PER_USER ? newProjects[0] : undefined,
  ].filter((index) => index !== undefined);
  return over.length === 0 ? null : Math.min(...over);
}

/**
 * まとまりの操作を順に、読んだ行に重ねながら検証し、行ごとの書き込みにまとめる。
 * 検証に落ちたら Rejection を投げる（何も書かない）。
 * checklistChecked は、変える前の配列（baseChecklist）と比べたタスク（バッチの中の守りの対象）
 */
function planWrites(
  batch: ParsedMutationBatch,
  taskFacts: Map<string, TaskFacts>,
  projectFacts: Map<string, ProjectFacts>,
): { writes: PendingWrite[]; checklistChecked: Set<string> } {
  const writes = new Map<string, PendingWrite>();
  const checklistChecked = new Set<string>();

  /** アーカイブ済み・削除済みでない、あるプロジェクトだけを付けられる */
  const assertAttachable = (projectId: string, index: number) => {
    const project = projectFacts.get(projectId);
    if (!project) throw new Rejection("project_not_found", index);
    if (project.deletedAt !== null) throw new Rejection("project_deleted", index);
    if (project.archivedAt !== null) throw new Rejection("project_archived", index);
  };

  batch.mutations.forEach((mutation, index) => {
    switch (mutation.type) {
      case "task.create": {
        const { task } = mutation;
        if (taskFacts.has(task.id)) throw new Rejection("task_exists", index);
        const facts: TaskFacts = {
          bucket: task.bucket,
          scheduledOn: task.scheduledOn,
          projectId: task.projectId,
          checklist: task.checklist,
          completedAt: null,
          startedAt: null,
          deletedAt: null,
          state: task.state ?? "todo",
          gate: task.gate,
          gateStatus: task.gateStatus,
        };
        if (!isScheduleConsistent(facts)) throw new Rejection("schedule_mismatch", index);
        if (!isStateConsistent(facts)) throw new Rejection("state_mismatch", index);
        if (!isGateConsistent(facts)) throw new Rejection("gate_mismatch", index);
        if (task.projectId !== null) assertAttachable(task.projectId, index);
        taskFacts.set(task.id, facts);
        writes.set(`task:${task.id}`, {
          kind: "task",
          id: task.id,
          create: { ...task, state: facts.state },
          changes: {},
        });
        break;
      }
      case "task.update": {
        const { id, baseChecklist } = mutation;
        const current = taskFacts.get(id);
        if (!current) throw new Rejection("task_not_found", index);
        // チェックリストは配列をまるごと置き換えるので、ほかの画面が先に変えていたら断る（黙って消さない）
        if (baseChecklist !== undefined) {
          if (!sameChecklist(current.checklist, baseChecklist)) {
            throw new Rejection("checklist_conflict", index);
          }
          checklistChecked.add(id);
        }
        const changes = withConsistentState(current, mutation.changes);
        const next = overlay(current, changes);
        if (!isScheduleConsistent(next)) throw new Rejection("schedule_mismatch", index);
        // 作業状態と Gate（D1 の CHECK 制約 tasks_gate_pair_check と二重に守る）
        if (!isStateConsistent(next)) throw new Rejection("state_mismatch", index);
        if (!isGateConsistent(next)) throw new Rejection("gate_mismatch", index);
        // 進行中のタスクは必ず今日にある（D1 の CHECK 制約 tasks_started_at_check と二重に守る）
        if (!isStartConsistent(next)) throw new Rejection("started_outside_today", index);
        if (next.projectId !== null && next.projectId !== current.projectId) {
          assertAttachable(next.projectId, index);
        }
        taskFacts.set(id, next);
        const pending = writes.get(`task:${id}`);
        if (pending?.kind === "task") {
          if (pending.create) Object.assign(pending.create, changes);
          else Object.assign(pending.changes, changes);
        } else {
          writes.set(`task:${id}`, { kind: "task", id, create: null, changes: { ...changes } });
        }
        break;
      }
      case "project.create": {
        const { project } = mutation;
        if (projectFacts.has(project.id)) throw new Rejection("project_exists", index);
        projectFacts.set(project.id, { archivedAt: null, deletedAt: null });
        writes.set(`project:${project.id}`, {
          kind: "project",
          id: project.id,
          create: { ...project },
          changes: {},
        });
        break;
      }
      case "project.update": {
        const { id, changes } = mutation;
        const current = projectFacts.get(id);
        if (!current) throw new Rejection("project_not_found", index);
        // アーカイブするプロジェクトに、未完了のタスクが残っていてはいけない（このまとまりでの変更も含めて）
        if (changes.archivedAt) {
          for (const task of taskFacts.values()) {
            if (task.projectId === id && isOpenTask(task)) {
              throw new Rejection("project_has_open_tasks", index);
            }
          }
        }
        projectFacts.set(id, overlay(current, changes));
        const pending = writes.get(`project:${id}`);
        if (pending?.kind === "project") {
          if (pending.create) Object.assign(pending.create, changes);
          else Object.assign(pending.changes, changes);
        } else {
          writes.set(`project:${id}`, {
            kind: "project",
            id,
            create: null,
            changes: { ...changes },
          });
        }
        break;
      }
    }
  });
  return { writes: [...writes.values()], checklistChecked };
}

/** 読んだときのチェックリストがバッチの時点でも同じであること（守り） */
type ChecklistGuard = { id: string; text: string };

/** 今の行を読んで検証し、行ごとの書き込みにまとめる */
async function plan(
  db: Db,
  userId: string,
  batch: ParsedMutationBatch,
): Promise<
  | { ok: true; writes: PendingWrite[]; checklistGuards: ChecklistGuard[] }
  | Extract<MutateOutcome, { ok: false }>
> {
  const { taskFacts, projectFacts, checklistTexts, ...counts } = await loadFacts(db, userId, batch);
  const overQuota = quotaViolation(batch, taskFacts, projectFacts, counts);
  if (overQuota !== null) return { ok: false, reason: "quota_exceeded", mutationIndex: overQuota };
  try {
    const { writes, checklistChecked } = planWrites(batch, taskFacts, projectFacts);
    const checklistGuards = [...checklistChecked].flatMap((id) => {
      const text = checklistTexts.get(id);
      // 同じまとまりで作ったタスクは、読んだ行がないので守らなくてよい
      return text === undefined ? [] : [{ id, text }];
    });
    return { ok: true, writes, checklistGuards };
  } catch (error) {
    if (error instanceof Rejection) {
      return { ok: false, reason: error.reason, mutationIndex: error.mutationIndex };
    }
    throw error;
  }
}

/**
 * 既存の行を更新する前提（行がまだあること）を、バッチの中で確かめる文。
 * 検証のあとで行が物理削除されていると、UPDATE は 0 行でも失敗しないので、
 * 行が足りないときだけ、利用者の meta.seq の value（NOT NULL）に NULL を入れようとして、バッチ全体を失敗させる。
 * 1つの文のバインド変数は 100 までなので、ID は 90 件ずつに分けて数える
 */
function requireExistingRows(db: Db, userId: string, writes: readonly PendingWrite[]) {
  const updated = (kind: PendingWrite["kind"]) =>
    writes.filter((write) => write.kind === kind && write.create === null).map((w) => w.id);
  const guard = (table: typeof tasks | typeof projects, ids: string[]) =>
    db
      .update(meta)
      .set({ value: sql`NULL` })
      .where(
        and(
          metaRow(userId, "seq"),
          sql`(SELECT COUNT(*) FROM ${table} WHERE ${and(eq(table.userId, userId), inArray(table.id, ids))}) < ${ids.length}`,
        ),
      );
  return [
    ...chunk(updated("task")).map((ids) => guard(tasks, ids)),
    ...chunk(updated("project")).map((ids) => guard(projects, ids)),
  ];
}

/**
 * 作成で行数が上限を超えていないことを、バッチの最後に確かめる文。同時の書き込みが、数えたあとに
 * 行を足していて上限を超えたら、meta.seq の value に NULL を入れようとして、バッチ全体を失敗させる
 * （そのあと検証し直して quota_exceeded）
 */
function requireWithinQuota(db: Db, userId: string, writes: readonly PendingWrite[]) {
  const guard = (table: typeof tasks | typeof projects, max: number) =>
    db
      .update(meta)
      .set({ value: sql`NULL` })
      .where(
        and(
          metaRow(userId, "seq"),
          sql`(SELECT COUNT(*) FROM ${table} WHERE ${eq(table.userId, userId)}) > ${sql.raw(String(max))}`,
        ),
      );
  const creates = (kind: PendingWrite["kind"]) =>
    writes.some((write) => write.kind === kind && write.create !== null);
  return [
    ...(creates("task") ? [guard(tasks, MAX_TASKS_PER_USER)] : []),
    ...(creates("project") ? [guard(projects, MAX_PROJECTS_PER_USER)] : []),
  ];
}

/** 1つの文に入れる守りの数（1つの守りでバインド変数を3つ使う。1つの文で 100 まで） */
const CHECKLIST_GUARDS_PER_STATEMENT = 30;

/**
 * チェックリストを変える前の配列と比べたタスクについて、検証で読んだあとにほかの書き込みが割り込んで
 * 配列が変わっていないことを、バッチの中で確かめる文。変わっていたら requireExistingRows と同じく
 * meta.seq の value に NULL を入れようとして、バッチ全体を失敗させる（そのあと検証し直して checklist_conflict）
 */
function requireUnchangedChecklists(db: Db, userId: string, guards: readonly ChecklistGuard[]) {
  return chunk(guards, CHECKLIST_GUARDS_PER_STATEMENT).map((part) =>
    db
      .update(meta)
      .set({ value: sql`NULL` })
      .where(
        and(
          metaRow(userId, "seq"),
          sql`(${sql.join(
            part.map(
              ({ id, text }) =>
                sql`(SELECT ${tasks.checklist} FROM ${tasks} WHERE ${tasks.userId} = ${userId} AND ${tasks.id} = ${id}) IS NOT ${text}`,
            ),
            sql` OR `,
          )})`,
        ),
      ),
  );
}

/**
 * 利用者の操作のまとまりを反映する（読むのも書くのも、その利用者の行だけ）。
 * 書き込みは db.batch() 1回だけで、全部成功か全部失敗
 * （D1 には対話的なトランザクションがないので、Drizzle の transaction() は使わない）。
 * バッチの中身は、applied_mutations の INSERT → 更新する行がまだあること・チェックリストが検証のときのままで
 * あることの確認 → meta.seq を行数ぶん進める → 行ごとの INSERT / UPDATE。
 * 最後に、作成で行数が上限（利用者ごと）を超えていないことを確かめる。
 * 同じ id のまとまりが再び来たら、書き込まずに、対象の行の今の内容を返す
 */
export async function applyMutationBatch(
  db: Db,
  userId: string,
  batch: ParsedMutationBatch,
  now: Date,
): Promise<MutateOutcome> {
  const { taskIds, projectIds } = targetIds(batch);
  const currentRows = async (): Promise<MutateOutcome> => ({
    ok: true,
    rows: await readRowsByIds(db, userId, taskIds, projectIds),
    duplicate: true,
  });

  if (await isApplied(db, userId, batch.id)) return currentRows();

  const planned = await plan(db, userId, batch);
  if (!planned.ok) {
    // 同じ id のまとまりが同時に来て、事前の確認のあとに先に反映されていた（自分が作った行を
    // 「もうある」と見て落ちた）なら、反映済みとして扱う
    if (await isApplied(db, userId, batch.id)) return currentRows();
    return planned;
  }
  const { writes, checklistGuards } = planned;

  const timestamp = now.toISOString();
  const count = writes.length;
  const quotaGuards = requireWithinQuota(db, userId, writes);
  const statements: BatchItem<"sqlite">[] = [
    db.insert(appliedMutations).values({ userId, id: batch.id, appliedAt: timestamp }),
    ...requireExistingRows(db, userId, writes),
    ...requireUnchangedChecklists(db, userId, checklistGuards),
    advanceSeq(db, userId, count),
    ...writes.map((write, i) => {
      const seq = seqFor(userId, count, i);
      if (write.kind === "task") {
        return write.create
          ? db
              .insert(tasks)
              .values({ ...write.create, userId, createdAt: timestamp, updatedAt: timestamp, seq })
              .returning(taskColumns)
          : db
              .update(tasks)
              .set({ ...write.changes, updatedAt: timestamp, seq })
              .where(and(eq(tasks.userId, userId), eq(tasks.id, write.id)))
              .returning(taskColumns);
      }
      return write.create
        ? db
            .insert(projects)
            .values({ ...write.create, userId, createdAt: timestamp, updatedAt: timestamp, seq })
            .returning(projectColumns)
        : db
            .update(projects)
            .set({ ...write.changes, updatedAt: timestamp, seq })
            .where(and(eq(projects.userId, userId), eq(projects.id, write.id)))
            .returning(projectColumns);
    }),
    ...quotaGuards,
  ];

  let results: unknown[];
  try {
    results = await db.batch(statements as [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]]);
  } catch (error) {
    // 同じ id のまとまりが同時に来て、先に反映された（applied_mutations の主キーが重なった）
    if (await isApplied(db, userId, batch.id)) return currentRows();
    // 検証のあとで前提が崩れた（更新する行が物理削除されたなど）なら、検証をやり直して 400 にする
    const replanned = await plan(db, userId, batch);
    if (!replanned.ok) return replanned;
    throw error;
  }

  // 行の書き込みは、バッチの最後の守りの前に書き込んだ順で並ぶ（RETURNING の行）
  const written = results.slice(
    results.length - quotaGuards.length - count,
    results.length - quotaGuards.length,
  ) as (Task[] | Project[])[];
  const taskRows: Task[] = [];
  const projectRows: Project[] = [];
  writes.forEach((write, i) => {
    const rows = written[i] ?? [];
    if (write.kind === "task") taskRows.push(...(rows as Task[]));
    else projectRows.push(...(rows as Project[]));
  });
  return { ok: true, rows: toSyncRows(taskRows, projectRows), duplicate: false };
}
