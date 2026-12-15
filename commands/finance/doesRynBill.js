const { SlashCommandBuilder } = require('discord.js');
const { DoesRynBill, sequelize } = require('../../models');
const { adjustCoins, formatCoins } = require('../../services/economy');

const DENIAL_DELETE_MS = 10 * 60 * 1000;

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
        const billHours = Math.round(Math.random() * 100) / 10;
        const rando = Math.floor(Math.random() * 100) + 1;
        const billed = guess === rando;
        const { username } = interaction.user;

        const { billNumber, isNew } = await getCurrentBill();

        // Save the attempt (and pay out on a win) in one transaction
        const { attempts, hours, payout } = await sequelize.transaction(async t => {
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

            let winnings = 0;
            if (billed) {
                winnings = Math.round(newHours * newAttempts);
                await adjustCoins(interaction.user, winnings, t);
            }
            return { attempts: newAttempts, hours: newHours, payout: winnings };
        });

        if (billed) {
            return interaction.reply(
                `ryn did a bill! ${username} submitted ${attempts} bills for ${hours} hours on his behalf `
                + `and earned ${formatCoins(payout)}. 🧾✅`,
            );
        }

        const response = await interaction.reply({
            content: `ryn submitted a bill for ${billHours} hours and was denied. ${username} has tried to submit ${attempts} bills for him. (${rando})`,
            withResponse: true,
        });
        setTimeout(() => response.resource.message.delete().catch(() => null), DENIAL_DELETE_MS);
    },
};
