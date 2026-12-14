# LeetCode Daily Bot

每天在 Discord 伺服器發一題 LeetCode，並顯示誰解出來了。預設台北時間 08:00 換題。

## 事前準備

1. 到 [Discord Developer Portal](https://discord.com/developers/applications) 建立 Application，在 **Bot** 分頁取得 token。不需要 Privileged Intents。
2. 邀請 bot（換掉 `<APPLICATION_ID>`）：

```text
https://discord.com/oauth2/authorize?client_id=<APPLICATION_ID>&scope=bot+applications.commands&permissions=84992
```

## 用 Claude 快速部署

安裝 [Claude Code](https://claude.com/claude-code) 後，下載專案並啟動：

```powershell
git clone https://github.com/sakura0711/leetcode-everyday.git
cd leetcode-everyday
claude
```

把這段貼給 Claude：

```text
請依照 README.md 和 docs/DEPLOYMENT.md 幫我部署這個 bot。
- 有 Docker 就用 Docker Compose，否則用 Node.js。缺少的工具先告訴我再安裝。
- 沒有 .env 才從 .env.example 建立。DISCORD_TOKEN 我自己填，不要讀取或顯示 .env 的內容。
- 啟動後檢查 log，確認出現 "[ready] registered 6"。
- 不要執行 docker compose down -v。
```

Token 請自己用編輯器填進 `.env`，不要貼在對話裡。

## 手動部署（Docker）

在專案資料夾內：

```powershell
copy .env.example .env      # 填入 DISCORD_TOKEN（Linux / macOS 用 cp）
docker compose up -d --build
docker compose logs -f
```

不用 Docker、常駐執行、環境變數、備份與排錯請看 [部署說明](docs/DEPLOYMENT.md)。

## 使用

先用 `/settings channel` 指定發送頻道。

| 指令 | 功能 |
| --- | --- |
| `/link`、`/unlink` | 綁定或取消綁定 LeetCode 帳號（個人檔案需公開） |
| `/status` | 查看今天誰完成了 |
| `/daily today` | 顯示今天的題目 |
| `/daily rotate` | 換一題（需「管理伺服器」權限） |
| `/daily add` | 保留今天的題目，再加發一題（需「管理伺服器」權限，每天最多加 5 題） |
| `/settings` | 頻道、難度、換題時間、提及身分組、啟用停用（需「管理伺服器」權限） |
| `/ping` | 確認 bot 在線 |

LeetCode 只公開最近約 20 筆通過紀錄，無法確認時會顯示「無法確認」。

## 開發

```powershell
npm ci
npm run dev
npm run typecheck
npm test
```

架構與新增指令的方式見 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。
