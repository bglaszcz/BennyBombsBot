// Seconds between one user's /doesrynbill tries. A script shows near-identical gaps; a person doesn't.
// Usage: node scripts/ryn-attempt-gaps.js <username> [limit=200]
const { DoesRynBillAttempt, sequelize } = require('../models');

(async () => {
    const [username, limitArg] = process.argv.slice(2);
    if (!username) {
        console.error('Usage: node scripts/ryn-attempt-gaps.js <username> [limit]');
        process.exit(1);
    }

    const rows = (await DoesRynBillAttempt.findAll({
        where: { username },
        order: [['createdAt', 'DESC']],
        limit: Number(limitArg) || 200,
        raw: true,
    })).reverse();

    // Gaps over 60s are breaks, not part of a run
    const gaps = [];
    rows.forEach((r, i) => {
        const gap = i ? (r.createdAt - rows[i - 1].createdAt) / 1000 : null;
        if (gap !== null && gap <= 60) gaps.push(gap);
        console.log(`${r.createdAt.toISOString()}  bill #${r.bill_number}  guess ${String(r.guess).padStart(3)}  `
            + `${gap === null ? '' : `+${gap.toFixed(2)}s`}${r.billed ? '  WIN' : ''}`);
    });

    if (gaps.length > 1) {
        const mean = gaps.reduce((a, b) => a + b, 0) / gaps.length;
        const sd = Math.sqrt(gaps.reduce((a, b) => a + (b - mean) ** 2, 0) / gaps.length);
        console.log(`\n${gaps.length} gaps under 60s: mean ${mean.toFixed(2)}s, std dev ${sd.toFixed(2)}s, `
            + `min ${Math.min(...gaps).toFixed(2)}s, max ${Math.max(...gaps).toFixed(2)}s`);
    }
    await sequelize.close();
})().catch(e => { console.error(e); process.exit(1); });
