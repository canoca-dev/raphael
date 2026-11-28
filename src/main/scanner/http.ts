import http from 'node:http';
import https from 'node:https';
import zlib from 'node:zlib';

export interface HttpResponse {
  status: number; // 0: bağlantı kurulamadı ya da zaman aşımı
  headers: Record<string, string | undefined>;
  body: Buffer; // açılmış (sıkıştırması çözülmüş) gövde
  wireBytes: number; // ağdan gelen gövde boyutu (sıkıştırılmış)
}

export type HttpGet = (url: string, headers: Record<string, string>, timeoutMs: number) => Promise<HttpResponse>;

const MAX_BODY = 8 * 1024 * 1024;

/**
 * Sıkıştırılmış (gzip) GET isteği. fetch yerine node:https kullanılır, çünkü ağdan gelen gerçek
 * boyutu (internet kullanımını) ölçmek istiyoruz. Hata fırlatmaz; bağlantı sorununda status 0 döner.
 */
export const nodeHttpGet: HttpGet = (url, headers, timeoutMs) =>
  new Promise((resolve) => {
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      return resolve({ status: 0, headers: {}, body: Buffer.alloc(0), wireBytes: 0 });
    }
    const mod = u.protocol === 'http:' ? http : https;
    const fail = () => resolve({ status: 0, headers: {}, body: Buffer.alloc(0), wireBytes: 0 });
    const req = mod.request(u, { method: 'GET', headers: { ...headers, 'Accept-Encoding': 'gzip, deflate', Accept: 'application/json' }, timeout: timeoutMs }, (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (c: Buffer) => {
        size += c.length;
        if (size <= MAX_BODY) chunks.push(c);
      });
      res.on('error', fail);
      res.on('end', () => {
        const raw = Buffer.concat(chunks);
        const enc = String(res.headers['content-encoding'] ?? '').toLowerCase();
        let body = raw;
        try {
          if (enc === 'gzip') body = zlib.gunzipSync(raw);
          else if (enc === 'deflate') body = zlib.inflateSync(raw);
          else if (enc === 'br') body = zlib.brotliDecompressSync(raw);
        } catch {
          return fail();
        }
        const h: Record<string, string | undefined> = {};
        for (const [k, v] of Object.entries(res.headers)) h[k.toLowerCase()] = Array.isArray(v) ? v.join(',') : v;
        resolve({ status: res.statusCode ?? 0, headers: h, body, wireBytes: size });
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', fail);
    req.end();
  });
