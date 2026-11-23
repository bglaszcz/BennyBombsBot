const { SlashCommandBuilder, MessageFlags } = require('discord.js');
const { GACMessage } = require('../../models');
const { CATEGORIES, CATEGORY_CHOICES, openGacMarket } = require('../../services/gacBets');
const { placeBet, betsChannelFor, logBet } = require('../../services/bets');
const { formatCoins } = require('../../services/economy');
const { betting } = require('../../config/settings');
const { dayKey } = require('../../utils/dayKey');

module.exports = {
	data: new SlashCommandBuilder()
		.setName('gacbet')
		.setDescription('Bet Bomb Bucks on what Lucas\'s excuse will be about today')
		.addStringOption(option => option
			.setName('category')
			.setDescription('What will the excuse involve?')
			.setRequired(true)
			.addChoices(...CATEGORY_CHOICES))
		.addIntegerOption(option => option
			.setName('wager')
			.setDescription('Bomb Bucks to wager')
			.setMinValue(betting.minWager)
			.setMaxValue(betting.maxWager)
			.setRequired(true)),

	async execute(interaction) {
		const category = interaction.options.getString('category');
		const wager = interaction.options.getInteger('wager');
		const date = dayKey();

		if (await GACMessage.findOne({ where: { date } })) {
			return interaction.reply({ content: 'Too late — Lucas already made his excuse today. Bets are closed. 🔒', flags: MessageFlags.Ephemeral });
		}

		// Posting the card and its thread can outlast Discord's 3-second reply window
		await interaction.deferReply({ flags: MessageFlags.Ephemeral });
		const market = await openGacMarket(date, betsChannelFor(interaction.channelId));
		const result = await placeBet(market, interaction.user, category, wager);
		if (result.error) return interaction.editReply(result.error);

		// The odds board and everyone's bets are on the card; the thread gets a line per bet
		const multiplier = market.options.find(o => o.value === category).multiplier;
		const post = await logBet(interaction.client, market, interaction.user,
			`🎲 ${interaction.user} ${result.changed ? 'changed their bet to' : 'bet'} ${formatCoins(wager)} on **${CATEGORIES[category]}** (pays ${multiplier}:1)`);

		return interaction.editReply(
			`🎲 You ${result.changed ? 'changed your bet to' : 'put'} ${formatCoins(wager)} on **${CATEGORIES[category]}** (pays ${multiplier}:1)${post ? ` — ${post.url}` : ''}\n` +
			`-# Settles when someone runs /gac • Balance: ${formatCoins(result.balance)}`,
		);
	},
};
