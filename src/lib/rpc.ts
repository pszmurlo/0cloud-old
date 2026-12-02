// Tiny typed-ish RPC over postMessage, shared by main thread and workers.
type Pending = { resolve: (v: any) => void; reject: (e: any) => void };

export class RpcClient {
  private seq = 0;
  private pending = new Map<number, Pending>();
  private listeners = new Map<string, Set<(data: any) => void>>();

  constructor(private worker: Worker) {
    worker.addEventListener('message', (e: MessageEvent) => {
      const m = e.data;
      if (m && m.__rpc === 'res') {
        const p = this.pending.get(m.id);
        if (!p) return;
        this.pending.delete(m.id);
        m.error ? p.reject(new Error(m.error)) : p.resolve(m.result);
      } else if (m && m.__rpc === 'evt') {
        this.listeners.get(m.event)?.forEach((fn) => fn(m.data));
      }
    });
    worker.addEventListener('error', (e) => console.error('[worker error]', e.message, e));
  }

  call<T = any>(method: string, args?: any, transfer: Transferable[] = []): Promise<T> {
    const id = ++this.seq;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.worker.postMessage({ __rpc: 'req', id, method, args }, transfer);
    });
  }

  on(event: string, fn: (data: any) => void) {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event)!.add(fn);
    return () => this.listeners.get(event)!.delete(fn);
  }
}

export type Handlers = Record<string, (args: any) => any | Promise<any>>;

/** Worker side. Return `transfer(value, list)` from a handler to transfer buffers. */
export function expose(handlers: Handlers) {
  const ctx = self as unknown as Worker;
  // Serialise calls so heavy model work never interleaves unexpectedly.
  ctx.addEventListener('message', async (e: MessageEvent) => {
    const m = e.data;
    if (!m || m.__rpc !== 'req') return;
    const fn = handlers[m.method];
    try {
      if (!fn) throw new Error(`Unknown method ${m.method}`);
      let result = await fn(m.args);
      let list: Transferable[] = [];
      if (result && result.__transfer) {
        list = result.list;
        result = result.value;
      }
      ctx.postMessage({ __rpc: 'res', id: m.id, result }, list);
    } catch (err: any) {
      console.error(`[${m.method}]`, err);
      ctx.postMessage({ __rpc: 'res', id: m.id, error: String(err?.message ?? err) });
    }
  });
}

export function emit(event: string, data?: any) {
  (self as unknown as Worker).postMessage({ __rpc: 'evt', event, data });
}

export function transfer<T>(value: T, list: Transferable[]) {
  return { __transfer: true, value, list } as unknown as T;
}
