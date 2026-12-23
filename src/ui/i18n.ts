/**
 * What the management UI says, in every language it says it in.
 *
 * To add one — Simplified Chinese would be
 * `{ code: "zh", label: "CN", name: "简体中文", locale: "zh-CN" }` — put it in
 * `LANGS` and run `bun run check-types`. Every string that still needs
 * translating fails to compile, so nothing can be missed and no list has to be
 * kept by hand: the header switch and `<html lang>` both follow `LANGS`.
 *
 * `LANGS[0]` is what the UI opens in. The browser's own language is
 * deliberately not consulted: the README and the log lines are English, so a UI
 * that quietly starts in another one is harder to talk about, not easier.
 *
 * Static markup carries `data-i18n` and is translated in place; anything built
 * in JavaScript calls `t()`. Errors coming back from the server are passed
 * through as they are — they name fields, files and hosts the API knows about,
 * and translating them would mean a second protocol between the two halves.
 */

export const LANGS = [
  /** `label` is the switch, `name` names the language in itself. */
  { code: "en", label: "EN", name: "English", locale: "en-GB" },
  { code: "ja", label: "JP", name: "日本語", locale: "ja-JP" },
] as const;

export type Lang = (typeof LANGS)[number]["code"];

type Entry = Record<Lang, string>;

const STRINGS = {
  // Header ------------------------------------------------------------------
  "theme.label": { en: "Theme", ja: "テーマ" },
  "theme.light": { en: "Light", ja: "ライト" },
  "theme.dark": { en: "Dark", ja: "ダーク" },
  "theme.system": { en: "System", ja: "システム" },
  "lang.label": { en: "Language", ja: "言語" },

  // What this machine will start ---------------------------------------------
  "mode.label": { en: "Generation", ja: "生成" },
  "mode.accepting": { en: "Accepting", ja: "受付中" },
  "mode.acceptingNote": {
    en: "Jobs from your job servers run on this machine.",
    ja: "ジョブサーバーからの仕事を実行します。",
  },
  "mode.local": { en: "Not accepting", ja: "受付停止" },
  "mode.localNote": {
    en: "Job servers get nothing. ComfyUI stays up for your own use.",
    ja: "ジョブサーバーからは受け取りません。ComfyUI はそのまま使えます。",
  },
  "mode.paused": { en: "Stopped", ja: "停止" },
  "mode.pausedNote": {
    en: "ComfyUI is shut down. Nothing runs until you pick another.",
    ja: "ComfyUI を終了します。他を選ぶまで何も動きません。",
  },
  "mode.stopConfirm": {
    en: "Stop generation on this machine?\n\nComfyUI is shut down, so anything still generating is lost.",
    ja: "このマシンの生成を停止しますか？\n\nComfyUI を終了するため、生成中のものは失われます。",
  },
  "mode.stopping": { en: "stopping ComfyUI…", ja: "ComfyUI を終了しています…" },
  "mode.needsComfy": {
    en: "start ComfyUI before choosing what it takes on",
    ja: "先に ComfyUI を起動してください",
  },
  "mode.saveFailed": { en: "could not change it", ja: "変更できませんでした" },

  // When jobs are accepted, on top of the mode -------------------------------
  "accept.title": { en: "Accepting jobs", ja: "ジョブの受付" },
  "accept.help": {
    en: "When job servers get work out of this machine. ComfyUI itself is not affected.",
    ja: "ジョブサーバーからの仕事をいつ受けるかの設定です。ComfyUI 自体には影響しません。",
  },
  "accept.pauseFor": { en: "Hold off for", ja: "一時停止" },
  "accept.pause15": { en: "15 min", ja: "15分" },
  "accept.pause30": { en: "30 min", ja: "30分" },
  "accept.pause60": { en: "1 hour", ja: "1時間" },
  "accept.resume": { en: "Resume now", ja: "すぐ再開" },
  "accept.pausedUntil": {
    en: "On hold until {time}, {minutes} min left.",
    ja: "{time} まで停止中です。あと {minutes} 分。",
  },
  "accept.notPaused": { en: "Not on hold.", ja: "一時停止していません。" },
  "accept.schedule": { en: "Every day", ja: "毎日" },
  "accept.scheduleOn": {
    en: "Only accept between these times",
    ja: "この時間帯だけ受け付ける",
  },
  "accept.from": { en: "From", ja: "開始" },
  "accept.to": { en: "To", ja: "終了" },
  "accept.overnight": {
    en: "An end before the start runs overnight — 22:00 to 06:00 is tonight until tomorrow morning.",
    ja: "終了が開始より前なら日をまたぎます。22:00〜06:00 は今夜から翌朝までです。",
  },
  "accept.saved": { en: "saved", ja: "保存しました" },
  "accept.saveFailed": { en: "could not save it", ja: "保存できませんでした" },
  "accept.paused": { en: "on hold {minutes}m", ja: "停止中 あと{minutes}分" },
  "accept.outside": { en: "outside the window", ja: "時間帯外" },
  "accept.gatePaused": {
    en: "Jobs are on hold for another {minutes} min.",
    ja: "あと {minutes} 分はジョブを受けません。",
  },
  "accept.gateSchedule": {
    en: "Outside {from}–{to}, so nothing is claimed.",
    ja: "{from}〜{to} の外なのでジョブは受けません。",
  },

  // How long one run may take -------------------------------------------------
  "limits.title": { en: "Time limits", ja: "時間の上限" },
  "limits.help": {
    en: "A run over either limit is stopped in ComfyUI and reported as failed. Time spent waiting in ComfyUI's queue does not count as running. Leave a box blank for the default.",
    ja: "どちらかを超えた生成は ComfyUI で止め、失敗として報告します。ComfyUI の順番待ちの時間は、生成の時間に数えません。空欄なら既定値を使います。",
  },
  "limits.timeout": { en: "Longest run (minutes)", ja: "生成全体の上限（分）" },
  "limits.stall": {
    en: "Longest without progress (minutes)",
    ja: "進みが止まってよい時間（分）",
  },
  "limits.stallHelp": {
    en: "Loading a model or decoding a video reports no progress until it is done, so keep the limit without progress generous.",
    ja: "モデルの読み込みや動画のデコードは、終わるまで進みを知らせません。「進みが止まってよい時間」は長めにしてください。",
  },
  "limits.invalid": {
    en: "enter whole minutes from 1 to 10080",
    ja: "1〜10080 の整数（分）を入力してください",
  },
  "limits.saved": { en: "saved", ja: "保存しました" },

  // The desktop menu, mirrored by the tray -----------------------------------
  "desktop.title": { en: "Desktop app", ja: "デスクトップアプリ" },
  "desktop.autostart": { en: "Start when the computer starts", ja: "PC 起動時に起動する" },
  "desktop.closeAction": { en: "Closing the window", ja: "ウィンドウを閉じたとき" },
  "desktop.toTray": { en: "Keeps running", ja: "常駐する" },
  "desktop.quit": { en: "Quits", ja: "終了する" },
  "desktop.note": {
    en: "These apply to the desktop app. In a browser tab they do nothing.",
    ja: "デスクトップアプリでのみ効きます。ブラウザのタブでは何も起きません。",
  },
  "desktop.saved": { en: "saved", ja: "保存しました" },
  "desktop.saveFailed": { en: "save failed", ja: "保存できませんでした" },

  // Notifications — the sentence for each event kind the server records ------
  "notify.label": { en: "Notifications", ja: "通知" },
  "notify.enable": { en: "Notify about failures", ja: "失敗や切断を通知する" },
  "notify.unsupported": {
    en: "this browser cannot show notifications",
    ja: "このブラウザは通知に対応していません",
  },
  "notify.blocked": {
    en: "the browser refused — allow notifications for this site",
    ja: "ブラウザに拒否されました。このサイトの通知を許可してください",
  },
  "notify.job-failed": { en: "Job failed: {workflow}", ja: "ジョブ失敗: {workflow}" },
  "notify.upstream-down": {
    en: "Job server not answering: {server}",
    ja: "ジョブサーバー応答なし: {server}",
  },
  "notify.upstream-up": {
    en: "Job server back: {server}",
    ja: "ジョブサーバー復帰: {server}",
  },
  "notify.comfy-crashed": {
    en: "ComfyUI crashed — restarting it",
    ja: "ComfyUI がクラッシュしました。再起動します",
  },
  "notify.comfy-gave-up": {
    en: "ComfyUI keeps crashing — gave up restarting",
    ja: "ComfyUI がクラッシュを繰り返すため、再起動を諦めました",
  },
  "notify.outputs-trimmed": {
    en: "Old outputs deleted: {files} files ({size})",
    ja: "古い出力を削除しました: {files} ファイル（{size}）",
  },

  "notify.models-downloading": {
    en: "Downloading {files} models ({size}) into {dir}",
    ja: "モデル {files} 個（{size}）を {dir} に落とします",
  },
  "notify.environment-updated": {
    en: "ComfyUI environment updated: {name}",
    ja: "ComfyUI の環境を更新しました: {name}",
  },
  "notify.environment-failed": {
    en: "ComfyUI environment could not be updated: {name}",
    ja: "ComfyUI の環境を更新できませんでした: {name}",
  },

  "nav.label": { en: "Sections", ja: "セクション" },
  "nav.workflows": { en: "Workflows", ja: "ワークフロー" },
  "nav.comfyui": { en: "ComfyUI", ja: "ComfyUI" },
  "nav.servers": { en: "Servers", ja: "サーバー" },
  "nav.accepting": { en: "Accepting", ja: "ジョブ受付" },
  "nav.runs": { en: "Runs", ja: "実行履歴" },

  // Status chips ------------------------------------------------------------
  "vitals.comfy": { en: "ComfyUI", ja: "ComfyUI" },
  "vitals.running": { en: "running", ja: "実行中" },
  "vitals.pending": { en: "pending", ja: "待機" },
  "vitals.agent": { en: "agent", ja: "エージェント" },
  "vitals.standalone": { en: "standalone", ja: "単独" },
  "vitals.process": { en: "process", ja: "プロセス" },
  "vitals.access": { en: "access", ja: "アクセス" },
  "vitals.work": { en: "work", ja: "受付" },
  "vitals.memory": { en: "free RAM", ja: "空きメモリ" },
  "vitals.vram": { en: "VRAM", ja: "VRAM" },
  "vitals.progress": { en: "progress", ja: "進捗" },
  "vitals.tokenNeeded": {
    en: "open this page as ?token=<UI_TOKEN>",
    ja: "?token=<UI_TOKEN> を付けて開いてください",
  },
  "vitals.unreachable": { en: "server unreachable", ja: "サーバーに接続できません" },

  "comfy.available": { en: "available", ja: "待機中" },
  "comfy.busy": { en: "busy", ja: "実行中" },
  "comfy.unavailable": { en: "unavailable", ja: "停止中" },

  // Runs --------------------------------------------------------------------
  "jobs.title": { en: "Runs", ja: "実行履歴" },
  "jobs.interrupt": { en: "Interrupt", ja: "中断" },
  "jobs.interruptSent": { en: "interrupt sent", ja: "中断を送信しました" },
  "jobs.interruptFailed": { en: "interrupt failed", ja: "中断できませんでした" },
  "jobs.clear": { en: "Clear finished", ja: "完了分を削除" },
  "jobs.clearConfirm": {
    en: "Clear every finished job from the history?",
    ja: "完了したジョブを履歴からすべて削除しますか？",
  },
  "jobs.empty": {
    en: "Nothing has run yet. Jobs claimed from your job servers appear here.",
    ja: "まだ何も実行していません。ジョブサーバーから受けた仕事がここに出ます。",
  },
  "jobs.running": { en: "running", ja: "実行中" },
  "jobs.succeeded": { en: "succeeded", ja: "成功" },
  "jobs.failed": { en: "failed", ja: "失敗" },
  "jobs.prompt": { en: "prompt {id}", ja: "prompt {id}" },
  "jobs.progress": {
    en: "{percent}% · step {value}/{max}",
    ja: "{percent}% · {value}/{max} ステップ",
  },
  "jobs.node": { en: "node {node}", ja: "ノード {node}" },
  "jobs.attempt": { en: "attempt {count}", ja: "試行 {count} 回目" },
  "jobs.all": { en: "All", ja: "すべて" },
  "jobs.filterState": { en: "State", ja: "状態" },
  "jobs.filterView": { en: "View", ja: "表示" },
  "jobs.listView": { en: "List", ja: "リスト" },
  "jobs.galleryView": { en: "Gallery", ja: "ギャラリー" },
  "jobs.noMatch": {
    en: "Nothing in the history matches the filter.",
    ja: "条件に合う履歴はありません。",
  },
  "jobs.noMedia": {
    en: "No images or videos in the filtered runs yet.",
    ja: "条件に合う画像・動画はまだありません。",
  },
  "jobs.interrupted": { en: "interrupted by a restart", ja: "再起動で中断されました" },
  "jobs.delete": { en: "Delete", ja: "削除" },

  // Upload ------------------------------------------------------------------
  "upload.title": { en: "Upload", ja: "アップロード" },
  "upload.reload": { en: "Reload from disk", ja: "ディスクから再読み込み" },
  "upload.file": { en: "API-format workflow (.json)", ja: "API 形式のワークフロー (.json)" },
  "upload.name": { en: "Save as (optional)", ja: "保存名（任意）" },
  "upload.namePlaceholder": { en: "the file's own name", ja: "ファイル名のまま" },
  "upload.submit": { en: "Upload", ja: "アップロード" },
  "upload.pickFile": { en: "choose a .json file", ja: ".json ファイルを選んでください" },
  "upload.uploading": { en: "uploading…", ja: "アップロード中…" },
  "upload.saved": { en: "saved as {name}", ja: "{name} として保存しました" },
  "upload.reloaded": { en: "reloaded from disk", ja: "ディスクから読み直しました" },

  // Installed workflows -----------------------------------------------------
  "workflows.title": { en: "Installed", ja: "インストール済み" },
  "workflows.dir": { en: "Files live in {dir}", ja: "保存先は {dir} です" },
  "workflows.empty": {
    en: "Nothing installed yet. Export one from ComfyUI with <strong>Workflow → Export (API)</strong> and upload it above.",
    ja: "まだ何もありません。ComfyUI の <strong>Workflow → Export (API)</strong> で書き出して、上からアップロードしてください。",
  },
  "workflows.active": { en: "active", ja: "使用中" },
  "workflows.makeActive": { en: "Make active", ja: "これを使う" },
  "workflows.delete": { en: "Delete", ja: "削除" },
  "workflows.deleteConfirm": {
    en: 'Delete "{name}"? The file is removed from disk.',
    ja: "「{name}」を削除しますか？ディスクからファイルも消えます。",
  },
  "workflows.deleteFailed": { en: "delete failed", ja: "削除できませんでした" },
  "workflows.nodes": { en: "{count} nodes", ja: "ノード {count} 個" },
  "workflows.check": { en: "Check", ja: "チェック" },
  "workflows.checking": { en: "checking against ComfyUI…", ja: "ComfyUI と照合中…" },
  "workflows.checkOk": {
    en: "every node and choice is available on this ComfyUI",
    ja: "ノードもモデルも、この ComfyUI にすべて揃っています",
  },
  "workflows.checkFailed": { en: "check failed", ja: "チェックできませんでした" },

  "slot.detected": { en: "detected", ja: "自動検出" },
  "slot.override": { en: "from .slots.json", ja: ".slots.json での指定" },
  "slot.missing": { en: "not found", ja: "見つかりません" },

  // ComfyUI itself ----------------------------------------------------------
  "comfy.title": { en: "ComfyUI", ja: "ComfyUI" },
  "comfy.dir": { en: "Directory", ja: "ディレクトリ" },
  "comfy.command": { en: "Start command (optional)", ja: "起動コマンド（任意）" },
  "comfy.commandPlaceholder": {
    en: "detected from the directory",
    ja: "ディレクトリから自動で判定",
  },
  "comfy.save": { en: "Save", ja: "保存" },
  "comfy.saving": { en: "saving…", ja: "保存中…" },
  "comfy.saved": { en: "saved", ja: "保存しました" },
  "comfy.saveFailed": { en: "save failed", ja: "保存できませんでした" },
  "comfy.warning": {
    en: "Starting ComfyUI runs this command on this machine. Anyone who can reach this page can trigger it, which is why the UI listens on 127.0.0.1 unless you change <code>UI_HOSTNAME</code>.",
    ja: "起動するとこのマシンでこのコマンドが実行されます。このページを開ける人は誰でも実行できるため、<code>UI_HOSTNAME</code> を変えない限り UI は 127.0.0.1 だけで待ち受けます。",
  },

  // Which ComfyUI, and what a managed one is made of -------------------------
  "env.title": { en: "Environment", ja: "環境" },
  "env.own": { en: "Your ComfyUI", ja: "自分の ComfyUI" },
  "env.managed": { en: "Managed", ja: "アプリが管理" },
  "env.ownHelp": {
    en: "Runs the ComfyUI you installed. The app does not change it.",
    ja: "自分で入れた ComfyUI を使います。アプリは中身を変えません。",
  },
  "env.managedHelp": {
    en: "The app installs and updates its own ComfyUI from a lock, the same on every machine. Yours is left alone.",
    ja: "アプリ専用の ComfyUI を、全マシン共通のロックから入れて更新します。自分の ComfyUI には触りません。",
  },
  "env.settings": { en: "Managed ComfyUI", ja: "管理する ComfyUI" },
  "env.lock": { en: "Lock file or URL (optional)", ja: "ロックのファイルか URL（任意）" },
  "env.lockPlaceholder": { en: "from a job server", ja: "ジョブサーバーから受け取る" },
  "env.models": { en: "Models folder (optional)", ja: "モデルのフォルダ（任意）" },
  "env.modelsPlaceholder": {
    en: "your ComfyUI's, or a new one",
    ja: "自分の ComfyUI のもの。なければ新しく作成",
  },
  "env.modelsIn": { en: "models in {dir}", ja: "モデルの場所: {dir}" },
  "models.left": {
    en: "Models not in place yet: {files}, {size} to go",
    ja: "まだ揃っていないモデル: {files} 個、残り {size}",
  },
  "models.unread": {
    en: "ComfyUI does not read this folder, so these cannot be used: {names}. Check the directory and the models folder.",
    ja: "ComfyUI がこのフォルダを読んでいないため、使えません: {names}。ComfyUI のディレクトリとモデルのフォルダを確かめてください。",
  },
  "models.waiting": { en: "waiting", ja: "順番待ち" },
  "models.checking": { en: "checking", ja: "確認中" },
  "models.downloading": { en: "downloading {percent}%", ja: "取得中 {percent}%" },
  "models.failed": { en: "failed, will be tried again", ja: "失敗（また試します）" },
  "env.lowMemory": {
    en: "Only {free} of memory is free. Video generation can become many times slower; close other programs.",
    ja: "空きメモリが {free} しかありません。動画の生成がとても遅くなることがあります。ほかのアプリを閉じてください。",
  },
  "env.args": { en: "Extra ComfyUI options (optional)", ja: "ComfyUI の追加オプション（任意）" },
  "env.warning": {
    en: "Custom nodes in a lock are other people's programs, and they run on this machine as you. Use locks from people you trust.",
    ja: "ロックに入っているカスタムノードは他の人が作ったプログラムで、このマシンであなたの権限で動きます。信頼できる相手のロックだけを使ってください。",
  },
  "env.check": { en: "Check now", ja: "今すぐ確認" },
  "env.retry": { en: "Try again", ja: "もう一度試す" },
  "env.repair": { en: "Repair", ja: "修復" },
  "env.rollback": { en: "Roll back", ja: "1つ前に戻す" },
  "env.rollbackConfirm": {
    en: "Go back to the previous environment? It waits for the running job, then restarts ComfyUI.",
    ja: "1つ前の環境に戻しますか？実行中のジョブを待ってから ComfyUI を再起動します。",
  },
  "env.failed": { en: "that did not work", ja: "できませんでした" },
  "env.state.unmanaged": { en: "not managed", ja: "管理していません" },
  "env.state.waiting": { en: "waiting for a lock", ja: "ロック待ち" },
  "env.state.updating": { en: "updating", ja: "更新中" },
  "env.state.match": { en: "up to date", ja: "ロックと一致" },
  "env.state.drift": { en: "changed", ja: "ずれあり" },
  "env.state.failed": { en: "update failed", ja: "更新失敗" },
  "env.waitingHelp": {
    en: "Name a lock below, or tick “Accept its ComfyUI environment” for a server on the Servers page.",
    ja: "下でロックを指定するか、サーバーページで「ComfyUI の環境を受け取る」にチェックを入れてください。",
  },
  "env.keepsRunning": {
    en: "The environment from before is still in use.",
    ja: "前の環境をそのまま使っています。",
  },
  "env.step.python": { en: "installing Python", ja: "Python を入れています" },
  "env.step.packages": { en: "installing packages", ja: "パッケージを入れています" },
  "env.step.sources": {
    en: "downloading ComfyUI and custom nodes",
    ja: "ComfyUI とカスタムノードを取得しています",
  },
  "env.step.waiting": { en: "waiting for the running job", ja: "実行中のジョブを待っています" },
  "env.step.checking": { en: "checking that it works", ja: "動くか確かめています" },
  "env.step.switching": { en: "switching", ja: "切り替えています" },
  "env.nodes": { en: "custom nodes: {count}", ja: "カスタムノード {count} 個" },

  "comfy.start": { en: "Start ComfyUI", ja: "ComfyUI を起動" },
  "comfy.stop": { en: "Stop ComfyUI", ja: "ComfyUI を停止" },
  "comfy.needsDir": {
    en: "set the ComfyUI directory on the ComfyUI page first",
    ja: "先に ComfyUI ページでディレクトリを指定してください",
  },

  "process.title": { en: "Process", ja: "プロセス" },
  "process.start": { en: "Start", ja: "起動" },
  "process.stop": { en: "Stop", ja: "停止" },
  "process.failed": { en: "failed", ja: "失敗しました" },
  "process.noDir": {
    en: "No ComfyUI directory set. Fill it in above.",
    ja: "ComfyUI のディレクトリが未設定です。上の欄に入力してください。",
  },
  "process.notInstalled": {
    en: "The managed ComfyUI is not installed yet.",
    ja: "管理する ComfyUI はまだ入っていません。",
  },
  "process.startedAt": { en: "started {time} · pid {pid}", ja: "{time} に起動 · pid {pid}" },
  "process.foreign": { en: "not started from here", ja: "ここからは起動していません" },

  // ComfyUI's output folder --------------------------------------------------
  "outputs.title": { en: "Outputs", ja: "出力ファイル" },
  "outputs.none": {
    en: "No output folder under the ComfyUI directory yet.",
    ja: "ComfyUI ディレクトリの下に output フォルダがまだありません。",
  },
  "outputs.count": { en: "{files} files · {size}", ja: "{files} ファイル · {size}" },
  "outputs.olderThan": { en: "Older than (days)", ja: "何日より古いか" },
  "outputs.auto": {
    en: "Auto-delete after (days, 0 = off)",
    ja: "自動削除する日数（0 = オフ）",
  },
  "outputs.trim": { en: "Delete old outputs", ja: "古い出力を削除" },
  "outputs.confirm": {
    en: "Delete outputs older than {days} days? The files are removed from disk.",
    ja: "{days} 日より古い出力を削除しますか？ディスクからファイルが消えます。",
  },
  "outputs.needDays": { en: "enter how many days", ja: "日数を入力してください" },
  "outputs.trimming": { en: "deleting…", ja: "削除中…" },
  "outputs.trimFailed": { en: "delete failed", ja: "削除できませんでした" },
  "outputs.trimmed": {
    en: "removed {files} files ({size})",
    ja: "{files} ファイル（{size}）を削除しました",
  },
  "outputs.saved": { en: "saved", ja: "保存しました" },

  // Upstream servers --------------------------------------------------------
  "servers.title": { en: "Upstream servers", ja: "上流サーバー" },
  "servers.add": { en: "Add server", ja: "サーバーを追加" },
  "servers.help": {
    en: "Asked for work from the top down. The first server with something queued gets this machine, so the order is the priority.",
    ja: "上から順に問い合わせます。仕事を持っていた最初のサーバーがこのマシンを使うので、並び順がそのまま優先順位です。",
  },
  "servers.link": { en: "Link", ja: "リンク" },
  "servers.linkHelp": {
    en: "Have a job server issue a link code, then paste it here with that server's URL. The code carries the credentials across, so there is nothing to copy by hand. Linking a server already in the list replaces its credentials.",
    ja: "ジョブサーバー側でリンクコードを発行し、そのサーバーの URL と一緒に貼り付けてください。認証情報はコードが運ぶので、手で写すものはありません。すでに一覧にあるサーバーをリンクすると、その認証情報を置き換えます。",
  },
  "servers.linkUrl": { en: "Server URL", ja: "サーバー URL" },
  "servers.linkCode": { en: "Link code", ja: "リンクコード" },
  "servers.linkNeeds": {
    en: "a URL and a code are both needed",
    ja: "URL とコードの両方が必要です",
  },
  "servers.linking": { en: "linking…", ja: "リンク中…" },
  "servers.linked": {
    en: "linked — the agent picked it up",
    ja: "リンクしました。エージェントに反映済みです",
  },
  "servers.linkedAs": {
    en: "linked as {name} — the agent picked it up",
    ja: "{name} としてリンクしました。エージェントに反映済みです",
  },
  "servers.linkFailed": { en: "linking failed", ja: "リンクできませんでした" },
  "servers.empty": {
    en: "No upstream servers. Nothing runs on this machine until one is added.",
    ja: "上流サーバーはありません。追加するまでこのマシンでは何も実行されません。",
  },
  "servers.save": { en: "Save servers", ja: "サーバー設定を保存" },
  "servers.revert": { en: "Revert", ja: "元に戻す" },
  "servers.saving": { en: "saving…", ja: "保存中…" },
  "servers.saved": {
    en: "saved — the agent picked it up",
    ja: "保存しました。エージェントに反映済みです",
  },
  "servers.saveFailed": { en: "save failed", ja: "保存できませんでした" },
  "servers.name": { en: "Name", ja: "名前" },
  "servers.url": { en: "URL", ja: "URL" },
  "servers.hostId": { en: "Host id", ja: "ホスト ID" },
  "servers.secret": { en: "Secret", ja: "シークレット" },
  "servers.secretUnchanged": { en: "unchanged", ja: "変更しない" },
  "servers.secretRequired": { en: "required", ja: "必須" },
  "servers.enabled": {
    en: "Claim jobs from this server",
    ja: "このサーバーの仕事を受け取る",
  },
  "servers.acceptEnvironment": {
    en: "Accept its ComfyUI environment — installs the ComfyUI and custom nodes this server chooses",
    ja: "ComfyUI の環境を受け取る（このサーバーが選んだ ComfyUI とカスタムノードを入れます）",
  },
  "servers.higher": { en: "Higher priority", ja: "優先順位を上げる" },
  "servers.lower": { en: "Lower priority", ja: "優先順位を下げる" },
  "servers.remove": { en: "Remove", ja: "削除" },
  "servers.notStarted": { en: "not started", ja: "未接続" },
  "servers.waiting": { en: "waiting", ja: "接続待ち" },
  "servers.up": { en: "up", ja: "応答あり" },
  "servers.down": { en: "down", ja: "応答なし" },
  "servers.queued": { en: "{count} waiting", ja: "待ち {count} 件" },
  "servers.test": { en: "Test", ja: "接続テスト" },
  "servers.testing": { en: "testing…", ja: "テスト中…" },
  "servers.testOk": { en: "answered in {ms} ms", ja: "{ms} ms で応答しました" },
  "servers.testFailed": { en: "no answer — {error}", ja: "応答なし — {error}" },

  // Durations ---------------------------------------------------------------
  "time.seconds": { en: "{seconds}s", ja: "{seconds}秒" },
  "time.minutes": { en: "{minutes}m {seconds}s", ja: "{minutes}分{seconds}秒" },
} satisfies Record<string, Entry>;

export type Key = keyof typeof STRINGS;

/** Whether the table has words for `value` — for keys built at runtime. */
export function isKey(value: string): value is Key {
  return value in STRINGS;
}

const DEFAULT_LANG: Lang = LANGS[0].code;
const STORAGE_KEY = "lang";

function isLang(value: unknown): value is Lang {
  return LANGS.some((entry) => entry.code === value);
}

function remembered(): Lang {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    return isLang(stored) ? stored : DEFAULT_LANG;
  } catch {
    // Private mode — the default, and the choice lasts for this tab only.
    return DEFAULT_LANG;
  }
}

let current: Lang = remembered();

export function lang(): Lang {
  return current;
}

/** `{name}` in the string is replaced by `values.name`. */
export function t(key: Key, values?: Record<string, string | number>): string {
  const text: string = STRINGS[key][current];
  if (!values) return text;
  return text.replace(/\{(\w+)\}/g, (whole, name: string) =>
    name in values ? String(values[name]) : whole,
  );
}

/** The locale to hand to `toLocaleTimeString` and friends. */
export function locale(): string {
  return LANGS.find((entry) => entry.code === current)?.locale ?? LANGS[0].locale;
}

const ATTRIBUTES: [attribute: string, target: string][] = [
  ["data-i18n-placeholder", "placeholder"],
  ["data-i18n-title", "title"],
  ["data-i18n-label", "aria-label"],
];

/**
 * Translate the static markup. `data-i18n-html` is allowed to carry tags
 * because the text comes from the table above, never from a request.
 */
export function translateDom(root: ParentNode = document): void {
  for (const node of root.querySelectorAll<HTMLElement>("[data-i18n]")) {
    node.textContent = t(node.dataset["i18n"] as Key);
  }
  for (const node of root.querySelectorAll<HTMLElement>("[data-i18n-html]")) {
    node.innerHTML = t(node.dataset["i18nHtml"] as Key);
  }
  for (const [attribute, target] of ATTRIBUTES) {
    for (const node of root.querySelectorAll<HTMLElement>(`[${attribute}]`)) {
      node.setAttribute(target, t(node.getAttribute(attribute) as Key));
    }
  }
}

const listeners: (() => void)[] = [];

/** Called after the language changed, for the parts drawn from state. */
export function onLangChange(listener: () => void): void {
  listeners.push(listener);
}

export function setLang(next: Lang): void {
  current = next;
  document.documentElement.lang = next;

  try {
    localStorage.setItem(STORAGE_KEY, next);
  } catch {
    // Private mode — the choice simply will not survive a reload.
  }

  translateDom();
  for (const listener of listeners) listener();
}
