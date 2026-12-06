/**
 * Vercel lambda entry (legacy .cjs) that adapts Node-style (req, res)
 * invocation to the bundled Web-standard handler.
 *
 * @vercel/node auto-detects Web-standard `fetch(Request): Response` handlers
 * only in TS/typed sources; a plain .cjs build product is invoked legacy
 * style. The prebuilt esbuild bundle (api/serverless.cjs) exports a
 * Web-standard default handler, so this adapter converts between the two.
 * It also passes Web-style invocations straight through, so the entry works
 * regardless of which signature the runtime picks.
 */

let bundleModule;
try {
  bundleModule = require('./serverless.cjs');
} catch (bundleError) {
  // 表面化模块级失败：FUNCTION_INVOCATION_FAILED 之外给出具体原因
  bundleModule = {
    default: () =>
      new Response(
        JSON.stringify({
          error: {
            code: 'BUNDLE_LOAD_FAILED',
            message: String(bundleError && bundleError.message).slice(0, 500),
          },
        }),
        { status: 500, headers: { 'content-type': 'application/json' } },
      ),
  };
}
const webHandler = bundleModule.default || bundleModule.handler || bundleModule;

async function toWebRequest(req) {
  const host = req.headers.host || 'localhost';
  const url = `https://${host}${req.url || '/'}`;
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (Array.isArray(value)) {
      for (const item of value) headers.append(key, item);
    } else if (value != null) {
      headers.set(key, value);
    }
  }
  const method = (req.method || 'GET').toUpperCase();
  let body;
  if (method !== 'GET' && method !== 'HEAD') {
    body = await new Promise((resolve) => {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => resolve(Buffer.concat(chunks)));
      req.on('error', () => resolve(undefined));
    });
    if (body && body.length > 0) body = new Uint8Array(body);
    else body = undefined;
  }
  return new Request(url, { method, headers, body, duplex: 'half' });
}

async function sendWebResponse(res, response) {
  const out = Buffer.from(await response.arrayBuffer());
  const headers = {};
  response.headers.forEach((value, key) => {
    headers[key] = value;
  });
  res.writeHead(response.status, headers);
  res.end(out);
}

module.exports = async (req, res) => {
  try {
    // Web-standard invocation: first arg is a Request, handler must return Response
    if (typeof req.on !== 'function' || !(req.res || res)) {
      return await webHandler(req);
    }
    // Legacy Node invocation
    const request = await toWebRequest(req);
    const response = await webHandler(request);
    await sendWebResponse(res, response);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (res && typeof res.writeHead === 'function' && !res.headersSent) {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'INVOCATION_ERROR', message: message.slice(0, 300) } }));
    } else if (res && typeof res.end === 'function') {
      res.end('');
    }
  }
};
