import express, { type Express } from 'express';
import { z } from 'zod';
import type { Logger } from '@pariksha/observability';

export interface ScanningHubFaultConfig {
  interruptAfterChunks: number | null;
  duplicateReplay: boolean;
  corruptSheetCount: number;
  unreadableSheetCount: number;
}

const FaultSchema = z.object({
  interruptAfterChunks: z.number().int().min(1).max(20).nullable().optional(),
  duplicateReplay: z.boolean().optional(),
  corruptSheetCount: z.number().int().min(0).max(50).optional(),
  unreadableSheetCount: z.number().int().min(0).max(50).optional(),
});

// Minimal valid 1x1 PNG bytes (passes magic-byte validation cleanly)
export const VALID_TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);

export function createScanningHubSimApp(deps: { logger: Logger; nodeEnv?: string }): Express {
  if ((deps.nodeEnv ?? process.env.NODE_ENV) === 'production') {
    throw new Error('scanning-hub-simulator must never run in production.');
  }
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '1mb' }));

  let config: ScanningHubFaultConfig = {
    interruptAfterChunks: null,
    duplicateReplay: false,
    corruptSheetCount: 0,
    unreadableSheetCount: 0,
  };

  app.get('/healthz', (_req, res) => {
    res.status(200).json({ status: 'ok', service: 'scanning-hub-simulator', config });
  });

  app.get('/admin/failures', (_req, res) => {
    res.status(200).json({ config });
  });

  app.put('/admin/failures', (req, res) => {
    const parsed = FaultSchema.safeParse(req.body);
    if (!parsed.success) {
      res
        .status(400)
        .json({ error: { code: 'VALIDATION_ERROR', details: parsed.error.flatten() } });
      return;
    }
    config = { ...config, ...parsed.data };
    deps.logger.info({ config }, 'Updated scanning-hub simulator fault config');
    res.status(200).json({ config });
  });

  app.post('/admin/reset', (_req, res) => {
    config = {
      interruptAfterChunks: null,
      duplicateReplay: false,
      corruptSheetCount: 0,
      unreadableSheetCount: 0,
    };
    res.status(200).json({ config });
  });

  app.get('/admin/sample-payloads', (_req, res) => {
    res.status(200).json({
      validPngBase64: VALID_TINY_PNG.toString('base64'),
      corruptBytesBase64: Buffer.from('NOT_A_VALID_IMAGE_BYTES_CORRUPT_OMR').toString('base64'),
      config,
    });
  });

  return app;
}
