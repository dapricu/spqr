/**
 * Minimal HTTPS GET that asks for gzip and reports both the bytes received on
 * the wire and the decompressed body size, so the budget can count either.
 */
import { request as httpsRequest } from 'node:https';
import { request as httpRequest } from 'node:http';
import { gunzipSync, inflateSync, brotliDecompressSync } from 'node:zlib';

export interface RawResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
  wireBytes: number;
  bodyBytes: number;
}

const USER_AGENT = 'algorand-quantum-readiness/0.1 (open-source dashboard)';

export interface RequestBody {
  data: Uint8Array;
  contentType: string;
}

export function httpGet(url: string, timeoutMs = 60_000, extraHeaders: Record<string, string> = {}): Promise<RawResponse> {
  return httpSend('GET', url, undefined, timeoutMs, extraHeaders);
}

/** POST a body (algod's simulate and disassemble endpoints). */
export function httpPost(url: string, body: RequestBody, timeoutMs = 60_000): Promise<RawResponse> {
  return httpSend('POST', url, body, timeoutMs);
}

function httpSend(method: 'GET' | 'POST', url: string, body: RequestBody | undefined, timeoutMs: number, extraHeaders: Record<string, string> = {}): Promise<RawResponse> {
  const u = new URL(url);
  const req = u.protocol === 'http:' ? httpRequest : httpsRequest;
  const headers: Record<string, string | number> = { 'accept-encoding': 'gzip', accept: 'application/json', 'user-agent': USER_AGENT, ...extraHeaders };
  if (body) {
    headers['content-type'] = body.contentType;
    headers['content-length'] = body.data.length;
  }
  return new Promise((resolve, reject) => {
    const r = req(
      u,
      { method, headers, timeout: timeoutMs },
      (res) => {
        const chunks: Buffer[] = [];
        let wire = 0;
        res.on('data', (c: Buffer) => {
          wire += c.length;
          chunks.push(c);
        });
        res.on('error', reject);
        res.on('end', () => {
          try {
            const raw = Buffer.concat(chunks);
            const enc = String(res.headers['content-encoding'] ?? '').toLowerCase();
            const body = enc === 'gzip' ? gunzipSync(raw) : enc === 'deflate' ? inflateSync(raw) : enc === 'br' ? brotliDecompressSync(raw) : raw;
            // Headers count too: roughly, and it keeps the estimate on the safe side.
            const headerBytes = res.rawHeaders.reduce((n, h) => n + h.length + 2, 0);
            resolve({ status: res.statusCode ?? 0, headers: res.headers, body, wireBytes: wire + headerBytes, bodyBytes: body.length + headerBytes });
          } catch (e) {
            reject(e);
          }
        });
      },
    );
    r.on('timeout', () => r.destroy(new Error(`timeout after ${timeoutMs} ms`)));
    r.on('error', reject);
    r.end(body ? Buffer.from(body.data) : undefined);
  });
}
