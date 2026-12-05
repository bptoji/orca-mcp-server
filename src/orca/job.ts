import { createHash } from "node:crypto";
import { OrcaCommandError } from "./command.js";
import {
  extractTasks,
  type JsonObject,
  type OrcaClient,
} from "./client.js";

/**
 * 非同期 Job API の内部モデル。
 *
 * 原則: MCP の 1 呼び出しを長時間ブロックしない。
 *  - submit(orca_delegate_task) … run-create + task-create + worker-start までを素早く済ませ、
 *    `{ taskId, state: "running", commander: true }` を返して即座に応答する。
 *  - poll(orca_get_task_status) … 現在の state / phase / workers / children を返す。
 *  - result(orca_get_task_result) … 完了時の result と worker 出力のし尾部を返す。
 *  - intervene(send / cancelTask / resolveGate) … 頼まれたときだけ変更する。
 */

export type JobState =
  | "queued"
  | "running"
  | "blocked"
  | "completed"
  | "failed"
  | "cancelled"
  | "unknown";

export type JobPhase =
  | "queued"
  | "starting"
  | "implementation"
  | "decision_gate"
  | "blocked"
  | "settling"
  | "finished"
  | "failed"
  | "unknown";

/** ジョブ層の失敗(CLI 側の失敗ではない)。code を応答に載せる。 */
export class JobError extends Error {
  readonly code: string;
  readonly detail?: unknown;

  constructor(code: string, message: string, detail?: unknown) {
    super(message);
    this.name = "JobError";
    this.code = code;
    this.detail = detail;
  }
}

export function isJsonObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** orca の `{ ok, result }` エンベロープから result 本体を取り出す(無ければそのまま)。 */
export function unwrapResult(payload: JsonObject): JsonObject {
  return isJsonObject(payload["result"]) ? (payload["result"] as JsonObject) : payload;
}

/**
 * 変更系操作を 1 本に直列化する相互排他。
 *
 * orca CLI の「現在バインド中の Run」は**この MCP プロセス共有の状態**である。
 * 並行リクエストが `run-use` を交互に叩くと、A が切り替えたバインドを B が書き換えて
 * A の再試行が別 Run に届く(または consumer_fenced のループ)ため、
 * `run-use` + mutation の並びを丸ごと直列化する。
 * 読み取り(task-list / worker-list など)はロックしない。
 */
class MutationQueue {
  private tail: Promise<unknown> = Promise.resolve();

  run<T>(task: () => Promise<T>): Promise<T> {
    const result = this.tail.then(() => task());
    // 失敗を後続に伝播させない(1 件の失敗でキューを壊さない)
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}

const runBindingQueue = new MutationQueue();

/**
 * Run バインドに紐づく変更系コマンドを実行する(直列化された 1 本の中で)。
 *
 * orca CLI は呼び出し元(この MCP サーバーを起動したターミナル)を 1 つの Run に
 * バインドする。別の Run に対して `task-update` 等を行うと `consumer_fenced` で
 * 拒否されるため、そのときだけ `run-use` でバインドを切り替えて 1 回再試行する。
 *
 * バインドが**空**のターミナルから叩くと `run_required`("No Run is bound. Use
 * orchestration run-create or run-use first.") になる(実測: gate-resolve が 0 件でなく
 * 失敗した)。CLI の推奨どおり `run-use` でバインドして 1 回だけ再試行する —
 * どちらも「渡す Run が決まっているなら復旧できる」同じ型の失敗なのでまとめて扱う。
 */
export async function runMutation<T>(
  client: OrcaClient,
  runId: string | undefined,
  mutate: () => Promise<T>,
): Promise<T> {
  return runBindingQueue.run(async () => {
    try {
      return await mutate();
    } catch (error) {
      if (!isBindingError(error) || runId === undefined) {
        throw error;
      }
      await client.runUse(runId);
      return await mutate();
    }
  });
}

/** 呼び出し元ターミナルが対象 Run の担当でない(consumer_fenced)/ どこにもバインドしていない(run_required)失敗か。 */
export function isBindingError(error: unknown): boolean {
  return (
    error instanceof OrcaCommandError &&
    (error.code === "consumer_fenced" ||
      error.code === "run_required" ||
      error.message.includes("consumer_fenced") ||
      error.message.includes("No Run is bound"))
  );
}

/**
 * worker の liveness.verdict が「生きている」か。1.4.245 の実値は `live`(2026-10-31 実測: worker-read の
 * projection.liveness = { verdict: "live", source: "agent_status" })。旧 fixture の `alive` も受ける。
 */
export function isLiveVerdict(verdict: unknown): boolean {
  return verdict === "live" || verdict === "alive";
}

/** `consumer_fenced` のメッセージから、バインド中の Run ID を拾う(診断用)。 */
export function extractBoundRun(message: string): string | undefined {
  return message.match(/bound to (run_[A-Za-z0-9_-]+)/)?.[1];
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function pickString(source: JsonObject, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = str(source[key]);
    if (value !== undefined) {
      return value;
    }
  }
  return undefined;
}

/**
 * ネストしたオブジェクト(task / dispatch / run など)の中まで ID を探しに行く。
 * orca の応答は `{ ok, result: { task: { taskId } } }` のように包まれるため、
 * unwrapResult 後にこれをかざす(深さ 2 まで、無限探索しない)。
 */
export function pickIdDeep(source: JsonObject, keys: readonly string[], depth = 0): string | undefined {
  const direct = pickString(source, keys);
  if (direct !== undefined || depth >= 2) {
    return direct;
  }
  for (const value of Object.values(source)) {
    if (isJsonObject(value)) {
      const nested = pickIdDeep(value, keys, depth + 1);
      if (nested !== undefined) {
        return nested;
      }
    }
  }
  return undefined;
}

/** poll 1 回で返す子タスクの上限(応答が膨らみすぎないための打ち切り)。 */
const MAX_CHILDREN = 20;

const ID_KEYS = ["taskId", "task_id", "id"] as const;const DISPATCH_ID_KEYS = ["dispatchId", "dispatch_id", "id"] as const;
/** task 行から dispatch id を拾うときのキー(`id` は task id なので含めない) */
const TASK_DISPATCH_KEYS = ["dispatch_id", "dispatchId"] as const;
const AGENT_KEYS = ["provider", "agentType", "agent_type", "agent", "agentId", "agentIdentity"] as const;
const TITLE_KEYS = ["task_title", "taskTitle", "title", "display_name", "displayName"] as const;
const CREATED_KEYS = ["created_at", "createdAt"] as const;
const COMPLETED_KEYS = ["completed_at", "completedAt", "finished_at", "finishedAt"] as const;
const UPDATED_KEYS = ["updated_at", "updatedAt", "last_heartbeat_at", "created_at"] as const;

/** orca の task-list 生の status → Job API の state。未知は unknown(生の値は rawStatus に残す)。 */
export function mapTaskState(rawStatus: string | undefined): JobState {
  switch (rawStatus?.toLowerCase()) {
    case "pending":
    case "ready":
    case "queued":
      return "queued";
    case "dispatched":
    case "in_progress":
    case "in-progress":
    case "running":
    case "working":
      return "running";
    case "blocked":
    case "waiting":
      return "blocked";
    case "completed":
    case "done":
    case "succeeded":
      return "completed";
    case "failed":
    case "error":
      return "failed";
    case "cancelled":
    case "canceled":
      return "cancelled";
    default:
      return "unknown";
  }
}

/**
 * task 行 → Job API の state。orca-mcp の cancel は CLI に native の cancelled が無いので
 * `status: failed` + `result: "cancelled: <reason>"` で記録する。poll / result / children ではそれを `cancelled` に戻す
 * (2026-11-08 E2E 実測: cancel 直後の poll が `failed` を返し、README の「cancelled は MCP 側の論理状態」と食い違った)。
 * 生の値は呼び出し側が rawStatus に残す。
 */
export function taskRowState(task: JsonObject | undefined): JobState {
  const state = mapTaskState(pickString(task ?? {}, ["status", "state", "taskStatus"]));
  const result = task?.["result"];
  if (state === "failed" && typeof result === "string" && result.startsWith("cancelled:")) {
    return "cancelled";
  }
  return state;
}

/** worker の生の状態(projection.outcome / workerState / dispatchStatus)→ 正規化 status。 */
export function mapWorkerStatus(raw: string | undefined): string {
  switch (raw?.toLowerCase()) {
    case "succeeded":
    case "completed":
    case "done":
      return "completed";
    case "failed":
    case "errored":
      return "failed";
    case "in_progress":
    case "in-progress":
    case "running":
    case "active":
    case "working":
    case "dispatched":
      return "running";
    case "unsupervised":
      // `dispatch` が採用したターミナルでエージェントが動いている状態
      return "running";
    case "released":
    case "retained":
    case "reclaimable":
    case "settled":
      return "settled";
    case "pending":
    case "queued":
    case "not_started":
      return "queued";
    case "blocked":
    case "waiting":
      return "blocked";
    default:
      return raw ?? "unknown";
  }
}

/** 応答から dispatch 配列(単一オブジェクトも含む)を取り出す。 */
export function extractDispatches(payload: JsonObject): JsonObject[] {
  const source = unwrapResult(payload);
  const raw = source["dispatches"] ?? source["dispatch"];
  if (Array.isArray(raw)) {
    return raw.filter(isJsonObject);
  }
  return isJsonObject(raw) ? [raw] : [];
}

export function extractWorkers(payload: JsonObject): JsonObject[] {
  const source = unwrapResult(payload);
  const raw = source["workers"] ?? source["agents"];
  return Array.isArray(raw) ? raw.filter(isJsonObject) : [];
}

export function extractGates(payload: JsonObject): JsonObject[] {
  const source = unwrapResult(payload);
  const raw = source["gates"];
  return Array.isArray(raw) ? raw.filter(isJsonObject) : [];
}

/**
 * worker 行(projection / stage / liveness 込み)を Job API 用の 1 行に正規化する(テスト対象)。
 * 実ペイロード: { dispatchId, taskId, workerState, dispatchStatus, agentTerminalHandle,
 *   terminalState, projection: { provider, outcome, stage: { activity }, liveness: { verdict },
 *   attention: { requiresAction } } }
 */
export function toWorkerRow(worker: JsonObject): JsonObject {
  const projection = isJsonObject(worker["projection"]) ? (worker["projection"] as JsonObject) : {};
  const stage = isJsonObject(projection["stage"]) ? (projection["stage"] as JsonObject) : {};
  const liveness = isJsonObject(projection["liveness"]) ? (projection["liveness"] as JsonObject) : {};
  const attention = isJsonObject(projection["attention"]) ? (projection["attention"] as JsonObject) : {};

  const rawStatus =
    pickString(worker, ["workerState", "worker_state", "workerStatus", "status", "state"]) ??
    pickString(projection, ["outcome"]);
  const outcome = pickString(projection, ["outcome"]);
  const row: JsonObject = {
    // 1.4.268 の projection.provider は { id, model } のオブジェクト(2026-11-23 実測)
    agent:
      pickString(worker, AGENT_KEYS) ??
      pickString(projection, AGENT_KEYS) ??
      (isJsonObject(projection["provider"]) ? pickString(projection["provider"] as JsonObject, ["id"]) : undefined) ??
      null,
    status: mapWorkerStatus(outcome ?? rawStatus),
    rawStatus: rawStatus ?? null,
    outcome: outcome ?? null,
    dispatchId: pickString(worker, DISPATCH_ID_KEYS) ?? null,
    taskId: pickString(worker, ["taskId", "task_id"]) ?? null,
    terminalState: pickString(worker, ["terminalState", "terminal_state", "resourceState"]) ?? null,
    terminalHandle:
      pickString(worker, ["agentTerminalHandle", "agent_terminal_handle", "terminalHandle", "handle"]) ??
      null,
    worktreeId: pickString(worker, ["worktreeId", "worktree_id"]) ?? null,
    activity: pickString(stage, ["activity"]) ?? null,
    // 起動の段階(例: turn_start_unobserved = 指示文は書き込んだがターン開始を観測できていない)。
    // worker-show の effects[] と違い、worker-list のこの値は今の状態(完了すると settled に変わる。2026-11-23 実測)。
    stageDetail: pickString(stage, ["detail"]) ?? null,
    liveness: pickString(liveness, ["verdict"]) ?? null,
    observedAt: observedAtIso(isJsonObject(projection["evidence"]) ? projection["evidence"]["lastObservedAt"] : undefined),
  };
  if (typeof attention["requiresAction"] === "boolean") {
    row["requiresAttention"] = attention["requiresAction"];
  }
  if (Array.isArray(attention["categories"])) {
    row["attentionCategories"] = attention["categories"].filter((category) => typeof category === "string");
  }
  const updatedAt = worker["updatedAt"] ?? worker["lastOutputAt"] ?? worker["updated_at"];
  if (updatedAt !== undefined) {
    row["updatedAt"] = updatedAt;
  }
  return row;
}

/**
 * state だけでは見えない「いま何をしているか」を worker / gate から推定する(テスト対象)。
 * 根拠が無いときは starting に寄せる(過大な主張をしない)。
 */
export function estimatePhase(
  state: JobState,
  workers: JsonObject[],
  gates: JsonObject[],
  asks: JsonObject[] = [],
): JobPhase {
  if (state === "queued") {
    return "queued";
  }
  if (state === "completed") {
    return "finished";
  }
  if (state === "failed" || state === "cancelled") {
    return "failed";
  }
  const pendingGates = gates.filter((gate) => {
    const status = pickString(gate, ["status", "state"]);
    return status === undefined || status.toLowerCase() === "pending";
  });
  // pending の ask も人間の判断待ち(asker は回答までブロックしている)なので
  // ゲートと同じ decision_gate に寄せる。pending 判定の根拠は受信箱の unread(peek)。
  if (pendingGates.length > 0 || asks.length > 0) {
    return "decision_gate";
  }
  // ゲートが無い blocked は人間の判断待ちとは限らない(Commander の blocked 報告など)
  if (state === "blocked") {
    return "blocked";
  }
  const statuses = workers.map((worker) => worker["status"]);
  const hasRunning = statuses.includes("running");
  const allSettled = workers.length > 0 && statuses.every((s) => s === "completed" || s === "failed");
  if (allSettled) {
    // task 側がまだ dispatched のまま = 完了の確定処理が済んでいない
    return "settling";
  }
  if (hasRunning) {
    return workers.length > 1 ? "implementation" : "implementation";
  }
  return "starting";
}

export type BlockedKind =
  | "gate"
  | "ask"
  | "ask_undelivered"
  | "task_report"
  | "agent_auth"
  | "agent_prompt"
  | "turn_unobserved"
  | "unknown";

const BLOCKED_HINTS: Record<BlockedKind, string> = {
  gate:
    "判断ゲートが pending。blockedReasons の question / options を確認し、承認/却下は orca_resolve_gate({ gateId, resolution, run }) — run には blockedReasons[].detail.runId(gates[].runId)を使う。sub-run 内のゲートは呼び出し元 Run と違う Run に属する",
  ask:
    "ask(質問メッセージ)が pending で asker が回答待ち。blockedReasons の detail.messageId / question / options を確認し、orca_reply_message({ messageId, body: <選択肢の値>, run }) で答える(run には orca_delegate_task の runId)。回答は asker が ask --wait / --resume で自分で読む(Orca の wake は子 Run の coordinator を兼ねる asker に届かない — Orca 1.4.250〜1.4.253 実測)。返信後に poll が ask_undelivered を出したら、もう一度 reply せずその案内に従う",
  ask_undelivered:
    "ask は回答済みだが asker が回答を読んでいない(Orca は子 Run の coordinator を兼ねる asker の pane に回答を配達しない — Orca 1.4.250〜1.4.253 の不具合)。orca_reply_message をもう一度呼ばない(同じ本文は duplicate、違う本文は answer_conflict になるだけで届かない)。asker(Commander)の pane で人間が「orca orchestration ask --resume <blockedReasons[].detail.messageId> --json を実行して回答を受け取り、続けてください」と入力して送る(回答済みなので --resume はすぐ返る)",
  task_report:
    "Commander / 子タスクが blocked を報告している。blockedReasons の内容を読み、orca_send_message で指示するか orca_cancel_task で止める",
  agent_auth:
    "エージェントの認証が切れている可能性がある(blockedReasons の detail.matchedPattern / outputTail が根拠。文言からの推定)。detail.agent のログインを直す(claude は Orca 側のアカウント紐づけで解消した実測あり)。直しても worker は自動では再開しないので、pane(detail.terminalHandle)で作業を再開させるか、orca_cancel_task で止めて delegate し直す",
  agent_prompt:
    "エージェントが入力待ち(承認プロンプト、または Commander がターンを終えて待機中)。blockedReasons の detail.outputTail で内容を確認し、承認ならば pane で人間が答える(MCP からは解除できない)。待機中なら orca_send_message で指示するか、不要なら orca_cancel_task で止める",
  turn_unobserved:
    "worker が指示文を受け付けたのに作業を始めていない(放置しても進まない — Codex 2026-11-23 / Copilot 2026-12-05 実測)。detail.suspectedCause が submit_missing なら、Orca で detail.terminalHandle の pane を開いて Enter を 1 回押す(エージェントが指示文を送信せず入力欄に保持していて、Enter で作業を始める — 実測。Codex は指示文を画面に出さないことがあり、Copilot は入力欄に [Paste #…] が残り、detail.agentNotice に起動中の警告が出ることがある)。承認プロンプトやエラーが出ていたら押さない。unknown なら pane を確認し、起動中なら待つ。MCP からは送らない(orca_send_message はメール経路で、この入力欄には届かない)",
  unknown:
    "blocked の理由が特定できない。orca_get_task_result と terminal の出力を確認する",
};

const BLOCKED_KIND_ORDER: BlockedKind[] = [
  "gate",
  "ask",
  "ask_undelivered",
  "task_report",
  "agent_auth",
  "agent_prompt",
  "turn_unobserved",
  "unknown",
];
/** 人間が pane で手を打たないと進まない kind(phase を blocked に寄せ、attentionRequired を立てる)。 */
export const PANE_ACTION_KINDS: BlockedKind[] = ["ask_undelivered", "agent_auth", "agent_prompt", "turn_unobserved"];
const MAX_REASON_TEXT = 2000;
const MAX_ATTENTION_READS = 2;
const ATTENTION_READ_LINES = 30;
const ATTENTION_READ_CHARS = 1500;

/**
 * 承認プロンプト検出用に worker の出力末尾を読む。
 * auto は transcript(構造化メッセージ)を返し、承認プロンプトの画面が含まれないので terminal を先に試す。
 * 1.4.245 以降は terminal を持たない worker があり(help: "--source terminal is refused when there is none")、
 * その場合は auto に落とす(transcript でも文言の推定はできる)。
 */
/** poll 1 回で worker-show に問い合わせる worker 数の上限(並列に読む)。 */
const MAX_AGENT_WAIT_PROBES = 3;

/**
 * worker-show の `observation.agentWait` を読む(1.4.245)。Orca 本体の実装
 * (`getTerminalInteractiveWait`)が返す形は 3 通り:
 * `{ source: "hook", since }` / `{ source: "prompt-text", reason, since? }` / `{ source: "title" }`。
 * 返り値の Map は dispatchId → 待ちの根拠(object)/ null(Orca が見て待ちは無い)。
 * フィールドが無い・読めなかった・上限外の worker は Map に入れない(= 判定なし。待っていない証拠ではない)。
 * agentWait は terminal から判定するので、terminal を持たない worker には付かない。
 */
async function probeAgentWaits(
  client: OrcaClient,
  workers: JsonObject[],
  warnings: string[],
): Promise<Map<string, JsonObject | null>> {
  const waits = new Map<string, JsonObject | null>();
  if (typeof client.workerShow !== "function") {
    return waits;
  }
  const dispatchIds = workers
    .map((worker) => worker["dispatchId"])
    .filter((value): value is string => typeof value === "string")
    .slice(0, MAX_AGENT_WAIT_PROBES);
  await Promise.all(
    dispatchIds.map(async (dispatchId) => {
      try {
        const shown = unwrapResult(await client.workerShow(dispatchId));
        const observation = isJsonObject(shown["observation"]) ? (shown["observation"] as JsonObject) : undefined;
        if (observation === undefined || !("agentWait" in observation)) {
          return;
        }
        const wait = observation["agentWait"];
        if (wait === null) {
          waits.set(dispatchId, null);
        } else if (isJsonObject(wait)) {
          waits.set(dispatchId, wait);
        }
      } catch (error) {
        warnings.push(`worker ${dispatchId} の worker-show(agentWait)に失敗: ${failureLine(error)}`);
      }
    }),
  );
  return waits;
}

/**
 * worker-start が指示文(text + Enter)を書き込んだが、ターン開始を観測できていない段階
 * (worker-list の `projection.stage.detail`。そのとき `workerState: start_unknown` / `activity: done`)。
 * 2026-11-23 実測(Orca 1.4.268 / Codex 0.166.0): Codex を同時に 3 体起動すると 2 体がこの状態で止まり、
 * 5 分以上放置しても進まなかった。画面は起動バナーと空の入力欄(`›` だけ。待機中なら出るはずの
 * "Ask Codex to do anything" も出ない)で、pane に Enter を 1 回送ると指示文どおりに作業を始めた。
 * 作業を始めた後も workerState / stage.detail は完了まで変わらず、activity だけが working になる。
 */
export const TURN_START_UNOBSERVED = "turn_start_unobserved";
/**
 * worker-start が指示文を書き込み、エージェントが受け付けた段階(worker-list の `projection.stage.detail`)。
 * 2026-12-05 実測(Orca 1.4.290 / Copilot 1.0.121): Copilot は起動直後の送信を
 * "Managed account policy is still loading. Please wait a moment and try again." で断り、指示文を入力欄に
 * `[Paste #1 - 73 lines]` のまま残して止まった(4 分以上進まず、Enter 1 回で作業を始めた)。このとき Orca は
 * receipt を ready、stage を input_accepted のまま(`activity: done` / `outcome: in_progress` / attention 無し)にし、
 * turn_start_unobserved も escalation も出さない。なので Orca の値だけでは止まりを見分けられず、入力欄を読んで確かめる。
 */
export const INPUT_ACCEPTED = "input_accepted";
/**
 * Orca が turn_start_unobserved を付けずに止まることがある(上の実測)エージェント。input_accepted のまま作業していない
 * worker も入力欄を読み、指示文が残っているときだけ turn_unobserved にする(待機中の入力欄と区別できるものだけ)。
 * Codex も入る(2026-12-05 実測、Orca 1.4.290): receipt は outcome_unknown / turn_start_unobserved だったのに、
 * 約 25 秒後の worker-list は `workerState: ready` / `stage.detail: input_accepted` に戻っていた(画面は空の入力欄のまま止まっていた)。
 */
const HELD_PROMPT_AGENTS = new Set(["copilot", "codex"]);
/** poll 1 回で turn_unobserved の候補の出力末尾を読む worker 数(agent_prompt の枠とは別。止まった worker にだけ使う)。 */
const MAX_TURN_READS = 2;
/** 認証エラーの文言を探す範囲(出力の最下部、入力欄の直前の行数)。 */
const AUTH_SCAN_LINES = 8;

/** 作業中の表示(Codex / Claude Code とも、ターン実行中は "esc to interrupt" を出す)。 */
const WORKING_PATTERN = /esc to interrupt/i;

/**
 * エージェント別の認証エラーの文言。claude と dsh は実測、ほかは推測(誤検知を避けるためエージェント固有の文言だけ)。
 * 実機で認証切れの画面を見たら、ここを更新して docs/design/blocked-reasons.md の表も直す。
 */
const AGENT_AUTH_PATTERNS: Record<string, RegExp[]> = {
  // 2026-10-08 実測(AGENTS.md: claude の `Login expired` / `Not logged in`)
  claude: [/login expired/i, /not logged in/i, /please run \/login/i],
  // 未確認(推測)
  codex: [/codex login/i, /not signed in/i, /sign in again/i],
  // 未確認(推測)
  copilot: [/gh auth login/i, /not authenticated/i],
  // 実測(pi-ai の `No API key for provider`)
  dsh: [/no api key for provider/i],
};
/**
 * エージェントを問わない文言(未確認)。入力欄を切り分けられる画面(Codex)だけで使う —
 * 切り分けられないと、入力欄に残った指示文やツール出力に含まれる 401 などで誤検知する。
 */
const COMMON_AUTH_PATTERNS: RegExp[] = [/401 Unauthorized/i, /authentication_error/i, /invalid api key/i];

/** Codex の入力欄の行(`›` で始まる)。最下部のものが入力欄、それより上は会話の履歴。 */
const CODEX_COMPOSER_LINE = /^\s*›(.*)$/;
/**
 * Copilot の入力欄の枠(2026-12-05 実測、Copilot 1.0.121)。上辺 `╻▄▄…`、各行 `┃ <text>`、下辺 `╹▀▀…` で、
 * その下に状態行(`Interactive · Manual Approval · …`)が 1 行ある。待機中は `┃` だけの空行。
 */
const COPILOT_COMPOSER_TOP = /^\s*╻▄/;
const COPILOT_COMPOSER_BOTTOM = /^\s*╹▀/;
const COPILOT_COMPOSER_LINE = /^\s*┃ ?(.*)$/;
/** Copilot が入力欄の上に出す警告(`! Managed account policy is still loading. …` — 実測)。 */
const COPILOT_NOTICE_LINE = /^\s*!\s+(\S.*)$/;
/** dispatch の指示文(preamble)の書き出し(実測。Orca が全 worker に同じ書き出しで送る)。 */
const DISPATCH_PREAMBLE_HEAD = "You are working inside Orca";
/** 入力欄に残った貼り付けの畳み表示(Codex: `[Pasted Content 8201 chars]` / Copilot: `[Paste #1 - 73 lines]`。どちらも実測)。 */
const HELD_PASTE_PATTERN = /^\[Paste(d Content| #\d+)/;

/**
 * 出力を「入力欄より上(出力)」と「入力欄」に分ける。Codex と Copilot の画面だけ(書式を実機で確かめたもの)。
 * 切り分けられないときは composer: null で、body は出力全体。
 */
export function splitComposer(output: string, agent: string | null): { body: string; composer: string | null } {
  if (agent === "copilot") {
    return splitCopilotComposer(output);
  }
  if (agent !== "codex") {
    return { body: output, composer: null };
  }
  const lines = output.split(/\r?\n/);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const match = CODEX_COMPOSER_LINE.exec(lines[index] ?? "");
    if (match !== null) {
      return { body: lines.slice(0, index).join("\n"), composer: (match[1] ?? "").trim() };
    }
  }
  return { body: output, composer: null };
}

function splitCopilotComposer(output: string): { body: string; composer: string | null } {
  const lines = output.split(/\r?\n/);
  for (let bottom = lines.length - 1; bottom >= 0; bottom -= 1) {
    if (!COPILOT_COMPOSER_BOTTOM.test(lines[bottom] ?? "")) {
      continue;
    }
    for (let top = bottom - 1; top >= 0; top -= 1) {
      if (COPILOT_COMPOSER_TOP.test(lines[top] ?? "")) {
        const inner = lines.slice(top + 1, bottom).map((line) => COPILOT_COMPOSER_LINE.exec(line)?.[1] ?? line);
        return { body: lines.slice(0, top).join("\n"), composer: inner.join("\n").trim() };
      }
    }
    break;
  }
  return { body: output, composer: null };
}

/** 入力欄の直上にあるエージェントの警告(今は Copilot の `! …` 行だけ)。無ければ null。 */
export function extractAgentNotice(output: string, agent: string | null): string | null {
  if (agent !== "copilot") {
    return null;
  }
  const { body } = splitComposer(output, agent);
  const lines = body.split(/\r?\n/).slice(-AUTH_SCAN_LINES);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const match = COPILOT_NOTICE_LINE.exec(lines[index] ?? "");
    if (match !== null) {
      return (match[1] ?? "").trim();
    }
  }
  return null;
}

/**
 * 入力欄に dispatch の指示文(または貼り付けの畳み表示)が送信されずに残っているか。
 * Codex は空の入力欄も含める: 待機中は placeholder("Ask Codex to do anything")が出るので、空は指示文を
 * 表示しないまま保持している状態(2026-11-23 / 12-05 実測)。Copilot の空の入力欄は待機中なので含めない。
 */
export function composerHoldsPrompt(output: string, agent: string | null): boolean {
  const { composer } = splitComposer(output, agent);
  if (composer === null) {
    return false;
  }
  if (composer === "" && agent === "codex") {
    return true;
  }
  return composer.startsWith(DISPATCH_PREAMBLE_HEAD) || HELD_PASTE_PATTERN.test(composer);
}

/** 最下部にターン実行中の表示があるか(activity が古いだけで動いている worker を除くため)。 */
export function looksLikeWorking(output: string): boolean {
  const tail = output.split(/\r?\n/).slice(-AUTH_SCAN_LINES).join("\n");
  return WORKING_PATTERN.test(tail);
}

/**
 * 出力末尾から認証切れを推定する(文言からの推定。確定ではない)。作業中の画面には使わない(呼び出し側で除外)。
 * 入力欄は見ない(残った指示文の中身で誤検知しないため)。共通の文言は入力欄を切り分けられたときだけ使う。
 */
export function detectAuthFailure(output: string, agent: string | null): { pattern: string } | null {
  const { body, composer } = splitComposer(output, agent);
  const scan = body.split(/\r?\n/).slice(-AUTH_SCAN_LINES).join("\n");
  const patterns = [
    ...(agent !== null ? (AGENT_AUTH_PATTERNS[agent] ?? []) : []),
    ...(composer !== null ? COMMON_AUTH_PATTERNS : []),
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(scan);
    if (match !== null) {
      return { pattern: match[0] };
    }
  }
  return null;
}

/**
 * turn_unobserved の原因を出力から推定する。submit_missing = 指示文が送信されずに入力欄に残っている
 * (Codex: 入力欄が空に見えるのに placeholder も出ていない、または指示文 / 貼り付けの畳み表示が見えている — 実測は前者)。
 */
export function classifyTurnUnobserved(output: string | null, agent: string | null): "submit_missing" | "unknown" {
  if (output === null) {
    return "unknown";
  }
  const { composer } = splitComposer(output, agent);
  if (composer === null) {
    return "unknown";
  }
  // 空の入力欄を submit_missing とみなすのは Codex だけ(composerHoldsPrompt)。Copilot の空の入力欄は待機中で、
  // 指示文が残っていれば枠内に見える。
  return composerHoldsPrompt(output, agent) ? "submit_missing" : "unknown";
}

/** worker 行(toWorkerRow)が「指示文は書き込まれたがターンが始まっていない」状態か。 */
export function isTurnUnobservedWorker(worker: JsonObject): boolean {
  return (
    worker["stageDetail"] === TURN_START_UNOBSERVED &&
    worker["activity"] !== "working" &&
    worker["status"] !== "completed" &&
    worker["status"] !== "failed" &&
    worker["liveness"] !== "exited"
  );
}

/**
 * Orca が turn_start_unobserved を付けないまま止まり得る worker か(HELD_PROMPT_AGENTS の input_accepted で作業していないもの)。
 * これだけでは止まっているとは言えない(ターンを終えて待機中も同じ値)。入力欄に指示文が残っているかで確かめる。
 */
export function isHeldPromptCandidate(worker: JsonObject): boolean {
  return (
    typeof worker["agent"] === "string" &&
    HELD_PROMPT_AGENTS.has(worker["agent"]) &&
    worker["stageDetail"] === INPUT_ACCEPTED &&
    worker["activity"] !== "working" &&
    worker["status"] !== "completed" &&
    worker["status"] !== "failed" &&
    worker["liveness"] !== "exited"
  );
}

function tailText(output: string): string {
  return output.length <= ATTENTION_READ_CHARS ? output : output.slice(-ATTENTION_READ_CHARS);
}

async function readAttentionOutput(client: OrcaClient, dispatchId: string): Promise<JsonObject> {
  try {
    return await client.workerRead({ dispatch: dispatchId, source: "terminal", limit: ATTENTION_READ_LINES });
  } catch (terminalError) {
    try {
      return await client.workerRead({ dispatch: dispatchId, source: "auto", limit: ATTENTION_READ_LINES });
    } catch {
      throw terminalError;
    }
  }
}

const APPROVAL_PROMPT_PATTERN =
  /do you want to proceed|requires approval|\(y\/n\)|\[y\/n\]|yes, and don.t ask again|allow (this|once)|❯\s*1\.\s*yes/i;

/** 出力末尾が承認プロンプトらしいか(文言からの推定。確定情報ではない)。 */
export function looksLikeApprovalPrompt(text: string): boolean {
  return APPROVAL_PROMPT_PATTERN.test(text.split("\n").slice(-12).join("\n"));
}

const PROMPT_FALLBACK_LINES = 8;
const PROMPT_LOOKBACK_LINES = 25;

/**
 * 出力末尾から承認依頼の部分だけを切り出す(無ければ null)。
 * 最後に承認文言に当たる行を探し、直前の実線(─)の区切りまで遡る。区切りが無ければ手前 8 行。
 * 点線(╌)の長い区切りは短くして返す。
 */
export function extractApprovalPrompt(text: string): string | null {
  const lines = text.split("\n");
  let hit = -1;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (APPROVAL_PROMPT_PATTERN.test(lines[i] ?? "")) {
      hit = i;
      break;
    }
  }
  if (hit < 0) {
    return null;
  }
  let start = Math.max(0, hit - PROMPT_FALLBACK_LINES);
  for (let i = hit; i >= Math.max(0, hit - PROMPT_LOOKBACK_LINES); i -= 1) {
    if (/^\s*─{10,}\s*$/.test(lines[i] ?? "")) {
      start = i + 1;
      break;
    }
  }
  return lines
    .slice(start)
    .map((line) => line.replace(/╌{4,}/g, "╌╌╌"))
    .join("\n")
    .trim();
}

/** 出力末尾のハッシュ。呼び出し側が前回値と比べて変化(= 動作中)を判定する。 */
export function outputHashOf(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

function observedAtIso(value: unknown): string | null {
  return typeof value === "number" && Number.isFinite(value) ? new Date(value).toISOString() : null;
}

function isPendingGate(gate: JsonObject): boolean {
  const status = pickString(gate, ["status", "state"]);
  return status === undefined || status.toLowerCase() === "pending";
}

/** check 応答からメッセージ配列を取り出す(テスト対象。実測のキーは result.messages[])。 */
export function extractMessages(result: JsonObject): JsonObject[] {
  const candidates = [result["messages"], result["items"], result["data"]];
  for (const candidate of candidates) {
    if (Array.isArray(candidate)) {
      return candidate.filter(
        (item): item is JsonObject => item !== null && typeof item === "object" && !Array.isArray(item),
      );
    }
  }
  return [];
}

/**
 * ask(type: question)の正規化行(テスト対象)。
 *
 * 実測の受信箱行(2026-10-22): `messages[]` はフラットで、`thread_id` が ask の
 * messageId(ask --resume はこの ID を使う)、`payload` は
 * `{ taskId, dispatchId, question, options }` の JSON 文字列、
 * `from_handle` に asker の dispatch(`dispatch:ctx_…`)が入る。
 */
export function toAskRow(message: JsonObject): JsonObject {
  const row: JsonObject = {
    messageId: pickString(message, ["thread_id", "threadId", "id"]) ?? null,
    threadId: pickString(message, ["thread_id", "threadId"]) ?? null,
    type: pickString(message, ["type"]) ?? null,
    subject: pickString(message, ["subject"]) ?? null,
    question: null,
    options: null,
    taskId: null,
    dispatchId: null,
    fromHandle: pickString(message, ["from_handle", "fromHandle"]) ?? null,
    toHandle: pickString(message, ["to_handle", "toHandle"]) ?? null,
    createdAt: pickString(message, ["created_at", "createdAt"]) ?? null,
    deliveredAt: pickString(message, ["delivered_at", "deliveredAt"]) ?? null,
  };
  const rawPayload = message["payload"];
  if (typeof rawPayload === "string" && rawPayload.length > 0) {
    try {
      const payload = JSON.parse(rawPayload);
      if (isJsonObject(payload)) {
        row["payload"] = payload;
        row["question"] = pickString(payload, ["question"]) ?? null;
        if (Array.isArray(payload["options"])) {
          row["options"] = payload["options"];
        }
        row["taskId"] = pickString(payload, ["taskId", "task_id"]) ?? null;
        row["dispatchId"] = pickString(payload, ["dispatchId", "dispatch_id"]) ?? null;
      } else {
        row["payload"] = rawPayload;
      }
    } catch {
      row["payload"] = rawPayload;
    }
  } else if (isJsonObject(rawPayload)) {
    row["payload"] = rawPayload;
    row["question"] = pickString(rawPayload, ["question"]) ?? null;
    if (Array.isArray(rawPayload["options"])) {
      row["options"] = rawPayload["options"];
    }
    row["taskId"] = pickString(rawPayload, ["taskId", "task_id"]) ?? null;
    row["dispatchId"] = pickString(rawPayload, ["dispatchId", "dispatch_id"]) ?? null;
  }
  return row;
}

/**
 * 呼び出し Run の受信箱から pending の ask(type: question)を読む。
 *
 * check は **Run バインドスコープ**(実測: 別 Run にバインドされた terminal から
 * `check --run <run>` は consumer_fenced)だが、poll は runMutation を通さず直接読む —
 * run-use で再バインドすると、渡された Run の担当(coordinator)を呼び出し元ターミナルが奪う
 * (2026-10-31 実測: 他人の Run を poll しただけで coordinator_handle が書き換わった)。
 * fenced / run_required は「このターミナルはその Run の担当ではない」として warnings に留める。
 * peek なので既読に触れない。他の失敗も poll を壊さず warnings に留める。
 */
export async function collectPendingAsks(
  client: OrcaClient,
  runId: string,
  warnings: string[],
): Promise<JsonObject[]> {
  try {
    const payload = unwrapResult(await client.check({ run: runId, mode: "peek", types: ["question"] }));
    return extractMessages(payload)
      .filter((message) => pickString(message, ["type"]) === "question")
      .map(toAskRow);
  } catch (error) {
    if (isBindingError(error)) {
      warnings.push(
        `ask の受信確認(check)をしていない: このターミナルは Run ${runId} の担当ではない(poll は run-use で担当を奪わない)。` +
          `ask が届いていても見えないので、Run の担当ターミナルで orca orchestration check --run ${runId} を確認する: ${failureLine(error)}`,
      );
      return [];
    }
    warnings.push(`ask の受信確認(check)に失敗: ${failureLine(error)}`);
    return [];
  }
}

/** poll 1 回で asker の受信箱(inbox --terminal dispatch:<id>)を読む ask 数の上限(並列)。 */
const MAX_ASK_DELIVERY_PROBES = 5;

export type AskDelivery = "unanswered" | "undelivered" | "received" | "unknown";

/** ask 行から asker の dispatch 受信箱(`dispatch:<id>`)を決める。payload.dispatchId 優先、無ければ from_handle。 */
function askerMailboxOf(ask: JsonObject): string | null {
  const dispatchId = typeof ask["dispatchId"] === "string" ? (ask["dispatchId"] as string) : null;
  if (dispatchId !== null && dispatchId.length > 0) {
    return dispatchId.startsWith("dispatch:") ? dispatchId : `dispatch:${dispatchId}`;
  }
  const from = typeof ask["fromHandle"] === "string" ? (ask["fromHandle"] as string) : null;
  return from !== null && from.startsWith("dispatch:") ? from : null;
}

/**
 * asker 受信箱の行から、その ask(thread_id = messageId)への回答の配達状態を判定する(テスト対象)。
 *
 * 実測(2026-11-08、`inbox --terminal dispatch:<id> --full --json`): 回答は
 * `{ type: "status", from_handle: "run:<親Run>", thread_id: <ask の messageId>, read: 0|1, delivered_at }`。
 * 配達されなかった回答は `read: 0` / `delivered_at: null` のまま残り(Orca 1.4.250〜1.4.253 の不具合:
 * Run の coordinator を兼ねる terminal には dispatch 宛てのメールを配達しない)、
 * asker が `ask --resume` で読むと `read: 1` になる。簡易表示(--full 無し)は `handled` を返す。
 */
export function classifyAskDelivery(messageId: string, mailboxRows: JsonObject[]): AskDelivery {
  const answers = mailboxRows.filter(
    (row) =>
      pickString(row, ["thread_id", "threadId"]) === messageId &&
      pickString(row, ["id"]) !== messageId &&
      (pickString(row, ["from_handle", "fromHandle", "from"]) ?? "").startsWith("run:"),
  );
  if (answers.length === 0) {
    return "unanswered";
  }
  const isRead = (row: JsonObject): boolean =>
    row["read"] === 1 || row["read"] === true || row["handled"] === true;
  return answers.some(isRead) ? "received" : "undelivered";
}

/**
 * pending に見える ask ごとに asker の受信箱を読み、回答済みかどうかを確かめる(読み取りのみ)。
 *
 * 背景(2026-11-07 / 11-08 実測・Orca 1.4.250、1.4.253 のソースでも同じ): reply 後も ask 行は
 * 呼び出し Run の受信箱で unread のまま残り、poll は decision_gate を出し続ける。一方で回答は
 * asker の dispatch 受信箱に未読で残り、子 Run の coordinator を兼ねる Commander には wake が届かない。
 * ここで「回答済み・未読(undelivered)」「回答済み・既読(received)」を見分ける。
 * inbox はバインドスコープではない(実測: 担当外の terminal から読めた)ので run-use は要らない。
 * 失敗は unknown(= 従来どおり pending 扱い)にして warnings に留める。
 */
export async function classifyAskDeliveries(
  client: OrcaClient,
  asks: JsonObject[],
  warnings: string[],
): Promise<Map<string, AskDelivery>> {
  const result = new Map<string, AskDelivery>();
  if (asks.length === 0 || typeof (client as { inbox?: unknown }).inbox !== "function") {
    return result;
  }
  const targets = asks
    .map((ask) => ({
      messageId: typeof ask["messageId"] === "string" ? (ask["messageId"] as string) : null,
      mailbox: askerMailboxOf(ask),
    }))
    .filter((target): target is { messageId: string; mailbox: string } =>
      target.messageId !== null && target.mailbox !== null,
    );
  if (targets.length > MAX_ASK_DELIVERY_PROBES) {
    warnings.push(
      `pending の ask が ${targets.length} 件あり、回答の配達確認は先頭 ${MAX_ASK_DELIVERY_PROBES} 件だけ行いました`,
    );
  }
  const probed = targets.slice(0, MAX_ASK_DELIVERY_PROBES);
  // 同じ asker の受信箱は 1 回だけ読む
  const mailboxes = [...new Set(probed.map((target) => target.mailbox))];
  const rowsByMailbox = new Map<string, JsonObject[] | null>();
  await Promise.all(
    mailboxes.map(async (mailbox) => {
      try {
        const payload = unwrapResult(await client.inbox({ terminal: mailbox, full: true }));
        rowsByMailbox.set(mailbox, extractMessages(payload));
      } catch (error) {
        rowsByMailbox.set(mailbox, null);
        warnings.push(`ask の回答配達の確認(inbox --terminal ${mailbox})に失敗: ${failureLine(error)}`);
      }
    }),
  );
  for (const target of probed) {
    const rows = rowsByMailbox.get(target.mailbox);
    result.set(target.messageId, rows === null || rows === undefined ? "unknown" : classifyAskDelivery(target.messageId, rows));
  }
  return result;
}

/**
 * blocked の理由を kind 別に集める(読み取りのみ)。
 * gate / task_report は task-list と gate-list の内容だけで決まる。agent_prompt は worker-read を足す。
 */
export async function collectBlockedReasons(
  client: OrcaClient,
  input: {
    state: JobState;
    tasks: JsonObject[];
    gates: JsonObject[];
    /** 呼び出し Run の受信箱に届いた pending の ask(type: question)。 */
    asks: JsonObject[];
    /** 回答済みだが asker が読んでいない ask(classifyAskDeliveries の undelivered)。 */
    undeliveredAsks?: JsonObject[];
    workers: JsonObject[];
    rootTaskId: string;
  },
  warnings: string[],
): Promise<JsonObject[]> {
  const reasons: JsonObject[] = [];
  const undeliveredAsks = input.undeliveredAsks ?? [];

  for (const ask of undeliveredAsks) {
    const messageId = typeof ask["messageId"] === "string" ? (ask["messageId"] as string) : "<messageId>";
    reasons.push({
      kind: "ask_undelivered",
      taskId: ask["taskId"] ?? null,
      summary: `ask ${messageId} は回答済みだが asker が回答を読んでいない(Orca の wake が届いていない)。asker の pane で ask --resume ${messageId} を実行させる`,
      detail: {
        messageId: ask["messageId"] ?? null,
        question: ask["question"] ?? null,
        fromHandle: ask["fromHandle"] ?? null,
        createdAt: ask["createdAt"] ?? null,
        recoveryCommand: `orca orchestration ask --resume ${messageId} --json`,
      },
    });
  }

  for (const ask of input.asks) {
    reasons.push({
      kind: "ask",
      taskId: ask["taskId"] ?? null,
      summary: ask["question"] ?? ask["subject"] ?? null,
      // ask の回答手段は reply(メッセージ経路)。gate-list に ask は現れない(実測)。
      detail: {
        messageId: ask["messageId"] ?? null,
        threadId: ask["threadId"] ?? null,
        question: ask["question"] ?? null,
        options: ask["options"] ?? null,
        fromHandle: ask["fromHandle"] ?? null,
        createdAt: ask["createdAt"] ?? null,
      },
    });
  }

  for (const gate of input.gates.filter(isPendingGate)) {
    reasons.push({
      kind: "gate",
      taskId: gate["taskId"] ?? null,
      summary: gate["question"] ?? null,
      // runId を添える: gate-resolve には --run が無く、orca_resolve_gate は run 必須。
      // 呼び出し側が blockedReasons だけで解決に必要な Run を決められるようにする。
      detail: { gateId: gate["id"] ?? null, runId: gate["runId"] ?? null, options: gate["options"] ?? null },
    });
  }

  for (const task of input.tasks) {
    if (mapTaskState(pickString(task, ["status", "state", "taskStatus"])) !== "blocked") {
      continue;
    }
    const report = preview(typeof task["result"] === "string" ? task["result"].trim() : null, MAX_REASON_TEXT);
    if (report !== null && report !== "") {
      reasons.push({ kind: "task_report", taskId: pickString(task, ID_KEYS) ?? null, summary: report });
    }
  }

  // 終端(completed / failed)や exited の worker に残った attention は拾わない。
  // Orca が requiresAction を立てない承認プロンプトもあるので、activity が waiting の worker も候補にし、
  // 出力末尾がプロンプトらしいときだけ採用する(flagged = Orca が attention を立てたもの)
  // ask が pending の asker の worker は二重掲載しない(ask が一次情報。asker は回答までブロック中)。
  const askTaskIds = new Set(
    [...input.asks, ...undeliveredAsks]
      .map((ask) => (typeof ask["taskId"] === "string" ? ask["taskId"] : undefined))
      .filter((value): value is string => value !== undefined),
  );
  const live = input.workers.filter(
    (worker) =>
      worker["status"] !== "completed" &&
      worker["status"] !== "failed" &&
      worker["liveness"] !== "exited" &&
      !askTaskIds.has(worker["taskId"] as string),
  );
  // 指示文を受け付けたのにターンが始まっていない worker(turn_start_unobserved)。worker-list の値だけで候補が決まり、
  // 原因の推定にだけ出力末尾を読む(専用の枠)。attention が立っている worker は下の agent_prompt に任せる。
  // Copilot は turn_start_unobserved を付けられずに止まる(input_accepted のまま)ので、その候補は入力欄に指示文が
  // 残っていると確かめられたときだけ扱う(読めない・空なら下の agent_prompt に任せる)。読む枠は共通(Orca の印がある方が先)。
  const turnHandled = new Set<string>();
  let turnReads = 0;
  const notFlagged = live.filter((row) => row["requiresAttention"] !== true);
  const turnCandidates = [
    ...notFlagged.filter(isTurnUnobservedWorker).map((worker) => ({ worker, held: false })),
    ...notFlagged.filter(isHeldPromptCandidate).map((worker) => ({ worker, held: true })),
  ];
  for (const { worker, held } of turnCandidates) {
    const dispatchId = typeof worker["dispatchId"] === "string" ? (worker["dispatchId"] as string) : undefined;
    const agent = typeof worker["agent"] === "string" ? (worker["agent"] as string) : null;
    let output: string | null = null;
    if (dispatchId !== undefined && turnReads < MAX_TURN_READS) {
      turnReads += 1;
      try {
        output = extractOutputText(unwrapResult(await readAttentionOutput(client, dispatchId))).text;
      } catch (error) {
        if (!held) {
          warnings.push(`worker ${dispatchId} の出力取得に失敗(turn_unobserved の原因推定): ${failureLine(error)}`);
        }
      }
    }
    if (held && (output === null || !composerHoldsPrompt(output, agent))) {
      continue;
    }
    if (dispatchId !== undefined) {
      turnHandled.add(dispatchId);
    }
    // activity は hooks 由来で遅れることがある。画面が作業中なら動いている(何も出さない)。
    if (output !== null && looksLikeWorking(output)) {
      continue;
    }
    const notice = output === null ? null : extractAgentNotice(output, agent);
    const base: JsonObject = {
      dispatchId: dispatchId ?? null,
      agent,
      terminalHandle: worker["terminalHandle"] ?? null,
      stage: worker["stageDetail"] ?? null,
      activity: worker["activity"] ?? null,
      observedAt: worker["observedAt"] ?? null,
      outputTail: output === null ? null : tailText(output),
      outputHash: output === null ? null : outputHashOf(output),
      ...(notice !== null ? { agentNotice: notice } : {}),
    };
    const auth = output === null ? null : detectAuthFailure(output, agent);
    if (auth !== null) {
      // ログインできていなければ Enter を押しても進まないので、submit_missing より先に出す
      reasons.push({
        kind: "agent_auth",
        taskId: worker["taskId"] ?? null,
        summary: `worker ${dispatchId ?? "?"}(${agent ?? "agent 不明"})の認証が切れている可能性(${auth.pattern})`,
        detail: { ...base, matchedPattern: auth.pattern, turnUnobserved: true },
      });
      continue;
    }
    if (output !== null && looksLikeApprovalPrompt(splitComposer(output, agent).body)) {
      reasons.push({
        kind: "agent_prompt",
        taskId: worker["taskId"] ?? null,
        summary: `worker ${dispatchId ?? "?"} が起動直後に入力待ち(承認・確認の画面)`,
        detail: { ...base, looksLikePrompt: true, turnUnobserved: true },
      });
      continue;
    }
    const suspectedCause = classifyTurnUnobserved(output, agent);
    reasons.push({
      kind: "turn_unobserved",
      taskId: worker["taskId"] ?? null,
      summary:
        suspectedCause === "submit_missing"
          ? `worker ${dispatchId ?? "?"}(${agent ?? "agent 不明"})の指示文が送信されていない可能性。pane で Enter を 1 回押す`
          : `worker ${dispatchId ?? "?"}(${agent ?? "agent 不明"})が指示文を受け付けたが作業を始めていない。pane を確認する`,
      detail: { ...base, suspectedCause },
    });
  }

  const isSuspect = (worker: JsonObject): boolean =>
    worker["requiresAttention"] === true || worker["activity"] === "waiting";
  // flagged → waiting → その他の順。agentWait は Orca 自身の判定なので、従来の候補(flagged / waiting)以外の
  // 生存 worker にも問い合わせる(Orca が requiresAction を立てない承認プロンプトを拾うため)。
  const ordered = live.filter((worker) => !turnHandled.has(worker["dispatchId"] as string)).sort(
    (a, b) =>
      Number(b["requiresAttention"] === true) - Number(a["requiresAttention"] === true) ||
      Number(b["activity"] === "waiting") - Number(a["activity"] === "waiting"),
  );
  const gateFound = reasons.some((reason) => reason["kind"] === "gate");
  if (ordered.length > 0 && (input.state === "blocked" || !gateFound)) {
    const waits = await probeAgentWaits(client, ordered, warnings);
    let reads = 0;
    for (const worker of ordered) {
      const flagged = worker["requiresAttention"] === true;
      const dispatchId = typeof worker["dispatchId"] === "string" ? (worker["dispatchId"] as string) : undefined;
      const wait = dispatchId === undefined ? undefined : waits.get(dispatchId);
      // agentWait: null は「Orca が見て待ちは無かった」。文言推定より Orca の判定を優先して捨てる。
      // フィールド無し(見ていない / 問い合わせ失敗 / 上限外)は従来の推定に任せる(待っていない証拠ではない)。
      if (wait === null) {
        continue;
      }
      if (wait === undefined && !isSuspect(worker)) {
        continue;
      }
      let output: string | null = null;
      if (dispatchId !== undefined && reads < MAX_ATTENTION_READS) {
        reads += 1;
        try {
          const read = unwrapResult(await readAttentionOutput(client, dispatchId));
          const text = extractOutputText(read).text;
          output = text === null ? null : text.length <= ATTENTION_READ_CHARS ? text : text.slice(-ATTENTION_READ_CHARS);
        } catch (error) {
          warnings.push(
            `worker ${dispatchId} の出力取得に失敗: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      // 作業途中の認証切れ(ターン開始は観測済みなので turn_unobserved には当たらない)。作業中の画面には
      // かけない(ツール出力の 401 などで誤検知するため)。承認プロンプトより先に出す(直さないと進まない)。
      const agent = typeof worker["agent"] === "string" ? (worker["agent"] as string) : null;
      const auth = output === null || looksLikeWorking(output) ? null : detectAuthFailure(output, agent);
      if (auth !== null && output !== null) {
        reasons.push({
          kind: "agent_auth",
          taskId: worker["taskId"] ?? null,
          summary: `worker ${dispatchId ?? "?"}(${agent ?? "agent 不明"})の認証が切れている可能性(${auth.pattern})`,
          detail: {
            dispatchId: dispatchId ?? null,
            agent,
            terminalHandle: worker["terminalHandle"] ?? null,
            matchedPattern: auth.pattern,
            turnUnobserved: false,
            outputTail: output,
            outputHash: outputHashOf(output),
            observedAt: worker["observedAt"] ?? null,
            activity: worker["activity"] ?? null,
          },
        });
        continue;
      }
      if (wait === undefined && !flagged && (output === null || !looksLikeApprovalPrompt(output))) {
        continue;
      }
      const detail: JsonObject = {
        dispatchId: dispatchId ?? null,
        outputTail: output === null ? null : (extractApprovalPrompt(output) ?? output),
        outputHash: output === null ? null : outputHashOf(output),
        looksLikePrompt: output === null ? null : looksLikeApprovalPrompt(output),
        observedAt: worker["observedAt"] ?? null,
        activity: worker["activity"] ?? null,
      };
      if (wait !== undefined) {
        // Orca の判定根拠(source: hook / prompt-text / title、reason / since)をそのまま添える
        detail["agentWait"] = wait;
      }
      reasons.push({
        kind: "agent_prompt",
        taskId: worker["taskId"] ?? null,
        summary:
          wait !== undefined
            ? `worker ${dispatchId ?? "?"} が人間の入力待ち(Orca 判定: ${String(wait["source"] ?? "unknown")}${typeof wait["reason"] === "string" ? ` / ${wait["reason"]}` : ""})`
            : `worker ${dispatchId ?? "?"} が入力待ち: categories=${JSON.stringify(worker["attentionCategories"] ?? [])}, activity=${worker["activity"] ?? "unknown"}`,
        detail,
      });
    }
  }

  const stuckChild = input.tasks.some(
    (task) => mapTaskState(pickString(task, ["status", "state", "taskStatus"])) === "blocked",
  );
  if (reasons.length === 0 && (input.state === "blocked" || stuckChild)) {
    reasons.push({
      kind: "unknown",
      taskId: null,
      summary: "blocked だが gate / 報告 / attention のいずれも見つからない",
    });
  }
  // taskId が対象タスク(= Commander)なら commander、それ以外(子タスク)は child
  return reasons.map((reason) => ({
    ...reason,
    role: reason["taskId"] === null || reason["taskId"] === input.rootTaskId ? "commander" : "child",
  }));
}

function primaryBlockedKind(reasons: JsonObject[]): BlockedKind | undefined {
  return BLOCKED_KIND_ORDER.find((kind) => reasons.some((reason) => reason["kind"] === kind));
}

/** state に応じた次のアクション(呼び出し側が迷わないための手掛かり)。 */
export function nextActionHint(
  state: JobState,
  phase: JobPhase,
  workerCount = 0,
  blockedKind?: BlockedKind,
): string {
  if (blockedKind !== undefined && (state === "blocked" || state === "running" || state === "unknown")) {
    return BLOCKED_HINTS[blockedKind];
  }
  switch (state) {
    case "queued":
      // dispatch が無い queued は「Commander が起動していない」= 放置しても進まない。
      // worker-start 失敗(repo_not_found など)がここに着地するので、次の手を明示する。
      return workerCount === 0
        ? "Commander が未起動(dispatch 無し)。delegate の warnings を確認し、必要なら repo / commanderAgent を直して delegate し直すか orca_cancel_task で止める(放置すると queued のまま)"
        : "poll again; dispatch が未完了なら orca_get_task_status を再試行";
    case "running":
      return "poll again with orca_get_task_status";
    case "blocked":
      return phase === "decision_gate"
        ? "判断ゲートが pending(gates を参照)。承認/却下は orca_resolve_gate({ gateId, resolution, run }) で、run には gates[].runId を使う(sub-run のゲートは呼び出し元 Run と違う Run に属する)"
        : "poll again with orca_get_task_status";
    case "completed":
      return "call orca_get_task_result";
    case "failed":
    case "cancelled":
      // 終わった worker の terminal は retained のまま残る(readiness で落ちた起動の空 pane も)。
      return "call orca_get_task_result for the failure detail。残った worker の pane は orca_release_task で閉じる(workerReportPending が true の間は報告待ちなので閉じない)";
    default:
      return "poll again with orca_get_task_status";
  }
}

function preview(value: unknown, maxChars: number): string | null {
  if (typeof value !== "string") {
    return null;
  }
  return value.length <= maxChars ? value : `${value.slice(0, maxChars)}…`;
}

/** task-list 応答から対象タスク 1 件を探す(見つからなければ JobError)。 */
export function findTaskById(payload: JsonObject, taskId: string): JsonObject {
  const tasks = extractTasks(unwrapResult(payload));
  const found = tasks.find((task) => pickString(task, ID_KEYS) === taskId);
  if (found === undefined) {
    throw new JobError(
      "task_not_found",
      `タスク ${taskId} が見つかりません(run 指定が正しいか確認してください)`,
      { taskId, taskCount: tasks.length },
    );
  }
  return found;
}

/**
 * task-list 応答から対象タスクの**直接の子タスク**を取り出す。
 * Commander が task-create で分解した subtask は `parent_id` に親の ID を持つので、
 * poll 1 回で「Commander の下で何が起きているか」まで見せる(追加の CLI 呼び出しは不要)。
 */
export function findChildTasks(payload: JsonObject, taskId: string): JsonObject[] {
  const tasks = extractTasks(unwrapResult(payload));
  return tasks.filter((task) => pickString(task, ["parent_id", "parentId"]) === taskId);
}

/** 子タスクの応答を 1 行に正規化する(テスト対象)。 */
export function toChildRow(child: JsonObject, workers: JsonObject[], sourceRunId?: string | null): JsonObject {
  const rawStatus = pickString(child, ["status", "state", "taskStatus"]);
  return {
    taskId: pickString(child, ID_KEYS) ?? null,
    title: pickString(child, TITLE_KEYS) ?? null,
    state: taskRowState(child),
    rawStatus: rawStatus ?? null,
    workers,
    resultPreview: preview(child["result"], 200),
    createdAt: child["created_at"] ?? child["createdAt"] ?? null,
    completedAt: child["completed_at"] ?? child["completedAt"] ?? null,
    // Commander が sub-run を作った場合、その子タスクは呼び出し元 Run には現れない。
    // どの Run から拾ったかを正直に載せる(呼び出し側が poll / cancel で使える)。
    sourceRunId: sourceRunId ?? null,
  };
}

/* ---------------------------------------------------------------------------
 * sub-run 観測(Commander が `run-create` で子 Run を作った場合の復元)
 *
 * 実測(2026-10-13 / orca 1.4.222):
 *  - Commander は自分の terminal から `run-create` を実行し、sub-run を作る。
 *    その `coordinator_handle` は **Commander の terminal handle そのもの**。
 *  - sub-run 内のタスクは `parent_id` が **sub-run 内で作った新しい root** を指す
 *    (呼び出し元 Run の Commander task を指さない)。だから `parent == taskId` だけ
 *    では 1 件も見つからない → 照合は handle 経由が正しい。
 *  - task-list は run スコープなので、呼び出し元 Run の poll / cancel は sub-run を丸ごと見失う。
 * --------------------------------------------------------------------------- */

/** 1 poll / cancel で照合する sub-run の上限(CLI 呼び出し数の抑制)。 */
export const MAX_SUB_RUNS = 3;
/** run-list から読む行数(応答は keyset cursor 付きの作成順)。 */
const SUB_RUN_SCAN_LIMIT = 50;
/** run-list のページング上限(1 ページ 50 件 × 5 = 250 行。live で 60+ 件の実測あり)。 */
const MAX_SCAN_PAGES = 5;
/** worker-list のページング上限(1 ページ 100 件 × 3)。実測で page.hasMore / nextCursor あり。 */
const MAX_WORKER_PAGES = 3;
/** 対象タスクよりこれ以前に作られた run は除外する(TZ 表記ゆれ吸収用の安全策)。 */
const SUB_RUN_CREATED_SKEW_MS = 24 * 60 * 60 * 1000;

const RUN_ID_KEYS = ["runId", "run_id", "id"] as const;
const COORDINATOR_HANDLE_KEYS = ["coordinator_handle", "coordinatorHandle"] as const;
const CREATED_BY_HANDLE_KEYS = ["created_by_terminal_handle", "createdByTerminalHandle"] as const;

/** run-list / run-show 応答から run 配列(単一オブジェクトも含む)を取り出す。 */
export function extractRuns(payload: JsonObject): JsonObject[] {
  const source = unwrapResult(payload);
  const raw = source["runs"] ?? source["items"];
  if (Array.isArray(raw)) {
    return raw.filter(isJsonObject);
  }
  const single = source["run"];
  return isJsonObject(single) ? [single] : [];
}

/** run 行を Job API 用の 1 行に正規化する(テスト対象)。 */
export function toRunRow(run: JsonObject): JsonObject {
  return {
    runId: pickString(run, RUN_ID_KEYS) ?? null,
    objective: pickString(run, ["objective"]) ?? null,
    coordinatorHandle: pickString(run, COORDINATOR_HANDLE_KEYS) ?? null,
    createdAt: run["created_at"] ?? run["createdAt"] ?? null,
    updatedAt: run["updated_at"] ?? run["updatedAt"] ?? null,
  };
}

function toEpoch(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value !== "string" || value.length === 0) {
    return undefined;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * run-list から Commander 配下の sub-run を拾う(テスト対象)。
 *
 * 照合キーは `coordinator_handle`(= その Run を作成した coordinator の terminal handle)。
 *  - handle 無しは照合不能なので落とす(実測で 5 件中 2 件が null)。
 *  - 呼び出し元 Run 自身は除外する。
 *  - handle が Commander のもの(対象タスクの assignee / worker terminal)と一致しないものは除外。
 *  - 対象タスクより 24 分以上前に作られた run は除外する(terminal 再利用で古い Run が
 *    同じ handle を持つ事故を避ける。task-list の created_at はローカル表記、run-list は
 *    UTC 表記なので厳密比較はしない)。
 */
export function matchSubRuns(
  runs: JsonObject[],
  input: {
    callerRunId: string | null;
    handles: readonly string[];
    taskCreatedAt?: unknown;
    /** 呼び出し元の Commander task。指定すると coordinator_handle が null の Run をマーカーで拾う。 */
    callerTaskId?: string | null;
  },
  limit: number = MAX_SUB_RUNS,
): JsonObject[] {
  const handles = new Set(input.handles.filter((handle) => typeof handle === "string" && handle.length > 0));
  if (handles.size === 0) {
    return [];
  }
  const taskEpoch = toEpoch(input.taskCreatedAt);
  const floor = taskEpoch === undefined ? undefined : taskEpoch - SUB_RUN_CREATED_SKEW_MS;

  const matched: JsonObject[] = [];
  for (const run of runs) {
    const row = toRunRow(run);
    const runId = row["runId"];
    const handle = row["coordinatorHandle"];
    if (typeof runId !== "string") {
      continue;
    }
    if (input.callerRunId !== null && runId === input.callerRunId) {
      continue; // 呼び出し元 Run 自身
    }
    let matchedBy: "handle" | "marker";
    if (typeof handle === "string") {
      if (!handles.has(handle)) {
        continue;
      }
      matchedBy = "handle";
    } else if (markerPointsToJob(row["objective"], input.callerRunId, input.callerTaskId)) {
      // Commander の terminal が閉じると Orca は sub-run の coordinator_handle を null に書き換える
      // (2026-11-08 E2E 実測: cancel 後の run_0d6a7b5964fd は coordinator_handle: null / consumer_generation 3)。
      // handle では二度と照合できないので、objective マーカー(run と task の両方一致)を発見の候補にする。
      // マーカーは誰でも書けるので、所有は classifySubRunOwnership が root の来歴で確かめる。
      matchedBy = "marker";
    } else {
      continue; // handle 無し + マーカーも一致しない = 照合不能
    }
    const created = toEpoch(row["createdAt"]);
    if (created !== undefined && floor !== undefined && created < floor) {
      continue;
    }
    matched.push({ ...row, matchedBy });
  }
  return matched.slice(0, limit);
}

/** objective マーカーが呼び出し元の run と task の**両方**を指すか(task 省略のマーカーは数えない)。 */
function markerPointsToJob(objective: unknown, callerRunId: string | null, callerTaskId: string | null | undefined): boolean {
  if (callerRunId === null || typeof callerTaskId !== "string" || callerTaskId.length === 0) {
    return false;
  }
  const marker = parseParentMarker(objective);
  return marker !== null && marker.runId === callerRunId && marker.taskId === callerTaskId;
}

/**
 * sub-run の root 配列から「Commander が作った root」を 1 件に絞る(複数 root は信頼度を落とす)。
 * 実測では 1 件(task_a9c5f6f06805)。複数ある = 同一 handle が複数の job を作っている可能性。
 */
/* ---------------------------------------------------------------------------
 * sub-run の所有関係(review9 §4 / §6 の方針)
 *
 * handle 一致だけでは破壊的操作の対象にしない。実測で使えた来歴(1.4.222):
 *   task 行  : created_by_terminal_handle / created_by_pane_key(tabId:leafId)
 *              created_by_process_incarnation(ptyId:incarnationId)
 *   terminal : handle / tabId / leafId / ptyId / incarnationId
 * 実測一致(run_8d1d20524d42 の root と Commander terminal):
 *   created_by_pane_key          == tabId:leafId
 *   created_by_process_incarnation == ptyId:incarnationId
 * objective のマーカーは誰でも書けるので「発見の候補」に留め、来歴と組み合わせて判定する。
 * --------------------------------------------------------------------------- */

/** Commander Prompt に書き込む objective マーカーの接頭辞(両者は同じ文言を使う)。 */
export const SUB_RUN_MARKER_PREFIX = "orca-mcp-parent:";

const PANE_KEY_KEYS = ["created_by_pane_key", "createdByPaneKey"] as const;
const PROCESS_INCARNATION_KEYS = ["created_by_process_incarnation", "createdByProcessIncarnation"] as const;

export type SubRunOwnership = "verified" | "probable" | "unverified" | "conflicting";

/** 来歴照合に使う terminal 1 行の identity(terminal list から作る)。 */
export interface TerminalIdentity {
  handle: string;
  tabId: string | null;
  leafId: string | null;
  ptyId: string | null;
  incarnationId: string | null;
}

/** terminal list 応答から handle → identity の対応表を作る(テスト対象)。 */
export function buildTerminalIdentities(payload: JsonObject): Map<string, TerminalIdentity> {
  const source = unwrapResult(payload);
  const raw = source["terminals"] ?? source["items"];
  const rows = Array.isArray(raw) ? raw.filter(isJsonObject) : [];
  const identities = new Map<string, TerminalIdentity>();
  for (const row of rows) {
    const handle = pickString(row, ["handle", "terminalHandle", "terminal_handle"]);
    if (handle === undefined) {
      continue;
    }
    identities.set(handle, {
      handle,
      tabId: pickString(row, ["tabId", "tab_id"]) ?? null,
      leafId: pickString(row, ["leafId", "leaf_id"]) ?? null,
      ptyId: pickString(row, ["ptyId", "pty_id"]) ?? null,
      incarnationId: pickString(row, ["incarnationId", "incarnation_id"]) ?? null,
    });
  }
  return identities;
}

/**
 * Commander の dispatch 記録から handle → 来歴の対応表を作る(テスト対象)。
 *
 * Commander の terminal が閉じると terminal list から消え、来歴を照合できなくなる(2026-11-08 E2E 実測:
 * cancel 後の poll / release で sub-run が見えなくなった)。dispatch 記録は閉じた後も残り、
 * Orca が dispatch 時に書いた `assignee_pane_key` / `process_incarnation` を持つ。値の書式は task 行の
 * `created_by_pane_key` / `created_by_process_incarnation` と同じ(同日実測で sub-run root と文字列一致)。
 * どちらも Orca が書く値で、エージェントが書き換えられる欄ではない。
 */
export function buildDispatchIdentities(payload: JsonObject): Map<string, ProvenanceAnchor> {
  const anchors = new Map<string, ProvenanceAnchor>();
  for (const dispatch of extractDispatches(payload)) {
    const handle = pickString(dispatch, ["assignee_handle", "assigneeHandle"]);
    if (handle === undefined || anchors.has(handle)) {
      continue;
    }
    anchors.set(handle, {
      paneKey: pickString(dispatch, ["assignee_pane_key", "assigneePaneKey"]) ?? null,
      incarnation: pickString(dispatch, ["process_incarnation", "processIncarnation"]) ?? null,
      source: "dispatch",
    });
  }
  return anchors;
}

/** 来歴照合の基準 1 件(terminal list か Commander の dispatch 記録から作る)。 */
export interface ProvenanceAnchor {
  paneKey: string | null;
  incarnation: string | null;
  source: "terminal" | "dispatch";
}

function anchorFromTerminal(identity: TerminalIdentity): ProvenanceAnchor {
  return {
    paneKey: identity.tabId !== null && identity.leafId !== null ? `${identity.tabId}:${identity.leafId}` : null,
    incarnation:
      identity.ptyId !== null && identity.incarnationId !== null ? `${identity.ptyId}:${identity.incarnationId}` : null,
    source: "terminal",
  };
}

/**
 * objective へ書き込まれた親 Job マーカーを取り出す(テスト対象)。
 *
 * 書式: `orca-mcp-parent: run=<runId> task=<taskId>`(task 省略可)。
 * マーカーは**誰でも書ける**ので、これだけで所有を確定してはならない(review9 §4)。
 */
export function parseParentMarker(objective: unknown): { runId: string | null; taskId: string | null } | null {
  if (typeof objective !== "string") {
    return null;
  }
  const index = objective.indexOf(SUB_RUN_MARKER_PREFIX);
  if (index < 0) {
    return null;
  }
  const tail = objective.slice(index + SUB_RUN_MARKER_PREFIX.length, index + SUB_RUN_MARKER_PREFIX.length + 200);
  const run = /run\s*=\s*([A-Za-z0-9_-]+)/.exec(tail);
  const task = /task\s*=\s*([A-Za-z0-9_-]+)/.exec(tail);
  return { runId: run?.[1] ?? null, taskId: task?.[1] ?? null };
}

export interface OwnershipVerdict {
  ownership: SubRunOwnership;
  cancelEligible: boolean;
  verificationReasons: string[];
  source: "explicit" | "provenance" | "handle" | "none";
}

/**
 * sub-run の所有関係を判定する(テスト対象)。
 *
 * verified  : coordinator_handle 一致 + pane key / incarnation の 2 系統が一致、矛盾なし
 * probable  : handle 一致のみ(来歴の確認が取れない)= 破壊的操作には使わない
 * unverified: handle 一致が取れない / root が 0 件
 * root が複数(座分離契約の横並び root)なら全 root を個別に照合し、全件が 2 系統一致したときだけ verified。
 * conflicting: 来歴が矛盾する、またはマーカーが別の Run を指す
 */
export function classifySubRunOwnership(input: {
  run: JsonObject;
  roots: JsonObject[];
  handles: readonly string[];
  callerRunId: string | null;
  terminals: Map<string, TerminalIdentity>;
  /** Commander の dispatch 記録の来歴(terminal list に Commander が居ないときの照合先)。 */
  dispatchIdentities?: Map<string, ProvenanceAnchor>;
  /** 呼び出し元の Commander task(マーカーの task 照合と、handle が null の Run の発見条件)。 */
  callerTaskId?: string | null;
}): OwnershipVerdict {
  const coordinator = pickString(input.run, COORDINATOR_HANDLE_KEYS);
  const marker = parseParentMarker(input.run["objective"]);
  const reasons: string[] = [];
  let handle: string;
  if (typeof coordinator === "string") {
    if (!input.handles.includes(coordinator)) {
      return {
        ownership: "unverified",
        cancelEligible: false,
        verificationReasons: ["coordinator_handle が Commander の handle と一致しない"],
        source: "none",
      };
    }
    handle = coordinator;
    reasons.push("coordinator_handle 一致");
  } else {
    // Commander の terminal が閉じて coordinator_handle が null になった Run(2026-11-08 E2E 実測)。
    // マーカーが run / task の両方を指すときだけ候補にし、handle は root の作成者(= Commander の handle)で代える。
    if (!markerPointsToJob(input.run["objective"], input.callerRunId, input.callerTaskId)) {
      return {
        ownership: "unverified",
        cancelEligible: false,
        verificationReasons: ["coordinator_handle が null で、objective マーカーも呼び出し元の run / task を指さない"],
        source: "none",
      };
    }
    const creator = input.roots
      .map((root) => pickString(root, CREATED_BY_HANDLE_KEYS))
      .find((value): value is string => value !== undefined && input.handles.includes(value));
    if (creator === undefined) {
      return {
        ownership: "unverified",
        cancelEligible: false,
        verificationReasons: [
          "coordinator_handle が null(Commander の terminal が閉じた後)",
          "objective マーカーの親 run / task が一致",
          "root が特定できない(0 件)",
        ],
        source: "explicit",
      };
    }
    handle = creator;
    reasons.push("coordinator_handle が null(Commander の terminal が閉じた後)、root の作成者が Commander の handle と一致");
  }

  if (marker !== null) {
    if (input.callerRunId !== null && marker.runId !== null && marker.runId !== input.callerRunId) {
      return {
        ownership: "conflicting",
        cancelEligible: false,
        verificationReasons: [...reasons, `objective のマーカーが別の Run(${marker.runId})を指す`],
        source: "explicit",
      };
    }
    if (
      typeof input.callerTaskId === "string" &&
      marker.taskId !== null &&
      marker.taskId !== input.callerTaskId
    ) {
      return {
        ownership: "conflicting",
        cancelEligible: false,
        verificationReasons: [...reasons, `objective のマーカーが別の task(${marker.taskId})を指す`],
        source: "explicit",
      };
    }
    reasons.push(marker.taskId !== null ? "objective マーカーの親 run / task が一致" : "objective マーカーの親 Run が一致");
  }

  if (input.roots.length === 0) {
    return {
      ownership: "unverified",
      cancelEligible: false,
      verificationReasons: [...reasons, "root が特定できない(0 件)"],
      source: marker !== null ? "explicit" : "handle",
    };
  }

  // root が複数でも、**全 root を個別に**来歴照合する(2026-11-08 実測: 座分離契約の Commander は子 Run に
  // parent_id: null の task を横並びで 6 件作り、全行が同じ handle / pane key / incarnation を持つ)。
  // 1 件でも矛盾すれば conflicting、全 root が 2 系統一致したときだけ verified。
  // 照合先は terminal list を優先し、Commander の terminal が閉じていれば dispatch 記録に落とす。
  const terminal = input.terminals.get(handle);
  const anchor: ProvenanceAnchor | undefined =
    terminal !== undefined ? anchorFromTerminal(terminal) : input.dispatchIdentities?.get(handle);
  if (anchor?.source === "dispatch") {
    reasons.push("Commander の terminal が terminal list に無いので dispatch 記録の来歴で照合");
  }
  let createdByMismatch = 0;
  let conflicts = 0;
  let unconfirmed = 0;
  let paneMatched = 0;
  let incarnationMatched = 0;
  for (const root of input.roots) {
    const check = checkRootProvenance(root, handle, anchor);
    if (check.createdByMismatch) {
      createdByMismatch += 1;
      continue;
    }
    conflicts += check.conflicts;
    if (check.paneMatched) {
      paneMatched += 1;
    }
    if (check.incarnationMatched) {
      incarnationMatched += 1;
    }
    if (!check.paneMatched || !check.incarnationMatched) {
      unconfirmed += 1;
    }
  }
  const total = input.roots.length;
  const scope = total === 1 ? "" : `(root ${total} 件中 `;
  const suffix = (count: number) => (total === 1 ? "" : `${count} 件)`);
  if (createdByMismatch > 0) {
    return {
      ownership: "conflicting",
      cancelEligible: false,
      verificationReasons: [
        ...reasons,
        `root の created_by_terminal_handle が Commander の handle と違う${scope}${suffix(createdByMismatch)}`,
      ],
      source: "provenance",
    };
  }
  if (conflicts > 0) {
    return {
      ownership: "conflicting",
      cancelEligible: false,
      verificationReasons: [...reasons, `来歴の不一致が ${conflicts} 件${total === 1 ? "" : `(root ${total} 件を照合)`}`],
      source: "provenance",
    };
  }
  if (paneMatched === total) {
    reasons.push(`pane key(tabId:leafId)一致${scope}${suffix(paneMatched)}`);
  }
  if (incarnationMatched === total) {
    reasons.push(`process incarnation(ptyId:incarnationId)一致${scope}${suffix(incarnationMatched)}`);
  }
  if (unconfirmed === 0) {
    return { ownership: "verified", cancelEligible: true, verificationReasons: reasons, source: "provenance" };
  }
  return {
    ownership: "probable",
    cancelEligible: false,
    verificationReasons: [
      ...reasons,
      `pane key / incarnation の来歴確認が取れない${scope}${suffix(unconfirmed)}`,
    ],
    source: marker !== null ? "explicit" : "handle",
  };
}

/** root 1 件の来歴を Commander の来歴(terminal / dispatch 記録)と照合する。値が無い系統は「確認できない」(矛盾ではない)。 */
function checkRootProvenance(
  root: JsonObject,
  handle: string,
  anchor: ProvenanceAnchor | undefined,
): { createdByMismatch: boolean; conflicts: number; paneMatched: boolean; incarnationMatched: boolean } {
  const createdBy = pickString(root, CREATED_BY_HANDLE_KEYS);
  if (createdBy !== undefined && createdBy !== handle) {
    return { createdByMismatch: true, conflicts: 0, paneMatched: false, incarnationMatched: false };
  }
  let conflicts = 0;
  let paneMatched = false;
  let incarnationMatched = false;
  const paneKey = pickString(root, PANE_KEY_KEYS);
  if (paneKey !== undefined && anchor !== undefined && anchor.paneKey !== null) {
    if (paneKey === anchor.paneKey) {
      paneMatched = true;
    } else {
      conflicts += 1;
    }
  }
  const incarnation = pickString(root, PROCESS_INCARNATION_KEYS);
  if (incarnation !== undefined && anchor !== undefined && anchor.incarnation !== null) {
    if (incarnation === anchor.incarnation) {
      incarnationMatched = true;
    } else {
      conflicts += 1;
    }
  }
  return { createdByMismatch: false, conflicts, paneMatched, incarnationMatched };
}

/**
 * sub-run の task 配列から、Commander 配下の **root**(sub-run 内で親を持たない行)を拾う(テスト対象)。
 *
 * 実測: Commander は sub-run 内で新しい root task を作り、子 6 件はその root を指す。
 * 呼び出し元 Run の Commander task を指す `parent_id` は使われないので、
 * 「sub-run 内で親が居ない + Commander の handle が作った」で root を特定する。
 */
export function selectSubRunRoots(tasks: JsonObject[], handles: readonly string[]): JsonObject[] {
  const handleSet = new Set(handles.filter((handle) => typeof handle === "string" && handle.length > 0));
  const ids = new Set(
    tasks.map((task) => pickString(task, ID_KEYS)).filter((id): id is string => id !== undefined),
  );
  return tasks.filter((task) => {
    if (pickString(task, ID_KEYS) === undefined) {
      return false;
    }
    const parent = pickString(task, ["parent_id", "parentId"]);
    if (parent !== undefined && ids.has(parent)) {
      return false; // sub-run 内に親がいる = root ではない(部分木側で拾える)
    }
    const createdBy = pickString(task, CREATED_BY_HANDLE_KEYS);
    return createdBy !== undefined && handleSet.has(createdBy);
  });
}

interface SubRunCapture {
  /** 監査用に、何を sub-run として見つけたか(run 行 + 所有判定)。 */
  subRuns: JsonObject[];
  /** 呼び出し元タスクの direct children として見せる行(sub-run の root)。 */
  childTasks: JsonObject[];
  /** cancel cascade 用の部分木(sub-run root + その子孫、post-order)。runId 付き。 */
  subtreeTasks: Array<JsonObject & { __runId?: string }>;
  /** sub-run 内の worker 行(部分木に紐づくものだけ)。 */
  workers: JsonObject[];
  /** sub-run 内の gate(部分木に紐づくものだけ)。 */
  gates: JsonObject[];
  warnings: string[];
  /** run-list を cursor で読み切ったか(打ち切ったら false)。 */
  scanComplete: boolean;
  /** run-list を何ページ読んだか。 */
  scanPageCount: number;
  /** 走査した run 行数(照合前のスキャン総数)。 */
  scanRunCount: number;
  /** 1 ページの limit。 */
  scanLimit: number;
  /** 照合が MAX_SUB_RUNS で打ち切られたか。 */
  subRunsTruncated: boolean;
  /** 見つけた sub-run の所有関係がすべて verified か(0 件なら true。task が無い sub-run は数えない)。 */
  ownershipComplete: boolean;
  /** sub-run 側の worker-list を読み切ったか(打ち切ったら false)。 */
  workerScanComplete: boolean;
  /** 探索の前提となる run-list が読めなかったか(cancel は preflight で断る)。 */
  scanFailed: boolean;
}

const EMPTY_CAPTURE: SubRunCapture = {
  subRuns: [],
  childTasks: [],
  subtreeTasks: [],
  workers: [],
  gates: [],
  warnings: [],
  scanComplete: true,
  scanPageCount: 0,
  scanRunCount: 0,
  scanLimit: SUB_RUN_SCAN_LIMIT,
  subRunsTruncated: false,
  ownershipComplete: true,
  workerScanComplete: true,
  scanFailed: false,
};

/** ページ応答の次カーソル(run-list は result 直下、worker-list は page.nextCursor: 実測)。 */
function nextCursorOf(payload: JsonObject): string | null {
  const page = isJsonObject(payload["page"]) ? (payload["page"] as JsonObject) : null;
  return pickString(payload, ["nextCursor", "cursor"]) ?? (page === null ? null : pickString(page, ["nextCursor", "cursor"]) ?? null);
}

/** ページ応答の「まだ次がある」(worker-list の page.hasMore: 実測)。 */
function hasMoreOf(payload: JsonObject): boolean {
  const page = isJsonObject(payload["page"]) ? (payload["page"] as JsonObject) : null;
  return page?.["hasMore"] === true;
}

type ScanStopReason = "complete" | "page_limit" | "has_more_without_cursor" | "cursor_repeat";

interface PagedScan {
  rows: JsonObject[];
  pages: number;
  complete: boolean;
  stopReason: ScanStopReason;
}

/**
 * cursor ページングの共通実装(P3)。
 *
 * 完走したかどうかを**必ず**返す(上限到達で黙って部分結果を返さない)。
 * `page.hasMore: true` なのに `nextCursor` が無い、同じ cursor が戻る、といった
 * 異常も「打ち切り」として出す(打ち切りを完走として扱うと、cancel が
 * 「全部止めた」と誤報する。worker 行の取りこぼしはそのまま停止漏れになる)。
 */
async function scanPaged(
  fetchPage: (cursor: string | undefined) => Promise<JsonObject>,
  extract: (payload: JsonObject) => JsonObject[],
  maxPages: number,
): Promise<PagedScan> {
  const rows: JsonObject[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  let pages = 0;
  for (let page = 0; page < maxPages; page += 1) {
    const payload = await fetchPage(cursor);
    rows.push(...extract(payload));
    pages += 1;
    const next = nextCursorOf(payload);
    if (next === null) {
      return hasMoreOf(payload)
        ? { rows, pages, complete: false, stopReason: "has_more_without_cursor" }
        : { rows, pages, complete: true, stopReason: "complete" };
    }
    if (seen.has(next)) {
      return { rows, pages, complete: false, stopReason: "cursor_repeat" };
    }
    seen.add(next);
    cursor = next;
  }
  return { rows, pages, complete: false, stopReason: "page_limit" };
}

const SCAN_STOP_TEXT: Record<ScanStopReason, string> = {
  complete: "",
  page_limit: "ページ上限に到達",
  has_more_without_cursor: "hasMore: true に対して nextCursor が無い",
  cursor_repeat: "同じ cursor が戻った(ループ)",
};

/**
 * run-list を cursor で読み集める(P3: 1 ページだけ見て「無い」と判定しない)。
 * 実測で live の run-list は limit 60 で 60 件 + nextCursor を返す = 打ち切りは現実に起きる。
 */
async function scanRunRows(client: OrcaClient): Promise<PagedScan> {
  return scanPaged(
    async (cursor) => unwrapResult(await client.runList({ limit: SUB_RUN_SCAN_LIMIT, cursor })),
    (payload) => extractRuns(payload),
    MAX_SCAN_PAGES,
  );
}

/**
 * worker-list をページングして全行読む(worker-list は 100 件で page.hasMore を返す: 実測)。
 *
 * 完走判定を返す: cancel の preflight と停止後検証は、打ち切りのときに
 * 「完全停止した」と宣言してはならない(review10 §1)。
 */
async function scanWorkerRows(client: OrcaClient, runId: string): Promise<PagedScan> {
  return scanPaged(
    async (cursor) => unwrapResult(await client.workerList({ run: runId, limit: 100, cursor })),
    (payload) => extractWorkers(payload),
    MAX_WORKER_PAGES,
  );
}

/**
 * Commander が自作した sub-run を読み集める(**読み取りだけ**)。
 *
 * 失敗しても poll / cancel / result は壊さない(run-list が読めなければ warning だけ添える)。
 * 呼び出し元 Run には現れない配下を拾うのが目的なので、`sourceRunId` を全結果に載せる。
 * 所有関係(P2)とスキャンの完全性(P3)を応答に載せ、破壊的操作の対象は cancel 側で絞る。
 */
async function captureSubRuns(
  client: OrcaClient,
  input: {
    callerRunId: string | null;
    handles: readonly string[];
    taskCreatedAt?: unknown;
    enabled: boolean;
    /** 呼び出し元の Commander task。coordinator_handle が null の sub-run をマーカーで拾い、dispatch 記録を読むのに使う。 */
    callerTaskId?: string | null;
  },
): Promise<SubRunCapture> {
  if (!input.enabled || typeof client.runList !== "function" || input.handles.length === 0) {
    return EMPTY_CAPTURE;
  }

  const warnings: string[] = [];
  let rows: JsonObject[];
  let pages = 0;
  let scanComplete = false;
  let scanStopReason: ScanStopReason = "complete";
  try {
    const scanned = await scanRunRows(client);
    rows = scanned.rows;
    pages = scanned.pages;
    scanComplete = scanned.complete;
    scanStopReason = scanned.stopReason;
  } catch (error) {
    // 探索の前提が読めない = 「sub-run は無い」とは言えない。cancel 側が preflight で断れるようにする。
    return {
      ...EMPTY_CAPTURE,
      scanComplete: false,
      scanFailed: true,
      warnings: [`sub-run 探索の run-list に失敗: ${failureLine(error)}`],
    };
  }
  if (!scanComplete) {
    warnings.push(
      `sub-run 探索を ${pages} ページ(1 ページ ${SUB_RUN_SCAN_LIMIT} 件)で打ち切りました(${SCAN_STOP_TEXT[scanStopReason]})`,
    );
  }

  const matchedAll = matchSubRuns(
    rows,
    {
      callerRunId: input.callerRunId,
      handles: input.handles,
      taskCreatedAt: input.taskCreatedAt,
      callerTaskId: input.callerTaskId ?? null,
    },
    MAX_SUB_RUNS + 1,
  );
  const subRunsTruncated = matchedAll.length > MAX_SUB_RUNS;
  const matched = matchedAll.slice(0, MAX_SUB_RUNS);
  if (subRunsTruncated) {
    warnings.push(`sub-run の照合を ${MAX_SUB_RUNS} 件で打ち切りました(照合候補 ${matchedAll.length} 件)`);
  }
  if (matched.length === 0) {
    return { ...EMPTY_CAPTURE, scanComplete, scanPageCount: pages, scanRunCount: rows.length, subRunsTruncated, warnings };
  }

  // 来歴(pane key / incarnation)の対応表。terminal list が読めなければ verified にはしない。
  let terminals = new Map<string, TerminalIdentity>();
  if (typeof client.terminalList === "function") {
    try {
      terminals = buildTerminalIdentities(unwrapResult(await client.terminalList({ limit: 200 })));
    } catch (error) {
      warnings.push(`来歴照合の terminal list に失敗: ${failureLine(error)}`);
    }
  }
  // Commander の terminal が terminal list に無い(閉じた後)ときだけ、dispatch 記録の来歴を読む(読み取りのみ・1 回)。
  let dispatchIdentities = new Map<string, ProvenanceAnchor>();
  const commanderPaneMissing = input.handles.every((handle) => !terminals.has(handle));
  if (commanderPaneMissing && typeof input.callerTaskId === "string" && typeof client.dispatchShow === "function") {
    try {
      dispatchIdentities = buildDispatchIdentities(unwrapResult(await client.dispatchShow(input.callerTaskId)));
    } catch (error) {
      warnings.push(`来歴照合の dispatch-show に失敗: ${failureLine(error)}`);
    }
  }

  const capture: SubRunCapture = {
    ...EMPTY_CAPTURE,
    subRuns: [],
    childTasks: [],
    subtreeTasks: [],
    workers: [],
    gates: [],
    warnings,
    scanComplete,
    scanPageCount: pages,
    scanRunCount: rows.length,
    subRunsTruncated,
  };
  for (const run of matched) {
    const runId = run["runId"] as string;
    try {
      const list = unwrapResult(await client.taskList({ run: runId, brief: false }));
      const tasks = extractTasks(list);
      const roots = selectSubRunRoots(tasks, input.handles);
      if (tasks.length === 0) {
        // 作られた直後で task がまだ無い sub-run(2026-11-08 E2E 実測: Commander が子 Run を run-create した
        // 直後に cancel → 以前は unverified で cancel 全体を拒否し、Commander が走り続けた)。
        // 止める対象が無いので所有は判定できないが、cancel / release を塞ぐ理由にもしない(`empty: true`)。
        // cancel は停止後にこの Run の worker-list を task を問わず読み直し、競合で生まれた worker を残存として報告する。
        capture.subRuns.push({
          ...run,
          taskCount: 0,
          rootTaskIds: [],
          empty: true,
          ownership: "unverified",
          cancelEligible: false,
          verificationReasons: ["sub-run に task がまだ無い(止める対象なし)"],
          discoverySource: run["matchedBy"] === "marker" ? "explicit" : "handle",
        });
        continue;
      }
      if (roots.length === 0) {
        capture.subRuns.push({
          ...run,
          taskCount: tasks.length,
          rootTaskIds: [],
          ownership: "unverified",
          cancelEligible: false,
          verificationReasons: ["sub-run 内に Commander の handle が作った root が見つからない"],
          discoverySource: "none",
        });
        continue;
      }
      const verdict = classifySubRunOwnership({
        run,
        roots,
        handles: input.handles,
        callerRunId: input.callerRunId,
        terminals,
        dispatchIdentities,
        callerTaskId: input.callerTaskId ?? null,
      });
      capture.subRuns.push({
        ...run,
        taskCount: tasks.length,
        rootTaskIds: roots.map((row) => pickString(row, ID_KEYS) ?? null),
        ownership: verdict.ownership,
        cancelEligible: verdict.cancelEligible,
        verificationReasons: verdict.verificationReasons,
        discoverySource: verdict.source,
      });

      const subtreeIds = new Set<string>();
      for (const root of roots) {
        const rootId = pickString(root, ID_KEYS) as string;
        capture.childTasks.push({ ...root, __runId: runId });
        for (const row of collectDescendants({ tasks }, rootId)) {
          const id = pickString(row, ID_KEYS);
          if (id === undefined || subtreeIds.has(id)) {
            continue;
          }
          subtreeIds.add(id);
          capture.subtreeTasks.push({ ...row, __runId: runId });
        }
      }

      const workerScan = await scanWorkerRows(client, runId);
      if (!workerScan.complete) {
        capture.workerScanComplete = false;
        warnings.push(
          `sub-run ${runId} の worker-list を ${workerScan.pages} ページで打ち切りました(${SCAN_STOP_TEXT[workerScan.stopReason]})`,
        );
      }
      for (const row of workerScan.rows.map(toWorkerRow)) {
        const taskId = row["taskId"];
        if (typeof taskId === "string" && subtreeIds.has(taskId)) {
          capture.workers.push(row);
        }
      }

      const gatesPayload = unwrapResult(await client.gateList({ run: runId }));
      for (const gate of extractGates(gatesPayload)) {
        const gateTask = pickString(gate, ["task_id", "taskId"]);
        if (gateTask === undefined || subtreeIds.has(gateTask)) {
          // `__runId`: 照合した sub-run 名義(gate 行に run_id が無い CLI 版向けの補完用)。
          capture.gates.push({ ...gate, __runId: runId });
        }
      }
    } catch (error) {
      warnings.push(`sub-run ${runId} の読み集めに失敗: ${failureLine(error)}`);
    }
  }
  // task が無い sub-run(`empty: true`)は所有を判定する対象が無いので未完了に数えない(2026-11-08 E2E 実測: 使われなかった子 Run)。
  capture.ownershipComplete = capture.subRuns.every((row) => row["ownership"] === "verified" || row["empty"] === true);
  return capture;
}

/** poll / cancel で「Commander の terminal handle」の候補を揃える(sub-run 照合キー)。 */
function commanderHandles(task: JsonObject, workers: JsonObject[]): string[] {
  const handles = new Set<string>();
  const assignee = pickString(task, ["assignee_handle", "assigneeHandle"]);
  if (assignee !== undefined) {
    handles.add(assignee);
  }
  for (const worker of workers) {
    const handle = worker["terminalHandle"];
    if (typeof handle === "string" && handle.length > 0) {
      handles.add(handle);
    }
  }
  return [...handles];
}

/**
 * task 行の `assignee_handle` は**完了すると消える**(2026-10-22 E2E 実測: 完了 task の
 * task-list 行は `assignee_handle: null`)。そのままだと result / cancel の sub-run 照合が
 * handle 無しで空になり、完走後の sub-run 子タスクが拾えない(実測: result の
 * `children: []` / `subRunsDiscovered: 0`)。task 行に handle が無いときだけ
 * dispatch-show で補う(dispatch レコードの assignee_handle は完了後も残る)。
 * 読めないときは空配列を返す(sub-run 照合の前提不足は各呼び出し側の warning / preflight が扱う)。
 */
async function commanderHandlesWithDispatch(
  client: OrcaClient,
  task: JsonObject,
  taskId: string,
  workers: JsonObject[] = [],
): Promise<string[]> {
  const handles = commanderHandles(task, workers);
  if (handles.length > 0) {
    return handles;
  }
  try {
    const shown = unwrapResult(await client.dispatchShow(taskId));
    const assignee = pickString(
      isJsonObject(shown["dispatch"]) ? (shown["dispatch"] as JsonObject) : shown,
      ["assignee_handle", "assigneeHandle"],
    );
    if (assignee !== undefined) {
      return [assignee];
    }
  } catch {
    // 読み失敗は黙って空配列。sub-run 照合の前提不足は呼び出し側の warning / preflight が扱う。
  }
  return [];
}

/**
 * gate 行を Job API 用の 1 行に正規化する(poll / sub-run 共通)。
 *
 * `runId` は**必須で載せる**。`gate-resolve` には `--run` が無く(Run スコープは
 * 呼び出し元の binding で決まる)、`orca_resolve_gate` は `run` 必須なので、
 * 呼び出し側が「どの Run のゲートか」を分かっていなければならない。
 * 実測: sub-run の gate は `gate-list --run <sub-run>` でしか見えない
 * (呼び出し元 Run には 0 件)ので、runId 無しでは解決に使える Run が決まらない。
 * CLI 行の `run_id` を優先し、無いときは照合した Run 名義(第 2 引数)で補う。
 */
function toGateRow(gate: JsonObject, fallbackRunId?: string | null): JsonObject {
  return {
    id: pickString(gate, ["gateId", "gate_id", "id"]) ?? null,
    runId: pickString(gate, ["runId", "run_id", "run"]) ?? fallbackRunId ?? null,
    taskId: pickString(gate, ["task_id", "taskId"]) ?? null,
    status: pickString(gate, ["status", "state"]) ?? null,
    question: preview(gate["question"], MAX_REASON_TEXT),
    options: gate["options"] ?? null,
  };
}

/**
 * worktree 名を組み立てる(英数字に落とし、末尾に短 ID を足す)。
 *
 * `worker-start --worktree new-child` に `--name` が無いと CLI が
 * `invalid_argument: New worktrees require --name.` で拒否する(2026-10-15 実測)。
 * 新規 worktree を作る経路は名前を省略できないので、公開経路(delegateTask)も
 * ここで作る。`seed`(taskId)を渡すと同じ goal を再委譲しても衝突しない。
 */
export function buildWorktreeName(
  title: string | undefined,
  spec: string,
  seed?: string,
): string {
  const base = `${title ?? ""} ${spec}`.trim();
  const ascii = base
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32)
    .replace(/-+$/g, "");
  return `${ascii.length >= 3 ? ascii : "task"}-${nameSuffix(seed)}`;
}

/**
 * 名前の末尾に足す短い接尾辞。`seed`(taskId)があればその末尾を使い、
 * 短い seed は hash で埋める(取り出し幅が足りず衝突しやすいため)。
 */
function nameSuffix(seed: string | undefined): string {
  if (seed === undefined) {
    return Date.now().toString(36).slice(-4);
  }
  const cleaned = seed.replace(/[^A-Za-z0-9]/g, "");
  if (cleaned.length >= 4) {
    return cleaned.slice(-4).toLowerCase();
  }
  let hash = 0;
  for (const char of seed) {
    hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  }
  return (cleaned + hash.toString(36)).padEnd(4, "0").slice(-4);
}

export interface DelegateTaskInput {
  spec: string;
  title?: string;
  /** 起動する Commander Agent。作業ワーカーを選ぶのは Commander 側なので、ここは Commander の選択。 */
  commanderAgent?: string;
  /** Commander の provider model id(worker-start --model)。 */
  commanderModel?: string;
  /** Commander の推論レベル(worker-start --effort)。CLI 同様 model 無しは拒否する。 */
  commanderEffort?: string;
  repo?: string;
  run?: string;
  deps?: string[];
  parent?: string;
  /** Commander へ課する制約。spec の Constraints 欄に箇条書きで入る。 */
  constraints?: string[];
}

/**
 * Commander へ渡す固定プロンプト。
 *
 * 最後の節は Orca 公式の推奨そのもの: orchestration state を変更する前に
 * `orca skills get orchestration --full` で**現在のバージョンに合った guide**
 * を読み込ませる(CLI flag はバージョンで変わるため、記憶した構文を使わせない)。
 */
export const COMMANDER_PROMPT = `You are the lead coding orchestrator (Commander) for this task.

Goal:
{{goal}}

Repository:
{{repo}}

Constraints:
{{constraints}}

Before performing orchestration mutations, load the current version-matched
orchestration guide with:

  orca skills get orchestration --full

Follow that guide rather than relying on remembered CLI syntax. Use supervised
workers started with worker-start, and tracked tasks created with task-create,
for delegated work. Prefer parallel waves of independent tasks over deep chains.

If loading the guide is blocked by a tool-permission prompt you cannot answer,
do not sit waiting on it: fall back to "orca orchestration --help" and the
per-command "--help" for the syntax you need, and note the fallback in your
report. A worker that stalls on an unanswerable prompt blocks the whole job.

Responsibilities:
1. Inspect the repository and decide whether to delegate. If the goal is small
   and self-contained, so that delegating would cost more than it saves, do it
   yourself in your own worktree. Otherwise break it into well-scoped subtasks.
2. Delegate independent work to supervised workers, preferably in parallel.
3. Review worker outputs and diffs, request corrections, and run applicable tests.
4. Do not merge, push, deploy, delete branches, or modify production resources
   without an explicit human approval (see "Human approval" below).
5. Report completed work, tests, changed files, and unresolved risks.

Run ownership:
The caller observes, approves, and cancels through exactly ONE Run: {{runId}}.
Its coordinator seat stays with the caller for the whole job. Your terminal
never holds it: never run "run-use --id {{runId}}", and never perform
mutations against {{runId}} (task-create, worker-start, gate-create, send).
Your terminal holds no seat there, so those mutations are refused with
consumer_fenced — and taking the seat would block the caller.

Your task id is in your dispatch preamble; confirm it with:

   orca orchestration task-list --run {{runId}} --json

Decide first whether you will delegate. Doing the work yourself needs no Run:
edit and test in your own worktree, ask the caller for approval (below), and
report with worker_done. In that case do not create a child Run, and say in
your final report that you did the work yourself without one.

Only when you delegate, put all delegated work inside your own child Run:

1. Create it once, right before your first task-create, with the caller's job
   marker at the start of the objective:

   orca orchestration run-create --objective "orca-mcp-parent: run={{runId}} task=<your task id> <short objective>" --json

   The terminal that creates a Run becomes its coordinator seat; the seat of
   your child Run is yours and stays with you.

2. Create every child task and start every worker inside that child Run
   (parent ids from {{runId}} are not visible there — the child Run has its
   own task tree, rooted in the tasks you create):

   orca orchestration task-create --run <childRunId> --spec ...
   orca orchestration worker-start --run <childRunId> --task <child task id> --agent <worker agent>

3. Record the child Run id in your final report, and finish every task inside
   it, so the caller's poll and cancel cover it.

Never create a child Run that you will not use.

Never create a Run to bypass a nested worker depth limit, a circuit-broken
dispatch, a failed dispatch, or a missing Run binding: the version-matched
guide says a new Run does not reset depth and must not route around those
boundaries. Workers must not create Runs at all — they report and escalate
instead.

A mutation that fails with "No Run is bound" or run_required means your own
terminal lost its binding: re-bind once with "run-use --id <childRunId>" and
retry once. A mutation that fails with consumer_fenced means someone else
holds the seat — for your child Run that is the caller tearing the job down.
Stop, report the exact error, and wait. Do not fight for the seat.

Human approval — ask the caller:
You own the human-facing decisions. Request approval with an ask. An ask is
message-based and needs no seat. Always ask in blocking mode with --wait, so
the answer comes back as the command's own output:

  orca orchestration ask --to run:{{runId}} --question '<question>' --options approve,reject --wait --timeout-ms 540000 --json

- Never ask without --wait, and do not end your turn while an ask is pending,
  even if the receipt says "End your turn; Orca wakes you". Orca cannot wake
  you with the answer once you have a child Run: your terminal coordinates it,
  and Orca does not deliver Dispatch mail (ask answers) to a terminal that
  coordinates a Run. An answer you do not read yourself with --wait / --resume
  never arrives.
- Run the ask with a shell-tool timeout longer than --timeout-ms (for example
  600000 ms for 540000). If your shell tool cuts the command off first, the
  question stays pending; collect it with --resume below.
- An ask is only available while your supervised Dispatch is active.
- Workers must not create gates, must not create Runs, and must not ask the
  caller directly: a worker that needs approval escalates to you (message
  level, into your child Run), and you decide and ask the caller.
- Do not create gates for human approval, and do not create a gate on your
  own task. gate-list does not show asks.
- If the ask times out or is interrupted, keep waiting with the same message
  id (--resume blocks until the answer, and returns at once if it has already
  been answered):

   orca orchestration ask --resume <messageId> --timeout-ms 540000 --json

  Repeat --resume until you get the answer. Do not re-ask the same question.
- If anyone tells you an ask has been answered, collect the answer with
  --resume <messageId>.
- Never proceed without the answer, and never substitute your own judgement
  for a missing answer.

If ask fails (for example dispatch_inactive) or fails repeatedly, stop the
approval-requiring operation, report the exact error, and wait for explicit
intervention. Never proceed as if approval had been granted.

Completion boundary:
Before declaring success, verify that every delegated child task has reached a
terminal state and inspect its result. Do not report completion while any child
task is still running, blocked, failed, or unaccounted for.

Do not mark the parent task successful if any required child task failed.
Resolve, retry, replace, or explicitly report the failure first.

Every subtask spec you create must be self-contained and name the target, the
change, the constraints, the ownership boundary, and the observable acceptance.`;

const DEFAULT_CONSTRAINTS = ["Preserve existing APIs and project conventions."];

/** 未注入のプレースホルダ検出用({{runId}} 等は複数箇所に出るので global で置換する)。 */
const PLACEHOLDER_PATTERN = /\{\{[A-Za-z][A-Za-z0-9_]*\}\}/g;

/**
 * Commander 用の spec を組み立てる(テスト対象)。
 *
 * `{{runId}}` は task-create の**前**から分かっている値なので注入できる。
 * `{{taskId}}` は task-create の後にしか決まらず、`task-update` に `--spec` が無い
 * (実機 help 実測: --id / --status / --result / --run / --from / --retry-request のみ)
 * ため注入しない — Commander 自身に dispatch preamble と task-list で確認させる。
 * 未注入のプレースホルダは `leaked` で返す(spec に文字列を残さない)。
 */
export function commanderSpec(
  input: DelegateTaskInput,
  runId: string,
): { spec: string; leaked: string[] } {
  const constraints =
    input.constraints !== undefined && input.constraints.length > 0
      ? input.constraints.map((line) => `- ${line}`).join("\n")
      : DEFAULT_CONSTRAINTS.map((line) => `- ${line}`).join("\n");

  let spec = COMMANDER_PROMPT.replace(PLACEHOLDER_PATTERN, (token) => {
    switch (token) {
      case "{{goal}}":
        return input.spec;
      case "{{repo}}":
        return input.repo ?? "the current repository";
      case "{{constraints}}":
        return constraints;
      case "{{runId}}":
        return runId;
      default:
        return token;
    }
  });

  const leaked = [...new Set(spec.match(PLACEHOLDER_PATTERN) ?? [])];
  if (leaked.length > 0) {
    // プレースホルダを Commander の目に晒すと自行解釈を招く(今回の不具合の根)。
    spec = spec.replace(PLACEHOLDER_PATTERN, "(unavailable)");
  }
  return { spec, leaked };
}

export interface TaskStatusInput {
  taskId: string;
  run?: string;
  /** 既定 true: Commander が自作した sub-run の配下も children / gates に集約する。 */
  includeSubRuns?: boolean;
}

export interface TaskResultInput {
  taskId: string;
  run?: string;
  outputLimit?: number;
  /** 既定 false: Commander だけ読む。true にすると子タスクの成果と出力も集約する。 */
  includeChildren?: boolean;
  /** 既定 true: Commander が自作した sub-run の子タスクも集約対象に含める。 */
  includeSubRuns?: boolean;
}

function runIdOf(payload: JsonObject): string | undefined {
  return pickIdDeep(unwrapResult(payload), ["runId", "run_id", "id"]);
}

/** 失敗を 1 行の warning に落とす(CLI 側の code を優先して載せる)。 */
/**
 * worker-start receipt / worker-show の `startOptions.launch`(`{ requested, effective }`、
 * 2026-10-31 worker-show 実測)を取り出す。receipt 直下に `launch` がある版にも対応する。
 */
function launchOf(result: JsonObject): JsonObject | undefined {
  const worker = isJsonObject(result["worker"]) ? (result["worker"] as JsonObject) : result;
  const startOptions = isJsonObject(worker["startOptions"]) ? (worker["startOptions"] as JsonObject) : undefined;
  const launch = startOptions?.["launch"] ?? worker["launch"];
  return isJsonObject(launch) ? launch : undefined;
}

function failureLine(error: unknown): string {
  if (error instanceof OrcaCommandError) {
    return `[${error.code}] ${error.message}`;
  }
  return error instanceof Error ? error.message : String(error);
}

/** 対象タスクの状態を task-list から読む。読めない / 見つからない / 未知の値は undefined。 */
async function readTaskState(
  client: OrcaClient,
  runId: string,
  taskId: string,
): Promise<{ state: JobState; rawStatus: string | null } | undefined> {
  try {
    const task = findTaskById(await client.taskList({ run: runId, brief: false }), taskId);
    const rawStatus = pickString(task, ["status", "state", "taskStatus"]);
    const state = mapTaskState(rawStatus);
    return state === "unknown" ? undefined : { state, rawStatus: rawStatus ?? null };
  } catch {
    return undefined;
  }
}

/**
 * submit: ゴールを Commander に渡す(この API の唯一の意味)。
 *
 * 手順は run-create(run 未指定時) → task-create(Commander 用の指示を付与) →
 * worker-start(supervised worker として Commander を起動)。
 * worker-start に失敗してもタスクは存在するので例外にせず warnings 付きで返す。起動前に落ちれば
 * タスクは ready のまま(state: "queued")、readiness で落ちれば Orca がタスクを failed にする
 * (startOutcome: "failed")。完了は待たない。
 */
export async function delegateTask(
  client: OrcaClient,
  input: DelegateTaskInput,
): Promise<JsonObject> {
  const warnings: string[] = [];
  const commanderAgent = input.commanderAgent ?? "codex";
  // CLI は "--effort requires --model" で拒否する。Run / task を作ってから worker-start で落ちると
  // queued のタスクが残るので、何も作る前に弾く。
  if (input.commanderEffort !== undefined && input.commanderModel === undefined) {
    throw new JobError(
      "effort_requires_model",
      "commanderEffort は commanderModel と一緒に指定してください(worker-start の --effort は --model が必要)",
      { commanderEffort: input.commanderEffort },
    );
  }

  // 1) Run: 呼び出し側が指定しなければ新規に作成する(MCP 側はターミナルバインドを持たない)。
  let runId: string | undefined = input.run;
  if (runId === undefined) {
    const objective = `${input.title ?? input.spec}`.slice(0, 120);
    const created = await client.runCreate(objective);
    runId = runIdOf(created);
    if (runId === undefined) {
      throw new JobError("run_create_failed", "run-create から Run ID を取得できませんでした", created);
    }
  }

  // 2) task-create(ここが成功すれば Job は成立する)。Commander 経路では spec を固定プロンプトで包む。
  const built = commanderSpec(input, runId);
  if (built.leaked.length > 0) {
    warnings.push(
      `Commander spec に未注入のプレースホルダがありました: ${built.leaked.join(", ")} — '(unavailable)' に置き換えました`,
    );
  }
  const task = await runMutation(client, runId, () =>
    client.taskCreate({
      spec: built.spec,
      title: input.title,
      deps: input.deps,
      parent: input.parent,
      run: runId,
    }),
  );
  const taskId = pickIdDeep(unwrapResult(task), ID_KEYS);
  if (taskId === undefined) {
    throw new JobError("task_id_missing", "task-create の応答からタスク ID を取得できませんでした", task);
  }

  // 3) worker-start で Commander を起動する(新規 child worktree の supervised worker)。
  //    `--name` は 1.4.245 で任意になった(help: "New worktrees without --name get the name Orca gives
  //    an unnamed workspace … Servers older than this change still require --name.")。旧サーバーは
  //    `invalid_argument: New worktrees require --name.` で拒否する(2026-10-15 実測)ので常に渡す。
  //    title を貰えない委譲は spec と taskId から名前を作る(worktree 名を予測可能に保つ)。
  const worktreeName = input.title ?? buildWorktreeName(input.title, input.spec, taskId);
  try {
    const started = await runMutation(client, runId, () =>
      client.workerStart({
        task: taskId,
        worktree: "new-child",
        agent: commanderAgent,
        name: worktreeName,
        repo: input.repo,
        model: input.commanderModel,
        effort: input.commanderEffort,
        run: runId,
      }),
    );
    const startedResult = unwrapResult(started);
    const dispatchId = pickIdDeep(startedResult, DISPATCH_ID_KEYS) ?? null;
    // worker-start は receipt を返す。agent_readiness を通過しないと state: "failed" になり、
    // この dispatch 経由の worker_done は使えない(実測: launch token が記録されない起動コマンド)。
    // 例外化してタスク ID を失わせず、実際のタスク状態 + 正直な warning で返す(下の failed 分岐)。
    const receiptState = pickString(startedResult, ["state"]);
    // 1.4.245 の help: "Failed or outcome_unknown exits 1 and JSON includes stage/failedStage, setup,
    // effects, residualResources, and recovery commands when needed." — 診断値はそのまま添える。
    const receiptDiagnostics: JsonObject = {};
    for (const key of ["residualResources", "recovery"]) {
      if (startedResult[key] !== undefined && startedResult[key] !== null) {
        receiptDiagnostics[key] = startedResult[key];
      }
    }
    // model / effort を渡したときは、CLI が実際に使った値(startOptions.launch.effective)を返す。
    // Orca が対応しないエージェントは自分の設定の model で起動するので requested と食い違い得る。
    const launch = launchOf(startedResult);
    if ((input.commanderModel !== undefined || input.commanderEffort !== undefined) && launch !== undefined) {
      receiptDiagnostics["launch"] = launch;
    }
    if (receiptState === "outcome_unknown") {
      // 起動したかどうかを CLI 自身が確定できていない。queued と同じ「delegate し直す」は
      // Commander の二重起動になり得るので、poll で実体を確かめさせる。
      const stage = pickString(startedResult, ["failedStage", "stage"]) ?? "unknown";
      warnings.push(
        `worker-start receipt state=outcome_unknown stage=${stage} — Commander が起動したかを CLI が確定できていません` +
          `(dispatch ${dispatchId ?? "なし"})。再委譲は二重起動になり得るので、先に poll で dispatch / worker の有無を確認してください`,
      );
      if (stage === TURN_START_UNOBSERVED) {
        // 2026-11-23 実測: Codex は指示文を送信しないまま入力欄に保持して止まることがあり、pane で Enter を押すと始まる
        warnings.push(
          `Commander の pane は指示文を受け付けたが作業を始めていません(${TURN_START_UNOBSERVED})。` +
            `poll の blockedReasons に turn_unobserved が出たら、その案内に従って pane で Enter を 1 回押してください(delegate し直さない)`,
        );
      }
      return {
        taskId,
        state: "queued",
        startOutcome: "unknown",
        runId,
        commander: true,
        commanderAgent,
        dispatchId,
        target: { kind: "supervised_worker", worktree: "new-child", agent: commanderAgent },
        ...receiptDiagnostics,
        warnings,
        nextAction:
          `orca_get_task_status({ taskId: ${taskId}, run: ${runId} }) で dispatch / worker の有無を確認する。` +
          `確認前に delegate し直さない`,
      };
    }
    if (receiptState === "failed") {
      const stage = pickString(startedResult, ["failedStage", "stage"]) ?? "unknown";
      const lastError = pickString(startedResult, ["lastError"]) ?? "unknown";
      warnings.push(
        `worker-start receipt state=failed stage=${stage} lastError=${lastError} — ` +
          `起動した worker が readiness を通過していません(dispatch ${dispatchId ?? "なし"})。` +
          `この dispatch 経由の worker_done は使えないので、worker 側の報告は task-update に落ちます。` +
          `agentCmdOverrides を向いている場合は起動コマンドの launch token が記録されません(README 参照)`,
      );
      // Orca は readiness で落ちたタスクを failed にする(2026-11-01 実測: codex が PATH に無い起動で
      // receipt 直後の task-list が failed)。queued と返すと poll と食い違い「まだ始まっていない」に見えるので、
      // 実際のタスク状態を読み直して返す。読めなければ実測どおり failed に寄せる。
      const settled = await readTaskState(client, runId, taskId);
      if (settled === undefined) {
        warnings.push("readiness 失敗後のタスク状態を task-list で読み直せなかったので failed として返します");
      }
      const state = settled?.state ?? "failed";
      return {
        taskId,
        state,
        rawStatus: settled?.rawStatus ?? null,
        startOutcome: "failed",
        runId,
        commander: true,
        commanderAgent,
        dispatchId,
        target: { kind: "supervised_worker", worktree: "new-child", agent: commanderAgent },
        ...receiptDiagnostics,
        warnings,
        nextAction:
          `orca_get_task_status({ taskId: ${taskId}, run: ${runId} }) で workerReportPending を確認する。` +
          `true なら pane で作業が続いていて task-update の報告が後から届く(launch token を持たない dsh 型)ので閉じずに待つ。` +
          `false なら pane はタスクを実行していないので orca_release_task({ taskId: ${taskId}, run: ${runId} }) で閉じ、` +
          `起動設定(エージェントの PATH / agentCmdOverrides)を直して delegate し直す(worktree は release では消えない)`,
      };
    }
    return {
      taskId,
      state: "running",
      runId,
      commander: true,
      commanderAgent,
      dispatchId,
      target: { kind: "supervised_worker", worktree: "new-child", agent: commanderAgent },
      ...receiptDiagnostics,
      warnings,
      nextAction: `poll with orca_get_task_status({ taskId: ${taskId}, run: ${runId} })`,
    };
  } catch (error) {
    warnings.push(`worker-start failed: ${failureLine(error)} — タスクは作成済み`);
    return {
      taskId,
      state: "queued",
      runId,
      commander: true,
      commanderAgent,
      dispatchId: null,
      target: { kind: "supervised_worker", worktree: "new-child", agent: commanderAgent },
      warnings,
      nextAction: `Commander が未起動。orca_get_task_status({ taskId: ${taskId}, run: ${runId} }) で確認`,
    };
  }
}

/**
 * worker 行にエージェント名が無いとき(context-only dispatch では projection.provider が null)
 * terminal list の agentIdentity から補強する。観測の強化なので失敗しても poll は壊さない。
 */
async function enrichAgentNames(client: OrcaClient, workers: JsonObject[]): Promise<void> {
  const missing = workers.filter(
    (worker) => worker["agent"] === null && typeof worker["terminalHandle"] === "string",
  );
  if (missing.length === 0) {
    return;
  }
  try {
    const listed = unwrapResult(await client.terminalList({ limit: 100 }));
    const terminals = Array.isArray(listed["terminals"]) ? listed["terminals"].filter(isJsonObject) : [];
    const byHandle = new Map<string, string>();
    for (const terminal of terminals) {
      const handle = pickString(terminal, ["handle", "terminalHandle", "terminal_handle"]);
      const agent = pickString(terminal, ["agentIdentity", "agentType", "agent"]);
      if (handle !== undefined && agent !== undefined) {
        byHandle.set(handle, agent);
      }
    }
    for (const worker of missing) {
      const agent = byHandle.get(worker["terminalHandle"] as string);
      if (agent !== undefined) {
        worker["agent"] = agent;
      }
    }
  } catch {
    // 補強は省略する(agent は null のまま)
  }
}

/** poll: 現在の state / phase / workers / children を正規化して返す(読み取りのみ)。 */
export async function getTaskStatus(client: OrcaClient, input: TaskStatusInput): Promise<JsonObject> {
  const list = await client.taskList({ run: input.run, brief: false });
  const task = findTaskById(list, input.taskId);
  const rawStatus = pickString(task, ["status", "state", "taskStatus"]);
  const state = taskRowState(task);
  const runId = pickString(task, ["run_id", "runId"]) ?? input.run ?? null;

  // dispatch id は dispatch-show と task 行(dispatch_id)の両方から拾う
  const dispatchesPayload = await client.dispatchShow(input.taskId);
  const dispatchRows = extractDispatches(dispatchesPayload);
  const dispatchIds = new Set(
    dispatchRows
      .map((dispatch) => pickString(dispatch, DISPATCH_ID_KEYS))
      .filter((value): value is string => value !== undefined),
  );
  const taskDispatchId = pickString(task, TASK_DISPATCH_KEYS);
  if (taskDispatchId !== undefined) {
    dispatchIds.add(taskDispatchId);
  }

  const workersPayload = await client.workerList({ run: input.run ?? runId ?? undefined, limit: 100 });
  const allWorkers = extractWorkers(workersPayload).map(toWorkerRow);
  // 対象タスクに紐づく worker だけを見せる(taskId / dispatchId のどちらか一致)
  const workers = allWorkers.filter(
    (worker) =>
      worker["taskId"] === input.taskId ||
      (typeof worker["dispatchId"] === "string" && dispatchIds.has(worker["dispatchId"] as string)),
  );

  // Commander が `run-create` で sub-run を作ると、その配下は呼び出し元 Run の
  // task-list に 1 件も現れない(実測: childCount: 0)。handle 照合で拾って合算する。
  const handles = commanderHandles(task, workers);
  if (handles.length === 0) {
    // 完了・cancel 後の task 行は assignee_handle が消える。dispatch 記録(読み済み)の assignee_handle で補う。
    for (const dispatch of dispatchRows) {
      const assignee = pickString(dispatch, ["assignee_handle", "assigneeHandle"]);
      if (assignee !== undefined && !handles.includes(assignee)) {
        handles.push(assignee);
      }
    }
  }
  const subCapture = await captureSubRuns(client, {
    callerRunId: runId,
    handles,
    taskCreatedAt: task["created_at"] ?? task["createdAt"],
    enabled: input.includeSubRuns !== false && (dispatchIds.size > 0 || workers.length > 0),
    callerTaskId: input.taskId,
  });

  const allChildTasks = [...findChildTasks(list, input.taskId), ...subCapture.childTasks];
  const childTasks = allChildTasks.slice(0, MAX_CHILDREN);
  const children = childTasks.map((child) => {
    const childId = pickString(child, ID_KEYS);
    const childRunId = typeof child["__runId"] === "string" ? (child["__runId"] as string) : null;
    const pool = childRunId !== null ? subCapture.workers : allWorkers;
    return toChildRow(child, pool.filter((worker) => worker["taskId"] === childId), childRunId);
  });
  const childWorkers = children.flatMap((child) => child["workers"] as JsonObject[]);

  // --task で絞らず Run 全体を読み、対象タスクと直接の子タスクのゲートだけを残す
  // (Commander の子タスクに付いたゲートも見せるため)
  const scopeIds = new Set<string>([input.taskId]);
  for (const child of childTasks) {
    const childId = pickString(child, ID_KEYS);
    if (childId !== undefined) {
      scopeIds.add(childId);
    }
  }
  const gatesPayload = await client.gateList({ run: input.run ?? runId ?? undefined });
  const callerRunName = input.run ?? runId ?? null;
  const gates = [
    ...extractGates(gatesPayload)
      .filter((gate) => {
        const gateTask = pickString(gate, ["task_id", "taskId"]);
        return gateTask === undefined || scopeIds.has(gateTask);
      })
      .map((gate) => toGateRow(gate, callerRunName)),
    ...subCapture.gates.map((gate) => toGateRow(gate, pickString(gate, ["__runId"]) ?? null)),
  ];

  await enrichAgentNames(client, [...workers, ...childWorkers]);

  const warnings: string[] = [...subCapture.warnings];

  // 呼び出し Run の受信箱の pending ask(check はバインドスコープだが run-use はしない —
  // 担当でなければ warnings に留める)。失敗は warnings に留めて poll を壊さない。
  const asks = callerRunName !== null ? await collectPendingAsks(client, callerRunName, warnings) : [];

  // asker task がすでに終端なら ask はもう答えを待っていない。実測(2026-10-22 E2E):
  // reply の後も ask 行はしばらく peek に残る(完了 task 直後の poll で asks=1)ので、
  // 終端 asker の行を外さないと poll ループが同じ ask に 2 回返信してしまう
  // (実測: 2 回目の reply も duplicate: false / answer_message_id: null で通った)。
  const taskStateById = new Map<string, JobState>();
  for (const row of extractTasks(unwrapResult(list))) {
    const id = pickString(row, ID_KEYS);
    if (id !== undefined) {
      taskStateById.set(id, mapTaskState(pickString(row, ["status", "state", "taskStatus"])));
    }
  }
  const unansweredOrTerminal = asks.filter((ask) => {
    const askTaskId = typeof ask["taskId"] === "string" ? ask["taskId"] : null;
    if (askTaskId === null) {
      return true;
    }
    const askerState = taskStateById.get(askTaskId);
    if (askerState === undefined || !TERMINAL_STATES.includes(askerState)) {
      return true;
    }
    const askMessageId = typeof ask["messageId"] === "string" ? ask["messageId"] : "(id 不明)";
    warnings.push(
      `ask ${askMessageId} の asker task ${askTaskId} はすでに ${askerState} なので asks から外しました(回答済みの可能性。同じ ask への 2 回目の返信をしないでください)`,
    );
    return false;
  });

  // 受信箱の unread だけでは「回答済みか」が分からない(reply 後も ask 行は unread のまま残る)。
  // asker の dispatch 受信箱を読み、回答済み・既読なら外し、回答済み・未読なら ask_undelivered に回す
  // (2026-11-07 / 11-08 実測: 回答が asker に配達されず、poll は decision_gate を出し続けた)。
  const deliveries = await classifyAskDeliveries(client, unansweredOrTerminal, warnings);
  const undeliveredAsks: JsonObject[] = [];
  const pendingAsks = unansweredOrTerminal.filter((ask) => {
    const askMessageId = typeof ask["messageId"] === "string" ? (ask["messageId"] as string) : null;
    const delivery = askMessageId === null ? undefined : deliveries.get(askMessageId);
    if (delivery === "received") {
      warnings.push(
        `ask ${askMessageId} は回答済みで asker が回答を受け取っているので asks から外しました(同じ ask への 2 回目の返信をしないでください)`,
      );
      return false;
    }
    if (delivery === "undelivered") {
      undeliveredAsks.push({ ...ask, delivery });
      return false;
    }
    return true;
  });

  const commander =
    workers.length > 0
      ? {
          agent: workers[0]?.["agent"] ?? null,
          status: workers[0]?.["status"] ?? null,
          dispatchId: workers[0]?.["dispatchId"] ?? null,
        }
      : null;

  const blockedReasons = await collectBlockedReasons(
    client,
    {
      state,
      tasks: [task, ...childTasks],
      gates,
      asks: pendingAsks,
      undeliveredAsks,
      workers: [...workers, ...childWorkers],
      rootTaskId: input.taskId,
    },
    warnings,
  );
  const blockedKind = primaryBlockedKind(blockedReasons);
  const estimatedPhase = estimatePhase(state, [...workers, ...childWorkers], gates, pendingAsks);
  // 人間が pane で手を打たないと進まない停止がある(回答が asker に届いていない ask、認証切れ、
  // 指示文が送信されていない worker)。implementation / starting / settling と見せずに blocked に寄せる。
  // turn_unobserved の worker は projection.outcome が in_progress なので running に見える(2026-11-23 実測)。
  const paneStop =
    undeliveredAsks.length > 0 ||
    blockedReasons.some((reason) => reason["kind"] === "agent_auth" || reason["kind"] === "turn_unobserved");
  const phase: JobPhase =
    paneStop && ["implementation", "starting", "settling"].includes(estimatedPhase) ? "blocked" : estimatedPhase;

  // dsh 型の worker は launch token が記録されず dispatch が agent_readiness で死ぬが、
  // pane は注入された goal を完走し `task-update` で報告する(E2E 実測: failed → completed)。
  // state は偽装せず、「報告が後から届く可能性がある」だけを正直に載せる。
  const tokenlessFailedDispatch = dispatchRows.some(
    (dispatch) =>
      (pickString(dispatch, ["status", "state"]) ?? "") === "failed" &&
      pickString(dispatch, ["launch_token_hash", "launchTokenHash"]) === undefined,
  );
  const liveWorker = workers.some((row) => isLiveVerdict(row["liveness"]) || row["status"] === "running");
  const workerReportPending = state === "failed" && tokenlessFailedDispatch && liveWorker;

  return {
    taskId: input.taskId,
    state,
    phase,
    rawStatus: rawStatus ?? null,
    runId,
    title: pickString(task, TITLE_KEYS) ?? null,
    specPreview: preview(task["spec"], 200),
    assigneeHandle: pickString(task, ["assignee_handle", "assigneeHandle"]) ?? null,
    commander,
    workers,
    childCount: allChildTasks.length,
    returnedChildCount: children.length,
    childrenTruncated: allChildTasks.length > children.length,
    children,
    subRuns: subCapture.subRuns,
    subRunsDiscovered: subCapture.subRuns.length,
    subRunScanComplete: subCapture.scanComplete,
    subRunsTruncated: subCapture.subRunsTruncated,
    subRunScanPageCount: subCapture.scanPageCount,
    subRunScanRunCount: subCapture.scanRunCount,
    subRunScanLimit: subCapture.scanLimit,
    subRunOwnershipComplete: subCapture.ownershipComplete,
    subRunWorkerScanComplete: subCapture.workerScanComplete,
    gates,
    asks: pendingAsks,
    undeliveredAsks,
    blockedReasons,
    warnings,
    workerReportPending,
    // worker が「要 attention」なら、ゲート以外の人間側停止(エージェントの承認プロンプトなど)の
    // 可能性がある。E2E で `orca skills get …` の承認待ち Commander が running のまま止まった。
    attentionRequired:
      workers.some((row) => row["requiresAttention"] === true) ||
      blockedReasons.some((reason) => PANE_ACTION_KINDS.includes(reason["kind"] as BlockedKind)),
    attentionNotes: workers
      .filter((row) => row["requiresAttention"] === true)
      .map(
        (row) =>
          `worker ${row["dispatchId"] ?? "?"}: liveness=${row["liveness"] ?? "unknown"}, categories=${JSON.stringify(row["attentionCategories"] ?? [])} — 承認待ちなら terminal(read)で確認`,
      ),
    createdAt: task["created_at"] ?? task["createdAt"] ?? null,
    completedAt: task["completed_at"] ?? task["completedAt"] ?? null,
    nextAction: nextActionHint(state, phase, workers.length + childWorkers.length + dispatchIds.size, blockedKind),
    ...(workerReportPending
      ? {
          workerReportNote:
            "dispatch は launch token 無しで失敗していますが worker terminal は生存中です。worker は task-update で報告するため、この failed は一時的で completed が後から届くことがあります(実測)。poll を打ち切る前に数回待ってください",
        }
      : {}),
  };
}

/** worker-read の出力し尾部をテキストに落とす(実ペイロードは terminal.tail / transcript.tail)。 */
function extractOutputText(read: JsonObject): {
  text: string | null;
  source: string | null;
  terminalStatus: string | null;
  nextCursor: string | null;
} {
  const transcript = isJsonObject(read["transcript"]) ? (read["transcript"] as JsonObject) : undefined;
  const terminal = isJsonObject(read["terminal"]) ? (read["terminal"] as JsonObject) : undefined;
  const status = isJsonObject(read["status"]) ? (read["status"] as JsonObject) : undefined;
  const pane = transcript ?? terminal;
  const lines = pane?.["tail"] ?? pane?.["lines"] ?? read["lines"];

  let text: string | null = null;
  if (Array.isArray(lines)) {
    text = lines.filter((line): line is string => typeof line === "string").join("\n");
  } else if (typeof read["text"] === "string") {
    text = read["text"];
  } else if (typeof read["output"] === "string") {
    text = read["output"];
  }

  return {
    text,
    source: str(read["source"]) ?? null,
    terminalStatus:
      (terminal !== undefined ? str(terminal["status"]) : undefined) ??
      (status !== undefined ? str(status["terminal"]) : undefined) ??
      null,
    nextCursor:
      (terminal !== undefined ? str(terminal["nextCursor"]) : undefined) ?? str(read["cursor"]) ?? null,
  };
}

/** 介入: メッセージ送信(ワーカーへの指示・質問・エスカレーション)。 */
export interface SendMessageInput {
  subject: string;
  body?: string;
  to?: string;
  run?: string;
  type?: string;
  priority?: string;
  threadId?: string;
  taskId?: string;
  dispatchId?: string;
  outcome?: "succeeded" | "failed";
}

const MESSAGE_TYPES = [
  "status",
  "dispatch",
  "worker_done",
  "merge_ready",
  "escalation",
  "handoff",
  "decision_gate",
  "question",
  "heartbeat",
] as const;

export async function sendMessage(client: OrcaClient, input: SendMessageInput): Promise<JsonObject> {
  if (input.type === "worker_done" && input.outcome === undefined) {
    throw new JobError(
      "outcome_required",
      "type: worker_done には outcome(succeeded / failed)が必要です",
      { validTypes: MESSAGE_TYPES },
    );
  }
  if (input.outcome !== undefined && input.type !== "worker_done") {
    throw new JobError(
      "outcome_not_allowed",
      "outcome は type: worker_done でのみ使えます(他種別で付けると worker_done の payload が狂うため)",
      { type: input.type, outcome: input.outcome },
    );
  }
  if (input.type === "worker_done" && input.dispatchId === undefined) {
    // CLI 側が worker_done に dispatchId を要求する(無いと弾かれる)ので先に良い形で伝える
    throw new JobError(
      "dispatch_id_required",
      "type: worker_done には dispatchId が必要です(orca_get_task_status の workers[].dispatchId / commander.dispatchId)",
      { taskId: input.taskId },
    );
  }

  const sent = await runMutation(client, input.run, () =>
    client.send({
      subject: input.subject,
      to: input.to,
      body: input.body,
      type: input.type,
      // worker_done は --outcome が CLI 側で必須。ここで渡さないと outcome が消える。
      outcome: input.outcome,
      priority: input.priority,
      threadId: input.threadId,
      taskId: input.taskId,
      dispatchId: input.dispatchId,
      run: input.run,
    }),
  );
  const source = unwrapResult(sent);

  return {
    ok: true,
    messageId: pickIdDeep(source, ["messageId", "message_id", "id"]) ?? null,
    deliveryId: pickIdDeep(source, ["deliveryId", "delivery_id"]) ?? null,
    to: input.to ?? null,
    runId: input.run ?? null,
    type: input.type ?? null,
    outcome: input.outcome ?? null,
    subject: input.subject,
  };
}

/** 介入: タスクのキャンセル(CLI の手順どおり worker を fence してから task を failed にする)。 */
export interface CancelTaskInput {
  taskId: string;
  run?: string;
  reason?: string;
  mode?: "stop" | "abandon";
  /** 既定 true: 子孫タスクとその worker まで子から順に止める。 */
  cascade?: boolean;
  /** 既定 true: Commander が自作した sub-run の部分木も cascade 対象に含める。 */
  includeSubRuns?: boolean;
}

/** cascade で訪れるタスク数の上限。超過は部分 cancel を避けるため無変更で断る。 */
const MAX_CASCADE_TASKS = 12;
/** 1 タスクあたりの dispatch 数の上限。超過は preflight で無変更断りの理由になる。 */
const MAX_FENCE_PER_TASK = 3;

/**
 * 対象タスクの**子孫を子から順(post-order)**に並べる(テスト対象)。
 *
 * cancel は「この委譲ジョブをキャンセル」なので、Commander だけ止めて
 * 子 Worker を走らせたままにしない。task-list 1 回の `parent_id` から木を作る。
 */
export function collectDescendants(payload: JsonObject, rootTaskId: string): JsonObject[] {
  const tasks = extractTasks(unwrapResult(payload));
  const byParent = new Map<string, JsonObject[]>();
  for (const task of tasks) {
    const parent = pickString(task, ["parent_id", "parentId"]);
    if (parent === undefined) {
      continue;
    }
    const siblings = byParent.get(parent) ?? [];
    siblings.push(task);
    byParent.set(parent, siblings);
  }

  const root = tasks.find((row) => pickString(row, ID_KEYS) === rootTaskId);
  if (root === undefined) {
    return [];
  }

  const ordered: JsonObject[] = [];
  const seen = new Set<string>();
  const visit = (row: JsonObject): void => {
    const id = pickString(row, ID_KEYS);
    if (id === undefined || seen.has(id)) {
      return; // 循環防御
    }
    seen.add(id);
    for (const child of byParent.get(id) ?? []) {
      visit(child);
    }
    ordered.push(row);
  };
  visit(root);
  return ordered;
}

/** 1 タスクの dispatch id を dispatch-show と task 行の両方から集める。 */
async function dispatchIdsOf(client: OrcaClient, task: JsonObject, taskId: string): Promise<Set<string>> {
  const ids = new Set(
    extractDispatches(await client.dispatchShow(taskId))
      .map((dispatch) => pickString(dispatch, DISPATCH_ID_KEYS))
      .filter((value): value is string => value !== undefined),
  );
  const fromRow = pickString(task, TASK_DISPATCH_KEYS);
  if (fromRow !== undefined) {
    ids.add(fromRow);
  }
  return ids;
}

const TERMINAL_STATES: JobState[] = ["completed", "failed", "cancelled"];

/**
 * worker-stop / worker-abandon の receipt が「止まった」と言い切れない状態(実測 2026-10-14:
 * `state: "stop_unknown"` / `processAction: "none"` で返し、dispatch は active のままだった)。
 * これを成功として数えると fullyStopped: true の誤報になる。
 */
const UNCONFIRMED_FENCE_STATES = new Set(["stop_unknown", "abandon_unknown", "unknown", "failed", "error"]);

export async function cancelTask(client: OrcaClient, input: CancelTaskInput): Promise<JsonObject> {
  const list = await client.taskList({ run: input.run, brief: false });
  const task = findTaskById(list, input.taskId);
  const rawStatus = pickString(task, ["status", "state", "taskStatus"]);
  const state = mapTaskState(rawStatus);
  const runId = pickString(task, ["run_id", "runId"]) ?? input.run ?? null;
  const mode = input.mode ?? "stop";
  const reason = input.reason ?? "cancelled";
  const cascade = input.cascade ?? true;

  // 完了・キャンセル済みのタスクには何もしない(冪等)
  if (TERMINAL_STATES.includes(state)) {
    return {
      taskId: input.taskId,
      state,
      cancelled: false,
      cascade,
      runId,
      warnings: [`タスクはすでに ${rawStatus} です。変更していません`],
    };
  }

  const descendants = cascade ? collectDescendants(list, input.taskId) : [task];

  // Commander が sub-run を作っている場合、task ツリーだけ追う cascade は
  // sub-run の worker を走りたままにする(実測: 呼び出し元 Run には子が見えない)。
  // handle 照合で拾った部分木を **sub-run 側が先**に並べる = 呼び出し元 Run の
  // Commander(root)より先に止める。post-order なので各部分木の中も子が先。
  // sub-run を含む cascade は「配下を全部止める」ことを約束する操作なので、
  // 探索の前提(worker-list / run-list / handle)が読めないときにそのまま進めると、
  // 見落とした worker を走りたまま `cancelled: true` で返す(review10 §2)。
  // 前提の読み取り失敗は warning として残すだけでなく、preflight で断る。
  let subCapture: SubRunCapture = EMPTY_CAPTURE;
  const discoveryFailures: string[] = [];
  if (cascade && input.includeSubRuns !== false) {
    const handles = await commanderHandlesWithDispatch(client, task, input.taskId);
    let callerWorkerRows: JsonObject[] = [];
    // review11 §4: 探索機能が無い / Run が特定できないときは「走れないので止まらない」ではなく
    // **安全側で断る**(worker 一覧を読めない状態で fullyStopped: true を返さない)。
    if (typeof client.workerList !== "function") {
      discoveryFailures.push("client が workerList を持たず worker 一覧を読めない");
    } else if (typeof runId !== "string" || runId.length === 0) {
      discoveryFailures.push("呼び出し元 Run が特定できず worker-list を読めない");
    } else {
      try {
        const scan = await scanWorkerRows(client, runId);
        callerWorkerRows = scan.rows;
        if (!scan.complete) {
          discoveryFailures.push(
            `呼び出し元 Run の worker-list を ${scan.pages} ページで打ち切りました(${SCAN_STOP_TEXT[scan.stopReason]})`,
          );
        }
      } catch (error) {
        discoveryFailures.push(`cancel の worker-list に失敗: ${failureLine(error)}`);
      }
      for (const row of callerWorkerRows.map(toWorkerRow)) {
        if (row["taskId"] === input.taskId && typeof row["terminalHandle"] === "string") {
          handles.push(row["terminalHandle"] as string);
        }
      }
    }
    if (handles.length === 0 && callerWorkerRows.length > 0) {
      discoveryFailures.push("worker がいるのに Commander の terminal handle が取得できない(sub-run を照合できない)");
    }
    if (handles.length > 0 && typeof client.runList !== "function") {
      discoveryFailures.push("client が runList を持たず sub-run を探索できない(「sub-run は無い」とは言えない)");
    }
    const capture = await captureSubRuns(client, {
      callerRunId: runId,
      handles,
      taskCreatedAt: task["created_at"] ?? task["createdAt"],
      enabled: true,
      callerTaskId: input.taskId,
    });
    subCapture = {
      ...capture,
      warnings: [...capture.warnings, ...discoveryFailures.map((line) => `cancel 前提の読み取りに失敗: ${line}`)],
    };
    if (subCapture.scanFailed) {
      discoveryFailures.push("sub-run 探索の run-list が読めない");
    }
    if (discoveryFailures.length > 0) {
      throw new JobError(
        "cancel_discovery_incomplete",
        `cascade cancel の前提となる探索(worker-list / run-list / handle)が揃わないため、何も変更していません(sub-run を見落とすと「全部止めた」の誤報になります)。${discoveryFailures.join(" / ")}。sub-run を巻き込まずに止めるなら includeSubRuns: false(または cascade: false)`,
        {
          taskId: input.taskId,
          runId,
          discoveryFailures,
          subRunsDiscovered: capture.subRuns.length,
          subRunScanComplete: capture.scanComplete,
        },
      );
    }
  }

  // P4 / P5(review9 §6): 所有検証に失敗した sub-run は auto-cancel の対象にしない。
  // verified は coordinator_handle + pane key / incarnation まで一致した Run だけ。
  // probable(来歴の確認が取れない)/ unverified / conflicting を叩くと、
  // 別 job・別 terminal の worker を止める事故になる。
  const eligibleRunIds = new Set(
    subCapture.subRuns
      .filter((row) => row["cancelEligible"] === true && typeof row["runId"] === "string")
      .map((row) => row["runId"] as string),
  );
  // task が無い sub-run は止める対象が無いので拒否の理由にしない(停止後に task を問わず読み直す)。
  const emptyRunIds = new Set(
    subCapture.subRuns
      .filter((row) => row["empty"] === true && typeof row["runId"] === "string")
      .map((row) => row["runId"] as string),
  );
  const unverifiedRuns = subCapture.subRuns.filter((row) => row["cancelEligible"] !== true && row["empty"] !== true);
  if (unverifiedRuns.length > 0) {
    throw new JobError(
      "cancel_ownership_unverified",
      `sub-run ${unverifiedRuns.length} 件の所有関係が verified ではないため、何も変更していません(auto-cancel は verified のみ)。subRuns[].ownership / verificationReasons を確認してください。sub-run を含めずに止めるなら includeSubRuns: false(または cascade: false)、sub-run 側は Run を名指しで個別にキャンセルしてください`,
      {
        taskId: input.taskId,
        runId,
        subRuns: subCapture.subRuns.map((row) => ({
          runId: row["runId"] ?? null,
          ownership: row["ownership"] ?? null,
          cancelEligible: row["cancelEligible"] ?? false,
          verificationReasons: row["verificationReasons"] ?? [],
        })),
      },
    );
  }
  const subRunTargets = subCapture.subtreeTasks.filter(
    (row) => typeof row["__runId"] !== "string" || eligibleRunIds.has(row["__runId"]),
  );

  const targets = [...subRunTargets, ...descendants];

  // 上限超過は**何も変更する前に**断る。collectDescendants は post-order なので、
  // 子孫を 12 件で切ると末尾の root(Commander)だけが対象から漏れ、
  // 「一部しか止めていないのに cancelled: true」になり得る。部分 cancel を黙って
  // 返すより、cascade: false か個別 cancel を選んでもらう方が安全。
  if (targets.length > MAX_CASCADE_TASKS) {
    throw new JobError(
      "cancel_scope_too_large",
      `cascade 対象が ${targets.length} 件あり、上限 ${MAX_CASCADE_TASKS} 件を超えます(sub-run 含む)。何も変更していません。cascade: false で対象タスクだけ止めるか、子タスクを個別にキャンセルしてください`,
      {
        taskId: input.taskId,
        runId,
        taskCount: targets.length,
        maxCascadeTasks: MAX_CASCADE_TASKS,
        subRunsDiscovered: subCapture.subRuns.length,
        sampleTaskIds: targets.slice(0, 5).map((row) => pickString(row, ID_KEYS) ?? null),
      },
    );
  }
  const warnings: string[] = [...subCapture.warnings];

  // Phase 1: preflight — 全 target の dispatch を**変更前に**読み切って上限を点検する。
  // 処理しながら検査すると「子 A は cancel 済み、子 B で dispatch 5 件を発見 → error」
  // という部分 cancel になる。silent slice で黙って切っても同じ事故(dispatch D を
  // 生かしたまま task だけ failed にし、cancelled: true を返す)になるので、ここで断る。
  const dispatchesByTarget = new Map<string, string[]>();
  for (const target of targets) {
    const targetId = pickString(target, ID_KEYS) ?? input.taskId;
    const targetState = mapTaskState(pickString(target, ["status", "state", "taskStatus"]));
    if (TERMINAL_STATES.includes(targetState)) {
      continue; // 終端の子は触らない
    }
    const dispatchIds = [...(await dispatchIdsOf(client, target, targetId))];
    if (dispatchIds.length > MAX_FENCE_PER_TASK) {
      throw new JobError(
        "cancel_dispatch_scope_too_large",
        `task ${targetId} に ${dispatchIds.length} dispatch があり、上限 ${MAX_FENCE_PER_TASK} を超えています。何も変更していません。個別に worker-stop してから再試行してください`,
        {
          taskId: targetId,
          runId,
          dispatchCount: dispatchIds.length,
          maxDispatchesPerTask: MAX_FENCE_PER_TASK,
          dispatchIds: dispatchIds.slice(0, 6),
        },
      );
    }
    dispatchesByTarget.set(targetId, dispatchIds);
  }

  const workers: JsonObject[] = [];
  const tasks: JsonObject[] = [];
  let fenceFailures = 0;
  /** Commander のタスクが cancel の確定前に自分で終わっていたら、その状態(上書きしない)。 */
  let rootSettled: { state: JobState; rawStatus: string | null } | undefined;
  // 同一 dispatch を 2 回叩かない(sub-run 集約と task ツリーが同じ dispatch を重ねて持つことがある)。
  const fencedDispatchIds = new Set<string>();

  // Phase 2: mutation — 子から順に「worker を fence → task を failed/cancelled」(CLI の手順)
  for (const target of targets) {
    const targetId = pickString(target, ID_KEYS) ?? input.taskId;
    const dispatchIds = (dispatchesByTarget.get(targetId) ?? []).filter((dispatchId) => !fencedDispatchIds.has(dispatchId));
    if (dispatchesByTarget.get(targetId) === undefined) {
      continue; // preflight で終端と判定した target
    }

    const fenced: JsonObject[] = [];
    const failedDispatches: string[] = [];
    for (const dispatchId of dispatchIds) {
      fencedDispatchIds.add(dispatchId);
      try {
        const fencedResult = unwrapResult(
          mode === "abandon" ? await client.workerAbandon(dispatchId) : await client.workerStop(dispatchId),
        );
        const resultState = pickString(fencedResult, ["state", "workerState", "status"]) ?? null;
        fenced.push({
          dispatchId,
          taskId: targetId,
          action: mode,
          resultState,
          processAction: pickString(fencedResult, ["processAction", "process_action"]) ?? null,
        });
        // 実測(review11 検証): worker-stop が stop_unknown / processAction: none を返すことがある。
        // この場合 dispatch は active のままで、後続の task-update は task_not_startable で落ちる。
        // 「fence できた」と数えると fullyStopped: true の誤報になるため、失敗として数える。
        if (resultState === null || UNCONFIRMED_FENCE_STATES.has(resultState)) {
          failedDispatches.push(dispatchId);
          fenceFailures += 1;
          warnings.push(
            `dispatch ${dispatchId} の ${mode} は停止を確定していません(result: ${resultState ?? "状態無し"})。pane / worker を確認してください`,
          );
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        fenced.push({ dispatchId, taskId: targetId, action: mode, error: message });
        failedDispatches.push(dispatchId);
        fenceFailures += 1;
        warnings.push(`dispatch ${dispatchId} の ${mode} に失敗: ${message}`);
      }
    }
    workers.push(...fenced);

    // 対象(Commander)の worker が止められた保証が無いなら、task だけ failed にして
    // cancelled: true を返さない = 「論理 cancel」と「実プロセス停止」のズレを放置しない。
    // Commander はこれ以上 orchestration を進める主体なので、走りたままの cancel 宣言は危険。
    if (targetId === input.taskId && failedDispatches.length > 0) {
      throw new JobError(
        "cancel_incomplete",
        "Commander worker の停止に失敗したため、ジョブを完全にキャンセルできませんでした。対象 task は更新していません。worker が stop_unknown を返した場合は dispatch が active のままなので、pane を確認して worker を止めてから再試行してください(停止を確定できないため task-update は task_not_startable で拒否されます)。",
        {
          taskId: targetId,
          runId,
          state: "partial",
          cancelled: false,
          fullyStopped: false,
          failedDispatches,
          cancelledTasks: tasks,
          fencedWorkers: workers,
        },
      );
    }

    // sub-run 側のタスクは sub-run 名義で叩く(task-update の Run スコープは
    // バインドで決まるので、runMutation が consumer_fenced 時にその run へ切り替える)。
    const targetRun = typeof target["__runId"] === "string" ? (target["__runId"] as string) : (runId ?? undefined);
    // fence の直前に自分で終わったタスクを cancelled で上書きしない(2026-11-08 E2E 実測: Commander が 14:22:11 に
    // worker_done で完了 → 4 秒後の cancel の worker-stop は resultState: succeeded / processAction: none の空振り、
    // 続く task-update が completed の task を failed / "cancelled: …" に書き換えた)。preflight の task-list は
    // fence より前の状態なので、確定の直前に読み直す。読めなければ従来どおり確定する。
    if (typeof targetRun === "string") {
      const current = await readTaskState(client, targetRun, targetId);
      if (current !== undefined && TERMINAL_STATES.includes(current.state)) {
        tasks.push({
          taskId: targetId,
          state: current.state,
          rawStatus: current.rawStatus,
          settledBeforeCancel: true,
          fenced,
          runId: targetRun,
        });
        warnings.push(
          `タスク ${targetId} は cancel の確定前に ${current.state} で終わっていたので、cancelled で上書きしていません`,
        );
        if (targetId === input.taskId) {
          rootSettled = current;
        }
        continue;
      }
    }
    try {
      await runMutation(client, targetRun, () =>
        client.taskUpdate({
          id: targetId,
          status: "failed",
          result: `cancelled: ${reason}`,
          run: targetRun,
        }),
      );
      tasks.push({ taskId: targetId, state: "cancelled", fenced, runId: targetRun ?? null });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const boundRun = error instanceof OrcaCommandError ? extractBoundRun(error.message) : undefined;
      if (targetId === input.taskId) {
        // 対象(Commander)の確定だけ失敗した = ジョブはキャンセルしきれない
        throw new JobError(
          "cancel_incomplete",
          `worker は fence しましたが task のキャンセル確定に失敗しました: ${message}`,
          {
            taskId: input.taskId,
            runId,
            state: "partial",
            cancelled: false,
            fullyStopped: fenceFailures === 0,
            fencedWorkers: workers,
            cancelledTasks: tasks,
            boundRun,
          },
        );
      }
      warnings.push(`子タスク ${targetId} のキャンセル確定に失敗: ${message}`);
      tasks.push({ taskId: targetId, state: "incomplete", fenced, error: message });
    }
  }

  // P5(review9 §6): 停止後に worker を読み直し、残っている worker を正直に出す。
  // 探索を打ち切った(scanComplete: false / subRunsTruncated)場合は「全部止めた」と宣言しない。
  const cancelledTaskIds = new Set(tasks.map((row) => row["taskId"]).filter((id): id is string => typeof id === "string"));
  const residualRuns = [runId, ...eligibleRunIds, ...emptyRunIds];
  // 読み直せる Run が 1 つも無い = 残存 worker を検証できない(review11 §4 の安全側)。
  const residualUnverifiable = !residualRuns.some((run) => typeof run === "string" && run.length > 0);
  const scanIncomplete =
    !subCapture.scanComplete || subCapture.subRunsTruncated || !subCapture.workerScanComplete || residualUnverifiable;
  const residual = await residualLiveWorkers(client, residualRuns, cancelledTaskIds, emptyRunIds);
  if (emptyRunIds.size > 0) {
    warnings.push(
      `task がまだ無い sub-run ${emptyRunIds.size} 件(${[...emptyRunIds].join(", ")})は止める対象が無いので触っていません。停止後にその worker-list を読み直し、競合で起動した worker があれば residualWorkers に出します`,
    );
  }
  if (scanIncomplete) {
    warnings.push(
      residualUnverifiable
        ? "停止後に worker-list を読み直せる Run が特定できないため、stop の完了を保証できません(fullyStopped: false)"
        : "探索を打ち切ったため、stop の完了を保証できません(fullyStopped: false)",
    );
  }
  if (residual.length > 0) {
    warnings.push(`停止後に読み直したところ ${residual.length} 個の worker が生存しています(pane を確認してください)`);
  }

  if (rootSettled !== undefined) {
    // ジョブ自体は cancel より先に終わっていた。cancel したとは言わず、実際の状態を返す。
    return {
      taskId: input.taskId,
      state: rootSettled.state,
      rawStatus: rootSettled.rawStatus,
      cancelled: false,
      settledBeforeCancel: true,
      fullyStopped: fenceFailures === 0 && !scanIncomplete && residual.length === 0,
      cascade,
      taskCount: tasks.length,
      runId,
      subRunsDiscovered: subCapture.subRuns.length,
      subRuns: subCapture.subRuns,
      subRunScanComplete: subCapture.scanComplete,
      subRunsTruncated: subCapture.subRunsTruncated,
      subRunOwnershipComplete: subCapture.ownershipComplete,
      subRunWorkerScanComplete: subCapture.workerScanComplete,
      residualWorkers: residual,
      mode,
      reason,
      tasks,
      workers,
      warnings,
      note: `ジョブは cancel の確定前に ${rootSettled.state} で終わっていたので、Commander のタスクは更新していません(子孫の停止・確定は上の tasks のとおり)。結果は orca_get_task_result で読めます`,
    };
  }

  return {
    taskId: input.taskId,
    state: "cancelled",
    cancelled: true,
    // fence 失敗 / 探索の打ち切り / 停止後も残った worker が 1 つでもあれば fullyStopped: false
    fullyStopped: fenceFailures === 0 && !scanIncomplete && residual.length === 0,
    cascade,
    taskCount: tasks.length,
    runId,
    subRunsDiscovered: subCapture.subRuns.length,
    subRuns: subCapture.subRuns,
    subRunScanComplete: subCapture.scanComplete,
    subRunsTruncated: subCapture.subRunsTruncated,
    subRunOwnershipComplete: subCapture.ownershipComplete,
    subRunWorkerScanComplete: subCapture.workerScanComplete,
    residualWorkers: residual,
    mode,
    reason,
    tasks,
    workers,
    warnings,
    note: cascade
      ? "CLI のキャンセル手順を子から順に適用しました(worker fence → task failed/cancelled)"
      : "CLI のキャンセル手順を対象タスクにだけ適用しました(cascade: false)",
  };
}

/** 停止後に読み直して、まだ走っている worker を返す(P5: fullyStopped の根拠を実データにする)。 */
async function residualLiveWorkers(
  client: OrcaClient,
  runs: Array<string | null>,
  taskIds: Set<string>,
  /** task を問わず生存 worker を残存とみなす Run(preflight 時点で空だった sub-run)。 */
  anyTaskRuns: ReadonlySet<string> = new Set(),
): Promise<JsonObject[]> {
  const LIVE = new Set(["running", "blocked", "queued", "unknown"]);
  const residual: JsonObject[] = [];
  const seen = new Set<string>();
  for (const run of runs) {
    if (typeof run !== "string" || run.length === 0 || seen.has(run)) {
      continue;
    }
    seen.add(run);
    try {
      const scan = await scanWorkerRows(client, run);
      if (!scan.complete) {
        // 打ち切り = 残存 worker を検証できない。「読めない」と同じ扱いで正直に残す
        residual.push({
          taskId: null,
          dispatchId: null,
          runId: run,
          status: "scan_incomplete",
          error: `${scan.pages} ページで打ち切り(${SCAN_STOP_TEXT[scan.stopReason]})`,
        });
      }
      for (const row of scan.rows.map(toWorkerRow)) {
        const taskId = row["taskId"];
        const status = row["status"];
        if (!anyTaskRuns.has(run) && (typeof taskId !== "string" || !taskIds.has(taskId))) {
          continue;
        }
        if (typeof status === "string" && LIVE.has(status)) {
          residual.push({ taskId: taskId ?? null, dispatchId: row["dispatchId"] ?? null, runId: run, status });
        }
      }
    } catch (error) {
      // 読み直せない = 検証できないので、呼び出し側が判断できる形で残す
      residual.push({ taskId: null, dispatchId: null, runId: run, status: "unreadable", error: failureLine(error) });
    }
  }
  return residual;
}

/** 介入: 完了したジョブの worker terminal を worker-release で閉じる(1.4.245)。 */
export interface ReleaseTaskInput {
  taskId: string;
  run?: string;
  /** 既定 true: 子孫タスクの worker も対象にする。 */
  cascade?: boolean;
  /** 既定 true: verified な sub-run の worker も対象にする。 */
  includeSubRuns?: boolean;
}

/**
 * retain されていても worker-release で閉じてよい `retainedReason`。
 *
 * `user_requested` は worker-keep-open の印で、1.4.250 は **新しい worktree(new-child / new-top-level)で起動した
 * worker を既定でこれにする**(worker-start help: "a worker started in a new worktree … is kept open, so release it
 * when no one will use its chat"。worker-release help: "call it … to clear a worker-keep-open")。orca-mcp の Commander は
 * new-child で起動するので、完了後は必ず `user_requested` で残る(2026-11-08 E2E 実測: 4 ジョブすべて)。
 * Orca 本体も `user_requested` は release を進め、UI の Keep open(`user_kept`)と引き取り(`user_takeover`)だけを
 * retained で拒否する(`worker-terminal-ownership.ts` / `worker-terminal-release.ts`)。
 */
const RELEASABLE_RETAINED_REASONS: ReadonlySet<string> = new Set(["user_requested"]);

/** 1 回の release で閉じる terminal 数の上限(cancel の 12 タスク × 3 dispatch に揃える)。 */
const MAX_RELEASES = MAX_CASCADE_TASKS * MAX_FENCE_PER_TASK;

/**
 * worker-release の receipt の分類。help: "Only release_unknown exits 1; retained, release_pending, and
 * already_released exit 0." — exit 0 でも閉じたとは限らないので、閉じたと数えるのは released / already_released だけ。
 * - release_pending: 閉じている途中(まだ閉じ終わっていない)。
 * - retained: 閉じなかった。help では terminal を持たない dispatch("has no owned terminal resource and is reported
 *   retained")だが、引き取られた / 来歴が証明できない terminal も閉じない("Never closes … unproven identities")ので
 *   「閉じる物が無かった」とは言い切れない。保守的に fullyReleased を落とす。
 * - それ以外(release_unknown / 状態無し / 未知の値): 閉じたと確定していない。
 */
const CLOSED_RELEASE_STATES = new Set(["released", "already_released"]);

type ReleaseOutcome = "released" | "pending" | "not_closed" | "unconfirmed";

function classifyReleaseState(state: string | null): ReleaseOutcome {
  if (state !== null && CLOSED_RELEASE_STATES.has(state)) {
    return "released";
  }
  if (state === "release_pending") {
    return "pending";
  }
  if (state === "retained") {
    return "not_closed";
  }
  return "unconfirmed";
}

export async function releaseTask(client: OrcaClient, input: ReleaseTaskInput): Promise<JsonObject> {
  const list = await client.taskList({ run: input.run, brief: false });
  const task = findTaskById(list, input.taskId);
  const rawStatus = pickString(task, ["status", "state", "taskStatus"]);
  // cancel 済み(failed + "cancelled: …")は poll / result と同じく cancelled で返す(2026-11-08 E2E: release だけ failed だった)。
  const state = taskRowState(task);
  const runId = pickString(task, ["run_id", "runId"]) ?? input.run ?? null;
  const cascade = input.cascade ?? true;

  // worker-release は settled な worker にしか効かないが、ジョブが走っている間に配下の terminal を
  // 閉じると Commander が子の pane を読む・retain する判断を奪う。終わったジョブだけを片付ける。
  // readiness で落ちた起動はタスクが failed になるので終端として通る(2026-11-01 実測: codex が PATH に無く
  // cmd だけの pane が残り、receipt の recovery が "… Close it with: … worker-release"。release で閉じた)。
  // queued も許すのは保険: 起動前に落ちたタスク(agent_unconfigured 等)は ready のままで worker も pane も無く
  // 何も閉じない(同日実測)。pane が残ったまま queued になり得るのは worker-start の outcome_unknown だけ(未再現)。
  // 走っている worker は下の not_settled / report_pending で 1 件ずつ守る。
  if (!TERMINAL_STATES.includes(state) && state !== "queued") {
    throw new JobError(
      "release_job_active",
      `タスク ${input.taskId} はまだ ${rawStatus ?? state} です。何も変更していません。完了を待つか、orca_cancel_task で止めてから後片付けしてください`,
      { taskId: input.taskId, runId, state, rawStatus: rawStatus ?? null },
    );
  }

  const warnings: string[] = [];
  let discoveryComplete = true;
  // Run ごとの対象タスク。sub-run → 呼び出し元 Run の順に閉じる(Commander の terminal は最後)。
  const targetsByRun = new Map<string, Set<string>>();
  const addTargets = (run: string, rows: JsonObject[]): void => {
    const ids = targetsByRun.get(run) ?? new Set<string>();
    for (const row of rows) {
      const id = pickString(row, ID_KEYS);
      if (id !== undefined) {
        ids.add(id);
      }
    }
    targetsByRun.set(run, ids);
  };

  let subCapture: SubRunCapture = EMPTY_CAPTURE;
  if (cascade && input.includeSubRuns !== false) {
    const handles = await commanderHandlesWithDispatch(client, task, input.taskId);
    if (typeof runId === "string" && runId.length > 0 && typeof client.workerList === "function") {
      try {
        for (const row of (await scanWorkerRows(client, runId)).rows.map(toWorkerRow)) {
          if (row["taskId"] === input.taskId && typeof row["terminalHandle"] === "string") {
            handles.push(row["terminalHandle"] as string);
          }
        }
      } catch (error) {
        warnings.push(`sub-run 照合用の worker-list に失敗: ${failureLine(error)}`);
      }
    }
    // 所有確認は terminal list の来歴を使う。Commander の terminal を閉じる前(= 変更前)に済ませる。
    subCapture = await captureSubRuns(client, {
      callerRunId: runId,
      handles,
      taskCreatedAt: task["created_at"] ?? task["createdAt"],
      enabled: true,
      callerTaskId: input.taskId,
    });
    warnings.push(...subCapture.warnings);
    if (subCapture.scanFailed || !subCapture.scanComplete || subCapture.subRunsTruncated) {
      discoveryComplete = false;
    }
  }
  // 閉じるのは verified な sub-run だけ(cancel と同じ境界)。それ以外は報告して触らない。
  // task が無い sub-run は閉じる worker も無いので skipped に数えない。
  const skippedSubRuns = subCapture.subRuns
    .filter((row) => row["cancelEligible"] !== true && row["empty"] !== true)
    .map((row) => ({
      runId: row["runId"] ?? null,
      ownership: row["ownership"] ?? null,
      verificationReasons: row["verificationReasons"] ?? [],
    }));
  for (const subRun of subCapture.subRuns.filter((row) => row["cancelEligible"] === true)) {
    const subRunId = subRun["runId"] as string;
    addTargets(
      subRunId,
      subCapture.subtreeTasks.filter((row) => row["__runId"] === subRunId),
    );
  }
  if (typeof runId === "string" && runId.length > 0) {
    addTargets(runId, cascade ? collectDescendants(list, input.taskId) : [task]);
  } else {
    discoveryComplete = false;
    warnings.push("呼び出し元 Run が特定できないため、worker-list を読めません");
  }

  // Phase 1: preflight — 対象 worker を読み切って分類し、上限超過は何も変更する前に断る。
  const candidates: JsonObject[] = [];
  const alreadyReleased: JsonObject[] = [];
  const skipped: JsonObject[] = [];
  const reportSuspects: JsonObject[] = [];
  for (const [run, taskIds] of targetsByRun) {
    let scan: PagedScan;
    try {
      scan = await scanWorkerRows(client, run);
    } catch (error) {
      discoveryComplete = false;
      warnings.push(`Run ${run} の worker-list に失敗: ${failureLine(error)}`);
      continue;
    }
    if (!scan.complete) {
      discoveryComplete = false;
      warnings.push(`Run ${run} の worker-list を ${scan.pages} ページで打ち切りました(${SCAN_STOP_TEXT[scan.stopReason]})`);
    }
    for (const raw of scan.rows) {
      const row = toWorkerRow(raw);
      const taskId = row["taskId"];
      const dispatchId = row["dispatchId"];
      if (typeof taskId !== "string" || !taskIds.has(taskId) || typeof dispatchId !== "string") {
        continue;
      }
      const base = { dispatchId, taskId, runId: run, terminalState: row["terminalState"] ?? null };
      const resource = isJsonObject(raw["resource"]) ? (raw["resource"] as JsonObject) : {};
      const retainedReason = pickString(resource, ["retainedReason", "retained_reason"]);
      if (row["terminalState"] === "released") {
        alreadyReleased.push(base);
      } else if (row["status"] !== "completed" && row["status"] !== "failed") {
        // help: worker-release は settled(succeeded / failed)な worker の後片付け専用
        skipped.push({ ...base, reason: "not_settled", status: row["status"] ?? null });
      } else if (retainedReason !== undefined && !RELEASABLE_RETAINED_REASONS.has(retainedReason)) {
        // user_kept(UI の Keep open)/ user_takeover(pane での引き取り)などはユーザーの意図か Orca が閉じない理由。
        // `user_requested` は keep-open で、新しい worktree の worker は既定でこれになる(下の定数)ので閉じてよい。
        skipped.push({ ...base, reason: "user_retained", retainedReason });
      } else if (row["status"] === "failed" && isLiveVerdict(row["liveness"])) {
        reportSuspects.push(base);
      } else {
        candidates.push(base);
      }
    }
  }
  // dsh 型(launch token 無しで dispatch だけ失敗)の worker は pane が goal を完走して task-update で
  // 報告する(poll の workerReportPending と同じ判定)。dispatch は failed = settled なので worker-release は
  // 閉じてしまう — 生きている failed worker は dispatch-show で token を確かめ、無ければ触らない。
  const dispatchesByTask = new Map<string, JsonObject[] | null>();
  for (const suspect of reportSuspects) {
    const taskId = suspect["taskId"] as string;
    if (!dispatchesByTask.has(taskId)) {
      try {
        dispatchesByTask.set(taskId, extractDispatches(await client.dispatchShow(taskId)));
      } catch (error) {
        dispatchesByTask.set(taskId, null);
        warnings.push(`task ${taskId} の dispatch-show に失敗: ${failureLine(error)}`);
      }
    }
    const dispatches = dispatchesByTask.get(taskId);
    const dispatch = dispatches?.find((row) => pickString(row, DISPATCH_ID_KEYS) === suspect["dispatchId"]);
    if (dispatch === undefined) {
      skipped.push({ ...suspect, reason: "report_pending", detail: "生きている failed worker の launch token を確認できない" });
    } else if (pickString(dispatch, ["launch_token_hash", "launchTokenHash"]) === undefined) {
      skipped.push({ ...suspect, reason: "report_pending", detail: "launch token 無しで dispatch だけ失敗し pane は生存中(task-update で報告が届き得る)" });
    } else {
      candidates.push(suspect);
    }
  }
  if (candidates.length > MAX_RELEASES) {
    throw new JobError(
      "release_scope_too_large",
      `解放対象の worker が ${candidates.length} 件あり、上限 ${MAX_RELEASES} 件を超えます。何も変更していません。cascade: false で Commander だけ解放するか、子タスクごとに解放してください`,
      { taskId: input.taskId, runId, candidateCount: candidates.length, maxReleases: MAX_RELEASES },
    );
  }

  // Phase 2: mutation — worker-release は dispatch 単位で冪等(2 回目は already_released)。
  // Run バインドを要求しないので runMutation を通さない(2026-10-31 実測: 親 Run にバインドした terminal から
  // sub-run の worker を release して released、sub-run の coordinator_handle / consumer_generation は不変)。
  // runMutation を通すと fenced 時の run-use で sub-run の担当を Commander から奪い、戻さない。
  const results: JsonObject[] = [];
  const counts: Record<ReleaseOutcome | "failed", number> = {
    released: 0,
    pending: 0,
    not_closed: 0,
    unconfirmed: 0,
    failed: 0,
  };
  for (const candidate of candidates) {
    const dispatchId = candidate["dispatchId"] as string;
    try {
      const receipt = unwrapResult(await client.workerRelease(dispatchId));
      const resultState = pickString(receipt, ["state", "releaseState", "status"]) ?? null;
      const outcome = classifyReleaseState(resultState);
      counts[outcome] += 1;
      const archive = isJsonObject(receipt["archive"]) ? receipt["archive"] : undefined;
      results.push({
        ...candidate,
        state: resultState,
        outcome,
        processAction: pickString(receipt, ["processAction", "process_action"]) ?? null,
        archiveStatus: archive !== undefined ? (pickString(archive, ["status"]) ?? null) : null,
        // release_unknown の理由と次の手順(2026-10-31 実測: pane が消えた worker は
        // "The recorded terminal no longer resolves; whether its process is gone cannot be proven.")。
        ...(outcome === "released"
          ? {}
          : {
              lastError: pickString(receipt, ["lastError", "last_error"]) ?? null,
              recovery: pickString(receipt, ["recovery"]) ?? null,
            }),
      });
      if (outcome === "pending") {
        warnings.push(`dispatch ${dispatchId} の release はまだ閉じ終わっていません(release_pending)。後で worker-list の terminalState を確認する`);
      } else if (outcome === "not_closed") {
        warnings.push(`dispatch ${dispatchId} の terminal は閉じられませんでした(retained: 閉じる terminal が無い、または Orca が閉じてよいと証明できない)`);
      } else if (outcome === "unconfirmed") {
        warnings.push(`dispatch ${dispatchId} の release は terminal を閉じたと確定していません(result: ${resultState ?? "状態無し"})`);
      }
    } catch (error) {
      counts.failed += 1;
      results.push({ ...candidate, outcome: "failed", error: failureLine(error) });
      warnings.push(`dispatch ${dispatchId} の release に失敗: ${failureLine(error)}`);
    }
  }

  const notSettled = skipped.filter((row) => row["reason"] === "not_settled" || row["reason"] === "report_pending").length;
  // user_retained は fullyReleased を落とさない(ユーザーの意図)が、pane は残るので件数と warning で目立たせる。
  // 2026-10-31 実測: 承認プロンプトに pane で答えただけで retainedReason: "user_takeover" になり、閉じずに残った。
  const retainedByUserCount = skipped.filter((row) => row["reason"] === "user_retained").length;
  if (retainedByUserCount > 0) {
    warnings.push(
      `${retainedByUserCount} 件の worker はユーザーが引き取った / retain した terminal なので閉じていません(skipped の user_retained)。` +
        "pane で承認に答えただけでも引き取り扱いになる。不要なら pane を手で閉じる",
    );
  }
  return {
    taskId: input.taskId,
    runId,
    state,
    cascade,
    releasedCount: counts.released,
    pendingCount: counts.pending,
    notClosedCount: counts.not_closed,
    failedCount: counts.unconfirmed + counts.failed,
    retainedByUserCount,
    // 全候補が閉じたと確定し、探索漏れ・触らなかった sub-run・settled でない / 報告待ちの worker が無いときだけ true。
    // user_retained はユーザーの意図なので数えない。
    fullyReleased:
      counts.released === candidates.length && discoveryComplete && skippedSubRuns.length === 0 && notSettled === 0,
    results,
    alreadyReleased,
    skipped,
    subRunsDiscovered: subCapture.subRuns.length,
    skippedSubRuns,
    warnings,
    note: "worker-release は閉じる前に出力を archive するので、orca_get_task_result の worker 出力は引き続き読める(results[].archiveStatus が unavailable なら archive は取れていない)。worktree は削除しない",
  };
}

/**
 * 介入: 判断ゲートを承認/却下して Commander を進める(Human-in-the-loop)。
 *
 * gate は Run バインドスコープ(gate-resolve に --run は無い)なので、
 * consumer_fenced になったときだけ runMutation が run-use で切り替えて 1 回再試行する。
 * 解決済みゲートには何もしない(冪等)。
 */
export interface ResolveGateInput {
  gateId: string;
  resolution: string;
  run: string;
  /**
   * 解決してよいゲートが**この job(親 task)のものか**を点検するための任意指定(review10 §3)。
   * 指定したゲート task がこの task そのもの、またはその部分木に属さない場合は
   * `gate_task_mismatch` で**何も変更する前に**拒否する。
   */
  taskId?: string;
}


export async function resolveGate(client: OrcaClient, input: ResolveGateInput): Promise<JsonObject> {
  const listed = unwrapResult(await client.gateList({ run: input.run }));
  const gates = extractGates(listed);
  const gate = gates.find((row) => pickString(row, ["gateId", "gate_id", "id"]) === input.gateId);
  if (gate === undefined) {
    throw new JobError(
      "gate_not_found",
      `ゲート ${input.gateId} が Run ${input.run} に見つかりません`,
      { gateId: input.gateId, run: input.run, gateCount: gates.length },
    );
  }

  const gateRunId = pickString(gate, ["run_id", "runId"]) ?? input.run;
  const taskId = pickString(gate, ["task_id", "taskId"]) ?? null;
  const status = pickString(gate, ["status", "state"]);

  // **変更前に** gateId と run の組を点検する。gate-list は `--run` で名指しした Run を
  // 読むが、行の `run_id` が指定 Run と違うなら「指定 Run のゲート」という前提が崩れる。
  // gate-resolve には `--run` が無いので、このまま叩くと別 Run のゲートを解決する
  // (runMutation が gate 側の Run へ binding を切り替えてしまう)。
  if (gateRunId !== input.run) {
    throw new JobError(
      "gate_run_mismatch",
      `ゲート ${input.gateId} の所属 Run は ${gateRunId} です(指定 ${input.run} と一致しません)。何も変更していません。poll の gates[].runId を run に渡してください`,
      { gateId: input.gateId, requestedRun: input.run, gateRunId, taskId },
    );
  }

  const runId = gateRunId;

  // 認可の境界(review10 §3): gate-resolve は「Run ID と Gate ID を知る誰でも」解決できる CLI 構造。
  // MCP 側は単一ユーザー / 信頼できるクライアント前提で認可を持たないので、呼び出し側が
  // 「自分の job のゲートか」を点検できる口を任意で持つ。指定された task と無関係なゲートを
  // 解決しないための gate で、部分木(この task が分解した子孫)は許可する。
  const gateTaskId = pickString(gate, ["task_id", "taskId"]) ?? null;
  if (input.taskId !== undefined && gateTaskId !== input.taskId) {
    const related = new Set<string>([input.taskId]);
    const listed = await client.taskList({ run: input.run, brief: false });
    for (const row of collectDescendants(listed, input.taskId)) {
      const id = pickString(row, ID_KEYS);
      if (id !== undefined) {
        related.add(id);
      }
    }
    if (gateTaskId === null || !related.has(gateTaskId)) {
      throw new JobError(
        "gate_task_mismatch",
        `ゲート ${input.gateId} の task は ${gateTaskId ?? "無し"} で、指定した task ${input.taskId}(とその部分木)に属しません。何も変更していません。sub-run のゲートは呼び出し元 Run の task 部分木に属さないので taskId を外して解決してください(点検させたいなら poll の gates[].taskId を渡す)`,
        { gateId: input.gateId, gateTaskId, requestedTaskId: input.taskId, run: input.run },
      );
    }
  }

  // 解決済みゲートには触らない(冪等)。CLI は解決の取り消しを支持していない。
  if (status !== undefined && status.toLowerCase() !== "pending") {
    return {
      gateId: input.gateId,
      resolved: false,
      status,
      taskId,
      runId,
      warnings: [`ゲートはすでに ${status} です。変更していません`],
    };
  }

  const resolved = unwrapResult(
    await runMutation(client, runId, () =>
      client.gateResolve({ id: input.gateId, resolution: input.resolution }),
    ),
  );
  const gateRow = isJsonObject(resolved["gate"]) ? (resolved["gate"] as JsonObject) : resolved;

  return {
    gateId: pickString(gateRow, ["gateId", "gate_id", "id"]) ?? input.gateId,
    resolved: true,
    status: pickString(gateRow, ["status", "state"]) ?? "resolved",
    resolution: pickString(gateRow, ["resolution"]) ?? input.resolution,
    taskId,
    runId,
    resolvedAt: gateRow["resolved_at"] ?? gateRow["resolvedAt"] ?? null,
    warnings: [],
    note: "gate-resolve を実行しました。Commander はこの結論を受けて進みます",
  };
}

/**
 * 介入: ask(質問メッセージ)に回答して asker のブロックを解く(Human-in-the-loop)。
 *
 * ask はメッセージ経路で gate-list に現れない(実測)ため、回答は `orchestration reply`
 * で行う。reply は Run バインドスコープなので、consumer_fenced / run_required のときだけ
 * runMutation が run-use で切り替えて 1 回再試行する。
 * 点検は**変更前に**: 指定 Run の受信箱(--all で既読に触れない)から対象メッセージを読み、
 * payload.taskId が指定 task またはその部分木に属することを確認する。
 * sub-run の worker からの ask は呼び出し元 Run の task-list に現れないため、
 * taskId 点検は Commander 自身の ask で使う(sub-run 由来なら taskId を外す)。
 */
export interface ReplyMessageInput {
  messageId: string;
  body: string;
  /** ask の宛先 Run(--to run:<id> の親 Run)。reply はバインドスコープなので必須。 */
  run: string;
  taskId?: string;
}

export async function replyMessage(client: OrcaClient, input: ReplyMessageInput): Promise<JsonObject> {
  // **変更前に**対象メッセージを点検する(--all で読む)。実測(2026-10-22 E2E): reply 直後も
  // 回答済みの ask 行はしばらく受信箱に残る(後刻、peek / --all ともに消える)ので、
  // 「存在するか」の点検はどちらでもできる。存在しなければ ask_not_found で変更前に拒否する。
  // check はバインドスコープなので runMutation 経由(fenced / run_required なら run-use で再バインドして 1 回再試行)。
  const listed = unwrapResult(
    await runMutation(client, input.run, () => client.check({ run: input.run, mode: "all" })),
  );
  const messages = extractMessages(listed);
  const message = messages.find(
    (row) => pickString(row, ["thread_id", "threadId", "id"]) === input.messageId,
  );
  if (message === undefined) {
    throw new JobError(
      "ask_not_found",
      `メッセージ ${input.messageId} が Run ${input.run} の受信箱に見つかりません。別 Run の ask を reply しようとしていないか(poll の asks[].messageId と run の組を確認)、または id が正しいかを確認してください。何も変更していません`,
      { messageId: input.messageId, run: input.run, messageCount: messages.length },
    );
  }
  const askRow = toAskRow(message);
  const askTaskId = typeof askRow["taskId"] === "string" ? askRow["taskId"] : null;
  if (input.taskId !== undefined) {
    const related = new Set<string>([input.taskId]);
    const tasksListed = await client.taskList({ run: input.run, brief: false });
    for (const row of collectDescendants(tasksListed, input.taskId)) {
      const id = pickString(row, ID_KEYS);
      if (id !== undefined) {
        related.add(id);
      }
    }
    if (askTaskId === null || !related.has(askTaskId)) {
      throw new JobError(
        "ask_task_mismatch",
        `ask ${input.messageId} の asker task は ${askTaskId ?? "無し"} で、指定した task ${input.taskId}(とその部分木)に属しません。何も変更していません。sub-run の worker からの ask は呼び出し元 Run の task 部分木に属さないので、その場合は taskId を外して解決してください`,
        { messageId: input.messageId, askTaskId, requestedTaskId: input.taskId, run: input.run },
      );
    }
  }

  const replied = unwrapResult(
    await runMutation(client, input.run, () => client.reply({ id: input.messageId, body: input.body })),
  );
  const replyRow = isJsonObject(replied["message"]) ? (replied["message"] as JsonObject) : replied;

  // reply 自体は成功している。ここからは読み取りだけの事後確認で、失敗しても reply の結果は変えない。
  const warnings: string[] = [];
  const delivery = await inspectAskerDelivery(client, askRow, warnings);
  const recovery =
    delivery["wakeLikelyBlocked"] === true
      ? `asker(Commander)の pane で人間が「orca orchestration ask --resume ${input.messageId} --json を実行して回答を受け取り、続けてください」と入力して送る。orca_reply_message はもう一度呼ばない(届かない原因は回答ではなく配達)`
      : null;

  return {
    ok: true,
    messageId: input.messageId,
    threadId: pickString(message, ["thread_id", "threadId"]) ?? input.messageId,
    answerMessageId: pickString(replyRow, ["answer_message_id", "answerMessageId"]) ?? null,
    answerBody: pickString(replyRow, ["answer_body", "answerBody"]) ?? input.body,
    duplicate: replyRow["duplicate"] === true,
    taskId: askTaskId,
    runId: input.run,
    body: input.body,
    delivery,
    warnings,
    note:
      "reply を実行しました。回答は Orca に記録済みです。asker が ask --wait / --resume でブロック中ならすぐ受け取ります。" +
      "ターンを終えて wake を待っている asker には届かないことがあるので、poll で ask_undelivered が出ないか確認してください",
    ...(recovery !== null ? { nextAction: recovery } : {}),
  };
}

/**
 * reply の事後確認: asker の terminal が Run の coordinator を兼ねているか(読み取りのみ)。
 *
 * Orca 1.4.250〜1.4.253 の配達先判定(mailbox-owner.ts の resolve)は、terminal が Run を
 * coordinate していると `run:` 受信箱しか見ず、`dispatch:` 宛ての回答を配達しない。
 * orca-mcp の Commander は子 Run を作るので該当する(2026-11-07 / 11-08 実測で 2 件)。
 * asker の handle は dispatch-show の assignee_handle、Run は run-list の coordinator_handle で照合する
 * (sub-run 探索と同じ照合キー)。読めなければ wakeLikelyBlocked: null で warnings に残す。
 */
async function inspectAskerDelivery(
  client: OrcaClient,
  askRow: JsonObject,
  warnings: string[],
): Promise<JsonObject> {
  const delivery: JsonObject = {
    askerMailbox: askerMailboxOf(askRow),
    askerHandle: null,
    askerCoordinatedRuns: [],
    wakeLikelyBlocked: null,
  };
  const askerTaskId = typeof askRow["taskId"] === "string" ? (askRow["taskId"] as string) : null;
  const capable = client as { dispatchShow?: unknown; runList?: unknown };
  if (askerTaskId === null || typeof capable.dispatchShow !== "function" || typeof capable.runList !== "function") {
    warnings.push(
      "asker への配達経路を確認できませんでした(asker task または読み取りコマンドが無い)。poll で ask_undelivered が出ないか確認してください",
    );
    return delivery;
  }
  let handle: string | undefined;
  try {
    const shown = unwrapResult(await client.dispatchShow(askerTaskId));
    handle = pickString(isJsonObject(shown["dispatch"]) ? (shown["dispatch"] as JsonObject) : shown, [
      "assignee_handle",
      "assigneeHandle",
    ]);
  } catch (error) {
    warnings.push(`asker の terminal を確認できませんでした(dispatch-show 失敗): ${failureLine(error)}`);
    return delivery;
  }
  if (handle === undefined) {
    warnings.push("asker の terminal handle が dispatch-show に無く、配達経路を確認できませんでした");
    return delivery;
  }
  delivery["askerHandle"] = handle;
  let scan: PagedScan;
  try {
    scan = await scanRunRows(client);
  } catch (error) {
    warnings.push(`asker が coordinate する Run を確認できませんでした(run-list 失敗): ${failureLine(error)}`);
    return delivery;
  }
  const coordinated = scan.rows
    .filter((run) => pickString(run, COORDINATOR_HANDLE_KEYS) === handle)
    .map((run) => pickString(run, RUN_ID_KEYS))
    .filter((id): id is string => id !== undefined);
  delivery["askerCoordinatedRuns"] = coordinated;
  if (coordinated.length > 0) {
    delivery["wakeLikelyBlocked"] = true;
    warnings.push(
      `asker の terminal ${handle} は Run ${coordinated.join(", ")} の coordinator を兼ねています。Orca(1.4.250〜1.4.253)はこの terminal に回答(dispatch 宛てのメール)を配達しないので、asker が ask --wait / --resume でブロック中でなければ回答は読まれません`,
    );
  } else if (scan.complete) {
    delivery["wakeLikelyBlocked"] = false;
  } else {
    warnings.push(
      `run-list を最後まで読めなかったため(${SCAN_STOP_TEXT[scan.stopReason]})、asker が Run を coordinate しているかは未確定です`,
    );
  }
  return delivery;
}

/** includeChildren で読む子タスク数の上限。 */
const MAX_CHILD_RESULTS = 10;
/** includeChildren で読む worker-read の総数上限(応答サイズと CLI 呼び出し数の抑制)。 */
const MAX_CHILD_OUTPUTS = 8;

/** 子タスクの dispatch id(行に `dispatch_id` があれば dispatch-show は読まない)。 */
async function childDispatchIds(
  client: OrcaClient,
  child: JsonObject,
  childId: string,
): Promise<Set<string>> {
  const fromRow = pickString(child, TASK_DISPATCH_KEYS);
  if (fromRow !== undefined) {
    return new Set([fromRow]);
  }
  return dispatchIdsOf(client, child, childId);
}

/** result: 完了時の result と worker 出力を読む(読み取りのみ)。子を含めるかは includeChildren。 */
export async function getTaskResult(client: OrcaClient, input: TaskResultInput): Promise<JsonObject> {
  const list = await client.taskList({ run: input.run, brief: false });
  const task = findTaskById(list, input.taskId);
  const rawStatus = pickString(task, ["status", "state", "taskStatus"]);
  const state = taskRowState(task);
  const runId = pickString(task, ["run_id", "runId"]) ?? input.run ?? null;

  const dispatchIds = await dispatchIdsOf(client, task, input.taskId);

  const limit = input.outputLimit ?? 40;
  const outputs: JsonObject[] = [];
  for (const dispatchId of [...dispatchIds].slice(0, 3)) {
    try {
      const read = unwrapResult(await client.workerRead({ dispatch: dispatchId, limit }));
      const extracted = extractOutputText(read);
      outputs.push({
        dispatchId,
        agent: pickString(read, AGENT_KEYS) ?? null,
        source: extracted.source,
        terminalStatus: extracted.terminalStatus,
        text: preview(extracted.text, 4000),
        cursor: read["cursor"] ?? null,
        nextCursor: extracted.nextCursor,
      });
    } catch (error) {
      outputs.push({
        dispatchId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // 子タスクの成果は頼まれたときだけ集約する(既定は Commander だけ = 応答が膨らみすぎない)
  const children: JsonObject[] = [];
  let childrenTruncated = false;
  let subCapture: SubRunCapture = EMPTY_CAPTURE;
  if (input.includeChildren === true) {
    // Commander が sub-run を作っていると、その子タスクは呼び出し元 Run の
    // task-list に無いので result からも消える(実測: 結果回収が壊れる)。拾って合算する。
    subCapture = await captureSubRuns(client, {
      callerRunId: runId,
      handles: await commanderHandlesWithDispatch(client, task, input.taskId),
      taskCreatedAt: task["created_at"] ?? task["createdAt"],
      enabled: input.includeSubRuns !== false,
      callerTaskId: input.taskId,
    });
    const subDispatchByTask = new Map<string, string[]>();
    for (const worker of subCapture.workers) {
      const taskId = worker["taskId"];
      const dispatchId = worker["dispatchId"];
      if (typeof taskId === "string" && typeof dispatchId === "string") {
        const bucket = subDispatchByTask.get(taskId) ?? [];
        bucket.push(dispatchId);
        subDispatchByTask.set(taskId, bucket);
      }
    }

    const childTasks = [...findChildTasks(list, input.taskId), ...subCapture.childTasks];
    const targets = childTasks.slice(0, MAX_CHILD_RESULTS);
    childrenTruncated = childTasks.length > targets.length;
    let reads = 0;

    for (const child of targets) {
      const childId = pickString(child, ID_KEYS);
      if (childId === undefined) {
        continue;
      }
      const childOutputs: JsonObject[] = [];
      if (reads < MAX_CHILD_OUTPUTS) {
        // sub-run の子行には dispatch_id が無いので、capture 済みの worker 行から拾う
        // (dispatch-show を sub-run 名義で足しにいかない)
        const fromSub = subDispatchByTask.get(childId);
        const ids = fromSub !== undefined && fromSub.length > 0
          ? fromSub
          : [...(await childDispatchIds(client, child, childId))];
        for (const dispatchId of ids.slice(0, 1)) {
          reads += 1;
          try {
            const read = unwrapResult(await client.workerRead({ dispatch: dispatchId, limit }));
            const extracted = extractOutputText(read);
            childOutputs.push({
              dispatchId,
              agent: pickString(read, AGENT_KEYS) ?? null,
              source: extracted.source,
              text: preview(extracted.text, 2000),
            });
          } catch (error) {
            childOutputs.push({
              dispatchId,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
      }
      children.push({
        taskId: childId,
        title: pickString(child, TITLE_KEYS) ?? null,
        state: taskRowState(child),
        result: child["result"] ?? null,
        resultPreview: preview(child["result"], 500),
        sourceRunId: child["__runId"] ?? null,
        outputs: childOutputs,
      });
    }
  }

  return {
    taskId: input.taskId,
    state,
    rawStatus: rawStatus ?? null,
    runId,
    result: task["result"] ?? null,
    resultPreview: preview(task["result"], 2000),
    outputs,
    includeChildren: input.includeChildren === true,
    children,
    childrenTruncated,
    subRunsDiscovered: subCapture.subRuns.length,
    subRuns: subCapture.subRuns,
    subRunScanComplete: subCapture.scanComplete,
    subRunsTruncated: subCapture.subRunsTruncated,
    subRunOwnershipComplete: subCapture.ownershipComplete,
    subRunWorkerScanComplete: subCapture.workerScanComplete,
    warnings: subCapture.warnings,
    createdAt: task["created_at"] ?? task["createdAt"] ?? null,
    finishedAt: task["completed_at"] ?? task["completedAt"] ?? null,
  };
}
