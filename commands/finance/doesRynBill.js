const { SlashCommandBuilder } = require('discord.js');
const { DoesRynBill, sequelize } = require('../../models');
const { adjustCoins, formatCoins } = require('../../services/economy');

const DENIAL_DELETE_MS = 10 * 60 * 1000;

// getCurrentBill unchanged...

module.exports = {
    data: /* unchanged */,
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

            const attempts = (attempter ? Number(attempter.attempts) : 0) + 1;
            const hours = Math.round(((attempter ? Number(attempter.hours) : 0) + billHours) * 10) / 10;

            if (attempter) {
                await attempter.update({ attempts, hours, billed }, { transaction: t });
            }
            else {
                await DoesRynBill.create({ username, attempts, hours, bill_number: billNumber, billed }, { transaction: t });
            }

            let payout = 0;
            if (billed) {
                payout = Math.round(hours * attempts);
                await adjustCoins(interaction.user, payout, t);
            }
            return { attempts, hours, payout };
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
