# WhatsApp LM Studio Auto-Reply Bot

Fully local, free WhatsApp auto-reply bot powered by Baileys, LM Studio (with vision support), local Whisper voice transcription, and a local Arabic RTL web dashboard.

## Local Web Dashboard (GUI)

When you run `start.bat` (Windows) or `./start.sh` (macOS/Linux), the bot starts a local web dashboard bound strictly to `127.0.0.1` and prints:

```text
Dashboard: http://localhost:3030
```

If port `3030` is busy, the bot automatically tries the next open port (`3031`, `3032`, ...) and prints the URL used. The dashboard opens automatically in your default browser (configurable via `gui.openBrowserOnStart`).

### Dashboard Tabs
1. **الحالة والاتصال (Status & Connection)**: Live WhatsApp connection badge, auto-detected logged-in number, live QR code (also printed in terminal), LM Studio online/offline badge, uptime, queue size, global start/stop toggle, and in-page logout & relink confirmation.
2. **الاتصال بـ LM Studio**: Host/IP & port inputs (with live URL preview), optional API key (masked in UI), live `/models` test button + dropdown, manual model override, temperature, max tokens, and timeout.
3. **الشخصية والموضوع (Persona & Topic)**: Bot display name, personality description, `style.md` editor, visual `examples.md` pair builder (`User:` / `Me:`), topic/context, stay-on-topic boundary mode, reply length, emoji usage, language mode, fixed non-configurable AI honesty rule, and an interactive test box (generates replies without sending anything on WhatsApp).
4. **الشاتات والجروبات (Chats & Groups)**: Private chat mode (`whitelist` / `everyone` / `off`), seen private contacts with per-contact toggle, timed/permanent pause, notes, memory viewer/clear, manual add-number form, and real WhatsApp groups via `groupFetchAllParticipating` (all groups default to `off`; legacy `config.groupWhitelist` migrates to `mention` on first run) with `off` / `mention` / `all` modes, per-group notes, and optional per-chat delay overrides.
5. **السجل المباشر (Live Feed)**: Last 200 events streamed live over SSE (incoming messages with masked numbers, bot replies, and every ignored message with its exact reason).
6. **إعدادات متقدمة (Advanced)**: Anti-ban timings, manual takeover minutes, memory sizes, Whisper voice transcription, image resize limits, and optional dashboard password, with per-section reset to defaults.

## Runtime Storage

- `config.json`: Base defaults and fallback values.
- `data/settings.json`: Live GUI overrides (atomically written and merged over `config.json` at startup; changes apply live without restart).
- `data/chats.json`: Known private contacts, per-group modes/notes, and per-chat delay overrides.
- `data/state.json`: Global/per-contact pause flags, manual takeover expiry timestamps, whitelist mutations, and notes.
- `data/memory/`: Per-chat conversation history and running summaries.
- `data/auth/`: Baileys WhatsApp session credentials (never exposed over the GUI API).

## Configuration (`config.json`)

| Key | Description |
| --- | --- |
| `ownerNumber` | Fallback owner phone number before login; once connected, the logged-in WhatsApp account is used automatically. |
| `defaultCountryCode` | Country code used to normalize local numbers like `010xxxxxxxx` -> `2010xxxxxxxx`. |
| `whitelist` | Default allowed private chat phone numbers. |
| `groupWhitelist` | Legacy list of group JIDs migrated on first run into `data/chats.json` with mode `mention`. |
| `lmStudio.*` | `baseUrl`, `model`, `apiKey`, `temperature`, `maxTokens`, `requestTimeoutMs`, `maxRetries`, `retryBaseDelayMs`. |
| `persona.*` | `displayName`, `description`, `topic`, `stayOnTopic`, `offTopicBehavior` (`check_later` / `brief` / `ignore`), `replyLength` (`very_short` / `short` / `medium`), `emojiUsage` (`none` / `few` / `many`), `languageMode` (`match` / `egyptian`). |
| `chats.privateMode` | Default private chat rule: `whitelist` (default), `everyone`, or `off`. |
| `gui.*` | `enabled` (`true`), `port` (`3030`), `openBrowserOnStart` (`true`), `password` (`""` = no login required). |
| `antiBan.*` | `minDelayMs`, `maxDelayMs`, `maxRepliesPerMinute`, `maxMessageAgeSeconds`, `debounceMs`, `maxReplyCharsPerMessage`, `maxSplitMessages`. |
| `takeover.pauseMinutes` | Auto-pause duration (minutes) for a chat when you manually reply from your phone (default `30`). |
| `memory.*` | `contextMessages`, `summarizeThreshold`, `keepRecentAfterSummary`, `maxSummaryWords`. |
| `groups.*` | `enabled`, `contextMessages`. |
| `whisper.*` | `enabled`, `model`, `language`, `preloadOnStart`. |
| `media.*` | `maxImageDimension`, `imageQuality`, `unsupportedMediaMode`, `unsupportedMediaReply`. |
| `commands.*` | `prefix` (`/`), `allowInAnyChat` (`true`; replies always redirect to owner self-chat). |
| `logging.*` | `level`, `maxFileSizeMB`, `maxFiles`. |

## Security Notes

- The web dashboard binds strictly to `127.0.0.1` (never `0.0.0.0`) and rejects requests with non-localhost `Host` or `Origin` headers.
- When `gui.password` is set, all API and SSE endpoints require a valid session token obtained via the login screen.
- Raw API keys, GUI passwords, and `data/auth/` session files are never returned by the API.
- Phone numbers are masked to the last 4 digits in logs and the live feed.
