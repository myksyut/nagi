/**
 * 作業状態と Gate（6 番目の版で追加。migrations/0006）。nagi を、エージェントの作業状態を管理するボードにするための印。
 * 値の一覧はここに1か所だけ置き、D1 の CHECK 制約・API の検証（zod）・画面（tui/src/model.rs）が同じ値を使う。
 *
 * - 状態（state）：ボードの主な並び。必ず1つ持つ。done のときだけ completedAt が入る（サーバーで守る）
 * - Gate（gate と gateStatus）：状態とは別の印。本人の承認が要る操作（本番DBへの書き込み・deploy・外部送信・データ削除）を
 *   指し、承認待ち（pending）か承認済み（approved）かを持つ。どの状態とも同時に持てる（Ready for Review と同時も可）。
 *   gate と gateStatus は、どちらも null か、どちらも入っているか
 */

/** 作業状態。ボードに並べる順 */
export const WORK_STATES = ["todo", "working", "ready_for_review", "done", "blocked"] as const;
export type WorkState = (typeof WORK_STATES)[number];

export const WORK_STATE_LABELS: Readonly<Record<WorkState, string>> = {
  todo: "Todo",
  working: "Working",
  ready_for_review: "Ready for Review",
  done: "Done",
  blocked: "Blocked",
};

/** Gate が指す操作 */
export const GATE_KINDS = ["db_write", "deploy", "external_send", "data_delete"] as const;
export type GateKind = (typeof GATE_KINDS)[number];

export const GATE_KIND_LABELS: Readonly<Record<GateKind, string>> = {
  db_write: "本番DBへの書き込み",
  deploy: "deploy",
  external_send: "外部送信",
  data_delete: "データ削除",
};

/** Gate の承認の状態 */
export const GATE_STATUSES = ["pending", "approved"] as const;
export type GateStatus = (typeof GATE_STATUSES)[number];

/** gate と gateStatus は、どちらも null か、どちらも入っている */
export function isGateConsistent(task: {
  gate: GateKind | null;
  gateStatus: GateStatus | null;
}): boolean {
  return (task.gate === null) === (task.gateStatus === null);
}

/** state が done のときだけ completedAt が入る */
export function isStateConsistent(task: { state: WorkState; completedAt: string | null }): boolean {
  return (task.state === "done") === (task.completedAt !== null);
}

/** state を持たない行（5 番目の版までの行や、古い nagi の書き出し）の state */
export function stateFromCompletion(completedAt: string | null): WorkState {
  return completedAt === null ? "todo" : "done";
}
