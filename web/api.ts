import { App as McpApp } from '@modelcontextprotocol/ext-apps';
import { type MotionBoardPayload, type ShotComment, type ShotEntry, type StoryboardManifest } from '../server/types';
import { RpcError, readHttpError, shortError } from './safety';
import { buildAgentFeedbackPrompt, feedbackCounts, type FeedbackCounts } from './feedback';

export { buildAgentFeedbackPrompt, feedbackCounts } from './feedback';

// v1.3.0: состояние истории ⌘Z из последнего ответа сервера (RPC, SSE, MCP)
export interface HistoryInfo {
  canUndo: boolean;
  canRedo: boolean;
  undoLabel?: string;
  redoLabel?: string;
}

export class MotionBoardBridge {
  private mcpApp: McpApp | null = null;
  private isMcpConnected = false;
  private serverOrigin = '';
  private projectDir = '';
  private eventSource: EventSource | null = null;
  public onPayloadUpdate: ((payload: MotionBoardPayload, isInitial?: boolean) => void) | null = null;
  // Сервер сообщил, что файл доски повреждён (пришло по SSE от опроса диска)
  public onBoardError: ((message: string) => void) | null = null;

  async init(): Promise<MotionBoardPayload> {
    const urlParams = new URLSearchParams(window.location.search);
    const urlProject = urlParams.get('project') || '';
    const isStandaloneHttp =
      window.location.protocol.startsWith('http') &&
      (window.location.pathname.startsWith('/__mb/board') || window.location.pathname === '/board');

    if (!isStandaloneHttp) {
      try {
        const app = new McpApp({ name: 'Motion Board', version: '1.0.0' });
        app.ontoolresult = (res) => {
          const sc = (res as { structuredContent?: MotionBoardPayload })?.structuredContent;
          if (sc && sc.manifest) {
            this.applyServerInfo(sc);
            this.onPayloadUpdate?.(sc, false);
          }
        };

        const connectPromise = app.connect().then(() => true);
        const timeoutPromise = new Promise<boolean>((resolve) =>
          window.setTimeout(() => resolve(false), 650)
        );
        const connected = await Promise.race([connectPromise, timeoutPromise]);
        if (connected) {
          this.mcpApp = app;
          this.isMcpConnected = true;
          const res = await app.callServerTool({
            name: 'app_get_state',
            arguments: urlProject ? { projectDir: urlProject } : {},
          });
          const sc = (res as { structuredContent?: MotionBoardPayload })?.structuredContent;
          if (sc && sc.manifest) {
            this.applyServerInfo(sc);
            this.connectSse();
            return sc;
          }
        }
      } catch {
        // Fallback to HTTP mode
      }
    }

    const origin = window.location.origin.startsWith('http')
      ? window.location.origin
      : 'http://127.0.0.1:4610';
    this.serverOrigin = origin;
    const qs = urlProject ? `?project=${encodeURIComponent(urlProject)}` : '';
    let res: Response;
    try {
      res = await fetch(`${origin}/__mb/api/state${qs}`);
    } catch {
      throw new RpcError('Нет связи с сервером Motion Board');
    }
    if (!res.ok) throw await readHttpError(res);
    const payload = (await res.json()) as MotionBoardPayload;
    this.applyServerInfo(payload);
    this.connectSse();
    return payload;
  }

  // v1.3.0: вызывается на каждый ответ с доской — кнопки Undo/Redo всегда знают актуальный стек
  public onHistory: ((h: HistoryInfo) => void) | null = null;

  private applyServerInfo(payload: MotionBoardPayload) {
    if (payload.serverOrigin) this.serverOrigin = payload.serverOrigin;
    this.onHistory?.({
      canUndo: Boolean(payload.canUndo),
      canRedo: Boolean(payload.canRedo),
      undoLabel: payload.undoLabel,
      redoLabel: payload.redoLabel,
    });
    const nextDir = payload.manifest?.projectDir || '';
    if (nextDir && nextDir !== this.projectDir) {
      const hadPrev = Boolean(this.projectDir);
      this.projectDir = nextDir;
      if (
        window.location.protocol.startsWith('http') &&
        (window.location.pathname.startsWith('/__mb/board') || window.location.pathname === '/board')
      ) {
        try {
          const u = new URL(window.location.href);
          u.searchParams.set('project', nextDir);
          window.history.replaceState(null, '', u.pathname + u.search);
        } catch {
          // ignore
        }
      }
      if (hadPrev) {
        this.reconnectSse();
      }
    }
  }

  private reconnectSse() {
    if (this.eventSource) {
      this.eventSource.close();
      this.eventSource = null;
    }
    this.connectSse();
  }

  private connectSse() {
    if (!this.serverOrigin || this.eventSource) return;
    try {
      const qs = this.projectDir ? `?project=${encodeURIComponent(this.projectDir)}` : '';
      const es = new EventSource(`${this.serverOrigin}/__mb/api/events${qs}`);
      es.addEventListener('state', (ev) => {
        try {
          const payload = JSON.parse((ev as MessageEvent).data) as MotionBoardPayload;
          if (payload && payload.manifest) {
            this.applyServerInfo(payload);
            this.onPayloadUpdate?.(payload, false);
          }
        } catch {
          // ignore
        }
      });
      es.addEventListener('board_error', (ev) => {
        try {
          const body = JSON.parse((ev as MessageEvent).data) as { error?: string };
          this.onBoardError?.(body.error || 'Файл доски повреждён');
        } catch {
          // ignore
        }
      });
      this.eventSource = es;
    } catch {
      // ignore SSE errors
    }
  }

  async rpc<T = MotionBoardPayload>(action: string, args: Record<string, unknown> = {}): Promise<T> {
    const mergedArgs = this.projectDir ? { projectDir: this.projectDir, ...args } : args;
    let networkFailed = false;
    if (this.serverOrigin) {
      let res: Response | null = null;
      try {
        res = await fetch(`${this.serverOrigin}/__mb/api/rpc`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action, args: mergedArgs }),
        });
      } catch {
        networkFailed = true;
      }
      if (res) {
        if (res.ok) {
          const data = (await res.json()) as T;
          if (data && typeof data === 'object' && 'manifest' in (data as Record<string, unknown>)) {
            this.applyServerInfo(data as unknown as MotionBoardPayload);
          }
          return data;
        }
        // 403 в боковой панели (чужой Origin) — штатный повод уйти на мост MCP; любая другая
        // ошибка сервера — это ответ по существу: показываем её и НЕ повторяем действие через MCP.
        if (!(res.status === 403 && this.isMcpConnected && this.mcpApp)) {
          throw await readHttpError(res);
        }
      }
    }

    if (this.isMcpConnected && this.mcpApp) {
      let res: unknown;
      try {
        res = await this.mcpApp.callServerTool({
          name: 'app_rpc',
          arguments: { action, args: mergedArgs },
        });
      } catch (err) {
        throw new RpcError(shortError(err, 300));
      }
      const result = res as { isError?: boolean; content?: Array<{ type?: string; text?: string }>; structuredContent?: T };
      if (result.isError) {
        const text = result.content?.find((c) => c.type === 'text')?.text;
        throw new RpcError(text || 'Сервер вернул ошибку');
      }
      const sc = result.structuredContent as T;
      if (sc && typeof sc === 'object' && 'manifest' in (sc as Record<string, unknown>)) {
        this.applyServerInfo(sc as unknown as MotionBoardPayload);
      }
      return sc;
    }

    throw new RpcError(networkFailed ? 'Нет связи с сервером Motion Board' : 'Motion Board server unreachable');
  }

  openExternalUrl(url: string) {
    if (this.isMcpConnected && this.mcpApp) {
      void this.mcpApp.openLink({ url }).catch(() => {
        window.open(url, '_blank', 'noopener,noreferrer');
      });
    } else {
      window.open(url, '_blank', 'noopener,noreferrer');
    }
  }

  async sendFeedbackToChat(opts: {
    storyboardTitle: string;
    projectDir: string;
    customMessage?: string;
    shots: ShotEntry[];
    openComments: ShotComment[];
    slug?: string;
  }): Promise<'sent' | 'copied'> {
    // v1.3.0: тот же текст, что у кнопки «Скопировать правки» (buildAgentFeedbackPrompt), с пояснением из поля «Чат»
    const promptText = buildAgentFeedbackPrompt(
      {
        title: opts.storyboardTitle,
        projectDir: opts.projectDir,
        slug: opts.slug || '',
        shots: opts.shots,
        comments: opts.openComments,
      },
      opts.customMessage
    );

    if (this.isMcpConnected && this.mcpApp) {
      try {
        await this.mcpApp.updateModelContext({
          content: [{ type: 'text', text: promptText }],
        });
      } catch {
        // ignore
      }
      try {
        const res = await this.mcpApp.sendMessage({
          role: 'user',
          content: [{ type: 'text', text: promptText }],
        });
        if (!(res as { isError?: boolean })?.isError) {
          return 'sent';
        }
      } catch {
        // fallback to clipboard
      }
    }

    await copyText(promptText);
    return 'copied';
  }

  // v1.3.0: «Скопировать правки» в один клик — для Claude Code, Paseo или другого окна (без поповера и без MCP)
  async copyFeedbackToClipboard(manifest: StoryboardManifest): Promise<FeedbackCounts> {
    const counts = feedbackCounts(manifest);
    await copyText(buildAgentFeedbackPrompt(manifest));
    return counts;
  }
}

// Буфер обмена: navigator.clipboard, а если он недоступен (iframe панели без разрешения) — execCommand('copy')
export async function copyText(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    return;
  } catch {
    // ниже запасной путь
  }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  const ok = document.execCommand('copy');
  ta.remove();
  if (!ok) throw new RpcError('Буфер обмена недоступен');
}
