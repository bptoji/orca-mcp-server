import { describe, expect, it } from "vitest";
import type { JsonObject, OrcaClient } from "../src/orca/client.js";
import {
  buildDispatchIdentities,
  buildTerminalIdentities,
  buildWorktreeName,
  cancelTask,
  classifySubRunOwnership,
  classifyTurnUnobserved,
  collectDescendants,
  composerHoldsPrompt,
  detectAuthFailure,
  extractAgentNotice,
  isHeldPromptCandidate,
  isTurnUnobservedWorker,
  looksLikeWorking,
  splitComposer,
  commanderSpec,
  estimatePhase,
  extractApprovalPrompt,
  extractMessages,
  extractRuns,
  matchSubRuns,
  outputHashOf,
  extractBoundRun,
  findChildTasks,
  findTaskById,
  getTaskResult,
  getTaskStatus,
  delegateTask,
  JobError,
  mapTaskState,
  taskRowState,
  mapWorkerStatus,
  parseParentMarker,
  releaseTask,
  replyMessage,
  classifyAskDelivery,
  resolveGate,
  selectSubRunRoots,
  sendMessage,
  toAskRow,
  SUB_RUN_MARKER_PREFIX,
  toChildRow,
  toRunRow,
  toWorkerRow,
  MAX_SUB_RUNS,
} from "../src/orca/job.js";
import { OrcaCommandError } from "../src/orca/command.js";

describe("mapTaskState", () => {
  it("orca の生の status を Job API の state に集約する", () => {
    expect(mapTaskState("pending")).toBe("queued");
    expect(mapTaskState("ready")).toBe("queued");
    expect(mapTaskState("dispatched")).toBe("running");
    expect(mapTaskState("in_progress")).toBe("running");
    expect(mapTaskState("blocked")).toBe("blocked");
    expect(mapTaskState("completed")).toBe("completed");
    expect(mapTaskState("failed")).toBe("failed");
    expect(mapTaskState("cancelled")).toBe("cancelled");
    expect(mapTaskState(undefined)).toBe("unknown");
    expect(mapTaskState("teleporting")).toBe("unknown");
  });
});

describe("mapWorkerStatus", () => {
  it("unsupervised は稼働中として扱う(dispatch が採用したターミナル)", () => {
    expect(mapWorkerStatus("unsupervised")).toBe("running");
    expect(mapWorkerStatus("succeeded")).toBe("completed");
    expect(mapWorkerStatus("failed")).toBe("failed");
    expect(mapWorkerStatus("released")).toBe("settled");
    expect(mapWorkerStatus(undefined)).toBe("unknown");
  });
});

describe("toWorkerRow", () => {
  it("実ペイロード(projection 込み)から正規化する", () => {
    const row = toWorkerRow({
      dispatchId: "ctx_42e6925ec35f",
      taskId: "task_3208dcf22c18",
      runId: "run_a781f51d4c91",
      workerState: "unsupervised",
      dispatchStatus: "dispatched",
      agentTerminalHandle: "term_76d5cb08",
      terminalState: "retained",
      projection: {
        provider: "codex",
        outcome: "in_progress",
        stage: { worker: "unsupervised", dispatch: "dispatched", activity: "unknown" },
        liveness: { verdict: "unverifiable", reason: "missing_status" },
        attention: { requiresAction: true, categories: ["unverifiable"] },
      },
    });
    expect(row).toMatchObject({
      agent: "codex",
      status: "running",
      rawStatus: "unsupervised",
      outcome: "in_progress",
      dispatchId: "ctx_42e6925ec35f",
      taskId: "task_3208dcf22c18",
      terminalState: "retained",
      terminalHandle: "term_76d5cb08",
      liveness: "unverifiable",
      requiresAttention: true,
      attentionCategories: ["unverifiable"],
    });
  });

  it("projection.outcome が workerState より優先される", () => {
    expect(
      toWorkerRow({ workerState: "unsupervised", projection: { outcome: "succeeded" } }).status,
    ).toBe("completed");
    expect(toWorkerRow({}).status).toBe("unknown");
  });

  it("キー名の揺れを吸収する(旧形状)", () => {
    expect(
      toWorkerRow({ agentType: "codex", workerStatus: "Succeeded", dispatch_id: "d1", terminal_state: "active" }),
    ).toMatchObject({ agent: "codex", status: "completed", dispatchId: "d1", terminalState: "active" });
    expect(toWorkerRow({}).agent).toBeNull();
  });
});

describe("estimatePhase", () => {
  it("state と worker / gate から phase を推定する", () => {
    expect(estimatePhase("queued", [], [])).toBe("queued");
    expect(estimatePhase("completed", [], [])).toBe("finished");
    expect(estimatePhase("failed", [], [])).toBe("failed");
    expect(
      estimatePhase("running", [{ status: "running", dispatchId: "d1" }], []),
    ).toBe("implementation");
    expect(
      estimatePhase(
        "running",
        [
          { status: "completed", dispatchId: "d1" },
          { status: "running", dispatchId: "d2" },
        ],
        [],
      ),
    ).toBe("implementation");
    expect(estimatePhase("running", [{ status: "completed", dispatchId: "d1" }], [])).toBe("settling");
    expect(estimatePhase("running", [], [{ status: "pending" }])).toBe("decision_gate");
    expect(estimatePhase("blocked", [], [])).toBe("blocked");
    expect(estimatePhase("running", [], [])).toBe("starting");
  });
});

describe("buildWorktreeName", () => {
  it("非 ASCII を除去して英数字の短い名前にする", () => {
    const name = buildWorktreeName("README 更新", "docs を整える");
    expect(name).toMatch(/^README-docs-[0-9a-z]{1,4}$/);
  });

  it("英字が足りないときは task 接頭辞にフォールバックする", () => {
    expect(buildWorktreeName(undefined, "日本語の仕様だけ")).toMatch(/^task-[0-9a-z]{1,4}$/);
  });

  it("seed(taskId)を渡すと決定的で、同じ goal の再委譲でも衝突しない", () => {
    expect(buildWorktreeName(undefined, "日本語の仕様だけ", "task_abc123")).toBe("task-c123");
    expect(buildWorktreeName(undefined, "日本語の仕様だけ", "task_ff00aa")).toBe("task-00aa");
  });

  it("seed が短い場合は hash で埋めて接尾を 4 文字に保つ", () => {
    expect(buildWorktreeName(undefined, "日本語の仕様だけ", "t7")).toMatch(/^task-[0-9a-z]{4}$/);
    expect(buildWorktreeName(undefined, "日本語の仕様だけ", "___")).toMatch(/^task-[0-9a-z]{4}$/);
  });
});

describe("findTaskById", () => {
  it("tasks[] から対象タスクを取り出す", () => {
    const payload = { ok: true, result: { tasks: [{ taskId: "t1" }, { taskId: "t2" }] } };
    expect(findTaskById(payload, "t2")).toEqual({ taskId: "t2" });
  });

  it("無ければ JobError(task_not_found)", () => {
    expect(() => findTaskById({ ok: true, result: { tasks: [] } }, "t9")).toThrowError(JobError);
    try {
      findTaskById({ ok: true, result: { tasks: [] } }, "t9");
    } catch (error) {
      expect((error as JobError).code).toBe("task_not_found");
    }
  });
});

describe("findChildTasks / toChildRow", () => {
  const payload = {
    ok: true,
    result: {
      tasks: [
        { id: "p", parent_id: null, status: "dispatched" },
        { id: "c1", parent_id: "p", status: "completed", task_title: "c1" },
        { id: "c2", parent_id: "p", status: "ready" },
        { id: "z", parent_id: "other", status: "ready" },
      ],
    },
  };

  it("parent_id が一致する子タスクだけを取り出す", () => {
    expect(findChildTasks(payload, "p").map((task) => task["id"])).toEqual(["c1", "c2"]);
    expect(findChildTasks(payload, "nobody")).toEqual([]);
  });

  it("子タスク 1 行を正規化し、その worker を添える", () => {
    const child = findChildTasks(payload, "p")[0] as JsonObject;
    const workers = [{ taskId: "c1", status: "completed", dispatchId: "d1" }];
    expect(toChildRow(child, workers)).toMatchObject({
      taskId: "c1",
      title: "c1",
      state: "completed",
      rawStatus: "completed",
      workers,
    });
  });
});

/** テスト用の偽クライアント。呼ばれたメソッドと入力を記録する。 */
function createFakeClient(options: {
  runId?: string;
  taskId?: string;
  agentTerminalHandle?: string;
  terminals?: JsonObject[];
  dispatchId?: string;
  dispatchThrows?: Error;
  workerStartDispatchId?: string;
  workerStartThrows?: Error;
  /** worker-start の receipt をそのまま返す(agent_readiness 失敗等の再現)。 */
  workerStartReceipt?: JsonObject;
  taskList?: JsonObject;
  dispatchShow?: JsonObject;
  workerList?: JsonObject;
  runList?: JsonObject;
  gateList?: JsonObject;
  gateResolve?: JsonObject;
  /** orchestration check の応答(ask 受信の fixture)。既定は空の受信箱。 */
  check?: JsonObject;
  checkThrows?: Error;
  workerRead?: JsonObject;
  /** dispatchId → worker-show の result。指定したときだけ client に workerShow を生やす(既定は無し = agentWait 判定なし)。 */
  workerShow?: Record<string, JsonObject>;
  /** dispatchId → worker-release の result(既定 state: released)。 */
  workerRelease?: Record<string, JsonObject>;
  /** dispatchId → worker-release が投げる例外。 */
  workerReleaseThrows?: Record<string, Error>;
  send?: JsonObject;
  taskUpdate?: JsonObject;
  /** mailbox(dispatch:<id>)→ inbox --full の messages。指定したときだけ client に inbox を生やす。 */
  inbox?: Record<string, JsonObject[]>;
  inboxThrows?: Error;
} = {}) {
  const calls: string[] = [];
  const client = {
    runCreate: async (objective: string) => {
      calls.push(`runCreate:${objective}`);
      return { ok: true, result: { run: { id: options.runId ?? "run_test" } } };
    },
    taskCreate: async (input: JsonObject) => {
      calls.push(`taskCreate:${JSON.stringify(input)}`);
      return { ok: true, result: { task: { taskId: options.taskId ?? "task_abc123" } } };
    },
    workerStart: async (input: JsonObject) => {
      calls.push(`workerStart:${JSON.stringify(input)}`);
      if (options.workerStartThrows !== undefined) {
        throw options.workerStartThrows;
      }
      if (options.workerStartReceipt !== undefined) {
        return { ok: true, result: options.workerStartReceipt };
      }
      return {
        ok: true,
        result: {
          dispatch: { dispatchId: options.workerStartDispatchId ?? "disp_commander" },
          worker: { agentTerminalHandle: options.agentTerminalHandle ?? "term_cmd" },
        },
      };
    },
    worktreeCreate: async (input: JsonObject) => {
      calls.push(`worktreeCreate:${JSON.stringify(input)}`);
      return {
        ok: true,
        result: {
          worktree: { worktreeId: "repo::C:/new", path: "C:/new" },
          ...(options.agentTerminalHandle !== undefined
            ? { agentTerminalHandle: options.agentTerminalHandle }
            : {}),
        },
      };
    },
    terminalList: async (input: JsonObject) => {
      calls.push(`terminalList:${JSON.stringify(input)}`);
      return { ok: true, result: { terminals: options.terminals ?? [] } };
    },
    dispatch: async (input: JsonObject) => {
      calls.push(`dispatch:${JSON.stringify(input)}`);
      if (options.dispatchThrows !== undefined) {
        throw options.dispatchThrows;
      }
      return { ok: true, result: { dispatch: { dispatchId: options.dispatchId ?? "disp_1" } } };
    },
    taskList: async (input: JsonObject) => {
      calls.push(`taskList:${JSON.stringify(input)}`);
      return options.taskList ?? { ok: true, result: { tasks: [] } };
    },
    dispatchShow: async (task: string) => {
      calls.push(`dispatchShow:${task}`);
      return options.dispatchShow ?? { ok: true, result: { dispatch: null } };
    },
    workerList: async (input: JsonObject) => {
      calls.push(`workerList:${JSON.stringify(input)}`);
      return options.workerList ?? { ok: true, result: { workers: [] } };
    },
    gateList: async (input: JsonObject) => {
      calls.push(`gateList:${JSON.stringify(input)}`);
      return options.gateList ?? { ok: true, result: { gates: [] } };
    },
    gateResolve: async (input: JsonObject) => {
      calls.push(`gateResolve:${JSON.stringify(input)}`);
      return (
        options.gateResolve ?? {
          ok: true,
          result: { gate: { id: input["id"], status: "resolved", resolution: input["resolution"] } },
        }
      );
    },
    check: async (input: JsonObject) => {
      calls.push(`check:${JSON.stringify(input)}`);
      if (options.checkThrows !== undefined) {
        throw options.checkThrows;
      }
      return options.check ?? { ok: true, result: { runId: "run_test", messages: [], count: 0, acknowledged: null } };
    },
    workerRead: async (input: JsonObject) => {
      calls.push(`workerRead:${JSON.stringify(input)}`);
      return options.workerRead ?? { ok: true, result: { text: "done", source: "transcript" } };
    },
    send: async (input: JsonObject) => {
      calls.push(`send:${JSON.stringify(input)}`);
      return options.send ?? { ok: true, result: { message: { id: "msg_1" } } };
    },
    taskUpdate: async (input: JsonObject) => {
      calls.push(`taskUpdate:${JSON.stringify(input)}`);
      return options.taskUpdate ?? { ok: true, result: { task: { id: input["id"] } } };
    },
    workerStop: async (dispatch: string) => {
      calls.push(`workerStop:${dispatch}`);
      return { ok: true, result: { dispatchId: dispatch, state: "stopped", processAction: "none" } };
    },
    workerAbandon: async (dispatch: string) => {
      calls.push(`workerAbandon:${dispatch}`);
      return { ok: true, result: { dispatchId: dispatch, state: "abandoned" } };
    },
    runUse: async (runId: string) => {
      calls.push(`runUse:${runId}`);
      return { ok: true, result: { run: { id: runId } } };
    },
    runList: async (input: JsonObject) => {
      calls.push(`runList:${JSON.stringify(input)}`);
      return options.runList ?? { ok: true, result: { runs: [] } };
    },
    workerRelease: async (dispatch: string) => {
      calls.push(`workerRelease:${dispatch}`);
      const thrown = options.workerReleaseThrows?.[dispatch];
      if (thrown !== undefined) {
        throw thrown;
      }
      return {
        ok: true,
        result: options.workerRelease?.[dispatch] ?? { dispatchId: dispatch, state: "released", processAction: "closed_agent_terminal" },
      };
    },
    ...(options.inbox !== undefined || options.inboxThrows !== undefined
      ? {
          inbox: async (input: JsonObject) => {
            calls.push(`inbox:${JSON.stringify(input)}`);
            if (options.inboxThrows !== undefined) {
              throw options.inboxThrows;
            }
            const messages = options.inbox?.[input["terminal"] as string] ?? [];
            return { ok: true, result: { messages, count: messages.length } };
          },
        }
      : {}),
    ...(options.workerShow !== undefined
      ? {
          workerShow: async (dispatch: string) => {
            calls.push(`workerShow:${dispatch}`);
            const shown = options.workerShow?.[dispatch];
            if (shown === undefined) {
              throw new Error(`worker_not_found: ${dispatch}`);
            }
            return { ok: true, result: shown };
          },
        }
      : {}),
  };
  return { client: client as unknown as OrcaClient, calls };
}

describe("delegateTask(submit / Commander API)", () => {
  it("既定は Commander 経路: run-create → task-create → worker-start を呼び、完了を待たない", async () => {
    const { client, calls } = createFakeClient();
    const result = await delegateTask(client, { spec: "README を更新して" });

    expect(result).toMatchObject({
      taskId: "task_abc123",
      state: "running",
      runId: "run_test",
      commander: true,
      commanderAgent: "codex",
      dispatchId: "disp_commander",
      warnings: [],
    });
    expect(result["target"]).toMatchObject({
      kind: "supervised_worker",
      worktree: "new-child",
      agent: "codex",
    });
    expect(result["nextAction"]).toContain("orca_get_task_status");

    // 順序: run-create → task-create → worker-start(待つ処理は無い)
    expect(calls[0]).toMatch(/^runCreate:/);
    expect(calls[1]).toMatch(/^taskCreate:/);
    expect(calls[2]).toMatch(/^workerStart:/);
    expect(calls).toHaveLength(3);
    // 低レベル経路(worktree create / dispatch)には絶対に落ちない
    expect(calls.some((call) => call.startsWith("worktreeCreate:"))).toBe(false);
    expect(calls.some((call) => call.startsWith("dispatch:"))).toBe(false);
  });

  it("task-create の spec に固定の Commander 指示とユーザーの goal が入る", async () => {
    const { client, calls } = createFakeClient();
    await delegateTask(client, { spec: "README を更新して", repo: "name:my-project" });

    const taskCreate = calls[1] ?? "";
    expect(taskCreate).toContain("You are the lead coding orchestrator");
    expect(taskCreate).toContain("README を更新して");
    expect(taskCreate).toContain("name:my-project");
    // orchestration 変更の前に version-matched guide を読ませる(公式の推奨)
    expect(taskCreate).toContain("orca skills get orchestration --full");
    expect(taskCreate).toContain("worker-start");
    // 承認は ask 承認経路に統一(gate は作らせない)
    expect(taskCreate).toContain("You own the human-facing decisions");
    expect(taskCreate).toContain("Workers must not create gates");
    expect(taskCreate).toContain("Do not create gates for human approval");
    expect(taskCreate).toContain("gate-list does not show asks");
    // 完了宣言の前に全 child task の terminal + result 確認を課す
    expect(taskCreate).toContain("verify that every delegated child task has reached a");
    expect(taskCreate).toContain("terminal state and inspect its result");
    // failed child を抱えたまま parent を成功にしない(retry / replace / 明示報告が先)
    expect(taskCreate).toContain("Do not mark the parent task successful if any required child task failed");
    expect(taskCreate).toContain("Resolve, retry, replace, or explicitly report the failure first");
    // 承認プロンプトで止まったら guide 読み込みを諦めて --help に退避する(E2E で実測した停止)
    expect(taskCreate).toContain("If loading the guide is blocked by a tool-permission prompt");
    expect(taskCreate).toContain("fall back to");
    expect(taskCreate).toContain("orca orchestration --help");
    // Run 所有権(座分離): 親 Run は 1 つで seat は呼び出し元のまま。作業は全て子 Run で。
    // task-id は dispatch preamble / task-list で確認する
    expect(taskCreate).toContain("Run ownership:");
    expect(taskCreate).toContain("confirm it with");
    expect(taskCreate).toContain("task-list --run run_test --json");
    expect(taskCreate).toContain("Never create a Run to bypass a nested worker depth limit");
    expect(taskCreate).toContain("does not reset depth");
    expect(taskCreate).toContain("Workers must not create Runs at all");
    // 子 Run は objective マーカーで関連付ける(SUB_RUN_MARKER_PREFIX)
    expect(taskCreate).toContain(`${SUB_RUN_MARKER_PREFIX} run=run_test task=<your task id>`);
    expect(taskCreate).toContain("Record the child Run id in your final report");
    // 承認 ask が失敗したら承認を進めない(人間への介入要求までが手順)
    expect(taskCreate).toContain("If ask fails (for example dispatch_inactive)");
    expect(taskCreate).toContain("Never proceed as if approval had");
  });

  it("spec に runId が注入され、プレースホルダが 1 つも残らない", async () => {
    const { client, calls } = createFakeClient();
    await delegateTask(client, { spec: "README を更新して" });

    const taskCreate = calls[1] ?? "";
    // {{runId}} は複数箇所に出る(global 置換で全部埋める)
    expect(taskCreate).toContain("exactly ONE Run: run_test");
    // 親 Run の seat は呼び出し元のまま: run-use で共有 Run を奪わせない
    expect(taskCreate).toContain("run-use --id run_test");
    expect(taskCreate).not.toContain("run-use --id run_test --json");
    expect(taskCreate).toContain("orca orchestration ask --to run:run_test");
    expect(taskCreate).not.toContain("task-create --run run_test");
    expect(taskCreate).not.toContain("worker-start --run run_test");
    expect(taskCreate).not.toContain("{{");
    // taskId は task-create の後にしか決まらず task-update に --spec が無い(実機 help 実測)
    // ので注入しない → 注入漏れを warnings で黙らない
    expect(taskCreate).not.toContain("{{taskId}}");
  });

  it("constraints は Constraints 欄に箇条書きで入る(省略時は既定の 1 行)", async () => {
    const { client, calls } = createFakeClient();
    await delegateTask(client, {
      spec: "ユーザー認証機能を追加する",
      constraints: ["既存APIを変更しない", "テストを追加する", "マージはしない"],
    });
    const taskCreate = calls[1] ?? "";
    expect(taskCreate).toContain("- 既存APIを変更しない");
    expect(taskCreate).toContain("- テストを追加する");
    expect(taskCreate).toContain("- マージはしない");
    expect(taskCreate).not.toContain("Preserve existing APIs");

    const { client: client2, calls: calls2 } = createFakeClient();
    await delegateTask(client2, { spec: "a" });
    expect(calls2[1]).toContain("- Preserve existing APIs and project conventions.");
  });

  it("commanderAgent は worker-start に渡り、作業ワーカーの選択には使わない", async () => {
    const { client, calls } = createFakeClient();
    const result = await delegateTask(client, { spec: "a", commanderAgent: "claude", title: "Auth" });
    expect(calls[2]).toContain('"agent":"claude"');
    expect(calls[2]).toContain('"worktree":"new-child"');
    expect(calls[2]).toContain('"name":"Auth"');
    expect(result["commanderAgent"]).toBe("claude");
  });

  it("title が無くても --name を渡す(実測: New worktrees require --name.)", async () => {
    // 新規 worktree は --name が必須。title を貰えない委譲でも worktree を作れるようにする。
    const { client, calls } = createFakeClient();
    await delegateTask(client, { spec: "日本語のゴールだけ" });
    const workerStart = calls[2] ?? "";
    expect(workerStart).toContain('"worktree":"new-child"');
    expect(workerStart).toContain('"name":"task-c123"');
  });

  it("title が無いときは spec の ASCII 部分から worktree 名を作る", async () => {
    const { client, calls } = createFakeClient();
    await delegateTask(client, { spec: "Update README only" });
    expect(calls[2]).toContain('"name":"Update-README-only-c123"');
  });

  it("title を渡したときはその title を worktree 名に使う(既存挙動を変えない)", async () => {
    const { client, calls } = createFakeClient();
    await delegateTask(client, { spec: "README を更新する", title: "認証機能の追加" });
    expect(calls[2]).toContain('"name":"認証機能の追加"');
  });

  it("worker-start 失敗時もタスクを生かし state: queued + warnings で返す(例外にしない)", async () => {
    const { client, calls } = createFakeClient({
      workerStartThrows: new Error("nested_worker_depth_exceeded"),
    });
    const result = await delegateTask(client, { spec: "a" });
    expect(result["taskId"]).toBe("task_abc123");
    expect(result["state"]).toBe("queued");
    expect(result["dispatchId"]).toBeNull();
    expect((result["warnings"] as string[])[0]).toContain("worker-start failed");
    expect((result["warnings"] as string[])[0]).toContain("nested_worker_depth_exceeded");
    // task-create まで成功していれば Job は成立している
    expect(calls[1]).toMatch(/^taskCreate:/);
  });

  it("worker-start receipt が agent_readiness で failed → task-list の実際の状態(failed)+ stage/lastError を正直に warning", async () => {
    // 実測: agentCmdOverrides で起動した worker は launch token が記録されず readiness を通れない。
    // receipt は ok:true / state:failed で返り、Orca はタスクを failed にする(2026-11-01 実測)。
    const { client, calls } = createFakeClient({
      workerStartReceipt: {
        dispatchId: "ctx_readiness_failed",
        state: "failed",
        stage: "agent_readiness",
        failedStage: "agent_readiness",
        lastError: "timeout",
      },
      taskList: { ok: true, result: { tasks: [{ id: "task_abc123", status: "failed" }] } },
    });
    const result = await delegateTask(client, { spec: "a", commanderAgent: "dsh" });
    expect(result["state"]).toBe("failed");
    expect(result["rawStatus"]).toBe("failed");
    expect(result["startOutcome"]).toBe("failed");
    expect(result["dispatchId"]).toBe("ctx_readiness_failed");
    const warnings = result["warnings"] as string[];
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("agent_readiness");
    expect(warnings[0]).toContain("timeout");
    expect(warnings[0]).toContain("task-update");
    const nextAction = result["nextAction"] as string;
    expect(nextAction).toContain("workerReportPending");
    expect(nextAction).toContain("orca_release_task");
    expect(calls.filter((call) => call.startsWith("workerStart:")).length).toBe(1);
  });

  it("readiness 失敗後に task-list が読めなければ failed に寄せて warning を足す", async () => {
    const { client } = createFakeClient({
      workerStartReceipt: { dispatchId: "ctx_readiness_failed", state: "failed", stage: "agent_readiness" },
    });
    const result = await delegateTask(client, { spec: "a" });
    expect(result["state"]).toBe("failed");
    expect(result["rawStatus"]).toBeNull();
    expect((result["warnings"] as string[]).some((w) => w.includes("読み直せなかった"))).toBe(true);
  });

  it("readiness 失敗でもタスクが ready のままなら queued を返す", async () => {
    const { client } = createFakeClient({
      workerStartReceipt: { dispatchId: "ctx_readiness_failed", state: "failed", stage: "agent_readiness" },
      taskList: { ok: true, result: { tasks: [{ id: "task_abc123", status: "ready" }] } },
    });
    const result = await delegateTask(client, { spec: "a" });
    expect(result["state"]).toBe("queued");
    expect(result["rawStatus"]).toBe("ready");
    expect(result["startOutcome"]).toBe("failed");
  });

  it("commanderModel / commanderEffort を worker-start --model / --effort に渡し、launch を返す", async () => {
    const launch = {
      requested: { agent: "claude", model: "claude-opus-5-5", effort: "high" },
      effective: { agent: "claude", model: "claude-opus-5-5", effort: "high" },
    };
    const { client, calls } = createFakeClient({
      workerStartReceipt: {
        dispatch: { dispatchId: "disp_commander" },
        worker: { state: "ready", startOptions: { launch } },
      },
    });
    const result = await delegateTask(client, {
      spec: "a",
      commanderAgent: "claude",
      commanderModel: "claude-opus-5-5",
      commanderEffort: "high",
    });
    expect(result["state"]).toBe("running");
    expect(result["launch"]).toEqual(launch);
    const start = calls.find((call) => call.startsWith("workerStart:")) ?? "";
    expect(start).toContain('"model":"claude-opus-5-5"');
    expect(start).toContain('"effort":"high"');
  });

  it("model / effort 未指定なら worker-start に渡さず launch も載せない", async () => {
    const { client, calls } = createFakeClient();
    const result = await delegateTask(client, { spec: "a" });
    expect(result["launch"]).toBeUndefined();
    const start = calls.find((call) => call.startsWith("workerStart:")) ?? "";
    expect(start).not.toContain('"model"');
    expect(start).not.toContain('"effort"');
  });

  it("commanderEffort だけの指定は effort_requires_model で何も作らずに拒否する", async () => {
    const { client, calls } = createFakeClient();
    await expect(delegateTask(client, { spec: "a", commanderEffort: "high" })).rejects.toMatchObject({
      code: "effort_requires_model",
    });
    expect(calls).toEqual([]);
  });

  it("worker-start receipt が outcome_unknown → 再委譲を促さず poll で確かめさせる(recovery を添える)", async () => {
    // 1.4.245 の help: outcome_unknown も exit 1 + ok:true の receipt で返り、recovery / residualResources が載る
    const recovery = [{ argv: ["orchestration", "request-show", "--request", "req_1"] }];
    const { client, calls } = createFakeClient({
      workerStartReceipt: {
        dispatchId: "ctx_unknown",
        state: "outcome_unknown",
        stage: "agent_launch",
        recovery,
        residualResources: [],
      },
    });
    const result = await delegateTask(client, { spec: "a" });
    expect(result["state"]).toBe("queued");
    expect(result["startOutcome"]).toBe("unknown");
    expect(result["dispatchId"]).toBe("ctx_unknown");
    expect(result["recovery"]).toEqual(recovery);
    expect(result["residualResources"]).toEqual([]);
    expect((result["warnings"] as string[])[0]).toContain("outcome_unknown");
    expect(result["nextAction"] as string).toContain("delegate し直さない");
    expect(calls.filter((call) => call.startsWith("workerStart:")).length).toBe(1);
  });

  it("outcome_unknown の stage が turn_start_unobserved なら、pane で Enter を押す案内を warnings に足す", async () => {
    // 2026-11-23 実測: Codex を同時に起動すると receipt が outcome_unknown / turn_start_unobserved で返り、pane の Enter で始まった
    const { client } = createFakeClient({
      workerStartReceipt: { dispatchId: "ctx_turn", state: "outcome_unknown", stage: "turn_start_unobserved" },
    });
    const result = await delegateTask(client, { spec: "a", commanderAgent: "codex" });
    expect(result["state"]).toBe("queued");
    expect(result["startOutcome"]).toBe("unknown");
    const warnings = result["warnings"] as string[];
    expect(warnings).toContainEqual(expect.stringContaining("turn_unobserved"));
    expect(warnings).toContainEqual(expect.stringContaining("Enter"));
  });

  it("worker-start が consumer_fenced なら run-use で切り替えて 1 回だけ再試行する", async () => {
    const { client, calls } = createFakeClient();
    let attempts = 0;
    client.workerStart = (async (input: JsonObject) => {
      attempts += 1;
      calls.push(`workerStart:${JSON.stringify(input)}`);
      if (attempts === 1) {
        throw new OrcaCommandError(
          { code: "consumer_fenced", message: "This coordinator terminal is bound to run_other, not run_test." },
          { ok: false, args: ["orchestration", "worker-start"], exitCode: 1, stdout: "", stderr: "" },
        );
      }
      return { ok: true, result: { dispatch: { dispatchId: "disp_retry" } } };
    }) as unknown as typeof client.workerStart;

    const result = await delegateTask(client, { spec: "a" });
    expect(result["state"]).toBe("running");
    expect(result["dispatchId"]).toBe("disp_retry");
    expect(calls.filter((call) => call.startsWith("workerStart:")).length).toBe(2);
    expect(calls.some((call) => call === "runUse:run_test")).toBe(true);
  });

  it("run 指定時は run-create を呼ばない", async () => {
    const { client, calls } = createFakeClient();
    await delegateTask(client, { spec: "a", run: "run_given" });
    expect(calls.some((call) => call.startsWith("runCreate:"))).toBe(false);
    expect(calls[0]).toContain('"run":"run_given"');
  });

  it("run-create が ID を返さなければ JobError(run_create_failed)", async () => {
    const client = {
      runCreate: async () => ({ ok: true, result: {} }),
    } as unknown as OrcaClient;
    const error = await delegateTask(client, { spec: "a" }).catch((e) => e);
    expect(error).toBeInstanceOf(JobError);
    expect((error as JobError).code).toBe("run_create_failed");
  });
});

describe("getTaskStatus(poll)", () => {
  // 実ペイロード(task-list / worker-list)を採った fixture
  const taskList = {
    ok: true,
    result: {
      runId: "run_a781f51d4c91",
      legacyReadOnly: false,
      tasks: [
        {
          id: "task_3208dcf22c18",
          run_id: "run_a781f51d4c91",
          task_title: "smoke job",
          display_name: "smoke job",
          spec: "Reply with exactly OK. Do not modify any files.",
          status: "dispatched",
          result: null,
          created_at: "2026-10-06 10:15:59",
          completed_at: null,
          assignee_handle: "term_76d5cb08",
          dispatch_id: "ctx_42e6925ec35f",
        },
      ],
      count: 1,
    },
  };
  const workerList = {
    ok: true,
    result: {
      workers: [
        {
          dispatchId: "ctx_42e6925ec35f",
          taskId: "task_3208dcf22c18",
          workerState: "unsupervised",
          dispatchStatus: "dispatched",
          agentTerminalHandle: "term_76d5cb08",
          terminalState: "retained",
          projection: { provider: "codex", outcome: "in_progress", stage: { activity: "working" } },
        },
        {
          dispatchId: "ctx_other",
          taskId: "task_other",
          workerState: "supervised",
          projection: { outcome: "in_progress" },
        },
      ],
      counts: { retained: 1 },
    },
  };

  it("state / phase / workers を正規化して返す(ユーザー想定の応答形状)", async () => {
    const { client } = createFakeClient({
      taskList,
      dispatchShow: { ok: true, result: { dispatch: { id: "ctx_42e6925ec35f", task_id: "task_3208dcf22c18" } } },
      workerList,
    });
    const view = await getTaskStatus(client, { taskId: "task_3208dcf22c18" });

    expect(view).toMatchObject({
      taskId: "task_3208dcf22c18",
      state: "running",
      phase: "implementation",
      rawStatus: "dispatched",
      runId: "run_a781f51d4c91",
      title: "smoke job",
      assigneeHandle: "term_76d5cb08",
    });
    expect(view["workers"]).toEqual([
      expect.objectContaining({
        agent: "codex",
        status: "running",
        dispatchId: "ctx_42e6925ec35f",
        terminalHandle: "term_76d5cb08",
      }),
    ]);
    expect(view["nextAction"]).toContain("orca_get_task_status");
  });

  it("pending gate があれば phase は decision_gate", async () => {
    const { client } = createFakeClient({
      taskList: { ok: true, result: { tasks: [{ id: "task_abc123", status: "blocked" }] } },
      gateList: { ok: true, result: { gates: [{ id: "g1", status: "pending" }] } },
    });
    const view = await getTaskStatus(client, { taskId: "task_abc123" });
    expect(view["state"]).toBe("blocked");
    expect(view["phase"]).toBe("decision_gate");
    expect(view["gates"]).toEqual([
      { id: "g1", runId: null, taskId: null, status: "pending", question: null, options: null },
    ]);
  });

  it("完了時 nextAction は orca_get_task_result を指す", async () => {
    const { client } = createFakeClient({
      taskList: { ok: true, result: { tasks: [{ taskId: "task_abc123", status: "completed" }] } },
    });
    const view = await getTaskStatus(client, { taskId: "task_abc123" });
    expect(view["phase"]).toBe("finished");
    expect(view["nextAction"]).toContain("orca_get_task_result");
  });

  it("context-only dispatch では agent が null なので terminal list の agentIdentity で補強する", async () => {
    const { client } = createFakeClient({
      taskList,
      workerList: {
        ok: true,
        result: {
          workers: [
            {
              dispatchId: "ctx_42e6925ec35f",
              taskId: "task_3208dcf22c18",
              workerState: "unsupervised",
              agentTerminalHandle: "term_76d5cb08",
              projection: { outcome: "in_progress" },
            },
          ],
        },
      },
      terminals: [{ handle: "term_76d5cb08", agentIdentity: "codex", connected: true }],
    });
    const view = await getTaskStatus(client, { taskId: "task_3208dcf22c18" });
    expect((view["workers"] as JsonObject[])[0]?.["agent"]).toBe("codex");
  });

  it("未知の taskId は JobError(task_not_found)", async () => {
    const { client } = createFakeClient({ taskList });
    await expect(getTaskStatus(client, { taskId: "nope" })).rejects.toThrowError(JobError);
  });
});

describe("getTaskStatus(poll) — worker の attention", () => {
  // E2E で `orca skills get orchestration --full` の承認プロンプトに Commander が止まり、
  // poll は running としか言わなかった。worker の attention を poll が正直に出す。
  const attentionTaskList = {
    ok: true,
    result: {
      tasks: [
        {
          id: "task_stuck",
          run_id: "run_x",
          status: "dispatched",
          spec: "README を編集する",
          dispatch_id: "ctx_stuck",
        },
      ],
      count: 1,
    },
  };
  const attentionWorkerList = {
    ok: true,
    result: {
      workers: [
        {
          dispatchId: "ctx_stuck",
          taskId: "task_stuck",
          workerState: "ready",
          dispatchStatus: "dispatched",
          agentTerminalHandle: "term_stuck",
          terminalState: "active",
          projection: {
            outcome: "in_progress",
            stage: { worker: "ready", dispatch: "dispatched", activity: "unknown" },
            liveness: { verdict: "unverifiable", reason: "missing_status" },
            attention: { requiresAction: true, categories: ["unverifiable"] },
          },
        },
      ],
      counts: { active: 1 },
    },
  };

  it("attention が必要な worker を attentionRequired / attentionNotes に出す", async () => {
    const { client } = createFakeClient({ taskList: attentionTaskList, workerList: attentionWorkerList });
    const view = await getTaskStatus(client, { taskId: "task_stuck" });
    expect(view["attentionRequired"]).toBe(true);
    const notes = view["attentionNotes"] as string[];
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain("ctx_stuck");
    expect(notes[0]).toContain("unverifiable");
    expect((view["workers"] as JsonObject[])[0]?.["attentionCategories"]).toEqual(["unverifiable"]);
  });

  it("attention 不要なら attentionRequired: false と空の notes", async () => {
    const { client } = createFakeClient({
      taskList: attentionTaskList,
      workerList: {
        ok: true,
        result: {
          workers: [
            {
              dispatchId: "ctx_ok",
              taskId: "task_stuck",
              workerState: "ready",
              projection: {
                outcome: "in_progress",
                stage: { activity: "working" },
                liveness: { verdict: "alive" },
                attention: { requiresAction: false, categories: [] },
              },
            },
          ],
        },
      },
    });
    const view = await getTaskStatus(client, { taskId: "task_stuck" });
    expect(view["attentionRequired"]).toBe(false);
    expect(view["attentionNotes"]).toEqual([]);
  });
});

describe("getTaskStatus(poll) — dsh 型 worker の task-update 報告待ち", () => {
  // 実測(2026-10-08): dsh worker は launch token が記録されず dispatch が agent_readiness で失敗、
  // task は即 failed になる。pane は goal を完走し task-update で報告するので completed が後から届く。
  const dshTaskList = {
    ok: true,
    result: {
      tasks: [
        {
          id: "task_dsh",
          run_id: "run_dsh",
          status: "failed",
          spec: "DSH-PROBE.md を作る",
          dispatch_id: "ctx_dsh",
        },
      ],
      count: 1,
    },
  };
  const tokenlessDispatch = {
    ok: true,
    result: {
      dispatch: {
        id: "ctx_dsh",
        task_id: "task_dsh",
        status: "failed",
        last_failure: "timeout",
        launch_token_hash: null,
      },
    },
  };
  const aliveWorkerList = {
    ok: true,
    result: {
      workers: [
        {
          dispatchId: "ctx_dsh",
          taskId: "task_dsh",
          workerState: "ready",
          agentTerminalHandle: "term_dsh",
          terminalState: "active",
          projection: {
            outcome: "in_progress",
            stage: { activity: "working" },
            liveness: { verdict: "live" },
            attention: { requiresAction: false, categories: [] },
          },
        },
      ],
      counts: { active: 1 },
    },
  };

  it("launch token 無しで失敗した dispatch + 生存 worker なら workerReportPending: true", async () => {
    const { client } = createFakeClient({
      taskList: dshTaskList,
      dispatchShow: tokenlessDispatch,
      workerList: aliveWorkerList,
    });
    const view = await getTaskStatus(client, { taskId: "task_dsh" });
    expect(view["state"]).toBe("failed");
    expect(view["workerReportPending"]).toBe(true);
    expect(String(view["workerReportNote"])).toContain("task-update");
  });

  it("worker が生存でなければ workerReportPending: false(note も出さない)", async () => {
    const { client } = createFakeClient({
      taskList: dshTaskList,
      dispatchShow: tokenlessDispatch,
      workerList: {
        ok: true,
        result: {
          workers: [
            {
              dispatchId: "ctx_dsh",
              taskId: "task_dsh",
              workerState: "released",
              terminalState: "closed",
              projection: {
                outcome: "failed",
                stage: { activity: "unknown" },
                liveness: { verdict: "exited" },
                attention: { requiresAction: false, categories: [] },
              },
            },
          ],
          counts: { active: 0 },
        },
      },
    });
    const view = await getTaskStatus(client, { taskId: "task_dsh" });
    expect(view["workerReportPending"]).toBe(false);
    expect(view["workerReportNote"]).toBeUndefined();
  });

  it("launch token が入った dispatch(codex / claude)なら workerReportPending: false", async () => {
    const { client } = createFakeClient({
      taskList: dshTaskList,
      dispatchShow: {
        ok: true,
        result: {
          dispatch: {
            id: "ctx_dsh",
            task_id: "task_dsh",
            status: "failed",
            last_failure: "timeout",
            launch_token_hash: "10e0bf264833065684f1c1c05aba7591936661e63c956e4b3a02ecc73d00aa2d",
          },
        },
      },
      workerList: aliveWorkerList,
    });
    const view = await getTaskStatus(client, { taskId: "task_dsh" });
    expect(view["workerReportPending"]).toBe(false);
  });
});

describe("getTaskStatus(poll) — Commander の配下", () => {
  // Commander(task_cmd)が task-create で分解した子タスクと、その worker の fixture
  const commanderTaskList = {
    ok: true,
    result: {
      runId: "run_x",
      tasks: [
        {
          id: "task_cmd",
          run_id: "run_x",
          parent_id: null,
          task_title: "Commander",
          spec: "You are the lead coding orchestrator",
          status: "dispatched",
        },
        {
          id: "task_backend",
          run_id: "run_x",
          parent_id: "task_cmd",
          task_title: "Implement backend",
          spec: "backend",
          status: "completed",
          result: "backend done",
          completed_at: "2026-10-07 09:00:00",
        },
        {
          id: "task_tests",
          run_id: "run_x",
          parent_id: "task_cmd",
          task_title: "Write tests",
          spec: "tests",
          status: "dispatched",
        },
        {
          id: "task_unrelated",
          run_id: "run_x",
          parent_id: "task_other",
          task_title: "unrelated",
          status: "ready",
        },
      ],
      count: 4,
    },
  };
  const fleetWorkers = {
    ok: true,
    result: {
      workers: [
        { dispatchId: "disp_cmd", taskId: "task_cmd", projection: { provider: "codex", outcome: "in_progress" } },
        { dispatchId: "disp_be", taskId: "task_backend", projection: { provider: "claude", outcome: "succeeded" } },
        { dispatchId: "disp_ts", taskId: "task_tests", projection: { provider: "codex", outcome: "in_progress" } },
        { dispatchId: "disp_x", taskId: "task_unrelated", projection: { provider: "muse", outcome: "in_progress" } },
      ],
    },
  };

  it("children に子タスクの state と worker が入り、Commander 配下が見える", async () => {
    const { client } = createFakeClient({
      taskList: commanderTaskList,
      workerList: fleetWorkers,
      dispatchShow: { ok: true, result: { dispatch: { id: "disp_cmd" } } },
    });
    const view = await getTaskStatus(client, { taskId: "task_cmd" });

    expect(view["commander"]).toMatchObject({ agent: "codex", status: "running", dispatchId: "disp_cmd" });
    expect(view["childCount"]).toBe(2);
    const children = view["children"] as JsonObject[];
    expect(children.map((child) => child["taskId"])).toEqual(["task_backend", "task_tests"]);
    expect(children[0]).toMatchObject({
      taskId: "task_backend",
      title: "Implement backend",
      state: "completed",
      rawStatus: "completed",
      resultPreview: "backend done",
    });
    expect(children[0]?.["workers"]).toEqual([
      expect.objectContaining({ agent: "claude", status: "completed", dispatchId: "disp_be" }),
    ]);
    expect(children[1]?.["state"]).toBe("running");
    // 対象タスク自身の workers は子タスクのものを混ぜない
    expect(view["workers"]).toEqual([
      expect.objectContaining({ agent: "codex", dispatchId: "disp_cmd" }),
    ]);
  });

  it("子タスクが無い Commander では children は空(子 worker も混ざらない)", async () => {
    const { client } = createFakeClient({
      taskList: { ok: true, result: { tasks: [{ id: "task_cmd", status: "dispatched" }] } },
      workerList: fleetWorkers,
    });
    const view = await getTaskStatus(client, { taskId: "task_cmd" });
    expect(view["children"]).toEqual([]);
    expect(view["childCount"]).toBe(0);
    expect((view["workers"] as JsonObject[]).map((worker) => worker["dispatchId"])).toEqual(["disp_cmd"]);
  });

  it("子 worker まで含めて phase を推定する(子も自分も完了 then settling)", async () => {
    const { client } = createFakeClient({
      taskList: {
        ok: true,
        result: {
          tasks: [
            { id: "task_cmd", status: "dispatched" },
            { id: "c1", parent_id: "task_cmd", status: "completed" },
          ],
        },
      },
      workerList: {
        ok: true,
        result: {
          workers: [
            { dispatchId: "disp_cmd", taskId: "task_cmd", projection: { outcome: "succeeded" } },
            { dispatchId: "disp_c1", taskId: "c1", projection: { outcome: "succeeded" } },
          ],
        },
      },
    });
    const view = await getTaskStatus(client, { taskId: "task_cmd" });
    expect(view["phase"]).toBe("settling");
  });

  it("pending gate には question / options が付き、nextAction は orca_resolve_gate を指す", async () => {
    const { client } = createFakeClient({
      taskList: { ok: true, result: { tasks: [{ id: "task_cmd", status: "blocked" }] } },
      gateList: {
        ok: true,
        result: {
          gates: [
            {
              id: "gate_1",
              run_id: "run_x",
              task_id: "task_cmd",
              question: "main へ merge してよい?",
              options: '["approve","reject"]',
              status: "pending",
            },
          ],
        },
      },
    });
    const view = await getTaskStatus(client, { taskId: "task_cmd" });
    expect(view["phase"]).toBe("decision_gate");
    expect(view["gates"]).toEqual([
      {
        id: "gate_1",
        runId: "run_x",
        taskId: "task_cmd",
        status: "pending",
        question: "main へ merge してよい?",
        options: '["approve","reject"]',
      },
    ]);
    expect(view["blockedReasons"]).toEqual([
      {
        kind: "gate",
        taskId: "task_cmd",
        role: "commander",
        summary: "main へ merge してよい?",
        detail: { gateId: "gate_1", runId: "run_x", options: '["approve","reject"]' },
      },
    ]);
    expect(view["nextAction"]).toContain("orca_resolve_gate");
    expect(view["nextAction"]).toContain("gates[].runId");
  });

  it("gate 行に run_id が無い CLI では照合した Run 名義で runId を補う", async () => {
    const { client } = createFakeClient({
      taskList: { ok: true, result: { tasks: [{ id: "task_cmd", status: "blocked", run_id: "run_caller" }] } },
      gateList: {
        ok: true,
        result: { gates: [{ id: "gate_1", task_id: "task_cmd", question: "merge してよい?", status: "pending" }] },
      },
    });
    const view = await getTaskStatus(client, { taskId: "task_cmd" });
    expect((view["gates"] as JsonObject[])[0]).toMatchObject({ id: "gate_1", runId: "run_caller" });
  });

  it("子タスクのゲートは見え、無関係な task のゲートは除外される", async () => {
    const { client } = createFakeClient({
      taskList: {
        ok: true,
        result: {
          tasks: [
            { id: "task_cmd", status: "dispatched" },
            { id: "task_child", parent_id: "task_cmd", status: "blocked" },
            { id: "task_other", status: "blocked" },
          ],
        },
      },
      gateList: {
        ok: true,
        result: {
          gates: [
            { id: "gate_c", task_id: "task_child", question: "削除してよい?", status: "pending" },
            { id: "gate_o", task_id: "task_other", question: "無関係", status: "pending" },
          ],
        },
      },
    });
    const view = await getTaskStatus(client, { taskId: "task_cmd" });
    expect((view["gates"] as JsonObject[]).map((gate) => gate["id"])).toEqual(["gate_c"]);
    expect((view["blockedReasons"] as JsonObject[]).map((reason) => reason["role"])).toEqual(["child"]);
    expect(view["phase"]).toBe("decision_gate");
    expect(view["nextAction"]).toContain("orca_resolve_gate");
  });

  it("ゲートが無い blocked は task_report として result を返し、phase は blocked", async () => {
    const { client } = createFakeClient({
      taskList: {
        ok: true,
        result: {
          tasks: [{ id: "task_cmd", status: "blocked", result: "Blocked: nested_worker_depth_exceeded" }],
        },
      },
    });
    const view = await getTaskStatus(client, { taskId: "task_cmd" });
    expect(view["phase"]).toBe("blocked");
    expect(view["blockedReasons"]).toEqual([
      { kind: "task_report", taskId: "task_cmd", role: "commander", summary: "Blocked: nested_worker_depth_exceeded" },
    ]);
    expect(view["nextAction"]).toContain("blockedReasons");
  });

  it("根拠が無い blocked は unknown になる", async () => {
    const { client } = createFakeClient({
      taskList: { ok: true, result: { tasks: [{ id: "task_cmd", status: "blocked" }] } },
    });
    const view = await getTaskStatus(client, { taskId: "task_cmd" });
    expect((view["blockedReasons"] as JsonObject[]).map((reason) => reason["kind"])).toEqual(["unknown"]);
  });

  it("終端状態の worker に残った attention は agent_prompt にしない", async () => {
    const worker = {
      dispatchId: "disp_1",
      taskId: "task_cmd",
      workerState: "succeeded",
      projection: { outcome: "succeeded", attention: { requiresAction: true, categories: ["input"] } },
    };
    const { client, calls } = createFakeClient({
      taskList: { ok: true, result: { tasks: [{ id: "task_cmd", status: "dispatched" }] } },
      dispatchShow: { ok: true, result: { dispatches: [{ dispatchId: "disp_1" }] } },
      workerList: { ok: true, result: { workers: [worker] } },
    });
    const view = await getTaskStatus(client, { taskId: "task_cmd" });
    expect(view["blockedReasons"]).toEqual([]);
    expect(calls.some((call) => call.startsWith("workerRead:"))).toBe(false);
  });

  it("動作中の出力は looksLikePrompt: false で、hash は出力が変われば変わり、observedAt は ISO で返る", async () => {
    const make = (text: string) =>
      createFakeClient({
        taskList: { ok: true, result: { tasks: [{ id: "task_cmd", status: "dispatched" }] } },
        dispatchShow: { ok: true, result: { dispatches: [{ dispatchId: "disp_1" }] } },
        workerList: {
          ok: true,
          result: {
            workers: [
              {
                dispatchId: "disp_1",
                taskId: "task_cmd",
                workerState: "running",
                projection: {
                  attention: { requiresAction: true, categories: ["input"] },
                  stage: { activity: "waiting" },
                  evidence: { lastObservedAt: 1791721983181 },
                },
              },
            ],
          },
        },
        workerRead: { ok: true, result: { text, source: "terminal" } },
      });
    const detailOf = async (text: string) => {
      const view = await getTaskStatus(make(text).client, { taskId: "task_cmd" });
      return (view["blockedReasons"] as JsonObject[])[0]?.["detail"] as JsonObject;
    };
    const first = await detailOf("✻ Thinking…");
    const second = await detailOf("✻ Thinking… (12s)");
    expect(first["looksLikePrompt"]).toBe(false);
    expect(first["outputHash"]).not.toBe(second["outputHash"]);
    expect(first["observedAt"]).toBe(new Date(1791721983181).toISOString());
    expect(first["activity"]).toBe("waiting");
  });

  it("Orca が attention を立てなくても、waiting で出力末尾が承認プロンプトなら agent_prompt にする", async () => {
    const make = (text: string) =>
      createFakeClient({
        taskList: { ok: true, result: { tasks: [{ id: "task_cmd", status: "dispatched" }] } },
        dispatchShow: { ok: true, result: { dispatches: [{ dispatchId: "disp_1" }] } },
        workerList: {
          ok: true,
          result: {
            workers: [
              {
                dispatchId: "disp_1",
                taskId: "task_cmd",
                workerState: "ready",
                projection: {
                  outcome: "in_progress",
                  stage: { activity: "waiting" },
                  attention: { requiresAction: false, categories: [] },
                },
              },
            ],
          },
        },
        workerRead: { ok: true, result: { text, source: "terminal" } },
      });
    const prompt = await getTaskStatus(
      make("git status; git branch\n Do you want to proceed?\n ❯ 1. Yes\n   2. No").client,
      { taskId: "task_cmd" },
    );
    const reasons = prompt["blockedReasons"] as JsonObject[];
    expect(reasons.map((reason) => reason["kind"])).toEqual(["agent_prompt"]);
    expect((reasons[0]?.["detail"] as JsonObject)["looksLikePrompt"]).toBe(true);
    expect(prompt["attentionRequired"]).toBe(true);

    const idle = await getTaskStatus(make("✻ 子タスクの完了を待っています").client, { taskId: "task_cmd" });
    expect(idle["blockedReasons"]).toEqual([]);
    expect(idle["attentionRequired"]).toBe(false);
  });

  it("要 attention の worker は agent_prompt として出力末尾を返す", async () => {
    const worker = {
      dispatchId: "disp_1",
      taskId: "task_cmd",
      workerState: "running",
      projection: { attention: { requiresAction: true, categories: ["permission"] } },
    };
    const { client, calls } = createFakeClient({
      taskList: { ok: true, result: { tasks: [{ id: "task_cmd", status: "dispatched" }] } },
      dispatchShow: { ok: true, result: { dispatches: [{ dispatchId: "disp_1" }] } },
      workerList: { ok: true, result: { workers: [worker] } },
      workerRead: { ok: true, result: { text: "Allow this command? (y/n)", source: "terminal" } },
    });
    const view = await getTaskStatus(client, { taskId: "task_cmd" });
    const reasons = view["blockedReasons"] as JsonObject[];
    expect(reasons[0]?.["kind"]).toBe("agent_prompt");
    expect(reasons[0]?.["role"]).toBe("commander");
    expect(reasons[0]?.["detail"]).toEqual({
      dispatchId: "disp_1",
      outputTail: "Allow this command? (y/n)",
      outputHash: outputHashOf("Allow this command? (y/n)"),
      looksLikePrompt: true,
      observedAt: null,
      activity: null,
    });
    expect(calls.some((call) => call.startsWith("workerRead:") && call.includes('"source":"terminal"'))).toBe(true);
  });

  describe("worker-show の observation.agentWait(1.4.245)", () => {
    const taskList = { ok: true, result: { tasks: [{ id: "task_cmd", status: "dispatched" }] } };
    const dispatchShow = { ok: true, result: { dispatches: [{ dispatchId: "disp_1" }] } };

    it("attention が立っていなくても agentWait があれば agent_prompt にし、Orca の根拠を detail に載せる", async () => {
      // flagged でも waiting でもない worker = 従来の推定では候補にすらならない
      const worker = { dispatchId: "disp_1", taskId: "task_cmd", workerState: "running", projection: {} };
      const agentWait = { source: "hook", since: "2026-10-31T05:00:00Z" };
      const { client, calls } = createFakeClient({
        taskList,
        dispatchShow,
        workerList: { ok: true, result: { workers: [worker] } },
        workerShow: { disp_1: { observation: { status: "live", exactWorker: true, agentWait } } },
        workerRead: { ok: true, result: { text: "Running tests…", source: "terminal" } },
      });
      const view = await getTaskStatus(client, { taskId: "task_cmd" });
      const reasons = view["blockedReasons"] as JsonObject[];
      expect(reasons[0]?.["kind"]).toBe("agent_prompt");
      expect(String(reasons[0]?.["summary"])).toContain("Orca 判定: hook");
      expect((reasons[0]?.["detail"] as JsonObject)["agentWait"]).toEqual(agentWait);
      expect(calls).toContain("workerShow:disp_1");
    });

    it("agentWait: null(Orca が見て待ち無し)なら、attention が立っていても agent_prompt にしない", async () => {
      const worker = {
        dispatchId: "disp_1",
        taskId: "task_cmd",
        workerState: "running",
        projection: { attention: { requiresAction: true, categories: ["permission"] } },
      };
      const { client, calls } = createFakeClient({
        taskList,
        dispatchShow,
        workerList: { ok: true, result: { workers: [worker] } },
        workerShow: { disp_1: { observation: { status: "live", exactWorker: true, agentWait: null } } },
        workerRead: { ok: true, result: { text: "Allow this command? (y/n)", source: "terminal" } },
      });
      const view = await getTaskStatus(client, { taskId: "task_cmd" });
      expect(view["blockedReasons"]).toEqual([]);
      expect(calls.some((call) => call.startsWith("workerRead:"))).toBe(false);
    });

    it("agentWait フィールドが無い(見ていない)なら従来の推定に任せる", async () => {
      const worker = {
        dispatchId: "disp_1",
        taskId: "task_cmd",
        workerState: "running",
        projection: { attention: { requiresAction: true, categories: ["permission"] } },
      };
      const { client } = createFakeClient({
        taskList,
        dispatchShow,
        workerList: { ok: true, result: { workers: [worker] } },
        workerShow: { disp_1: { observation: { status: "missing", exactWorker: false } } },
        workerRead: { ok: true, result: { text: "Allow this command? (y/n)", source: "terminal" } },
      });
      const view = await getTaskStatus(client, { taskId: "task_cmd" });
      const reasons = view["blockedReasons"] as JsonObject[];
      expect(reasons[0]?.["kind"]).toBe("agent_prompt");
      expect((reasons[0]?.["detail"] as JsonObject)["agentWait"]).toBeUndefined();
      expect((reasons[0]?.["detail"] as JsonObject)["looksLikePrompt"]).toBe(true);
    });

    it("worker-show の失敗は warning に留めて従来の推定に落とす", async () => {
      const worker = {
        dispatchId: "disp_1",
        taskId: "task_cmd",
        workerState: "running",
        projection: { attention: { requiresAction: true, categories: ["permission"] } },
      };
      const { client } = createFakeClient({
        taskList,
        dispatchShow,
        workerList: { ok: true, result: { workers: [worker] } },
        workerShow: {},
        workerRead: { ok: true, result: { text: "Allow this command? (y/n)", source: "terminal" } },
      });
      const view = await getTaskStatus(client, { taskId: "task_cmd" });
      const reasons = view["blockedReasons"] as JsonObject[];
      expect(reasons[0]?.["kind"]).toBe("agent_prompt");
      expect(view["warnings"] as string[]).toContainEqual(expect.stringContaining("worker-show(agentWait)に失敗"));
    });
  });

  it("terminal を持たない worker は worker-read を auto で読み直す(1.4.245)", async () => {
    const worker = {
      dispatchId: "disp_1",
      taskId: "task_cmd",
      workerState: "running",
      projection: { attention: { requiresAction: true, categories: ["permission"] } },
    };
    const { client } = createFakeClient({
      taskList: { ok: true, result: { tasks: [{ id: "task_cmd", status: "dispatched" }] } },
      dispatchShow: { ok: true, result: { dispatches: [{ dispatchId: "disp_1" }] } },
      workerList: { ok: true, result: { workers: [worker] } },
    });
    const sources: string[] = [];
    client.workerRead = (async (input: JsonObject) => {
      sources.push(String(input["source"]));
      if (input["source"] === "terminal") {
        throw new Error("terminal_unavailable: this worker has no terminal");
      }
      return { ok: true, result: { text: "Allow this command? (y/n)", source: "transcript" } };
    }) as unknown as typeof client.workerRead;
    const view = await getTaskStatus(client, { taskId: "task_cmd" });
    const reasons = view["blockedReasons"] as JsonObject[];
    expect(sources).toEqual(["terminal", "auto"]);
    expect(reasons[0]?.["kind"]).toBe("agent_prompt");
    expect((reasons[0]?.["detail"] as JsonObject)["looksLikePrompt"]).toBe(true);
    expect((view["warnings"] as string[] | undefined) ?? []).not.toContainEqual(
      expect.stringContaining("出力取得に失敗"),
    );
  });
});

describe("指示文が送信されない worker(turn_unobserved)と認証切れ(agent_auth)", () => {
  // 2026-11-23 実測の画面(Codex 0.166.0 を同時に 3 体起動して止まった 2 体。入力欄は空で placeholder も無い)
  const stuckCodexScreen = [
    "  >_ OpenAI Codex (v0.166.0)",
    "     ~\\orca\\orca-mcp",
    "  permissions: YOLO mode",
    "›",
    "  GPT-6.1-Sol default · ~\\orca\\orca-mcp",
  ].join("\n");
  // 同日実測: Enter の後に作業を始めた画面
  const workingCodexScreen = [
    "• I’m using the orchestration skill to report completion.",
    "• Working (14s • esc to interrupt)",
    "› Ask Codex to do anything",
    "  GPT-6.1-Sol default · ~\\orca\\orca-mcp · Follow Orca worker instructions",
    "  ? for shortcuts",
  ].join("\n");
  const idleCodexScreen = [
    "• OK",
    "  Worked for 28s • 11:30",
    "› Ask Codex to do anything",
    "  GPT-6.1-Sol default · ~\\orca\\orca-mcp",
    "  ? for shortcuts",
  ].join("\n");

  /** worker-list の実測の形(start_unknown / turn_start_unobserved / activity: done / outcome: in_progress)。 */
  const stuckWorker = (overrides: { activity?: string; provider?: string; requiresAction?: boolean } = {}) => ({
    dispatchId: "disp_1",
    taskId: "task_cmd",
    workerState: "start_unknown",
    dispatchStatus: "pending",
    agentTerminalHandle: "term_stuck",
    projection: {
      provider: { id: overrides.provider ?? "codex", model: null },
      stage: {
        worker: "start_unknown",
        dispatch: "pending",
        detail: "turn_start_unobserved",
        activity: overrides.activity ?? "done",
      },
      outcome: "in_progress",
      liveness: { verdict: "live" },
      attention: { categories: [], requiresAction: overrides.requiresAction ?? false },
    },
  });

  const pollWith = async (worker: JsonObject, text: string) => {
    const { client, calls } = createFakeClient({
      taskList: { ok: true, result: { tasks: [{ id: "task_cmd", status: "dispatched" }] } },
      dispatchShow: { ok: true, result: { dispatches: [{ dispatchId: "disp_1" }] } },
      workerList: { ok: true, result: { workers: [worker] } },
      workerRead: { ok: true, result: { terminal: { tail: text.split("\n"), source: "screen" } } },
    });
    const view = await getTaskStatus(client, { taskId: "task_cmd" });
    return { view, calls, reasons: view["blockedReasons"] as JsonObject[] };
  };

  it("toWorkerRow は projection.stage.detail を stageDetail に載せる", () => {
    const row = toWorkerRow(stuckWorker());
    expect(row["stageDetail"]).toBe("turn_start_unobserved");
    expect(row["status"]).toBe("running"); // outcome: in_progress なので running に見える(だから別の判定が要る)
    expect(isTurnUnobservedWorker(row)).toBe(true);
    expect(isTurnUnobservedWorker(toWorkerRow(stuckWorker({ activity: "working" })))).toBe(false);
  });

  it("止まった Codex(入力欄が空で placeholder も無い)は submit_missing として Enter を促し、phase は blocked", async () => {
    const { view, reasons } = await pollWith(stuckWorker(), stuckCodexScreen);
    expect(reasons.map((reason) => reason["kind"])).toEqual(["turn_unobserved"]);
    expect(reasons[0]?.["detail"]).toMatchObject({
      dispatchId: "disp_1",
      agent: "codex",
      terminalHandle: "term_stuck",
      stage: "turn_start_unobserved",
      suspectedCause: "submit_missing",
    });
    expect(String(reasons[0]?.["summary"])).toContain("Enter");
    expect(view["phase"]).toBe("blocked");
    expect(view["attentionRequired"]).toBe(true);
    expect(view["nextAction"]).toContain("Enter を 1 回押す");
  });

  it("Enter の後(activity: working)は stage が turn_start_unobserved のままでも何も出さず、出力も読まない", async () => {
    const { view, calls } = await pollWith(stuckWorker({ activity: "working" }), workingCodexScreen);
    expect(view["blockedReasons"]).toEqual([]);
    expect(view["attentionRequired"]).toBe(false);
    expect(calls.some((call) => call.startsWith("workerRead:"))).toBe(false);
  });

  it("activity が古くても、画面が作業中(esc to interrupt)なら何も出さない", async () => {
    const { view } = await pollWith(stuckWorker(), workingCodexScreen);
    expect(view["blockedReasons"]).toEqual([]);
  });

  it("入力欄に placeholder が出ている画面は原因を断定せず unknown にする", async () => {
    const { reasons } = await pollWith(stuckWorker(), idleCodexScreen);
    expect(reasons.map((reason) => reason["kind"])).toEqual(["turn_unobserved"]);
    expect((reasons[0]?.["detail"] as JsonObject)["suspectedCause"]).toBe("unknown");
  });

  it("出力が読めなくても turn_unobserved は出す(原因は unknown、失敗は warnings)", async () => {
    const { client } = createFakeClient({
      taskList: { ok: true, result: { tasks: [{ id: "task_cmd", status: "dispatched" }] } },
      dispatchShow: { ok: true, result: { dispatches: [{ dispatchId: "disp_1" }] } },
      workerList: { ok: true, result: { workers: [stuckWorker()] } },
    });
    client.workerRead = (async () => {
      throw new Error("terminal_unavailable");
    }) as unknown as typeof client.workerRead;
    const view = await getTaskStatus(client, { taskId: "task_cmd" });
    const reasons = view["blockedReasons"] as JsonObject[];
    expect(reasons.map((reason) => reason["kind"])).toEqual(["turn_unobserved"]);
    expect((reasons[0]?.["detail"] as JsonObject)["suspectedCause"]).toBe("unknown");
    expect(view["warnings"] as string[]).toContainEqual(expect.stringContaining("turn_unobserved の原因推定"));
  });

  it("起動直後に認証エラーの画面なら、Enter ではなく agent_auth を出す(claude の実測文言)", async () => {
    const screen = ["Welcome to Claude Code", "Not logged in · Please run /login", "> "].join("\n");
    const { view, reasons } = await pollWith(stuckWorker({ provider: "claude" }), screen);
    expect(reasons.map((reason) => reason["kind"])).toEqual(["agent_auth"]);
    expect(reasons[0]?.["detail"]).toMatchObject({ agent: "claude", turnUnobserved: true, terminalHandle: "term_stuck" });
    expect(String((reasons[0]?.["detail"] as JsonObject)["matchedPattern"])).toMatch(/not logged in/i);
    expect(view["phase"]).toBe("blocked");
    expect(view["attentionRequired"]).toBe(true);
    expect(view["nextAction"]).toContain("ログイン");
  });

  it("入力欄に残った指示文の中の 401 / login では agent_auth にしない(submit_missing のまま)", async () => {
    const screen = [
      "  >_ OpenAI Codex (v0.166.0)",
      "› You are working inside Orca … fix the 401 Unauthorized handling; Not signed in users see codex login",
      "  GPT-6.1-Sol default · ~\\orca\\orca-mcp",
    ].join("\n");
    const { reasons } = await pollWith(stuckWorker(), screen);
    expect(reasons.map((reason) => reason["kind"])).toEqual(["turn_unobserved"]);
    expect((reasons[0]?.["detail"] as JsonObject)["suspectedCause"]).toBe("submit_missing");
  });

  it("作業途中の認証切れ(attention あり)は agent_prompt より先に agent_auth で出す", async () => {
    const worker = {
      dispatchId: "disp_1",
      taskId: "task_cmd",
      workerState: "running",
      projection: {
        provider: { id: "claude" },
        stage: { activity: "waiting" },
        attention: { requiresAction: true, categories: ["input"] },
      },
    };
    const { reasons } = await pollWith(worker, "API Error: Login expired · Please run /login");
    expect(reasons.map((reason) => reason["kind"])).toEqual(["agent_auth"]);
    expect((reasons[0]?.["detail"] as JsonObject)["turnUnobserved"]).toBe(false);
  });

  describe("Copilot(Orca が turn_start_unobserved を付けずに止まる)", () => {
    // 2026-12-05 実測(Orca 1.4.290 / Copilot 1.0.121): 長い指示文で 4 体同時に起動して止まった 1 体の画面(枠の幅は縮めた)
    const stuckCopilotScreen = [
      "│ Click here or enter /model fusion to switch                │",
      "│ ctrl+x → m switch for this session                         │",
      "╰────────────────────────────────────────────────────────────╯",
      " ! Managed account policy is still loading. Please wait a moment and try again.",
      " ~\\orca\\orca-mcp [⎇ master*]                Run on: This computer",
      "╻▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄",
      "┃ [Paste #1 - 73 lines]",
      "╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀",
      " Interactive · Manual Approval · @ files/sessions · # issues      Claude Sonnet 5.5",
    ].join("\n");
    // 同日実測: Enter の後に作業を終えて待機している画面(入力欄は空)
    const idleCopilotScreen = [
      "    Again: only reply OK and report worker_done.",
      " OK",
      " ● Report worker_done to coordinator · 10s",
      " OK",
      " ~\\orca\\orca-mcp [⎇ master*]",
      "╻▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄",
      "┃",
      "╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀",
      " ← open sidebar · Interactive · Manual Approval · / commands · ? help",
    ].join("\n");
    /** 止まった Copilot の worker-list の実測の形(ready / input_accepted / activity: done / outcome: in_progress)。 */
    const heldCopilotWorker = (overrides: { activity?: string } = {}) => ({
      dispatchId: "disp_1",
      taskId: "task_cmd",
      workerState: "ready",
      agentTerminalHandle: "term_copilot",
      projection: {
        provider: { id: "copilot", model: null },
        stage: { worker: "ready", dispatch: "dispatched", detail: "input_accepted", activity: overrides.activity ?? "done" },
        outcome: "in_progress",
        liveness: { verdict: "live" },
        attention: { categories: [], requiresAction: false },
      },
    });

    it("入力欄に [Paste #…] が残った Copilot は submit_missing として Enter を促し、警告文を agentNotice に載せる", async () => {
      const { view, reasons } = await pollWith(heldCopilotWorker(), stuckCopilotScreen);
      expect(reasons.map((reason) => reason["kind"])).toEqual(["turn_unobserved"]);
      expect(reasons[0]?.["detail"]).toMatchObject({
        agent: "copilot",
        terminalHandle: "term_copilot",
        stage: "input_accepted",
        suspectedCause: "submit_missing",
        agentNotice: "Managed account policy is still loading. Please wait a moment and try again.",
      });
      expect(view["phase"]).toBe("blocked");
      expect(view["attentionRequired"]).toBe(true);
      expect(view["nextAction"]).toContain("Enter を 1 回押す");
    });

    it("入力欄が空の Copilot(ターンを終えて待機中)は turn_unobserved にしない", async () => {
      const { reasons } = await pollWith(heldCopilotWorker(), idleCopilotScreen);
      expect(reasons.map((reason) => reason["kind"])).not.toContain("turn_unobserved");
    });

    it("作業中(activity: working)の Copilot は候補にせず、出力も読まない", async () => {
      const row = toWorkerRow(heldCopilotWorker({ activity: "working" }));
      expect(isHeldPromptCandidate(row)).toBe(false);
      expect(isHeldPromptCandidate(toWorkerRow(heldCopilotWorker()))).toBe(true);
    });

    const asAgent = (id: string) => ({
      ...heldCopilotWorker(),
      projection: { ...heldCopilotWorker().projection, provider: { id } },
    });

    it("入力欄の書式を確かめていないエージェント(Claude など)は入力欄を読む候補にしない", () => {
      expect(isHeldPromptCandidate(toWorkerRow(asAgent("claude")))).toBe(false);
    });

    it("Orca が input_accepted に戻した Codex も、空の入力欄(placeholder 無し)なら submit_missing にする(1.4.290 実測)", async () => {
      expect(isHeldPromptCandidate(toWorkerRow(asAgent("codex")))).toBe(true);
      const { reasons } = await pollWith(asAgent("codex"), stuckCodexScreen);
      expect(reasons.map((reason) => reason["kind"])).toEqual(["turn_unobserved"]);
      expect(reasons[0]?.["detail"]).toMatchObject({ agent: "codex", stage: "input_accepted", suspectedCause: "submit_missing" });
    });

    it("input_accepted で待機中の Codex(placeholder あり)は turn_unobserved にしない", async () => {
      const { reasons } = await pollWith(asAgent("codex"), idleCodexScreen);
      expect(reasons.map((reason) => reason["kind"])).not.toContain("turn_unobserved");
    });

    it("splitComposer / extractAgentNotice / classifyTurnUnobserved は Copilot の枠を読む", () => {
      expect(splitComposer(stuckCopilotScreen, "copilot").composer).toBe("[Paste #1 - 73 lines]");
      expect(splitComposer(idleCopilotScreen, "copilot").composer).toBe("");
      expect(splitComposer(stuckCopilotScreen, "copilot").body).toContain("policy is still loading");
      expect(extractAgentNotice(stuckCopilotScreen, "copilot")).toMatch(/^Managed account policy/);
      expect(extractAgentNotice(idleCopilotScreen, "copilot")).toBeNull();
      expect(classifyTurnUnobserved(stuckCopilotScreen, "copilot")).toBe("submit_missing");
      expect(classifyTurnUnobserved(idleCopilotScreen, "copilot")).toBe("unknown");
      expect(composerHoldsPrompt(stuckCopilotScreen, "copilot")).toBe(true);
      expect(composerHoldsPrompt(idleCopilotScreen, "copilot")).toBe(false);
    });
  });

  describe("判定の部品", () => {
    it("splitComposer は Codex の最下部の › を入力欄として切り分け、ほかのエージェントは切り分けない", () => {
      expect(splitComposer(stuckCodexScreen, "codex").composer).toBe("");
      expect(splitComposer(idleCodexScreen, "codex").composer).toBe("Ask Codex to do anything");
      expect(splitComposer(idleCodexScreen, "codex").body).toContain("Worked for");
      expect(splitComposer(idleCodexScreen, "claude").composer).toBeNull();
    });

    it("classifyTurnUnobserved は空の入力欄・指示文・貼り付けの畳み表示を submit_missing にする", () => {
      expect(classifyTurnUnobserved(stuckCodexScreen, "codex")).toBe("submit_missing");
      expect(classifyTurnUnobserved("› You are working inside Orca, a multi-agent IDE.", "codex")).toBe("submit_missing");
      expect(classifyTurnUnobserved("› [Pasted Content 4120 chars]", "codex")).toBe("submit_missing");
      expect(classifyTurnUnobserved(idleCodexScreen, "codex")).toBe("unknown");
      expect(classifyTurnUnobserved(stuckCodexScreen, "claude")).toBe("unknown");
      expect(classifyTurnUnobserved(null, "codex")).toBe("unknown");
    });

    it("detectAuthFailure の共通文言は入力欄を切り分けられたときだけ使う", () => {
      const output = "Error: 401 Unauthorized\n› \n  footer";
      expect(detectAuthFailure(output, "codex")?.pattern).toMatch(/401 Unauthorized/i);
      expect(detectAuthFailure(output, "claude")).toBeNull();
      expect(detectAuthFailure("Error: No API key for provider local", "dsh")?.pattern).toMatch(/no api key/i);
      expect(detectAuthFailure("all good", "claude")).toBeNull();
    });

    it("detectAuthFailure は出力の最下部だけを見る", () => {
      const old = ["Not logged in", ...Array.from({ length: 12 }, (_, i) => `line ${i}`)].join("\n");
      expect(detectAuthFailure(old, "claude")).toBeNull();
    });

    it("looksLikeWorking は esc to interrupt を作業中とみなす", () => {
      expect(looksLikeWorking(workingCodexScreen)).toBe(true);
      expect(looksLikeWorking(stuckCodexScreen)).toBe(false);
    });
  });
});

describe("extractApprovalPrompt", () => {
  const bar = "─".repeat(40);
  const dashed = "╌".repeat(40);

  it("直前の実線区切りから承認依頼部分だけを切り出し、点線は短くする", () => {
    const text = [
      "  Completion boundary:",
      "● Loading orchestration guide",
      bar,
      " PowerShell command",
      dashed,
      " orca skills get orchestration --full",
      dashed,
      " This command requires approval",
      " Do you want to proceed?",
      " ❯ 1. Yes",
      "   3. No",
    ].join("\n");
    const prompt = extractApprovalPrompt(text) ?? "";
    expect(prompt.startsWith("PowerShell command")).toBe(true);
    expect(prompt).toContain("Do you want to proceed?");
    expect(prompt).toContain("╌╌╌\n");
    expect(prompt).not.toContain("Completion boundary");
  });

  it("実線が無ければ手前 8 行まで、プロンプトが無ければ null", () => {
    const lines = Array.from({ length: 20 }, (_, i) => `line${i}`);
    const prompt = extractApprovalPrompt([...lines, "Do you want to proceed?"].join("\n")) ?? "";
    expect(prompt.split("\n")).toHaveLength(9);
    expect(extractApprovalPrompt("普通の出力")).toBeNull();
  });
});

describe("resolveGate(介入 / Human-in-the-loop)", () => {
  const pendingGate = {
    ok: true,
    result: {
      gates: [
        {
          id: "gate_333059a5ece6",
          run_id: "run_x",
          task_id: "task_cmd",
          question: "main へ merge してよい?",
          options: '["approve","reject"]',
          status: "pending",
          resolution: null,
        },
      ],
    },
  };

  it("pending gate を解決し、gate の状態と resolution を返す", async () => {
    const { client, calls } = createFakeClient({ gateList: pendingGate });
    const result = await resolveGate(client, {
      gateId: "gate_333059a5ece6",
      resolution: "approve",
      run: "run_x",
    });

    expect(result).toMatchObject({
      gateId: "gate_333059a5ece6",
      resolved: true,
      status: "resolved",
      resolution: "approve",
      taskId: "task_cmd",
      runId: "run_x",
    });
    // 読む → 解決する の順(gate-resolve に --run は無い)
    expect(calls[0]).toMatch(/^gateList:/);
    expect(calls[1]).toMatch(/^gateResolve:/);
    expect(calls[1]).toContain('"id":"gate_333059a5ece6"');
    expect(calls[1]).toContain('"resolution":"approve"');
  });

  it("Run に gate が無ければ JobError(gate_not_found)で解決しない", async () => {
    const { client, calls } = createFakeClient();
    const error = await resolveGate(client, { gateId: "gate_nope", resolution: "approve", run: "run_x" }).catch(
      (e) => e,
    );
    expect(error).toBeInstanceOf(JobError);
    expect((error as JobError).code).toBe("gate_not_found");
    expect(calls.some((call) => call.startsWith("gateResolve:"))).toBe(false);
  });

  it("gate の所属 Run と違う run を渡すと gate_run_mismatch で**変更前に**拒否する", async () => {
    // 実測の事故型: gate は sub-run(run_sub)に存在するのに、呼び出し元 Run を名指しして解決しようとする。
    // gate-resolve に --run が無いので、このまま叩くと runMutation が sub-run へ binding を切り替え、
    // 「指定 Run のゲート」という前提で別 Run のゲートを解決してしまう。
    const { client, calls } = createFakeClient({
      gateList: {
        ok: true,
        result: {
          gates: [
            {
              id: "gate_333059a5ece6",
              run_id: "run_sub",
              task_id: "task_sub_root",
              question: "merge してよい?",
              status: "pending",
            },
          ],
        },
      },
    });
    const error = await resolveGate(client, {
      gateId: "gate_333059a5ece6",
      resolution: "approve",
      run: "run_caller",
    }).catch((e) => e);
    expect(error).toBeInstanceOf(JobError);
    expect((error as JobError).code).toBe("gate_run_mismatch");
    expect((error as JobError).detail).toMatchObject({
      requestedRun: "run_caller",
      gateRunId: "run_sub",
      taskId: "task_sub_root",
    });
    // 変更系(gate-resolve / run-use)を 1 回も叩いていない = 何も変更していない
    expect(calls.some((call) => call.startsWith("gateResolve:"))).toBe(false);
    expect(calls.some((call) => call.startsWith("runUse:"))).toBe(false);
  });

  it("gate 行の run_id と同じ run なら解決できる(sub-run のゲートを正しい Run で解決)", async () => {
    const { client, calls } = createFakeClient({
      gateList: {
        ok: true,
        result: {
          gates: [{ id: "gate_sub", run_id: "run_sub", task_id: "task_sub_root", question: "q", status: "pending" }],
        },
      },
    });
    const result = await resolveGate(client, { gateId: "gate_sub", resolution: "approve", run: "run_sub" });
    expect(result).toMatchObject({ gateId: "gate_sub", resolved: true, runId: "run_sub", taskId: "task_sub_root" });
    expect(calls[0]).toContain('"run":"run_sub"');
  });

  it("taskId を渡すと自分の job のゲートか点検し、無関係なら gate_task_mismatch で変更前に拒否する", async () => {
    // 認可の境界(review10 §3): gate-resolve は「Run ID と Gate ID を知る誰でも」解決できる CLI 構造。
    // 呼び出し側が「自分の job のゲート」と宣言したなら、その job に属さないゲートを叩かない。
    const { client, calls } = createFakeClient({
      gateList: {
        ok: true,
        result: {
          gates: [{ id: "gate_other", run_id: "run_sub", task_id: "task_of_other_job", question: "q", status: "pending" }],
        },
      },
      taskList: {
        ok: true,
        result: { tasks: [{ id: "task_cmd", run_id: "run_sub", parent_id: null, status: "dispatched" }] },
      },
    });
    const error = await resolveGate(client, {
      gateId: "gate_other",
      resolution: "approve",
      run: "run_sub",
      taskId: "task_cmd",
    }).catch((e) => e);
    expect(error).toBeInstanceOf(JobError);
    expect((error as JobError).code).toBe("gate_task_mismatch");
    expect((error as JobError).detail).toMatchObject({
      gateId: "gate_other",
      gateTaskId: "task_of_other_job",
      requestedTaskId: "task_cmd",
    });
    expect(calls.some((call) => call.startsWith("gateResolve:"))).toBe(false);
    expect(calls.some((call) => call.startsWith("runUse:"))).toBe(false);
  });

  it("taskId 自身とその部分木(task-create で分解した子)のゲートは解決できる", async () => {
    const family = {
      ok: true,
      result: {
        tasks: [
          { id: "task_cmd", run_id: "run_sub", parent_id: null, status: "dispatched" },
          { id: "task_child", run_id: "run_sub", parent_id: "task_cmd", status: "blocked" },
        ],
      },
    };
    const gateList = {
      ok: true,
      result: { gates: [{ id: "gate_child", run_id: "run_sub", task_id: "task_child", question: "q", status: "pending" }] },
    };

    const child = createFakeClient({ gateList, taskList: family });
    const result = await resolveGate(child.client, {
      gateId: "gate_child",
      resolution: "approve",
      run: "run_sub",
      taskId: "task_cmd",
    });
    expect(result).toMatchObject({ gateId: "gate_child", resolved: true, taskId: "task_child" });

    // 自分自身の task のゲートは task-list を読み足しせずに解決できる
    const own = createFakeClient({
      gateList: {
        ok: true,
        result: { gates: [{ id: "gate_own", run_id: "run_sub", task_id: "task_cmd", question: "q", status: "pending" }] },
      },
      taskList: family,
    });
    const ownResult = await resolveGate(own.client, {
      gateId: "gate_own",
      resolution: "approve",
      run: "run_sub",
      taskId: "task_cmd",
    });
    expect(ownResult).toMatchObject({ gateId: "gate_own", resolved: true });
    expect(own.calls.some((call) => call.startsWith("taskList:"))).toBe(false);
  });

  it("解決済みの gate には何もしない(冪等)", async () => {
    const { client, calls } = createFakeClient({
      gateList: {
        ok: true,
        result: { gates: [{ id: "gate_1", run_id: "run_x", task_id: "t", status: "resolved", resolution: "approve" }] },
      },
    });
    const result = await resolveGate(client, { gateId: "gate_1", resolution: "reject", run: "run_x" });
    expect(result["resolved"]).toBe(false);
    expect(result["status"]).toBe("resolved");
    expect((result["warnings"] as string[])[0]).toContain("resolved");
    expect(calls.some((call) => call.startsWith("gateResolve:"))).toBe(false);
  });

  it("consumer_fenced なら run-use でバインドを切り替えて 1 回再試行する", async () => {
    const { client, calls } = createFakeClient({ gateList: pendingGate });
    let attempts = 0;
    client.gateResolve = (async (input: JsonObject) => {
      attempts += 1;
      calls.push(`gateResolve:${JSON.stringify(input)}`);
      if (attempts === 1) {
        throw new OrcaCommandError(
          { code: "consumer_fenced", message: "This coordinator terminal is bound to run_other, not run_x." },
          { ok: false, args: ["orchestration", "gate-resolve"], exitCode: 1, stdout: "", stderr: "" },
        );
      }
      return { ok: true, result: { gate: { id: input["id"], status: "resolved", resolution: input["resolution"] } } };
    }) as unknown as typeof client.gateResolve;

    const result = await resolveGate(client, { gateId: "gate_333059a5ece6", resolution: "approve", run: "run_x" });
    expect(result["resolved"]).toBe(true);
    expect(calls.filter((call) => call.startsWith("gateResolve:")).length).toBe(2);
    expect(calls.some((call) => call === "runUse:run_x")).toBe(true);
  });
});

describe("getTaskResult(result)", () => {
  it("実ペイロード(terminal.tail)から出力し尾部をテキストに落とす", async () => {
    const { client, calls } = createFakeClient({
      taskList: {
        ok: true,
        result: {
          tasks: [
            {
              id: "task_3208dcf22c18",
              status: "completed",
              result: "OK",
              dispatch_id: "ctx_42e6925ec35f",
              completed_at: "2026-10-06 10:16:20",
            },
          ],
        },
      },
      dispatchShow: { ok: true, result: { dispatch: { id: "ctx_42e6925ec35f" } } },
      workerRead: {
        ok: true,
        result: {
          dispatchId: "ctx_42e6925ec35f",
          source: "terminal",
          terminal: {
            handle: "term_76d5cb08",
            status: "running",
            tail: ["› Reply with exactly OK.", "• OK", "  Worked for 8s • 19:16"],
            nextCursor: "2",
          },
          status: { worker: "unsupervised", terminal: "running", liveness: "live" },
          cursor: "owr1_xxx",
        },
      },
    });
    const view = await getTaskResult(client, { taskId: "task_3208dcf22c18" });

    expect(view).toMatchObject({
      taskId: "task_3208dcf22c18",
      state: "completed",
      result: "OK",
      finishedAt: "2026-10-06 10:16:20",
    });
    const outputs = view["outputs"] as JsonObject[];
    expect(outputs[0]).toMatchObject({
      dispatchId: "ctx_42e6925ec35f",
      source: "terminal",
      terminalStatus: "running",
      nextCursor: "2",
      cursor: "owr1_xxx",
    });
    expect(String(outputs[0]?.["text"])).toContain("• OK");
    expect(calls.some((call) => call.startsWith("workerRead:"))).toBe(true);
  });

  it("transcript があるときは transcript.tail を使い、長い出力は 4000 字で切る", async () => {
    const { client } = createFakeClient({
      taskList: {
        ok: true,
        result: { tasks: [{ id: "t1", status: "completed", dispatch_id: "d1" }] },
      },
      workerRead: {
        ok: true,
        result: {
          source: "transcript",
          transcript: { tail: Array.from({ length: 200 }, (_, i) => `line ${i}`) },
        },
      },
    });
    const view = await getTaskResult(client, { taskId: "t1" });
    const outputs = view["outputs"] as JsonObject[];
    const text = String(outputs[0]?.["text"] ?? "");
    expect(text).toContain("line 0");
    expect(text.length).toBeLessThanOrEqual(4001);
    expect(outputs[0]?.["terminalStatus"]).toBeNull();
  });

  it("worker-read 失敗は outputs に理由として記録し、応答は壊さない", async () => {
    const client = {
      taskList: async () => ({ ok: true, result: { tasks: [{ taskId: "t1", status: "failed" }] } }),
      dispatchShow: async () => ({ ok: true, result: { dispatch: { dispatchId: "d1" } } }),
      workerRead: async () => {
        throw new Error("worker_not_readable");
      },
    } as unknown as OrcaClient;

    const view = await getTaskResult(client, { taskId: "t1" });
    const outputs = view["outputs"] as JsonObject[];
    expect(String(outputs[0]?.["error"] ?? "")).toContain("worker_not_readable");
    expect(view["state"]).toBe("failed");
  });
});

describe("sendMessage(介入)", () => {
  it("subject と run を送って messageId を返す", async () => {
    const { client, calls } = createFakeClient();
    const result = await sendMessage(client, {
      subject: "方針変更",
      body: "実装は src/ のみに限定してください",
      run: "run_a781f51d4c91",
      taskId: "task_3208dcf22c18",
      type: "status",
    });
    expect(result).toMatchObject({
      ok: true,
      messageId: "msg_1",
      runId: "run_a781f51d4c91",
      type: "status",
      subject: "方針変更",
    });
    expect(calls[0]).toContain('"run":"run_a781f51d4c91"');
  });

  it("type=worker_done に outcome が無いと JobError(outcome_required)", async () => {
    const { client } = createFakeClient();
    await expect(
      sendMessage(client, { subject: "done", type: "worker_done" }),
    ).rejects.toThrowError(JobError);
  });

  it("worker_done + outcome は通る", async () => {
    const { client } = createFakeClient();
    const result = await sendMessage(client, {
      subject: "done",
      type: "worker_done",
      outcome: "succeeded",
      dispatchId: "ctx_1",
    });
    expect(result["type"]).toBe("worker_done");
  });

  it("outcome を client.send まで届ける(schema を通っても CLI に届かないバグの回帰防止)", async () => {
    const { client, calls } = createFakeClient();
    const result = await sendMessage(client, {
      subject: "done",
      type: "worker_done",
      outcome: "succeeded",
      taskId: "task_3208dcf22c18",
      dispatchId: "ctx_1",
      run: "run_a781f51d4c91",
    });
    const sendCall = calls.find((call) => call.startsWith("send:"));
    expect(sendCall).toBeDefined();
    expect(sendCall).toContain('"outcome":"succeeded"');
    expect(result["outcome"]).toBe("succeeded");
  });

  it("worker_done に dispatchId が無いのは JobError(dispatch_id_required / CLI 要求を先に伝える)", async () => {
    const { client, calls } = createFakeClient();
    const error = await sendMessage(client, {
      subject: "done",
      type: "worker_done",
      outcome: "succeeded",
      taskId: "task_3208dcf22c18",
    }).catch((e) => e);
    expect(error).toBeInstanceOf(JobError);
    expect((error as JobError).code).toBe("dispatch_id_required");
    expect(calls.some((call) => call.startsWith("send:"))).toBe(false);
  });

  it("worker_done 以外に outcome を付けるのは JobError(outcome_not_allowed)", async () => {
    const { client, calls } = createFakeClient();
    const error = await sendMessage(client, {
      subject: "status",
      type: "status",
      outcome: "succeeded",
    }).catch((e) => e);
    expect(error).toBeInstanceOf(JobError);
    expect((error as JobError).code).toBe("outcome_not_allowed");
    expect(calls.some((call) => call.startsWith("send:"))).toBe(false);
  });
});

describe("cancelTask(介入)", () => {
  const runningTaskList = {
    ok: true,
    result: {
      tasks: [
        {
          id: "task_3208dcf22c18",
          run_id: "run_a781f51d4c91",
          status: "dispatched",
          dispatch_id: "ctx_42e6925ec35f",
        },
      ],
    },
  };

  it("worker-stop してから task を failed/cancelled にする(CLI の手順)", async () => {
    const { client, calls } = createFakeClient({ taskList: runningTaskList });
    const result = await cancelTask(client, { taskId: "task_3208dcf22c18", reason: "方針変更" });

    expect(result).toMatchObject({
      taskId: "task_3208dcf22c18",
      state: "cancelled",
      cancelled: true,
      runId: "run_a781f51d4c91",
      mode: "stop",
      reason: "方針変更",
    });
    expect((result["workers"] as JsonObject[])[0]).toMatchObject({
      dispatchId: "ctx_42e6925ec35f",
      action: "stop",
      resultState: "stopped",
    });
    // 順序: 読む → fence する → task を更新する
    const stopIndex = calls.findIndex((call) => call.startsWith("workerStop:"));
    const updateIndex = calls.findIndex((call) => call.startsWith("taskUpdate:"));
    expect(stopIndex).toBeGreaterThan(-1);
    expect(updateIndex).toBeGreaterThan(stopIndex);
    expect(calls[updateIndex]).toContain('"status":"failed"');
    expect(calls[updateIndex]).toContain("cancelled: 方針変更");
  });

  it("fence の直前に自分で完了したタスクは cancelled で上書きしない(2026-11-08 E2E 実測)", async () => {
    const { client, calls } = createFakeClient({ taskList: runningTaskList });
    const original = client.taskList;
    let reads = 0;
    // fence(worker-stop)より後の読み直しでは completed(worker_done が先に受理された)
    client.taskList = (async (input: JsonObject) => {
      reads += 1;
      if (calls.some((call) => call.startsWith("workerStop:"))) {
        return {
          ok: true,
          result: { tasks: [{ id: "task_3208dcf22c18", run_id: "run_a781f51d4c91", status: "completed", result: "done" }] },
        };
      }
      return original(input);
    }) as typeof client.taskList;
    const result = await cancelTask(client, { taskId: "task_3208dcf22c18" });
    expect(reads).toBeGreaterThan(1);
    expect(result).toMatchObject({ state: "completed", cancelled: false, settledBeforeCancel: true });
    expect(calls.some((call) => call.startsWith("taskUpdate:"))).toBe(false);
    expect((result["warnings"] as string[]).join("|")).toContain("cancelled で上書きしていません");
  });

  it("mode: abandon では worker-abandon を使う", async () => {
    const { client, calls } = createFakeClient({ taskList: runningTaskList });
    await cancelTask(client, { taskId: "task_3208dcf22c18", mode: "abandon" });
    expect(calls.some((call) => call.startsWith("workerAbandon:"))).toBe(true);
    expect(calls.some((call) => call.startsWith("workerStop:"))).toBe(false);
  });

  it("完了済みタスクでは何も変更しない(冪等)", async () => {
    const { client, calls } = createFakeClient({
      taskList: { ok: true, result: { tasks: [{ id: "t1", status: "completed" }] } },
    });
    const result = await cancelTask(client, { taskId: "t1" });
    expect(result["cancelled"]).toBe(false);
    expect(result["state"]).toBe("completed");
    expect(calls.some((call) => call.startsWith("workerStop:"))).toBe(false);
    expect(calls.some((call) => call.startsWith("taskUpdate:"))).toBe(false);
  });

  it("Commander(root)の worker-stop 失敗は cancel 成功にしない(cancel_incomplete / task 未更新)", async () => {
    const client = {
      taskList: async () => runningTaskList,
      dispatchShow: async () => ({ ok: true, result: { dispatch: { id: "ctx_42e6925ec35f" } } }),
      // cancel の探索前提(worker-list / run-list)は揃えた上で fence 失敗を再現する
      workerList: async () => ({
        ok: true,
        result: {
          workers: [
            {
              dispatchId: "ctx_42e6925ec35f",
              taskId: "task_3208dcf22c18",
              workerState: "in_progress",
              agentTerminalHandle: "term_cmd",
            },
          ],
        },
      }),
      runList: async () => ({ ok: true, result: { runs: [] } }),
      workerStop: async () => {
        throw new Error("release_unknown");
      },
      taskUpdate: async () => ({ ok: true, result: {} }),
    } as unknown as OrcaClient;

    const error = await cancelTask(client, { taskId: "task_3208dcf22c18" }).catch((e) => e);
    expect(error).toBeInstanceOf(JobError);
    expect((error as JobError).code).toBe("cancel_incomplete");
    const detail = (error as JobError).detail as JsonObject;
    expect(detail["state"]).toBe("partial");
    expect(detail["cancelled"]).toBe(false);
    expect(detail["fullyStopped"]).toBe(false);
    expect(detail["failedDispatches"]).toEqual(["ctx_42e6925ec35f"]);
    // 実プロセスが止まった保証が無いまま task だけ failed にしていない
    expect(detail["cancelledTasks"]).toEqual([]);
  });

  it("worker-stop が stop_unknown を返したら停止成功に数えない(cancel_incomplete / fullyStopped: false)", async () => {
    // 実測 2026-10-14: worker-stop は stop_unknown / processAction: none を返し得る。
    // dispatch は active のままなので task-update は task_not_startable で落ち、
    // 「fence 成功 + fullyStopped: true」は誤報になる。
    const client = {
      taskList: async () => runningTaskList,
      dispatchShow: async () => ({ ok: true, result: { dispatch: { id: "ctx_42e6925ec35f" } } }),
      workerList: async () => ({
        ok: true,
        result: {
          workers: [
            {
              dispatchId: "ctx_42e6925ec35f",
              taskId: "task_3208dcf22c18",
              workerState: "in_progress",
              agentTerminalHandle: "term_cmd",
            },
          ],
        },
      }),
      runList: async () => ({ ok: true, result: { runs: [] } }),
      workerStop: async () => ({ ok: true, result: { state: "stop_unknown", processAction: "none" } }),
      taskUpdate: async () => ({ ok: true, result: {} }),
    } as unknown as OrcaClient;

    const error = await cancelTask(client, { taskId: "task_3208dcf22c18" }).catch((e) => e);
    expect(error).toBeInstanceOf(JobError);
    expect((error as JobError).code).toBe("cancel_incomplete");
    const detail = (error as JobError).detail as JsonObject;
    expect(detail["fullyStopped"]).toBe(false);
    expect(detail["failedDispatches"]).toEqual(["ctx_42e6925ec35f"]);
    expect(detail["cancelledTasks"]).toEqual([]);
    // 停止を確定できないことを warning に出す
    expect(JSON.stringify(detail)).toContain("ctx_42e6925ec35f");
  });

  it("子タスクの worker-stop 失敗は warnings に記録し、cancel は進める(fullyStopped: false)", async () => {
    const family = {
      ok: true,
      result: {
        tasks: [
          { id: "task_cmd", run_id: "run_x", parent_id: null, status: "dispatched", dispatch_id: "disp_cmd" },
          { id: "task_be", run_id: "run_x", parent_id: "task_cmd", status: "dispatched", dispatch_id: "disp_be" },
        ],
      },
    };
    const { client, calls } = createFakeClient({ taskList: family });
    client.workerStop = (async (dispatch: string) => {
      calls.push(`workerStop:${dispatch}`);
      if (dispatch === "disp_be") {
        throw new Error("release_unknown");
      }
      return { ok: true, result: { state: "stopped" } };
    }) as unknown as typeof client.workerStop;

    const result = await cancelTask(client, { taskId: "task_cmd", reason: "方針変更" });
    expect(result["cancelled"]).toBe(true);
    expect(result["fullyStopped"]).toBe(false);
    expect((result["warnings"] as string[]).join("|")).toContain("disp_be");
    // 子も Commander も task 側は cancelled に確定している
    expect((result["tasks"] as JsonObject[]).map((row) => row["state"])).toEqual(["cancelled", "cancelled"]);
  });

  it("task 行の id を dispatch id と取り違えない(worker-abandon を空打ちしない)", async () => {
    const { client, calls } = createFakeClient({
      taskList: { ok: true, result: { tasks: [{ id: "task_695cee4c872d", status: "dispatched", run_id: "run_x" }] } },
      dispatchShow: { ok: true, result: { dispatch: null } },
    });
    const result = await cancelTask(client, { taskId: "task_695cee4c872d" });
    expect(calls.some((call) => call.includes("task_695cee4c872d") && call.startsWith("workerStop:"))).toBe(
      false,
    );
    expect(result["workers"]).toEqual([]);
    expect(result["cancelled"]).toBe(true);
  });

  it("consumer_fenced なら run-use でバインドを切り替えて 1 回再試行する", async () => {
    const { client, calls } = createFakeClient({ taskList: runningTaskList });
    let attempts = 0;
    client.taskUpdate = (async (input: JsonObject) => {
      attempts += 1;
      calls.push(`taskUpdate:${JSON.stringify(input)}`);
      if (attempts === 1) {
        throw new OrcaCommandError(
          {
            code: "consumer_fenced",
            message: "This coordinator terminal is bound to run_other, not run_a781f51d4c91.",
          },
          { ok: false, args: ["orchestration", "task-update"], exitCode: 1, stdout: "", stderr: "" },
        );
      }
      return { ok: true, result: {} };
    }) as unknown as typeof client.taskUpdate;

    const result = await cancelTask(client, { taskId: "task_3208dcf22c18" });
    expect(result["cancelled"]).toBe(true);
    expect(calls.filter((call) => call.startsWith("taskUpdate:")).length).toBe(2);
    expect(calls.some((call) => call === "runUse:run_a781f51d4c91")).toBe(true);
  });

  it("再試行も失敗したら JobError(cancel_incomplete) に fence 済みの worker を載せる", async () => {
    const client = {
      taskList: async () => runningTaskList,
      dispatchShow: async () => ({ ok: true, result: { dispatch: { id: "ctx_1" } } }),
      workerList: async () => ({
        ok: true,
        result: {
          workers: [
            { dispatchId: "ctx_1", taskId: "task_3208dcf22c18", workerState: "in_progress", agentTerminalHandle: "term_cmd" },
          ],
        },
      }),
      runList: async () => ({ ok: true, result: { runs: [] } }),
      workerStop: async () => ({ ok: true, result: { state: "stopped" } }),
      taskUpdate: async () => {
        throw new OrcaCommandError(
          { code: "consumer_fenced", message: "This coordinator terminal is bound to run_x, not run_a781f51d4c91." },
          { ok: false, args: ["orchestration", "task-update"], exitCode: 1, stdout: "", stderr: "" },
        );
      },
      runUse: async () => ({ ok: true, result: {} }),
    } as unknown as OrcaClient;

    const error = await cancelTask(client, { taskId: "task_3208dcf22c18" }).catch((e) => e);
    expect(error).toBeInstanceOf(JobError);
    expect((error as JobError).code).toBe("cancel_incomplete");
    expect(JSON.stringify((error as JobError).detail)).toContain("ctx_1");
  });

  it("未知の taskId は JobError(task_not_found)", async () => {
    const { client } = createFakeClient();
    await expect(cancelTask(client, { taskId: "nope" })).rejects.toThrowError(JobError);
  });
});

describe("collectDescendants(子孫を子から順)", () => {
  const payload = {
    ok: true,
    result: {
      tasks: [
        { id: "root", parent_id: null },
        { id: "a", parent_id: "root" },
        { id: "a1", parent_id: "a" },
        { id: "b", parent_id: "root" },
        { id: "unrelated", parent_id: "other" },
      ],
    },
  };

  it("post-order(子を先に、親を後に)で返し、無関係なタスクは含まない", () => {
    expect(collectDescendants(payload, "root").map((task) => task["id"])).toEqual(["a1", "a", "b", "root"]);
    expect(collectDescendants(payload, "b").map((task) => task["id"])).toEqual(["b"]);
    expect(collectDescendants(payload, "missing")).toEqual([]);
  });

  it("parent の循環に陥っても停止する", () => {
    const cyclic = {
      ok: true,
      result: {
        tasks: [
          { id: "x", parent_id: "y" },
          { id: "y", parent_id: "x" },
        ],
      },
    };
    expect(collectDescendants(cyclic, "x").map((task) => task["id"])).toEqual(["y", "x"]);
  });
});

describe("cancelTask(cascade / 子孫への子から順)", () => {
  const familyTaskList = {
    ok: true,
    result: {
      tasks: [
        { id: "task_cmd", run_id: "run_x", parent_id: null, status: "dispatched", dispatch_id: "disp_cmd" },
        { id: "task_be", run_id: "run_x", parent_id: "task_cmd", status: "dispatched", dispatch_id: "disp_be" },
        { id: "task_deep", run_id: "run_x", parent_id: "task_be", status: "dispatched", dispatch_id: "disp_deep" },
        { id: "task_ts", run_id: "run_x", parent_id: "task_cmd", status: "completed", dispatch_id: "disp_ts" },
        { id: "task_other", run_id: "run_x", parent_id: "task_unrelated", status: "dispatched", dispatch_id: "disp_other" },
      ],
    },
  };
  const dispatchesByTask: Record<string, string> = {
    task_cmd: "disp_cmd",
    task_be: "disp_be",
    task_deep: "disp_deep",
    task_ts: "disp_ts",
  };

  function createFamilyClient() {
    const { client, calls } = createFakeClient({ taskList: familyTaskList });
    client.dispatchShow = (async (task: string) => ({
      ok: true,
      result: { dispatch: dispatchesByTask[task] !== undefined ? { id: dispatchesByTask[task] } : null },
    })) as unknown as typeof client.dispatchShow;
    return { client, calls };
  }

  it("Commander だけでなく子孫 worker を子から順に止め、子孫 task を cancelled にする", async () => {
    const { client, calls } = createFamilyClient();
    const result = await cancelTask(client, { taskId: "task_cmd", reason: "方針変更" });

    expect(result).toMatchObject({
      taskId: "task_cmd",
      state: "cancelled",
      cancelled: true,
      cascade: true,
      taskCount: 3,
    });

    const updates = calls.filter((call) => call.startsWith("taskUpdate:"));
    expect(updates.map((call) => call.match(/"id":"([^"]+)"/)?.[1])).toEqual(["task_deep", "task_be", "task_cmd"]);

    const stops = calls.filter((call) => call.startsWith("workerStop:"));
    expect(stops.map((call) => call.slice("workerStop:".length))).toEqual(["disp_deep", "disp_be", "disp_cmd"]);

    // 完了済みの子と無関係なタスクは触らない
    expect(stops).not.toContain("disp_ts");
    expect(updates.join("|")).not.toContain("task_other");

    // 誰を止めたか分かるように worker 行へ taskId を添える
    expect((result["workers"] as JsonObject[]).map((worker) => worker["taskId"])).toEqual([
      "task_deep",
      "task_be",
      "task_cmd",
    ]);
  });

  it("cascade: false は対象タスクだけ止める", async () => {
    const { client, calls } = createFamilyClient();
    const result = await cancelTask(client, { taskId: "task_cmd", cascade: false });
    expect(result["cascade"]).toBe(false);
    expect(result["taskCount"]).toBe(1);
    expect(calls.filter((call) => call.startsWith("taskUpdate:")).length).toBe(1);
    expect(calls.filter((call) => call.startsWith("workerStop:")).map((call) => call.slice("workerStop:".length))).toEqual([
      "disp_cmd",
    ]);
  });

  it("子タスクの確定失敗は warnings に留め、Commander の確定は進める", async () => {
    const { client, calls } = createFamilyClient();
    client.taskUpdate = (async (input: JsonObject) => {
      calls.push(`taskUpdate:${JSON.stringify(input)}`);
      if (input["id"] === "task_be") {
        throw new Error("task_not_found");
      }
      return { ok: true, result: {} };
    }) as unknown as typeof client.taskUpdate;

    const result = await cancelTask(client, { taskId: "task_cmd" });
    expect(result["cancelled"]).toBe(true);
    expect((result["warnings"] as string[]).join("|")).toContain("task_be");
    expect((result["tasks"] as JsonObject[]).map((row) => row["state"])).toEqual([
      "cancelled",
      "incomplete",
      "cancelled",
    ]);
  });

  it("1 タスクに dispatch が 4 件あれば**mutation 前に**拒否し、子も止めていない(silent slice 廃止)", async () => {
    const family = {
      ok: true,
      result: {
        tasks: [
          { id: "task_cmd", run_id: "run_x", parent_id: null, status: "dispatched" },
          { id: "task_be", run_id: "run_x", parent_id: "task_cmd", status: "dispatched" },
        ],
      },
    };
    const dispatchesByTask: Record<string, string[]> = {
      task_be: ["disp_be"],
      task_cmd: ["disp_1", "disp_2", "disp_3", "disp_4"],
    };
    const { client, calls } = createFakeClient({ taskList: family });
    client.dispatchShow = (async (task: string) => ({
      ok: true,
      result: { dispatches: (dispatchesByTask[task] ?? []).map((id) => ({ id })) },
    })) as unknown as typeof client.dispatchShow;

    const error = await cancelTask(client, { taskId: "task_cmd" }).catch((e) => e);
    expect(error).toBeInstanceOf(JobError);
    expect((error as JobError).code).toBe("cancel_dispatch_scope_too_large");
    expect((error as JobError).detail).toMatchObject({
      taskId: "task_cmd",
      dispatchCount: 4,
      maxDispatchesPerTask: 3,
    });

    // 部分 cancel をしない: 子を止めた後に見つけても遅い = preflight で全 target を点検する
    expect(calls.some((call) => call.startsWith("workerStop:"))).toBe(false);
    expect(calls.some((call) => call.startsWith("taskUpdate:"))).toBe(false);
  });

  it("子孫が上限を超えたら**何も変更する前に** JobError(cancel_scope_too_large)", async () => {
    const many = {
      ok: true,
      result: {
        tasks: [
          { id: "root", parent_id: null, status: "dispatched", run_id: "run_x" },
          ...Array.from({ length: 20 }, (_, index) => ({
            id: `child_${index}`,
            parent_id: "root",
            status: "dispatched" as const,
            run_id: "run_x",
          })),
        ],
      },
    };
    const { client, calls } = createFakeClient({ taskList: many });
    const error = await cancelTask(client, { taskId: "root" }).catch((e) => e);

    expect(error).toBeInstanceOf(JobError);
    expect((error as JobError).code).toBe("cancel_scope_too_large");
    expect((error as JobError).detail).toMatchObject({ taskCount: 21, maxCascadeTasks: 12 });

    // 部分 cancel をしない: fence も task-update も 0 件(root 含む全員が生きたまま)
    expect(calls.some((call) => call.startsWith("workerStop:"))).toBe(false);
    expect(calls.some((call) => call.startsWith("taskUpdate:"))).toBe(false);

    // 逃げ道: cascade: false なら対象だけ止められる
    const partial = await cancelTask(client, { taskId: "root", cascade: false });
    expect(partial["cancelled"]).toBe(true);
    expect(partial["taskCount"]).toBe(1);
  });

  it("上限ちょうど(12 件)は通り、post-order の末尾として root も必ず止まる", async () => {
    const exactly = {
      ok: true,
      result: {
        tasks: [
          { id: "root", parent_id: null, status: "dispatched", run_id: "run_x" },
          ...Array.from({ length: 11 }, (_, index) => ({
            id: `child_${index}`,
            parent_id: "root",
            status: "dispatched" as const,
            run_id: "run_x",
          })),
        ],
      },
    };
    const { client, calls } = createFakeClient({ taskList: exactly });
    const result = await cancelTask(client, { taskId: "root" });

    expect(result["taskCount"]).toBe(12);
    const updates = calls.filter((call) => call.startsWith("taskUpdate:"));
    expect(updates.length).toBe(12);
    // 最後(root)がキャンセル対象に入っていること = cancelled: true が正直
    expect(updates[updates.length - 1]).toContain('"id":"root"');
  });
});

describe("runMutation(直列化)", () => {
  it("変更系を直列化し、run-use とその再試行の間に他リクエストを挟まない", async () => {
    const calls: string[] = [];
    const makeClient = (runId: string) => {
      let attempts = 0;
      const push = (line: string) => calls.push(`${runId}|${line}`);
      return {
        taskList: async () => ({
          ok: true,
          result: { tasks: [{ id: `task_${runId}`, run_id: runId, status: "dispatched" }] },
        }),
        dispatchShow: async () => ({ ok: true, result: { dispatch: null } }),
        workerList: async () => ({ ok: true, result: { workers: [] } }),
        runList: async () => ({ ok: true, result: { runs: [] } }),
        taskUpdate: async (input: JsonObject) => {
          attempts += 1;
          push(`taskUpdate:${JSON.stringify(input)}`);
          if (attempts === 1) {
            throw new OrcaCommandError(
              { code: "consumer_fenced", message: `This coordinator terminal is bound to run_other, not ${runId}.` },
              { ok: false, args: ["orchestration", "task-update"], exitCode: 1, stdout: "", stderr: "" },
            );
          }
          return { ok: true, result: {} };
        },
        runUse: async (id: string) => {
          push(`runUse:${id}`);
          return { ok: true, result: {} };
        },
      } as unknown as OrcaClient;
    };

    await Promise.all([
      cancelTask(makeClient("run_a"), { taskId: "task_run_a" }),
      cancelTask(makeClient("run_b"), { taskId: "task_run_b" }),
    ]);

    const runUses = calls.filter((call) => call.includes("runUse:"));
    const updates = calls.filter((call) => call.includes("taskUpdate:"));
    expect(runUses.length).toBe(2);
    expect(updates.length).toBe(4);

    // run-use の直後は必ず同じリクエストの再試行(binding が他リクエストに書き換わらない)
    for (let index = 0; index < calls.length; index += 1) {
      const call = calls[index] ?? "";
      if (!call.includes("runUse:")) {
        continue;
      }
      const owner = call.split("|")[0];
      expect(calls[index + 1] ?? "").toMatch(new RegExp(`^${owner}\\|taskUpdate:`));
    }
  });

  it("バインドが空のターミナル(run_required)でも run-use でバインドして 1 回再試行する", async () => {
    const calls: string[] = [];
    let attempts = 0;
    const client = {
      gateList: async () => ({
        ok: true,
        result: { gates: [{ id: "gate_1", run_id: "run_gate", task_id: "task_child", status: "pending" }] },
      }),
      gateResolve: async (input: JsonObject) => {
        attempts += 1;
        calls.push(`gateResolve:${JSON.stringify(input)}`);
        if (attempts === 1) {
          throw new OrcaCommandError(
            { code: "run_required", message: "No Run is bound. Use orchestration run-create or run-use first." },
            { ok: false, args: ["orchestration", "gate-resolve"], exitCode: 1, stdout: "", stderr: "" },
          );
        }
        return { ok: true, result: {} };
      },
      runUse: async (id: string) => {
        calls.push(`runUse:${id}`);
        return { ok: true, result: {} };
      },
    } as unknown as OrcaClient;

    const result = await resolveGate(client, { gateId: "gate_1", resolution: "approve", run: "run_gate" });
    expect(result["resolved"]).toBe(true);
    expect(calls).toEqual([
      'gateResolve:{"id":"gate_1","resolution":"approve"}',
      "runUse:run_gate",
      'gateResolve:{"id":"gate_1","resolution":"approve"}',
    ]);
  });
});

describe("getTaskResult(result) — 子タスクの集約", () => {
  const family = {
    ok: true,
    result: {
      tasks: [
        { id: "task_cmd", run_id: "run_x", parent_id: null, status: "completed", result: "commander summary", dispatch_id: "disp_cmd" },
        { id: "task_be", run_id: "run_x", parent_id: "task_cmd", status: "completed", result: "backend done", dispatch_id: "disp_be" },
        { id: "task_ts", run_id: "run_x", parent_id: "task_cmd", status: "completed", result: "tests green", dispatch_id: "disp_ts" },
      ],
    },
  };
  const outputsByDispatch: Record<string, string> = {
    disp_cmd: "commander output",
    disp_be: "backend output",
    disp_ts: "tests output",
  };

  function createFamilyClient() {
    const { client, calls } = createFakeClient({
      taskList: family,
      workerRead: { ok: true, result: { text: "unused", source: "transcript" } },
    });
    client.workerRead = (async (input: JsonObject) => {
      const dispatch = String(input["dispatch"]);
      calls.push(`workerRead:${dispatch}`);
      return { ok: true, result: { text: outputsByDispatch[dispatch] ?? "none", source: "transcript" } };
    }) as unknown as typeof client.workerRead;
    return { client, calls };
  }

  it("既定は Commander だけ(children は空)", async () => {
    const { client } = createFamilyClient();
    const result = await getTaskResult(client, { taskId: "task_cmd" });
    expect(result["includeChildren"]).toBe(false);
    expect(result["children"]).toEqual([]);
    expect((result["outputs"] as JsonObject[]).map((row) => row["dispatchId"])).toEqual(["disp_cmd"]);
  });

  it("includeChildren: true は子タスクの result と出力を集約する(行の dispatch_id を使い dispatch-show を足しにいかない)", async () => {
    const { client, calls } = createFamilyClient();
    const result = await getTaskResult(client, { taskId: "task_cmd", includeChildren: true });

    const children = result["children"] as JsonObject[];
    expect(children.map((child) => child["taskId"])).toEqual(["task_be", "task_ts"]);
    expect(children[0]).toMatchObject({
      taskId: "task_be",
      state: "completed",
      result: "backend done",
      resultPreview: "backend done",
    });
    expect((children[0]?.["outputs"] as JsonObject[])[0]).toMatchObject({
      dispatchId: "disp_be",
      text: "backend output",
    });
    // 子行に dispatch_id があるので子タスクの dispatch-show は足しに行かない。Commander 分は
    // dispatchIdsOf 1 回 + 完了 task の handle 補完(assignee 消失の 2026-10-22 実測)1 回
    expect(calls.filter((call) => call.startsWith("dispatchShow:")).length).toBe(2);
    expect(result["childrenTruncated"]).toBe(false);
  });

  it("子が多すぎたら childrenTruncated で伝える", async () => {
    const many = {
      ok: true,
      result: {
        tasks: [
          { id: "root", parent_id: null, status: "completed", dispatch_id: "disp_root" },
          ...Array.from({ length: 15 }, (_, index) => ({
            id: `child_${index}`,
            parent_id: "root",
            status: "completed" as const,
            dispatch_id: `disp_${index}`,
          })),
        ],
      },
    };
    const { client } = createFakeClient({ taskList: many });
    const result = await getTaskResult(client, { taskId: "root", includeChildren: true });
    expect((result["children"] as JsonObject[]).length).toBe(10);
    expect(result["childrenTruncated"]).toBe(true);
  });
});

describe("getTaskStatus(poll) — children の打ち切り表示", () => {
  it("childCount は実件数、returnedChildCount と childrenTruncated で打ち切りを伝える", async () => {
    const { client } = createFakeClient({
      taskList: {
        ok: true,
        result: {
          tasks: [
            { id: "task_cmd", status: "dispatched" },
            ...Array.from({ length: 25 }, (_, index) => ({
              id: `child_${index}`,
              parent_id: "task_cmd",
              status: "ready" as const,
            })),
          ],
        },
      },
    });
    const view = await getTaskStatus(client, { taskId: "task_cmd" });
    expect(view["childCount"]).toBe(25);
    expect(view["returnedChildCount"]).toBe(20);
    expect(view["childrenTruncated"]).toBe(true);
    expect((view["children"] as JsonObject[]).length).toBe(20);
  });
});

describe("extractBoundRun", () => {
  it("fence メッセージからバインド中の Run ID を拾う", () => {
    expect(
      extractBoundRun("This coordinator terminal is bound to run_2fd476f310f3, not run_a781f51d4c91."),
    ).toBe("run_2fd476f310f3");
    expect(extractBoundRun("no run here")).toBeUndefined();
  });
});

describe("commanderSpec — runId 注入とプレースホルダ漏れ", () => {
  it("{{runId}} の全箇所を埋め、leaked を返さない(実測で sub-run 逸脱の温床になった文言)", () => {
    const { spec, leaked } = commanderSpec({ spec: "goal text", repo: "id:repo1" }, "run_abc");
    expect(leaked).toEqual([]);
    expect(spec).not.toContain("{{");
    expect((spec.match(/run_abc/g) ?? []).length).toBeGreaterThanOrEqual(4);
    expect(spec).toContain("goal text");
    expect(spec).toContain("id:repo1");
  });

  it("既定の repo / constraints 文言が入る", () => {
    const { spec } = commanderSpec({ spec: "goal" }, "run_abc");
    expect(spec).toContain("the current repository");
    expect(spec).toContain("- Preserve existing APIs and project conventions.");
  });

  it("制約の箇条書きが Constraints 欄に入る", () => {
    const { spec } = commanderSpec({ spec: "goal", constraints: ["マージしない"] }, "run_abc");
    expect(spec).toContain("- マージしない");
  });
});

describe("matchSubRuns — coordinator_handle 照合", () => {
  const runs: JsonObject[] = [
    { id: "run_sub", objective: "sub", coordinator_handle: "term_cmd", created_at: "2026-10-13T06:53:49Z" },
    { id: "run_caller", objective: "caller", coordinator_handle: "term_cmd", created_at: "2026-10-13T06:50:52Z" },
    { id: "run_orphan", objective: "orphan", coordinator_handle: null, created_at: "2026-10-13T06:54:00Z" },
    { id: "run_other", objective: "other", coordinator_handle: "term_someone_else", created_at: "2026-10-13T06:54:00Z" },
    { id: "run_ancient", objective: "ancient", coordinator_handle: "term_cmd", created_at: "2026-01-01T00:00:00Z" },
  ];

  it("handle 一致の sub-run だけ拾い、呼び出し元 Run 自身 / handle 無し / 他人の Run を除外する", () => {
    const matched = matchSubRuns(runs, {
      callerRunId: "run_caller",
      handles: ["term_cmd"],
      taskCreatedAt: "2026-10-13 06:50:52",
    });
    expect(matched.map((run) => run["runId"])).toEqual(["run_sub"]);
    expect(matched[0]).toMatchObject({ objective: "sub", coordinatorHandle: "term_cmd" });
  });

  it("handle が無いと 1 件も拾わない(照合キーが無い)", () => {
    expect(matchSubRuns(runs, { callerRunId: null, handles: [] })).toEqual([]);
  });

  it("対象タスクより 24 分以上前に作られた Run は除外する(terminal 再利用の誤マッチ対策)", () => {
    const matched = matchSubRuns(runs, {
      callerRunId: "run_caller",
      handles: ["term_cmd", "term_none"],
      taskCreatedAt: "2026-10-13 06:50:52",
    });
    expect(matched.map((run) => run["runId"])).not.toContain("run_ancient");
  });

  it("照合できる Run は MAX_SUB_RUNS 件で打ち切る", () => {
    const many = Array.from({ length: 8 }, (_, index) => ({
      id: `run_sub_${index}`,
      coordinator_handle: "term_cmd",
      created_at: "2026-10-13T06:53:49Z",
    }));
    expect(matchSubRuns(many, { callerRunId: null, handles: ["term_cmd"] })).toHaveLength(MAX_SUB_RUNS);
  });
});

describe("selectSubRunRoots — sub-run 内の root 特定", () => {
  // 実測: Commander は sub-run 内で新しい root を作り、子 6 件はその root を指す
  // (呼び出し元 Run の Commander task を指す parent_id は使われない)
  const tasks: JsonObject[] = [
    { id: "task_root", parent_id: null, created_by_terminal_handle: "term_cmd" },
    { id: "task_child", parent_id: "task_root", created_by_terminal_handle: "term_cmd" },
    { id: "task_orphan", parent_id: "task_gone", created_by_terminal_handle: "term_cmd" },
    { id: "task_foreign", parent_id: null, created_by_terminal_handle: "term_other" },
  ];

  it("sub-run 内に親を持たない行 + Commander の handle が作った行だけを root にする", () => {
    expect(selectSubRunRoots(tasks, ["term_cmd"]).map((row) => row["id"])).toEqual(["task_root", "task_orphan"]);
  });

  it("handle が一致しない行は root にしない", () => {
    expect(selectSubRunRoots(tasks, ["term_nobody"])).toEqual([]);
  });
});

describe("extractRuns / toRunRow", () => {
  it("run-list の result.runs[] と run-show の result.run 両方から取り出す", () => {
    expect(
      extractRuns({ ok: true, result: { runs: [{ id: "run_a" }, { id: "run_b" }] } }).map((run) => run["id"]),
    ).toEqual(["run_a", "run_b"]);
    expect(extractRuns({ ok: true, result: { run: { id: "run_one" } } })).toHaveLength(1);
    expect(extractRuns({ ok: true })).toEqual([]);
  });

  it("キー名の揺れを吸収して正規化する", () => {
    expect(
      toRunRow({ runId: "run_a", objective: "goal", coordinatorHandle: "term_x", created_at: "2026-10-13T06:53:49Z" }),
    ).toMatchObject({ runId: "run_a", objective: "goal", coordinatorHandle: "term_x", createdAt: "2026-10-13T06:53:49Z" });
    expect(toRunRow({}).coordinatorHandle).toBeNull();
  });
});

/** sub-run を持つ family の fake client(実測ペイロードの形に寄せる)。 */
function createSubRunClient(
  options: {
    runs?: JsonObject[];
    /** task-list の caller Run 行の上書き(完了 task の assignee_handle 消失などを実測どおりに再現)。 */
    callerTasks?: JsonObject[];
    /** dispatch-show の dispatch レコードに assignee_handle を足す(完了後も残る実測)。 */
    dispatchAssignee?: Record<string, string>;
  } = {},
) {
  const calls: string[] = [];
  // workerStop を叩いた dispatch は「stopped」に変わる(停止後の読み直しを実データにするため)
  const stoppedDispatches = new Set<string>();
  const callerTasks: JsonObject[] =
    options.callerTasks ??
    [
      {
        id: "task_cmd",
        run_id: "run_caller",
        parent_id: null,
        status: "dispatched",
        assignee_handle: "term_cmd",
        created_at: "2026-10-13 06:50:52",
      },
    ];
  const subTasks: JsonObject[] = [
    {
      id: "task_sub_root",
      run_id: "run_sub",
      parent_id: null,
      created_by_terminal_handle: "term_cmd",
      // 実測で一致した来歴(terminal list の tabId:leafId / ptyId:incarnationId)
      created_by_pane_key: "tab_1:leaf_1",
      created_by_process_incarnation: "pty_1:inc_1",
      status: "blocked",
      result: "blocked: 承認ゲート待ち",
      created_at: "2026-10-13 06:55:24",
    },
    {
      id: "task_sub_a",
      run_id: "run_sub",
      parent_id: "task_sub_root",
      created_by_terminal_handle: "term_cmd",
      status: "completed",
      result: "core.md 完成",
    },
    {
      id: "task_sub_b",
      run_id: "run_sub",
      parent_id: "task_sub_root",
      created_by_terminal_handle: "term_cmd",
      status: "dispatched",
    },
  ];
  const dispatchesByTask: Record<string, string> = {
    task_cmd: "disp_cmd",
    task_sub_root: "disp_root",
    task_sub_a: "disp_a",
    task_sub_b: "disp_b",
  };
  const client = {
    taskList: async (input: JsonObject) => {
      const run = input["run"];
      calls.push(`taskList:${run ?? "bind"}`);
      return { ok: true, result: { tasks: run === "run_sub" ? subTasks : callerTasks } };
    },
    runList: async (input: JsonObject) => {
      calls.push(`runList:${JSON.stringify(input)}`);
      // 実測の keyset cursor: 2 ページ目以降は空で終端する
      if (input["cursor"] !== undefined) {
        return { ok: true, result: { runs: [] } };
      }
      return {
        ok: true,
        result: {
          runs: options.runs ?? [
            { id: "run_sub", objective: "sub", coordinator_handle: "term_cmd", created_at: "2026-10-13T06:53:49Z" },
            { id: "run_caller", objective: "caller", coordinator_handle: "term_cmd", created_at: "2026-10-13T06:50:52Z" },
            { id: "run_orphan", objective: "orphan", coordinator_handle: null, created_at: "2026-10-13T06:54:00Z" },
          ],
          nextCursor: "cursor_1",
        },
      };
    },
    dispatchShow: async (task: string) => {
      calls.push(`dispatchShow:${task}`);
      const dispatchId = dispatchesByTask[task];
      const assignee = options.dispatchAssignee?.[task];
      return {
        ok: true,
        result: {
          dispatch:
            dispatchId === undefined
              ? null
              : assignee === undefined
                ? { id: dispatchId }
                : { id: dispatchId, assignee_handle: assignee },
        },
      };
    },
    workerList: async (input: JsonObject) => {
      const run = input["run"];
      calls.push(`workerList:${run ?? "bind"}`);
      const rows =
        run === "run_sub"
          ? [
              { dispatchId: "disp_a", taskId: "task_sub_a", workerState: "succeeded", agentTerminalHandle: "term_wa" },
              { dispatchId: "disp_b", taskId: "task_sub_b", workerState: "in_progress", agentTerminalHandle: "term_wb" },
            ]
          : [{ dispatchId: "disp_cmd", taskId: "task_cmd", workerState: "in_progress", agentTerminalHandle: "term_cmd" }];
      return {
        ok: true,
        result: {
          workers: rows.map((row) => ({
            ...row,
            workerState: stoppedDispatches.has(row.dispatchId) ? "stopped" : row.workerState,
          })),
        },
      };
    },
    gateList: async (input: JsonObject) => {
      const run = input["run"];
      calls.push(`gateList:${run ?? "bind"}`);
      return {
        ok: true,
        result: {
          gates:
            run === "run_sub"
              ? [{ id: "gate_sub", task_id: "task_sub_b", status: "pending", question: "merge してよい?" }]
              : [],
        },
      };
    },
    check: async (input: JsonObject) => {
      calls.push(`check:${JSON.stringify(input)}`);
      return { ok: true, result: { runId: "run_caller", messages: [], count: 0, acknowledged: null } };
    },
    workerRead: async (input: JsonObject) => {
      const dispatch = String(input["dispatch"]);
      calls.push(`workerRead:${dispatch}`);
      return { ok: true, result: { text: `output of ${dispatch}`, source: "transcript" } };
    },
    workerStop: async (dispatch: string) => {
      calls.push(`workerStop:${dispatch}`);
      stoppedDispatches.add(dispatch);
      return { ok: true, result: { state: "stopped" } };
    },
    taskUpdate: async (input: JsonObject) => {
      calls.push(`taskUpdate:${JSON.stringify(input)}`);
      return { ok: true, result: {} };
    },
    runUse: async (runId: string) => {
      calls.push(`runUse:${runId}`);
      return { ok: true, result: {} };
    },
    terminalList: async () => ({
      ok: true,
      result: {
        terminals: [{ handle: "term_cmd", tabId: "tab_1", leafId: "leaf_1", ptyId: "pty_1", incarnationId: "inc_1" }],
      },
    }),
  };
  return { client: client as unknown as OrcaClient, calls };
}

describe("getTaskStatus(poll) — sub-run の自動集約", () => {
  it("呼び出し元 Run に見えない sub-run の子を children に sourceRunId 付きで合算する", async () => {
    const { client, calls } = createSubRunClient();
    const view = await getTaskStatus(client, { taskId: "task_cmd", run: "run_caller" });

    // 実測の事故: 呼び出し元 Run の poll は childCount: 0 を返していた
    expect(view["childCount"]).toBe(1);
    const children = view["children"] as JsonObject[];
    expect(children[0]).toMatchObject({
      taskId: "task_sub_root",
      state: "blocked",
      sourceRunId: "run_sub",
    });
    expect(view["subRunsDiscovered"]).toBe(1);
    expect((view["subRuns"] as JsonObject[])[0]).toMatchObject({
      runId: "run_sub",
      coordinatorHandle: "term_cmd",
      taskCount: 3,
      rootTaskIds: ["task_sub_root"],
    });
    expect(view["warnings"]).toEqual([]);
    expect(calls).toContain("runList:" + JSON.stringify({ limit: 50 }));
    expect(calls.some((call) => call === "taskList:run_sub")).toBe(true);
  });

  it("sub-run のゲートも gates に出し、phase を decision_gate にする", async () => {
    const { client } = createSubRunClient();
    const view = await getTaskStatus(client, { taskId: "task_cmd", run: "run_caller" });
    const gates = view["gates"] as JsonObject[];
    expect(gates.map((gate) => gate["id"])).toEqual(["gate_sub"]);
    // 実測の欠陥: gate に所属 Run が無いと orca_resolve_gate の run が決まらない。
    // gate 行の run_id が無い CLI 版でも、照合した sub-run 名義で補完する。
    expect(gates[0]).toMatchObject({ id: "gate_sub", runId: "run_sub", taskId: "task_sub_b" });
    expect(view["phase"]).toBe("decision_gate");
    const gateReason = (view["blockedReasons"] as JsonObject[]).find((reason) => reason["kind"] === "gate");
    expect(gateReason).toMatchObject({ taskId: "task_sub_b", role: "child" });
    expect(gateReason?.["detail"]).toMatchObject({ gateId: "gate_sub", runId: "run_sub" });
  });

  it("includeSubRuns: false なら run-list を読まない(呼び出し元 Run だけ)", async () => {
    const { client, calls } = createSubRunClient();
    const view = await getTaskStatus(client, { taskId: "task_cmd", run: "run_caller", includeSubRuns: false });
    expect(calls.some((call) => call.startsWith("runList:"))).toBe(false);
    expect(view["childCount"]).toBe(0);
    expect(view["subRunsDiscovered"]).toBe(0);
  });

  it("run-list が読めなくても poll は壊さず warning だけ添える", async () => {
    const { client } = createSubRunClient();
    client.runList = (async () => {
      throw new Error("runtime_unavailable");
    }) as unknown as typeof client.runList;
    const view = await getTaskStatus(client, { taskId: "task_cmd", run: "run_caller" });
    expect(view["state"]).toBe("running");
    expect((view["warnings"] as string[]).join("|")).toContain("run-list");
  });

  it("worker / dispatch が無い queued では sub-run 探索を走らせない", async () => {
    const { client, calls } = createSubRunClient();
    client.taskList = (async () => ({
      ok: true,
      result: { tasks: [{ id: "task_cmd", run_id: "run_caller", status: "ready" }] },
    })) as unknown as typeof client.taskList;
    client.dispatchShow = (async () => ({ ok: true, result: { dispatch: null } })) as unknown as typeof client.dispatchShow;
    client.workerList = (async () => ({ ok: true, result: { workers: [] } })) as unknown as typeof client.workerList;
    const view = await getTaskStatus(client, { taskId: "task_cmd", run: "run_caller" });
    expect(calls.some((call) => call.startsWith("runList:"))).toBe(false);
    expect(view["subRunsDiscovered"]).toBe(0);
    expect(view["state"]).toBe("queued");
  });
});

describe("cancelTask — sub-run まで止める cascade", () => {
  it("sub-run の部分金を呼び出し元 Run の Commander より先に、子から順に止める", async () => {
    const { client, calls } = createSubRunClient();
    const result = await cancelTask(client, { taskId: "task_cmd", run: "run_caller" });

    expect(result["cancelled"]).toBe(true);
    expect(result["fullyStopped"]).toBe(true);
    expect(result["subRunsDiscovered"]).toBe(1);

    // 終端(completed)の子は触らない = task_sub_a は更新も fence もしない
    const updates = calls.filter((call) => call.startsWith("taskUpdate:"));
    expect(updates.map((call) => (call.match(/"id":"(\w+)"/) ?? [])[1])).toEqual([
      "task_sub_b",
      "task_sub_root",
      "task_cmd",
    ]);
    expect(calls).not.toContain("workerStop:disp_a");
    expect(calls).toContain("workerStop:disp_b");
    expect(calls).toContain("workerStop:disp_root");
    expect(calls).toContain("workerStop:disp_cmd");
    // Commander を止めるのは sub-run の worker より後(子が先)
    expect(calls.indexOf("workerStop:disp_b")).toBeLessThan(calls.indexOf("workerStop:disp_cmd"));
    expect(calls.indexOf("workerStop:disp_root")).toBeLessThan(calls.indexOf("workerStop:disp_cmd"));
    // sub-run のタスクは sub-run 名義で叩いている(task-update の Run スコープ)
    expect(updates[0]).toContain('"run":"run_sub"');
    expect(updates[updates.length - 1]).toContain('"run":"run_caller"');
    expect((result["tasks"] as JsonObject[]).map((row) => row["taskId"])).toEqual([
      "task_sub_b",
      "task_sub_root",
      "task_cmd",
    ]);
  });

  it("includeSubRuns: false は sub-run を対象にしない(後方互換の逃げ道)", async () => {
    const { client, calls } = createSubRunClient();
    const result = await cancelTask(client, { taskId: "task_cmd", run: "run_caller", includeSubRuns: false });
    expect(calls.some((call) => call.startsWith("runList:"))).toBe(false);
    expect(result["subRunsDiscovered"]).toBe(0);
    expect(result["taskCount"]).toBe(1);
  });

  it("sub-run 込みで上限を超えたら何も変更する前に断る", async () => {
    const { client, calls } = createSubRunClient();
    const many = Array.from({ length: 12 }, (_, index) => ({
      id: `task_sub_${index}`,
      run_id: "run_sub",
      parent_id: "task_sub_root",
      created_by_terminal_handle: "term_cmd",
      status: "dispatched" as const,
    }));
    client.taskList = (async (input: JsonObject) => {
      const run = input["run"];
      calls.push(`taskList:${run ?? "bind"}`);
      return {
        ok: true,
        result: {
          tasks:
            run === "run_sub"
              ? [
                  {
                    id: "task_sub_root",
                    run_id: "run_sub",
                    parent_id: null,
                    created_by_terminal_handle: "term_cmd",
                    created_by_pane_key: "tab_1:leaf_1",
                    created_by_process_incarnation: "pty_1:inc_1",
                    status: "dispatched",
                  },
                  ...many,
                ]
              : [{ id: "task_cmd", run_id: "run_caller", parent_id: null, status: "dispatched", assignee_handle: "term_cmd" }],
        },
      };
    }) as unknown as typeof client.taskList;

    const error = await cancelTask(client, { taskId: "task_cmd", run: "run_caller" }).catch((e) => e);
    expect(error).toBeInstanceOf(JobError);
    expect((error as JobError).code).toBe("cancel_scope_too_large");
    expect((error as JobError).detail).toMatchObject({ taskCount: 14, subRunsDiscovered: 1 });
    // 部分 cancel をしない = 変更系コマンドを 1 回も叩いていない
    expect(calls.some((call) => call.startsWith("taskUpdate:"))).toBe(false);
    expect(calls.some((call) => call.startsWith("workerStop:"))).toBe(false);
  });
});

describe("getTaskResult(result) — sub-run の成果集約", () => {
  it("includeChildren: true は sub-run の子タスクも sourceRunId 付きで集約する", async () => {
    const { client } = createSubRunClient();
    const result = await getTaskResult(client, { taskId: "task_cmd", run: "run_caller", includeChildren: true });

    const children = result["children"] as JsonObject[];
    expect(children.map((child) => child["taskId"])).toEqual(["task_sub_root"]);
    expect(children[0]).toMatchObject({ sourceRunId: "run_sub", state: "blocked" });
    expect(result["subRunsDiscovered"]).toBe(1);
  });

  it("既定(includeChildren: false)は sub-run を読まない", async () => {
    const { client, calls } = createSubRunClient();
    const result = await getTaskResult(client, { taskId: "task_cmd", run: "run_caller" });
    expect(result["children"]).toEqual([]);
    expect(calls.some((call) => call.startsWith("runList:"))).toBe(false);
  });

  // 2026-10-22 E2E 実測: 完了した task 行は assignee_handle: null になり、result の
  // sub-run 照合が handle 無しで空になった(children: [] / subRunsDiscovered: 0)。
  // dispatch-show の assignee_handle(完了後も残る)で補う。
  const completedCallerTasks: JsonObject[] = [
    {
      id: "task_cmd",
      run_id: "run_caller",
      parent_id: null,
      status: "completed",
      assignee_handle: null,
      created_at: "2026-10-13 06:50:52",
    },
  ];

  it("完了 task は dispatch-show の assignee_handle で sub-run の子タスクを拾う", async () => {
    const { client } = createSubRunClient({
      callerTasks: completedCallerTasks,
      dispatchAssignee: { task_cmd: "term_cmd" },
    });
    const result = await getTaskResult(client, { taskId: "task_cmd", run: "run_caller", includeChildren: true });
    expect((result["children"] as JsonObject[]).map((child) => child["taskId"])).toEqual(["task_sub_root"]);
    expect(result["subRunsDiscovered"]).toBe(1);
  });

  it("dispatch-show にも assignee が無ければ拾えない(handle 無し = 照合不能)", async () => {
    const { client } = createSubRunClient({ callerTasks: completedCallerTasks });
    const result = await getTaskResult(client, { taskId: "task_cmd", run: "run_caller", includeChildren: true });
    expect(result["children"]).toEqual([]);
    expect(result["subRunsDiscovered"]).toBe(0);
  });
});

describe("parseParentMarker / buildTerminalIdentities — 発見の候補と来歴", () => {
  it("objective のマーカーから親の run / task を取り出す", () => {
    expect(parseParentMarker(`orca-mcp-parent: run=run_caller task=task_cmd\nsub job`)).toEqual({
      runId: "run_caller",
      taskId: "task_cmd",
    });
    expect(parseParentMarker("orca-mcp-parent: run=run_x")).toEqual({ runId: "run_x", taskId: null });
    expect(parseParentMarker("sub job")).toBeNull();
  });

  it("terminal list から handle → pane key / incarnation の対応表を作る", () => {
    const identities = buildTerminalIdentities({
      ok: true,
      result: {
        terminals: [
          { handle: "term_cmd", tabId: "t1", leafId: "l1", ptyId: "p1", incarnationId: "i1" },
          { tabId: "t2" },
        ],
      },
    });
    expect(identities.get("term_cmd")).toMatchObject({ tabId: "t1", leafId: "l1", ptyId: "p1", incarnationId: "i1" });
    expect(identities.size).toBe(1);
  });
});

describe("classifySubRunOwnership — handle 一致だけでは verified にしない", () => {
  const terminals = buildTerminalIdentities({
    ok: true,
    result: { terminals: [{ handle: "term_cmd", tabId: "t1", leafId: "l1", ptyId: "p1", incarnationId: "i1" }] },
  });
  const run: JsonObject = { runId: "run_sub", coordinatorHandle: "term_cmd", objective: "sub" };
  const root: JsonObject = {
    id: "task_sub_root",
    created_by_terminal_handle: "term_cmd",
    created_by_pane_key: "t1:l1",
    created_by_process_incarnation: "p1:i1",
  };

  it("pane key と incarnation が揃って一致すれば verified(auto-cancel の対象)", () => {
    const verdict = classifySubRunOwnership({
      run,
      roots: [root],
      handles: ["term_cmd"],
      callerRunId: "run_caller",
      terminals,
    });
    expect(verdict.ownership).toBe("verified");
    expect(verdict.cancelEligible).toBe(true);
    expect(verdict.source).toBe("provenance");
  });

  it("来歴が読めない handle 一致は probable(破壊的操作には使わない)", () => {
    const verdict = classifySubRunOwnership({
      run,
      roots: [{ id: "task_sub_root", created_by_terminal_handle: "term_cmd" }],
      handles: ["term_cmd"],
      callerRunId: "run_caller",
      terminals: new Map(),
    });
    expect(verdict.ownership).toBe("probable");
    expect(verdict.cancelEligible).toBe(false);
  });

  it("pane key が一致しても incarnation が違えば conflicting", () => {
    const verdict = classifySubRunOwnership({
      run,
      roots: [{ ...root, created_by_process_incarnation: "p9:i9" }],
      handles: ["term_cmd"],
      callerRunId: "run_caller",
      terminals,
    });
    expect(verdict.ownership).toBe("conflicting");
    expect(verdict.cancelEligible).toBe(false);
  });

  it("objective のマーカーは来歴と組み合わせてだけ使う(別の Run を指したら conflicting)", () => {
    const verdict = classifySubRunOwnership({
      run: { ...run, objective: "orca-mcp-parent: run=run_other task=task_x" },
      roots: [root],
      handles: ["term_cmd"],
      callerRunId: "run_caller",
      terminals,
    });
    expect(verdict.ownership).toBe("conflicting");
    expect(verdict.verificationReasons.join("|")).toContain("別の Run");
  });

  it("マーカーだけでは verified にしない(来歴が読めなければ probable)", () => {
    const verdict = classifySubRunOwnership({
      run: { ...run, objective: "orca-mcp-parent: run=run_caller task=task_cmd" },
      roots: [{ id: "task_sub_root", created_by_terminal_handle: "term_cmd" }],
      handles: ["term_cmd"],
      callerRunId: "run_caller",
      terminals: new Map(),
    });
    expect(verdict.ownership).toBe("probable");
    expect(verdict.source).toBe("explicit");
  });

  it("横並びの root が複数でも、全件の来歴が一致すれば verified(座分離契約の子 Run、2026-11-08 実測)", () => {
    const roots = [1, 2, 3, 4, 5, 6].map((n) => ({ ...root, id: `task_flat_${n}`, parent_id: null }));
    const verdict = classifySubRunOwnership({
      run: { ...run, objective: "orca-mcp-parent: run=run_caller task=task_cmd" },
      roots,
      handles: ["term_cmd"],
      callerRunId: "run_caller",
      terminals,
    });
    expect(verdict.ownership).toBe("verified");
    expect(verdict.cancelEligible).toBe(true);
    expect(verdict.verificationReasons.join("|")).toContain("root 6 件中 6 件");
  });

  it("複数 root のうち 1 件でも来歴が食い違えば conflicting", () => {
    const verdict = classifySubRunOwnership({
      run,
      roots: [root, { ...root, id: "task_other", created_by_process_incarnation: "p9:i9" }],
      handles: ["term_cmd"],
      callerRunId: "run_caller",
      terminals,
    });
    expect(verdict.ownership).toBe("conflicting");
    expect(verdict.cancelEligible).toBe(false);
  });

  it("複数 root のうち 1 件でも別の terminal が作っていれば conflicting", () => {
    const verdict = classifySubRunOwnership({
      run,
      roots: [root, { ...root, id: "task_other", created_by_terminal_handle: "term_other" }],
      handles: ["term_cmd"],
      callerRunId: "run_caller",
      terminals,
    });
    expect(verdict.ownership).toBe("conflicting");
  });

  it("複数 root のうち 1 件でも来歴が欠ければ probable", () => {
    const verdict = classifySubRunOwnership({
      run,
      roots: [root, { id: "task_bare", created_by_terminal_handle: "term_cmd" }],
      handles: ["term_cmd"],
      callerRunId: "run_caller",
      terminals,
    });
    expect(verdict.ownership).toBe("probable");
    expect(verdict.verificationReasons.join("|")).toContain("root 2 件中 1 件");
  });

  it("root が 0 件なら unverified", () => {
    const verdict = classifySubRunOwnership({
      run,
      roots: [],
      handles: ["term_cmd"],
      callerRunId: "run_caller",
      terminals,
    });
    expect(verdict.ownership).toBe("unverified");
  });

  it("coordinator_handle が Commander の handle でなければ unverified", () => {
    const verdict = classifySubRunOwnership({
      run: { ...run, coordinatorHandle: "term_other" },
      roots: [root],
      handles: ["term_cmd"],
      callerRunId: "run_caller",
      terminals,
    });
    expect(verdict.ownership).toBe("unverified");
    expect(verdict.cancelEligible).toBe(false);
  });
});

describe("getTaskStatus(poll) — sub-run の所有判定とスキャンの完全性", () => {
  it("subRuns に ownership / cancelEligible / verificationReasons を載せる", async () => {
    const { client } = createSubRunClient();
    const view = await getTaskStatus(client, { taskId: "task_cmd", run: "run_caller" });
    const sub = (view["subRuns"] as JsonObject[])[0]!;
    expect(sub).toMatchObject({
      runId: "run_sub",
      ownership: "verified",
      cancelEligible: true,
      discoverySource: "provenance",
    });
    expect((sub["verificationReasons"] as string[]).join("|")).toContain("pane key");
    expect(view["subRunOwnershipComplete"]).toBe(true);
  });

  it("run-list を cursor でページングし、読み切った件数を応答に載せる", async () => {
    const { client, calls } = createSubRunClient();
    const view = await getTaskStatus(client, { taskId: "task_cmd", run: "run_caller" });
    expect(view["subRunScanComplete"]).toBe(true);
    expect(view["subRunScanPageCount"]).toBe(2);
    expect(view["subRunScanRunCount"]).toBe(3);
    const runListCalls = calls.filter((call) => call.startsWith("runList:"));
    expect(runListCalls).toHaveLength(2);
    expect(runListCalls[1]).toContain('"cursor":"cursor_1"');
  });

  it("来歴が読めない sub-run は probable とし、ownershipComplete を false にする", async () => {
    const { client } = createSubRunClient();
    client.terminalList = (async () => ({ ok: true, result: { terminals: [] } })) as unknown as typeof client.terminalList;
    const view = await getTaskStatus(client, { taskId: "task_cmd", run: "run_caller" });
    expect((view["subRuns"] as JsonObject[])[0]).toMatchObject({ ownership: "probable", cancelEligible: false });
    expect(view["subRunOwnershipComplete"]).toBe(false);
    expect(view["warnings"]).toEqual([]);
  });

  it("run-list をページ上限で打ち切ったら scanComplete: false + warning", async () => {
    const { client } = createSubRunClient();
    let seen = 0;
    client.runList = (async () => {
      seen += 1;
      return {
        ok: true,
        result: {
          runs: [{ id: "run_x", objective: "x", coordinator_handle: "term_other", created_at: "2026-10-13T06:53:49Z" }],
          // 毎回新しい cursor を返す = 上限(MAX_SCAN_PAGES)まで歩き続ける
          nextCursor: `cursor_next_${seen}`,
        },
      };
    }) as unknown as typeof client.runList;
    const view = await getTaskStatus(client, { taskId: "task_cmd", run: "run_caller" });
    expect(view["subRunScanComplete"]).toBe(false);
    expect(view["subRunScanPageCount"]).toBe(5);
    expect((view["warnings"] as string[]).join("|")).toContain("打ち切りました(ページ上限に到達)");
  });

  it("同じ cursor が戻るページングはループとして打ち切る(無限に読み続けない)", async () => {
    const { client } = createSubRunClient();
    client.runList = (async () => ({
      ok: true,
      result: {
        runs: [{ id: "run_x", objective: "x", coordinator_handle: "term_other", created_at: "2026-10-13T06:53:49Z" }],
        nextCursor: "cursor_same",
      },
    })) as unknown as typeof client.runList;
    const view = await getTaskStatus(client, { taskId: "task_cmd", run: "run_caller" });
    expect(view["subRunScanComplete"]).toBe(false);
    expect(view["subRunScanPageCount"]).toBe(2);
    expect((view["warnings"] as string[]).join("|")).toContain("同じ cursor が戻った(ループ)");
  });

  it("hasMore: true に対して nextCursor が無い応答は打ち切りとして出す", async () => {
    const { client } = createSubRunClient();
    client.runList = (async () => ({
      ok: true,
      result: {
        runs: [{ id: "run_x", objective: "x", coordinator_handle: "term_other", created_at: "2026-10-13T06:53:49Z" }],
        page: { hasMore: true },
      },
    })) as unknown as typeof client.runList;
    const view = await getTaskStatus(client, { taskId: "task_cmd", run: "run_caller" });
    expect(view["subRunScanComplete"]).toBe(false);
    expect((view["warnings"] as string[]).join("|")).toContain("hasMore: true に対して nextCursor が無い");
  });
});

describe("cancelTask — 所有検証・dispatch 重複・停止後の読み直し", () => {
  it("所有が verified でない sub-run があれば preflight で断る(何も変更しない)", async () => {
    const { client, calls } = createSubRunClient();
    client.terminalList = (async () => ({ ok: true, result: { terminals: [] } })) as unknown as typeof client.terminalList;
    const error = await cancelTask(client, { taskId: "task_cmd", run: "run_caller" }).catch((e) => e);
    expect(error).toBeInstanceOf(JobError);
    expect((error as JobError).code).toBe("cancel_ownership_unverified");
    expect((error as JobError).detail).toMatchObject({
      subRuns: [{ runId: "run_sub", ownership: "probable", cancelEligible: false }],
    });
    expect(calls.some((call) => call.startsWith("workerStop:"))).toBe(false);
    expect(calls.some((call) => call.startsWith("taskUpdate:"))).toBe(false);
    expect(calls.some((call) => call.startsWith("runUse:"))).toBe(false);
  });

  it("task がまだ無い sub-run(作成直後)は cancel を塞がない(2026-11-08 E2E 実測)", async () => {
    const { client, calls } = createSubRunClient();
    const original = client.taskList;
    client.taskList = (async (input: JsonObject) =>
      input["run"] === "run_sub" ? { ok: true, result: { tasks: [] } } : original(input)) as typeof client.taskList;
    const originalWorkers = client.workerList;
    client.workerList = (async (input: JsonObject) =>
      input["run"] === "run_sub"
        ? { ok: true, result: { workers: [] } }
        : originalWorkers(input)) as typeof client.workerList;
    const view = await cancelTask(client, { taskId: "task_cmd", run: "run_caller" });
    expect(view["cancelled"]).toBe(true);
    expect(view["fullyStopped"]).toBe(true);
    expect(view["subRuns"]).toMatchObject([{ runId: "run_sub", empty: true, cancelEligible: false }]);
    expect(view["subRunOwnershipComplete"]).toBe(true);
    expect(calls).toContain("workerStop:disp_cmd");
    expect(calls.some((call) => call === "workerStop:disp_b")).toBe(false);
    expect((view["warnings"] as string[]).join("|")).toContain("task がまだ無い sub-run 1 件");
  });

  it("空だった sub-run に停止後 worker が居れば task を問わず残存として報告する", async () => {
    const { client } = createSubRunClient();
    const original = client.taskList;
    client.taskList = (async (input: JsonObject) =>
      input["run"] === "run_sub" ? { ok: true, result: { tasks: [] } } : original(input)) as typeof client.taskList;
    const view = await cancelTask(client, { taskId: "task_cmd", run: "run_caller" });
    // createSubRunClient の run_sub の worker-list は disp_b が in_progress(競合で起動した worker の代わり)
    expect(view["fullyStopped"]).toBe(false);
    expect(view["residualWorkers"]).toMatchObject([{ runId: "run_sub", dispatchId: "disp_b", status: "running" }]);
  });

  it("停止後も worker が残っていれば fullyStopped: false で正直に返す", async () => {
    const { client } = createSubRunClient();
    // workerStop を叩いても worker-list は in_progress を返し続ける(= 実際に止まっていない)
    client.workerList = (async (input: JsonObject) => ({
      ok: true,
      result: {
        workers:
          input["run"] === "run_sub"
            ? [{ dispatchId: "disp_b", taskId: "task_sub_b", workerState: "in_progress" }]
            : [{ dispatchId: "disp_cmd", taskId: "task_cmd", workerState: "in_progress" }],
      },
    })) as unknown as typeof client.workerList;

    const result = await cancelTask(client, { taskId: "task_cmd", run: "run_caller" });
    expect(result["cancelled"]).toBe(true);
    expect(result["fullyStopped"]).toBe(false);
    expect((result["residualWorkers"] as JsonObject[]).map((row) => row["taskId"])).toEqual(["task_cmd", "task_sub_b"]);
    expect((result["warnings"] as string[]).join("|")).toContain("生存");
  });

  it("同じ dispatch を 2 回叩かない(sub-run 集約と task ツリーが同じ dispatch を持つ)", async () => {
    const { client, calls } = createSubRunClient();
    client.dispatchShow = (async (task: string) => ({
      ok: true,
      result: { dispatch: { id: task === "task_sub_b" ? "disp_b" : "disp_shared" } },
    })) as unknown as typeof client.dispatchShow;

    await cancelTask(client, { taskId: "task_cmd", run: "run_caller" });
    expect(calls.filter((call) => call === "workerStop:disp_shared")).toHaveLength(1);
  });

  it("worker-list をページ上限で打ち切ったら subRunWorkerScanComplete: false + fullyStopped: false", async () => {
    // review10 §1: worker 行の取りこぼしは停止漏れなので、打ち切りを完走として扱わない。
    const { client } = createSubRunClient();
    let seen = 0;
    client.workerList = (async (input: JsonObject) => {
      const run = input["run"];
      const rows =
        run === "run_sub"
          ? [
              { dispatchId: "disp_a", taskId: "task_sub_a", workerState: "stopped" },
              { dispatchId: "disp_b", taskId: "task_sub_b", workerState: "stopped" },
            ]
          : [{ dispatchId: "disp_cmd", taskId: "task_cmd", workerState: "stopped" }];
      if (run !== "run_sub") {
        return { ok: true, result: { workers: rows } };
      }
      seen += 1;
      // hasMore: true が続く = 3 ページ(MAX_WORKER_PAGES)で打ち切る
      return { ok: true, result: { workers: rows, page: { hasMore: true, nextCursor: `cursor_${seen}` } } };
    }) as unknown as typeof client.workerList;

    const result = await cancelTask(client, { taskId: "task_cmd", run: "run_caller" });
    expect(result["cancelled"]).toBe(true);
    expect(result["subRunWorkerScanComplete"]).toBe(false);
    expect(result["fullyStopped"]).toBe(false);
    expect((result["residualWorkers"] as JsonObject[]).map((row) => row["status"])).toContain("scan_incomplete");
    expect((result["warnings"] as string[]).join("|")).toContain("worker-list を 3 ページで打ち切りました");
  });

  it("cancel 前提の worker-list が読めなければ preflight で断る(cancel_discovery_incomplete / 変更ゼロ)", async () => {
    // review10 §2: 探索の前提が欠けたまま進めると、見落とした worker を走りたまま cancelled: true で返す。
    const { client, calls } = createSubRunClient();
    client.workerList = (async () => {
      throw new Error("worker list unavailable");
    }) as unknown as typeof client.workerList;

    const error = await cancelTask(client, { taskId: "task_cmd", run: "run_caller" }).catch((e) => e);
    expect(error).toBeInstanceOf(JobError);
    expect((error as JobError).code).toBe("cancel_discovery_incomplete");
    expect((error as JobError).detail).toMatchObject({
      taskId: "task_cmd",
      runId: "run_caller",
    });
    expect((((error as JobError).detail as JsonObject)["discoveryFailures"] as string[]).join("|")).toContain("worker-list");
    expect(calls.some((call) => call.startsWith("workerStop:"))).toBe(false);
    expect(calls.some((call) => call.startsWith("taskUpdate:"))).toBe(false);
    expect(calls.some((call) => call.startsWith("runUse:"))).toBe(false);
  });

  it("sub-run 探索の run-list が読めなければ preflight で断る(「sub-run は無い」と言わない)", async () => {
    const { client, calls } = createSubRunClient();
    client.runList = (async () => {
      throw new Error("run list unavailable");
    }) as unknown as typeof client.runList;

    const error = await cancelTask(client, { taskId: "task_cmd", run: "run_caller" }).catch((e) => e);
    expect(error).toBeInstanceOf(JobError);
    expect((error as JobError).code).toBe("cancel_discovery_incomplete");
    expect((error as JobError).detail).toMatchObject({ subRunScanComplete: false });
    expect(calls.some((call) => call.startsWith("workerStop:"))).toBe(false);
    expect(calls.some((call) => call.startsWith("taskUpdate:"))).toBe(false);
  });

  it("cascade: false / includeSubRuns: false なら探索を走らせない(逃げ道は生かす)", async () => {
    const { client, calls } = createSubRunClient();
    client.workerList = (async () => {
      throw new Error("worker list unavailable");
    }) as unknown as typeof client.workerList;

    const cascadeOff = await cancelTask(client, { taskId: "task_cmd", run: "run_caller", cascade: false });
    expect(cascadeOff["cancelled"]).toBe(true);

    const subRunsOff = await cancelTask(client, { taskId: "task_cmd", run: "run_caller", includeSubRuns: false });
    expect(subRunsOff["cancelled"]).toBe(true);
    expect(calls.some((call) => call.startsWith("runList:"))).toBe(false);
  });

  it("workerList を持たない client では cascade cancel を安全側で断る(成功扱いしない)", async () => {
    // review11 §4: 「探索機能が走れない」を完全成功の経路にしない。
    const calls: string[] = [];
    const client = {
      taskList: async () => ({
        ok: true,
        result: { tasks: [{ id: "task_cmd", run_id: "run_caller", status: "dispatched", dispatch_id: "disp_cmd" }] },
      }),
      dispatchShow: async () => ({ ok: true, result: { dispatch: { id: "disp_cmd" } } }),
      runList: async () => ({ ok: true, result: { runs: [] } }),
      workerStop: async (dispatch: string) => {
        calls.push(`workerStop:${dispatch}`);
        return { ok: true, result: { state: "stopped" } };
      },
      taskUpdate: async (input: JsonObject) => {
        calls.push(`taskUpdate:${JSON.stringify(input)}`);
        return { ok: true, result: {} };
      },
    } as unknown as OrcaClient;

    const error = await cancelTask(client, { taskId: "task_cmd", run: "run_caller" }).catch((e) => e);
    expect(error).toBeInstanceOf(JobError);
    expect((error as JobError).code).toBe("cancel_discovery_incomplete");
    expect((((error as JobError).detail as JsonObject)["discoveryFailures"] as string[]).join("|")).toContain("workerList");
    expect(calls).toEqual([]);

    // 逃げ道(cascade: false)は従来どおり通す
    const escape = await cancelTask(client, { taskId: "task_cmd", run: "run_caller", cascade: false });
    expect(escape["cancelled"]).toBe(true);
  });

  it("呼び出し元 Run の worker-list がページ上限に到達したら cancel 前に拒否する(変更ゼロ)", async () => {
    // review11 §5: worker 行を取りこぼしたまま「全部止めた」を返さない。
    const { client, calls } = createSubRunClient();
    let seen = 0;
    client.workerList = (async (input: JsonObject) => {
      const run = input["run"];
      const rows =
        run === "run_sub"
          ? [
              { dispatchId: "disp_a", taskId: "task_sub_a", workerState: "stopped", agentTerminalHandle: "term_wa" },
              { dispatchId: "disp_b", taskId: "task_sub_b", workerState: "stopped", agentTerminalHandle: "term_wb" },
            ]
          : [{ dispatchId: "disp_cmd", taskId: "task_cmd", workerState: "stopped", agentTerminalHandle: "term_cmd" }];
      if (run !== "run_caller") {
        return { ok: true, result: { workers: rows } };
      }
      seen += 1;
      // 呼び出し元 Run の worker-list が hasMore を出し続ける(毎回新しい cursor)
      return { ok: true, result: { workers: rows, page: { hasMore: true, nextCursor: `caller_cursor_${seen}` } } };
    }) as unknown as typeof client.workerList;

    const error = await cancelTask(client, { taskId: "task_cmd", run: "run_caller" }).catch((e) => e);
    expect(error).toBeInstanceOf(JobError);
    expect((error as JobError).code).toBe("cancel_discovery_incomplete");
    const failures = ((error as JobError).detail as JsonObject)["discoveryFailures"] as string[];
    expect(failures.join("|")).toContain("呼び出し元 Run の worker-list を 3 ページで打ち切りました");
    expect(calls.some((call) => call.startsWith("workerStop:"))).toBe(false);
    expect(calls.some((call) => call.startsWith("taskUpdate:"))).toBe(false);
  });

  it("worker-list を読み直せる Run が無い cancel は fullyStopped: false で返す", async () => {
    // run 名義が無い = 停止後の残存 worker を検証できない(review11 §4 の安全側)。
    const { client } = createFakeClient({
      taskList: { ok: true, result: { tasks: [{ id: "task_orphan", status: "dispatched", dispatch_id: "disp_orphan" }] } },
    });
    const result = await cancelTask(client, { taskId: "task_orphan", cascade: false });
    expect(result["cancelled"]).toBe(true);
    expect(result["fullyStopped"]).toBe(false);
    expect((result["warnings"] as string[]).join("|")).toContain("worker-list を読み直せる Run");
  });
});

describe("extractMessages / toAskRow — check 応答の正規化(2026-10-22 実測 fixture)", () => {
  // 実測: `orchestration check --peek` の result.messages[] はフラットで、
  // thread_id が ask の messageId、payload は { taskId, dispatchId, question, options } の JSON 文字列、
  // from_handle に asker の dispatch(dispatch:ctx_…)が入る。
  const messageRow: JsonObject = {
    id: "msg_9342c625c55d",
    run_id: "run_1e32ec292d45",
    delivery_contract: "current_delivery",
    from_handle: "dispatch:ctx_69caaa5b5236",
    to_handle: "run:run_1e32ec292d45",
    subject: "Question",
    body: "structure-test",
    type: "question",
    priority: "normal",
    thread_id: "msg_9342c625c55d",
    payload:
      '{"taskId":"task_fd39f658ccba","dispatchId":"ctx_69caaa5b5236","question":"structure-test","options":["approve","reject"]}',
    created_at: "2026-10-22T01:59:16Z",
    delivered_at: null,
  };

  it("messages 配列を取り出す(キー名の揺れを吸収)", () => {
    expect(extractMessages({ messages: [messageRow] })).toEqual([messageRow]);
    expect(extractMessages({ items: [messageRow] })).toEqual([messageRow]);
    expect(extractMessages({ data: [messageRow] })).toEqual([messageRow]);
    expect(extractMessages({})).toEqual([]);
  });

  it("payload(JSON 文字列)を展開して question / options / taskId / dispatchId を正規化する", () => {
    const row = toAskRow(messageRow);
    expect(row).toMatchObject({
      messageId: "msg_9342c625c55d",
      threadId: "msg_9342c625c55d",
      type: "question",
      subject: "Question",
      question: "structure-test",
      options: ["approve", "reject"],
      taskId: "task_fd39f658ccba",
      dispatchId: "ctx_69caaa5b5236",
      fromHandle: "dispatch:ctx_69caaa5b5236",
      toHandle: "run:run_1e32ec292d45",
      createdAt: "2026-10-22T01:59:16Z",
    });
  });

  it("payload が壊れていても row を壊さず raw を残す", () => {
    const row = toAskRow({ thread_id: "msg_x", type: "question", payload: "not-json" });
    expect(row["payload"]).toBe("not-json");
    expect(row["messageId"]).toBe("msg_x");
    expect(row["question"]).toBeNull();
    expect(row["taskId"]).toBeNull();
  });
});

describe("estimatePhase — pending の ask も decision_gate", () => {
  it("ask があれば decision_gate、無ければ従来どおり", () => {
    expect(estimatePhase("running", [], [], [{ messageId: "msg_1", taskId: "task_1" }])).toBe("decision_gate");
    expect(estimatePhase("running", [], [], [])).toBe("starting");
    expect(estimatePhase("running", [], [])).toBe("starting");
  });
});

describe("getTaskStatus(poll) — ask の受信と blockedReasons", () => {
  const checkEnvelope = {
    ok: true,
    result: {
      runId: "run_a781f51d4c91",
      messages: [
        {
          id: "msg_9342c625c55d",
          run_id: "run_a781f51d4c91",
          from_handle: "dispatch:disp_cmd",
          to_handle: "run:run_a781f51d4c91",
          subject: "Question",
          type: "question",
          thread_id: "msg_9342c625c55d",
          payload:
            '{"taskId":"task_3208dcf22c18","dispatchId":"disp_cmd","question":"README を更新してよいか","options":["approve","reject"]}',
          created_at: "2026-10-22T01:59:16Z",
          delivered_at: null,
        },
      ],
      count: 1,
      acknowledged: null,
    },
  };

  it("asks と kind: ask の blockedReasons を返し、phase は decision_gate", async () => {
    const { client, calls } = createFakeClient({
      taskList: { ok: true, result: { tasks: [{ id: "task_3208dcf22c18", status: "dispatched" }] } },
      check: checkEnvelope,
    });
    const view = await getTaskStatus(client, { taskId: "task_3208dcf22c18", run: "run_a781f51d4c91" });
    expect(view["phase"]).toBe("decision_gate");
    expect(view["asks"]).toEqual([
      expect.objectContaining({
        messageId: "msg_9342c625c55d",
        question: "README を更新してよいか",
        options: ["approve", "reject"],
        taskId: "task_3208dcf22c18",
      }),
    ]);
    const reasons = view["blockedReasons"] as JsonObject[];
    expect(reasons.find((reason) => reason["kind"] === "ask")).toMatchObject({
      kind: "ask",
      role: "commander",
      taskId: "task_3208dcf22c18",
      detail: { messageId: "msg_9342c625c55d", options: ["approve", "reject"] },
    });
    // check は --run + --peek + --types question で読む(既読に触れない)
    const checkCall = calls.find((call) => call.startsWith("check:"));
    expect(checkCall).toContain('"run":"run_a781f51d4c91"');
    expect(checkCall).toContain('"mode":"peek"');
    expect(checkCall).toContain('"types":["question"]');
  });

  it("check が失敗しても poll を壊さず warnings に留める", async () => {
    const { client } = createFakeClient({
      taskList: { ok: true, result: { tasks: [{ id: "task_3208dcf22c18", status: "dispatched" }] } },
      checkThrows: new OrcaCommandError(
        { code: "timeout", message: "orca orchestration check timed out" },
        { ok: false, args: ["orchestration", "check"], exitCode: 1, stdout: "", stderr: "" },
      ),
    });
    const view = await getTaskStatus(client, { taskId: "task_3208dcf22c18", run: "run_a781f51d4c91" });
    expect(view["asks"]).toEqual([]);
    expect((view["warnings"] as string[]).join("|")).toContain("ask の受信確認(check)に失敗");
  });

  // 2026-10-31 実測: 旧実装は check の consumer_fenced / run_required を runMutation で run-use 復旧し、
  // 他人の Run を poll しただけで呼び出し元ターミナルがその Run の coordinator を奪った。
  it.each([
    ["consumer_fenced", "This coordinator terminal is bound to run_other, not run_a781f51d4c91."],
    ["run_required", "No Run is bound. Use orchestration run-create or run-use first."],
  ])("check が %s でも poll は run-use で担当を奪わず warnings に留める", async (code, message) => {
    const { client, calls } = createFakeClient({
      taskList: { ok: true, result: { tasks: [{ id: "task_3208dcf22c18", status: "dispatched" }] } },
      checkThrows: new OrcaCommandError(
        { code, message },
        { ok: false, args: ["orchestration", "check"], exitCode: 1, stdout: "", stderr: "" },
      ),
    });
    const view = await getTaskStatus(client, { taskId: "task_3208dcf22c18", run: "run_a781f51d4c91" });
    expect(view["asks"]).toEqual([]);
    expect(calls.some((call) => call.startsWith("runUse:"))).toBe(false);
    expect(calls.filter((call) => call.startsWith("check:"))).toHaveLength(1);
    expect((view["warnings"] as string[]).join("|")).toContain("Run run_a781f51d4c91 の担当ではない");
  });

  // 2026-10-22 E2E 実測: reply の後も ask 行はしばらく peek に残る(完了 task 直後の poll で
  // asks=1)ので、asker task が終端なら外さないと poll ループが同じ ask に 2 回返信してしまう
  // (実測: 2 回目の reply も duplicate: false / answer_message_id: null で通った)。
  it("asker task が終端なら ask を外し warnings に残す(同じ ask への 2 回目の返信の防止)", async () => {
    const { client } = createFakeClient({
      taskList: {
        ok: true,
        result: { tasks: [{ id: "task_3208dcf22c18", status: "completed", assignee_handle: null }] },
      },
      check: checkEnvelope,
    });
    const view = await getTaskStatus(client, { taskId: "task_3208dcf22c18", run: "run_a781f51d4c91" });
    expect(view["asks"]).toEqual([]);
    expect(view["phase"]).not.toBe("decision_gate");
    const warnings = view["warnings"] as string[];
    expect(warnings.join("|")).toContain("asks から外しました");
    expect(warnings.join("|")).toContain("task_3208dcf22c18");
  });

  // 2026-11-07 / 11-08 実測: reply 後も ask 行は unread のまま残り、回答は asker の dispatch 受信箱に
  // read: 0 / delivered_at: null で止まった(Orca が子 Run の coordinator を兼ねる asker に配達しない)。
  const answerRow = (read: number): JsonObject => ({
    id: "msg_answer",
    run_id: "run_a781f51d4c91",
    from_handle: "run:run_a781f51d4c91",
    to_handle: "dispatch:disp_cmd",
    subject: "Re: Question",
    body: "approve",
    type: "status",
    thread_id: "msg_9342c625c55d",
    payload: null,
    read,
    created_at: "2026-11-08T10:07:01Z",
    delivered_at: read === 1 ? "2026-11-08T10:08:00Z" : null,
  });

  it("回答済み・未読の ask は asks から外し ask_undelivered(phase は decision_gate にしない)", async () => {
    const { client, calls } = createFakeClient({
      taskList: { ok: true, result: { tasks: [{ id: "task_3208dcf22c18", status: "dispatched" }] } },
      check: checkEnvelope,
      inbox: { "dispatch:disp_cmd": [answerRow(0)] },
    });
    const view = await getTaskStatus(client, { taskId: "task_3208dcf22c18", run: "run_a781f51d4c91" });
    expect(view["asks"]).toEqual([]);
    expect(view["phase"]).not.toBe("decision_gate");
    expect(view["undeliveredAsks"]).toEqual([
      expect.objectContaining({ messageId: "msg_9342c625c55d", delivery: "undelivered" }),
    ]);
    const reasons = view["blockedReasons"] as JsonObject[];
    expect(reasons.some((reason) => reason["kind"] === "ask")).toBe(false);
    expect(reasons.find((reason) => reason["kind"] === "ask_undelivered")).toMatchObject({
      role: "commander",
      detail: {
        messageId: "msg_9342c625c55d",
        recoveryCommand: "orca orchestration ask --resume msg_9342c625c55d --json",
      },
    });
    expect(view["nextAction"]).toContain("orca_reply_message をもう一度呼ばない");
    expect(view["attentionRequired"]).toBe(true);
    // asker の dispatch 受信箱を --full で読む(read / thread_id が要る)。変更系は呼ばない
    expect(calls).toContain('inbox:{"terminal":"dispatch:disp_cmd","full":true}');
    expect(calls.some((call) => call.startsWith("runUse:"))).toBe(false);
  });

  it("回答済み・既読の ask は asks から外して warnings に残す", async () => {
    const { client } = createFakeClient({
      taskList: { ok: true, result: { tasks: [{ id: "task_3208dcf22c18", status: "dispatched" }] } },
      check: checkEnvelope,
      inbox: { "dispatch:disp_cmd": [answerRow(1)] },
    });
    const view = await getTaskStatus(client, { taskId: "task_3208dcf22c18", run: "run_a781f51d4c91" });
    expect(view["asks"]).toEqual([]);
    expect(view["undeliveredAsks"]).toEqual([]);
    expect(view["phase"]).not.toBe("decision_gate");
    expect((view["warnings"] as string[]).join("|")).toContain("asker が回答を受け取っている");
  });

  it("asker の受信箱に回答が無ければ従来どおり pending の ask", async () => {
    const { client } = createFakeClient({
      taskList: { ok: true, result: { tasks: [{ id: "task_3208dcf22c18", status: "dispatched" }] } },
      check: checkEnvelope,
      inbox: { "dispatch:disp_cmd": [] },
    });
    const view = await getTaskStatus(client, { taskId: "task_3208dcf22c18", run: "run_a781f51d4c91" });
    expect(view["phase"]).toBe("decision_gate");
    expect((view["asks"] as JsonObject[]).map((ask) => ask["messageId"])).toEqual(["msg_9342c625c55d"]);
  });

  it("asker の受信箱が読めなくても poll を壊さず pending の ask として残す", async () => {
    const { client } = createFakeClient({
      taskList: { ok: true, result: { tasks: [{ id: "task_3208dcf22c18", status: "dispatched" }] } },
      check: checkEnvelope,
      inboxThrows: new Error("inbox timed out"),
    });
    const view = await getTaskStatus(client, { taskId: "task_3208dcf22c18", run: "run_a781f51d4c91" });
    expect(view["phase"]).toBe("decision_gate");
    expect((view["asks"] as JsonObject[]).length).toBe(1);
    expect((view["warnings"] as string[]).join("|")).toContain("ask の回答配達の確認");
  });

  // ask の taskId が呼び出し Run の task-list に無い(sub-run 由来)なら、asker の
  // 終端判定ができないので残す(回答を待っている可能性を捨てない)。
  it("asker task が呼び出し Run に現れない(sub-run 由来)なら ask を残す", async () => {
    const subAskEnvelope: JsonObject = {
      ok: true,
      result: {
        runId: "run_a781f51d4c91",
        messages: [
          {
            id: "msg_sub_ask",
            thread_id: "msg_sub_ask",
            type: "question",
            from_handle: "dispatch:disp_sub",
            to_handle: "run:run_a781f51d4c91",
            subject: "Question",
            payload: '{"taskId":"task_sub_worker","dispatchId":"disp_sub","question":"承認は?","options":["approve"]}',
          },
        ],
        count: 1,
        acknowledged: null,
      },
    };
    const { client } = createFakeClient({
      taskList: {
        ok: true,
        result: { tasks: [{ id: "task_cmd", status: "dispatched", assignee_handle: "term_cmd" }] },
      },
      check: subAskEnvelope,
    });
    const view = await getTaskStatus(client, { taskId: "task_cmd", run: "run_a781f51d4c91" });
    expect((view["asks"] as JsonObject[]).map((ask) => ask["messageId"])).toEqual(["msg_sub_ask"]);
  });
});

describe("replyMessage — ask への回答(実測経路: reply でブロックが解ける)", () => {
  const messageRow: JsonObject = {
    id: "msg_1",
    thread_id: "msg_1",
    type: "question",
    run_id: "run_caller",
    from_handle: "dispatch:disp_cmd",
    to_handle: "run:run_caller",
    subject: "Question",
    payload:
      '{"taskId":"task_cmd","dispatchId":"disp_cmd","question":"よいか","options":["approve","reject"]}',
  };

  function makeReplyClient(options: {
    check?: JsonObject;
    replyThrows?: Error;
    reply?: JsonObject;
    taskList?: JsonObject;
    /** 指定したときだけ dispatchShow / runList を生やす(asker の配達経路の事後確認)。 */
    dispatchShow?: JsonObject;
    runList?: JsonObject;
  } = {}) {
    const calls: string[] = [];
    const client = {
      ...(options.dispatchShow !== undefined
        ? {
            dispatchShow: async (task: string) => {
              calls.push(`dispatchShow:${task}`);
              return options.dispatchShow;
            },
          }
        : {}),
      ...(options.runList !== undefined
        ? {
            runList: async (input: JsonObject) => {
              calls.push(`runList:${JSON.stringify(input)}`);
              return options.runList;
            },
          }
        : {}),
      check: async (input: JsonObject) => {
        calls.push(`check:${JSON.stringify(input)}`);
        return options.check ?? { ok: true, result: { runId: "run_caller", messages: [messageRow], count: 1 } };
      },
      reply: async (input: JsonObject) => {
        calls.push(`reply:${JSON.stringify(input)}`);
        if (options.replyThrows !== undefined) {
          throw options.replyThrows;
        }
        return (
          options.reply ?? {
            ok: true,
            result: {
              answer_message_id: "msg_answer",
              answer_body: input["body"],
              duplicate: false,
              mutation: { requestId: "r", replayed: false },
            },
          }
        );
      },
      taskList: async (input: JsonObject) => {
        calls.push(`taskList:${JSON.stringify(input)}`);
        return options.taskList ?? { ok: true, result: { tasks: [{ id: "task_cmd", status: "dispatched" }] } };
      },
      runUse: async (runId: string) => {
        calls.push(`runUse:${runId}`);
        return { ok: true, result: { run: { id: runId } } };
      },
    } as unknown as OrcaClient;
    return { client, calls };
  }

  it("点検のうえ reply を 1 回呼び、answer を正規化して返す", async () => {
    const { client, calls } = makeReplyClient();
    const result = await replyMessage(client, {
      messageId: "msg_1",
      body: "approve",
      run: "run_caller",
      taskId: "task_cmd",
    });
    expect(result).toMatchObject({
      ok: true,
      messageId: "msg_1",
      threadId: "msg_1",
      answerMessageId: "msg_answer",
      answerBody: "approve",
      duplicate: false,
      taskId: "task_cmd",
      runId: "run_caller",
    });
    // 点検(check --all → taskList で部分木確認)→ reply の順。check は既読に触れない
    expect(calls[0]).toContain('"mode":"all"');
    const replyCall = calls.find((call) => call.startsWith("reply:"));
    expect(replyCall).toContain('"id":"msg_1"');
    expect(replyCall).toContain('"body":"approve"');
    expect(calls.filter((call) => call.startsWith("reply:")).length).toBe(1);
  });

  // 2026-11-07 / 11-08 実測: asker(Commander)が子 Run の coordinator を兼ねると、Orca は回答を配達しない。
  it("asker が Run を coordinate していれば warnings と nextAction で --resume を案内する", async () => {
    const { client, calls } = makeReplyClient({
      dispatchShow: { ok: true, result: { dispatch: { id: "disp_cmd", assignee_handle: "term_cmd" } } },
      runList: {
        ok: true,
        result: {
          runs: [
            { id: "run_caller", coordinator_handle: "term_mcp" },
            { id: "run_child", coordinator_handle: "term_cmd" },
          ],
        },
      },
    });
    const result = await replyMessage(client, { messageId: "msg_1", body: "approve", run: "run_caller" });
    expect(result["delivery"]).toEqual({
      askerMailbox: "dispatch:disp_cmd",
      askerHandle: "term_cmd",
      askerCoordinatedRuns: ["run_child"],
      wakeLikelyBlocked: true,
    });
    expect((result["warnings"] as string[]).join("|")).toContain("Run run_child の coordinator を兼ねています");
    expect(result["nextAction"]).toContain("orca orchestration ask --resume msg_1 --json");
    // 事後確認は reply の後で、読み取りだけ(run-use しない)
    const replyIndex = calls.findIndex((call) => call.startsWith("reply:"));
    expect(calls.findIndex((call) => call.startsWith("dispatchShow:"))).toBeGreaterThan(replyIndex);
    expect(calls.some((call) => call.startsWith("runUse:"))).toBe(false);
  });

  it("asker が Run を coordinate していなければ wakeLikelyBlocked: false で nextAction を付けない", async () => {
    const { client } = makeReplyClient({
      dispatchShow: { ok: true, result: { dispatch: { id: "disp_cmd", assignee_handle: "term_cmd" } } },
      runList: { ok: true, result: { runs: [{ id: "run_caller", coordinator_handle: "term_mcp" }] } },
    });
    const result = await replyMessage(client, { messageId: "msg_1", body: "approve", run: "run_caller" });
    expect((result["delivery"] as JsonObject)["wakeLikelyBlocked"]).toBe(false);
    expect(result["warnings"]).toEqual([]);
    expect(result["nextAction"]).toBeUndefined();
  });

  it("配達経路が確認できなくても reply の成功は変えず warnings に残す", async () => {
    const { client } = makeReplyClient();
    const result = await replyMessage(client, { messageId: "msg_1", body: "approve", run: "run_caller" });
    expect(result["ok"]).toBe(true);
    expect((result["delivery"] as JsonObject)["wakeLikelyBlocked"]).toBeNull();
    expect((result["warnings"] as string[]).join("|")).toContain("配達経路を確認できませんでした");
  });

  it("messageId が指定 Run の受信箱に無ければ ask_not_found(変更ゼロ)", async () => {
    const { client, calls } = makeReplyClient({
      check: { ok: true, result: { runId: "run_caller", messages: [], count: 0 } },
    });
    const error = await replyMessage(client, { messageId: "msg_other", body: "approve", run: "run_caller" }).catch(
      (e) => e,
    );
    expect(error).toBeInstanceOf(JobError);
    expect((error as JobError).code).toBe("ask_not_found");
    expect(calls.some((call) => call.startsWith("reply:"))).toBe(false);
  });

  it("payload.taskId が指定 task(と部分木)に属さなければ ask_task_mismatch(変更ゼロ)", async () => {
    const { client, calls } = makeReplyClient();
    const error = await replyMessage(client, {
      messageId: "msg_1",
      body: "approve",
      run: "run_caller",
      taskId: "task_root",
    }).catch((e) => e);
    expect(error).toBeInstanceOf(JobError);
    expect((error as JobError).code).toBe("ask_task_mismatch");
    expect(calls.some((call) => call.startsWith("reply:"))).toBe(false);
  });

  it("sub-run の worker からの ask(task-list に現れない)は taskId を外せば解決できる", async () => {
    const { client, calls } = makeReplyClient({
      check: {
        ok: true,
        result: {
          runId: "run_caller",
          messages: [
            {
              id: "msg_sub",
              thread_id: "msg_sub",
              type: "question",
              payload: '{"taskId":"task_sub_worker","question":"sub の確認"}',
            },
          ],
        },
      },
    });
    const result = await replyMessage(client, { messageId: "msg_sub", body: "approve", run: "run_caller" });
    expect(result["taskId"]).toBe("task_sub_worker");
    expect(calls.some((call) => call.startsWith("reply:"))).toBe(true);
  });

  it("reply が consumer_fenced でも run-use して 1 回再試行する", async () => {
    const calls: string[] = [];
    let attempts = 0;
    const client = {
      check: async (input: JsonObject) => {
        calls.push(`check:${JSON.stringify(input)}`);
        return { ok: true, result: { runId: "run_caller", messages: [messageRow], count: 1 } };
      },
      reply: async (input: JsonObject) => {
        calls.push(`reply:${JSON.stringify(input)}`);
        attempts += 1;
        if (attempts === 1) {
          throw new OrcaCommandError(
            {
              code: "consumer_fenced",
              message: "This coordinator terminal is bound to run_other, not run_caller.",
            },
            { ok: false, args: ["orchestration", "reply"], exitCode: 1, stdout: "", stderr: "" },
          );
        }
        return { ok: true, result: { answer_message_id: "msg_answer", answer_body: "approve", duplicate: false } };
      },
      taskList: async (input: JsonObject) => {
        calls.push(`taskList:${JSON.stringify(input)}`);
        return { ok: true, result: { tasks: [] } };
      },
      runUse: async (runId: string) => {
        calls.push(`runUse:${runId}`);
        return { ok: true, result: { run: { id: runId } } };
      },
    } as unknown as OrcaClient;

    const result = await replyMessage(client, {
      messageId: "msg_1",
      body: "approve",
      run: "run_caller",
    });
    expect(result["answerMessageId"]).toBe("msg_answer");
    // run-use の直後に再試行が続く
    const runUseIndex = calls.findIndex((call) => call.includes("runUse:"));
    expect(runUseIndex).toBeGreaterThan(0);
    expect(calls[runUseIndex + 1]).toContain("reply:");
  });
});

describe("classifyAskDelivery — asker 受信箱の回答の配達状態", () => {
  const ask = { id: "msg_q", thread_id: "msg_q", type: "question", from_handle: "dispatch:ctx_1", read: 1 };
  it("回答が無ければ unanswered(ask 行そのものは回答として数えない)", () => {
    expect(classifyAskDelivery("msg_q", [ask])).toBe("unanswered");
    expect(classifyAskDelivery("msg_q", [])).toBe("unanswered");
  });
  it("run: からの同 thread の回答が read: 0 なら undelivered、read: 1 なら received", () => {
    const answer = { id: "msg_a", thread_id: "msg_q", from_handle: "run:run_p", type: "status" };
    expect(classifyAskDelivery("msg_q", [{ ...answer, read: 0 }])).toBe("undelivered");
    expect(classifyAskDelivery("msg_q", [{ ...answer, read: 1 }])).toBe("received");
  });
  it("簡易表示(from / handled)も読める", () => {
    expect(classifyAskDelivery("msg_q", [{ id: "msg_a", thread_id: "msg_q", from: "run:run_p", handled: false }])).toBe(
      "undelivered",
    );
    expect(classifyAskDelivery("msg_q", [{ id: "msg_a", thread_id: "msg_q", from: "run:run_p", handled: true }])).toBe(
      "received",
    );
  });
  it("別 thread の回答は無関係", () => {
    expect(classifyAskDelivery("msg_q", [{ id: "msg_a", thread_id: "msg_other", from_handle: "run:run_p", read: 0 }])).toBe(
      "unanswered",
    );
  });
});

describe("commanderSpec — 座分離と ask 承認の固定文言", () => {
  it("小さい goal は自分で作業してよく、そのときは子 Run を作らない(2026-11-08 E2E: 空の子 Run が残った)", () => {
    const { spec } = commanderSpec({ spec: "goal" }, "run_abc");
    expect(spec).toContain("do it\n   yourself in your own worktree");
    expect(spec).toContain("Doing the work yourself needs no Run");
    expect(spec).toContain("In that case do not create a child Run");
    expect(spec).toContain("Never create a child Run that you will not use.");
    expect(spec).not.toContain("Do all of your work inside your own child Run");
  });

  it("共有 Run の撤廄: 委譲は子 Run の中だけ・親 Run への run-use / mutation 禁止", () => {
    const { spec, leaked } = commanderSpec({ spec: "goal", repo: "id:repo1" }, "run_abc");
    expect(leaked).toEqual([]);
    expect(spec).toContain("Only when you delegate, put all delegated work inside your own child Run");
    expect(spec).toContain("right before your first task-create");
    expect(spec).toContain('never run "run-use --id run_abc"');
    expect(spec).toContain("orca-mcp-parent: run=run_abc task=<your task id>");
    expect(spec).toContain("orca orchestration task-create --run <childRunId> --spec ...");
    expect(spec).toContain("Workers must not create Runs at all");
    // 旧文言(共有 Run 前提・run-use 指示)は残さない
    expect(spec).not.toContain("Reuse that Run");
    expect(spec).not.toContain("Before any run-scoped operation");
  });

  it("fence と binding の扱い(fenced は停止報告、run_required だけ 1 回の再バインド)", () => {
    const { spec } = commanderSpec({ spec: "goal" }, "run_abc");
    expect(spec).toContain('re-bind once with "run-use --id <childRunId>" and\nretry once');
    expect(spec).toContain("Do not fight for the seat");
  });

  it("承認は ask(--to run:<親Run>)で、ゲートを作らせない", () => {
    const { spec } = commanderSpec({ spec: "goal" }, "run_abc");
    expect(spec).toContain("orca orchestration ask --to run:run_abc");
    expect(spec).toContain("--options approve,reject");
    expect(spec).toContain("orca orchestration ask --resume <messageId>");
    // 2026-11-07 / 11-08 実測: Orca は子 Run の coordinator を兼ねる Commander に回答を配達しない。
    // ask はブロック型(--wait / --resume)で自分で読ませ、receipt の "End your turn" に従わせない。
    expect(spec).toContain("--options approve,reject --wait --timeout-ms 540000 --json");
    expect(spec).toContain("orca orchestration ask --resume <messageId> --timeout-ms 540000 --json");
    expect(spec).toContain("Never ask without --wait, and do not end your turn while an ask is pending");
    expect(spec).toContain("Orca does not deliver Dispatch mail (ask answers) to a terminal that\n  coordinates a Run");
    expect(spec).toContain("shell-tool timeout longer than --timeout-ms");
    expect(spec).toContain("Repeat --resume until you get the answer");
    expect(spec).toContain("Do not create gates for human approval");
    expect(spec).toContain("gate-list does not show asks");
    expect(spec).toContain("Never proceed without the answer");
  });
});

describe("releaseTask(後片付け / worker-release)", () => {
  const settledWorker = (dispatchId: string, taskId: string, extra: JsonObject = {}): JsonObject => ({
    dispatchId,
    taskId,
    runId: "run_test",
    workerState: "succeeded",
    terminalState: "retained",
    agentTerminalHandle: `term_${dispatchId}`,
    resource: { retainedReason: null },
    projection: { outcome: "succeeded" },
    ...extra,
  });
  const jobTasks = (rootStatus = "completed"): JsonObject => ({
    ok: true,
    result: {
      tasks: [
        { id: "task_cmd", status: rootStatus, run_id: "run_test" },
        { id: "task_c1", status: "completed", parent_id: "task_cmd", run_id: "run_test" },
        { id: "task_c2", status: "failed", parent_id: "task_cmd", run_id: "run_test" },
        { id: "task_other", status: "completed", run_id: "run_test" },
      ],
    },
  });

  it("走っているジョブは release_job_active で何も変更しない", async () => {
    const { client, calls } = createFakeClient({ taskList: jobTasks("dispatched") });
    await expect(releaseTask(client, { taskId: "task_cmd", run: "run_test" })).rejects.toMatchObject({
      code: "release_job_active",
    });
    expect(calls.some((call) => call.startsWith("workerRelease:"))).toBe(false);
  });

  it("ジョブの settled worker だけを閉じ、解放済み・retain 済み・未 settle・他ジョブには触らない", async () => {
    const { client, calls } = createFakeClient({
      taskList: jobTasks(),
      workerList: {
        ok: true,
        result: {
          workers: [
            settledWorker("d_cmd", "task_cmd"),
            settledWorker("d_c1", "task_c1"),
            settledWorker("d_c2", "task_c2", { workerState: "failed", projection: { outcome: "failed" } }),
            settledWorker("d_old", "task_c1", { terminalState: "released" }),
            settledWorker("d_keep", "task_c1", { resource: { retainedReason: "user_kept" } }),
            // 新しい worktree の worker は既定で keep-open(user_requested)。worker-release で閉じてよい(1.4.250 実測)
            settledWorker("d_open", "task_c2", { resource: { retainedReason: "user_requested" } }),
            settledWorker("d_live", "task_c2", { workerState: "running", terminalState: "active", projection: {} }),
            settledWorker("d_other", "task_other"),
          ],
        },
      },
    });
    const result = await releaseTask(client, { taskId: "task_cmd", run: "run_test" });
    const released = calls.filter((call) => call.startsWith("workerRelease:")).sort();
    expect(released).toEqual(["workerRelease:d_c1", "workerRelease:d_c2", "workerRelease:d_cmd", "workerRelease:d_open"]);
    expect(result["releasedCount"]).toBe(4);
    expect((result["alreadyReleased"] as JsonObject[]).map((row) => row["dispatchId"])).toEqual(["d_old"]);
    const skipped = result["skipped"] as JsonObject[];
    expect(skipped).toContainEqual(expect.objectContaining({ dispatchId: "d_keep", reason: "user_retained" }));
    // user_retained は fullyReleased を落とさないが、件数と warning で目立たせる
    expect(result["retainedByUserCount"]).toBe(1);
    expect((result["warnings"] as string[]).join("|")).toContain("ユーザーが引き取った");
    expect(skipped).toContainEqual(expect.objectContaining({ dispatchId: "d_live", reason: "not_settled" }));
    // 未 settle の worker が残っているので完全な後片付けとは言わない
    expect(result["fullyReleased"]).toBe(false);
  });

  it("cascade: false なら Commander の worker だけを閉じる", async () => {
    const { client, calls } = createFakeClient({
      taskList: jobTasks(),
      workerList: { ok: true, result: { workers: [settledWorker("d_cmd", "task_cmd"), settledWorker("d_c1", "task_c1")] } },
    });
    const result = await releaseTask(client, { taskId: "task_cmd", run: "run_test", cascade: false });
    expect(calls.filter((call) => call.startsWith("workerRelease:"))).toEqual(["workerRelease:d_cmd"]);
    expect(result["fullyReleased"]).toBe(true);
  });

  it("release_unknown は閉じ損ねとして数え fullyReleased: false", async () => {
    const { client } = createFakeClient({
      taskList: jobTasks(),
      workerList: { ok: true, result: { workers: [settledWorker("d_cmd", "task_cmd")] } },
      // 2026-10-31 実測の receipt(pane が消えた Commander の worker)
      workerRelease: {
        d_cmd: {
          dispatchId: "d_cmd",
          state: "release_unknown",
          processAction: "none",
          archive: null,
          lastError: "The recorded terminal no longer resolves; whether its process is gone cannot be proven.",
          recovery: "Inspect with: orca orchestration worker-show --dispatch d_cmd --json — then retry worker-release",
        },
      },
    });
    const result = await releaseTask(client, { taskId: "task_cmd", run: "run_test" });
    expect((result["results"] as JsonObject[])[0]).toMatchObject({
      outcome: "unconfirmed",
      lastError: expect.stringContaining("no longer resolves"),
      recovery: expect.stringContaining("worker-show"),
    });
    expect(result["failedCount"]).toBe(1);
    expect(result["releasedCount"]).toBe(0);
    expect(result["fullyReleased"]).toBe(false);
    expect(result["warnings"] as string[]).toContainEqual(expect.stringContaining("release_unknown"));
  });

  // 2026-10-31 実測: 承認プロンプトに pane で答えた claude Commander は retainedReason: "user_takeover" になり、
  // release は何も閉じずに fullyReleased: true を返した。pane が残ることは retainedByUserCount で伝える。
  it("user_takeover だけのジョブは fullyReleased: true のまま retainedByUserCount で pane の残存を伝える", async () => {
    const { client, calls } = createFakeClient({
      taskList: jobTasks(),
      workerList: {
        ok: true,
        result: { workers: [settledWorker("d_cmd", "task_cmd", { resource: { retainedReason: "user_takeover" } })] },
      },
    });
    const result = await releaseTask(client, { taskId: "task_cmd", run: "run_test" });
    expect(calls.some((call) => call.startsWith("workerRelease:"))).toBe(false);
    expect(result).toMatchObject({ releasedCount: 0, retainedByUserCount: 1, fullyReleased: true });
    expect((result["warnings"] as string[]).join("|")).toContain("pane で承認に答えただけでも");
  });

  // 2026-10-31 実測: codex が PATH に無く readiness で落ちた Commander は cmd だけの pane を残し、Orca は release を勧める。
  it("readiness で落ちて queued のまま残ったタスクの failed worker は閉じる", async () => {
    const { client, calls } = createFakeClient({
      taskList: { ok: true, result: { tasks: [{ id: "task_cmd", status: "pending", run_id: "run_test" }] } },
      workerList: {
        ok: true,
        result: {
          workers: [
            settledWorker("d_cmd", "task_cmd", {
              workerState: "failed",
              projection: { outcome: "failed", liveness: { verdict: "alive" } },
            }),
          ],
        },
      },
      dispatchShow: { ok: true, result: { dispatch: { id: "d_cmd", status: "failed", launch_token_hash: "abc" } } },
    });
    const result = await releaseTask(client, { taskId: "task_cmd", run: "run_test" });
    expect(result["state"]).toBe("queued");
    expect(calls.filter((call) => call.startsWith("workerRelease:"))).toEqual(["workerRelease:d_cmd"]);
    expect(result["fullyReleased"]).toBe(true);
  });

  // dsh 型: launch token 無しで dispatch だけ failed、pane は goal を完走して task-update で報告する(poll の workerReportPending)。
  it("launch token 無しで生きている failed worker は report_pending で閉じない", async () => {
    const { client, calls } = createFakeClient({
      taskList: jobTasks("failed"),
      workerList: {
        ok: true,
        result: {
          workers: [
            settledWorker("d_cmd", "task_cmd", {
              workerState: "failed",
              projection: { outcome: "failed", liveness: { verdict: "live" } },
            }),
          ],
        },
      },
      dispatchShow: { ok: true, result: { dispatch: { id: "d_cmd", status: "failed" } } },
    });
    const result = await releaseTask(client, { taskId: "task_cmd", run: "run_test" });
    expect(calls.some((call) => call.startsWith("workerRelease:"))).toBe(false);
    expect(result["skipped"]).toContainEqual(expect.objectContaining({ dispatchId: "d_cmd", reason: "report_pending" }));
    expect(result["fullyReleased"]).toBe(false);
  });

  // help: retained / release_pending も exit 0 だが閉じたとは限らない(cancel の stop_unknown 誤報と同じ型)。
  it("release_pending と retained は閉じたと数えず、already_released は閉じたと数える", async () => {
    const { client } = createFakeClient({
      taskList: jobTasks(),
      workerList: {
        ok: true,
        result: { workers: [settledWorker("d_cmd", "task_cmd"), settledWorker("d_c1", "task_c1"), settledWorker("d_c2", "task_c2")] },
      },
      workerRelease: {
        d_cmd: { dispatchId: "d_cmd", state: "already_released", archive: { status: "ready" } },
        d_c1: { dispatchId: "d_c1", state: "release_pending" },
        d_c2: { dispatchId: "d_c2", state: "retained", processAction: "none" },
      },
    });
    const result = await releaseTask(client, { taskId: "task_cmd", run: "run_test" });
    expect(result).toMatchObject({ releasedCount: 1, pendingCount: 1, notClosedCount: 1, failedCount: 0, fullyReleased: false });
    const outcomes = Object.fromEntries(
      (result["results"] as JsonObject[]).map((row) => [row["dispatchId"], [row["outcome"], row["archiveStatus"]]]),
    );
    expect(outcomes).toEqual({ d_cmd: ["released", "ready"], d_c1: ["pending", null], d_c2: ["not_closed", null] });
    const warnings = (result["warnings"] as string[]).join("|");
    expect(warnings).toContain("release_pending");
    expect(warnings).toContain("retained");
  });

  // 2026-10-31 実測: worker-release は Run バインドを要求しない(親 Run にバインドした terminal から sub-run の
  // worker を release できた)。runMutation を通すと fenced 時の run-use で他の Run の担当を奪うので通さない。
  it("worker-release が consumer_fenced でも run-use で担当を奪わず、閉じ損ねとして数える", async () => {
    const { client, calls } = createFakeClient({
      taskList: jobTasks(),
      workerList: { ok: true, result: { workers: [settledWorker("d_cmd", "task_cmd")] } },
      workerReleaseThrows: {
        d_cmd: new OrcaCommandError(
          { code: "consumer_fenced", message: "This coordinator terminal is bound to run_other, not run_test." },
          { ok: false, args: ["orchestration", "worker-release"], exitCode: 1, stdout: "", stderr: "" },
        ),
      },
    });
    const result = await releaseTask(client, { taskId: "task_cmd", run: "run_test" });
    expect(calls.some((call) => call.startsWith("runUse:"))).toBe(false);
    expect(calls.filter((call) => call.startsWith("workerRelease:"))).toEqual(["workerRelease:d_cmd"]);
    expect(result["releasedCount"]).toBe(0);
    expect(result["fullyReleased"]).toBe(false);
  });

  it("対象が上限を超えると release_scope_too_large で何も閉じない", async () => {
    const workers = Array.from({ length: 37 }, (_, index) => settledWorker(`d_${index}`, "task_c1"));
    const { client, calls } = createFakeClient({
      taskList: jobTasks(),
      workerList: { ok: true, result: { workers } },
    });
    await expect(releaseTask(client, { taskId: "task_cmd", run: "run_test" })).rejects.toMatchObject({
      code: "release_scope_too_large",
    });
    expect(calls.some((call) => call.startsWith("workerRelease:"))).toBe(false);
  });

  it("verified でない sub-run は閉じずに skippedSubRuns に残す", async () => {
    const { client, calls } = createFakeClient({
      taskList: jobTasks(),
      workerList: { ok: true, result: { workers: [settledWorker("d_cmd", "task_cmd")] } },
      runList: {
        ok: true,
        result: {
          runs: [{ id: "run_sub", coordinator_handle: "term_d_cmd", created_at: new Date().toISOString() }],
        },
      },
    });
    const result = await releaseTask(client, { taskId: "task_cmd", run: "run_test" });
    expect(result["subRunsDiscovered"]).toBe(1);
    expect((result["skippedSubRuns"] as JsonObject[])[0]?.["runId"]).toBe("run_sub");
    expect(calls.filter((call) => call.startsWith("workerRelease:"))).toEqual(["workerRelease:d_cmd"]);
    expect(result["fullyReleased"]).toBe(false);
  });
});

describe("Commander の terminal が閉じた後の sub-run(coordinator_handle: null)", () => {
  // 2026-11-08 E2E 実測: cancel で Commander の terminal が閉じると Orca は sub-run の coordinator_handle を null にする。
  // dispatch 記録の assignee_pane_key / process_incarnation は sub-run root の created_by_* と文字列一致した。
  const marker = "orca-mcp-parent: run=run_caller task=task_cmd 委譲";
  const closedRun: JsonObject = { id: "run_sub", objective: marker, coordinator_handle: null, created_at: "2026-10-13T06:53:49Z" };
  const dispatchPayload: JsonObject = {
    ok: true,
    result: {
      dispatch: {
        id: "disp_cmd",
        assignee_handle: "term_cmd",
        assignee_pane_key: "tab_1:leaf_1",
        process_incarnation: "pty_1:inc_1",
      },
    },
  };

  it("matchSubRuns は handle が null でもマーカーが run / task の両方を指せば拾う", () => {
    const runs: JsonObject[] = [
      closedRun,
      { id: "run_other_task", objective: "orca-mcp-parent: run=run_caller task=task_x", coordinator_handle: null },
      { id: "run_no_task", objective: "orca-mcp-parent: run=run_caller", coordinator_handle: null },
      { id: "run_plain", objective: "plain", coordinator_handle: null },
    ];
    const matched = matchSubRuns(runs, { callerRunId: "run_caller", handles: ["term_cmd"], callerTaskId: "task_cmd" });
    expect(matched.map((run) => run["runId"])).toEqual(["run_sub"]);
    expect(matched[0]).toMatchObject({ coordinatorHandle: null, matchedBy: "marker" });
    // callerTaskId が無ければマーカーでは拾わない(従来どおり)
    expect(matchSubRuns(runs, { callerRunId: "run_caller", handles: ["term_cmd"] })).toEqual([]);
  });

  it("buildDispatchIdentities は dispatch 記録の pane key / incarnation を handle ごとに取り出す", () => {
    expect(buildDispatchIdentities(dispatchPayload).get("term_cmd")).toEqual({
      paneKey: "tab_1:leaf_1",
      incarnation: "pty_1:inc_1",
      source: "dispatch",
    });
  });

  const root: JsonObject = {
    id: "task_sub_root",
    created_by_terminal_handle: "term_cmd",
    created_by_pane_key: "tab_1:leaf_1",
    created_by_process_incarnation: "pty_1:inc_1",
  };
  const base = {
    run: toRunRow(closedRun),
    handles: ["term_cmd"],
    callerRunId: "run_caller",
    callerTaskId: "task_cmd",
    terminals: buildTerminalIdentities({ ok: true, result: { terminals: [] } }),
  };

  it("terminal list に Commander が居なければ dispatch 記録で照合して verified", () => {
    const verdict = classifySubRunOwnership({
      ...base,
      roots: [root],
      dispatchIdentities: buildDispatchIdentities(dispatchPayload),
    });
    expect(verdict.ownership).toBe("verified");
    expect(verdict.cancelEligible).toBe(true);
    expect(verdict.verificationReasons.join("|")).toContain("dispatch 記録の来歴で照合");
    expect(verdict.verificationReasons.join("|")).toContain("coordinator_handle が null");
  });

  it("dispatch 記録が無ければ probable、食い違えば conflicting", () => {
    expect(classifySubRunOwnership({ ...base, roots: [root] }).ownership).toBe("probable");
    const mismatch = new Map([
      ["term_cmd", { paneKey: "tab_9:leaf_9", incarnation: "pty_1:inc_1", source: "dispatch" as const }],
    ]);
    expect(classifySubRunOwnership({ ...base, roots: [root], dispatchIdentities: mismatch }).ownership).toBe(
      "conflicting",
    );
  });

  it("handle が null でマーカーが別の task を指す / root の作成者が Commander でなければ verified にしない", () => {
    const identities = buildDispatchIdentities(dispatchPayload);
    const otherTask = classifySubRunOwnership({
      ...base,
      run: toRunRow({ ...closedRun, objective: "orca-mcp-parent: run=run_caller task=task_x" }),
      roots: [root],
      dispatchIdentities: identities,
    });
    expect(otherTask.ownership).toBe("unverified");
    const foreign = classifySubRunOwnership({
      ...base,
      roots: [{ ...root, created_by_terminal_handle: "term_other" }],
      dispatchIdentities: identities,
    });
    expect(foreign.ownership).toBe("unverified");
  });

  it("handle 一致の Run でもマーカーが別の task を指せば conflicting", () => {
    const verdict = classifySubRunOwnership({
      ...base,
      run: { runId: "run_sub", coordinatorHandle: "term_cmd", objective: "orca-mcp-parent: run=run_caller task=task_x" },
      roots: [root],
      terminals: buildTerminalIdentities({
        ok: true,
        result: {
          terminals: [{ handle: "term_cmd", tabId: "tab_1", leafId: "leaf_1", ptyId: "pty_1", incarnationId: "inc_1" }],
        },
      }),
    });
    expect(verdict.ownership).toBe("conflicting");
  });

  it("poll / result は cancel 後(Commander の terminal が閉じた後)も sub-run の子を出す", async () => {
    const { client, calls } = createSubRunClient({
      runs: [closedRun],
      callerTasks: [
        {
          id: "task_cmd",
          run_id: "run_caller",
          parent_id: null,
          status: "failed",
          result: "cancelled: E2E",
          assignee_handle: null,
          created_at: "2026-10-13 06:50:52",
        },
      ],
    });
    client.terminalList = (async () => ({ ok: true, result: { terminals: [] } })) as unknown as typeof client.terminalList;
    client.dispatchShow = (async (task: string) => {
      calls.push(`dispatchShow:${task}`);
      return task === "task_cmd" ? dispatchPayload : { ok: true, result: { dispatch: null } };
    }) as unknown as typeof client.dispatchShow;
    const view = await getTaskStatus(client, { taskId: "task_cmd", run: "run_caller" });
    expect(view["childCount"]).toBe(1);
    expect((view["subRuns"] as JsonObject[])[0]).toMatchObject({
      runId: "run_sub",
      coordinatorHandle: null,
      ownership: "verified",
      discoverySource: "provenance",
    });
    expect(view["subRunOwnershipComplete"]).toBe(true);
    const result = await getTaskResult(client, { taskId: "task_cmd", run: "run_caller", includeChildren: true });
    expect((result["children"] as JsonObject[]).map((child) => child["taskId"])).toContain("task_sub_root");
  });

  it("release は閉じた Commander の sub-run worker も閉じる(以前は見落として fullyReleased: true)", async () => {
    const now = new Date().toISOString();
    const settled = (dispatchId: string, taskId: string, runId: string): JsonObject => ({
      dispatchId,
      taskId,
      runId,
      workerState: "stopped",
      terminalState: "retained",
      agentTerminalHandle: `term_${dispatchId}`,
      resource: { retainedReason: null },
      projection: { outcome: "failed" },
    });
    const { client, calls } = createFakeClient({
      runList: { ok: true, result: { runs: [{ ...closedRun, created_at: now }] } },
    });
    client.taskList = (async (input: JsonObject) => {
      calls.push(`taskList:${JSON.stringify(input)}`);
      return input["run"] === "run_sub"
        ? {
            ok: true,
            result: { tasks: [{ ...root, run_id: "run_sub", parent_id: null, status: "failed", result: "cancelled: E2E" }] },
          }
        : {
            ok: true,
            result: {
              tasks: [{ id: "task_cmd", run_id: "run_caller", status: "failed", result: "cancelled: E2E", created_at: now }],
            },
          };
    }) as unknown as typeof client.taskList;
    client.workerList = (async (input: JsonObject) => {
      calls.push(`workerList:${JSON.stringify(input)}`);
      return input["run"] === "run_sub"
        ? { ok: true, result: { workers: [settled("d_sub", "task_sub_root", "run_sub")] } }
        : {
            ok: true,
            result: {
              workers: [
                { ...settled("d_cmd", "task_cmd", "run_caller"), agentTerminalHandle: "term_cmd", terminalState: "released" },
              ],
            },
          };
    }) as unknown as typeof client.workerList;
    client.dispatchShow = (async (task: string) => {
      calls.push(`dispatchShow:${task}`);
      return task === "task_cmd" ? dispatchPayload : { ok: true, result: { dispatch: null } };
    }) as unknown as typeof client.dispatchShow;
    const result = await releaseTask(client, { taskId: "task_cmd", run: "run_caller" });
    expect(calls).toContain("workerRelease:d_sub");
    expect(result["state"]).toBe("cancelled");
    expect(result["skippedSubRuns"]).toEqual([]);
    expect(result["fullyReleased"]).toBe(true);
  });
});

describe("taskRowState — orca-mcp の cancel(failed + result \"cancelled: …\")を cancelled に戻す", () => {
  it("failed + cancelled: 接頭辞は cancelled、それ以外の failed は failed のまま", () => {
    expect(taskRowState({ status: "failed", result: "cancelled: E2E cancel 検証" })).toBe("cancelled");
    expect(taskRowState({ status: "failed", result: "boom" })).toBe("failed");
    expect(taskRowState({ status: "completed", result: "cancelled: x" })).toBe("completed");
    expect(taskRowState(undefined)).toBe("unknown");
  });

  it("poll / result は cancel 済みの task を state: cancelled(rawStatus: failed)で返す(2026-11-08 E2E 実測)", async () => {
    const taskList = {
      ok: true,
      result: { tasks: [{ id: "task_test", run_id: "run_test", status: "failed", result: "cancelled: E2E" }] },
    };
    const { client } = createFakeClient({ taskList });
    const view = await getTaskStatus(client, { taskId: "task_test", run: "run_test", includeSubRuns: false });
    expect(view["state"]).toBe("cancelled");
    expect(view["rawStatus"]).toBe("failed");
    expect(view["phase"]).toBe("failed");
    const { client: resultClient } = createFakeClient({ taskList });
    const result = await getTaskResult(resultClient, { taskId: "task_test", run: "run_test", includeSubRuns: false });
    expect(result["state"]).toBe("cancelled");
  });
});
