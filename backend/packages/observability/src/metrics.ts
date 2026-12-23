import { createServer, type Server } from 'node:http';
import { Counter, Histogram, Registry, collectDefaultMetrics } from 'prom-client';

export interface ServiceMetrics {
  registry: Registry;
  httpRequestsTotal: Counter<'service' | 'method' | 'route' | 'status'>;
  httpRequestDurationSeconds: Histogram<'service' | 'method' | 'route' | 'status'>;
  outboxEventsPublishedTotal: Counter<'service' | 'event_type'>;
  eventsProcessedTotal: Counter<'service' | 'event_type' | 'outcome'>;
}

export function createServiceMetrics(serviceName: string): ServiceMetrics {
  const registry = new Registry();
  registry.setDefaultLabels({ service: serviceName });
  collectDefaultMetrics({ register: registry, prefix: 'pariksha_' });

  const httpRequestsTotal = new Counter({
    name: 'pariksha_http_requests_total',
    help: 'Total HTTP requests served',
    labelNames: ['service', 'method', 'route', 'status'] as const,
    registers: [registry],
  });

  const httpRequestDurationSeconds = new Histogram({
    name: 'pariksha_http_request_duration_seconds',
    help: 'HTTP request duration in seconds',
    labelNames: ['service', 'method', 'route', 'status'] as const,
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
    registers: [registry],
  });

  const outboxEventsPublishedTotal = new Counter({
    name: 'pariksha_outbox_events_published_total',
    help: 'Total events published from transactional outbox',
    labelNames: ['service', 'event_type'] as const,
    registers: [registry],
  });

  const eventsProcessedTotal = new Counter({
    name: 'pariksha_events_processed_total',
    help: 'Total domain events processed by consumers (processed, duplicate, failed)',
    labelNames: ['service', 'event_type', 'outcome'] as const,
    registers: [registry],
  });

  return {
    registry,
    httpRequestsTotal,
    httpRequestDurationSeconds,
    outboxEventsPublishedTotal,
    eventsProcessedTotal,
  };
}

export function startMetricsServer(metrics: ServiceMetrics, port: number): Server {
  const server = createServer(async (req, res) => {
    const pathname = req.url?.split('?')[0];
    if (req.method !== 'GET' || pathname !== '/metrics') {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { 'content-type': metrics.registry.contentType });
    res.end(await metrics.registry.metrics());
  });
  server.listen(port);
  return server;
}
