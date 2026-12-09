# 競馬仮想投票 交流プラットフォーム（公開Webサービス版 / Turso対応）

実際の競馬（中央・地方）に仮想ポイントで投票して、みんなと予想を競えるWebサービスです。
Museのスペース版は公開できませんでしたが、この版は自分のホスティングアカウントにデプロイすれば、
**誰でもURLから登録して、同じフィード・ランキングに参加できます。**

> ⚠️ 大事な注意：このコードだけでは公開URLは生まれません。
> 公開URLは、あなた自身のホスティングアカウント（Render / Railway など）に
> デプロイしたときに初めて発行されます。このリポジトリをデプロイする作業が必要です。

## 仕組み（なぜデータが消えないのか）

データの保存先を、アプリ本体のディスクから切り離しました。

- **アプリ本体**：Render などのホストで動く Node.js サーバー。無料プランでOK
  （無料プランのディスクは再起動・再デプロイで消えますが、そこにはデータを置きません）
- **データ**：**Turso**（SQLite互換のクラウドデータベース libSQL）に保存。
  登録ユーザー・投票・投稿・セッションはすべて Turso 側に残るので、
  アプリが再起動してもデータは消えません

環境変数 `TURSO_DATABASE_URL` と `TURSO_AUTH_TOKEN` が両方設定されていると Turso モードで起動します。
接続は libSQL の HTTP API を Node.js 標準の `fetch` で叩く実装で、**外部依存パッケージはゼロ**です。

**ローカル開発用フォールバック**：Turso の環境変数が未設定の場合は、今まで通り
ローカルファイルの SQLite（Node.js 標準の `node:sqlite`、保存先は `DATA_DIR`）で起動します。
Turso のアカウントがなくても手元で開発・確認ができます。
（片方だけ設定すると、設定ミスに気づけるようサーバーは起動を拒否します）

## 機能

- **本物のマルチユーザー登録**：ニックネーム・メールアドレス・パスワード（任意で自己紹介）
  - パスワードは平文で保存しません。Node.js標準の `crypto.scrypt`（ソルト付きハッシュ）で保存します
  - メールアドレスの重複登録は拒否、間違ったパスワードでのログインも拒否
  - ログイン状態はセッションCookie（HttpOnly）で保持、ログアウト可能
  - 登録時に仮想ポイント **100,000pt** を付与
  - **AI／バーチャルメンバーは存在しません。** フィードとランキングに出るのは実際に登録した人だけです
- **レース情報**：スポーツナビ（Yahoo!競馬 `keiba.yahoo.co.jp`）から今日・明日の出馬表と単勝オッズを取得
- **仮想投票**：単勝・複勝・馬連・ワイド・3連複・3連単。発走時刻を過ぎたら投票締切
  - 1点100pt単位、残高から差し引き、結果確定後に実際の払戻金をもとに自動精算
  - 払戻データが取れていないレースは、推測で精算せず「未確定」のままにします
- **交流**：予想フィード（投稿・いいね・コメント・「この予想に乗る」コピー投票）、
  レース別掲示板、みんなの投票傾向、残高／回収率ランキング、マイページ（プロフィール・投票履歴）
- **自動更新**：バックグラウンドで1分ごとに今日のオッズ再取得・結果取得・自動精算（重なり防止付き）。
  全レースのフル取得は起動時＋約30分ごと（朝のフル取得もこの仕組みでまわります）

## ローカルで動かす

必要なもの：Node.js 22.5以上（推奨：Node 24）

```bash
npm install   # 依存パッケージはありませんが、手順として実行してください
npm start
```

Turso の環境変数を何も設定しなければ、ローカルSQLiteモードで起動します。
ブラウザで http://localhost:3000 を開き、最初にアカウント登録をしてください。

動作確認用：

```bash
curl http://localhost:3000/health
# -> {"ok":true,...,"db":"local"}   （Tursoモードのときは "db":"turso"）
```

## 環境変数

| 変数 | 必須 | 説明 |
| --- | --- | --- |
| `PORT` | ホストが自動設定 | 待ち受けポート（未設定なら3000） |
| `SESSION_SECRET` | 推奨 | 長いランダム文字列。`node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"` で生成 |
| `TURSO_DATABASE_URL` | 本番では必須 | TursoデータベースのURL（`libsql://<db名>-<ユーザー名>.turso.io` の形）。次の `TURSO_AUTH_TOKEN` とセット |
| `TURSO_AUTH_TOKEN` | 本番では必須 | Tursoデータベースのアクセストークン。**GitHubなどに公開しないこと** |
| `DATA_DIR` | ローカル時のみ | ローカルフォールバック用 SQLiteファイルの保存先（Tursoモードでは使いません） |
| `NODE_ENV` | 任意 | `production` にするとセッションCookieに Secure が付きます |

`.env.example` を参考にしてください（このアプリは `.env` を自動で読み込まないので、
ホストの環境変数設定画面で登録するか、起動前にシェルで export してください）。

## Turso のアカウントとデータベースを作る

1. https://turso.tech でサインアップします（GitHubアカウントでも登録できます）
2. ダッシュボードでデータベースを作成します（名前は任意、例：`keiba-virtual`）
3. 作成したデータベースの接続情報から、次を確認します
   - **URL**：`libsql://<db名>-<ユーザー名>.turso.io` の形 → これが `TURSO_DATABASE_URL`
   - **トークン**：ダッシュボードの「Create Token」（CLIの場合は `turso db tokens create <db名>`）で発行 → これが `TURSO_AUTH_TOKEN`
4. この2つを、デプロイ先ホストの環境変数に貼り付けます（Render の手順は次節）

無料枠について：Turso には無料プランがあり、このアプリ程度の規模
（ユーザー・投票・投稿の保存）なら当面は無料枠に収まる想定です。
ただし無料枠の容量・条件は変わることがあるので、登録時に公式サイトの料金ページで最新条件を確認してください。

## Render にデプロイする（無料プランでOK）

1. このフォルダを GitHub リポジトリに push します
2. Render（https://render.com）でアカウントを作り、「New +」→「Blueprint」を選び、リポジトリを指定します
   （このフォルダにある `render.yaml` が読み込まれ、サービスが自動設定されます。**永続ディスクは不要**です）
3. Render のダッシュボード（対象サービスの「Environment」タブ）で、
   `TURSO_DATABASE_URL` と `TURSO_AUTH_TOKEN` に、Turso で作った値を貼り付けます
   （render.yaml ではこの2つを `sync: false` にしてあり、コードやリポジトリには保存されません）
4. デプロイが終わると `https://keiba-virtual-public.onrender.com` のような公開URLが発行されます。
   そのURLをTwitterなどに貼れば、誰でも登録して参加できます

注意：

- データは Turso にあるので、**無料プランでも再起動・再デプロイでユーザーや投票が消えることはありません**
- ただし Render 無料プランは一定時間アクセスがないとスリープし、初回アクセスに時間がかかります
  （スリープ中は1分ごとの自動更新も止まります。レース開催中は誰かが開いていれば起きています）
- `TURSO_AUTH_TOKEN` は秘密情報です。GitHubリポジトリやSNSに貼らないでください

手動で作る場合（Blueprintを使わない場合）：

- Runtime: Node / Build Command: `npm install` / Start Command: `npm start`
- 環境変数に `SESSION_SECRET`（ランダム文字列）、`TURSO_DATABASE_URL`、`TURSO_AUTH_TOKEN` を設定
- ディスクの追加は不要です

## Railway にデプロイする（代替）

1. Railway（https://railway.app）でアカウントを作り、「New Project」→「Deploy from GitHub repo」でこのリポジトリを選びます
2. 同梱の `Dockerfile` が自動で使われます（使われない場合は Settings で Dockerfile を指定）
3. Variables に `SESSION_SECRET`、`TURSO_DATABASE_URL`、`TURSO_AUTH_TOKEN` を設定します
   （データは Turso に保存されるので Volume は不要です）
4. 「Generate Domain」で公開URLを発行できます

## 仕組みメモ

- `src/server.js` — HTTPサーバー＋API（登録/ログイン/投票/フィード/ランキング）
- `src/auth.js` — scryptパスワードハッシュ＋セッション
- `src/db.js` — DB層。Turso（libSQL HTTP API、標準 `fetch` 使用）とローカル SQLite（`node:sqlite`）の
  2バックエンドを同じ非同期API（`initDb / run / get / all`）で統一
- `src/keiba.js` — スポーツナビ（Yahoo!競馬）の取得・パース（60秒キャッシュ付き）
  - URLパターン：`schedule/list/{年}/?month={月}` → `race/list/{開催ID}` → `race/denma/{レースID}`（出馬表）、
    `odds/tfw/{レースID}`（単勝・複勝オッズ）、`race/result/{レースID}`（結果・払戻）
  - パースは正規表現ベースのヒューリスティクスです。Yahoo側のページ構成が変わると
    一部項目（馬名・騎手・払戻など）が取れなくなる場合があります。その場合も
    推測で精算することはなく、取れた範囲だけで動きます
- `src/refresher.js` — 1分ごとの更新ループ（重なり防止ガード付き）
- `src/settle.js` — 実際の払戻金ベースの自動精算
- `public/` — フロントエンド（フレームワークなしの素のHTML/CSS/JS）

## ライセンス

MIT
