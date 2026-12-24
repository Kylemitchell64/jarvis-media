'use strict';

/**
 * An error whose message is safe to show to the browser.
 * Anything that is not an AppError or UpstreamError is reported as a bare 500.
 */
class AppError extends Error {
  /**
   * @param {number} status HTTP status to answer with
   * @param {string} message Shown to the user as-is
   * @param {{ code?: string, cause?: unknown }} [options]
   */
  constructor(status, message, options = {}) {
    super(message, { cause: options.cause });
    this.name = 'AppError';
    this.status = status;
    this.code = options.code;
  }
}

/** A dependency (TMDB, Plex, qBittorrent, Jackett) failed or timed out. */
class UpstreamError extends Error {
  /**
   * @param {string} service Human name of the dependency
   * @param {string} message Safe to show; must never contain a URL, key or token
   * @param {{ status?: number, cause?: unknown }} [options]
   */
  constructor(service, message, options = {}) {
    super(message, { cause: options.cause });
    this.name = 'UpstreamError';
    this.service = service;
    this.status = options.status ?? 502;
  }
}

/** Thrown instead of calling a dependency that has been failing repeatedly. */
class CircuitOpenError extends UpstreamError {
  /** @param {string} service */
  constructor(service) {
    super(service, `${service} is not responding. Trying again shortly.`, { status: 503 });
    this.name = 'CircuitOpenError';
  }
}

module.exports = { AppError, UpstreamError, CircuitOpenError };
