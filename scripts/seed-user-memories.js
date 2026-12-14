/**
 * Give every member of the server an entry in userMemories.json, so you can
 * set nicknames for people who haven't talked to the bot yet.
 *
 * New entries get their username and, as a starting nickname, their server
 * display name. Existing entries are left alone, apart from filling in a
 * missing username or nickname. Safe to re-run, and safe while the bot is
 * running (it reloads the file when it changes).
 *
 *   npm run memory:seed              # add the missing entries
 *   npm run memory:seed -- --dry-run # just list who would be added
 *
 * Needs "Server Members Intent" turned on for the bot in the Discord Developer
 * Portal (Bot tab → Privileged Gateway Intents).
 */
const { Client, Events, GatewayIntentBits } = require('discord.js');
const { token } = require('../config.json');
const { guildId } = require('../config/settings');
const userMemory = require('../services/userMemory');

const dryRun = process.argv.includes('--dry-run');

const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers] });

client.once(Events.ClientReady, async () => {
    try {
        const guild = await client.guilds.fetch(guildId);
        const members = await guild.members.fetch();

        const added = [];
        const filled = [];
        for (const member of members.values()) {
            if (member.user.bot) continue;

            let result;
            if (dryRun) {
                const existing = userMemory.peekMemory(member.id);
                if (existing?.username && existing?.nickname) continue;
                result = existing ? 'filled' : 'added';
            }
            else {
                result = userMemory.ensureUser(member.id, member.user.username, member.displayName);
            }

            if (result === 'added') added.push(member);
            else if (result === 'filled') filled.push(member);
        }

        const describe = m => `  ${m.user.username} → nickname "${m.displayName}"`;
        console.log(`${guild.name}: ${members.size} members, ${added.length} new entr${added.length === 1 ? 'y' : 'ies'}, ${filled.length} existing filled in`);
        if (added.length) console.log(`${dryRun ? 'Would add' : 'Added'}:\n${added.map(describe).join('\n')}`);
        if (filled.length) console.log(`${dryRun ? 'Would fill in' : 'Filled in'}:\n${filled.map(describe).join('\n')}`);

        if (!dryRun) userMemory.flush();
    }
    catch (error) {
        console.error('❌ Seeding failed:', error);
        process.exitCode = 1;
    }
    finally {
        client.destroy();
    }
});

client.login(token).catch(error => {
    if (/disallowed intents/i.test(error.message)) {
        console.error('❌ Discord refused the Server Members Intent. Turn it on in the Developer Portal: your app → Bot → Privileged Gateway Intents → Server Members Intent.');
    }
    else {
        console.error('❌ Login failed:', error);
    }
    process.exitCode = 1;
});
