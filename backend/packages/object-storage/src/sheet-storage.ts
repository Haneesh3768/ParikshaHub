import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';

export interface SheetStorageConfig {
  endpoint: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
}

export class SheetObjectStorage {
  private readonly s3: S3Client;
  private readonly requestTimeoutMs: number;

  constructor(private readonly config: SheetStorageConfig & { requestTimeoutMs?: number }) {
    this.requestTimeoutMs = config.requestTimeoutMs ?? 10_000;
    this.s3 = new S3Client({
      endpoint: config.endpoint,
      region: config.region,
      forcePathStyle: true,
      maxAttempts: 3,
      credentials: {
        accessKeyId: config.accessKeyId,
        secretAccessKey: config.secretAccessKey,
      },
    });
  }

  async upload(
    objectKey: string,
    body: Buffer,
    contentType: string,
    sha256: string,
  ): Promise<void> {
    await this.s3.send(
      new PutObjectCommand({
        Bucket: this.config.bucket,
        Key: objectKey,
        Body: body,
        ContentType: contentType,
        Metadata: { sha256 },
      }),
      { abortSignal: AbortSignal.timeout(this.requestTimeoutMs) },
    );
  }

  async download(objectKey: string): Promise<Buffer> {
    const resp = await this.s3.send(
      new GetObjectCommand({
        Bucket: this.config.bucket,
        Key: objectKey,
      }),
      { abortSignal: AbortSignal.timeout(this.requestTimeoutMs) },
    );
    if (!resp.Body) {
      throw new Error(`Empty object body for ${objectKey}`);
    }
    const bytes = await resp.Body.transformToByteArray();
    return Buffer.from(bytes);
  }
}
