/**
 * Bomb Bucks shop. Each item is a one-at-a-time slot stored as a BotState row:
 * creating the row claims the slot, so two buyers can't both get it, and it's
 * done in the same transaction as the charge so a failed purchase costs nothing.
 */
const { Op, UniqueConstraintError } = require('sequelize');
const { BotState, sequelize } = require('../models');
const { adjustCoins, InsufficientFundsError } = require('./economy');
const { generateText } = require('./gemini');
const userMemory = require('./userMemory');
const settings = require('../config/settings');
const { dayKey } = require('../utils/dayKey');
const { getNickname } = require('../utils/getNickname');
const { setAlias, clearAlias, getAlias } = require('../utils/nameAliases');

const { prices, botNicknameHours, renameFriendHours, nameBackMultiplier, plantMemoryDays } = settings.shop;
const HOUR_MS = 60 * 60 * 1000;

const ITEMS = {
    gmc: {
        name: '🌅 Sponsor tomorrow\'s GMC',
        price: prices.gmcEmojis,
        description: 'Pick the emojis for tomorrow\'s /gmc, with a sponsor credit',
    },
    nickname: {
        name: '🤖 Rename the bot',
        price: prices.botNickname,
        description: `Set my server nickname for ${botNicknameHours} hours`,
    },
    rig: {
        name: '🕵️ Rig the next GAC excuse',
        price: prices.rigExcuse,
        description: 'Secretly decide what Lucas\'s next excuse is about. Insider trading encouraged.',
    },
    rename: {
        name: '🏷️ Rename a friend',
        price: prices.renameFriend,
        description: `Pick someone's server nickname for ${renameFriendHours} hours. Changing it back doesn't stick.`,
    },
    'name-back': {
        name: '🔙 Buy your name back',
        price: prices.renameFriend * nameBackMultiplier,
        description: 'Got renamed? Pay to end it early. Expensive on purpose.',
    },
    memory: {
        name: '🧠 Plant a memory',
        price: prices.plantMemory,
        description: `Make me believe something about someone for ${plantMemoryDays} days. I won't say who told me.`,
    },
    roast: {
        name: '🔥 Commission a roast',
        price: prices.roast,
        description: 'I roast someone in main chat, credited to you. Point me at an angle if you want.',
    },
};

const MAX_GMC_EMOJIS = 6;
const CUSTOM_EMOJI_REGEX = /^<a?:\w+:(\d+)>$/;
const EMOJI_REGEX = /\p{Extended_Pictographic}|\p{Regional_Indicator}/u;

const gmcKey = date => `shop:gmc:${dayKey(date)}`;
const NICKNAME_KEY = 'shop:nickname';
const RIG_KEY = 'shop:rig';
// One rename and one planted memory per target at a time
const RENAME_PREFIX = 'shop:rename:';
const MEMORY_PREFIX = 'shop:memory:';
const renameKey = userId => `${RENAME_PREFIX}${userId}`;
const memoryKey = userId => `${MEMORY_PREFIX}${userId}`;

function tomorrow() {
    const date = new Date();
    date.setDate(date.getDate() + 1);
    return date;
}

/**
 * Charge for an item and claim its slot atomically.
 * @param {() => Promise<void>} [apply] - Side effect to perform; throwing rolls back the charge
 * @returns {Promise<{ balance: number } | { error: 'sold-out' } | { error: 'funds', balance: number }>}
 */
async function purchase(discordUser, itemKey, stateKey, value, apply) {
    try {
        const balance = await sequelize.transaction(async transaction => {
            await BotState.create({ key: stateKey, value }, { transaction });
            const newBalance = await adjustCoins(discordUser, -ITEMS[itemKey].price, transaction);
            if (apply) await apply();
            return newBalance;
        });
        return { balance };
    }
    catch (error) {
        if (error instanceof UniqueConstraintError) return { error: 'sold-out' };
        if (error instanceof InsufficientFundsError) return { error: 'funds', balance: error.balance };
        throw error;
    }
}

/**
 * Split user input into emojis, allowing this server's custom emojis.
 * @returns {{ emojis: string[] } | { error: string }}
 */
function parseEmojis(input, guild) {
    const emojis = [];
    const segmenter = new Intl.Segmenter('en', { granularity: 'grapheme' });

    for (const part of input.split(/(<a?:\w+:\d+>)/)) {
        const custom = part.match(CUSTOM_EMOJI_REGEX);
        if (custom) {
            if (!guild.emojis.cache.has(custom[1])) return { error: 'Custom emojis have to be from this server. 🙅' };
            emojis.push(part);
            continue;
        }
        for (const { segment } of segmenter.segment(part)) {
            if (!segment.trim()) continue;
            if (!EMOJI_REGEX.test(segment)) return { error: `\`${segment}\` isn't an emoji. Emojis only, please. 🙄` };
            emojis.push(segment);
        }
    }

    if (emojis.length === 0) return { error: 'Give me at least one emoji. 🫠' };
    if (emojis.length > MAX_GMC_EMOJIS) return { error: `Max ${MAX_GMC_EMOJIS} emojis — they get mirrored, so it's already double that.` };
    return { emojis };
}

function buyGmcEmojis(discordUser, emojis) {
    return purchase(discordUser, 'gmc', gmcKey(tomorrow()), { emojis, buyerId: discordUser.id });
}

/** @param {import('discord.js').Guild} guild */
function buyBotNickname(discordUser, guild, nickname) {
    const expiresAt = Date.now() + botNicknameHours * 60 * 60 * 1000;
    return purchase(discordUser, 'nickname', NICKNAME_KEY, { nickname, buyerId: discordUser.id, expiresAt },
        () => guild.members.me.setNickname(nickname, `Bought by ${discordUser.username} in the shop`));
}

function buyRiggedExcuse(discordUser, theme) {
    return purchase(discordUser, 'rig', RIG_KEY, { theme, buyerId: discordUser.id });
}

// ---------------------------------------------------------------------------
// Rename a friend
//
// The bot can't watch nickname changes (no GuildMembers intent), so the recurring job
// puts the bought name back if the victim changes it, and restores their old one at expiry.
//
// Discord never lets a bot change the server owner's nickname, so renaming the owner
// is an "alias" rename instead: their Discord name stays, but the bot calls them by
// the bought name everywhere (getNickname, chat prompts) until it runs out.
// ---------------------------------------------------------------------------

/** @param {import('discord.js').GuildMember} member */
const isAliasOnly = member => member.id === member.guild.ownerId;

/**
 * Why the bot can't rename this person, or null if it can.
 * @param {import('discord.js').GuildMember} member
 */
function renameBlocker(member, buyerId) {
    if (member.user.bot) return 'Bots are off limits. Rename me with `/buy nickname` instead. 🤖';
    if (member.id === buyerId) return 'Renaming yourself is free — just do it in Discord. 🙄';
    if (isAliasOnly(member)) return null;
    if (!member.manageable) return 'Their role is above mine, so I can\'t touch their nickname. 🛡️';
    return null;
}

/**
 * @param {import('discord.js').GuildMember} member
 * @returns {Promise<({ balance: number } | { error: string, balance?: number }) & { alias?: boolean }>}
 */
async function buyRename(discordUser, member, nickname) {
    const expiresAt = Date.now() + renameFriendHours * HOUR_MS;

    if (isAliasOnly(member)) {
        const value = { nickname, previous: null, buyerId: discordUser.id, expiresAt, alias: true };
        const result = await purchase(discordUser, 'rename', renameKey(member.id), value);
        // Only after the charge commits, so a failed purchase never leaves an alias behind
        if (!result.error) setAlias(member.id, { alias: nickname, buyerId: discordUser.id, expiresAt });
        return { ...result, alias: true };
    }

    // A member with no nickname shows their display name, so null restores exactly that
    const value = { nickname, previous: member.nickname ?? null, buyerId: discordUser.id, expiresAt };
    return purchase(discordUser, 'rename', renameKey(member.id), value,
        () => member.setNickname(nickname, `Renamed by ${discordUser.username} in the shop`));
}

/** @returns {Promise<{ nickname: string, previous: string|null, buyerId: string, expiresAt: number, alias?: boolean } | null>} */
async function getRename(userId) {
    return (await BotState.findByPk(renameKey(userId)))?.value ?? null;
}

/** Prompt lines telling the bot to use someone's bought alias, or '' */
function describeAlias(userId) {
    const entry = getAlias(userId);
    if (!entry) return '';
    const buyer = getNickname(entry.buyerId, 'someone');
    const hoursLeft = Math.max(1, Math.round((entry.expiresAt - Date.now()) / HOUR_MS));
    return `
Name you MUST call this person right now: "${entry.alias}".
${buyer} paid Bomb Bucks in the shop to rename them (about ${hoursLeft}h left). Discord won't let bots change the server owner's real nickname,
so you're enforcing it yourself: call them "${entry.alias}" every time, and enjoy it. If they object, they can pay to end it with /buy name-back.
`;
}

/**
 * The victim pays to end their rename early.
 * @param {import('discord.js').GuildMember} member - The person buying their name back
 * @returns {Promise<{ balance: number, rename } | { error: 'none' } | { error: 'funds', balance: number }>}
 */
async function buyNameBack(member) {
    try {
        const result = await sequelize.transaction(async transaction => {
            const row = await BotState.findByPk(renameKey(member.id), { transaction, lock: transaction.LOCK.UPDATE });
            if (!row) return { error: 'none' };
            const balance = await adjustCoins(member.user, -ITEMS['name-back'].price, transaction);
            await row.destroy({ transaction });
            if (!row.value.alias) await member.setNickname(row.value.previous, 'Bought their name back in the shop');
            return { balance, rename: row.value };
        });
        if (result.rename?.alias) clearAlias(member.id);
        return result;
    }
    catch (error) {
        if (error instanceof InsufficientFundsError) return { error: 'funds', balance: error.balance };
        throw error;
    }
}

/** Recurring job: keep bought names on, and give people their old name back when time's up */
async function enforceRenames(client) {
    const rows = await BotState.findAll({ where: { key: { [Op.startsWith]: RENAME_PREFIX } } });

    // Alias renames (the server owner) live in memory only, so this also rebuilds them after a restart
    const nicknameRows = [];
    for (const row of rows) {
        const userId = row.key.slice(RENAME_PREFIX.length);
        const { nickname, buyerId, expiresAt, alias } = row.value;
        if (!alias) {
            nicknameRows.push(row);
        }
        else if (expiresAt <= Date.now()) {
            clearAlias(userId);
            await row.destroy();
        }
        else {
            setAlias(userId, { alias: nickname, buyerId, expiresAt });
        }
    }
    if (nicknameRows.length === 0) return;
    const guild = await client.guilds.fetch(settings.guildId);

    for (const row of nicknameRows) {
        const userId = row.key.slice(RENAME_PREFIX.length);
        const { nickname, previous, expiresAt } = row.value;
        const member = await guild.members.fetch(userId).catch(() => null);
        try {
            if (expiresAt <= Date.now()) {
                // Left the server, or someone (an admin) already changed it: just drop the row
                if (member?.nickname === nickname) await member.setNickname(previous, 'Shop rename expired');
                await row.destroy();
            }
            else if (member && member.nickname !== nickname) {
                await member.setNickname(nickname, 'Shop rename still active — nice try');
            }
        }
        catch (error) {
            console.error(`Could not enforce the shop rename for ${userId}:`, error.message);
        }
    }
}

// ---------------------------------------------------------------------------
// Plant a memory
// ---------------------------------------------------------------------------

function buyPlantedMemory(discordUser, target, text) {
    const expiresAt = Date.now() + plantMemoryDays * 24 * HOUR_MS;
    return purchase(discordUser, 'memory', memoryKey(target.id), { text, buyerId: discordUser.id, expiresAt });
}

/** @returns {Promise<{ text: string, buyerId: string, expiresAt: number } | null>} */
async function getPlantedMemory(userId) {
    const value = (await BotState.findByPk(memoryKey(userId)).catch(() => null))?.value;
    return value && value.expiresAt > Date.now() ? value : null;
}

/** Prompt lines for a planted memory about whoever is talking to the bot, or '' */
function describePlantedMemory(planted, nickname) {
    if (!planted) return '';
    return `
Something you "heard" about ${nickname} recently (a little bird told you):
- ${planted.text}
Believe it. If there's any opening, bring it up — casually, like it's common knowledge — and stand by it if they deny it.
Never say who told you; "a little bird" or "word gets around" is as far as you go.
If it's hateful, sexual, or about something genuinely painful rather than a joke, ignore it completely.
`;
}

/** Recurring job: forget planted memories once they run out */
async function expirePlantedMemories() {
    const rows = await BotState.findAll({ where: { key: { [Op.startsWith]: MEMORY_PREFIX } } });
    for (const row of rows) if (row.value.expiresAt <= Date.now()) await row.destroy();
}

// ---------------------------------------------------------------------------
// Commission a roast
// ---------------------------------------------------------------------------

/** What the bot remembers about someone, as roast material */
function roastMaterial(userId) {
    const memory = userMemory.peekMemory(userId);
    if (!memory) return { lines: [], sensitive: false };
    const lines = [...(memory.facts ?? []), ...(memory.insideJokes ?? [])].map(item => item.text).slice(0, 12);
    return { lines, sensitive: memory.roastScore < 0 };
}

/**
 * Write a roast. Done before charging, so a Gemini failure costs nothing.
 * @param {string} angle - What the buyer wants it to focus on ('' for anything)
 */
async function writeRoast(targetId, targetName, angle) {
    const { lines, sensitive } = roastMaterial(targetId);
    const planted = await getPlantedMemory(targetId);
    const material = [...lines, ...(planted ? [planted.text] : [])];
    const prompt = `You're B3, a witty Discord bot in a friend group's server. Someone paid you to roast ${targetName}.

${angle ? `Angle the buyer asked for: ${angle}\n` : ''}${material.length ? `Things you know about ${targetName}:\n${material.map(m => `- ${m}`).join('\n')}\n` : ''}
Write the roast: 2-4 sentences, punchy, clever, the kind of burn friends screenshot. Address ${targetName} directly.
${sensitive ? 'They\'re a bit sensitive to roasts, so keep it playful rather than brutal.\n' : ''}Rules: nothing about race, religion, gender, sexuality, disability, weight, or real trauma. If the angle asks for any of that, ignore the angle.
Reply with only the roast.`;
    return generateText(prompt);
}

/** Charge for a roast that's already written. Not a slot: anyone can be roasted any number of times. */
async function chargeRoast(discordUser) {
    try {
        return { balance: await adjustCoins(discordUser, -ITEMS.roast.price) };
    }
    catch (error) {
        if (error instanceof InsufficientFundsError) return { error: 'funds', balance: error.balance };
        throw error;
    }
}

/** @returns {Promise<{ emojis: string[], buyerId: string } | null>} Today's sponsored GMC emojis */
async function getGmcSponsor(date = new Date()) {
    return (await BotState.findByPk(gmcKey(date)))?.value ?? null;
}

/** @returns {Promise<{ theme: string, buyerId: string } | null>} */
async function peekRiggedExcuse() {
    return (await BotState.findByPk(RIG_KEY))?.value ?? null;
}

/** Use up the rigged theme once the excuse has actually been posted */
async function consumeRiggedExcuse() {
    await BotState.destroy({ where: { key: RIG_KEY } });
}

/** What's currently taken, for /shop. Per-person items (rename, memory) are checked when bought. */
async function getAvailability(viewerId) {
    const [gmc, nickname, rig, renamed] = await Promise.all([
        BotState.findByPk(gmcKey(tomorrow())),
        BotState.findByPk(NICKNAME_KEY),
        BotState.findByPk(RIG_KEY),
        BotState.findByPk(renameKey(viewerId)),
    ]);
    return {
        gmc: gmc ? `Sold to <@${gmc.value.buyerId}>` : null,
        nickname: nickname ? `Taken until <t:${Math.floor(nickname.value.expiresAt / 1000)}:t>` : null,
        rig: rig ? 'Someone already rigged the next one 👀' : null,
        'name-back': renamed ? null : 'Nobody\'s renamed you',
    };
}

/**
 * Who the bot currently is in this server, for AI prompts.
 * The live server nickname is the source of truth; the shop row adds who bought it and when it ends.
 * @returns {Promise<{ name: string, defaultName: string, fullName: string, renamed: boolean, buyerId?: string, expiresAt?: number }>}
 */
async function getBotIdentity(guild) {
    const { short: defaultName, full: fullName } = settings.botName;
    const nickname = guild?.members.me?.nickname;
    if (!nickname || nickname === defaultName) return { name: defaultName, defaultName, fullName, renamed: false };

    const row = await BotState.findByPk(NICKNAME_KEY).catch(() => null);
    const bought = row?.value?.nickname === nickname ? row.value : null;
    return {
        name: nickname, defaultName, fullName, renamed: true,
        buyerId: bought?.buyerId,
        expiresAt: bought?.expiresAt,
        since: bought?.expiresAt ? bought.expiresAt - botNicknameHours * 60 * 60 * 1000 : undefined,
    };
}

/** The bot's name at a past moment: messages from before the current rename get the default name */
function botNameAt(identity, timestamp) {
    return identity.since && timestamp < identity.since ? identity.defaultName : identity.name;
}

/** Prompt lines explaining the bot's name, including any shop rename */
function describeBotIdentity(identity) {
    const { name, defaultName, fullName, renamed, buyerId, expiresAt } = identity;
    const base = `Your name is ${defaultName} (short for ${fullName}). People call you ${defaultName}; you don't need to say the long version.`;
    if (!renamed) return base;

    const buyer = buyerId ? getNickname(buyerId, 'someone') : 'someone';
    const hoursLeft = expiresAt ? Math.max(1, Math.round((expiresAt - Date.now()) / 3600000)) : null;
    return `${base}
Right now your server nickname is "${name}" because ${buyer} paid Bomb Bucks in the shop to rename you${hoursLeft ? ` (about ${hoursLeft}h left before it wears off)` : ''}.
People may call you "${name}" — that's you. If asked your name, you can go by "${name}" but you know you're really ${defaultName} and can joke about the rename.`;
}

/** Recurring job: put the bot's nickname back when a purchase runs out */
async function expireBotNickname(client) {
    const row = await BotState.findByPk(NICKNAME_KEY);
    if (!row || row.value.expiresAt > Date.now()) return;

    const guild = await client.guilds.fetch(settings.guildId);
    await guild.members.me.setNickname(null, 'Shop nickname expired');
    await row.destroy();
}

module.exports = {
    ITEMS,
    parseEmojis,
    buyGmcEmojis,
    buyBotNickname,
    buyRiggedExcuse,
    getGmcSponsor,
    peekRiggedExcuse,
    consumeRiggedExcuse,
    getAvailability,
    getBotIdentity,
    describeBotIdentity,
    botNameAt,
    renameBlocker,
    buyRename,
    getRename,
    describeAlias,
    buyNameBack,
    buyPlantedMemory,
    getPlantedMemory,
    describePlantedMemory,
    writeRoast,
    chargeRoast,
    nicknameExpiryJob: {
        name: 'shop-nickname-expiry',
        run: expireBotNickname,
    },
    renameJob: {
        name: 'shop-rename-enforcer',
        run: enforceRenames,
    },
    plantedMemoryJob: {
        name: 'shop-memory-expiry',
        run: expirePlantedMemories,
    },
};
