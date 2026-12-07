---
name: motion-board
description: Режиссёрская раскадровка видеороликов (Remotion / YouTube 16:9 / Reels 9:16) на бесконечном холсте: ряды по сценам, локальный HTTP Range стриминг MP4 со звуком, Play Scene, статусы approved / changes_requested и пин-комментарии с сохранением секунды паузы.
---

# Motion Board — Режиссёрская раскадровка

Используй плагин `motion-board` (`motion-board_motion-board`), когда нужно разложить сценарий или срендеренные видеокуски (Remotion, YouTube `16:9`, Reels/Shorts `9:16`) на наглядный режиссёрский стол по сценам, просмотреть стыки со звуком через `Play Scene` и собрать точечные правки с таймкодами.

## 1. Где хранятся данные и медиа

- **Папка проекта (`projectDir`):** если работа идёт в папке ролика (например `~/Movies/akronim/<slug>` или `~/Documents/Antigravity/YouTube/<slug>`), передавай `projectDir` в MCP-тулы. Доска сохранится в `<projectDir>/.motion-board/board.json` и не затронет корневой `storyboard.json`.
- **Локальные медиа без base64:** никогда не кодируй MP4 или кадры в base64. Передавай локальные пути на диске (`videoPath`, `posterPath` — абсолютные, с `~/...` или относительные от `projectDir`). Сервер сам раздаёт их через `/__mb/media` с поддержкой HTTP `Range` (`206 Partial Content`) для мгновенной перемотки со звуком.
- **Один файл на сцену или отдельные шоты:** если несколько шотов лежат внутри одного длинного MP4 (например черновика сцены), укажи один `videoPath` и задай `clipStartSec` / `clipEndSec` для каждого шота.

## 2. Порядок работы через MCP (`motion-board_motion-board`)

1. `create_or_open_storyboard({ title, slug?, projectDir?, aspect?: '16:9' | '9:16', fps? })` — создай или открой раскадровку ролика.
2. `upsert_shots({ projectDir?, aspect?, replaceAll?, replaceScenes?, scenes?, shots })` — передай массив шотов:
   - `id` (`"S01-01"`), `sceneId` (`"S01"`), `sceneTitle` (`"Сцена 01 · Крючок"`), `order`
   - `startSec` / `endSec` (таймкод в ролике, напр. `18.4` и `22.0` → отобразится как `00:18.4–00:22.0 · 3.6s`)
   - `videoPath` и опциональный `posterPath` (если `posterPath` не передан, сервер сам снимет и закэширует кадр из видео через `ffmpeg`, чтобы спящие карточки не держали декодеры `<video>`)
   - `replaceScenes: true` (или `replaceAll: true`) — когда перемонтировал сцену/ролик и нужно автоматически убрать с доски вырезанные старые шоты. Комментарии убранных шотов **не удаляются**: они остаются как «осиротевшие» (`orphaned: true` в `list_shots_and_comments`); закрой их через `resolve_comments` или верни шот с тем же `id`
   - `clipStartSec` / `clipEndSec` (опционально, если `videoPath` — общий ролик)
   - `voiceLine` (реплика диктора под карточкой)
   - `tags` (массив приёмов: `["Anime Cut", "2.5D", "Map", "SFX"]`)
   - `status` (`"draft" | "approved" | "changes_requested"`)
   - Неверный `projectDir` (нет такой папки или slug) — ошибка, а не запись в другую доску. Новую доску создаёт только `create_or_open_storyboard`.
3. `open_motion_board({ projectDir?, focusSceneId?, focusShotId? })` — открой доску в боковой панели Antigravity и дай пользователю ссылку на полный экран.
4. `list_shots_and_comments({ projectDir?, sceneId?, status?, onlyOpenComments? })` — прочитай статусы шотов (`approved` / `changes_requested`) и открытые комментарии `#1, #2...` (включая точный таймкод паузы `timecodeSec` / `timecodeFormatted` и координаты пина `xPct`, `yPct`).
5. `resolve_comments({ projectDir?, commentNumbers?, shotIds?, resetShotStatusTo?, resolution?, resolutions? })` — после внесения правок и перерендера закрой отработанные комментарии. С `1.3.0` оставляй короткую пометку, что сделано: `resolutions: {"1": "Поднял титр на 40px", "2": "Заменил склейку"}` (по номерам) или общую `resolution`. Режиссёр видит её на доске зелёной строкой «✓ …»; в `list_shots_and_comments` она приходит полями `resolution` и `resolvedAt`.

## 3. Что умеет доска с `1.3.0` (для понимания правок режиссёра)

- Кнопка «Скопировать правки» в нижнем доке кладёт в буфер тот же Markdown, что уходит в чат: название доски, `projectDir`, открытые комментарии `#N` с таймкодом стоп-кадра и пином, «осиротевшие» комментарии и шоты `changes_requested`. Если такой текст пришёл тебе — работай с указанным в нём `projectDir`.
- Режиссёр может сам поправить реплику диктора и название сцены двойным кликом (на доске это `update_shot` / `rename_scene`), поэтому перед правкой шота перечитай доску через `list_shots_and_comments`.
- У доски единая история `⌘Z` / `⌘⇧Z`: туда попадают и твои `upsert_shots` / `resolve_comments`. Если режиссёр отменил твою правку — это его решение, не повторяй её без запроса.
