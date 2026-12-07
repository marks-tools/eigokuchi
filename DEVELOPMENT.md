# 英語口 開発引き継ぎ

## 正式版と開発の正本

GitHub marks-tools/eigokuchi を唯一の正本とする。正式版の入口は eigokuchi2.html。公開URL https://marks-tools.github.io/eigokuchi/eigokuchi2.html

旧 index.html / app.js は比較・復旧用として維持する。旧Muse版を基に上書きしない。

## 現行構成

- eigokuchi2.html: 正式版入口
- app2.js: 既存学習機能を引き継いだReactバンドル。現時点で直接修正対象。元のビルド用ソースとの同期は未確認。
- whisper-engine.js: 音声取得、無音検知、端末内Whisper推論
- styles.css: 共通スタイル（旧版への影響に注意）
- whisper-test.html / whisper-auto-test.html: 技術検証ページ

## 維持すべき仕様

Web Speech APIはiPhone Safariで繰り返し認識が不安定だったため正式版では使わない。MediaRecorder + Transformers.js 3.5.2 + ONNX Whisper tiny.en/base.en (WASM q8) を使用。発声後1.4秒無音で自動停止、最大15秒、手動停止可。再録音開始時に英文欄・エラー・録音状態をクリアし、新しい録音のみ認識する。モデルはキャッシュを再利用する。Tiny/Base選択をlocalStorageに保存。正解文を認識モデルに与えない。認識と発音評価は別物。

既存学習機能・ログイン・学習記録（旧版と共通）・iPhone画面レイアウトを維持する。

## 変更手順

毎回GitHub最新状態を取得し、変更前の差分を確認する。変更は小さくコミットし、変更箇所・理由・実機確認状況を報告する。旧版や学習データを無断で変更しない。app2.js更新時は入口のスクリプトURLのバージョンも更新し、キャッシュに注意する。可能なら元の編集可能なソースとビルド手順を整備し、バンドル直接編集から移行する。

## 検証状況

ユーザーのiPhone SafariでTinyの反復認識、自動停止、英語口2での認識を確認。再録音クリア修正は登録済み。Base、全学習機能、ログイン、長期キャッシュ、オフライン動作の網羅的検証は未完了。

## 追加モジュール（2026-12-03、Muse 側で追加）

- eigokuchi2.html 内の見張りスクリプト: 起動から30秒たっても「読み込み中…」のままなら一度だけ自動で読み直し、それでも直らなければ「読み込み直す」ボタンを出す。ホーム画面アプリが凍結から復帰して通信が戻らない場合の自己回復用。app2.js には触れていない。入口を書き換えるときは、このスクリプトと tokun.js のスクリプトタグを消さないこと。
- tokun.js: 「特訓」モードの追加モジュール。app2.js には手を入れず、ホーム画面へのボタン追加（聞き流しとテストの間）と全画面オーバーレイで実装している。音声認識は whisper-engine.js の capture() をテスト画面と同じ呼び方で再利用。お手本音声はアプリと同じ Cache Storage「eigokuchi-audio-v1」を共有し、無いときだけ Supabase Storage から取得する。教材は IndexedDB の content:v1 を優先し、無ければ REST から読む。正誤判定はテストと同じ正規化（短縮形の展開を両側に適用）を写したもの。進捗は eigokuchi_session_state に tokkun:main / tokkun:cleared / tokkun:review のキーで保存し、テスト回数と日記には加算しない。
