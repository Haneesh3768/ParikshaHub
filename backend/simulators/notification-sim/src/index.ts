import { createLogger } from '@pariksha/observability';
import { loadNotificationSimEnv } from '@pariksha/shared-config';
import { createNotificationSimApp } from './app.js';

const env = loadNotificationSimEnv();
const logger = createLogger('notification-sim', env.LOG_LEVEL);
const app = createNotificationSimApp({ logger });

app.listen(env.NOTIFICATION_SIM_PORT, () => {
  logger.info(
    { port: env.NOTIFICATION_SIM_PORT },
    'ParikshaHub notification-sim (SMS + WhatsApp + 40 Departments) listening',
  );
});
