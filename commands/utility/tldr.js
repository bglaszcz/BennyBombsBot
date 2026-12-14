const { SlashCommandBuilder } = require('discord.js');
const { generateText } = require('../../services/gemini');
const { getNickname } = require('../../utils/getNickname');
const { getBotIdentity, describeBotIdentity, botNameAt } = require('../../services/shop');

module.exports = {
  cooldown: 30,
  data: new SlashCommandBuilder()
    .setName('tldr')
    .setDescription('Get a snarky summary of recent conversation')
    .addIntegerOption(option =>
      option
        .setName('messages')
        .setDescription('Number of messages to summarize (default: 50)')
        .setMinValue(10)
        .setMaxValue(100)
        .setRequired(false),
    ),

  async execute(interaction) {
    await interaction.deferReply();

    try {
      const messageCount = interaction.options.getInteger('messages') || 50;
      const messages = await interaction.channel.messages.fetch({ limit: messageCount });

      const botId = interaction.client.user.id;
      const identity = await getBotIdentity(interaction.guild);

      // The bot's chat replies (b3 conversations) count as conversation;
      // its slash-command output, scheduled posts, and other bots don't
      const isBotChatReply = msg => msg.author.id === botId && msg.reference && !msg.interactionMetadata;
      const isToBot = msg => msg.mentions.users.has(botId) || msg.mentions.repliedUser?.id === botId;

      // Oldest first, skipping empty (attachment-only) messages
      const relevantMessages = [...messages.values()]
        .reverse()
        .filter(msg => msg.content && !msg.content.startsWith('/'))
        .filter(msg => !msg.author.bot || isBotChatReply(msg));

      if (relevantMessages.length === 0) {
        return interaction.editReply("No messages to summarize! Y'all been quiet 👀");
      }

      const conversationText = relevantMessages
        .map(msg => {
          const botName = botNameAt(identity, msg.createdTimestamp);
          if (msg.author.id === botId) return `${botName} (you): ${msg.content}`;
          const name = getNickname(msg.author.id, msg.author.username);
          return `${name}${isToBot(msg) ? ` (to ${botName})` : ''}: ${msg.cleanContent}`;
        })
        .join('\n');

      const prompt = `You are a witty, sarcastic Discord bot. Summarize this conversation in your signature playful, roasting style. Keep it concise (2-4 sentences) but entertaining. Point out funny moments, call out anyone being weird, and add your own commentary.

${describeBotIdentity(identity)}
Lines labeled "(you)" are your own earlier chat replies (under whatever name you had at the time), and "(to ...)" marks messages people sent you. Those chats are part of what happened, so include them in the summary when they matter (refer to yourself in first person, and feel free to roast yourself). You're writing a summary now, not continuing those chats, so don't reply to them.

Use the names exactly as they appear in the conversation (these are the users' preferred nicknames).

Conversation:
${conversationText}

Your TLDR summary:`;

      const summary = await generateText(prompt);
      const finalSummary = summary.length > 1900 ? `${summary.substring(0, 1900)}...` : summary;

      await interaction.editReply(`📝 **TLDR** (last ${relevantMessages.length} messages):\n\n${finalSummary}`);
    }
    catch (error) {
      console.error('TLDR command error:', error);
      await interaction.editReply("Something broke while trying to summarize. Probably your fault. 🙄");
    }
  },
};
