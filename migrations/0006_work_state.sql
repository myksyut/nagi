-- 6 番目の版：作業状態（tasks.state）と Gate（tasks.gate・tasks.gate_status）。nagi を、エージェントの作業状態を管理するボードにする。
-- 0003 と同じく、表を作り直さずに列を足し、足すときに CHECK を付ける（行を写さない）。値の一覧は src/shared/work-state.ts。
-- 既存の行：未完了（completed_at が NULL）は todo、完了は done。削除済みの行も同じ規則で入れる（行は消さない・ほかの列は変えない）。
-- Gate はどの行も NULL（なし）。bucket・scheduled_on などの日付の列は残す（作業状態のボードでは使わないが、古い nagi との互換のため）。
-- 制約の中身と名前は schema.ts の tasks_state_check・tasks_gate_check・tasks_gate_status_check・tasks_gate_pair_check と同じ。
-- seq は振り直さない（state は completed_at から決まる値なので、手元の複製は completed_at から同じ値を出せる。tui/src/model.rs の Task::state）
ALTER TABLE `tasks` ADD `state` text DEFAULT 'todo' NOT NULL CONSTRAINT "tasks_state_check" CHECK(state IN ('todo', 'working', 'ready_for_review', 'done', 'blocked'));--> statement-breakpoint
ALTER TABLE `tasks` ADD `gate` text CONSTRAINT "tasks_gate_check" CHECK(gate IS NULL OR gate IN ('db_write', 'deploy', 'external_send', 'data_delete'));--> statement-breakpoint
ALTER TABLE `tasks` ADD `gate_status` text CONSTRAINT "tasks_gate_status_check" CHECK(gate_status IS NULL OR gate_status IN ('pending', 'approved')) CONSTRAINT "tasks_gate_pair_check" CHECK((gate IS NULL) = (gate_status IS NULL));--> statement-breakpoint
UPDATE `tasks` SET `state` = 'done' WHERE `completed_at` IS NOT NULL;
