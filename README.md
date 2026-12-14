# Hold the Tuna — Free Online Relay Server

Zero-dependency Node.js WebSocket server (`WebSocketPeer` compatible on Desktop + HTML5 / CrazyGames / itch.io).

## Run Locally (Desktop Testing)
```bash
node server/server.js
```
Connects on `ws://127.0.0.1:8765` (health check: `http://127.0.0.1:8765/health`).

## Deploy Free for CrazyGames / Web (Render, Railway, or Fly.io)
1. Push the `server/` folder (or repo with Root Directory = `server`) to Render as a **Free Web Service** (`Start Command: node server.js`).
2. Copy your HTTPS URL (e.g. `wss://hold-the-tuna-relay.onrender.com`).
3. Set `DEFAULT_WEB_SERVER_URL` in `scripts/save_data.gd` (or paste it into the Online Lobby server box) before exporting HTML5 for CrazyGames!

## Friend Invite Links on Web
Share `https://your-game-url/?room=TUNA-7K4` — the game automatically reads `?room=` from `window.location.search` and joins your friend's room!
