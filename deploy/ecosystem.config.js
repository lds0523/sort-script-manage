// PM2 进程配置（systemd 的替代方案）
// 用法：npm i -g pm2 && pm2 start deploy/ecosystem.config.js && pm2 save && pm2 startup

module.exports = {
  apps: [
    {
      name: 'script-hub',
      script: 'server.js',
      cwd: '/opt/script-hub',
      instances: 1, // 单实例：数据为本地 JSON，请勿开 cluster
      exec_mode: 'fork',
      autorestart: true,
      max_memory_restart: '300M',
      max_restarts: 10,
      env: {
        NODE_ENV: 'production',
        PORT: 5178,
        HOST: '127.0.0.1',
      },
      out_file: '/var/log/script-hub/out.log',
      error_file: '/var/log/script-hub/error.log',
      time: true,
    },
  ],
};
