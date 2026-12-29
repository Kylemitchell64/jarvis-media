'use strict';

const os = require('node:os');
const net = require('node:net');
const { AppError, UpstreamError } = require('./errors');

/** PROPFIND lists a shared folder (share.js). It changes nothing, and a browser cannot send it to another site unasked. */
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS', 'PROPFIND']);

/**
 * Host name out of a Host header: "192.168.1.5:8090" -> "192.168.1.5",
 * "[::1]:8090" -> "::1". Returns '' for anything malformed.
 *
 * @param {string | undefined} header
 */
function hostnameOf(header) {
  if (!header) return '';
  const value = header.trim().toLowerCase();
  if (value.startsWith('[')) {
    const end = value.indexOf(']');
    return end > 0 ? value.slice(1, end) : '';
  }
  const colon = value.lastIndexOf(':');
  return colon === -1 ? value : value.slice(0, colon);
}

/**
 * Reject requests whose Host header is a DNS name we do not recognise.
 *
 * The site has no login, so the browser's same-origin rule is what keeps other
 * websites from driving it. DNS rebinding defeats that rule by pointing an
 * attacker's domain at this PC. A rebinding request always carries the
 * attacker's domain in Host, so allowing only IP literals and this PC's own
 * names closes the hole.
 *
 * With `tailnet`, MagicDNS names are accepted too: the short name (one label,
 * e.g. "jarvis") and *.ts.net. Neither can be pointed at this PC by an outside
 * website: short names never come from public DNS, and ts.net names resolve
 * only inside the tailnet.
 *
 * @param {{ allowedHosts?: string[], machineName?: string, tailnet?: boolean }} [options]
 * @returns {import('express').RequestHandler}
 */
function hostGuard({ allowedHosts = [], machineName = os.hostname(), tailnet = false } = {}) {
  const machine = machineName.toLowerCase();
  const names = new Set(['localhost', machine, `${machine}.local`, `${machine}.lan`, ...allowedHosts]);
  /** @param {string} host */
  const tailnetName = (host) => tailnet && (/^[a-z0-9-]+$/.test(host) || /^[a-z0-9-]+\.[a-z0-9-]+\.ts\.net$/.test(host));
  return (req, _res, next) => {
    const host = hostnameOf(req.headers.host);
    if (host && (net.isIP(host) !== 0 || names.has(host) || tailnetName(host))) return next();
    next(new AppError(403, 'This address is not allowed. Open the site by IP address, or add the name to ALLOWED_HOSTS in .env.'));
  };
}

/**
 * Refuse state-changing requests that another website sent. Browsers attach
 * Origin (and Sec-Fetch-Site) to such requests; our own page is same-origin.
 *
 * @returns {import('express').RequestHandler}
 */
function originGuard() {
  return (req, _res, next) => {
    if (SAFE_METHODS.has(req.method)) return next();
    if (req.headers['sec-fetch-site'] === 'cross-site') {
      return next(new AppError(403, 'Cross-site request refused'));
    }
    const origin = req.headers.origin;
    // "null" comes from sandboxed frames, data: pages and some redirects: never this site.
    if (origin === 'null') return next(new AppError(403, 'Cross-site request refused'));
    if (origin) {
      const originHost = URL.canParse(origin) ? new URL(origin).host.toLowerCase() : '';
      if (!originHost || originHost !== String(req.headers.host || '').toLowerCase()) {
        return next(new AppError(403, 'Cross-site request refused'));
      }
      return next();
    }
    // No Origin at all (older browsers and WebViews): accept only what another
    // site cannot send without a CORS preflight: a JSON body or the page's own
    // X-Requested-With header (public/app.js adds it to every change).
    const site = req.headers['sec-fetch-site'];
    const json = String(req.headers['content-type'] || '').toLowerCase().startsWith('application/json');
    if (site === 'same-origin' || site === 'none' || json || req.headers['x-requested-with']) return next();
    next(new AppError(403, 'Cross-site request refused'));
  };
}

const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  // Vue compiles the in-page template at runtime, which needs 'unsafe-eval'.
  "script-src 'self' 'unsafe-eval'",
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self'",
  // Posters come through Jarvis (/api/img), so images never load from elsewhere.
  "img-src 'self' data:",
  // Live TV fetches its ads ahead of time and plays them from memory.
  "media-src 'self' blob:",
  "connect-src 'self'",
  'frame-src https://www.youtube-nocookie.com',
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "object-src 'none'",
].join('; ');

/** @returns {import('express').RequestHandler} */
function securityHeaders() {
  return (_req, res, next) => {
    res.set({
      'Content-Security-Policy': CONTENT_SECURITY_POLICY,
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      'Cross-Origin-Resource-Policy': 'same-origin',
    });
    next();
  };
}

/**
 * Fixed-window request limiter, per device: the client address on the LAN, or
 * the device's tailnet address when Tailscale Serve forwarded the request
 * (every such request reaches the server from 127.0.0.1).
 *
 * @param {{ windowMs: number, max: number, message?: string, now?: () => number }} options
 * @returns {import('express').RequestHandler}
 */
function rateLimit({ windowMs, max, message = 'Too many requests. Slow down a little.', now = Date.now }) {
  /** @type {Map<string, { count: number, resetAt: number }>} */
  const hits = new Map();
  const MAX_TRACKED_CLIENTS = 2000;
  return (req, res, next) => {
    const key = res.locals?.user?.clientKey || req.ip || 'unknown';
    const time = now();
    let entry = hits.get(key);
    if (!entry || time >= entry.resetAt) {
      if (hits.size >= MAX_TRACKED_CLIENTS) hits.clear();
      entry = { count: 0, resetAt: time + windowMs };
      hits.set(key, entry);
    }
    entry.count += 1;
    if (entry.count > max) {
      res.set('Retry-After', String(Math.ceil((entry.resetAt - time) / 1000)));
      return next(new AppError(429, message));
    }
    next();
  };
}

/**
 * Wrap an async route so a rejected promise reaches the error handler instead
 * of becoming an unhandled rejection (Express 4 does not do this itself).
 *
 * @param {(req: import('express').Request, res: import('express').Response, next: import('express').NextFunction) => Promise<unknown>} handler
 * @returns {import('express').RequestHandler}
 */
function route(handler) {
  return (req, res, next) => {
    handler(req, res, next).catch(next);
  };
}

/**
 * Last middleware: turn any error into `{ error }` JSON. Only AppError and
 * UpstreamError messages are shown; everything else is logged and hidden.
 *
 * @param {import('./logger').Logger} logger
 * @returns {import('express').ErrorRequestHandler}
 */
function errorHandler(logger) {
  // Express identifies error handlers by their four parameters.
  return (err, req, res, _next) => {
    if (res.headersSent) return res.end();
    if (err instanceof AppError) {
      return res.status(err.status).json({ error: err.message });
    }
    if (err instanceof UpstreamError) {
      logger.warn('upstream failure', { service: err.service, path: req.path, cause: describe(err.cause) });
      return res.status(err.status).json({ error: err.message });
    }
    if (err?.type === 'entity.parse.failed' || err?.type === 'entity.too.large') {
      return res.status(err.status || 400).json({ error: 'Request body is not valid JSON' });
    }
    // An address with a broken %-code: Express could not read it.
    if (err instanceof URIError) return res.status(400).json({ error: 'That address is not valid' });
    logger.error('unhandled route error', { method: req.method, path: req.path, error: describe(err) });
    res.status(500).json({ error: 'Something went wrong on the server' });
  };
}

/** @param {unknown} err */
function describe(err) {
  if (err instanceof Error) {
    // fetch says only "fetch failed"; the network error (ECONNRESET, ENOTFOUND, ...) is its cause.
    const inner = /** @type {any} */ (err).cause;
    const code = inner && typeof inner === 'object' ? (inner.code || inner.name) : '';
    return `${err.name}: ${err.message}${code ? ` (${code})` : ''}`;
  }
  return err === undefined ? undefined : String(err);
}

// --- input validation helpers: each returns a clean value or throws a 400 ---

/**
 * @param {unknown} value
 * @param {string} name
 * @param {{ min?: number, max?: number, fallback?: number }} [range]
 */
function intParam(value, name, { min = 1, max = Number.MAX_SAFE_INTEGER, fallback } = {}) {
  if (value === undefined || value === '') {
    if (fallback !== undefined) return fallback;
    throw new AppError(400, `Missing ${name}`);
  }
  const text = String(value);
  const number = Number(text);
  if (!/^\d{1,15}$/.test(text) || number < min || number > max) {
    throw new AppError(400, `${name} must be a whole number from ${min} to ${max}`);
  }
  return number;
}

/**
 * @param {unknown} value
 * @param {string} name
 * @param {{ max: number, required?: boolean }} options
 */
function textParam(value, name, { max, required = true }) {
  if (value === undefined || value === null || value === '') {
    if (!required) return '';
    throw new AppError(400, `Missing ${name}`);
  }
  if (typeof value !== 'string') throw new AppError(400, `${name} must be text`);
  const text = value.trim();
  if (!text && required) throw new AppError(400, `Missing ${name}`);
  if (text.length > max) throw new AppError(400, `${name} is too long (max ${max} characters)`);
  return text;
}

/** @param {unknown} value */
function mediaType(value) {
  if (value === 'movie' || value === 'tv') return value;
  throw new AppError(400, 'Type must be "movie" or "tv"');
}

module.exports = {
  hostGuard,
  originGuard,
  securityHeaders,
  rateLimit,
  route,
  errorHandler,
  hostnameOf,
  intParam,
  textParam,
  mediaType,
  describe,
};
