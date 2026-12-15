/**
 * What the chat bot knows about its own features, so "@bot can I cash out my
 * Bomb Bucks?" gets an answer grounded in this server instead of a guess.
 *
 * The command list is generated from client.commands, so it stays current as
 * commands are added. Context menu commands have no Discord description, so
 * they can export `description` themselves.
 */
const { ApplicationCommandOptionType } = require('discord.js');
const settings = require('../config/settings');
const { ITEMS } = require('./shop');

// Joke commands are self-explanatory (or their descriptions are just the joke), so list names only
const NAME_ONLY_CATEGORIES = new Set(['fun']);
const ADMIN_ONLY = /\b(admin|manage server)\b/i;

let cachedCommandList = null;

// First clause only, minus parentheticals: "Over/under on X today (line and odds...)" → "Over/under on X today"
function shorten(description) {
    return description.replace(/\s*\(.*?\)/g, '').split(/[.:—]\s/)[0].trim();
}

function describeCommands(client) {
    if (cachedCommandList) return cachedCommandList;

    const byCategory = new Map();
    const contextMenu = [];
    for (const command of client.commands.values()) {
        const json = command.data.toJSON();
        // Context menu builders carry a `type`; slash commands don't
        if (command.data.type !== undefined) {
            contextMenu.push(`"${json.name}"${command.description ? ` (${command.description})` : ''}`);
            continue;
        }
        if (ADMIN_ONLY.test(json.description)) continue;

        let entry = `/${json.name}`;
        const subcommands = (json.options || [])
            .filter(o => o.type === ApplicationCommandOptionType.Subcommand && !ADMIN_ONLY.test(o.description));
        if (subcommands.length > 0) entry += ` ${subcommands.map(sub => sub.name).join('|')}`;
        if (!NAME_ONLY_CATEGORIES.has(command.category)) entry += ` (${shorten(json.description)})`;

        const list = byCategory.get(command.category) || [];
        list.push(entry);
        byCategory.set(command.category, list);
    }

    cachedCommandList = [
        ...[...byCategory.entries()].sort().map(([category, entries]) => `${category}: ${entries.sort().join(', ')}`),
        `right-click a message → Apps: ${contextMenu.sort().join(', ')}`,
    ].join('\n');
    return cachedCommandList;
}

function describeEconomy() {
    const { economy, betting } = settings;
    const shopItems = Object.entries(ITEMS).map(([key, item]) => `${key} ${item.price}`).join(', ');
    return `${economy.name} ${economy.emoji}: server-only play money with no real-world value (no cashing out, gift cards, or trades outside the bot). Start with ${economy.startingBalance}; earn by chatting (${economy.chatMin}-${economy.chatMax}/msg, once a minute), leveling up (+${economy.levelUpBonus}), posting Wordle/MapTap scores (+${economy.scorePostBonus}). Spend in /shop (${shopItems}), on bets (${betting.minWager}-${betting.maxWager}; Wordle/MapTap over/unders are free daily picks that pay ~${betting.scorePickReward} if right, with an optional wager on top at fixed odds), /award tips, and Small Claims court fees.`;
}

// Words that suggest someone's asking about the bot's features rather than just chatting
const FEATURE_WORDS = /\bbomb ?bucks?\b|\b(coins?|cash|money|wallet|balance|shop|buy|bet|bets|betting|wager|award|nominat\w*|sue|court|quote|commands?|features?|level(s|ing)?|xp|leaderboard|stats)\b|\b(how do i|can i|what can you|is there a way)\b|(^|\s)\/[a-z]/i;

let commandNamePattern = null;

// Also trigger on any non-joke command name ("wordle", "maptap", "gmc"...); joke names like /this would fire constantly
function mentionsCommand(client, text) {
    if (!commandNamePattern) {
        const names = [...client.commands.values()]
            .filter(c => c.data.type === undefined && !NAME_ONLY_CATEGORIES.has(c.category))
            .map(c => c.data.name.replace(/[^a-z0-9]/g, ''));
        commandNamePattern = new RegExp(`\\b(${names.join('|')}|wordle|maptap)\\b`, 'i');
    }
    return commandNamePattern.test(text);
}

/**
 * Prompt section describing the bot's features, or '' when the conversation
 * isn't about them (so normal chat pays no extra tokens).
 * @param {string} conversationText - Recent messages, so follow-ups stay grounded
 */
function formatKnowledgeForPrompt(client, conversationText) {
    if (!FEATURE_WORDS.test(conversationText) && !mentionsCommand(client, conversationText)) return '';
    return `${describeEconomy()}

${describeCommands(client)}`;
}

module.exports = { formatKnowledgeForPrompt };
