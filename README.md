# aipet-proxy
Tiny zero-dependency Node proxy for the AI Pet Android app. The Gemini API key(s) live only in this server's
environment (`GEMINI_KEYS`), never in the app. Endpoints: `GET /v1/ping`, `POST /v1/chat`, `POST /v1/tts`.
Env: `GEMINI_KEYS` (comma-separated, secret), `APP_SECRETS` (comma-separated HMAC secrets, one per app build line),
optional limits `CHAT_PER_MIN`, `CHAT_PER_DAY`, `TTS_PER_DAY`, `IP_PER_DAY`, `BUDGET_TEXT_DAY`, `BUDGET_TTS_DAY`.
