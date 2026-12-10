const { SlashCommandBuilder, MessageFlags, PermissionFlagsBits } = require('discord.js');
const {
	ITEMS, parseEmojis, buyGmcEmojis, buyBotNickname, buyRiggedExcuse,
	renameBlocker, buyRename, getRename, buyNameBack, buyPlantedMemory, writeRoast, chargeRoast,
} = require('../../services/shop');
const { formatCoins } = require('../../services/economy');
const { SafetyBlockError } = require('../../services/gemini');
const { shop, channels } = require('../../config/settings');
const { getNickname } = require('../../utils/getNickname');

const SOLD_OUT = {
	gmc: "Tomorrow's GMC is already sponsored. Try again tomorrow. 🌅",
	nickname: "Someone's already renamed me. Wait for it to wear off. 🤖",
	rig: "The next excuse is already rigged. Can't double-rig, that's just fraud. 🕵️",
	rename: 'Someone already renamed them. One humiliation at a time. 🏷️',
	memory: 'Someone already planted something about them. Wait for it to wear off. 🧠',
};

/** Turn a purchase result into a reply, or null on success */
function failureMessage(itemKey, result) {
	if (result.error === 'sold-out') return SOLD_OUT[itemKey];
	if (result.error === 'funds') {
		return `That costs ${formatCoins(ITEMS[itemKey].price)} and you have ${formatCoins(result.balance)}. Go chat some more. 💬`;
	}
	return null;
}

const ephemeral = { flags: MessageFlags.Ephemeral };

/** Post in main chat (falls back to wherever /buy was run) */
async function postToMainChat(interaction, payload) {
	try {
		const channel = await interaction.client.channels.fetch(channels.mainChat ?? interaction.channelId);
		return await channel.send(payload);
	}
	catch (error) {
		console.error('Could not post shop purchase to main chat:', error.message);
		return null;
	}
}

async function buyRenameItem(interaction) {
	if (!interaction.guild.members.me.permissions.has(PermissionFlagsBits.ManageNicknames)) {
		return interaction.reply({ content: 'I don\'t have Manage Nicknames, so I can\'t sell this one. 😔', ...ephemeral });
	}
	const member = interaction.options.getMember('user');
	if (!member) return interaction.reply({ content: 'They\'re not in the server. 🤷', ...ephemeral });
	const blocker = renameBlocker(member, interaction.user.id);
	if (blocker) return interaction.reply({ content: blocker, ...ephemeral });

	const nickname = interaction.options.getString('name').trim();
	const before = member.displayName;
	await interaction.deferReply(ephemeral);
	const result = await buyRename(interaction.user, member, nickname);
	const failure = failureMessage('rename', result);
	if (failure) return interaction.editReply(failure);

	if (result.alias) {
		await postToMainChat(interaction, {
			content: `👑 ${interaction.user} paid ${formatCoins(ITEMS.rename.price)} to rename **${before}** → **${nickname}** for ${shop.renameFriendHours} hours.\n` +
				`-# Discord protects the server owner's nickname, so I'm enforcing this one myself: ${member} is **${nickname}** to me now. ` +
				`End it early with \`/buy name-back\` for ${formatCoins(ITEMS['name-back'].price)}.`,
			allowedMentions: { users: [member.id] },
		});
		return interaction.editReply(`👑 Done. Discord won't let me touch the owner's real nickname, so I'll call them **${nickname}** everywhere for the next ${shop.renameFriendHours} hours.\n-# Balance: ${formatCoins(result.balance)}`);
	}

	await postToMainChat(interaction, {
		content: `🏷️ ${interaction.user} paid ${formatCoins(ITEMS.rename.price)} to rename **${before}** → ${member} for ${shop.renameFriendHours} hours.\n` +
			`-# Changing it back won't stick. ${member}, you can end it early with \`/buy name-back\` for ${formatCoins(ITEMS['name-back'].price)}.`,
		allowedMentions: { users: [member.id] },
	});
	return interaction.editReply(`🏷️ Done. They're **${nickname}** for the next ${shop.renameFriendHours} hours.\n-# Balance: ${formatCoins(result.balance)}`);
}

async function buyNameBackItem(interaction) {
	const rename = await getRename(interaction.user.id);
	if (!rename) return interaction.reply({ content: 'Nobody\'s renamed you. Enjoy your name. 😌', ...ephemeral });

	await interaction.deferReply(ephemeral);
	const result = await buyNameBack(interaction.member);
	if (result.error === 'none') return interaction.editReply('Your rename just ran out on its own. Free! 🎉');
	if (result.error === 'funds') {
		return interaction.editReply(`That costs ${formatCoins(ITEMS['name-back'].price)} and you have ${formatCoins(result.balance)}. Embrace **${rename.nickname}** for now. 🏷️`);
	}

	await postToMainChat(interaction, {
		content: `🔙 ${interaction.user} paid ${formatCoins(ITEMS['name-back'].price)} to stop being **${rename.nickname}**${rename.alias ? ' to me' : ''}. <@${rename.buyerId}>'s joke is over.`,
		allowedMentions: { parse: [] },
	});
	return interaction.editReply(`🔙 You're you again.\n-# Balance: ${formatCoins(result.balance)}`);
}

async function buyMemoryItem(interaction) {
	const target = interaction.options.getUser('user');
	if (target.bot) return interaction.reply({ content: 'I know exactly who I am, thanks. 🤖', ...ephemeral });

	const text = interaction.options.getString('memory').trim();
	const result = await buyPlantedMemory(interaction.user, target, text);
	const failure = failureMessage('memory', result);
	if (failure) return interaction.reply({ content: failure, ...ephemeral });

	// Secret, like the rig: the fun is them hearing it from me
	const self = target.id === interaction.user.id ? ' (about yourself — bold)' : '';
	return interaction.reply({
		content: `🧠 Planted${self}. For the next ${shop.plantMemoryDays} days, about ${getNickname(target.id, target.username)}, I'll "remember": *${text}*\n` +
			`-# I'll bring it up when they talk to me, and I won't say who told me. Balance: ${formatCoins(result.balance)}`,
		...ephemeral,
	});
}

async function buyRoastItem(interaction) {
	const target = interaction.options.getUser('user');
	if (target.bot) return interaction.reply({ content: 'I don\'t roast my own kind. 🤖', ...ephemeral });
	const angle = interaction.options.getString('angle')?.trim() ?? '';

	// Gemini can be slow, and it writes before we charge so a failure is free
	await interaction.deferReply(ephemeral);
	let roast;
	try {
		roast = await writeRoast(target.id, getNickname(target.id, target.username), angle);
	}
	catch (error) {
		if (error instanceof SafetyBlockError) return interaction.editReply('I\'m not touching that angle. Try a different one — you weren\'t charged. 🙅');
		console.error('Roast failed:', error);
		return interaction.editReply('My roast generator jammed. You weren\'t charged — try again. 🔥');
	}

	const result = await chargeRoast(interaction.user);
	const failure = failureMessage('roast', result);
	if (failure) return interaction.editReply(failure);

	const post = await postToMainChat(interaction, {
		content: `🔥 ${target}\n${roast}\n-# Roast commissioned by ${getNickname(interaction.user.id, interaction.user.username)}`,
		allowedMentions: { users: [target.id] },
	});
	return interaction.editReply(`🔥 Delivered${post ? `: ${post.url}` : ''}\n-# Balance: ${formatCoins(result.balance)}`);
}

module.exports = {
	cooldown: 5,
	data: new SlashCommandBuilder()
		.setName('buy')
		.setDescription('Spend Bomb Bucks in the shop (see /shop)')
		.addSubcommand(sub => sub
			.setName('gmc')
			.setDescription(`${ITEMS.gmc.description} (${ITEMS.gmc.price})`)
			.addStringOption(option => option
				.setName('emojis')
				.setDescription('Up to 6 emojis, e.g. 🦆🔥🍑 (this server\'s custom emojis work too)')
				.setRequired(true)))
		.addSubcommand(sub => sub
			.setName('nickname')
			.setDescription(`${ITEMS.nickname.description} (${ITEMS.nickname.price})`)
			.addStringOption(option => option
				.setName('name')
				.setDescription('My new nickname')
				.setMaxLength(32)
				.setRequired(true)))
		.addSubcommand(sub => sub
			.setName('rig')
			.setDescription(`${ITEMS.rig.description} (${ITEMS.rig.price})`)
			.addStringOption(option => option
				.setName('theme')
				.setDescription('What the excuse has to be about, e.g. "a goose"')
				.setMaxLength(150)
				.setRequired(true)))
		.addSubcommand(sub => sub
			.setName('rename')
			.setDescription(`${ITEMS.rename.description} (${ITEMS.rename.price})`)
			.addUserOption(option => option.setName('user').setDescription('Who gets renamed').setRequired(true))
			.addStringOption(option => option
				.setName('name')
				.setDescription('Their new nickname')
				.setMaxLength(32)
				.setRequired(true)))
		.addSubcommand(sub => sub
			.setName('name-back')
			.setDescription(`${ITEMS['name-back'].description} (${ITEMS['name-back'].price})`))
		.addSubcommand(sub => sub
			.setName('memory')
			.setDescription(`${ITEMS.memory.description} (${ITEMS.memory.price})`)
			.addUserOption(option => option.setName('user').setDescription('Who it\'s about').setRequired(true))
			.addStringOption(option => option
				.setName('memory')
				.setDescription('What I\'ll believe, e.g. "is secretly terrified of geese"')
				.setMaxLength(150)
				.setRequired(true)))
		.addSubcommand(sub => sub
			.setName('roast')
			.setDescription(`${ITEMS.roast.description} (${ITEMS.roast.price})`)
			.addUserOption(option => option.setName('user').setDescription('Who gets roasted').setRequired(true))
			.addStringOption(option => option
				.setName('angle')
				.setDescription('What to go after, e.g. "his fantasy team" or "always late"')
				.setMaxLength(150)
				.setRequired(false))),

	async execute(interaction) {
		const itemKey = interaction.options.getSubcommand();

		if (itemKey === 'gmc') {
			const parsed = parseEmojis(interaction.options.getString('emojis'), interaction.guild);
			if (parsed.error) return interaction.reply({ content: parsed.error, ...ephemeral });

			const result = await buyGmcEmojis(interaction.user, parsed.emojis);
			const failure = failureMessage(itemKey, result);
			if (failure) return interaction.reply({ content: failure, ...ephemeral });

			return interaction.reply({
				content: `🌅 You sponsored tomorrow's GMC: ${parsed.emojis.join('')}\n-# Balance: ${formatCoins(result.balance)}`,
				...ephemeral,
			});
		}

		if (itemKey === 'nickname') {
			if (!interaction.guild.members.me.permissions.has(PermissionFlagsBits.ChangeNickname)) {
				return interaction.reply({ content: "I don't have permission to change my own nickname, so I can't sell this one. 😔", ...ephemeral });
			}
			const nickname = interaction.options.getString('name');

			const result = await buyBotNickname(interaction.user, interaction.guild, nickname);
			const failure = failureMessage(itemKey, result);
			if (failure) return interaction.reply({ content: failure, ...ephemeral });

			return interaction.reply({
				content: `🤖 You renamed me **${nickname}** for ${shop.botNicknameHours} hours. I hate it here.\n-# Balance: ${formatCoins(result.balance)}`,
				...ephemeral,
			});
		}

		if (itemKey === 'rename') return buyRenameItem(interaction);
		if (itemKey === 'name-back') return buyNameBackItem(interaction);
		if (itemKey === 'memory') return buyMemoryItem(interaction);
		if (itemKey === 'roast') return buyRoastItem(interaction);

		// rig — kept secret, the reveal comes when /gac posts
		const result = await buyRiggedExcuse(interaction.user, interaction.options.getString('theme'));
		const failure = failureMessage(itemKey, result);
		if (failure) return interaction.reply({ content: failure, ...ephemeral });

		return interaction.reply({
			content: `🕵️ Done. Lucas's next excuse will be about that. Nobody has to know... until /gac reveals it.\n-# Balance: ${formatCoins(result.balance)}`,
			...ephemeral,
		});
	},
};
