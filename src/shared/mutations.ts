import { z } from "zod";
import { BUCKETS } from "./model";
import { PROJECT_COLORS } from "./palette";
import { POINTS, PRIORITIES } from "./priority-points";
import { isValidRank } from "./rank";
import { GATE_KINDS, GATE_STATUSES, WORK_STATES } from "./work-state";

/**
 * 操作（/api/mutate）の検証スキーマ。画面とサーバーで同じものを使う。
 * 1回のユーザー操作が1つのまとまり（MutationBatch）になり、サーバーは全部成功か全部失敗にする
 */

/**
 * 1つのまとまりに入れられる操作の数。D1 へのクエリは 1 回の呼び出しで 1000 までなので、
 * 行ごとの書き込みと検証の読み取りがそれに収まるようにする
 */
export const MAX_MUTATIONS_PER_BATCH = 500;

/**
 * 文字列と配列の上限。長さは JavaScript の `length`（UTF-16 の単位）で数える。
 * 画面（tui/src/model.rs）にも同じ値がある
 */
export const MAX_TITLE_LENGTH = 500;
export const MAX_MEMO_LENGTH = 20000;
export const MAX_CHECKLIST_ITEMS = 200;
export const MAX_CHECKLIST_ITEM_LENGTH = 500;
export const MAX_PROJECT_NAME_LENGTH = 100;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** ID は小文字の UUID（画面側で UUIDv7 を採番する） */
export const idSchema = z.string().regex(UUID_PATTERN, "invalid_id");
/** 日付（YYYY-MM-DD） */
export const dateSchema = z.iso.date();
/** 時刻（ISO 8601 の UTC）。`toISOString()` の形にそろえて保存する（文字列の大小で比べられるように） */
export const timestampSchema = z.iso.datetime().transform((value) => new Date(value).toISOString());
export const bucketSchema = z.enum(BUCKETS);
export const rankSchema = z.string().refine(isValidRank, "invalid_rank");
/** プロジェクトの色。パレットの名前だけ（palette.ts） */
export const projectColorSchema = z.enum(PROJECT_COLORS);
/** 優先度。決まった値だけ（priority-points.ts） */
export const prioritySchema = z.enum(PRIORITIES);
/** 工数。決まった値だけ（priority-points.ts） */
export const pointsSchema = z.literal(POINTS);
/** 作業状態・Gate。決まった値だけ（work-state.ts） */
export const workStateSchema = z.enum(WORK_STATES);
export const gateKindSchema = z.enum(GATE_KINDS);
export const gateStatusSchema = z.enum(GATE_STATUSES);
/** 空白だけのタイトルや名前は不可 */
/**
 * 上限つきの文字列。zod の `.max()` は Unicode のコードポイントで数えるので、
 * JavaScript の `length`（UTF-16 の単位。画面の `encode_utf16().count()` と同じ）で数える refine を使う
 */
const boundedString = (maxLength: number) =>
  z.string().refine((value) => value.length <= maxLength, "too_long");
const nonBlankString = (maxLength: number) =>
  boundedString(maxLength).refine((value) => value.trim().length > 0, "blank");

export const checklistItemSchema = z.strictObject({
  id: idSchema,
  title: boundedString(MAX_CHECKLIST_ITEM_LENGTH),
  done: z.boolean(),
});

const taskFields = {
  title: nonBlankString(MAX_TITLE_LENGTH),
  memo: boundedString(MAX_MEMO_LENGTH),
  bucket: bucketSchema,
  scheduledOn: dateSchema.nullable(),
  deadlineOn: dateSchema.nullable(),
  projectId: idSchema.nullable(),
  rank: rankSchema,
  arrivedOn: dateSchema.nullable(),
  checklist: z.array(checklistItemSchema).max(MAX_CHECKLIST_ITEMS),
  completedAt: timestampSchema.nullable(),
  /** 進行中にした時刻。入れるときは、同じ操作のあとの bucket が today でなければならない（サーバーが検証する） */
  startedAt: timestampSchema.nullable(),
  /** 優先度。完了済みのタスクにも付けられる */
  priority: prioritySchema.nullable(),
  /** 工数。完了済みのタスクにも付けられる */
  points: pointsSchema.nullable(),
  /**
   * 作業状態。done にするときは同じ操作で completedAt を入れ、done から外すときは completedAt を null にする
   * （そろっていなければ state_mismatch）。completedAt だけを送る古い nagi の操作は、サーバーが state をそろえる
   */
  state: workStateSchema,
  /** Gate。gate と gateStatus は、どちらも null か、どちらも入っている（そうでなければ gate_mismatch） */
  gate: gateKindSchema.nullable(),
  gateStatus: gateStatusSchema.nullable(),
  deletedAt: timestampSchema.nullable(),
};

const hasSomeChange = (changes: object) => Object.keys(changes).length > 0;

/** 作成。省略した項目は空（メモは ""、チェックリストは []、ほかは null） */
export const taskCreateSchema = z.strictObject({
  type: z.literal("task.create"),
  task: z.strictObject({
    id: idSchema,
    title: taskFields.title,
    memo: taskFields.memo.default(""),
    bucket: taskFields.bucket,
    scheduledOn: taskFields.scheduledOn.default(null),
    deadlineOn: taskFields.deadlineOn.default(null),
    projectId: taskFields.projectId.default(null),
    rank: taskFields.rank,
    arrivedOn: taskFields.arrivedOn.default(null),
    checklist: taskFields.checklist.default(() => []),
    priority: taskFields.priority.default(null),
    points: taskFields.points.default(null),
    /** 省くと todo（作成では done にできない。completedAt を持たないので） */
    state: taskFields.state.optional(),
    gate: taskFields.gate.default(null),
    gateStatus: taskFields.gateStatus.default(null),
  }),
});

/**
 * 更新。変える項目だけを送る。削除は deletedAt を入れる更新、削除の取り消しは deletedAt を null にする更新。
 * 進行中は startedAt を入れる更新、未着手に戻すのは startedAt を null にする更新（変えたあとの行で、
 * startedAt があるなら bucket は today。そうでなければ started_outside_today で断る）。
 * チェックリストは配列をまるごと置き換えるので、変える前の配列（baseChecklist）を添える。
 * サーバーは今の配列がそれと違えば（ほかの画面が先に変えていたら）、まとまりごと断る（checklist_conflict）
 */
export const taskUpdateSchema = z.strictObject({
  type: z.literal("task.update"),
  id: idSchema,
  changes: z.strictObject(taskFields).partial().refine(hasSomeChange, "no_changes"),
  baseChecklist: taskFields.checklist.optional(),
});

/** 作成。色は省略すると空（作成順で決まる色）。画面は、作るときに作成順で次に来る色を入れる */
export const projectCreateSchema = z.strictObject({
  type: z.literal("project.create"),
  project: z.strictObject({
    id: idSchema,
    name: nonBlankString(MAX_PROJECT_NAME_LENGTH),
    color: projectColorSchema.nullable().default(null),
  }),
});

/**
 * 更新。アーカイブは archivedAt を入れる更新（未完了のタスクが残っていると 400）。
 * 色は null にすると作成順の色に戻る（元に戻すで使う）
 */
export const projectUpdateSchema = z.strictObject({
  type: z.literal("project.update"),
  id: idSchema,
  changes: z
    .strictObject({
      name: nonBlankString(MAX_PROJECT_NAME_LENGTH),
      color: projectColorSchema.nullable(),
      archivedAt: timestampSchema.nullable(),
      deletedAt: timestampSchema.nullable(),
    })
    .partial()
    .refine(hasSomeChange, "no_changes"),
});

export const mutationSchema = z.discriminatedUnion("type", [
  taskCreateSchema,
  taskUpdateSchema,
  projectCreateSchema,
  projectUpdateSchema,
]);

/** 操作のまとまり。id（UUIDv7）で再送を見分ける */
export const mutationBatchSchema = z.strictObject({
  id: idSchema,
  mutations: z.array(mutationSchema).min(1).max(MAX_MUTATIONS_PER_BATCH),
});

/** 画面が送る形（省略できる項目は省略してよい） */
export type Mutation = z.input<typeof mutationSchema>;
export type MutationBatch = z.input<typeof mutationBatchSchema>;
/** 検証したあとの形（省略した項目に既定値が入る） */
export type ParsedMutation = z.output<typeof mutationSchema>;
export type ParsedMutationBatch = z.output<typeof mutationBatchSchema>;
export type TaskChanges = z.output<typeof taskUpdateSchema>["changes"];
export type ProjectChanges = z.output<typeof projectUpdateSchema>["changes"];
