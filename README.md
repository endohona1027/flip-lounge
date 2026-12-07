# フリップラウンジ

URLを送るだけで、みんなで手書きフリップ遊び（「ラウンジ」風）。
Cloudflare Workers ＋ Durable Objects の **無料プラン** で動きます。

## できること
- 部屋をつくる → 招待URL（`/?r=部屋コード`）を送るだけで参加。登録・ログインなし
- 手書きパネル（5色・太さ3段階・消しゴム・もどす・全消し、スマホは指で）
- **全員一致するまで終われま10**：ホストがお題 → みんな手書きで回答 → オープン → ホストが「一致／バラバラ」を判定。揃うまで第2回戦、第3回戦…と続く
- **手書きフリップ**：お題に自由に答えてオープンするだけのモード
- 1部屋100人まで。ホストが抜けたら次の人に自動で交代。リロードしても同じ人として戻れる
- 誰もいなくなって12時間たった部屋は自動で片付け
- **お題箱**：遊んでいる人が誰でもお題を追加できる（全部屋共通・1人1日30個まで・重複は自動で弾く）。ホストはお題箱から「出題」できて、🎲もお題箱から選ばれる
- **管理ページ** `/admin.html`：管理パスワードを入れると、お題を1つずつ／荒らしの投稿をまとめて削除できる。最初から入っているお題も消せる

## 管理パスワードの設定（最初の1回）
Cloudflare → Workers & Pages → flip-lounge → Settings → Variables and Secrets → Add
- Type：**Secret**
- Variable name：`ADMIN_KEY`
- Value：自分だけが知っているパスワード
→「Deploy」。これで `https://（アプリのURL）/admin.html` から管理できる

## 公開のしかた（最初の1回）
パソコンに Node.js（v20以上）が入っている前提です。

```bash
cd flip-lounge
npm install
npx wrangler login      # ブラウザでCloudflareにログイン
npx wrangler deploy
```

最後に `https://flip-lounge.<あなたのサブドメイン>.workers.dev` が表示されたら完成。
そのURLを開いて「部屋をつくる」→「招待URL」で友だちに送ってね。

更新したいときは、ファイルを直して `npx wrangler deploy` をもう一度実行するだけ。

## 手元で試す
```bash
npx wrangler dev
```
`http://localhost:8787` を開く（別のブラウザやシークレットウィンドウでもう1人として参加できる）。

## ファイル
- `src/index.js` … サーバー（部屋ごとの Durable Object `Room` が全員の状態をまとめる）
- `public/index.html` … 画面（HTML/CSS/JSが1ファイル）
- `wrangler.jsonc` … Cloudflareの設定

## 無料枠のめやす
- Durable Objects のリクエストは1日10万回まで（超えたらその日はエラーになるだけで、請求は来ない）
- 待ち時間の通信は「休止（hibernation）」と ping の自動応答で節約している
- 手書き画像は 480×320 に縮めて送るので、1枚あたり数十KB
