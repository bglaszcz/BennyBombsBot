const { SlashCommandBuilder, MessageFlags } = require('discord.js');
const { DoesRynBill, DoesRynBillAttempt, sequelize } = require('../../models');
const { adjustCoins, formatCoins } = require('../../services/economy');
const { channels } = require('../../config/settings');

const DENIAL_DELETE_MS = 10 * 1000;
// In main chat, denials are private; every this-many attempts on a bill gets a public post instead
const MILESTONE_EVERY = 25;

/** The bill everyone is trying to submit; isNew means nobody has attempted it yet */
async function getCurrentBill() {
    const latest = await DoesRynBill.findOne({
        attributes: [
            'bill_number',
            [sequelize.fn('MAX', sequelize.cast(sequelize.col('billed'), 'integer')), 'billedYN'],
        ],
        group: ['bill_number'],
        order: [['bill_number', 'DESC']],
        raw: true,
    });

    if (!latest) return { billNumber: 1, isNew: true };
    // Once someone lands a bill, the next attempt starts a fresh bill number
    if (Number(latest.billedYN) === 1) return { billNumber: latest.bill_number + 1, isNew: true };
    return { billNumber: latest.bill_number, isNew: false };
}

module.exports = {
    data: new SlashCommandBuilder()
        .setName('doesrynbill')
        .setDescription('doesrynbill!')
        .addIntegerOption(option => option
            .setName('guess')
            .setDescription('What number are you guessing 1-100?')
            .setMaxValue(100)
            .setMinValue(1)
            .setRequired(true)),
    async execute(interaction) {
        const guess = interaction.options.getInteger('guess');
        // 0.1-10 hours: never 0, so a winning bill always pays something
        const billHours = Math.max(0.1, Math.round(Math.random() * 100) / 10);
        const rando = Math.floor(Math.random() * 100) + 1;
        const billed = guess === rando;
        const { username } = interaction.user;

        const { billNumber, isNew } = await getCurrentBill();

        // Save the attempt (and pay out on a win) in one transaction
        const { attempts, hours, payout, billTotal } = await sequelize.transaction(async t => {
            const attempter = isNew ? null : await DoesRynBill.findOne({
                where: { username, billed: false, bill_number: billNumber },
                transaction: t,
            });

            const newAttempts = (attempter ? Number(attempter.attempts) : 0) + 1;
            const newHours = Math.round(((attempter ? Number(attempter.hours) : 0) + billHours) * 10) / 10;

            if (attempter) {
                await attempter.update({ attempts: newAttempts, hours: newHours, billed }, { transaction: t });
            }
            else {
                await DoesRynBill.create({ username, attempts: newAttempts, hours: newHours, bill_number: billNumber, billed }, { transaction: t });
            }

            await DoesRynBillAttempt.create({
                user_id: interaction.user.id,
                username,
                bill_number: billNumber,
                guess,
                rolled: rando,
                hours: billHours,
                billed,
            }, { transaction: t });

            let winnings = 0;
            let total = 0;
            if (billed) {
                // Only the bill that went through counts, times how many tries it took
                winnings = Math.max(1, Math.round(billHours * newAttempts));
                await adjustCoins(interaction.user, winnings, t);
                // Everyone's submissions on this bill, the winner's included
                total = Number(await DoesRynBill.sum('attempts', { where: { bill_number: billNumber }, transaction: t })) || newAttempts;
            }
            return { attempts: newAttempts, hours: newHours, payout: winnings, billTotal: total };
        });

        if (billed) {
            return interaction.reply(
                `ryn did a bill! ${username} submitted ${attempts} bills on his behalf, `
                + `got one through for ${billHours} hours and earned ${formatCoins(payout)}. 🧾✅\n`
                + `That's bill #${billNumber} approved, after ${billTotal} submissions from everyone.`,
            );
        }

        const content = `ryn submitted a bill for ${billHours} hours and was denied. ${username} has tried to submit ${attempts} bills for him. (${rando})`;

        // Main chat is for conversation: keep the grind private, but announce every milestone
        if (interaction.channelId === channels.mainChat) {
            if (attempts % MILESTONE_EVERY === 0) {
                return interaction.reply(
                    `🧾 ${username} has submitted ${attempts} bills for ryn (${hours} hours) and he still won't bill. `
                    + `If the next one lands it pays its hours × ${attempts + 1}.`,
                );
            }
            await interaction.reply({ content, flags: MessageFlags.Ephemeral });
        }
        else {
            await interaction.reply(content);
        }
        setTimeout(() => interaction.deleteReply().catch(() => null), DENIAL_DELETE_MS);
    },
};
