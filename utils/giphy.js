const { GIPHYApiKey } = require('../config.json');

/**
 * Pick a random GIF for a search term.
 * @param {string} query
 * @param {{ limit?: number }} [options]
 * @returns {Promise<{ url: string, imageUrl: string } | null>} null when nothing matched
 */
async function randomGif(query, { limit = 50 } = {}) {
    const params = new URLSearchParams({ api_key: GIPHYApiKey, q: query, limit: String(limit), rating: 'r' });
    const response = await fetch(`https://api.giphy.com/v1/gifs/search?${params}`);
    if (!response.ok) throw new Error(`Giphy request failed: ${response.status}`);

    const json = await response.json();
    if (!json.data?.length) return null;

    const gif = json.data[Math.floor(Math.random() * json.data.length)];
    return { url: gif.url, imageUrl: embedImageUrl(gif.images) };
}

/**
 * Originals can be 20MB+ and Discord's embed proxy often fails to load them,
 * so prefer GIPHY's size-capped renditions (downsized_medium <5MB, downsized <2MB).
 */
function embedImageUrl(images) {
    return images.downsized_medium?.url
        || images.downsized?.url
        || images.fixed_height?.url
        || images.original.url;
}

module.exports = { randomGif };
