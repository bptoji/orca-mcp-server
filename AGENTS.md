# AGENTS.md — orca-mcp

このリポジトリは **Orca CLI をラップする MCP サーバー** です。
目的は **コーディングのゴールを Commander エージェントと supervised なマルチエージェントワーカーへ
委譲する、Orca CLI のオーケストレーションゲートウェイ**(`package.json` の description と同じ)。
TypeScript (ESM) + `@modelcontextprotocol/server` (SDK v2) + zod v4 + vitest で構成されます。

## コマンド

| 目的 | コマンド |
| --- | --- |
| 依存インストール | `npm install` |
| 型チェック | `npm run typecheck` |
| ビルド(src → dist) | `npm run build` |
| テスト | `npm test` |
| テスト(watch) | `npm run test:watch` |
| 開発実行(ビルド不要) | `npm run dev` |
| 本番実行 | `npm start`(先に `npm run build` が必要) |

## バージョンとリリース

- 番号は SemVer。正本は `package.json` の `version` だけ(`SERVER_VERSION` は起動時に読む。テストで一致を固定)。
  上げ方の基準は `CHANGELOG.md` の冒頭。
- 機能・修正の PR では `CHANGELOG.md` の「未リリース」に 1 行足す。
- リリース: ブランチで `npm version <patch|minor|major> --no-git-tag-version` → CHANGELOG の「未リリース」を
  `[x.y.z] - 日付` に移し比較リンクを足す → PR をマージ → master で
  `gh release create vX.Y.Z --target master --title vX.Y.Z --notes-file <その版の節>`(タグは GitHub 側で作る)。
- 個人リポジトリなので、コミットのアドレスは `bptoji@mac.com`(リポジトリ単位の git 設定)。マージは `gh pr merge` を使わず
  ブラウザで行う(API のマージはアカウントのプライマリアドレスになる)。

## フォルダ構成と役割

```
src/
  index.ts          # MCP サーバーのエントリ。createServer() で全ツールを登録し stdio / http を分岐
  orca/
    command.ts      # orca CLI を子プロセスで実行する最下層(runOrca / buildArgs / OrcaCommandError)
    client.ts       # OrcaClient: コマンド単位の型付きメソッド。runner 注入可能(テストでモック)
    job.ts          # 非同期 Job API の内部モデル(正規化 + delegateTask / getTaskStatus / getTaskResult / sendMessage / cancelTask / resolveGate / replyMessage)
    schemas.ts      # 各ツールの zod inputSchema
  server/
    config.ts       # 環境変数の解釈(純粋関数)+ 起動可否の判定(ループバック外 + トークン無しは拒否)
    auth.ts         # 静的トークンの OAuthTokenVerifier(SDK の verifyBearerToken に差し込む)
    http.ts         # node:http + Host / Origin / Bearer gate + toNodeHandler(createMcpHandler(...))
  tools/
    result.ts       # 共通の CallToolResult ヘルパー(textResult / errorResult / resultOf)
    job.ts          # orca_delegate_task / orca_get_task_status / orca_get_task_result
    intervene.ts    # orca_send_message / orca_resolve_gate / orca_cancel_task / orca_reply_message / orca_release_task(変更系コマンドはここに集約)
    status.ts       # orca_status          … status
    readiness.ts    # orca_readiness       … status + skills installed の前提チェック(インストールはしない)
    worktrees.ts    # orca_list_worktrees  … worktree list / orca_get_worktree … worktree show
    agents.ts       # orca_list_agents     … worktree ps の agents[] を平坦化
    runs.ts         # orca_list_runs       … orchestration run-list / orca_get_run … run-show
    delegate.ts     # orca_delegate        … task-create + dispatch(未登録の足場)
    message.ts      # orca_message         … send / check / reply / inbox(未登録の足場)
tests/              # vitest。子プロセスを実際に起動しない(モック runner / 偽 client)
scripts/
  e2e.mjs           # 実ランタイム E2E(stdio でサーバーを起動し submit→poll→ask/reply→result→cancel + sweep cancel)
  dsh-tui-launcher.mjs    # dsh worker の既定: dsh-tui を起動して待つだけの最小 launcher
  copilot-launcher.mjs    # copilot worker 用: COPILOT_ALLOW_ALL=true を設定して copilot を起動する最小 launcher
  dsh-acp-worker.mjs      # Orca 注入 → ACP session/prompt に載せ直すブリッジ(ACP 機能が要る時)
  dsh-headless-worker.mjs # Orca 注入 → dsh --profile headless の argv に載せ直すブリッジ(1 タスク 1 プロセス)
docs/
  templates/acp-cordis.patch.example.yml  # dsh acp プロファイル用パッチのテンプレ(IP 等は置かない)
  design/streamable-http-transport.md     # HTTP トランスポートの設計案(実装前にレビューした案)
  design/blocked-reasons.md               # poll の blockedReasons 設計(kind / role の意味)
  design/sub-run-observability.md         # sub-run 観測・取消の実装計画(§7 に実測での是正記録)
```

## 公開 API の設計 — 非同期 Job API(最優先の設計約束)

外部 AI に見せる面は **submit / poll / result の非同期 Job API**。低レベルすぎる API
(`orca_create_worktree` / `orca_start_agent` / `orca_send_terminal` など)は**登録しない**。
内部で worktree 作成やエージェント起動が必要なら、高レベルツールの実装として隠す。

| ツール | 役割 | 内部コマンド |
| --- | --- | --- |
| `orca_delegate_task` | submit(**Commander 専用**) | run-create(未指定時) → task-create(固定 Commander 指示 + goal + repo + constraints) → worker-start `--worktree new-child --name <title または生成名> --agent <commanderAgent>` |
| `orca_get_task_status` | poll | task-list / dispatch-show / worker-list / gate-list / **run-list**(sub-run 照合)/ **check**(呼び出し Run の受信箱から pending の ask を読む。子タスクは task-list の `parent_id` + sub-run の root 照合で拾う)/ **inbox**(asker の dispatch 受信箱で ask 回答の配達を確認) |
| `orca_get_task_result` | result | task-list / dispatch-show / worker-read / **run-list**(`includeChildren: true` で子タスクの result と出力も集約) |
| `orca_send_message` | intervene(非破壊) | `orchestration send`(必要なら run-use でバインド切替) |
| `orca_resolve_gate` | intervene(非破壊 / Human-in-the-loop) | gate-list → `orchestration gate-resolve`(必要なら run-use でバインド切替) |
| `orca_reply_message` | intervene(非破壊 / Human-in-the-loop) | `orchestration check`(--all で点検) → `orchestration reply`(必要なら run-use でバインド切替)→ dispatch-show / run-list(asker が Run を coordinate しているかの事後確認、読み取りのみ) |
| `orca_cancel_task` | intervene(破壊的 / 既定 cascade) | 子孫を**子から順**に worker-stop/abandon → `task-update --status failed` |
| `orca_release_task` | intervene(破壊的 = terminal を閉じる / 既定 cascade) | worker-list(+ verified sub-run)で settled な worker を選ぶ → `orchestration worker-release` |
| `orca_status` | 観測 | `orca status --json` |
| `orca_readiness` | 観測 | `orca status --json` + `orca skills installed --json`(`commanderAgent` で providers まで見る) |
| `orca_list_worktrees` | 観測 | `orca worktree list --json` |
| `orca_get_worktree` | 観測 | `orca worktree show --json` |
| `orca_list_agents` | 観測 | `orca worktree ps --json` |
| `orca_list_runs` | 観測 | `orca orchestration run-list --json`(**run は poll / cancel の境界**。sub-run 発見の唯一の経路) |
| `orca_get_run` | 観測 | `orca orchestration run-show --id --json` |
| `orca_delegate` / `orca_message` | 未登録(足場) | 低レベルすぎるため公開しない |

### `orca_delegate_task` は Commander API だけ(意味を 2 通りにしない)

- 公開 schema は `spec / title / commanderAgent / commanderModel / commanderEffort / constraints / repo / run / deps / parent` のみ。
  `z.strictObject` なので `terminal` / `worktree` / `prompt` / `agent` は **拒否される**。
- このツールは常に Commander を起動する。既存 terminal / worktree への直接 dispatch が必要なら
  内部用の `tools/delegate.ts` を使う(公開しない)。
- `prompt` という語は使わない。Commander へ課する制約は `constraints: string[]` で、
  `COMMANDER_PROMPT` の Constraints 欄に箇条書きで書き込む。
- `COMMANDER_PROMPT` には「orchestration を変更する前に `orca skills get orchestration --full` を
  読み、記憶した CLI 構文を使わない」という Orca 公式の推奨を固定で書き込む。
  さらに **座分離契約**(2026-10-21 実測・設計: `docs/design/run-seat-ownership.md`)を固定で書き込む:
  親 Run は 1 つで seat は呼び出し元のまま(`run-use --id {{runId}}` 禁止)、委譲する作業は Commander が作る
  子 Run に限定(objective に `orca-mcp-parent:` マーカー)、承認は ask(`--to run:{{runId}}`)で
  ゲートを作らせない。`commanderSpec` のテストで文言を固定する。
  **小さい goal は Commander が自分の worktree で作業してよく、そのときは子 Run を作らない**(子 Run は最初の
  task-create の直前に 1 回だけ作る)。2026-11-08 E2E 実測: 旧文言は判断の前に子 Run の作成を指示していたので、
  3 回とも Commander が子 Run を作ってから自分で作業し、空の子 Run が残った(cancel の探索との競合も生んだ)。
  子 Run を持たない Commander は Run を coordinate しないので、ask 回答が配達されない Orca 不具合の条件にも当たらない。
- 作業ワーカーの選択は Commander 側。MCP 側の語彙は `commanderAgent`(= どの Commander を起動するか)。
- **`commanderModel` / `commanderEffort` は `worker-start --model / --effort` にそのまま渡す**(1.4.245)。
  CLI は `--effort requires --model` なので、effort だけの指定は Run / task を作る前に `effort_requires_model` で弾く
  (worker-start で落ちると queued のタスクが残る)。Orca の help: model 対応は Claude / Codex / Cursor /
  Antigravity / Muse(OMP は model のみ)、他のエージェントは自分の設定の model で起動する。指定したときだけ
  receipt の `startOptions.launch`(`requested` / `effective`、worker-show 実測)を応答の `launch` に載せる。
- **`commanderAgent` は Orca 側で設定されたエージェント名のみ**(`worker-start --agent` の制約)。
  実機で `"dsh headless"` は `agent_unconfigured`。launcher 登録前の `dsh`(dsh-tui 直接起動)は
  dispatch `failed`。launcher 登録後は **worker でも Commander でも完走する**(2026-10-08 E2E 実測:
  `readiness ready=true` → `delegate running` → `poll#7 children=1` → `poll#9 completed` →
  `result children=1` → `cancel fullyStopped: true`)。
  非対話の Commander が欲しいなら Orca のエージェント設定(`agentCmdOverrides`、CLI からの設定コマンドは無い)に
  起動コマンドを登録してもらう — MCP 側でエージェント引数を組み込むフラグは無い。
  dsh の既定登録コマンドは `dsh-tui .`(pane 実測)。worker にするには launcher を向ける:
  `node <repo>\scripts\dsh-tui-launcher.mjs`(**既定・推奨**、README 参照)/ ACP 機能が要るなら
  `node <repo>\scripts\dsh-acp-worker.mjs` / `node <repo>\scripts\dsh-headless-worker.mjs`。
- **`dsh --profile acp` は ACP の JSON-RPC stdio サーバー**。Orca のターミナル注入を直接向けると
  `-32700 Parse error` が pane に出て始まらない(実測)。必ずブリッジを挟む。ブリッジは
  `session/request_permission` を `allow_once` で機械応答してよい — **claude / codex の承認停止が
  dsh では発生しない**という唯一の利点がある。応答は
  `{ outcome: { outcome: "selected", optionId } }` / `{ outcome: { outcome: "cancelled" } }`。
  `{ selected: … }` は拒否扱いで tool が `failed` になる(実測)。
- **dsh は agent hooks を持つ**(2026-10-06 以降、`orca agent hooks status` で `installed`)。
  旧記録の「dsh は stdin を 1 バイトも受け取れない / dispatch が `agent_readiness` で failed」は
  hooks 導入前の話。報告は `worker_done` 優先、拒否されたら `task-update` に落ちる。
- **pane に生きたプロセスが立っていない dsh は `agent_readiness` を通れない**(2026-10-08 実測)。
  原因は hooks ではなく **launch token の照合**: 登録コマンドの codex / claude は `dispatch.launch_token_hash` が入り
  `state: ready / stage: input_accepted`、`dsh-tui .` を直接起動する / 既存 pane を `--terminal` で指定する
  状態では token が空で `agent_readiness` 失敗(`terminal_handle_stale` / `timeout`)。
  pane env の token は hooks 側に届く(`last-status.json` の dsh 行と `authorityCommitments`)が
  dispatch 側が照合に使えない。**launcher(下)で解消した**。readiness が落ちる間の報告は
  `task-update` の事後報告になる(`success` は無効。`consumer_fenced` なら自分の terminal だけ
  `run-use --id <run>` で 1 回再バインド)。
- **dsh-tui は注入を受け付けられる**(実測: `dst .` pane へ `terminal send` → pwsh 実行して応答)。
  dsh が動かない原因ではない。readiness が gate するので **dispatch 経由の注入が届かない**だけ。
  `agentCmdOverrides` は `terminal create --command "dsh-tui ."` も差し替える(`dst` 経由は無関係)。
- **ブリッジは起動直後に dsh-tui を先読みで起動し、並行して dispatch を照合する**(2026-10-08 実測)。
  対話 pane はそのまま TUI で作業でき、worker pane は照合が当たった時点で TUI を殺して worker モードに入る
  (`DSH_ACP_LOOKUP_MS` 既定 180 秒。worker の dispatch が見えるのは readiness 失敗後 ~110 秒、
  worker-start 完了 ~170 秒の窓がある)。`ORCA_AGENT_LAUNCH_TOKEN` は**対話 pane にも入る**ので
  判別に使わない(ログのみ)。殺した TUI のマウス追跡 CSI が stdin に漏れるので、
  代替画面/追跡を解除して 1 秒ぶん stdin を drain してから注入を受ける(実測でノイズターン発生)。
  **この状態で `agent_readiness` を通過した**(実測: `state=ready / stage=input_accepted` → `completed`)。
  対話で dsh-tui だけ使いたい人の正解はブリッジを通さない **`dst .`**(エイリアス)。
- **dsh worker の既定は launcher(`scripts/dsh-tui-launcher.mjs`)**(2026-10-08 実測)。dsh-tui を起動して
  終了を待つだけの最小 launcher を `agentCmdOverrides.dsh` に向けると `state: ready / stage: input_accepted`
  (~15 秒)で通過し、注入が TUI に入り、ワークが完走して `worker_done` で settlement される
  (実測: `poll#3 completed` / provenance `worker_report`)。**ACP ブリッジは必須ではない**
  (ブリッジの残る価値は permission 機械応答・MCP 注入・マルチターンセッション・モデル指定)。
  対話で dsh-tui だけ使いたい人の正解はブリッジ/launcher を通さない **`dst .`**(エイリアス)。
- **報告の本体は `worker_done`**。dispatch 生存中の `task-update --status completed` は CLI が拒否する
  (実測: "cannot move to completed while supervised Dispatch … is active")。`task-update` は
  dispatch が無い / 落ちた後の事後報告専用。
- **dsh の LLM はローカルゲートウェイへ設定する**(key 不要)。手宣言ルートで `apiKeyEnv` を省くと
  pi-ai が `No API key for provider` で落とすので、`headers: {Authorization: Bearer local}` で
  通す(pi-ai の `getClientApiKey` が非空 authorization を `"unused"` として採用する)。
- **エージェント側の承認プロンプトが E2E の最大の停止点**(claude / codex とも実測)。
  `orca terminal send` は承認プロンプトへの入力を `agent_prompt_blocked` で拒否するため、
  MCP 側・自動化側から解除できない(人間が UI で答える)。E2E を通すならエージェント側の許可設定を
  先に緩める(Claude: 下記 / Codex: 下記)。
- **codex の承認は `--approve-for-me` で解く**(2026-10-08 実測・本運用)。`agentDefaultArgs.codex` に設定すると
  承認要求が workspace-write sandbox の自動レビューへ流れて停止しない。`approval_policy="never"` +
  `sandbox_mode="workspace-write"` は**逆効果**(コマンドが自動拒否され「blocked by policy」)。
  `--dangerously-bypass-approvals-and-sandbox` は通るが sandbox を完全に外す最終手段。
  `~/.codex/config.toml` の変更は不要(実行後に復元した)。
- **claude の承認は Orca 側の `agentDefaultArgs.claude` で解く**(2026-10-08 実測・worker 完走)。
  `--permission-mode acceptEdits --allowedTools Bash Read Edit Write Glob Grep` で承認停止ゼロ
  (`worker-start ready` → `poll#13 completed`、pane に `⏵⏵ accept edits on`)。セッション限定なので
  claude 全体の設定を変えなくてよい。**`--allowedTools` はツール名そのもの(`Bash`)で許可する**こと:
  `Bash(orca:*)` のプレフィックス指定は複合コマンドの全サブコマンド要求に負けて
  `orca skills get orchestration --full 2>&1 | head -300` が `head` で承認停止した(実測)。
  カンマ区切りは空白を含まないので Orca の引数分割で 1 要素として届く。
  `--permission-mode` の choices は 2.1.293 実機 help で `acceptEdits / auto / bypassPermissions / manual / dontAsk / plan`。
  `~/.claude/settings.json` の `permissions.allow` + `permissions.defaultMode`(実測で完走:
  `Bash(orca:*)` 等 + `acceptEdits`)でも解けるが、**そのマシン全体の claude に効く**ので運用側は
  `agentDefaultArgs` を既定にする。`--dangerously-skip-permissions` / `bypassPermissions` は全面バイパスの最終手段。
- **`--permission-mode auto` はローカルゲートウェイ経由で使えない**(2026-10-08 実測)。pane には
  `⏵⏵ auto mode on` と出る(設定は届く)が、起動時に「this session isn't eligible because your requests go
  through <gateway>」の notice で Enter 待ち(`orca terminal send --text "\n"` は ok:true で解除できる)、
  以降 `The auto-mode safety classifier timed out` / 「Both shells are gated by the same unavailable
  classifier」で shell・Write が gate され続け 28 分 poll しても未完了。ゲートウェイが safeguards contract を
  実装する必要がある。`dontAsk` は未承認を自動拒否(止まらないが仕事も落ちる)。
- **claude の `Login expired` / `Not logged in` は権限ではなく auth 切れ**(2026-10-08 実測)。この状態の worker は
  `dispatched` のまま進まない(pane にエラーが出る)。Orca 側のアカウント紐づけで解消した。pane 側には
  user スコープの `ANTHROPIC_BASE_URL` / `ANTHROPIC_AUTH_TOKEN` が必要(プロセス env スナップショットだと欠ける)。
- **copilot は Commander でも Worker でも完走する**(2026-10-08 E2E 実測・本運用)。
  `agentCmdOverrides.copilot = node` + `agentDefaultArgs.copilot = "…\scripts\copilot-launcher.mjs" --allow-all-tools` で
  `readiness ready=true` → `delegate running` → `poll#2 completed` → `result completed` → `cancel fullyStopped: true`
  (この goal では children=0、分解せずに完走した)。hooks は `orca agent hooks status` で `installed`
  (`~/.copilot/hooks/orca.json`)。
- **copilot の起動停止は folder trust**(2026-10-08 実測)。未設定の worker は `agent_readiness` で
  `Agent startup blocked: agent-trust-workspace` に落ち、pane に
  「Confirm folder trust … Do you trust the files in this folder?」が出る(dispatch 経由の注入が届かない)。
  **解除できるのは env `COPILOT_ALLOW_ALL=true` だけ**だった(実測: pane の確認表示が消える):
  `--add-dir .` / `--allow-all-paths` / `--allow-all-tools` では確認表示は消えず、`trustedFolders` は親ディレクトリを
  信頼しても子 worktree に効かない(完全一致。`copilot config trustedFolders` は `Unknown settings key segment`)。
  値は正確に `true` であることが効く(`1` / `yes` / `on` はツール自動承認だけで trust が残る)。
  `agentDefaultEnv` キーは `orca-data.json` に存在するが(goose の空エントリのみ)UI からの設定経路が
  見つかっていないので、**launcher(`scripts/copilot-launcher.mjs`)で env を設定して起動する**。
- **copilot は共有 skills root を読む**(2026-10-08 実測)。`copilot skill list` の "Personal skills" に
  `orchestration` と `orca-cli` が並び、源は `~/.agents/skills/`。なので `orca_readiness` の
  `SHARED_SKILLS_ROOT_AGENTS` に copilot を含める(dsh と同じ型)。
  `orca skills install --agent copilot` は `Invalid agents: copilot` で exit 1(skills CLI 側の名前は
  `github-copilot`)。`--json` は `--dry-run` のみ対応(実インストールは npx の出力を stream する)。
- **copilot の承認系フラグ**(実機 help 1.0.93): `--allow-tool <tools>`(承認なしで使うツール)/
  `--allow-all-tools`(非対話モードでは必須)/ `--allow-all-paths` / `--allow-all-urls` /
  `--allow-all` = `--yolo`(全面)。設定キーは `defaultPermissionMode`(`manual` / `assisted` / `allow-all`)で、
  `--mode interactive|plan|autopilot`。`banner` は `once` / `always` / `never`。
- **子 worker の深さは Orca 側の設定**(2026-10-08 実測)。既定は `settings.nestedWorkerMaxDepth = 1`
  (`NESTED_WORKER_MAX_DEPTH_DEFAULT`。root coordinator が depth 0、第一世代 worker が depth 1)。
  **MCP が起動する Commander は `worker-start` 経路なので既に depth 1** — その子 worker は depth 2 で
  `nested_worker_depth_exceeded`(応答に `depth 2, max 1` と出る)になり、`new-child` / `new-top-level` /
  `current` のいずれでも起動できない。UI は Settings → Orchestration → "Nested worker depth"(1 以上の整数、
  不正値は 1 にクランプ)。`2` に上げると実測で通った: 分解 goal で `poll#4 children=4` → `poll#7 completed`、
  子タスク 3 件が copilot worker で `succeeded`(並列)、`result children=4` / `filesModified ["README.md"]`。
  1 のままだと Commander は正しく blocked 報告する(`provenance: worker_report` /
  `subject: "Blocked: nested_worker_depth_exceeded"`)ので、E2E の分解 goal は depth 2 で回すこと。
  設定の live 値は `profile-state.db`(sqlite)側にある — `orca-data.json` は export で遅れるため、
  反映確認は DB をコピーして読む(アプリ起動中は本体ファイルが読めない)。
- **`repo` は repo セレクタ**(E2E 実機確認): `id:<repoId>` / `path:<repo home>` は解決できるが、
  worktree の displayName(`name:weever`)や worktree path は `repo_not_found`。repoId は
  `orca worktree current --json` の `result.worktree.repoId`。
- **新しい worktree には `--name` を常に渡す**。1.4.222 では必須だった(2026-10-15 実測:
  `invalid_argument: New worktrees require --name.`)。1.4.245 の help で任意になった
  ("New worktrees without --name get the name Orca gives an unnamed workspace … Servers older than this
  change still require --name.")が、旧サーバー互換と worktree 名の予測可能性のために渡し続ける
  (既存 worktree には逆に creation flags が拒否される)。
  `orca_delegate_task` は `title` をそのまま worktree 名に使い(E2E 実測: 日本語 title の worktree が作れる)、
  `title` を貰えない委譲では `buildWorktreeName` が spec と taskId から短い ASCII 名を作る
  (32 字 + taskId 末尾 4 字の接尾なので、同じ goal を再委譲しても衝突しない)。
- **worker-start の receipt は `failed` と `outcome_unknown` を分ける**(1.4.245 help: "The call exits 0 only
  for ready. Failed or outcome_unknown exits 1 and JSON includes stage/failedStage, setup, effects,
  residualResources, and recovery commands")。`failed` は `startOutcome: "failed"` + 起動設定の見直し、`outcome_unknown` は
  `queued` + `startOutcome: "unknown"` で **再委譲を促さない**(Commander の二重起動になり得る)。
  どちらも receipt の `recovery` / `residualResources` をそのまま応答に添える。
- **readiness で落ちたタスクは Orca 側で `failed` になる**(2026-11-01 実測: codex が PATH に無い起動で receipt 直後の
  task-list が `failed`)。なので `failed` receipt のあとは task-list を読み直し、実際の状態(読めなければ `failed`)と
  `rawStatus` を返す(以前は `queued` と返して poll と食い違い、「まだ始まっていない」に見えた)。
  pane はタスクを一度も実行していない空のシェルとして `reclaimable` で残るので、`nextAction` は
  「poll で `workerReportPending` を確認 → true なら報告待ち(dsh 型)で閉じない / false なら `orca_release_task` で閉じて
  起動設定を直し delegate し直す(worktree は release で消えない)」と案内する。放置しても進まず害も無いが pane は溜まる。
- **`worker-start` だけ transport timeout を 180 秒**(`WORKER_START_TIMEOUT_MS`)。worktree 作成 +
  setup hook + エージェント起動 + 初ターン観測まで同期で走るため、既定 30 秒では SIGKILL される(実測)。
- `queued`(worker-start が起動前に失敗。`agent_unconfigured` / `repo_not_found` など。タスクは `ready` のまま)は放置しても進まない。`nextActionHint` が「delegate し直す / cancel する」を
  明示する(worker / dispatch が 0 件のとき)。

### 非同期の決まり

- **MCP 呼び出しの中でワーカーの完了を待たない。** `orca_delegate_task` は
  `{ taskId, state: "running" }` を返して終わる。30 分ブロックする同期委譲は作らない。
- 完了の監視は呼び出し側の poll。poll は常に短時間で返す(タイムアウトは子プロセス側のみ)。
- submit は**部分成功を返せる**: task-create まで成功したらタスクは生き、
  worker-start 失敗は `warnings` 付きで伝える(例外にしてタスクを消さない)。起動前の失敗は `state: "queued"`、
  readiness の失敗は実際のタスク状態(実測では `failed`)+ `startOutcome: "failed"`。
- 状態は正規化する(`queued/running/blocked/completed/failed/cancelled`)。CLI 生の値は
  `rawStatus` に残す。phase は worker/gate から推定し、根拠が無ければ `starting` に寄せる
  (推定には Commander 配下の child worker も含める)。
- poll は **Commander の配下を見せる**: `children` に**直接の子タスク**(`parent_id` 一致、最大 20 件)と
  その worker の `state` を入れる。子タスクを見るために追加の orca コマンドを足しにいかない
  (task-list 1 回で揃う)。打ち切りは `childCount`(実件数)/ `returnedChildCount` / `childrenTruncated` で正直に伝える。
  **孫以降は `children` に出さない**(その子の poll で見る)。deep chain より並列を Commander Prompt で推奨しているので
  ツール説明に "direct children" と明記する。
- **cancel はジョブ単位(cascade 既定 true)**: 親 Commander だけ止めて子 Worker を走らせたままにしない。
  `collectDescendants` で子孫を post-order(子から順)に並べ、`worker fence → task failed` を各タスクに適用する。
  **2 段階(preflight → mutation)**: 全 target の dispatch を読み切ってから叩く。上限超過(子孫 12 件 /
  1 タスクあたり dispatch 3 件)は**何も変更する前に** `cancel_scope_too_large` /
  `cancel_dispatch_scope_too_large` で断る — silent slice は「一部しか止めていないのに `cancelled: true`」の
  元凶(post-order 末尾の root 漏れ、4 件目の dispatch 生存)。終端状態の子は触らない。
  子タスクの確定失敗は `warnings` に留める。
- **fence の receipt が停止を言い切れないときは失敗として数える**: `worker-stop` は
  `state: "stop_unknown"` / `processAction: "none"` を返し得る(2026-10-14 実測)。成功として数えると
  dispatch は active のままなのに `fullyStopped: true` の誤報になり、後続の `task-update` は
  `task_not_startable`("cannot move to failed while supervised Dispatch … is active")で落ちる。
  `UNCONFIRMED_FENCE_STATES`(`stop_unknown / abandon_unknown / unknown / failed / error`、状態無しを含む)は
  fence 失敗として数え → `cancel_incomplete`(`fullyStopped: false`)。
  **同じ job への `worker-abandon` は `abandoned` を返して完走した**(2026-10-14 実測: stop 版は
  `cancel_incomplete`、abandon 版は `cancelled: true` / `fullyStopped: true` / `residualWorkers: []`)。
- **`fullyStopped` の意味を mode で混同しない**: `stop` 版は receipt の停止確定を要求するので
  `fullyStopped: true` は「全 dispatch が fence され、worker-list の読み直しで生存 worker が無い」。
  `abandon` 版は `worker-abandon` がプロセス停止を主張しないコマンドなので、同じ `fullyStopped: true`でも
  **OS のエージェントプロセス終了は保証しない**(README に明記)。将来分けるなら
  `allDispatchesFenced` / `processTerminationConfirmed` のような別軸のフィールドが正しい
- **Commander(root)の fence 失敗は cancel 成功にしない**: 対象タスクの fence に 1 件でも失敗したら
  `cancel_incomplete`(`state: "partial"` / `cancelled: false` / `fullyStopped: false`)で**対象 task は更新しない**。
  「論理 cancel」と「実プロセス停止」のズレを放置しないため。成功応答には `fullyStopped`(fence 全成功か)を載せる。
- **cancel は確定(task-update)の直前に task を読み直し、自分で終わっていたら上書きしない**(2026-11-08 E2E 実測:
  Commander が `worker_done` で完了した 4 秒後の cancel が、空振りの worker-stop(`resultState: succeeded` /
  `processAction: none`)のあと completed の task を `failed` / `cancelled: …` に書き換えた)。終端なら `tasks[]` に
  `settledBeforeCancel: true` で残し、Commander 自身がそうなら応答は `cancelled: false` + 実際の `state`。
- **release(`orca_release_task`)は終わったジョブの後片付けだけ**(1.4.245 `worker-release`)。完了しても worker の
  terminal は `retained` のまま残る(2026-10-31 実測: `worker-list` の counts が retained 23 / released 9)。
  - 対象タスクが終端でも `queued` でもなければ `release_job_active`(変更ゼロ)。走っているジョブの pane を閉じない。
    readiness で落ちた起動の空 pane は、タスクが `failed` になるので終端として閉じられる(2026-11-01 実測: codex が PATH に無く
    cmd だけの pane が残り、receipt の recovery が "This start created a terminal that never ran the Task. Close it with: …
    worker-release"。release で `released` / `closed_agent_terminal` / `archiveStatus: captured`、2 回目は `alreadyReleased`)。
    `queued` も許すのは保険: 起動前に落ちたタスクは `ready` のまま worker も pane も無く、release は何も閉じずに
    `fullyReleased: true` を返す(同日実測)。pane を持ったまま `queued` になり得るのは worker-start の `outcome_unknown` だけ(未再現)。
  - 対象は cancel と同じ境界(子孫 + **verified な sub-run だけ**)。verified でない sub-run は `skippedSubRuns` に残して触らない
    (cancel のように全体を拒否しない — 閉じる対象は settled な worker だけで、残しても漏れるのは terminal だけ)。
  - 閉じるのは settled(`completed` / `failed`)かつ未解放の worker だけ。`released` は `alreadyReleased`、
    settled でない worker は `skipped`(`not_settled`)、`resource.retainedReason` がある worker は `skipped`
    (`user_retained` — worker-release は worker-retain の例外を**解除して**閉じるので、ユーザーの意図を上書きしない)。
    **ただし `retainedReason: "user_requested"`(keep-open)は閉じる**(`RELEASABLE_RETAINED_REASONS`、2026-11-08 E2E 実測):
    1.4.250 は新しい worktree で起動した worker を既定で keep-open にする(worker-start help)ので、new-child で起動する
    Commander は完了後に必ず `user_requested` で残り、旧判定では release が 1 件も閉じなかった(4 ジョブすべて)。
    worker-release help は "call it … to clear a worker-keep-open"、Orca 本体も `user_requested` は release を進め、
    retained で拒否するのは UI の Keep open(`user_kept`)と引き取り(`user_takeover`)など。
    `user_retained` は `fullyReleased` を落とさないが、pane は残るので `retainedByUserCount` と warning で目立たせる。
    **pane で承認プロンプトに答えただけで `retainedReason: "user_takeover"` になる**(2026-10-31 実測: claude Commander の
    PowerShell 承認に 2 を選んだ worker は完走後も閉じられず、release は `releasedCount: 0` / `fullyReleased: true`)。
  - **生きている failed worker は dispatch-show で launch token を確かめる**(「生きている」は `liveness.verdict` が `live` —
    1.4.245 の実値。旧 fixture の `alive` も受ける。poll の `workerReportPending` も同じ `isLiveVerdict`)。token が無ければ `skipped`(`report_pending`):
    dsh 型は dispatch だけ readiness で失敗し、pane は goal を完走して `task-update` で報告する(poll の
    `workerReportPending` と同じ判定)。dispatch は failed = settled なので worker-release は閉じてしまう。
    dispatch-show が読めないときも閉じない。`report_pending` が残ると `fullyReleased: false`。
  - 上限は 36 件(cancel の 12 × 3)。超過は `release_scope_too_large`(変更ゼロ)。
  - **exit 0 でも閉じたとは限らない**(help: "Only release_unknown exits 1; retained, release_pending, and already_released
    exit 0")。閉じたと数えるのは `released` / `already_released` だけ(`releasedCount`)。`release_pending` は
    `pendingCount`(閉じている途中)、`retained` は `notClosedCount`(terminal を持たない dispatch のほか、引き取られた /
    来歴が証明できない terminal も閉じない)、`release_unknown` / 状態無し / 未知の値と例外は `failedCount`。
    閉じていない行には receipt の `lastError` / `recovery` をそのまま添える。`fullyReleased` は全候補が閉じたと確定し、
    探索漏れ・`skippedSubRuns`・`not_settled` が 0 のときだけ true(cancel の `stop_unknown` 誤報と同じ型を避ける)。
  - **pane が消えた worker は閉じられない**(2026-10-31 実測: 10/24 のジョブの Commander `ctx_c80dc32b748e` は
    `terminal list` に pane が無く `worker-read` も `worker_identity_changed`。release は exit 1 の `release_unknown` /
    `processAction: "none"` / `archive: null` / lastError "The recorded terminal no longer resolves; whether its process
    is gone cannot be proven."、worker-list の terminalState も `release_unknown` に変わった)。
    再試行しても証明できないので、古いジョブの後片付けは `fullyReleased: false` で返るのが正常。
    同じ実測で sub-run `run_f22501f98979` は root が 3 件で `unverified` になり `skippedSubRuns` に回った(触らない。
    当時の判定は root 1 件限定。今は全 root を照合するが、Commander の pane が消えていれば来歴を照合できず `probable` で残る)。
  - **`worker-release` は Run バインドを要求しないので runMutation を通さない**(2026-10-31 実測: 親 Run にバインドした
    terminal から sub-run の stopped worker `ctx_5e6454b01434` を release → `state: released` / exit 0、sub-run の
    `coordinator_handle` / `consumer_generation` は不変)。runMutation を通すと fenced 時の run-use で sub-run の担当を
    Commander から奪い、戻さない。
  - archive は常に取れるとは限らない(同実測: 止まった worker は `processAction: "none"` / `archive.status: "unavailable"`)。
    help の "An inspectable output archive is preserved before the terminal closes" は閉じる terminal があるときの話。
  - 所有確認は terminal list の来歴で、**Commander の terminal を閉じた後は dispatch 記録の来歴で照合する**(2026-11-08 E2E 対応)。
    以前は閉じた後の 2 回目で sub-run が probable に落ち(さらに `coordinator_handle: null` で sub-run 自体が見えなくなり)、
    sub-run の worker を閉じ損ねても `fullyReleased: true` を返していた。
- **result の子集約は明示されたときだけ**: `orca_get_task_result` の既定は Commander だけ。
  `includeChildren: true` で子 10 件・worker-read 8 件まで(応答サイズと CLI 呼び出し数の抑制)。
  子行に `dispatch_id` があれば dispatch-show を足しにいかない。
  **完了 task の `assignee_handle` は task 行から消える**(2026-10-22 E2E 実測: 完了 task 行は
  `assignee_handle: null`)ので、result / cancelTask は handle が無いときだけ `dispatch-show` の
  `assignee_handle`(完了後も残る)で補完する(`commanderHandlesWithDispatch`。無いと完走後の
  result で sub-run の子が `[]` になる実測)。
- `outcome` は `worker_done` 専用: 缺失は `outcome_required`、他種別への付与は `outcome_not_allowed`、
  `dispatchId` 欠けは `dispatch_id_required` で CLI へ叩き合う前に弾く(`--outcome` を client が渡さないと
  CLI 側で worker_done が通らない。CLI は dispatchId も要求する)。
- ジョブ層の語彙は `JobError`(`task_not_found` / `task_id_missing` / `run_create_failed` /
  `outcome_required` / `outcome_not_allowed` / `dispatch_id_required` / `cancel_incomplete` /
  `cancel_scope_too_large` / `cancel_dispatch_scope_too_large` / `gate_not_found` / `gate_run_mismatch` /
  `cancel_ownership_unverified` / `cancel_discovery_incomplete` / `gate_task_mismatch` /
  `ask_not_found` / `ask_task_mismatch` / `effort_requires_model` / `release_job_active` /
  `release_scope_too_large`)。
  CLI 側の語彙(`run_required` など)はそのまま転送する。
- `state: "cancelled"` は **MCP 側の論理状態**(CLI に native status が無い)。実体は
  `status: failed` + `result: "cancelled: <reason>"`。README にその旨を 1 行書く。
  poll / result / children は `taskRowState` でこの組を `cancelled` に戻す(`rawStatus` は `failed` のまま。
  2026-11-08 E2E 実測: 以前は cancel 直後の poll が `failed` を返していた)。
- **ゲートは自分の task に作れない**(2026-10-16 実機): Commander の task は supervised dispatch が生きているので
  `gate-create --task <自分>` は `task_not_startable` で拒否される。承認経路は ask に統一したので
  Commander Prompt はゲートを作らせない(詳細は下の `blockedReasons[]` の項)。`orca_resolve_gate` は
  旧契約のジョブ(sub-run 内の承認用子 task のゲート)との互換用に残す。
- poll の `blockedReasons[]`(設計: `docs/design/blocked-reasons.md`): `kind` は `gate / ask / ask_undelivered / task_report /
  agent_auth / agent_prompt / turn_unobserved / unknown`。`blocked` でも gate が無いことがある(Commander の blocked 報告 = `task-update` の `result`、
  エージェントの承認プロンプト)ので、**`blocked` = `decision_gate` と決めつけない**。pending のゲート**か ask**
  があるときだけ phase は `decision_gate`、無ければ `blocked`。gates は `gate-list --run` で全件取り、対象タスク +
  直接の子タスクに絞る。**gate 行には必ず `runId` を載せる**(行の `run_id` を優先、無いときは照合した Run 名義で補う)。
  `gate-resolve` に `--run` が無く `orca_resolve_gate` は `run` 必須なので、呼び出し側が所属 Run を知れていなければ
  解決に使えない(sub-run のゲートは呼び出し元 Run と違う Run にある)。`blockedReasons` の gate `detail` にも
  `gateId` / `runId` / `options` を入れる。追加の読み取りは `agent_prompt` の `worker-show`(最大 3 worker、並列)と `worker-read`(最大 2 worker)、
  `turn_unobserved` の候補の `worker-read`(最大 2 worker、別枠)だけで、変更系は呼ばない。
- **`turn_unobserved` = 指示文を受け付けたのに作業を始めていない worker**(2026-11-23 実測、Orca 1.4.268 / Codex 0.166.0)。
  Codex を同時に 3 体起動すると 2 体が `worker-start` の receipt `state: outcome_unknown` / `stage: turn_start_unobserved`(exit 1)で返り、
  5 分以上放置しても進まなかった。画面は起動バナーと空の入力欄(`›` だけで、待機中なら出る "Ask Codex to do anything" も出ない)で、
  pane に Enter を 1 回送ると指示文どおりに作業を始めた(Codex が指示文を表示しないまま入力欄に保持している)。単体の起動では再現しない。
  原因は Orca 側(同じ Codex 0.166.0 で 11/09 は正常、11/14 以降に発生。Commander の起動指定は同じ)で、orca-mcp / orca-artifacts は子 worker の入力に関与しない。
  判定は **worker-list の `projection.stage.detail === "turn_start_unobserved"` かつ `activity !== "working"`**(今の状態。完了すると `settled`、
  Enter の後は stage がそのままで activity だけ `working` になる)。worker-show の `effects[]` の `dispatch_input: turn_unobserved` は
  起動時のスナップショットで完了後も残るので**使わない**。止まっている間 `projection.outcome` は `in_progress`(= running に見える)、
  `agentWait` は `null`、attention は立たない。出力末尾は原因の推定にだけ読む: 作業中の表示(`esc to interrupt`)→ 出さない /
  認証エラー → `agent_auth` / 承認プロンプト → `agent_prompt` / Codex の入力欄が空・指示文・`[Pasted Content` → `suspectedCause: submit_missing`
  (pane で Enter を 1 回押す案内)/ それ以外 → `unknown`。phase は `blocked`、`attentionRequired: true`。**MCP から Enter は送らない**
  (`orca terminal send` の help は「ほかのエージェントの入力欄に打ち込まない」。承認プロンプトに Enter が届く事故も避ける)。
  Commander 自身が同じ状態で起動したときは `orca_delegate_task` の warnings に同じ案内を足す(`outcome_unknown` は従来どおり再委譲を促さない)。
  **Copilot は Orca が印を付けずに止まる**(2026-12-05 実測、Orca 1.4.290 / Copilot 1.0.121。長い指示文で Copilot 3 体 + Codex 1 体を同時に起動して
  Copilot 1 体・Codex 1 体が停止): receipt は `ready`、worker-list は `stage.detail: input_accepted` / `activity: done` / `outcome: in_progress`
  のままで、Orca の escalation も来ない(Codex には 1.4.290 から coordinator へ escalation "Worker's brief may not have been submitted" が届く)。
  画面は入力欄の枠(`╻▄▄` / `┃ …` / `╹▀▀`)に `[Paste #1 - 73 lines]`、その上に `! Managed account policy is still loading. …`。Enter で始まった。
  なので `HELD_PROMPT_AGENTS`(copilot / codex)の `input_accepted` で作業していない worker も同じ読み取り枠で入力欄を読み、**指示文が残っているときだけ**
  `turn_unobserved`(`submit_missing`、警告文は `detail.agentNotice`)にする。Copilot の空の入力欄は待機中なので出さない(Codex だけは空でも
  submit_missing — 待機中は placeholder が出る)。**Codex を入れた理由**: 1.4.290 では止まった Codex の receipt が `turn_start_unobserved` でも、
  約 25 秒後の worker-list は `ready` / `input_accepted` に戻る(同日実測。理由は未確認)ので、
  `turn_start_unobserved` だけの判定では見落とす。
- **`agent_auth` = 認証切れの推定**(エージェント共通)。出力末尾を読んだ worker(`turn_unobserved` の候補 + `agent_prompt` の候補)の
  最下部 8 行をエージェント別の文言表(`AGENT_AUTH_PATTERNS`。claude / dsh は実測、codex / copilot は推測)で照合する。
  作業中の画面にはかけない(ツール出力の 401 で誤検知する)。Codex は入力欄(最下部の `›`)を切り分け、残った指示文の中身は見ない。
  エージェント共通の文言(`401 Unauthorized` 等)は入力欄を切り分けられたときだけ使う。承認より先に出す(直さないと進まない)。
  agent 名は worker-list の `projection.provider.id`(1.4.268 は `{ id, model }` のオブジェクト)から取る。
- **`agent_prompt` はまず `worker-show` の `observation.agentWait` で判定する**(1.4.245。形は Orca 本体
  `getTerminalInteractiveWait` の実装で確認: `{source:"hook",since}` / `{source:"prompt-text",reason,since?}` /
  `{source:"title"}`)。object なら attention が立っていなくても `agent_prompt` にして `detail.agentWait` に根拠を載せる。
  `null` は「Orca が見て待ちは無い」なので attention / 文言推定より優先して出さない。**フィールド無しは「見ていない」**
  (help: "never means the worker is not waiting")なので従来の推定(flagged / `activity: waiting` + 出力末尾の文言)に落とす。
  agentWait は terminal から判定するので、terminal を持たない worker には付かない(従来の推定で `--source auto` に落ちる)。
  照会は生存 worker を flagged → waiting → その他の順に最大 3 件。終了済み worker では `observation: {status: "missing"}`(実測)。
- poll は **呼び出し Run の受信箱から pending の ask(`type: question`)を読む**(`orchestration check --run <run>
  --peek --types question`)。**check は Run バインドスコープだが runMutation を通さない** —
  `consumer_fenced` / `run_required` は「このターミナルはその Run の担当ではない」として ask を読まずに
  `warnings` に残す。2026-10-31 実測: 旧実装(runMutation の run-use 復旧)は、他人の Run ID で poll しただけで
  その Run の `coordinator_handle` を呼び出し元ターミナルに書き換え、元の担当から受信箱を奪った。
  引き換えに、同じターミナルから別ジョブを委譲して担当が移ると、前のジョブの ask は poll に出ない(warning で伝える)。応答には `asks[]`(`messageId` = `thread_id` / `question` /
  `options` / `taskId` / `dispatchId` / `fromHandle` / `createdAt`)を載せ、`kind: ask` の `blockedReasons`
  (`detail` に `messageId` / `question` / `options`)を添える。**asker は回答までブロック中**なので、
  ask が pending の asker の worker は `agent_prompt` に出さない(二重掲載の排除)。
  回答は `orca_reply_message({ messageId, body, run })`(asker は `ask --wait`、タイムアウト後は `ask --resume` で自分で読む)。
  asker task の payload.taskId が呼び出し元 Run の task 部分木に属さない sub-run 由来の ask は taskId 点検の外側
  (呼び出し元 Run の task-list に現れない)なので、その場合は `taskId` を外して解決する。
  check の失敗は `warnings` に留めて poll を壊さない。ask の「まだ pending か」の確定は受信箱の unread(peek)
  が根拠 — **ただし reply の後も ask 行はしばらく受信箱に残る**(2026-10-22 E2E 実測: 完了直後の
  poll で `asks=1`、2 回目の reply も `duplicate: false` / `answer_message_id: null` で通った。
  のちに peek / `--all` ともに行は消える)。そのため **asker task がすでに終端
  (`completed` / `failed` / `cancelled`)の ask は `asks[]` と `kind: ask` から外し、
  warnings に記録する**。呼び出し Run の task-list に現れない sub-run 由来の ask は
  判定不能なので残す(回答待ちの可能性を捨てない)。
- **ask の回答は Commander に配達されない — Orca 1.4.250〜1.4.253 の不具合**(2026-11-07 / 11-08 実測 2 件、
  1.4.253 のソース `src/main/runtime/orchestration/mailbox/routing/mailbox-owner.ts` の `resolve()` で確認)。
  terminal が Run を coordinate していると `run:` 受信箱しか見ず、`dispatch:` 宛てのメールを `null` に解決して捨てる。
  座分離契約の Commander は子 Run の coordinator なので必ず該当する。1.4.250 の ask は Dispatch からだと即座に返り
  (`next: "End your turn; Orca wakes you with the answer."`)、Commander がターンを終えると回答は asker の受信箱に
  `read: 0` / `delivered_at: null` のまま残る(ask 行も呼び出し Run で unread のまま = poll は decision_gate のまま)。
  再 reply は `duplicate: true` で届かない。10 月までの ask はブロック型だったので表に出なかった。
  対策は 3 段: (1) `COMMANDER_PROMPT` は ask を `--wait --timeout-ms 540000` で必ずブロックさせ、タイムアウト・中断は
  `--resume` を繰り返させ、receipt の "End your turn" に従わせない(Claude Code の Bash は最大 10 分なので 9 分。
  打ち切られても question は pending のまま残る。`commanderSpec` のテストで固定)。(2) poll は pending に見える ask ごとに
  asker の `inbox --terminal dispatch:<id> --full`(読み取り専用・バインド不要、最大 5 件)で回答行
  (`thread_id` = ask の messageId、`from_handle: run:…`)を探し、`read: 1` なら `asks[]` から外す、未読なら
  `undeliveredAsks[]` / `kind: ask_undelivered`(phase は decision_gate にしない)。(3) `orca_reply_message` は reply 後に
  asker の handle(dispatch-show)を coordinator に持つ Run を run-list で探し、あれば `delivery.wakeLikelyBlocked: true` +
  warnings + `nextAction`。回復は人手で Commander の pane に `ask --resume <messageId>` を頼む(`terminal send` で
  自動入力する機能は作らない — 低レベル API を公開しない方針)。1.4.251 で直ったのは副次要因の
  「Claude Code のプロンプト候補が draft 扱いでメールを保留する」(#38370)だけ。
- poll は worker の `projection.attention.requiresAction` を `attentionRequired` / `attentionNotes`
  (行には `attentionCategories`)として出す。ゲートが pending でないのに止まる典型はエージェント側の
  ツール承認プロンプト(E2E 実測)。Commander Prompt には「答えられない承認待ちで止めない / 親 Run は
  1 つで seat は呼び出し元のまま、委譲する作業は子 Run に限定し(自分で作業するなら子 Run を作らない)`run-use --id {{runId}}` を禁止 /
  深さ・circuit-break・失敗 dispatch・binding 回避で新しい Run を作らない / 承認は ask でゲートを作らせない /
  ask 失敗は承認を進めず停止して人間に依頼する」を固定で書き込む(`commanderSpec` のテストで文言を固定する)。
- 出力は既定で切り詰める(`specPreview` 200 字、worker 出力 4000 字、agents の prompt 200 字)。

## 登録ツール(現状)

`createServer()` は上記 15 個だけを登録する。`delegate.ts` / `message.ts` は足場として
ファイルを残す(テストは生かす)。登録を外したツールのファイルは削除しない。

読み取り・poll 系の決まり:

- 観測ツールの `annotations` は `{ readOnlyHint: true, openWorldHint: false }` 固定。
  `orca_delegate_task` / `orca_cancel_task` / `orca_release_task` は `readOnlyHint: false` + `destructiveHint: true`、
  `orca_send_message` / `orca_resolve_gate` / `orca_reply_message` は `readOnlyHint: false` +
  `destructiveHint: false`。
- 大きな欄は既定で省略する(`orca_list_agents` は `prompt` を 200 文字で切り詰め、
  `lastAssistantMessage` は `full: true` のときだけ)。
- 1 ハンドラーで複数の orca コマンドを呼んでよいのは **poll / result の読み集め**
  (`task-list` + `dispatch-show` + `worker-list` + `gate-list` + `run-list` + **check**〔ask 受信〕 + **inbox**〔ask 回答の配達確認〕 +
  `worker-show`〔agentWait〕/ `worker-read`〔承認プロンプトの出力末尾〕)、
  submit の既定フロー、観測の `orca_readiness`(`status` + `skills installed`)、
  そして **介入ツール(`orca_send_message` / `orca_resolve_gate` / `orca_cancel_task` /
  `orca_reply_message` / `orca_release_task`)だけ**。
  poll / result / 観測ツールが変更系コマンド(task-update / worker-stop / gate-resolve / run-use)を呼ぶことは禁止。
  poll の ask 受信(`check`)も run-use しない(担当でなければ warnings)。`orca_reply_message` の点検は
  介入ツールの一部なので runMutation 経由を許す。
- poll の応答に生の JSON をそのまま入れず、正規化した上で `rawStatus` 等の生値を添える。

### Run バインドと `consumer_fenced`

orca CLI は **呼び出し元ターミナルを 1 つの Run にバインド**する。バインドと違う Run に
対して `task-update` / `send` / `gate-resolve` などをすると `consumer_fenced` で拒否される
(メッセージにバインド中の Run ID が入る)。`runMutation()` がそのときだけ
`run-use --id <run>` でバインドを切り替えて **1 回だけ**再試行する。それ以外で
`run-use` を勝手に呼ばないこと(呼び出し元の pane の状態が変わるため)。

- **バインドが空のターミナルからの `run_required` も同じ手順で復旧する**("No Run is bound.
  Use orchestration run-create or run-use first."、2026-10-14 実測で gate-resolve がこれで落ちた)。
  バインドは pane の実体化で失われる(実測: 委譲成功後に gate-resolve が `run_required` になった)。
  `runMutation` は `consumer_fenced` / `run_required` / "No Run is bound" をまとめて
  `run-use` + 1 回再試行で recovery する(復旧後に gate-resolve が成功した実測あり)。

- **バインドはプロセス共有の状態**。並行リクエストが `run-use` を交互に叩くと、A が切り替えた
  バインドを B が書き換えて A の再試行が別 Run に届く。`runMutation()` は `MutationQueue` で
  **変更系を 1 本に直列化**し、`run-use` + 再試行の並びを他リクエストと挟まない。
  読み取り(task-list / worker-list など)はロックしない。
- `gate-create` / `gate-resolve` には `--run` が無い(Run スコープはバインドで決まる)。
  なので `orca_resolve_gate` の `run` は必須で、`gate-list --run <run>` で対象を読んでから叩く。
  **`run` はゲートの所属 Run**(poll の `gates[].runId`)でなければならない — 行の `run_id` が指定 Run と
  一致しないなら `gate_run_mismatch` で**何も変更する前に**拒否する(`runMutation` が gate 側の Run へ
  binding を切り替え、別 Run のゲートを解決してしまう。実測: ゲートは sub-run にあり呼び出し元 Run は 0 件)。
- **認可の境界を明文化する**: `gate-resolve` は「Run ID と Gate ID を知る誰でも」解決できる CLI 構造で、
  MCP 側は単一ユーザー / 信頼できるクライアント前提の認可を持たない(HTTP で他 PC に公開する運用は
  トークン必須で、承認権限は運用側で確認する)。呼び出し側が「自分の job のゲート」を宣言できる口として
  `orca_resolve_gate` の `taskId`(任意)を持つ — 指定した task と、その `task-create` 部分木に属さない
  ゲートは `gate_task_mismatch` で**変更前に**拒否する(指定なしは点検しない。既存 API との互換性を保つため
  既定の挙動は変えない)。
- **`check` / `reply` も Run バインドスコープ**(2026-10-22 実測: 別 Run にバインドされた terminal から
  `check --run <run>` は `consumer_fenced`)。`orca_reply_message` の点検・reply は
  runMutation 経由で対象 Run への再バインドを 1 回だけ許す(poll の ask 受信は再バインドしない — 上記)(reply は `run` 必須 — 点検で読んだ受信箱の
  Run と reply 先が一致しなければ誤返信になる)。点検は `--all` で読む(実測 2026-10-22: reply 直後も
  回答済みの行はしばらく受信箱に残るので peek / `--all` の差は小さいが、存在点検としては
  どちらでも通る。`--all` は旧記録に合わせた保守)。

### sub-run(Commander が別の Run を作ってしまう事故)の扱い

`task-list` は **Run スコープ**で、Run には parent/child の系譜が無い。Commander が自分の terminal で
`run-create` を叩くと、その sub-run 内の task / worker / gate は呼び出し元 Run の poll・cancel・result から
**完全に invisible** になる(実測: `childCount: 0` のまま Commander が completed になり、cascade cancel が
sub-run の worker を走りたままにした)。設計は `docs/design/sub-run-observability.md`、§7 に実測での是正記録がある。

- **照合キーは `coordinator_handle` だけ**。sub-run の `coordinator_handle` はその Run を作った terminal の
  handle なので、Commander の handle(タスクの `assignee_handle` + worker の `agentTerminalHandle`)と一致する。
  **完了 task は `assignee_handle` が消える**(2026-10-22 E2E 実測)ので、handle が無いときは
  dispatch-show の `assignee_handle` で補完する(`commanderHandlesWithDispatch` — §12・§13 参照)。
  呼び出し元 Run 自身は除外する。
  **`coordinator_handle` が `null` の Run は objective マーカーが呼び出し元の run と task の両方を指すときだけ拾う**
  (2026-11-08 E2E 実測: cancel で Commander の terminal が閉じると Orca は sub-run の `coordinator_handle` を `null` に書き換え
  (`consumer_generation` も進む)、以前はその後の poll が `childCount: 0`、result の子が 0 件、release が sub-run の worker を
  見落としたまま `fullyReleased: true` を返した)。handle は root の `created_by_terminal_handle`(Commander の handle と一致するもの)で代え、
  来歴は下の dispatch 記録で照合する。マーカーだけ・handle だけでは verified にしない。
  修正後の E2E(2026-11-09)で、cancel 後の poll が子 Run `run_b1db5a3fcdf0` を `verified`(`coordinator_handle: null`)で出し、
  release が子 Run の worker `ctx_b6db1dd15b31` まで閉じた(`releasedCount: 2` / `fullyReleased: true`、2 回目は `alreadyReleased` 2 件)。
  対象タスクの `created_at` より **24 分以上前**の Run は除外(terminal 再利用で古い Run が同じ handle を
  持つリスク。task-list はローカル時刻、run-list は UTC なので厳密比較はしない)。照合は最大 `MAX_SUB_RUNS = 3`。
- **sub-run 内の root は `parent_id` では特定できない**。実測では sub-run の子 6 件の `parent_id` は
  sub-run 内で Commander が作った新しい root を指し、呼び出し元 Run の Commander task を指す行は無い。
  root は「`parent_id` がその Run 内に無い + `created_by_terminal_handle` が Commander の handle」で選ぶ。
  **root は複数あり得る**(2026-11-08 実測: 座分離契約の Commander は子 Run に `parent_id: null` の task を横並びで
  6 件作る)。所有判定は全 root を個別に来歴照合し、1 件でも矛盾すれば `conflicting`、全件が 2 系統一致したときだけ
  `verified`、欠けがあれば `probable`(以前は「root が 1 件に特定できない」で `unverified` にしており、
  新契約のジョブの cancel が毎回 `cancel_ownership_unverified` で拒否されていた)。修正後、完了済みジョブの
  sub-run `run_da558107eb37` が `verified`(root 6 件中 6 件で pane key / incarnation 一致)になることを実測で確認。
  **task がまだ無い sub-run(`empty: true`)は cancel / release を塞がない**(2026-11-08 E2E 実測: Commander が子 Run を
  run-create した直後の cancel が「root が見つからない」→ `cancel_ownership_unverified` で拒否され、Commander が走り続けた)。
  止める対象が無いので触らず、cancel は停止後にその Run の worker-list を **task を問わず**読み直して、競合で起動した
  worker があれば `residualWorkers` / `fullyStopped: false` で報告する。release は `skippedSubRuns` に数えない。
  poll / result の `subRunOwnershipComplete` も空の sub-run を未完了に数えない(同日 2 回目の E2E 実測: Commander が子 Run を作ったが使わずに自分で作業し、空の子 Run だけが残った)。
  task はあるが Commander の root が無い sub-run は従来どおり `unverified`(拒否)。
- **探索を走らせる条件は worker / dispatch が 1 件以上あるとき**(queued で探索を走らせない)。
  `childCount == 0` だけを条件にすると、親 Run にも sub-run にも子がある場合に sub-run が落ちる(実測)。
- **run-list / worker-list は cursor でページングする**(実測: `run-list --limit 60` は 60 件 + `nextCursor`、
  `worker-list` は 100 件で `page.hasMore` / `page.nextCursor`)。上限は `MAX_SCAN_PAGES = 5` /
  `MAX_WORKER_PAGES = 3` で、打ち切ったら `subRunScanComplete: false` + warning を出す(1 ページだけ見て「無い」と言わない)。
  ページングは `scanPaged()` に集約し、**完走したかを必ず返す**(`stopReason` は `page_limit` /
  `has_more_without_cursor` / `cursor_repeat` — `hasMore: true` なのに `nextCursor` が無い、同じ cursor が戻る
  異常も打ち切りとして扱う)。worker 側の打ち切りは `subRunWorkerScanComplete: false` に載せ、
  cancel はその場合 `fullyStopped: false` にする(worker 行の取りこぼしはそのまま停止漏れになる)。
- **所有関係は 4 段階で判定し、破壊的操作には `verified` だけ使う**(`classifySubRunOwnership`):
  `verified` = coordinator_handle 一致 + root の `created_by_pane_key`(tabId:leafId)と
  `created_by_process_incarnation`(ptyId:incarnationId)が `terminal list` と一致し矛盾なし、
  `probable` = handle 一致のみ、`unverified` = handle 一致なし / root 0 件、
  `conflicting` = 来歴の矛盾、または objective マーカーが別の Run / 別の task を指す。
  **来歴の照合先は terminal list を優先し、Commander の terminal が無ければ Commander の dispatch 記録に落とす**
  (`buildDispatchIdentities`。dispatch-show の `assignee_pane_key` / `process_incarnation` は terminal が閉じた後も残り、
  root の `created_by_pane_key` / `created_by_process_incarnation` と同じ書式 — 2026-11-08 実測で文字列一致。どちらも Orca が書く値)。
  dispatch-show は Commander の terminal が terminal list に無いときだけ 1 回読む(読み取りのみ)。行には `ownership` /
  `cancelEligible` / `verificationReasons` / `discoverySource` を載せる。
- **objective のマーカーは発見の候補にだけ使う**(書式 `orca-mcp-parent: run=<caller runId> task=<task id>`、
  定数 `SUB_RUN_MARKER_PREFIX`)。誰でも書けるのでマーカー単独で `verified` にしない。来歴と組み合わせて使い、
  呼び出し元 Run と違う Run を指していれば `conflicting`。
- 集約は `includeSubRuns`(既定 true)で、poll / cancel / result すべてに効く。無効化は逃げ道として残す。
  集約で出た子行には必ず `sourceRunId` を載せる(呼び出し元 Run の子と区別するため)。
  `subRunsDiscovered` / `subRuns[]` を応答に載せ、**孫以降は `children` に出さない**(呼び出し元 Run の
  direct children semantics を保つ)。
- **cancel は sub-run の部分木を呼び出し元 Run の Commander より先に止める**(sub-run の worker が
  Commander より生き残ると job が走り続ける)。上限 12 件は sub-run 込みの件数で判定する。
  `task-update` は対象タスクの Run 名義で叩く(`runMutation` は既に Run 名義なので追加の引数で渡す)。
- **cancel の auto 対象は `verified` の sub-run だけ**。検証に失敗した sub-run が 1 件でもあれば
  preflight で `cancel_ownership_unverified` を返し、**破壊的操作を一切行わない**(probable を叩くと
  別 job・別 terminal の worker を止める)。逃げ道は `includeSubRuns: false` / `cascade: false`。
  同一 dispatch は 1 回だけ叩く(`fencedDispatchIds`)。
- **停止後は worker-list を読み直す**(`residualLiveWorkers`)。生存 worker が 1 件でもあれば
  `residualWorkers[]` に載せて `fullyStopped: false`。探索を打ち切った場合も `fullyStopped: false`
  (読み直せない Run は `residualWorkers[]` に `status: "scan_incomplete"` を残す)。
  **読み直せる Run が 1 つも無い**(呼び出し元 Run が特定できない)ときも検証不能なので `fullyStopped: false`。
- **cancel は探索の前提が揃わなければ preflight で断る**(`cancel_discovery_incomplete`、変更ゼロ):
  呼び出し元 Run の worker-list が読めない / ページングを打ち切った / worker がいるのに Commander の
  terminal handle が取れない / sub-run 探索の run-list が読めない / **client に workerList・runList が無い /
  呼び出し元 Run が特定できず worker-list を読めない**。これらは warning に流すだけでは
  「見落とした worker を走りたまま `cancelled: true`」になる(実装当初は worker-list 失敗が
  `captureSubRuns` の結果で上書きされて消えていた)。**「探索機能が走れないので止まらない」は安全側ではない**
  (review11 §4)。逃げ道は `cascade: false` / `includeSubRuns: false`。
- 集約の失敗(run-list 読めず / sub-run の task-list 読めず)は **poll / cancel / result を壊さず `warnings` だけ**添える。
  観測でしかないので cancel では対象を絞る(変更系を sub-run に増やさない)。
- `run-list` / `run-show` は読み取り専用なので poll / result ハンドラーで呼んでよい(AGENTS.md の読み集めの範囲)。
  sub-run 集約で `run-use` 等の変更系を呼ぶことは禁止。

## HTTP トランスポートの決まり(2026-10-08 実装・実測)

既定は **stdio**。`ORCA_MCP_TRANSPORT=http` のときだけ HTTP で立つ(既存の登録経路・挙動は不変)。

- **stateless 既定**。`createMcpHandler((ctx) => createServer())` で **1 リクエスト 1 個の `McpServer`**。
  `Mcp-Session-Id` / session map / transport map は作らない。単一 transport を複数クライアントで共有しない
  (server/transport を共有する形はクロスクライアントの応答漏洩になる — SDK の GHSA-345p-7cg4-v4c7 が同じ型)。
  2025 世代の legacy 経路は SDK 既定の `legacy: "stateless"` に任せる(**GET / DELETE は 405**)。
- **Node ↔ Web Standard の変換を書かない**。`@modelcontextprotocol/node` の `toNodeHandler` を使う
  (SSE の backpressure と 4 MiB 上限の 413 を処理してくれる)。`http.ts` の責務は
  「サーバー生成 + gate 合成 + 起動 / 停止」に留める。
- **401 / 403 を自前で組み立てない**。Bearer は `requireBearerAuth` / `verifyBearerToken` +
  `bearerAuthChallengeResponse`(`WWW-Authenticate` 付き)。`Host` / `Origin` は node 形の guard
  (`hostHeaderValidation` / `originValidation`)が **自分で 403 を回答する**ので、
  `false` を返したらそのリクエストには一切触らないこと。
- **静的トークンの `AuthInfo.expiresAt` は検証時刻 + 3600 秒**。SDK は `expiresAt` 未設定の token を拒否する。
  起動時刻から計算すると長時間起動で自分自身の token が失効する(実装前に気づいた罠)。
- **ループバック外 + トークン無しは listen 前に起動を拒否する**(`http_token_required`)。警告では足りない。
  `0.0.0.0` / 特定 NIC IP への direct bind は非推奨(`ssh -L` / TLS proxy / VPN の内側で使う)。
- **`Host` 許可リストは bind 先と連動する**。特定 NIC IP に bind すると、その IP で叩くクライアントの
  `Host` が許可リストに無いと 403 で全滅する(`missingHostnames` が起動前に警告する)。
  `ssh -L` 経由なら `Host` は `127.0.0.1` のままなので既定の localhost 系で通る。
- **bind 用アドレスと `Host` 許可リスト用 hostname は別の表記**。`normalizeListenHost` は括弧を外す
  (`[::1]` → `::1`)、`normalizeAllowedHostname` は括弧を付ける(`::1` → `[::1]`)。
  `config.host` は **bind 用(`::1`)**、`allowedHosts` / `allowedOrigins` は **許可リスト用(括弧付き)**。
  `server.listen(0, "[::1]")` は Linux の getaddrinfo で `ENOTFOUND`(実測: Windows の Node 24 は通す)。
- **gate は routing より前**(`404` より先に Host → Origin → Bearer)。通さないリクエストに 404 を返さない。
- **リクエスト境界で例外を拾う**(`serve()` の `.catch()`)。未処理の promise 失敗はプロセスを殺す。
  応答未送信なら `500` + JSON-RPC `-32603`、送信済みなら `res.destroy()`。診断は stderr、プロセスは生き続ける。
- `Content-Type` が `application/json` でない要求は **415**(SDK 側が返す)。
- **413 のあと接続が切れることがある**(server が 413 を書いて socket を壊す → `ECONNRESET`)。
  テストはステータス固定にせず「**handler に到達しない**(`orca` が 1 回も叩かれない)+ 同じサーバーが使える」で検証する。
- 検証済み `AuthInfo` は factory まで届く(`createMcpHandler` の context 経由)。stateless でも client 情報を
  リクエスト単位で使える。
- 実測した応答: 4 MiB 超過は **413**(`handler` に到達しない)/ `Host` 不正は **403** `Invalid Host` /
  `Origin` 不正は **403** `Invalid Origin`(`Origin` を出さないクライアントは通る)/
  `Bearer` 以外の scheme と不一致は **401**(`bearer` の大小文字は問わない)/
  `close()` 後は connection refused / 2 クライアント同時で応答が混ざらない(id と本文が対応)。
- **`127.0.0.1` bind は LAN から到達しない**(実測: loopback は 200、LAN IP は接続拒否)。
  別 PC からは `ssh -L 8765:127.0.0.1:8765` が第一選択。
- 新規依存 `@modelcontextprotocol/node`(`^2.1.1`、peer は `@modelcontextprotocol/server: ^2.3.0`、
  内包に `hono` / `@hono/node-server`)。`npm install` が dev 依存を省略する環境では `npm install --include=dev`
  が要る(`npm config get omit` が `dev` の環境で `npm install <pkg>` をすると vitest が消えた実測あり)。
- 設計案は `docs/design/streamable-http-transport.md`。

## 決まりごと

### 心臓部(command.ts)のセキュリティ — 最優先

- **shell 文字列を絶対に作らない。** `exec(\`orca ${userInput}\`)` は command injection。
  実行は `execFile(bin, argvArray)`(`shell: false` 固定)のみを使うこと。
- 引数は常に **argv 配列**。ユーザー入力は 1 要素としてそのまま渡す(エスケープ不要、
  shell に解釈させること自体を避ける)。
- `runOrca` は失敗時に例外を投げず `OrcaCommandResult` を返す:

  ```ts
  interface OrcaCommandResult<T> {
    ok: boolean;
    data?: T;                      // stdout の JSON 解析結果
    error?: { code: string; message: string };        // transport 側の失敗
    orcaError?: { code: string; message: string; data?: unknown }; // CLI が返す ok:false
    args: string[]; exitCode: number; stdout: string; stderr: string;
  }
  const result = await runOrca(["status", "--json"]);
  if (!result.ok) { /* result.error.code で分岐 */ }
  ```

- 失敗コードは `spawn_failed / timeout / max_buffer_exceeded / non_zero_exit / invalid_json` の
  安定した識別子のみ。新しい失敗の形を足すときは型にも追記する。
- **transport と CLI の意味は別軸で持つ。** `error` は終了コード等の分類、`orcaError` は
  stdout の `ok:false` エンベロープが運ぶ CLI 側の理由(`run_required` など)。
  終了コード 0 でも `ok:false` は入り得る(`ok: true` のまま `orcaError` だけ載せる)。
  **逆も実測**: `worker-start` は agent_readiness 失敗時に **ok:true の receipt を出して終了コード 1**
  で抜ける。stdout が `ok:true` エンベロープなら transport 成功として `data` を返し、
  `exitCode` だけ診断値として残す(`isOkEnvelope`)。終了コードを主人にすると
  receipt が丸ごと `non_zero_exit` になり delegate が queued に落とす(E2E 実測)。
- 例外化はクライアント層(`OrcaClient.call`)だけが行う。ツール層は
  `OrcaCommandError.code` を応答に載せて返す。このとき **`orcaError` があれば transport の
  code より優先する**(モデルに `non_zero_exit` より `run_required` を伝える)。
- 失敗はプロトコル例外にせず `isError: true` の CallToolResult で返す
  (`src/tools/result.ts` の `resultOf` を使う)。

### 一般

- **stdout は MCP ワイヤー専用**。ログ・診断は必ず `console.error`(stderr)へ。
  stdout に雑な出力を混ぜるとプロトコルが壊れます。
- orca CLI 呼び出しは `--json` 前提(`buildArgs` が既定で付与)。人間向けテキスト出力の解析はしない。
- 新しいツールは `src/tools/<name>.ts` に `registerXxxTool(server, client)` を書き、
  `src/index.ts` の `createServer()` で登録する。inputSchema は `src/orca/schemas.ts` に置く。
- orca CLI の新しいコマンドは `OrcaClient` にメソッドを追加する。
  引数組み立ては純粋な配列操作(`buildArgs`)に保ち、プロセス起動は `command.ts` の
  `execFile` に集約する(他ファイルで `spawn` / `exec` を使わない)。
- バイナリパスは `ORCA_BIN` 環境変数で上書き可能(既定: PATH 上の `orca`)。
- **リポジトリの文章は日本語で書く**(README・AGENTS.md・`package.json` の description・
  ツールの title/description・テスト名)。`keywords` のような検索タグは英語のままにする。
- ESM なので相対 import は `.js` 拡張子付き(`import { x } from "./client.js"`)。
  型のみ import は `import type`(`verbatimModuleSyntax`)。
- テストは orca ランタイム不要。`CommandRunner` の注入点を使うこと。

## orca CLI 側の前提

### Windows PowerShell 5.1 から JSON 引数を渡す場合

- この節はエージェントがシェルから CLI を実行するときの規則。MCP サーバー内の
  `execFile(bin, argvArray)` には適用せず、argv 配列には通常の JSON をそのまま渡す。
- 実行シェルを `$PSVersionTable.PSVersion` で確認する。Windows PowerShell 5.1 では
  外部コマンドへ渡す JSON の二重引用符が失われるため、内部の `"` を `\"` にした
  文字列を変数に格納して渡す。通常の JSON を変数に入れるだけでは回避できない。
  PowerShell 7 や他のシェルへ、この回避策を一律に適用しない。

  ```powershell
  $gateOptions = '[\"approve\",\"reject\"]'
  orca orchestration gate-create --task <承認用子タスクID> --question 'README.mdへの追記を承認しますか？' --options $gateOptions --json
  ```

- 動的な選択肢は `ConvertTo-Json -Compress` で生成した後、同じ変換を行う。
  この例は単純な文字列配列向けで、複雑な引用符やバックスラッシュを含む値では
  変更系コマンドを呼ぶ前に引数の到達値を確認する。

  ```powershell
  $gateOptions = (@('approve', 'reject') | ConvertTo-Json -Compress).Replace('"', '\"')
  # 読み取りだけの確認。表示される引数に JSON 内の二重引用符が残ることを確認する。
  node -e 'process.stdout.write(process.argv[1])' -- $gateOptions
  # 期待値: ["approve","reject"]
  ```

- CLI が `--options is not valid JSON: its quotes are missing` と表示しても、
  「変数経由で渡す」という案内だけを繰り返さず、この節のエスケープ例を使う。
  選択肢が不要な場合に限り、任意引数の `--options` を省略してよい。
- 承認ゲートの作成失敗を承認と扱わない。再試行回数や介入待ちの指示は引き続き守る。

### ランタイムとコマンド仕様

- 大半のコマンドは起動中の Orca ランタイムを必要とします(未起動なら `orca open`)。
- コマンド仕様の確認は `orca --help` / `orca orchestration <cmd> --help` / `orca agent-context --json`。
- **`task-update` に `--spec` は無い**(実機 1.4.222 help 実測: `--id / --status / --result / --run /
  --from / --retry-request` のみ)。なので delegate 後に spec へ値を焼き込む書き直しはできない。
  `COMMANDER_PROMPT` へ注入できるのは `task-create` の前に決まる値(`{{runId}}`)だけ。
- **`worker-start` には `--run` がある**(実測)。`gate-create` / `gate-resolve` には無い。
  `--name` は 1.4.222 では新しい worktree に必須、1.4.245 で任意(上記。互換のため常に渡す)。
  逆に既存 / current worktree には
  creation flags(`--name` / `--repo` / `--base-branch` / `--display-name` / `--comment` / `--setup`)が拒否される。
- **1.4.245 の差分(2026-10-31 help 実測)**: terminal を持たない worker がある("Not every worker has a
  terminal … `--source terminal` is refused when there is none")ので、poll の承認プロンプト検出は
  `worker-read --source terminal` が失敗したら `auto` で読み直す。`run-use` は "A worker cannot bind its own or
  ancestor Run"(座分離契約を CLI 側も強制)。採用したもの: `worker-start --model / --effort`(`commanderModel` /
  `commanderEffort`)、`worker-show` の `observation.agentWait`(poll の `agent_prompt`)、`worker-release`
  (`orca_release_task`)。未採用: `worker-retain` / `request-show`(`--retry-request` の到達確認)/ `reset` /
  `worktree ps --agent-wait`(公開 API に載せる前に実測する)。
  `coordinator-start` / `coordinator-stop` は retired(本実装は使っていない)。
  `run-list` は `--limit / --cursor`、`run-show` は `--id` を取る。`run-list` の `nextCursor` は
  base64 の keyset(`{createdAt,id}`)で、help 文の「line cursor」とは実体が違う。
- **orchestration コマンドは常に `--full` で呼ぶ**(`OrcaClient.call` の `withFullRecord`)。Orca 1.4.246
  (PR #36498、2026-10-31)から orchestration の `--json` は既定でエージェント向けの簡易表示になり、`--full` で
  従来のプリンタ(1.4.245 までと同じ出力)に戻る。簡易表示は項目を落とすだけでなく、失敗時の `ok` / 終了コード
  (worker-start は簡易表示だと「turn 未観測」でも exit 0、`--full` は ready 以外 exit 1)や envelope も変える。
  2026-11-08 実測(1.4.250)で簡易表示に無かった、orca-mcp が読む項目: `task-list` の `parent_id` / `result` /
  `created_by_*` / `created_at` / `spec`(poll の `childCount: 0`、result 本文が空、sub-run 所有判定不能)、
  `worker-list` の `agentTerminalHandle` / `workerState` / `projection` / `resource` / `page`(attention・
  liveness・`user_retained`・ページング)、`worker-show` の `observation`(`agentWait`)、`run-list` / `run-show` の
  `coordinator_handle`(sub-run 探索が 0 件)、`inbox` の `thread_id` / `read`。`dispatch-show` は差なし。
  修正後、完了済みジョブの poll が `childCount: 6` / sub-run 検出、result が子 6 件の結果を返すことを実測で確認。
  `scripts/dsh-*-worker.mjs` の逆引き(run-list / task-list / dispatch-show)も `--full` を付ける。
  したがって **Orca 1.4.246 以上が前提**(1.4.245 以前は `--full` を未知のフラグとして拒否する)。
  orchestration 以外(`status` / `worktree` / `terminal list` / `skills installed`)には `--full` が無いので付けない。
- **公開サイトの掲載は CLI バージョンに追いつかないことがある。** `worker-abandon` は実機 1.4.220 の
  `orca orchestration --help` に存在する("Fence a worker without claiming its process stopped"、
  資源を残しプロセス/filesystem に触らない)が、公式ドキュメントの掲載有無は別軸。
  新しいコマンドを公開 API に載せる前に**実機で `--help` を確認**し、README にはその根拠を書く。
