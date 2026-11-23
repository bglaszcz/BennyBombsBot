const { Events, Collection, MessageFlags } = require('discord.js');
const { channels, mainChat } = require('../config/settings');

// commandName -> (userId -> last used timestamp)
const cooldowns = new Collection();

/**
 * Commands can export `cooldown` (seconds) to rate-limit each user.
 * @returns {number} Seconds left to wait, or 0 if the command may run
 */
function getCooldownRemaining(command, userId) {
	if (!command.cooldown) return 0;

	const now = Date.now();
	const timestamps = cooldowns.ensure(command.data.name, () => new Collection());
	const lastUsed = timestamps.get(userId);
	const cooldownMs = command.cooldown * 1000;

	if (lastUsed && now - lastUsed < cooldownMs) {
		return Math.ceil((cooldownMs - (now - lastUsed)) / 1000);
	}

	timestamps.set(userId, now);
	return 0;
}

/**
 * Keep main chat for conversation: commands listed in mainChat.privateCommands answer only
 * to whoever ran them there. Wraps reply/deferReply/followUp so commands don't need to know.
 * Messages a command sends straight to a channel aren't affected.
 */
function makePrivateInMainChat(interaction) {
	if (interaction.channelId !== channels.mainChat) return;
	if (!mainChat.privateCommands.includes(interaction.commandName)) return;

	for (const method of ['reply', 'deferReply', 'followUp']) {
		const original = interaction[method].bind(interaction);
		interaction[method] = (options = {}) => {
			const payload = typeof options === 'string' ? { content: options } : options;
			return original({ ...payload, flags: [payload.flags ?? 0, MessageFlags.Ephemeral] });
		};
	}
}

async function replyWithError(interaction) {
	const payload = { content: 'Something broke running that. 😵 Try again in a bit.', flags: MessageFlags.Ephemeral };
	try {
		if (interaction.replied || interaction.deferred) {
			await interaction.followUp(payload);
		}
		else {
			await interaction.reply(payload);
		}
	}
	catch (error) {
		console.error('Could not send error reply:', error.message);
	}
}

module.exports = {
	name: Events.InteractionCreate,
	async execute(interaction) {
		// Buttons / select menus / modal submits: customId is "<prefix>:<args...>",
		// routed to the handler a command registered under `components`
		if (interaction.isMessageComponent() || interaction.isModalSubmit()) {
			const prefix = interaction.customId.split(':')[0];
			const handler = interaction.client.components.get(prefix);
			// No handler means a collector elsewhere owns this component
			if (!handler) return;

			try {
				await handler(interaction);
			}
			catch (error) {
				console.error(`Error handling component ${interaction.customId}:`, error);
				await replyWithError(interaction);
			}
			return;
		}

		// Commands can export `autocomplete(interaction)` for options marked setAutocomplete(true)
		if (interaction.isAutocomplete()) {
			const command = interaction.client.commands.get(interaction.commandName);
			try {
				await command?.autocomplete?.(interaction);
			}
			catch (error) {
				console.error(`Error autocompleting ${interaction.commandName}:`, error);
			}
			return;
		}

		if (!interaction.isChatInputCommand() && !interaction.isContextMenuCommand()) return;

		const command = interaction.client.commands.get(interaction.commandName);

		if (!command) {
			console.error(`No command matching ${interaction.commandName} was found.`);
			return;
		}

		const remaining = getCooldownRemaining(command, interaction.user.id);
		if (remaining > 0) {
			await interaction.reply({
				content: `Slow down! You can use \`${interaction.commandName}\` again in ${remaining}s. ⏳`,
				flags: MessageFlags.Ephemeral,
			});
			return;
		}

		makePrivateInMainChat(interaction);

		try {
			await command.execute(interaction);
		}
		catch (error) {
			console.error(`Error executing ${interaction.commandName}:`, error);
			await replyWithError(interaction);
		}
	},
};
