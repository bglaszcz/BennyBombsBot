const {
	SlashCommandBuilder, MessageFlags,
	ModalBuilder, TextInputBuilder, TextInputStyle, ActionRowBuilder,
} = require('discord.js');
const { Op } = require('sequelize');
const { Bet, BetMarket } = require('../../models');
const bets = require('../../services/bets');
const { formatCoins } = require('../../services/economy');
const { betting, ownerId } = require('../../config/settings');
const { parseWhen } = require('../../utils/parseWhen');

const MAX_QUESTION_LENGTH = 200;
// Leaves room for "Bet " in button labels and fits the 45-character popup title
const MAX_SIDE_LENGTH = 40;
const OUTCOMES = ['yes', 'no', 'void'];
const HOUR_MS = 60 * 60 * 1000;
const ephemeral = { flags: MessageFlags.Ephemeral };

const SCORE_TYPES = ['wordle', 'maptap'];
const SCORE_SIDES = ['over', 'under'];

function addWager(sub, required, description) {
	return sub.addIntegerOption(option => option
		.setName('wager')
		.setDescription(description)
		.setMinValue(betting.minWager)
		.setMaxValue(betting.maxWager)
		.setRequired(required));
}

function addPlayerAndWager(sub, sides) {
	return addWager(sub
		.addUserOption(option => option.setName('player').setDescription('Who you\'re betting on').setRequired(true))
		.addStringOption(option => option.setName('side').setDescription('Your pick').setRequired(true).addChoices(...sides)),
	true, 'Bomb Bucks to wager');
}

/** Wordle/MapTap: the side list fills in with the player's line and odds once they're picked */
function addScorePick(sub) {
	return addWager(sub
		.addUserOption(option => option.setName('player').setDescription('Who you\'re picking on').setRequired(true))
		.addStringOption(option => option
			.setName('side')
			.setDescription('Over or under (pick the player first to see their line and odds)')
			.setRequired(true)
			.setAutocomplete(true)),
	false, 'Optional: Bomb Bucks to bet on top of the free pick, at the odds shown');
}

/** "Under 3.5 (sharp) — free +5 · wagers pay 0.9:1" choices for /bet wordle|maptap side */
async function scoreSideChoices(interaction, type) {
	const fallback = SCORE_SIDES.map(value => ({ name: `${value[0].toUpperCase()}${value.slice(1)}`, value }));
	const playerId = interaction.options.get('player')?.value;
	if (!playerId || playerId === interaction.user.id) return fallback;

	const player = await interaction.client.users.fetch(playerId).catch(() => null);
	if (!player || player.bot) return fallback;
	const priced = await bets.priceScoreMarket(type, player);
	if (priced.error) return fallback.map(c => ({ ...c, name: `${c.name} — ${priced.error}`.slice(0, 100) }));

	const options = priced.market?.options ?? priced.options;
	return options.map(option => ({
		name: (option.reward === undefined
			? `${option.label} — ${oddsText(option)}`
			: `${option.label} — free +${option.reward} · wagers ${oddsText(option)}`).slice(0, 100),
		value: option.value,
	}));
}

/** "pays 1:1" style description of a fixed-odds option */
function oddsText(option) {
	return option.multiplier === 1 ? 'pays 1:1' : `pays ${option.multiplier}:1`;
}

/** Bet rulings are owner-only, not every server admin */
function isAdmin(interaction) {
	return interaction.user.id === ownerId;
}

async function betOnPlayer(interaction, type) {
	const player = interaction.options.getUser('player');
	const choice = interaction.options.getString('side');
	// Wordle/MapTap picks are free; the wager is an optional extra
	const wager = interaction.options.getInteger('wager') ?? 0;

	// The side box autocompletes, so people can type anything
	if (SCORE_TYPES.includes(type) && !SCORE_SIDES.includes(choice)) {
		return interaction.reply({ content: 'Pick **over** or **under** from the list. 👆', ...ephemeral });
	}

	if (player.bot) return interaction.reply({ content: 'Bots don\'t play. Or toot. 🤖', ...ephemeral });
	// You control your own score and your own toots
	if (player.id === interaction.user.id) {
		return interaction.reply({ content: 'No betting on yourself — that\'s match fixing. 🚔', ...ephemeral });
	}

	// Posting the card and its thread can outlast Discord's 3-second reply window
	await interaction.deferReply(ephemeral);
	const channelId = bets.betsChannelFor(interaction.channelId);
	let market;
	if (type === 'dethtoot') {
		market = await bets.openDethTootMarket(player, channelId);
	}
	else {
		const opened = await bets.openScoreMarket(type, player, channelId);
		if (opened.error) return interaction.editReply(opened.error);
		market = opened.market;
	}

	const result = await bets.placeBet(market, interaction.user, choice, wager);
	if (result.error) return interaction.editReply(result.error);

	const option = market.options.find(o => o.value === choice);

	// Deth toot bets stay secret until they settle — a public bet could scare (or goad) the target
	if (type === 'dethtoot') {
		const closes = Math.floor(market.closesAt.getTime() / 1000);
		return interaction.editReply(
			`🤫 You ${result.changed ? 'changed your bet to' : 'bet'} ${formatCoins(wager)} on **${option.label}** (${oddsText(option)})\n` +
			`> ${market.question}\n-# Only you can see this. Window closes <t:${closes}:R> • Balance: ${formatCoins(result.balance)}`,
		);
	}

	return confirmBet(interaction, market, option, wager, result);
}

/** Show a bet on its card, log it in the thread, and confirm privately with a link there */
async function confirmBet(interaction, market, option, wager, result) {
	if (bets.isFree(market)) {
		const stake = wager ? ` and bet ${formatCoins(wager)} (${oddsText(option)})` : '';
		const post = await bets.logBet(interaction.client, market, interaction.user,
			`🎯 ${interaction.user} ${result.changed ? 'switched their pick to' : 'picked'} **${option.label}**${stake} · +${option.reward} free if right`);
		return interaction.editReply(
			`🎯 You ${result.changed ? 'switched to' : 'picked'} **${option.label}**${stake} · +${formatCoins(option.reward)} free if you're right${post ? ` — ${post.url}` : ''}\n` +
			`-# Balance: ${formatCoins(result.balance)}`,
		);
	}
	const odds = market.payoutMode === 'pool' ? '' : ` (${oddsText(option)})`;
	const post = await bets.logBet(interaction.client, market, interaction.user,
		`🎲 ${interaction.user} ${result.changed ? 'changed their bet to' : 'bet'} ${formatCoins(wager)} on **${option.label}**${odds}`);
	return interaction.editReply(
		`🎲 You ${result.changed ? 'changed your bet to' : 'put'} ${formatCoins(wager)} on **${option.label}**${odds}${post ? ` — ${post.url}` : ''}\n` +
		`-# Balance: ${formatCoins(result.balance)}`,
	);
}

async function createMarket(interaction) {
	const question = interaction.options.getString('question');
	const hours = interaction.options.getInteger('hours');
	const settleInput = interaction.options.getString('settle_on');
	const sideA = interaction.options.getString('side_a')?.trim();
	const sideB = interaction.options.getString('side_b')?.trim();

	if (Boolean(sideA) !== Boolean(sideB)) {
		return interaction.reply({ content: 'Name both sides (`side_a` and `side_b`), or neither for a plain Yes/No bet. ⚖️', ...ephemeral });
	}
	if (sideA && sideA.toLowerCase() === sideB.toLowerCase()) {
		return interaction.reply({ content: 'Both sides can\'t be the same thing. 🤨', ...ephemeral });
	}

	let settleAt = null;
	if (settleInput) {
		settleAt = parseWhen(settleInput);
		if (!settleAt) {
			return interaction.reply({ content: `Couldn't read "${settleInput}" as a date. Try \`friday 6pm\`, \`11/3\`, \`tomorrow\`, or \`3d\`. 📅`, ...ephemeral });
		}
		if (settleAt <= new Date()) {
			return interaction.reply({ content: `<t:${Math.floor(settleAt.getTime() / 1000)}:f> already happened. No betting on the past. 🔮`, ...ephemeral });
		}
		if (settleAt - Date.now() > betting.maxSettleDays * 24 * HOUR_MS) {
			return interaction.reply({ content: `That's too far out — settle times can be up to ${betting.maxSettleDays} days away. ⏳`, ...ephemeral });
		}
	}

	// Betting stays open until the settle time unless they set hours (and never past it)
	let closesAt = new Date(Date.now() + (hours ?? 24) * HOUR_MS);
	if (settleAt && (!hours || closesAt > settleAt)) closesAt = settleAt;

	await interaction.deferReply(ephemeral);
	const market = await bets.createCustomMarket(
		interaction.user, question, closesAt, settleAt, bets.betsChannelFor(interaction.channelId),
		sideA ? [sideA, sideB] : undefined,
	);
	await bets.showMarket(interaction.client, market);
	await bets.postInThread(interaction.client, market, {
		content: `🎲 ${interaction.user} opened this bet. Pick a side on the card above; every bet and the result land in here.`,
	}, interaction.user.id);
	return interaction.editReply(`🎲 Bet opened${cardLink(interaction, market)}`);
}

/** " — see the bet" link to a bet's card, for private confirmations */
function cardLink(interaction, market) {
	return market.messageId ? ` — [see the bet](https://discord.com/channels/${interaction.guildId}/${market.channelId}/${market.messageId})` : '';
}

/** Buttons pressed on an old reminder or proposal post (from before bet cards) get cleared */
async function clearStrayButtons(interaction, market) {
	const message = interaction.message;
	if (message && message.id !== market.messageId && message.components.length) {
		await message.edit({ components: [] }).catch(() => null);
	}
}

/**
 * Only the bet's creator can call the result, and it pays out right away.
 * Nobody else (admins included) can settle it.
 */
async function callResult(interaction, marketId, outcome) {
	const called = await bets.proposeOutcome(marketId, interaction.user.id);
	if (called.error) return interaction.reply({ content: called.error, ...ephemeral });

	await interaction.deferReply(ephemeral);
	const { market } = called;
	const label = outcome === 'void' ? 'called off' : bets.optionLabel(market, outcome);
	await clearStrayButtons(interaction, market);

	const settled = await bets.settleMarketNow(interaction.client, market, outcome, `⚖️ Called by ${interaction.user}, who opened the bet.`);
	if (!settled) return interaction.editReply('That one\'s already been settled.');
	return interaction.editReply(`⚖️ Settled: **${label}**${cardLink(interaction, market)}`);
}

async function settleMarket(interaction) {
	const marketId = interaction.options.getInteger('market');
	const outcome = interaction.options.getString('outcome');
	// Autocomplete lets people type anything, so make sure it's a real pick
	if (!OUTCOMES.includes(outcome)) {
		return interaction.reply({ content: 'Pick one of the suggested outcomes from the list. 👆', ...ephemeral });
	}

	return callResult(interaction, marketId, outcome);
}

/**
 * Scrap a bet and refund everyone. The creator can cancel their own bet any time before it's
 * settled, matching /bet settle's "call it off" (a refund costs nobody anything). Automatic
 * markets have no creator, so only the bot owner can cancel those.
 */
async function cancelMarket(interaction) {
	const market = await BetMarket.findByPk(interaction.options.getInteger('market'));
	if (!market) return interaction.reply({ content: 'No market with that number. 🤔', ...ephemeral });
	if (market.status === 'settled' || market.status === 'void') {
		return interaction.reply({ content: 'That one\'s already been settled.', ...ephemeral });
	}

	if (!isAdmin(interaction) && market.creatorId !== interaction.user.id) {
		return interaction.reply({ content: 'Only whoever opened the bet (or the bot owner) can cancel it. 🙅', ...ephemeral });
	}

	await interaction.deferReply(ephemeral);
	const settled = await bets.settleMarketNow(interaction.client, market, 'void', `🗑️ Cancelled by ${interaction.user}.`);
	if (!settled) return interaction.editReply('That one\'s already been settled.');
	return interaction.editReply(`🗑️ Cancelled bet #${market.id}. Any wagers were refunded.`);
}

/** A time option: "now", or anything parseWhen reads. Returns a Date, or an error string. */
function readTime(input) {
	if (input.trim().toLowerCase() === 'now') return new Date();
	const when = parseWhen(input);
	if (!when) return `Couldn't read "${input}" as a time. Try \`7:10pm\`, \`friday 6pm\`, \`11/3\`, \`30m\`, or \`now\`. 📅`;
	if (when - Date.now() > betting.maxSettleDays * 24 * HOUR_MS) return `That's too far out — up to ${betting.maxSettleDays} days away. ⏳`;
	return when;
}

/**
 * Change a custom bet's close time, settle time, question, or side names.
 * Times: the creator or the owner, any time before it's called. Question and sides change what
 * people bet on, so once anyone else has money in, only the owner can touch them.
 */
async function editMarket(interaction) {
	const market = await BetMarket.findByPk(interaction.options.getInteger('market'));
	if (!market) return interaction.reply({ content: 'No market with that number. 🤔', ...ephemeral });
	if (market.type !== 'custom') return interaction.reply({ content: 'Only bets made with `/bet create` can be edited. 🤖', ...ephemeral });
	if (!['open', 'locked'].includes(market.status)) {
		return interaction.reply({ content: 'That one\'s already been called, so it can\'t be edited.', ...ephemeral });
	}
	const admin = isAdmin(interaction);
	if (!admin && market.creatorId !== interaction.user.id) {
		return interaction.reply({ content: 'Only whoever opened the bet (or the owner) can edit it. 🙅', ...ephemeral });
	}

	const closesInput = interaction.options.getString('closes');
	const settleInput = interaction.options.getString('settle_on');
	const question = interaction.options.getString('question')?.trim();
	const sideA = interaction.options.getString('side_a')?.trim();
	const sideB = interaction.options.getString('side_b')?.trim();
	if (!closesInput && !settleInput && !question && !sideA && !sideB) {
		return interaction.reply({ content: 'Pick at least one thing to change. ✏️', ...ephemeral });
	}

	if ((question || sideA || sideB) && !admin) {
		const others = await Bet.count({ where: { marketId: market.id, userId: { [Op.ne]: interaction.user.id } } });
		if (others > 0) {
			return interaction.reply({ content: 'People already bet on this, so changing the question or sides would be a bait and switch. Only the owner can do that now. 🧑‍⚖️', ...ephemeral });
		}
	}

	const changes = {};
	const notes = [];
	const unix = date => Math.floor(date.getTime() / 1000);

	if (settleInput) {
		const settleAt = readTime(settleInput);
		if (typeof settleAt === 'string') return interaction.reply({ content: settleAt, ...ephemeral });
		if (settleAt <= new Date()) return interaction.reply({ content: 'The settle time has to be in the future. 🔮', ...ephemeral });
		changes.settleAt = settleAt;
		// A new settle time restarts the reminders
		changes.remindedAt = null;
		notes.push(`settles <t:${unix(settleAt)}:f>`);
	}
	if (closesInput) {
		const closesAt = readTime(closesInput);
		if (typeof closesAt === 'string') return interaction.reply({ content: closesAt, ...ephemeral });
		changes.closesAt = closesAt;
		notes.push(closesAt <= new Date() ? 'betting is now **closed**' : `betting closes <t:${unix(closesAt)}:f> (<t:${unix(closesAt)}:R>)`);
	}
	const settleAt = changes.settleAt ?? market.settleAt;
	const closesAt = changes.closesAt ?? market.closesAt;
	if (settleAt && closesAt > settleAt) {
		return interaction.reply({ content: `Betting can't close after the settle time (<t:${unix(settleAt)}:f>). Move \`settle_on\` too. ⏳`, ...ephemeral });
	}
	// Closing now locks it straight away; pushing a closed bet's time out reopens it
	if (changes.closesAt) changes.status = closesAt <= new Date() ? 'locked' : 'open';

	if (question) {
		changes.question = question;
		notes.push(`question is now **${question}**`);
	}
	if (sideA || sideB) {
		const labels = [sideA || bets.optionLabel(market, 'yes'), sideB || bets.optionLabel(market, 'no')];
		if (labels[0].toLowerCase() === labels[1].toLowerCase()) {
			return interaction.reply({ content: 'Both sides can\'t be the same thing. 🤨', ...ephemeral });
		}
		changes.options = market.options.map((option, i) => ({ ...option, label: labels[i] }));
		notes.push(`sides are now **${labels[0]}** vs **${labels[1]}**`);
	}

	await interaction.deferReply(ephemeral);
	await market.update(changes);
	if (changes.settleAt) await bets.clearPing(interaction.client, market);
	await bets.refreshMarketPost(interaction.client, market);
	if (question && market.messageId) {
		// The thread shares the card's id
		const thread = await interaction.client.channels.fetch(market.messageId).catch(() => null);
		await thread?.setName(`🎲 ${question}`.slice(0, 100)).catch(() => null);
	}
	await bets.postInThread(interaction.client, market, { content: `✏️ ${interaction.user} edited this bet: ${notes.join(' • ')}` });
	return interaction.editReply(`✏️ Updated bet #${market.id}: ${notes.join(' • ')}${cardLink(interaction, market)}`);
}

async function listMarkets(interaction) {
	const markets = await bets.listOpenMarkets(interaction.user.id);
	if (markets.length === 0) {
		return interaction.reply({ content: 'No open bets right now. Start one with `/bet create`. 🎲', ...ephemeral });
	}

	const lines = markets.map(m => {
		const status = m.type === 'custom'
			? bets.customStatusLine(m)
			: `closes <t:${Math.floor(m.closesAt.getTime() / 1000)}:R>`;
		const link = m.messageId ? ` — [bet here](https://discord.com/channels/${interaction.guildId}/${m.channelId}/${m.messageId})` : '';
		const secret = m.type === 'dethtoot' ? ' 🤫 *(secret — only bettors see this)*' : '';
		return `\`#${m.id}\` ${m.question} • ${status}${link}${secret}`;
	});
	return interaction.reply({ content: `🎲 **Open markets**\n${lines.join('\n')}`, ...ephemeral });
}

/** "bet-settle:<marketId>:<yes|no|void|snooze>" buttons on a settle reminder */
async function handleSettleButton(interaction) {
	const [, marketId, outcome] = interaction.customId.split(':');

	if (outcome === 'snooze' || outcome === 'later') {
		const market = await BetMarket.findByPk(marketId);
		if (!market || !['open', 'locked'].includes(market.status)) {
			return interaction.reply({ content: 'Someone already called that one.', ...ephemeral });
		}
		if (!await canReschedule(interaction, market)) {
			return interaction.reply({ content: 'Only people in this bet can push it back. 🙅', ...ephemeral });
		}
		if (outcome === 'later') return interaction.showModal(settleDateModal(market.id));
		const settleAt = bets.outsideQuietHours(new Date(Date.now() + betting.settleReminderEveryHours * HOUR_MS));
		return rescheduleSettle(interaction, market, settleAt, '😴', 'snoozed it');
	}

	return callResult(interaction, marketId, outcome);
}

/** The creator, anyone who bet, or an admin can push a settle reminder back */
async function canReschedule(interaction, market) {
	return market.creatorId === interaction.user.id || isAdmin(interaction) ||
		await Bet.count({ where: { marketId: market.id, userId: interaction.user.id } }) > 0;
}

function settleDateModal(marketId) {
	return new ModalBuilder()
		.setCustomId(`bet-later:${marketId}`)
		.setTitle('When will we know?')
		.addComponents(new ActionRowBuilder().addComponents(
			new TextInputBuilder()
				.setCustomId('when')
				.setLabel('Ask again on…')
				.setPlaceholder('e.g. "11/1 9am", "sunday 10am", "3d"')
				.setStyle(TextInputStyle.Short)
				.setRequired(true)
				.setMaxLength(40),
		));
}

/** Move the settle time; the reminder ping goes away and the card shows the new time */
async function rescheduleSettle(interaction, market, settleAt, emoji, verb) {
	await interaction.deferReply(ephemeral);
	await market.update({ settleAt, remindedAt: null });
	await bets.clearPing(interaction.client, market);
	await bets.refreshMarketPost(interaction.client, market);
	await clearStrayButtons(interaction, market);
	return interaction.editReply(`${emoji} You ${verb} — I'll ask again <t:${Math.floor(settleAt.getTime() / 1000)}:f>.`);
}

/** "bet-later:<marketId>" modal submit from a settle reminder's Pick a date button */
async function handleSettleLater(interaction) {
	const [, marketId] = interaction.customId.split(':');
	const market = await BetMarket.findByPk(marketId);
	if (!market || !['open', 'locked'].includes(market.status)) {
		return interaction.reply({ content: 'That one\'s already been settled.', ...ephemeral });
	}
	if (!await canReschedule(interaction, market)) {
		return interaction.reply({ content: 'Only people in this bet can push it back. 🙅', ...ephemeral });
	}

	const input = interaction.fields.getTextInputValue('when');
	const when = parseWhen(input);
	if (!when) {
		return interaction.reply({ content: `Couldn't read "${input}" as a date. Try \`11/1 9am\`, \`sunday 10am\`, or \`3d\`. 📅`, ...ephemeral });
	}
	if (when <= new Date()) {
		return interaction.reply({ content: `<t:${Math.floor(when.getTime() / 1000)}:f> already happened. 🔮`, ...ephemeral });
	}
	if (when - Date.now() > betting.maxSettleDays * 24 * HOUR_MS) {
		return interaction.reply({ content: `That's too far out — up to ${betting.maxSettleDays} days away. ⏳`, ...ephemeral });
	}
	return rescheduleSettle(interaction, market, bets.outsideQuietHours(when), '📅', 'pushed it back');
}

/** "bet-agree:<marketId>" / "bet-dispute:<marketId>" buttons on a called result */
async function handleProposalResponse(interaction, action) {
	const [, marketId] = interaction.customId.split(':');
	const response = await bets.respondToProposal(marketId, interaction.user.id, action);

	if (response.error) return interaction.reply({ content: response.error, ...ephemeral });

	await interaction.deferReply(ephemeral);
	const { market } = response;
	await clearStrayButtons(interaction, market);

	if (response.disputed) {
		await bets.refreshMarketPost(interaction.client, market);
		await bets.sendDisputePing(interaction.client, market);
		return interaction.editReply('⚠️ Disputed. An admin will make the call.');
	}

	if (response.final) {
		await bets.settleMarketNow(interaction.client, market, market.proposal.outcome, '🤝 Everyone agreed.');
		return interaction.editReply(`🤝 Everyone agreed — paid out${cardLink(interaction, market)}`);
	}

	await bets.refreshMarketPost(interaction.client, market);
	return interaction.editReply('✅ Agreed.');
}

/** "bet-pick:<marketId>:<choice>" button on a custom market post — asks how much */
async function handleBetPick(interaction) {
	const [, marketId, choice] = interaction.customId.split(':');
	const market = await BetMarket.findByPk(marketId);
	if (!market) return interaction.reply({ content: 'That bet doesn\'t exist anymore.', ...ephemeral });
	if (!bets.isOpen(market)) return interaction.reply({ content: 'Betting on that is closed. 🔒', ...ephemeral });
	// Over/unders are about someone: no popup for them on their own card
	if (market.subjectUserId === interaction.user.id) {
		return interaction.reply({ content: 'No betting on yourself — that\'s match fixing. 🚔', ...ephemeral });
	}
	// Free picks: the wager is optional, and the popup says what it pays
	const free = bets.isFree(market);
	const option = market.options.find(o => o.value === choice);
	const input = new TextInputBuilder()
		.setCustomId('wager')
		.setLabel(free
			? `Add a wager? Blank = free pick. ${oddsText(option)}`.slice(0, 45)
			: `Wager (${betting.minWager}-${betting.maxWager} Bomb Bucks)`)
		.setStyle(TextInputStyle.Short)
		.setRequired(!free)
		.setMaxLength(5);
	if (free) input.setPlaceholder(`${betting.minWager}-${betting.maxWager}, or leave blank`);
	const modal = new ModalBuilder()
		.setCustomId(`bet-wager:${marketId}:${choice}`)
		.setTitle(`${free ? 'Pick' : 'Bet'} ${bets.optionLabel(market, choice)}`.slice(0, 45))
		.addComponents(new ActionRowBuilder().addComponents(input));
	await interaction.showModal(modal);
}

/** "bet-wager:<marketId>:<choice>" modal submit */
async function handleBetWager(interaction) {
	const [, marketId, choice] = interaction.customId.split(':');
	const market = await BetMarket.findByPk(marketId);
	if (!market) return interaction.reply({ content: 'That bet doesn\'t exist anymore.', ...ephemeral });

	const typed = interaction.fields.getTextInputValue('wager').trim();
	// A blank wager on a free-pick market is just the free pick
	const wager = typed === '' && bets.isFree(market) ? 0 : Number.parseInt(typed, 10);
	if (!Number.isInteger(wager)) return interaction.reply({ content: 'That\'s not a number. 🤨', ...ephemeral });

	await interaction.deferReply(ephemeral);
	const result = await bets.placeBet(market, interaction.user, choice, wager);
	if (result.error) return interaction.editReply(result.error);
	return confirmBet(interaction, market, market.options.find(o => o.value === choice), wager, result);
}

module.exports = {
	cooldown: 3,
	data: new SlashCommandBuilder()
		.setName('bet')
		.setDescription('Bet Bomb Bucks on your friends')
		.addSubcommand(sub => addScorePick(sub
			.setName('wordle')
			.setDescription('Free over/under pick on someone\'s Wordle today, with an optional wager on top')))
		.addSubcommand(sub => addScorePick(sub
			.setName('maptap')
			.setDescription('Free over/under pick on someone\'s MapTap today, with an optional wager on top')))
		.addSubcommand(sub => addPlayerAndWager(sub
			.setName('dethtoot')
			.setDescription('Secret bet: will they deth toot in the next 24h? Only you see it until it settles'),
		[{ name: 'Yes, they\'ll toot', value: 'yes' }, { name: 'No, they stay clean', value: 'no' }]))
		.addSubcommand(sub => sub
			.setName('create')
			.setDescription('Open a bet on anything (gets its own thread). Yes/no, or name two sides. Even money')
			.addStringOption(option => option
				.setName('question')
				.setDescription('e.g. "Will Ryn bill a client this week?"')
				.setMaxLength(MAX_QUESTION_LENGTH)
				.setRequired(true))
			.addStringOption(option => option
				.setName('settle_on')
				.setDescription('When you\'ll know the answer; I\'ll ping you to settle. e.g. "friday 6pm", "11/3", "3d"')
				.setMaxLength(40)
				.setRequired(false))
			.addStringOption(option => option
				.setName('side_a')
				.setDescription('Name the first side instead of "Yes", e.g. "Vikings" or "Benny wins"')
				.setMaxLength(MAX_SIDE_LENGTH)
				.setRequired(false))
			.addStringOption(option => option
				.setName('side_b')
				.setDescription('Name the second side instead of "No", e.g. "Lions" or "Joff wins"')
				.setMaxLength(MAX_SIDE_LENGTH)
				.setRequired(false))
			.addIntegerOption(option => option
				.setName('hours')
				.setDescription('How long betting stays open (default: until settle_on, or 24)')
				.setMinValue(1)
				.setMaxValue(168)
				.setRequired(false)))
		.addSubcommand(sub => sub
			.setName('settle')
			.setDescription('Call the result of a bet you opened. Only the creator can settle it.')
			.addIntegerOption(option => option.setName('market').setDescription('Market number (see /bet list)').setRequired(true))
			.addStringOption(option => option
				.setName('outcome')
				.setDescription('What happened (pick the market first to see its sides)')
				.setRequired(true)
				.setAutocomplete(true)))
		.addSubcommand(sub => sub
			.setName('cancel')
			.setDescription('Scrap a bet you opened and refund everyone (the owner can cancel any bet)')
			.addIntegerOption(option => option.setName('market').setDescription('Market number (see /bet list)').setRequired(true)))
		.addSubcommand(sub => sub
			.setName('edit')
			.setDescription('Change a bet you opened: when betting closes, when it settles, the question, or the sides')
			.addIntegerOption(option => option.setName('market').setDescription('Market number (see /bet list)').setRequired(true))
			.addStringOption(option => option
				.setName('closes')
				.setDescription('When betting stops, e.g. "7:10pm", "friday 6pm", "30m", or "now"')
				.setMaxLength(40)
				.setRequired(false))
			.addStringOption(option => option
				.setName('settle_on')
				.setDescription('When you\'ll know the answer (I ping you then), e.g. "sunday 10pm", "11/30"')
				.setMaxLength(40)
				.setRequired(false))
			.addStringOption(option => option
				.setName('question')
				.setDescription('New wording (only until someone else bets)')
				.setMaxLength(MAX_QUESTION_LENGTH)
				.setRequired(false))
			.addStringOption(option => option
				.setName('side_a')
				.setDescription('Rename the first side (only until someone else bets)')
				.setMaxLength(MAX_SIDE_LENGTH)
				.setRequired(false))
			.addStringOption(option => option
				.setName('side_b')
				.setDescription('Rename the second side (only until someone else bets)')
				.setMaxLength(MAX_SIDE_LENGTH)
				.setRequired(false)))
		.addSubcommand(sub => sub
			.setName('list')
			.setDescription('Show open bets')),

	components: {
		'bet-pick': handleBetPick,
		'bet-wager': handleBetWager,
		'bet-settle': handleSettleButton,
		'bet-later': handleSettleLater,
		'bet-agree': interaction => handleProposalResponse(interaction, 'agree'),
		'bet-dispute': interaction => handleProposalResponse(interaction, 'dispute'),
	},

	/** /bet settle outcome: show the chosen market's own side names */
	async autocomplete(interaction) {
		const subcommand = interaction.options.getSubcommand();
		if (SCORE_TYPES.includes(subcommand)) {
			const typed = interaction.options.getFocused().toLowerCase();
			const choices = await scoreSideChoices(interaction, subcommand);
			return interaction.respond(choices.filter(c => c.name.toLowerCase().includes(typed)));
		}

		const marketId = interaction.options.get('market')?.value;
		const market = Number.isInteger(marketId) ? await BetMarket.findByPk(marketId) : null;
		const choices = [
			{ name: market ? bets.optionLabel(market, 'yes') : 'Yes / first side', value: 'yes' },
			{ name: market ? bets.optionLabel(market, 'no') : 'No / second side', value: 'no' },
			{ name: 'Call it off (refund everyone)', value: 'void' },
		];
		const typed = interaction.options.getFocused().toLowerCase();
		await interaction.respond(choices.filter(c => c.name.toLowerCase().includes(typed)));
	},

	async execute(interaction) {
		const subcommand = interaction.options.getSubcommand();
		if (subcommand === 'create') return createMarket(interaction);
		if (subcommand === 'settle') return settleMarket(interaction);
		if (subcommand === 'cancel') return cancelMarket(interaction);
		if (subcommand === 'list') return listMarkets(interaction);
		if (subcommand === 'edit') return editMarket(interaction);
		return betOnPlayer(interaction, subcommand);
	},
};
