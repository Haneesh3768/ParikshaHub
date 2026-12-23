import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';

export interface MinioCardStorageConfig {
  endpoint: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  docsBucket: string;
  cardsBucket: string;
}

export class AdmitCardStorage {
  private readonly s3: S3Client;

  constructor(private readonly config: MinioCardStorageConfig) {
    this.s3 = new S3Client({
      endpoint: config.endpoint,
      region: config.region,
      forcePathStyle: true,
      credentials: {
        accessKeyId: config.accessKeyId,
        secretAccessKey: config.secretAccessKey,
      },
    });
  }

  async uploadPdf(objectKey: string, pdfBuffer: Buffer, sha256: string): Promise<void> {
    await this.s3.send(
      new PutObjectCommand({
        Bucket: this.config.cardsBucket,
        Key: objectKey,
        Body: pdfBuffer,
        ContentType: 'application/pdf',
        Metadata: { sha256 },
      }),
    );
  }

  async tryDownloadPhoto(photoObjectKey: string | null): Promise<Buffer | null> {
    if (!photoObjectKey) return null;
    try {
      const resp = await this.s3.send(
        new GetObjectCommand({
          Bucket: this.config.docsBucket,
          Key: photoObjectKey,
        }),
      );
      if (!resp.Body) return null;
      const bytes = await resp.Body.transformToByteArray();
      return Buffer.from(bytes);
    } catch {
      return null;
    }
  }

  async downloadPdf(objectKey: string): Promise<Buffer> {
    const resp = await this.s3.send(
      new GetObjectCommand({
        Bucket: this.config.cardsBucket,
        Key: objectKey,
      }),
    );
    if (!resp.Body) {
      throw new Error(`Empty PDF stream for ${objectKey}`);
    }
    const bytes = await resp.Body.transformToByteArray();
    return Buffer.from(bytes);
  }
}
