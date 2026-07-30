import type { Response } from 'express';

export interface SseStream {
  send(event: string, data: unknown): void;
  end(): void;
}

/** Open a Server-Sent Events response and return a typed writer for it. */
export function openSse(res: Response): SseStream {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    // The dev proxy sits in front of this; without it the stream can be buffered.
    'X-Accel-Buffering': 'no',
  });

  let closed = false;

  return {
    send(event, data) {
      if (closed) return;
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    },
    end() {
      if (closed) return;
      closed = true;
      res.end();
    },
  };
}
