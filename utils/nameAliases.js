/**
 * Names the bot calls people by instead of their stored nickname.
 *
 * Used for shop renames Discord won't allow (the server owner, or anyone whose role is above the bot's, can't be
 * renamed by the bot), so the rename lives inside the bot instead. In memory only:
 * services/shop.js rebuilds it from BotState on every rename-enforcer tick.
 */

/** @type {Map<string, { alias: string, buyerId: string, expiresAt: number }>} */
const aliases = new Map();

function setAlias(userId, entry) {
  aliases.set(userId, entry);
}

function clearAlias(userId) {
  aliases.delete(userId);
}

/** @returns {{ alias: string, buyerId: string, expiresAt: number } | null} */
function getAlias(userId) {
  const entry = aliases.get(userId);
  return entry && entry.expiresAt > Date.now() ? entry : null;
}

module.exports = { setAlias, clearAlias, getAlias };
