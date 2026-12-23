import { createLogger } from '@pariksha/observability';
import { loadNotificationSimEnv } from '@pariksha/shared-config';
import { createNotificationSimApp } from './app.js';

const env = loadNotificationSimEnv();
const logger = createLogger('notification-sim', env.LOG_LEVEL);
const app = createNotificationSimApp({ logger, nodeEnv: env.NODE_ENV });

const server = app.listen(env.NOTIFICATION_SIM_PORT, '127.0.0.1', () => {
  logger.info(
    { port: env.NOTIFICATION_SIM_PORT },
    'ParikshaHub notification-sim (SMS + WhatsApp + 40 Departments) listening',
  );
});

const shutdown = (): void => {
  server.close(() => process.exit(0));
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
