// One-off: claw back the doesrynbill overpayments from 2026-12-16.
// Those wins paid total hours × attempts (grows with attempts squared). The payout is now
// winning bill hours × attempts; the winning bill's hours weren't stored, so the average bill
// (total hours / attempts) stands in for it, which makes the fair payout ≈ total hours.
// Balances are never taken below 0.
//
// Dry run:  node scripts/clawback-doesrynbill.js
// Apply:    node scripts/clawback-doesrynbill.js --apply

const { DoesRynBill, User, sequelize } = require('../models');
const { adjustCoins } = require('../services/economy');

// The bills won after payouts went live
const BILLS = [11, 12, 13, 14, 15];
const apply = process.argv.includes('--apply');

(async () => {
    const wins = await DoesRynBill.findAll({ where: { billed: true, bill_number: BILLS }, raw: true });

    const owed = {};
    for (const win of wins) {
        const paid = Math.round(Number(win.hours) * Number(win.attempts));
        const fair = Math.max(1, Math.round(Number(win.hours)));
        owed[win.username] = (owed[win.username] ?? 0) + (paid - fair);
        console.log(`bill ${win.bill_number} ${win.username}: paid ${paid}, fair ~${fair}, overpaid ${paid - fair}`);
    }

    await sequelize.transaction(async t => {
        for (const [username, overpaid] of Object.entries(owed)) {
            const user = await User.findOne({ where: { username }, transaction: t, lock: t.LOCK.UPDATE });
            if (!user) {
                console.log(`${username}: no User row, skipped`);
                continue;
            }
            const take = Math.min(overpaid, user.coins);
            const after = apply
                ? await adjustCoins({ id: user.userId, username }, -take, t)
                : user.coins - take;
            console.log(`${username}: ${user.coins} -> ${after} (taking ${take} of ${overpaid} overpaid)`);
        }
        if (!apply) throw new Error('DRY_RUN');
    }).catch(error => {
        if (error.message !== 'DRY_RUN') throw error;
        console.log('\nDry run, nothing changed. Re-run with --apply.');
    });

    await sequelize.close();
})().catch(error => {
    console.error(error);
    process.exit(1);
});
