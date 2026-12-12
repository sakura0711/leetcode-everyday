# 部署說明

Discord bot 的建立與邀請方式見 [README](../README.md#事前準備)。

**同一個 token 只能跑一個實例**，否則會重複發送題目。

## 權限

邀請網址中的 `permissions=84992` 包含檢視頻道、傳送訊息、嵌入連結（發送題目必要），以及讀取訊息歷史（換題時把舊公告標示為已更換）。

若要提及身分組，該身分組必須允許任何人提及，或給 bot「提及 @everyone、@here 和所有身分組」權限。

## 環境變數

| 變數 | 預設值 | 說明 |
| --- | --- | --- |
| `DISCORD_TOKEN` | 無（必填） | Bot token |
| `DEV_GUILD_ID` | 空 | 只在此伺服器註冊指令、立即生效，供開發用。正式環境留空 |
| `DATABASE_PATH` | `data/bot.db` | SQLite 路徑，相對於工作目錄 |
| `DEFAULT_ROTATE_HOUR` | `8` | 換題時間 0–23（台北時間） |
| `DEFAULT_DIFFICULTY_POOL` | `EASY,MEDIUM,HARD` | 難度池 |
| `LEETCODE_BASE_URL` | `https://leetcode.com` | LeetCode 網址 |

`DEFAULT_*` 只套用在還沒有設定的伺服器，其他伺服器用 `/settings` 修改。`.env` 含機密，不要提交到版本控制。

## Docker

啟動指令見 [README](../README.md#手動部署docker)。

- 成功時 log 會出現 `[boot] 6 commands, 2 event handlers` 與 `[ready] registered 6 global commands`。
- 容器以非 root 使用者執行，當掉後自動重啟。
- `docker-compose.yml` 的 `DATABASE_PATH` 與 `TZ` 會覆蓋 `.env`。
- 停止：`docker compose down`。

## Node.js

需要 Node.js 22.12 以上。`npm ci` 安裝 `better-sqlite3` 時還需要 Python 3 與 C++ 編譯工具（Windows：Visual Studio Build Tools；Debian / Ubuntu：`sudo apt install python3 make g++`）。

在專案根目錄執行：

```powershell
npm ci
copy .env.example .env      # 填入 DISCORD_TOKEN
npm run build
npm start
```

## 常駐執行

pm2（Windows / Linux）：

```powershell
npm install -g pm2
pm2 start dist/index.js --name leetcode-daily-bot
pm2 save
```

Linux 要開機自動啟動，再執行 `pm2 startup` 並照指示操作。

systemd（Linux），建立 `/etc/systemd/system/leetcode-daily-bot.service`，路徑與使用者換成你的：

```ini
[Unit]
Description=LeetCode Daily Bot
After=network-online.target
Wants=network-online.target

[Service]
WorkingDirectory=/opt/leetcode-everyday
ExecStart=/usr/bin/node dist/index.js
User=leetcodebot
Restart=on-failure
RestartSec=10

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now leetcode-daily-bot
journalctl -u leetcode-daily-bot -f
```

`User` 指定的帳號需要能寫入 `data/`。

## 更新

```powershell
git pull
docker compose up -d --build
```

Node.js 部署：停止 bot，執行 `git pull`、`npm ci`、`npm run build`，再啟動。停機期間錯過的日子不會補發。

## 備份與搬移

備份前先停止 bot。

- **Node.js**：複製 `data/` 資料夾。
- **Docker**：資料在 volume `leetcode-daily-bot_bot-data`。注意 `docker compose down -v` 會刪除它。

備份 volume：

```powershell
docker compose stop
docker run --rm -v leetcode-daily-bot_bot-data:/app/data -v "${PWD}:/backup" node:24-bookworm-slim tar czf /backup/bot-data-backup.tgz -C /app/data .
docker compose start
```

把本機資料庫搬進 volume（先停止本機的 bot）：

```powershell
docker compose create
docker run --rm -v leetcode-daily-bot_bot-data:/app/data -v "${PWD}/data:/src:ro" --user root node:24-bookworm-slim sh -c "cp /src/bot.db* /app/data/ && chown -R node:node /app/data"
docker compose start
```

## 常見問題

| 狀況 | 檢查項目 |
| --- | --- |
| `Invalid environment configuration` | `.env` 是否存在、`DISCORD_TOKEN` 是否已填 |
| 沒有斜線指令 | 邀請網址是否含 `applications.commands`；重新整理 Discord |
| 沒有發送題目 | 是否設定頻道、是否停用、頻道權限、log 中的 `[daily]` 訊息 |
| 同一天公告兩次 | 是否有兩個實例使用同一個 token |
| `/status` 顯示「無法確認」 | 成員的 LeetCode 個人檔案是否公開 |
