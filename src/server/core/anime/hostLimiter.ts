export const MAX_CONCURRENT_PER_HOST = 3;

interface HostBucket {
  inFlight: number;
  queue: Array<() => void>;
}

const buckets = new Map<string, HostBucket>();

function normalizeHost(urlOrHost: string): string {
  const raw = String(urlOrHost || '').trim();
  if (!raw) return 'unknown';
  try {
    if (raw.includes('://')) {
      return new URL(raw).hostname.toLowerCase() || 'unknown';
    }
    return new URL(`https://${raw}`).hostname.toLowerCase() || raw.toLowerCase();
  } catch {
    return raw.toLowerCase();
  }
}

function getBucket(host: string): HostBucket {
  let b = buckets.get(host);
  if (!b) {
    b = { inFlight: 0, queue: [] };
    buckets.set(host, b);
  }
  return b;
}

/**
 * Cap de concurrencia estricto por host (máx 3 simultáneos por defecto, cola FIFO).
 * Libera el slot siempre en `finally` y despierta al siguiente en espera en orden FIFO.
 */
export async function withHostSlot<T>(
  urlOrHost: string,
  fn: () => Promise<T>,
  maxConcurrent: number = MAX_CONCURRENT_PER_HOST
): Promise<T> {
  const host = normalizeHost(urlOrHost);
  const limit = Math.max(1, Math.floor(maxConcurrent || MAX_CONCURRENT_PER_HOST));
  const bucket = getBucket(host);

  if (bucket.inFlight >= limit) {
    await new Promise<void>((resolve) => {
      bucket.queue.push(resolve);
    });
  }

  bucket.inFlight += 1;
  try {
    return await fn();
  } finally {
    bucket.inFlight = Math.max(0, bucket.inFlight - 1);
    const next = bucket.queue.shift();
    if (next) {
      next();
    } else if (bucket.inFlight === 0 && bucket.queue.length === 0) {
      buckets.delete(host);
    }
  }
}

export function getHostLimiterStats(): Record<string, { inFlight: number; queued: number }> {
  const out: Record<string, { inFlight: number; queued: number }> = {};
  for (const [host, b] of buckets.entries()) {
    out[host] = { inFlight: b.inFlight, queued: b.queue.length };
  }
  return out;
}
