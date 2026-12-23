import { createLogger } from '@pariksha/observability';
import { createClockFromEnv, loadPaymentGatewaySimEnv } from '@pariksha/shared-config';
import { createPaymentGatewaySimApp } from './app.js';

function bootstrap(): void {
  const env = loadPaymentGatewaySimEnv();
  const clock = createClockFromEnv();
  const logger = createLogger('payment-gateway-sim', env.LOG_LEVEL);

  const { app } = createPaymentGatewaySimApp({
    webhookSecret: env.PAYMENT_WEBHOOK_SECRET,
    defaultCallbackUrl: `${env.PAYMENT_SERVICE_URL}/api/v1/payments/webhooks/gateway`,
    nodeEnv: env.NODE_ENV,
    clock,
    logger,
  });

  const server = app.listen(env.PAYMENT_GATEWAY_SIM_PORT, () => {
    logger.info(
      { port: env.PAYMENT_GATEWAY_SIM_PORT },
      'ParikshaHub Payment Gateway Simulator listening',
    );
  });

  const shutdown = (): void => {
    server.close(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

bootstrap();
