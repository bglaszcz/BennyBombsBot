module.exports = {
  apps: [{
    name: 'BennyBombsBot',
    script: 'bot.js',
    autorestart: true,
    watch: false,
    max_memory_restart: '500M',
    // wait 5s before restarting after a crash
    restart_delay: 5000,
    // stop trying after 10 rapid crashes
    max_restarts: 10,
    // must stay up 10s to count as a successful start
    min_uptime: '10s',
    env: {
      NODE_ENV: 'production',
    },
    error_file: './logs/error.log',
    out_file: './logs/out.log',
    log_date_format: 'YYYY-MM-DD HH:mm:ss',
  }],
};
