const { Events, PermissionFlagsBits } = require('discord.js');
const { mainChat } = require('../config/settings');

/**
 * React with the dismiss emoji (🗑️) on one of the bot's messages to delete it.
 * Allowed for whoever ran the command that made it, or anyone with Manage Messages.
 */
module.exports = {
	name: Events.MessageReactionAdd,
	async execute(reaction, user) {
		if (user.bot || reaction.emoji.name !== mainChat.dismissEmoji) return;

		try {
			// Reactions on messages from before the bot started arrive partially
			if (reaction.partial) await reaction.fetch();
			const message = reaction.message.partial ? await reaction.message.fetch() : reaction.message;
			if (!message.guild || message.author.id !== message.client.user.id) return;

			const triggeredBy = message.interactionMetadata?.user?.id;
			const member = await message.guild.members.fetch(user.id);
			const canDismiss = triggeredBy === user.id ||
				message.channel.permissionsFor(member).has(PermissionFlagsBits.ManageMessages);

			if (canDismiss) {
				await message.delete();
			}
			else {
				// Not theirs to delete; take the reaction back off so it doesn't linger
				await reaction.users.remove(user.id);
			}
		}
		catch (error) {
			console.error('Could not dismiss message:', error.message);
		}
	},
};
