/**
 * Betting service. Every bet belongs to a BetMarket. Wagers come out of the
 * bettor's Bomb Bucks when placed; settling pays winners their stake back plus
 * winnings, and voiding refunds everyone.
 *
 * Payout modes:
 * - fixed: each option carries a net multiplier priced from history (GAC categories,
 *          over/unders, deth toots) — see oddsFor()
 * - pool:  winners split the losers' stakes pro rata, capped so nobody wins more than
 *          poolMaxPayout × their wager; unmatched money goes back (custom yes/no bets) — see poolPayout()
 * - free:  Wordle/MapTap over/unders. Every pick is free and a right one earns its option's
 *          `reward` (see pickReward()); an optional wager on top pays the option's fixed-odds
 *          `multiplier` like a fixed bet. A wager of 0 is a free pick only.
 *
 * Lock order is always market row → user rows, so bets and settlements can't deadlock.
 */
const { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, ThreadAutoArchiveDuration } = require('discord.js');
const { Op, UniqueConstraintError } = require('sequelize');
const { Bet, BetMarket, WordleScore, MapTapScore, DethTootLog, sequelize } = require('../models');
const { adjustCoins, formatCoins, InsufficientFundsError } = require('./economy');
const { localDateKey } = require('./scheduler');
const { betting, channels } = require('../config/settings');
const { getWordleNumber } = require('../utils/wordle');
const { getNickname } = require('../utils/getNickname');
const { fetchMessage, truncate } = require('../utils/messages');

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

function endOfToday() {
    const end = new Date();
    end.setHours(23, 59, 59, 999);
    return end;
}

function isOpen(market) {
    return market.status === 'open' && (!market.closesAt || market.closesAt > new Date());
}

function optionLabel(market, value) {
    return market.options.find(o => o.value === value)?.label ?? value;
}

/**
 * Net payout per coin for an outcome with probability p: fair odds scaled by
 * the payout rate (below 1 = house edge), rounded to 0.1 and capped at 10:1.
 */
function oddsFor(p, payoutRate) {
    const fair = (1 - p) / p;
    return Math.min(10, Math.max(0.1, Math.round(fair * payoutRate * 10) / 10));
}

/**
 * Coins a free pick earns if right, for an outcome with probability p. Paying 2(1-p) × the base
 * makes p × reward the same on both sides, so neither side is free money: it's all about the read.
 */
function pickReward(p) {
    return Math.max(1, Math.round(betting.scorePickReward * 2 * (1 - p)));
}

function isFree(market) {
    return market.payoutMode === 'free';
}

/** Probability from k hits in n tries, smoothed so small samples never say 0% or 100% */
function smoothedProbability(k, n) {
    return (k + 1) / (n + 2);
}

/** Auto markets are keyed so everyone's bets on the same event land in one row */
async function findOrCreateMarket(key, defaults) {
    const existing = await BetMarket.findOne({ where: { key } });
    if (existing) return existing;
    try {
        return await BetMarket.create({ ...defaults, key });
    }
    catch (error) {
        if (!(error instanceof UniqueConstraintError)) throw error;
        return BetMarket.findOne({ where: { key } });
    }
}

/**
 * Place or change a bet. Changing refunds the old wager before taking the new one.
 * @returns {Promise<{ error: string } | { changed: boolean, balance: number }>}
 */
async function placeBet(market, discordUser, choice, wager) {
    if (!market.options.some(o => o.value === choice)) return { error: "That's not one of the options. 🤨" };
    // You control your own score and your own toots
    if (market.subjectUserId === discordUser.id) return { error: 'No betting on yourself — that\'s match fixing. 🚔' };
    const freePickOnly = isFree(market) && wager === 0;
    if (!freePickOnly && (wager < betting.minWager || wager > betting.maxWager)) {
        const orFree = isFree(market) ? ' (or leave it blank for a free pick)' : '';
        return { error: `Wagers must be between ${formatCoins(betting.minWager)} and ${formatCoins(betting.maxWager)}${orFree}.` };
    }

    try {
        return await sequelize.transaction(async transaction => {
            const lock = { transaction, lock: transaction.LOCK.UPDATE };
            // Re-read under lock so a bet can't slip in after the market settles
            const current = await BetMarket.findByPk(market.id, lock);
            if (!current || !isOpen(current)) return { error: 'Betting on that is closed. 🔒' };

            const existing = await Bet.findOne({ where: { marketId: market.id, userId: discordUser.id }, ...lock });
            const balance = await adjustCoins(discordUser, (existing?.wager ?? 0) - wager, transaction);

            if (existing) {
                await existing.update({ choice, wager }, { transaction });
            }
            else {
                await Bet.create({ marketId: market.id, userId: discordUser.id, username: discordUser.username, choice, wager }, { transaction });
            }
            return { changed: Boolean(existing), balance };
        });
    }
    catch (error) {
        if (!(error instanceof InsufficientFundsError)) throw error;
        // error.needed is the extra beyond any wager being replaced
        const available = error.balance + wager - error.needed;
        return { error: `You only have ${formatCoins(available)} to bet with. Go chat some more. 💬` };
    }
}

/**
 * Split a whole number of coins in proportion to weights, so the parts add up exactly
 * (largest remainder: everyone gets their floor, leftovers go to the biggest fractions).
 * @returns {number[]}
 */
function apportion(total, weights) {
    const sum = weights.reduce((a, b) => a + b, 0);
    const exact = weights.map(w => w / sum * total);
    const parts = exact.map(Math.floor);
    let left = total - parts.reduce((a, b) => a + b, 0);
    const byRemainder = exact.map((x, i) => [x - parts[i], i]).sort((a, b) => b[0] - a[0]);
    for (const [, i] of byRemainder) {
        if (left-- <= 0) break;
        parts[i] += 1;
    }
    return parts;
}

/**
 * How much changes hands in a pool: what the losers put in, but never more than
 * poolMaxPayout × what the winners risked. Below that cap the winners split the
 * whole losing side; above it, the losers' extra is unmatched and comes back to them.
 * With a cap of 1 that's even money — 5 against 500 swaps 5 coins and refunds 495.
 */
function poolPayout(winningStake, losingStake) {
    return Math.min(losingStake, Math.floor(winningStake * betting.poolMaxPayout));
}

/** The pool rule in a line, for the bet card */
function poolRuleText() {
    const cap = betting.poolMaxPayout;
    return cap === 1
        ? 'Even money: win as much as you bet. Money the other side can\'t cover is refunded.'
        : `Winners split the other side's pot, up to ${cap}× their bet. Anything left over is refunded.`;
}

/**
 * Net result per bet, or all zeros when a pool has nobody on one side.
 * @returns {{ nets: Map<number, number>, refunded: boolean }}
 */
function computeNets(market, bets, outcome) {
    const nets = new Map();

    if (market.payoutMode === 'pool') {
        const winners = bets.filter(b => b.choice === outcome);
        const losers = bets.filter(b => b.choice !== outcome);
        const winningStake = winners.reduce((sum, b) => sum + b.wager, 0);
        const losingStake = losers.reduce((sum, b) => sum + b.wager, 0);
        // Nobody to win from (or nobody won): give everyone their stake back
        if (winningStake === 0 || losingStake === 0) {
            for (const bet of bets) nets.set(bet.id, 0);
            return { nets, refunded: true };
        }
        // Winners split the payout by stake, and losers cover it by stake, so it adds up exactly
        const payout = poolPayout(winningStake, losingStake);
        apportion(payout, winners.map(b => b.wager)).forEach((won, i) => nets.set(winners[i].id, won));
        apportion(payout, losers.map(b => b.wager)).forEach((lost, i) => nets.set(losers[i].id, -lost));
        return { nets, refunded: false };
    }

    const winner = market.options.find(o => o.value === outcome);
    const multiplier = winner?.multiplier ?? 0;
    // Free picks: right ones also get the bonus, on top of anything their wager won
    const bonus = isFree(market) ? winner?.reward ?? 0 : 0;
    for (const bet of bets) {
        nets.set(bet.id, bet.choice === outcome ? bonus + Math.floor(bet.wager * multiplier) : -bet.wager);
    }
    return { nets, refunded: false };
}

/** " (450 unmatched, refunded)" for a loser who only lost part of their stake */
function unmatchedNote(wager, net) {
    const back = wager + net;
    return net < 0 && back > 0 ? ` (${back.toLocaleString('en-US')} unmatched, refunded)` : '';
}

/** "All 3 wagers refunded." (free picks: "3 picks cancelled", plus any wagers refunded) */
function voidedText(market, bets) {
    const s = bets.length !== 1 ? 's' : '';
    if (!isFree(market)) return `All ${bets.length} wager${s} refunded.`;
    return `${bets.length} pick${s} cancelled${bets.some(b => b.wager > 0) ? '; any wagers were refunded' : ''}.`;
}

function summarize(market, bets, nets, outcome, refunded, refundNotes) {
    if (bets.length === 0) return null;

    if (outcome === null) {
        return `🚫 **Bet called off:** ${market.question}\n${voidedText(market, bets)}`;
    }

    const lines = bets.map(bet => {
        const net = nets.get(bet.id);
        if (isFree(market) && net === 0) return `❌ <@${bet.userId}> missed`;
        if (refundNotes.has(bet.userId)) return `↩️ <@${bet.userId}> refunded ${formatCoins(bet.wager)} — ${refundNotes.get(bet.userId)}`;
        if (refunded) return `↩️ <@${bet.userId}> refunded ${formatCoins(bet.wager)}`;
        if (net >= 0) return `✅ <@${bet.userId}> +${formatCoins(net)}`;
        return `❌ <@${bet.userId}> -${formatCoins(-net)}${unmatchedNote(bet.wager, net)}`;
    });
    const note = refunded ? '\n-# Nobody on the other side, so everyone got their stake back.' : '';
    return `🎲 **${market.question}** → **${optionLabel(market, outcome)}**\n${lines.join('\n')}${note}`;
}

/**
 * Settle a market with an outcome, or void it (outcome null) to refund everyone.
 * @param {Map<string, string>} [refundNotes] - userId -> reason; these bettors get their stake back
 *   and are left out of the payout (e.g. whoever rigged the GAC excuse)
 * @returns {Promise<{ market, text: string|null } | null>} null if it was already settled
 */
async function resolveMarket(marketId, outcome, refundNotes = new Map()) {
    return sequelize.transaction(async transaction => {
        const market = await BetMarket.findByPk(marketId, { transaction, lock: transaction.LOCK.UPDATE });
        if (!market || market.status === 'settled' || market.status === 'void') return null;

        const bets = await Bet.findAll({ where: { marketId, resolved: false }, order: [['wager', 'DESC']], transaction });
        const counted = bets.filter(b => !refundNotes.has(b.userId));
        const { nets, refunded } = outcome === null
            ? { nets: new Map(bets.map(b => [b.id, 0])), refunded: false }
            : computeNets(market, counted, outcome);
        for (const bet of bets) if (!nets.has(bet.id)) nets.set(bet.id, 0);

        for (const bet of bets) {
            const net = nets.get(bet.id);
            // Stake was taken up front: winners and refunds get it back plus winnings; losers get
            // back whatever of it wasn't matched (nothing, at fixed odds)
            const credit = bet.wager + net;
            if (credit > 0) await adjustCoins({ id: bet.userId, username: bet.username }, credit, transaction);
            await bet.update({ resolved: true, payout: net }, { transaction });
        }

        await market.update({ status: outcome === null ? 'void' : 'settled', outcome }, { transaction });
        return { market, text: summarize(market, bets, nets, outcome, refunded, refundNotes) };
    });
}

/** Where a market's card goes: the bets channel if one is set, else where it was opened */
function betsChannelFor(channelId) {
    return channels.bets ?? channelId;
}

// ---------------------------------------------------------------------------
// Over/under markets on a player's Wordle or MapTap score
// ---------------------------------------------------------------------------

const SCORE_MARKETS = {
    wordle: {
        label: 'Wordle',
        todayKey: () => String(getWordleNumber()),
        async alreadyPosted(userId, puzzleKey) {
            return Boolean(await WordleScore.findOne({ where: { userId, wordleNumber: Number(puzzleKey) } }));
        },
        async recentScores(userId) {
            const rows = await WordleScore.findAll({
                where: { userId }, order: [['wordleNumber', 'DESC']], limit: betting.lineSampleGames, attributes: ['score'], raw: true,
            });
            return rows.map(r => r.score);
        },
        // Integer scores 1-7; keep the line inside the possible range
        clampLine: line => Math.min(6.5, Math.max(1.5, line)),
        question: (name, puzzleKey, line) => `${name} on Wordle #${puzzleKey}: over/under ${line}`,
        labels: line => ({ under: `Under ${line} (sharp)`, over: `Over ${line} (struggles)` }),
    },
    maptap: {
        label: 'MapTap',
        todayKey: () => localDateKey(),
        async alreadyPosted(userId, puzzleKey) {
            return Boolean(await MapTapScore.findOne({ where: { userId, puzzleDate: puzzleKey } }));
        },
        async recentScores(userId) {
            const rows = await MapTapScore.findAll({
                where: { userId }, order: [['puzzleDate', 'DESC']], limit: betting.lineSampleGames, attributes: ['finalScore'], raw: true,
            });
            return rows.map(r => r.finalScore);
        },
        clampLine: line => line,
        question: (name, puzzleKey, line) => `${name} on today's MapTap: over/under ${line}`,
        labels: line => ({ over: `Over ${line} (cartographer)`, under: `Under ${line} (lost)` }),
    },
};

/**
 * Today's line and sides for a player's over/under: the open market's if there is one, else
 * freshly priced. Lets /bet show the line and odds before anyone commits.
 * @returns {Promise<{ error: string } | { market } | { key, line, question, options }>}
 */
async function priceScoreMarket(type, player) {
    const config = SCORE_MARKETS[type];
    const name = getNickname(player.id, player.username);
    const puzzleKey = config.todayKey();

    if (await config.alreadyPosted(player.id, puzzleKey)) {
        return { error: `${name} already posted today's ${config.label}. Too late! ⏰` };
    }

    const key = `${type}:${puzzleKey}:${player.id}`;
    const existing = await BetMarket.findOne({ where: { key } });
    if (existing) return { market: existing };

    const scores = await config.recentScores(player.id);
    if (scores.length < betting.lineMinGames) {
        return { error: `${name} needs at least ${betting.lineMinGames} ${config.label} games on record before I can set a line. 📏` };
    }

    // The median, not the mean: MapTap's occasional disaster round drags the mean below a
    // typical game, which made "over" a near-free win. Each side's reward is then priced from
    // how often it would have hit across these same games.
    const sorted = [...scores].sort((a, b) => a - b);
    const line = config.clampLine(sorted[Math.floor(sorted.length / 2)] + 0.5);
    const pUnder = smoothedProbability(scores.filter(s => s < line).length, scores.length);
    const rate = betting.payoutRates[type];
    const labels = config.labels(line);

    return {
        key,
        line,
        question: config.question(name, puzzleKey, line),
        options: [
            { value: 'under', label: labels.under, reward: pickReward(pUnder), multiplier: oddsFor(pUnder, rate) },
            { value: 'over', label: labels.over, reward: pickReward(1 - pUnder), multiplier: oddsFor(1 - pUnder, rate) },
        ],
    };
}

/** @returns {Promise<{ error: string } | { market }>} Today's over/under market for a player */
async function openScoreMarket(type, player, channelId) {
    const priced = await priceScoreMarket(type, player);
    if (priced.error || priced.market) return priced;

    const market = await findOrCreateMarket(priced.key, {
        type,
        question: priced.question,
        subjectUserId: player.id,
        line: priced.line,
        payoutMode: 'free',
        options: priced.options,
        // Voided at midnight if they never post
        closesAt: endOfToday(),
        channelId,
    });
    return { market };
}

/** Called by the score trackers when a new score is stored */
async function settleScoreMarket(client, type, userId, puzzleKey, score) {
    const market = await BetMarket.findOne({ where: { key: `${type}:${puzzleKey}:${userId}`, status: 'open' } });
    if (!market) return;
    await settleMarketNow(client, market, score < market.line ? 'under' : 'over', `📬 <@${userId}> posted their score: **${type === 'wordle' && score > 6 ? 'X' : score}** (line ${market.line}).`);
}

// ---------------------------------------------------------------------------
// Deth toot within 24 hours
// ---------------------------------------------------------------------------

/** Chance the player toots in the next 24h, from their recent toot rate */
async function dethTootProbability(userId) {
    const now = Date.now();
    const windowStart = new Date(now - 90 * DAY_MS);
    const [count, firstLog] = await Promise.all([
        DethTootLog.count({ where: { userId, tootedAt: { [Op.gte]: windowStart } } }),
        DethTootLog.min('tootedAt'),
    ]);
    // Only count days we were actually tracking, with a floor so a new log isn't overconfident
    const trackedSince = Math.max(windowStart.getTime(), firstLog ? new Date(firstLog).getTime() : now);
    const days = Math.min(90, Math.max(7, (now - trackedSince) / DAY_MS));
    const dailyRate = Math.max(count, 0.5) / days;
    return Math.min(0.95, Math.max(0.05, 1 - Math.exp(-dailyRate)));
}

/** The open 24h deth toot market for a player, opening one if needed */
async function openDethTootMarket(player, channelId) {
    const existing = await BetMarket.findOne({
        where: { type: 'dethtoot', subjectUserId: player.id, status: 'open', closesAt: { [Op.gt]: new Date() } },
    });
    if (existing) return existing;

    const p = await dethTootProbability(player.id);
    return BetMarket.create({
        type: 'dethtoot',
        key: `dethtoot:${player.id}:${Date.now()}`,
        question: `Will ${getNickname(player.id, player.username)} deth toot in the next 24 hours?`,
        subjectUserId: player.id,
        options: [
            { value: 'yes', label: 'Toots 💨', multiplier: oddsFor(p, betting.payoutRates.dethtoot) },
            { value: 'no', label: 'Stays clean 🧘', multiplier: oddsFor(1 - p, betting.payoutRates.dethtoot) },
        ],
        closesAt: new Date(Date.now() + DAY_MS),
        channelId,
    });
}

/** Called by the deth toot event */
async function settleDethTootMarket(client, userId) {
    const market = await BetMarket.findOne({
        where: { type: 'dethtoot', subjectUserId: userId, status: 'open', closesAt: { [Op.gt]: new Date() } },
    });
    if (!market) return;
    await settleMarketNow(client, market, 'yes', '💨 They tooted.');
}

// ---------------------------------------------------------------------------
// Custom yes/no markets
//
// Settling: only the bet's creator can call the result, and their call pays out right
// away. If they never call it, everyone is refunded after the grace period.
// (pending/disputed only show up on bets that were called before this rule.)
//
// Status: open → locked (betting closed) → settled | void
// ---------------------------------------------------------------------------

const ACTIVE_STATUSES = ['open', 'locked', 'pending', 'disputed'];

/**
 * @param {Date} closesAt - When betting stops
 * @param {Date|null} settleAt - When the answer should be known; the creator gets pinged then
 * @param {[string, string]} sides - Names for the two sides. Stored as 'yes'/'no' underneath, so
 *   e.g. "Vikings" vs "Lions" settles through the same code as a plain yes/no bet
 */
function createCustomMarket(creator, question, closesAt, settleAt, channelId, sides = ['Yes', 'No']) {
    return BetMarket.create({
        type: 'custom',
        question,
        options: [{ value: 'yes', label: sides[0] }, { value: 'no', label: sides[1] }],
        payoutMode: 'pool',
        closesAt,
        settleAt,
        creatorId: creator.id,
        channelId,
    });
}

/**
 * Push a time that falls in quiet hours to when they end, so nobody gets pinged overnight.
 * Quiet hours wrap past midnight (start is late evening, end is morning), server-local time.
 */
function outsideQuietHours(date) {
    const { start, end } = betting.quietHours;
    const hour = date.getHours();
    if (hour < start && hour >= end) return date;
    const next = new Date(date);
    if (hour >= start) next.setDate(next.getDate() + 1);
    next.setHours(end, 0, 0, 0);
    return next;
}

/** When a custom market should be settled: its settle time, or when betting closes */
function settleDueAt(market) {
    return market.settleAt ?? market.closesAt;
}

function outcomeLabel(market, outcome) {
    return outcome === 'void' ? 'Call it off (refund everyone)' : optionLabel(market, outcome);
}

/** The creator plus everyone who bet — the people who get a say in the result */
async function involvedIds(market, transaction) {
    const bettors = await Bet.findAll({ where: { marketId: market.id }, attributes: ['userId'], raw: true, transaction });
    return [...new Set([market.creatorId, ...bettors.map(b => b.userId)].filter(Boolean))];
}

/** "<side 1> / <side 2> / Call it off / Ask tomorrow / Pick a date" buttons for the settle reminder */
function settleButtons(market) {
    const marketId = market.id;
    return new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`bet-settle:${marketId}:yes`).setLabel(optionLabel(market, 'yes')).setStyle(ButtonStyle.Success),
        new ButtonBuilder().setCustomId(`bet-settle:${marketId}:no`).setLabel(optionLabel(market, 'no')).setStyle(ButtonStyle.Danger),
        new ButtonBuilder().setCustomId(`bet-settle:${marketId}:void`).setLabel('Call it off (refund)').setStyle(ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId(`bet-settle:${marketId}:snooze`).setLabel('Ask tomorrow').setEmoji('😴').setStyle(ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId(`bet-settle:${marketId}:later`).setLabel('Pick a date').setEmoji('📅').setStyle(ButtonStyle.Secondary),
    );
}

/**
 * The creator calls the result. Always final: the caller pays it out with settleMarketNow.
 * @returns {Promise<{ error: string } | { market, final: true }>}
 */
async function proposeOutcome(marketId, userId) {
    const market = await BetMarket.findByPk(marketId);
    if (!market) return { error: 'No market with that number. 🤔' };
    if (market.type !== 'custom') return { error: 'That market settles itself.' };
    if (!ACTIVE_STATUSES.includes(market.status)) return { error: 'That one\'s already been settled.' };
    if (userId !== market.creatorId) return { error: `Only <@${market.creatorId}> (who opened the bet) can settle it. 🙅` };
    return { market, final: true };
}


/**
 * Agree with or dispute the current call.
 * @returns {Promise<{ error: string, stale?: boolean } | { market, involved: string[], final?: boolean, disputed?: boolean }>}
 */
async function respondToProposal(marketId, userId, action) {
    return sequelize.transaction(async transaction => {
        const market = await BetMarket.findByPk(marketId, { transaction, lock: transaction.LOCK.UPDATE });
        if (!market || market.status !== 'pending') return { error: 'That call isn\'t up for debate anymore.', stale: true };

        const involved = await involvedIds(market, transaction);
        if (!involved.includes(userId)) return { error: 'Only the creator and people who bet on it get a say. 🙅' };

        const proposal = market.proposal;
        if (action === 'dispute') {
            if (userId === proposal.by) return { error: 'You can\'t dispute your own call. Ask an admin if you got it wrong.' };
            await market.update({
                status: 'disputed',
                proposal: { ...proposal, disputedBy: userId, disputedAt: new Date().toISOString() },
            }, { transaction });
            return { market, involved, disputed: true };
        }

        if (proposal.agreed.includes(userId)) return { error: 'You already agreed. 👍' };
        const agreed = [...proposal.agreed, userId];
        await market.update({ proposal: { ...proposal, agreed } }, { transaction });
        return { market, involved, final: involved.every(id => agreed.includes(id)) };
    });
}

// ---------------------------------------------------------------------------
// The bet card and its thread
//
// Every public bet has one message in the bets channel, its card, which edits itself
// through the bet's whole life: odds and bettors, the settle buttons, then the payouts.
// A thread hangs off the card, and everything else about that bet goes there: each bet
// placed, settle reminders, the result. The card shows at the top of the thread, so its
// buttons work from inside it. Bettors are added to the thread so they see the activity.
// Something that needs attention (a settle reminder, a call to agree on) is a single
// "ping" in the thread, replaced by the next one and deleted once it's handled.
//
// Deth toot bets are secret, so they get no card until they settle.
// ---------------------------------------------------------------------------

const THREAD_NAME_LENGTH = 100;
// Settled threads fall out of the channel's thread list after a quiet day; posting brings them back
const THREAD_ARCHIVE = ThreadAutoArchiveDuration.OneDay;

/** A card's thread, starting one if it doesn't have one yet (e.g. cards from before threads) */
async function marketThread(client, market) {
    if (!market.messageId) return null;
    const card = await fetchMessage(client, market.channelId, market.messageId);
    if (!card) return null;
    if (card.thread) return card.thread;
    try {
        return await card.startThread({ name: truncate(`🎲 ${market.question}`, THREAD_NAME_LENGTH), autoArchiveDuration: THREAD_ARCHIVE });
    }
    catch (error) {
        console.error('Could not start a bet thread:', error.message);
        return null;
    }
}

/**
 * Post in a bet's thread (or the bets channel if it has none). Quiet unless the payload says otherwise.
 * @param {string} [joinUserId] - Add this person to the thread so they follow it
 * @returns {Promise<import('discord.js').Message|null>}
 */
async function postInThread(client, market, payload, joinUserId = null) {
    try {
        const thread = await marketThread(client, market);
        const target = thread ?? await client.channels.fetch(betsChannelFor(market.channelId));
        // Sending to an archived thread unarchives it, so join after posting
        const message = await target.send({ allowedMentions: { parse: [] }, ...payload });
        if (thread && joinUserId) await thread.members.add(joinUserId).catch(() => null);
        return message;
    }
    catch (error) {
        console.error('Could not post in the bet thread:', error.message);
        return null;
    }
}

/**
 * Post a market's card and start its thread, or bring an existing card up to date.
 * Called on every bet, so the first one on an automatic market is what makes its card.
 */
async function showMarket(client, market) {
    await market.reload();
    if (market.messageId) return refreshMarketPost(client, market);

    try {
        const channel = await client.channels.fetch(betsChannelFor(market.channelId));
        const card = await channel.send({ ...await marketCardPayload(market), allowedMentions: { parse: [] } });
        // Two first bets at once can both get here; only one card survives
        const [claimed] = await BetMarket.update(
            { messageId: card.id, channelId: card.channelId },
            { where: { id: market.id, messageId: null } },
        );
        await market.reload();
        if (!claimed) {
            await card.delete().catch(() => null);
            return refreshMarketPost(client, market);
        }
        await marketThread(client, market);
    }
    catch (error) {
        console.error('Could not post the bet card:', error.message);
    }
}

/**
 * Show a bet on its card and log it in the thread, adding the bettor to the thread.
 * @returns {Promise<import('discord.js').Message|null>} The thread post, for linking to
 */
async function logBet(client, market, discordUser, text) {
    await showMarket(client, market);
    return postInThread(client, market, { content: text }, discordUser.id);
}

/** Delete the bet's current ping, if any (older pings sit in the channel, not the thread) */
async function clearPing(client, market) {
    if (!market.pingMessageId) return;
    const message = (market.messageId && await fetchMessage(client, market.messageId, market.pingMessageId)) ||
        await fetchMessage(client, betsChannelFor(market.channelId), market.pingMessageId);
    await message?.delete().catch(() => null);
    await market.update({ pingMessageId: null });
}

/** Replace the bet's ping with a new one in its thread */
async function pingAboutMarket(client, market, payload, mentionIds = []) {
    await clearPing(client, market);
    const message = await postInThread(client, market, { ...payload, allowedMentions: { users: mentionIds } });
    if (message) await market.update({ pingMessageId: message.id });
}

/** Ping everyone in the bet to call the result (the buttons are on the card) */
async function sendSettleReminder(client, market) {
    if (!market.channelId) return;
    const refundAt = Math.floor((settleDueAt(market).getTime() + betting.customSettleGraceHours * HOUR_MS) / 1000);
    const nag = market.remindedAt ? 'Still waiting on you,' : 'Time to settle up,';
    const involved = await involvedIds(market);
    await pingAboutMarket(client, market, {
        content: `⏰ ${nag} ${involved.map(id => `<@${id}>`).join(' ')}! Who won? Tap the result on the bet at the top of this thread.\n` +
            `-# Only <@${market.creatorId}> (who opened it) can make the call. ` +
            `If they don't, everyone's refunded <t:${refundAt}:R>.`,
        // No card to tap (its post failed), so put the buttons here instead
        components: market.messageId ? [] : [settleButtons(market)],
    }, involved);
}

/** Ping the others in the bet to agree with or dispute a call */
async function sendProposalPing(client, market, involved) {
    const { outcome, by, endsAt } = market.proposal;
    const others = involved.filter(id => id !== by);
    const endsUnix = Math.floor(new Date(endsAt).getTime() / 1000);
    await pingAboutMarket(client, market, {
        content: `⚖️ <@${by}> called it → **${outcomeLabel(market, outcome)}**\n` +
            `${others.map(id => `<@${id}>`).join(' ')} — agree or dispute on the bet. It pays out <t:${endsUnix}:R> if nobody disputes.`,
    }, others);
}

/** Swap the ping for a note that an admin needs to step in */
async function sendDisputePing(client, market) {
    const { by, disputedBy } = market.proposal;
    await pingAboutMarket(client, market, {
        content: `⚠️ <@${disputedBy}> disputed <@${by}>'s call. An admin has to rule: \`/bet settle market:${market.id}\``,
    });
}

/** Strip the Agree/Dispute buttons off an old-style proposal post (from before bet cards) */
async function closeProposalPost(client, market) {
    const proposal = market.proposal;
    if (!proposal?.messageId) return;
    const message = await fetchMessage(client, proposal.channelId, proposal.messageId);
    if (message?.components.length) {
        await message.edit({ content: `${message.content}\n🔒 Final.`, components: [], allowedMentions: { parse: [] } }).catch(() => null);
    }
}

/**
 * Pay out (or refund, outcome 'void') right now, turn the card into the results, and post
 * the payouts in the thread.
 * @param {string|null} note - How it was decided, e.g. "🤝 Everyone agreed"
 * @param {Map<string, string>} [refundNotes] - See resolveMarket
 * @returns {Promise<{ text: string|null } | null>} null if it was already settled
 */
async function settleMarketNow(client, market, outcome, note = null, refundNotes = new Map()) {
    const result = await resolveMarket(market.id, outcome === 'void' ? null : outcome, refundNotes);
    if (!result) return null;

    await clearPing(client, result.market);
    await closeProposalPost(client, result.market);
    await showResult(client, result.market, result.text, note);
    return { text: result.text };
}

async function showResult(client, market, text, note) {
    const payload = await marketCardPayload(market, note);
    const card = market.messageId ? await fetchMessage(client, market.channelId, market.messageId) : null;

    if (card) {
        await card.edit(payload).catch(error => console.error('Could not update the bet card:', error.message));
        await postInThread(client, market, { content: truncate([note, text ?? 'Nobody had bet on it.'].filter(Boolean).join('\n\n'), 2000) });
        return;
    }

    // No card yet: a secret deth toot bet being revealed, or a card that failed to post
    if (!text && market.type !== 'custom') return;
    try {
        const channel = await client.channels.fetch(betsChannelFor(market.channelId));
        const message = await channel.send({ ...payload, allowedMentions: { parse: [] } });
        await market.update({ channelId: message.channelId, messageId: message.id });
    }
    catch (error) {
        console.error('Could not post the bet result:', error.message);
    }
}

/** One-line status for a custom bet's card and /bet list */
function customStatusLine(market) {
    const closesUnix = Math.floor(market.closesAt.getTime() / 1000);
    const settleUnix = Math.floor(settleDueAt(market).getTime() / 1000);
    const settleNote = market.settleAt && market.settleAt > market.closesAt ? ` • settles <t:${settleUnix}:f>` : '';
    switch (market.status) {
        case 'open': return `Betting closes <t:${closesUnix}:R>${settleNote}`;
        case 'locked': return `Betting closed — result due <t:${settleUnix}:R>`;
        case 'pending': {
            const endsUnix = Math.floor(new Date(market.proposal.endsAt).getTime() / 1000);
            return `⚖️ <@${market.proposal.by}> called it **${outcomeLabel(market, market.proposal.outcome)}** — pays out <t:${endsUnix}:R> unless disputed`;
        }
        case 'disputed': return `⚠️ Disputed by <@${market.proposal.disputedBy}> — an admin has to rule with \`/bet settle market:${market.id}\``;
        case 'settled': return `Settled: **${optionLabel(market, market.outcome)}**`;
        default: return 'Called off — everyone was refunded';
    }
}

/** How an automatic market settles, for its card */
function fixedStatusLine(market) {
    const closes = `betting closes <t:${Math.floor(market.closesAt.getTime() / 1000)}:R>`;
    if (market.type === 'gac') return `Settles when someone runs /gac • ${closes}`;
    if (market.subjectUserId) return `Settles when <@${market.subjectUserId}> posts today's score • ${closes}`;
    return closes[0].toUpperCase() + closes.slice(1);
}

/** "@ban 50 · @son 20", biggest first */
function bettorList(bets) {
    if (bets.length === 0) return '*Nobody yet*';
    return truncate(bets.map(b => `<@${b.userId}> ${b.wager ? b.wager.toLocaleString('en-US') : 'free'}`).join(' · '), 1000);
}

/** The card for a finished bet: who won and lost */
function finishedEmbed(market, bets, note) {
    const embed = new EmbedBuilder().setFooter({ text: `Market #${market.id}` });
    const noteLine = note ? `\n\n${note}` : '';

    if (market.status === 'void') {
        const refunds = bets.length ? voidedText(market, bets) : 'Nobody had bet on it.';
        return embed.setColor(0x747F8D).setTitle(truncate(`🚫 Called off: ${market.question}`, 256)).setDescription(refunds + noteLine);
    }

    const free = isFree(market);
    const lines = bets.map(bet => {
        if (bet.payout > 0) return `✅ <@${bet.userId}> +${formatCoins(bet.payout)}`;
        if (free && bet.payout === 0) return `❌ <@${bet.userId}> missed`;
        if (bet.payout < 0) return `❌ <@${bet.userId}> -${formatCoins(-bet.payout)}${unmatchedNote(bet.wager, bet.payout)}`;
        return `↩️ <@${bet.userId}> refunded ${formatCoins(bet.wager)}`;
    });
    const allRefunded = !free && bets.length > 0 && bets.every(b => b.payout === 0);
    const body = bets.length === 0 ? 'Nobody had bet on it.'
        : lines.join('\n') + (allRefunded ? '\n*Nobody on the other side, so everyone got their stake back.*' : '');
    return embed
        .setColor(0x2ECC71)
        .setTitle(truncate(`🎲 ${market.question} → ${optionLabel(market, market.outcome)}`, 256))
        .setDescription(truncate(body, 3800) + noteLine);
}

/** "Bet <side>" buttons, five to a row (GAC has eight categories) */
function pickButtons(market) {
    const buttons = market.options.map(option =>
        new ButtonBuilder()
            .setCustomId(`bet-pick:${market.id}:${option.value}`)
            .setLabel(truncate(`${isFree(market) ? 'Pick' : 'Bet'} ${option.label}`, 80))
            .setStyle(market.payoutMode === 'pool' ? (option.value === 'yes' ? ButtonStyle.Success : ButtonStyle.Danger) : ButtonStyle.Primary)
            .setDisabled(!isOpen(market)),
    );
    const rows = [];
    for (let i = 0; i < buttons.length; i += 5) rows.push(new ActionRowBuilder().addComponents(buttons.slice(i, i + 5)));
    return rows;
}

/** The buttons a card shows at each stage: pick a side → call the result → agree or dispute */
function cardButtons(market) {
    if (market.status === 'open') return pickButtons(market);
    if (market.status === 'locked') return [settleButtons(market)];
    if (market.status === 'pending') {
        return [new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId(`bet-agree:${market.id}`).setLabel('Agree').setEmoji('✅').setStyle(ButtonStyle.Success),
            new ButtonBuilder().setCustomId(`bet-dispute:${market.id}`).setLabel('Dispute').setEmoji('⚠️').setStyle(ButtonStyle.Danger),
        )];
    }
    return [];
}

/**
 * Embed + buttons for a bet's card at its current stage.
 * @param {string|null} note - Shown on a finished card: how it was decided
 */
async function marketCardPayload(market, note = null) {
    const bets = await Bet.findAll({ where: { marketId: market.id }, order: [['wager', 'DESC']], raw: true });

    if (market.status === 'settled' || market.status === 'void') {
        return { embeds: [finishedEmbed(market, bets, note)], components: [] };
    }

    const pool = market.payoutMode === 'pool';
    const free = isFree(market);
    let status = pool ? customStatusLine(market) : fixedStatusLine(market);
    if (market.status === 'pending') {
        const involved = await involvedIds(market);
        status += ` • ✅ ${market.proposal.agreed.length}/${involved.length} agree`;
    }
    const opener = market.creatorId ? `Opened by <@${market.creatorId}>\n` : '';
    const howItPays = pool ? poolRuleText()
        : free ? 'Free pick: call it right for the bonus shown, miss and lose nothing. Want more? Add a wager at the odds shown.'
            : 'Fixed odds: a win pays your stake × the odds, plus your stake back.';
    const stakeOn = value => bets.filter(b => b.choice === value).reduce((sum, b) => sum + b.wager, 0);
    const pot = bets.reduce((sum, b) => sum + b.wager, 0);

    const embed = new EmbedBuilder()
        .setColor({ open: 0x5865F2, locked: 0x5865F2, pending: 0xF1C40F, disputed: 0xE67E22 }[market.status] ?? 0x747F8D)
        .setTitle(truncate(`🎲 ${market.question}`, 256))
        .setDescription(`${opener}${status}\n${howItPays}\n-# Bets and the result go in the thread.`)
        .addFields(market.options.map(option => {
            const onSide = bets.filter(b => b.choice === option.value);
            const total = stakeOn(option.value);
            const name = pool ? option.label
                : free ? `${option.label} · +${option.reward} free · wagers ${option.multiplier}:1`
                    : `${option.label} · ${option.multiplier}:1`;
            // Pools: what this side would take home between them if it won, as things stand
            const wins = pool && total > 0 ? ` · wins ${poolPayout(total, pot - total).toLocaleString('en-US')} if right` : '';
            return { name: truncate(name, 256), value: `${formatCoins(total)}${wins}\n${bettorList(onSide)}`, inline: true };
        }))
        .setFooter({ text: `Market #${market.id}` });

    return { embeds: [embed], components: cardButtons(market) };
}

async function refreshMarketPost(client, market) {
    if (!market.messageId) return;
    const message = await fetchMessage(client, market.channelId, market.messageId);
    if (message) await message.edit(await marketCardPayload(market)).catch(() => null);
}

// ---------------------------------------------------------------------------
// Expiry sweep (runs every scheduler tick)
// ---------------------------------------------------------------------------

/**
 * Custom markets: pay out calls whose dispute window ran out, lock when betting closes,
 * ping the creator from the settle time on, and refund everyone after the grace period.
 */
async function sweepCustomMarket(client, market, now) {
    if (market.status === 'pending') {
        if (new Date(market.proposal.endsAt) <= now) {
            await settleMarketNow(client, market, market.proposal.outcome, `⏰ <@${market.proposal.by}>'s call stood — nobody disputed it.`);
        }
        return;
    }

    // A dispute restarts the clock so admins get the full grace period to rule
    const due = settleDueAt(market);
    const disputedAt = market.proposal?.disputedAt ? new Date(market.proposal.disputedAt) : null;
    const graceStart = disputedAt && disputedAt > due ? disputedAt : due;
    if (now - graceStart > betting.customSettleGraceHours * HOUR_MS) {
        await settleMarketNow(client, market, 'void', '⏳ Nobody settled it in time, so everyone was refunded.');
        return;
    }
    if (market.status === 'disputed') return;

    if (market.status === 'open' && market.closesAt <= now) {
        await market.update({ status: 'locked' });
        await refreshMarketPost(client, market);
    }
    // Reminders wait out quiet hours; everything else above still runs overnight
    if (due <= now && outsideQuietHours(now) <= now && (!market.remindedAt || now - market.remindedAt >= betting.settleReminderEveryHours * HOUR_MS)) {
        await sendSettleReminder(client, market);
        await market.update({ remindedAt: now });
    }
}

/**
 * Archive and lock the threads of bets settled at least closeThreadAfterMinutes ago. Looks back a
 * day so a restart or a slow tick doesn't skip any; threads already archived are left alone.
 * updatedAt is when it settled: nothing touches a finished market after that.
 */
async function closeSettledThreads(client, now) {
    const closeAfter = betting.closeThreadAfterMinutes * 60 * 1000;
    const finished = await BetMarket.findAll({
        where: {
            status: { [Op.in]: ['settled', 'void'] },
            messageId: { [Op.ne]: null },
            updatedAt: { [Op.lte]: new Date(now - closeAfter), [Op.gt]: new Date(now - closeAfter - DAY_MS) },
        },
    });

    for (const market of finished) {
        // A card's thread shares its id
        const thread = await client.channels.fetch(market.messageId).catch(() => null);
        if (!thread?.isThread() || thread.archived) continue;
        try {
            // Lock first: an archived thread can't be edited without reopening it
            await thread.setLocked(true, 'Bet settled');
            await thread.setArchived(true, 'Bet settled');
        }
        catch (error) {
            console.error(`Could not close the thread for bet #${market.id}:`, error.message);
        }
    }
}

async function sweepMarkets(client) {
    const now = new Date();
    await closeSettledThreads(client, now);
    const due = await BetMarket.findAll({
        where: {
            status: { [Op.in]: ACTIVE_STATUSES },
            [Op.or]: [
                { closesAt: { [Op.lte]: now } },
                { settleAt: { [Op.lte]: now } },
                // A call made before betting closed still needs its window checked
                { status: 'pending' },
            ],
        },
    });

    for (const market of due) {
        if (market.type === 'custom') {
            await sweepCustomMarket(client, market, now);
            continue;
        }

        // A deth toot window that ran out means they stayed clean; anything else just never happened
        if (market.type === 'dethtoot') await settleMarketNow(client, market, 'no', '🧘 24 hours, no toot.');
        else await settleMarketNow(client, market, 'void', '⏳ It never happened today, so the picks don\'t count and any wagers were refunded.');
    }
}

/** Open markets and the caller's unresolved bets, for /bet list and /wallet */
async function getOpenBets(userId) {
    const bets = await Bet.findAll({ where: { userId, resolved: false }, raw: true });
    if (bets.length === 0) return [];
    const markets = await BetMarket.findAll({ where: { id: bets.map(b => b.marketId) } });
    const byId = new Map(markets.map(m => [m.id, m]));
    return bets.map(bet => ({ bet, market: byId.get(bet.marketId) })).filter(x => x.market);
}

/**
 * Open markets for /bet list. Deth toot markets are secret (knowing about one could change
 * whether someone toots), so they only show up for people who bet on them.
 */
async function listOpenMarkets(viewerId) {
    const myBets = await Bet.findAll({ where: { userId: viewerId, resolved: false }, attributes: ['marketId'], raw: true });
    return BetMarket.findAll({
        where: {
            status: { [Op.in]: ACTIVE_STATUSES },
            [Op.or]: [{ type: { [Op.ne]: 'dethtoot' } }, { id: myBets.map(b => b.marketId) }],
        },
        order: [['closesAt', 'ASC']],
        limit: 15,
    });
}

module.exports = {
    isOpen,
    isFree,
    optionLabel,
    oddsFor,
    smoothedProbability,
    findOrCreateMarket,
    placeBet,
    resolveMarket,
    betsChannelFor,
    logBet,
    showMarket,
    postInThread,
    endOfToday,
    priceScoreMarket,
    openScoreMarket,
    settleScoreMarket,
    openDethTootMarket,
    settleDethTootMarket,
    createCustomMarket,
    settleDueAt,
    outsideQuietHours,
    customStatusLine,
    clearPing,
    sendProposalPing,
    sendDisputePing,
    proposeOutcome,
    respondToProposal,
    settleMarketNow,
    marketCardPayload,
    refreshMarketPost,
    getOpenBets,
    listOpenMarkets,
    marketSweepJob: {
        name: 'bet-market-sweep',
        run: sweepMarkets,
    },
};
