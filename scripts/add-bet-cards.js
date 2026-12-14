/**
 * One-off migration for bet cards: adds BetMarkets.pingMessageId. Safe to re-run.
 * Run it before starting the bot on the new code.
 *
 *   node scripts/add-bet-cards.js
 */
const { DataTypes } = require('sequelize');
const { sequelize, BetMarket } = require('../models');

const COLUMNS = {
    pingMessageId: { type: DataTypes.STRING, allowNull: true },
};

(async () => {
    const queryInterface = sequelize.getQueryInterface();
    try {
        const table = { tableName: BetMarket.getTableName().tableName || BetMarket.getTableName(), schema: 'bennybombsbot' };
        const existing = await queryInterface.describeTable(table);
        for (const [name, definition] of Object.entries(COLUMNS)) {
            if (existing[name]) continue;
            await queryInterface.addColumn(table, name, definition);
            console.log(`➕ Added BetMarkets.${name}`);
        }
        console.log('✅ Bet cards ready');
    }
    catch (error) {
        console.error('❌ Migration failed:', error);
        process.exitCode = 1;
    }
    finally {
        await sequelize.close();
    }
})();
