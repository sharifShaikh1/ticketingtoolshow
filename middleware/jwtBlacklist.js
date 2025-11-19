// Redis-backed JWT blacklist
// Replaces in-memory Set with Redis keys that expire using token exp claim as TTL.
// This persists across restarts and works across multiple instances.

const { createClient } = require('redis');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');

const redisUrl = process.env.REDIS_URL || 'redis://127.0.0.1:6379';
const client = createClient({ url: redisUrl });
client.on('error', (err) => console.error('[JWT BLACKLIST][redis] Client Error', err));
(async () => {
  try {
    await client.connect();
    console.log('[JWT BLACKLIST] Connected to Redis at', redisUrl);
  } catch (err) {
    console.error('[JWT BLACKLIST] Failed to connect to Redis:', err.message);
  }
})();

const prefix = 'jwt:blacklist:';

function tokenKey(token) {
  // Use a hash of the token to keep keys short and avoid leaking token contents in Redis
  const hash = crypto.createHash('sha256').update(token).digest('hex');
  return `${prefix}${hash}`;
}

const jwtBlacklist = {
  /**
   * Add a token to the blacklist with TTL derived from token.exp
   * @param {string} token
   */
  async add(token) {
    if (!token) return;
    try {
      const decoded = jwt.decode(token) || {};
      let ttl = 24 * 60 * 60; // default 24 hours fallback in seconds
      if (decoded && decoded.exp) {
        ttl = Math.max(1, Math.floor(decoded.exp - Date.now() / 1000));
      }
      const key = tokenKey(token);
      // Set the key with expiry
      await client.set(key, '1', { EX: ttl });
      console.log(`[JWT BLACKLIST] Blacklisted token stored in Redis (ttl=${ttl}s)`);
    } catch (err) {
      console.error('[JWT BLACKLIST] Error blacklisting token in Redis:', err.message);
    }
  },

  /**
   * Check if a token is blacklisted
   * @param {string} token
   * @returns {Promise<boolean>}
   */
  async isBlacklisted(token) {
    if (!token) return false;
    try {
      const key = tokenKey(token);
      const exists = await client.exists(key);
      return exists === 1;
    } catch (err) {
      console.error('[JWT BLACKLIST] Error checking token in Redis:', err.message);
      // If Redis is unavailable, return false to avoid blocking all requests.
      // Choose your failure mode (fail-open vs fail-closed) based on your policy.
      return false;
    }
  },

  /**
   * For monitoring: approximate size (expensive)
   */
  async size() {
    try {
      const keys = await client.keys(`${prefix}*`);
      return keys.length;
    } catch (err) {
      console.error('[JWT BLACKLIST] Error getting size from Redis:', err.message);
      return -1;
    }
  },

  /**
   * Clear all blacklisted tokens (use with caution)
   */
  async clear() {
    try {
      const keys = await client.keys(`${prefix}*`);
      if (keys.length > 0) {
        await client.del(keys);
      }
      console.log('[JWT BLACKLIST] Cleared blacklisted tokens from Redis');
    } catch (err) {
      console.error('[JWT BLACKLIST] Error clearing blacklist in Redis:', err.message);
    }
  }
};

module.exports = jwtBlacklist;