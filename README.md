# 英語口（独立版）

Muse の fullstack アーティファクト（`ying-yu-kou`）から移植した、GitHub Pages 用の静的版です。
配信先: https://marks-tools.github.io/eigokuchi/ （このフォルダの中身をそのままリポジトリに push する）

## ビルド方法

ソースは `~/workspace/eigokuchi-standalone/src/` にあります。

```sh
cd ~/workspace/eigokuchi-standalone/src
bun install   # 初回のみ
bun ./build.mjs
```

`build.mjs` がこのフォルダ（`app/`）へ `index.html / app.js / styles.css / sw.js / manifest.webmanifest / icon.svg / config.json` を出し直します（この README は消えません）。
`config.json` は `~/workspace/eigokuchi-standalone/app-config.json` のコピーです（Supabase の URL と anon キー。anon キーは公開前提で、保護は RLS 側）。

アプリの殻を更新したら `src/sw.js` の `CACHE`（`eigokuchi-shell-v1`）の版を上げること。キャッシュ優先で配信しているため、版を上げないと古い殻が残ります。

## 元のアプリとの対応

| 元（Muse アーティファクト） | 独立版 |
| --- | --- |
| `client/src/App.tsx`（全画面・全挙動） | そのまま移植。変更は下記の音声取得と import 先だけ |
| `client/src/lessons.ts`（教材をコードに内蔵） | 教材はコードに含めない。ログイン後に Supabase から読み込み `initLessons()` で組み立てる。単元タイトル＝`eigokuchi_lessons.title`、文法＝`grammar`、`track`/`chapter` は元の規則で導出（画面では未使用） |
| 音声 MP3（ビルド内蔵アセット） | Supabase Storage の非公開バケット `eigokuchi-audio`（`l{単元2桁}-{en\|ja}-{番号}-st.mp3`）。再生時にログインセッションで取得し、Cache Storage（`eigokuchi-audio-v1`）に残して2回目以降・オフライン時はそちらから再生。取得が非同期になったため、再生開始の4か所（聞き流しの再生効果・繰り返す、テストの日本語音声の自動再生・もう一度聞く）は世代印つきの非同期解決に変更（挙動・再生順・まねるの間・ゆっくり 0.7倍は不変） |
| server actions `getState` | Supabase の3テーブルを本人の行だけ取得（RLS）。手元の写し（メモリ＋localStorage）を先に返し、裏で未送信分を流してから読み直す |
| server actions `recordAnswer` / `recordVisit` | 手元の写しを即時更新し、結果の行を upsert キューへ。`recordAnswer` は stats 行と daily 行の2つを積む |
| server actions `saveSession` / `clearSession` | `eigokuchi_session_state`（value は jsonb。元の文字列 JSON をパースして格納し、読むときに文字列へ戻す）。ついでに `listen:playCounts` と `weak:marks` の保存時は `eigokuchi_sentence_stats` の `plays` / `weak` 列にも同期する |
| SQLite `daily_activity`（行の存在＝開いた日） | `eigokuchi_daily_activity`（`questions`＝元の attempts、`opened=true` で開いた日を表す。この表には `updated_at` 列が無い） |
| `@hatch/space-sdk` の `SafeAreaTopScrim` | `src/src/safe-area.tsx` に元の実装を複製 |
| SDK の QueryClient / ルート div | 自前の `QueryClient` に置き換え。`hatch-space-root` の class と属性は見た目の互換のため残置（SDK 側の CSS は無いが、アプリは `h-dvh` で自身のレイアウトを完結させている） |
| （無かった）ログイン | `src/src/gate.tsx` を新設。ログインするまで教材も記録も読み込まない。Google OAuth が主、メールリンクが予備（HanaTalk と同じ形）。戻り先 URL はプロジェクトの許可リスト登録済み |
| （無かった）オフライン対応 | 教材は IndexedDB（`eigokuchi` DB の `content:v1`）に控え、記録は localStorage の写し＋書き込みキューで継続。殻は Service Worker（`sw.js`）がキャッシュ |

音声認識（テストの🎤）は元の実装（Google デモ方式：単一インスタンス、continuous / interimResults ともに true、recognizing / ignore_onend / start_timestamp のフラグ制御）を一字も変えずに移植しています。

## 既存の学習記録の移行（実施済み）

元アーティファクトの `app.db` から読み取り専用で取り出し、Supabase へ移しました。

- sentence_stats 28行 → `eigokuchi_sentence_stats`（attempts / correct）。あわせて再生回数（`listen:playCounts` に152件）も `plays` 列へ入れ、再生だけした文の行も作ったため、各アカウントとも stats は152行
- session_state 8行 → `eigokuchi_session_state`（旧キーの `listen:en:unit`、`test:unit:1` 等も含めそのまま。読み替えはアプリ側の従来ロジックが担う）
- daily_activity 5行 → `eigokuchi_daily_activity`（全行 `opened=true`）

移行先のアカウントについて: プロジェクトの auth には Masa のアドレスが2つ登録されています（bxd05575@gmail.com / marks.project.official@gmail.com）。どちらでログインするか確定できなかったため、**両方のアカウントへ同じ記録を入れています**。普段使う方に寄せたい場合は、使わない方の3テーブルの行を消せば片寄せできます。

## 移植時に直した土台側の問題

- テーブルへの権限不足: 作成直後の eigokuchi 系テーブルは `authenticated` ロールに SELECT 等の権限が無く、ログイン後でも読めない状態でした。`eigokuchi_lessons / eigokuchi_sentences` に SELECT、`eigokuchi_sentence_stats / eigokuchi_session_state / eigokuchi_daily_activity` に SELECT / INSERT / UPDATE / DELETE を `authenticated` へ GRANT 済み（anon には付けていないので、未ログインの読み取りは従来どおり 42501 で拒否されます。検証済み）

## 引き継げなかったもの・注意

- **音声ファイルのアップロードは別作業**です。この README を書いた時点でバケット `eigokuchi-audio` の中身は 0 件でした（アップロード側のログ `scripts/upload.out` の末尾にも 404 エラーが見えます）。ファイルが入るまで、聞き流しとテストの日本語音声は再生できません（取得に失敗した場合は元の挙動どおり一時停止表示に戻ります）。
- ログアウトの UI は元のアプリに無いため付けていません。ログインは端末に保持され、次回からはそのまま入れます。
- 記録の書き込みは「手元の写しが先、Supabase は裏で upsert」です。複数端末で同時に同じ文を解いた場合、後から流した方で上書きされます（元のサーバー側加算とはここだけ意味が違います。単一端末の運用では差は出ません）。
- Google ログインの完走確認はヘッドレス環境ではできません。サインイン画面の表示（コンソールエラーなし）と、Google ボタンから Supabase の `/auth/v1/authorize?provider=google` へ正しく遷移が始まることまでは実機相当のブラウザで確認済みです。完走は Pages へ公開後に Masa の実機で確認してください。
