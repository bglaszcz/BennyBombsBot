const { ContextMenuCommandBuilder, ApplicationCommandType } = require('discord.js');
const { startTrial, handleTrialFiling, handleTrialVote } = require('../../services/trial');

module.exports = {
	cooldown: 60,
	description: 'Sue the author for Bomb Bucks over that message; a jury votes, and the plaintiff pays a court fee up front',
	data: new ContextMenuCommandBuilder()
		.setName('Sue in Small Claims')
		.setType(ApplicationCommandType.Message),

	components: {
		'trial-file': handleTrialFiling,
		'trial-vote': handleTrialVote,
	},

	execute: startTrial,
};
