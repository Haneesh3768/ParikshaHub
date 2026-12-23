import { HeadBucketCommand, S3Client } from '@aws-sdk/client-s3';
import type { Redis } from 'ioredis';
import { checkPostgresHealth, type Pool } from '@pariksha/database';
import type { RabbitMqClient } from '@pariksha/event-utils';

export interface DependencyHealth {
  ok: boolean;
  latencyMs?: number;
  error?: string;
}

export interface SystemReadinessReport {
  ready: boolean;
  dependencies: {
    postgres: DependencyHealth;
    redis: DependencyHealth;
    rabbitmq: DependencyHealth;
    minio: DependencyHealth;
  };
}

export interface ProbesConfig {
  pgPool: Pool;
  redis: Redis;
  rmq: RabbitMqClient;
  s3: S3Client;
  requiredBuckets: string[];
}

export interface ReadinessProbeRunner {
  checkAll(): Promise<SystemReadinessReport>;
}

export function createReadinessProbes(config: ProbesConfig): ReadinessProbeRunner {
  return {
    async checkAll(): Promise<SystemReadinessReport> {
      const [postgres, redis, rabbitmq, minio] = await Promise.all([
        checkPostgresHealth(config.pgPool),
        checkRedisHealth(config.redis),
        checkRabbitHealth(config.rmq),
        checkMinioHealth(config.s3, config.requiredBuckets),
      ]);

      const ready = postgres.ok && redis.ok && rabbitmq.ok && minio.ok;
      return {
        ready,
        dependencies: { postgres, redis, rabbitmq, minio },
      };
    },
  };
}

async function checkRedisHealth(redis: Redis): Promise<DependencyHealth> {
  const start = performance.now();
  try {
    if (redis.status === 'wait') {
      await redis.connect();
    }
    const pong = await redis.ping();
    return {
      ok: pong === 'PONG',
      latencyMs: Math.round((performance.now() - start) * 100) / 100,
    };
  } catch (err) {
    return {
      ok: false,
      latencyMs: Math.round((performance.now() - start) * 100) / 100,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function checkRabbitHealth(rmq: RabbitMqClient): Promise<DependencyHealth> {
  const start = performance.now();
  const res = await rmq.checkHealth();
  return {
    ok: res.ok,
    latencyMs: Math.round((performance.now() - start) * 100) / 100,
    ...(res.error ? { error: res.error } : {}),
  };
}

async function checkMinioHealth(s3: S3Client, buckets: string[]): Promise<DependencyHealth> {
  const start = performance.now();
  try {
    for (const bucket of buckets) {
      await s3.send(new HeadBucketCommand({ Bucket: bucket }));
    }
    return {
      ok: true,
      latencyMs: Math.round((performance.now() - start) * 100) / 100,
    };
  } catch (err) {
    return {
      ok: false,
      latencyMs: Math.round((performance.now() - start) * 100) / 100,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function createMinioClient(params: {
  endpoint: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
}): S3Client {
  return new S3Client({
    endpoint: params.endpoint,
    region: params.region,
    forcePathStyle: true,
    credentials: {
      accessKeyId: params.accessKeyId,
      secretAccessKey: params.secretAccessKey,
    },
  });
}
