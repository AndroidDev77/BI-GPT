/*
 * hashing.js — shared by the service worker (via importScripts) and the
 * content scripts (listed before content.js in manifest.json).
 * Classic script: exposes globalThis.AgentBridgeHash.
 */
(function (root) {
  'use strict';

  /** Normalise text so cosmetic whitespace differences do not change the hash. */
  function normalizeText(text) {
    return String(text == null ? '' : text)
      .replace(/\r\n?/g, '\n')
      .replace(/[ \t\u00a0]+/g, ' ')
      .replace(/ *\n */g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  /** Remove every whitespace character; used to verify composer contents. */
  function compact(text) {
    return String(text == null ? '' : text).replace(/\s+/g, '');
  }

  async function sha256Hex(text) {
    const data = new TextEncoder().encode(String(text));
    const buf = await crypto.subtle.digest('SHA-256', data);
    return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
  }

  /** Hash of the normalised message text. */
  function hashMessage(text) {
    return sha256Hex(normalizeText(text));
  }

  /** Random identifier such as "ab-k3j9x0q2m7p1". */
  function randomId(prefix) {
    const alphabet = '0123456789abcdefghijklmnopqrstuvwxyz';
    const bytes = new Uint8Array(12);
    crypto.getRandomValues(bytes);
    let s = '';
    for (const b of bytes) s += alphabet[b % alphabet.length];
    return (prefix || 'id') + '-' + s;
  }

  root.AgentBridgeHash = Object.freeze({ normalizeText, compact, sha256Hex, hashMessage, randomId });
})(globalThis);
