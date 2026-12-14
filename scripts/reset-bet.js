/**
 * Undo a custom bet's result (paid out, or called/disputed): take back anything it paid
 * out, mark its bets unresolved, clear the call, and put the market back to open/locked so it can be settled again.
 *
 * Usage: node scripts/reset-bet.js <marketId>
 */
const { Client, GatewayIntentBits } = require('discord.js');
const { token } = require('../config.json');
const { BetMarket, Bet, sequelize } = require('../models');
const { adjustCoins } = require('../services/economy');
const { refreshMarketPost, betsChannelFor } = require('../services/bets');
const { fetchMessage } = require('../utils/messages');

async function reset(marketId) {
    return sequelize.transaction(async transaction => {
        const market = await BetMarket.findByPk(marketId, { transaction, lock: transaction.LOCK.UPDATE });
        if (!market) throw new Error(`No market #${marketId}`);
        if (market.type !== 'custom') throw new Error('Only custom bets can be reset');
        if (['open', 'locked'].includes(market.status)) throw new Error(`Market #${marketId} has no result to undo (${market.status})`);

        // A called/disputed bet has an Agree/Dispute or "admin has to rule" ping to clean up
        const oldPingId = market.pingMessageId;
        const bets = await Bet.findAll({ where: { marketId }, transaction });
        for (const bet of bets) {
            // Mirror resolveMarket: winners/refunds got stake + net back, losers got nothing
            // (a partly-matched loser got their unmatched stake back, so this covers them too)
            const credited = bet.payout !== null ? bet.wager + bet.payout : 0;
            if (credited > 0) {
                const balance = await adjustCoins({ id: bet.userId, username: bet.username }, -credited, transaction);
                console.log(`${bet.username}: -${credited} (now ${balance})`);
            }
            await bet.update({ resolved: false, payout: null }, { transaction });
        }

        const status = market.closesAt && market.closesAt <= new Date() ? 'locked' : 'open';
        await market.update({ status, outcome: null, proposal: null, remindedAt: null, pingMessageId: null }, { transaction });
        console.log(`Market #${marketId} reset to ${status}`);
        return { market, oldPingId };
    });
}

(async () => {
    const marketId = Number(process.argv[2]);
    if (!marketId) throw new Error('Usage: node scripts/reset-bet.js <marketId>');

    const { market, oldPingId } = await reset(marketId);

    // Update the bet card so it shows the buttons again
    const client = new Client({ intents: [GatewayIntentBits.Guilds] });
    await client.login(token);
    await refreshMarketPost(client, market);
    if (oldPingId) {
        // Pings live in the bet's thread (same id as its card), or the channel for older bets
        const ping = (market.messageId && await fetchMessage(client, market.messageId, oldPingId)) ||
            await fetchMessage(client, betsChannelFor(market.channelId), oldPingId);
        await ping?.delete().catch(() => null);
    }
    console.log('Bet card updated');
    await client.destroy();
    await sequelize.close();
})().catch(error => {
    console.error(error.message);
    process.exit(1);
});
