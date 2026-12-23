import { createLogger } from '@pariksha/observability';
import { loadScanningHubSimEnv } from '@pariksha/shared-config';
import { createScanningHubSimApp } from './app.js';

const env = loadScanningHubSimEnv();
const logger = createLogger('scanning-hub-simulator', env.LOG_LEVEL);
const app = createScanningHubSimApp({ logger });

app.listen(env.SCANNING_HUB_SIM_PORT, () => {
  logger.info({ port: env.SCANNING_HUB_SIM_PORT }, 'ParikshaHub scanning-hub simulator listening');
});
