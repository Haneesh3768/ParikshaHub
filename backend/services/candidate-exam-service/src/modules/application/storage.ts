import crypto from 'node:crypto';
import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

export interface ObjectStoragePort {
  uploadObject(input: {
    key: string;
    body: Buffer;
    contentType: string;
  }): Promise<{ objectKey: string; sha256: string; sizeBytes: number }>;
  getPresignedReadUrl(key: string, expiresSeconds?: number): Promise<string>;
}

export class MinioObjectStorage implements ObjectStoragePort {
  private readonly s3: S3Client;
  private readonly bucket: string;

  constructor(params: {
    endpoint: string;
    region: string;
    accessKeyId: string;
    secretAccessKey: string;
    bucket: string;
  }) {
    this.bucket = params.bucket;
    this.s3 = new S3Client({
      endpoint: params.endpoint,
      region: params.region,
      forcePathStyle: true,
      credentials: {
        accessKeyId: params.accessKeyId,
        secretAccessKey: params.secretAccessKey,
      },
    });
  }

  async uploadObject(input: {
    key: string;
    body: Buffer;
    contentType: string;
  }): Promise<{ objectKey: string; sha256: string; sizeBytes: number }> {
    const sha256 = crypto.createHash('sha256').update(input.body).digest('hex');
    await this.s3.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: input.key,
        Body: input.body,
        ContentType: input.contentType,
        Metadata: { sha256 },
      }),
    );
    return {
      objectKey: input.key,
      sha256,
      sizeBytes: input.body.length,
    };
  }

  async getPresignedReadUrl(key: string, expiresSeconds: number = 120): Promise<string> {
    const cmd = new GetObjectCommand({ Bucket: this.bucket, Key: key });
    return getSignedUrl(this.s3, cmd, { expiresIn: expiresSeconds });
  }
}
