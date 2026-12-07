# Motion Board `v1.3`

Director's video storyboard canvas & frame-accurate theater Lightbox inside **Antigravity IDE** — built for Remotion, YouTube (`16:9`), and Reels/Shorts (`9:16`) production workflows.

[![Interactive Case Study](https://img.shields.io/badge/Interactive_Case_Study-plugins--case.pages.dev-0b1224?style=flat-square&logo=cloudflarepages&logoColor=f3c26b)](https://plugins-case.pages.dev)
[![Akronim Studio](https://img.shields.io/badge/Akronim_Studio-akronim--studio.pages.dev-0b1224?style=flat-square)](https://akronim-studio.pages.dev)
[![License: MIT](https://img.shields.io/badge/License-MIT-0b1224?style=flat-square)](./LICENSE)

![Motion Board theater Lightbox player](./docs/player.webp)

---

## Why it exists

Reviewing AI-edited or Remotion-rendered video shots through scattered MP4 files breaks pacing and makes frame-exact feedback painful. **Motion Board** turns every project into a live NLE storyboard right inside your coding editor:

- **Scene-row infinite canvas (`16:9` & `9:16`):** Every shot card displays poster/video, shot ID, timecode (`00:14.5–00:18.1 · 3.6s`), voiceover line, and technique tags (`Anime Cut`, `2.5D`, `SFX`).
- **Theater Lightbox with `±1` frame stepping:** Step forward/backward frame by frame, toggle playback speed (`0.5× / 1× / 1.5× / 2×`), Loop, Mute, and `Play Scene` sequential preview.
- **Frame-locked review pins:** Pause on the exact bad frame, drop a pin or write a comment — the exact timestamp & frame number are saved and sent back to the agent via MCP.
- **`9:16` Safe Area guide:** Toggle vertical social UI crop zones (`UI 14%`, `Icons`, `Captions 20%`) directly over the player so subtitles and key visuals never get covered on phones.
- **Native HTTP `Range` (`206 Partial Content`) streaming:** Instant scrubbing over local MP4 files with audio via `/__mb/media` — zero base64 bloat.
- **Battle-tested:** Includes automated unit, server, keyboard, safety, and browser test suites (`npm test`).

![Motion Board storyboard canvas](./docs/canvas.webp)

---

## Quick Install (Antigravity IDE)

Prebuilt `dist/` bundles are included, so you can install with **one command**:

```bash
git clone https://github.com/akronimstudio69-byte/motion-board.git ~/.gemini/config/plugins/motion-board
```

Restart **Antigravity** (or reload plugins in the Plugins Manager), then ask your agent:

> *"Open Motion Board and lay out this video's scenes and shots."*

### Manual MCP Server Config (any MCP client)

```json
{
  "mcpServers": {
    "motion-board": {
      "command": "node",
      "args": [
        "/path/to/motion-board/dist/server.mjs",
        "--data_dir=/path/to/motion-board-data",
        "--version=1.3.0"
      ]
    }
  }
}
```

### Build & Test from Source

Requires **Node.js 20+**:

```bash
npm install
npm run build
npm test
```

---

## MCP Tools (`5`)

| Tool | Purpose |
| :--- | :--- |
| `create_or_open_storyboard` | Initialize or open `.motion-board/` storyboard manifest |
| `open_motion_board` | Launch the storyboard canvas & HTTP Range media server |
| `upsert_shots` | Add or update scene rows, MP4 paths, timecodes, voiceover lines, and tags |
| `list_shots_and_comments` | Read shot approval statuses (`approved` / `changes_requested`) and frame pins |
| `resolve_comments` | Mark frame-locked review comments resolved after re-rendering |

---

## По-русски

**Motion Board** — режиссёрская раскадровка и покадровый плеер внутри Antigravity для роликов Remotion, YouTube (`16:9`) и Reels (`9:16`): ряды по сценам, локальный HTTP Range (`206`) стриминг MP4 со звуком, шаг `±1 кадр`, сетка `9:16 Safe Area` и пины с сохранением точной секунды паузы.

**Установка за 1 команду:**
```bash
git clone https://github.com/akronimstudio69-byte/motion-board.git ~/.gemini/config/plugins/motion-board
```

Интерактивный разбор и живое демо: **[plugins-case.pages.dev/?lang=ru](https://plugins-case.pages.dev/?lang=ru)** · Сделано в **[Akronim Studio](https://akronim-studio.pages.dev)**.
