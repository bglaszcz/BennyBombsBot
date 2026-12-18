# Runbook

Every script and manual process for running and looking after the bot. Run commands from the project folder.

## Everyday

| Command | What it does |
|---|---|
| `npm start` | Run the bot. |
| `npm run deploy` | Push slash command changes to the server. Run after adding a command or changing a command's options. |
| `npm run deploy:global` | Same, but to every server the bot is in. |
| `npm run deploy:delete` | Remove all deployed commands. |
| `npm run lint` | Check the code for mistakes. |

## PM2

The bot runs under PM2, which `pm2-startup.bat` starts at boot as administrator with `PM2_HOME=C:\pm2`.

- **Run `pm2` commands from an administrator terminal.** From a normal terminal, pm2 can't reach the running PM2 and starts an extra empty one. That extra one does nothing, but it overwrites `C:\pm2\pm2.pid`.
- **Doubled log lines after a reload** come from the log viewer, not a second bot. `logs/out.log` holds the real output. If a line shows only once there, only one bot is running. Refresh the viewer to clear the doubling.

## Database

| Command | What it does |
|---|---|
| `npm run db:sync` | Update existing tables to match the models after a column was added or changed. New tables are created automatically when the bot starts. |

## Looking into things

### Is someone spamming /doesrynbill with a script?

```
npm run ryn:gaps -- gantuk
```

Lists that person's last 200 tries with the seconds between each, then a summary (average gap, std dev, shortest, longest). Gaps over 60s count as breaks and are left out of the summary. Add a number after the name to see more or fewer tries: `npm run ryn:gaps -- gantuk 500`.

- **A person:** gaps vary, with a std dev of roughly 0.5s or more and the odd long pause.
- **A script:** gaps nearly identical, with a std dev under about 0.1s.

Only tries since 2026-12-18 are logged. Older bills only kept per-person totals.

## Fixing things

### Undo a bet's result

```
node scripts/reset-bet.js <marketId>
```

Takes back what a custom bet paid out, marks its bets unresolved and reopens it so it can be settled again. Logs in to Discord to update the bet's post.

### Seed nicknames for people who haven't talked to the bot

```
npm run memory:seed              # add missing entries to userMemories.json
npm run memory:seed -- --dry-run # just list who would be added
```

Safe to run while the bot is running.

## One-off migrations (history)

These were run once when a feature shipped. All are safe to re-run, but you shouldn't need to.

| Script | Shipped with |
|---|---|
| `scripts/add-economy.js` | Bomb Bucks: `User.coins` and the betting and trial tables |
| `scripts/add-small-claims.js` | Small Claims Court money columns |
| `scripts/add-bet-cards.js` | Bet cards (`BetMarkets.pingMessageId`) |
| `scripts/add-bet-reminders.js` | Bet settle reminders and disputes |
| `scripts/backfill-user-ids.js` | `userId` columns on older tables |
| `scripts/clawback-doesrynbill.js` | Clawback of the 2026-12-16 /doesrynbill overpayments. Dry run by default; `--apply` takes the coins back, so don't re-run it with `--apply`. |

## Old tools (`testing_maintenance/`)

Older command deploy/list/remove scripts from before `npm run deploy`. `listAllCommands.js` is still handy: `node testing_maintenance/listAllCommands.js` prints every deployed command.
