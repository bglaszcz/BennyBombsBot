/**
 * Non-secret bot settings: channel/role IDs, schedules and tunables.
 * Secrets (token, API keys, DB credentials) stay in config.json.
 *
 * Anything set to null is optional — the feature that needs it stays
 * switched off until you fill it in.
 */
const { guildId } = require('../config.json');

module.exports = {
    guildId,

    // Discord user ID of the bot owner: the only one who can make final bet rulings,
    // cancel anyone's bet, or override a call
    ownerId: '204351379861536770',

    channels: {
        // Main chat: kept for conversation, so lookup commands answer privately here (see mainChat below)
        mainChat: '771095355077033996',
        wordle: '930279618437586974',
        maptap: '1528771977995620574',
        // Daily "Morning Gazette" recap post
        gazette: null,
        // Where every bet, new market and payout gets logged. Bets can still be placed from
        // any channel; the bettor gets a private confirmation with a link here.
        // Null = post in whatever channel the bet was made (the old behaviour).
        bets: '1565039865924685885',
    },

    mainChat: {
        // Used in main chat, these only show to whoever ran them ("Only you can see this").
        // Anywhere else they post normally, so people can still show off in other channels.
        privateCommands: [
            'wallet', 'shop', 'leaderboard', 'levelup-message',
            'wordlestats', 'wordleleaderboard', 'wordlevs',
            'maptapstats', 'maptapleaderboard', 'maptapvs',
            'gmcstats', 'bootjafboard', 'jafchart',
            'stonk', 'day', 'server', 'user', 'ping',
        ],
        // React with this on any bot message to delete it. Works for whoever triggered the
        // message, or anyone with Manage Messages.
        dismissEmoji: '🗑️',
    },

    roles: {
        // Weekly champion roles — the bot needs Manage Roles and must sit above these roles
        wordleChampion: null,
        maptapChampion: null,
    },

    schedule: {
        // Hours are server-local time (24h)
        wordleReminderHour: 21,
        gazetteHour: 8,
        // Weekly champions post Sunday night
        championsWeekday: 0,
        championsHour: 22,
    },

    xp: {
        min: 15,
        max: 25,
        cooldownMs: 60 * 1000,
    },

    image: {
        dailyLimitPerUser: 10,
    },

    // Bomb Bucks: a coin balance separate from XP, spent on bets and the shop
    economy: {
        name: 'Bomb Bucks',
        emoji: '💣',
        // New users start with this; existing users got it when the column was added
        startingBalance: 250,
        // Coins per XP-earning message (same 1-minute cooldown as XP)
        chatMin: 2,
        chatMax: 4,
        levelUpBonus: 50,
        // Posting a new Wordle or MapTap score
        scorePostBonus: 10,
    },

    betting: {
        minWager: 5,
        maxWager: 500,
        // Odds are priced from history, then scaled by these (below 1 = house edge).
        // MapTap is lower because there's little history yet — revisit once there are ~1,000 games.
        payoutRates: {
            gac: 0.9,
            wordle: 0.9,
            maptap: 0.8,
            dethtoot: 0.9,
        },
        // Wordle/MapTap over/unders: every pick is free and a right one earns this bonus (a wrong one
        // costs nothing); anyone can also add a wager on top at the fixed odds. An even line pays
        // `scorePickReward`; the less likely side pays more (up to 2×) and the likelier side less, so
        // both sides are worth the same on average (at most half of it a pick). With ~4 Wordle + ~2
        // MapTap players a day, a daily picker averages ~10-15 free — about half a regular's chat income.
        scorePickReward: 5,
        // GAC odds come from the categories of the last N excuses
        gacOddsSample: 100,
        // Over/under lines are the median of a player's last N games
        lineSampleGames: 30,
        lineMinGames: 5,
        // A settled bet's thread is archived and locked this long after the result (checked every 5-minute tick)
        closeThreadAfterMinutes: 30,
        // Custom bets: once someone calls the result, others in the bet have this long to dispute it
        disputeWindowHours: 12,
        // Custom bets: the creator is pinged to settle when the settle time hits, then again this often
        settleReminderEveryHours: 24,
        // ...but never between these hours (server-local, 24h) — reminders wait until morning
        quietHours: { start: 22, end: 9 },
        // ...and if it's still unsettled this long after the settle time, everyone is refunded
        customSettleGraceHours: 7 * 24,
        // How far ahead a custom bet's settle time can be
        maxSettleDays: 60,
        // Custom bets: the most a winner can win per coin they bet. 1 = even money, so 5 against
        // 500 only puts 5 of the 500 at risk. Raise it (e.g. 2 or 3) to reward backing the underdog.
        poolMaxPayout: 1,
    },

    // Priced against earnings: a regular earns ~20-35 a day (top chatters ~65), and after the
    // first month the median regular held ~900. Cheapest item ≈ a week of chatting, the rig ≈ a
    // regular's whole balance. Re-check balances if earning rates change.
    shop: {
        prices: {
            gmcEmojis: 250,
            botNickname: 600,
            rigExcuse: 1000,
            renameFriend: 600,
            plantMemory: 500,
            roast: 150,
        },
        botNicknameHours: 24,
        renameFriendHours: 24,
        // The victim pays this many times the rename price to get their name back early
        nameBackMultiplier: 2,
        plantMemoryDays: 7,
    },

    // What the bot calls itself when nobody has bought it a nickname
    botName: { short: 'B3', full: 'BennyBombsBot' },

    // Small Claims Court (right-click a message → Apps → Sue in Small Claims)
    trial: {
        votingMinutes: 15,
        minDamages: 10,
        maxDamages: 250,
        // Plaintiff pays this share of the claim up front; refunded if they win or it's a mistrial
        courtFeeRate: 0.25,
        minCourtFee: 5,
        // If the plaintiff loses, this share of the fee goes to the defendant; the rest is jury duty pay
        defendantShareOfFees: 0.5,
    },

    // What the chat bot remembers about users (services/userMemory.js)
    memory: {
        // Items expire this long after the user last mentioned them
        maxAgeDays: 30,
        // After the bot brings something up, it's labeled "already brought up" for this long
        mentionCooldownDays: 7,
        // At most one "you may bring this up" nudge per user in this window
        nudgeCooldownHours: 12,
        maxFacts: 10,
        maxPreferences: 8,
        maxInsideJokes: 5,
        // Shorter messages skip fact extraction (mention tracking still runs)
        minAnalysisLength: 20,
    },
};
