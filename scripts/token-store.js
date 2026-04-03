/**
 * token-store.js — Mobile access token management for Claude Count.
 * Generates and validates 6-digit numeric PINs.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

class TokenStore {
  constructor(dataDir) {
    this._filePath = path.join(dataDir || path.join(__dirname, '..'), 'data', 'mobile-token.json');
    this._token = null;
    this._init();
  }

  _generatePin() {
    return String(crypto.randomInt(100000, 1000000));
  }

  _init() {
    try {
      if (fs.existsSync(this._filePath)) {
        const data = JSON.parse(fs.readFileSync(this._filePath, 'utf-8'));
        if (data.token && typeof data.token === 'string' && data.token.length === 6 && /^\d+$/.test(data.token)) {
          this._token = data.token;
          return;
        }
      }
    } catch { /* ignore */ }
    this._token = this._generatePin();
    this._persist();
  }

  getToken() { return this._token; }

  validate(candidate) {
    if (!this._token || !candidate) return false;
    if (candidate.length !== this._token.length) return false;
    try {
      return crypto.timingSafeEqual(Buffer.from(this._token, 'utf-8'), Buffer.from(candidate, 'utf-8'));
    } catch { return false; }
  }

  regenerate() {
    this._token = this._generatePin();
    this._persist();
    return this._token;
  }

  _persist() {
    try {
      const dir = path.dirname(this._filePath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(this._filePath, JSON.stringify({ token: this._token }), 'utf-8');
    } catch (err) {
      console.error('[TokenStore] Failed to persist:', err.message);
    }
  }
}

module.exports = TokenStore;
