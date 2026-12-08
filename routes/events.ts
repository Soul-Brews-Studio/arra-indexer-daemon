// GET /events: Server-Sent Events of worker events (claimed, done, error, doc_missing, idle) plus a heartbeat. Frames are
// `event: <type>\ndata: <json>\n\n`, as core wrote them. The stream ends when the client cancels or a drain was asked for.
import type { Handler } from './deps.ts';

export const events: Handler = (deps) => {
  const encoder = new TextEncoder();
  let cleanup = () => {};
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let aborted = false;
      const write = (event: string, data: string) => {
        if (aborted) return;
        try { controller.enqueue(encoder.encode(`event: ${event}\ndata: ${data}\n\n`)); } catch { aborted = true; }
      };
      const unsubscribe = deps.subscribe((ev) => write(ev.type, JSON.stringify(ev)));
      // Heartbeat keeps the connection alive AND notices a drain.
      const heartbeat = setInterval(() => (deps.isShuttingDown() ? cleanup() : write('heartbeat', '{}')), deps.heartbeatMs ?? 15_000);
      cleanup = () => {
        if (aborted) return;
        aborted = true;
        clearInterval(heartbeat);
        unsubscribe();
        try { controller.close(); } catch { /* already closed */ }
      };
    },
    cancel: () => cleanup(),
  });
  return new Response(stream, { headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' } });
};
