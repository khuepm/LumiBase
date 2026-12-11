import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
  ListObjectsV2Command,
  CreateMultipartUploadCommand,
  UploadPartCommand,
  CompleteMultipartUploadCommand,
  AbortMultipartUploadCommand,
} from '@aws-sdk/client-s3';
import type { MultipartPart, StorageProvider, StorageObject } from '../../interfaces';

export interface S3StorageConfig {
  endpoint: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
  /** SigV4 signing region. Defaults to `us-east-1` (MinIO, R2). */
  region?: string;
  /**
   * Path-style addressing (`endpoint/bucket/key`). Defaults to `true`, which
   * MinIO needs; set `false` for providers that require virtual-hosted style.
   */
  forcePathStyle?: boolean;
}

export const DEFAULT_S3_REGION = 'us-east-1';

const FALSE_VALUES = new Set(['false', '0', 'no', 'off']);

/**
 * Builds the S3 storage config from the Docker runtime's environment.
 *
 * `S3_REGION` must match what the provider verifies in the SigV4 signature
 * (e.g. `us-phoenix-1` for OCI Object Storage, the bucket's region on AWS S3).
 * `S3_FORCE_PATH_STYLE` is on unless set to false/0/no/off.
 */
export function s3StorageConfigFromEnv(env: Record<string, unknown>): S3StorageConfig {
  const region = typeof env.S3_REGION === 'string' ? env.S3_REGION.trim() : '';
  const pathStyle = typeof env.S3_FORCE_PATH_STYLE === 'string' ? env.S3_FORCE_PATH_STYLE.trim().toLowerCase() : '';
  return {
    endpoint: (env.S3_ENDPOINT as string) || 'http://localhost:9000',
    accessKeyId: (env.S3_ACCESS_KEY as string) || '',
    secretAccessKey: (env.S3_SECRET_KEY as string) || '',
    bucket: (env.S3_BUCKET as string) || 'lumibase-media',
    region: region || DEFAULT_S3_REGION,
    forcePathStyle: !FALSE_VALUES.has(pathStyle),
  };
}

/**
 * S3-compatible StorageProvider implementation for Docker environments
 * (MinIO, Cloudflare R2, OCI Object Storage, AWS S3).
 *
 * Uses @aws-sdk/client-s3; path-style addressing is on by default for MinIO.
 */
export class S3StorageProvider implements StorageProvider {
  private client: S3Client;
  private bucket: string;

  constructor(config: S3StorageConfig) {
    this.bucket = config.bucket;
    this.client = new S3Client({
      endpoint: config.endpoint,
      region: config.region || DEFAULT_S3_REGION,
      credentials: {
        accessKeyId: config.accessKeyId,
        secretAccessKey: config.secretAccessKey,
      },
      forcePathStyle: config.forcePathStyle ?? true,
    });
  }

  async put(key: string, data: ReadableStream | Buffer, metadata?: Record<string, string>): Promise<void> {
    const body = Buffer.isBuffer(data) ? data : Buffer.from(await this.streamToBuffer(data as ReadableStream));

    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: body,
        Metadata: metadata,
        // Map the logical content type onto S3's native `ContentType` so
        // `get()` (which reads `response.ContentType`) round-trips it. S3
        // lowercases user-metadata keys, so relying on `Metadata.contentType`
        // alone would not survive the round-trip.
        ...(metadata?.contentType ? { ContentType: metadata.contentType } : {}),
      }),
    );
  }

  async get(key: string): Promise<StorageObject | null> {
    try {
      const response = await this.client.send(
        new GetObjectCommand({
          Bucket: this.bucket,
          Key: key,
        }),
      );

      if (!response.Body) {
        return null;
      }

      const body = Buffer.from(await response.Body.transformToByteArray());

      return {
        key,
        body,
        contentType: response.ContentType,
        size: response.ContentLength,
        metadata: response.Metadata,
      };
    } catch (error: unknown) {
      if (error instanceof Error && error.name === 'NoSuchKey') {
        return null;
      }
      throw error;
    }
  }

  async delete(key: string): Promise<void> {
    await this.client.send(
      new DeleteObjectCommand({
        Bucket: this.bucket,
        Key: key,
      }),
    );
  }

  async list(prefix?: string): Promise<{ keys: string[] }> {
    const keys: string[] = [];
    let continuationToken: string | undefined;

    do {
      const response = await this.client.send(
        new ListObjectsV2Command({
          Bucket: this.bucket,
          Prefix: prefix,
          ContinuationToken: continuationToken,
        }),
      );

      if (response.Contents) {
        for (const object of response.Contents) {
          if (object.Key) {
            keys.push(object.Key);
          }
        }
      }

      continuationToken = response.IsTruncated ? response.NextContinuationToken : undefined;
    } while (continuationToken);

    return { keys };
  }

  private async streamToBuffer(stream: ReadableStream): Promise<Uint8Array> {
    const reader = stream.getReader();
    const chunks: Uint8Array[] = [];

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
    }

    const totalLength = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
    const result = new Uint8Array(totalLength);
    let offset = 0;
    for (const chunk of chunks) {
      result.set(chunk, offset);
      offset += chunk.length;
    }

    return result;
  }

  // ─── Multipart (resumable uploads, #704) ──────────────────────────────────

  async createMultipart(key: string, metadata?: Record<string, string>): Promise<{ uploadId: string }> {
    const res = await this.client.send(
      new CreateMultipartUploadCommand({
        Bucket: this.bucket,
        Key: key,
        Metadata: metadata,
        ...(metadata?.contentType ? { ContentType: metadata.contentType } : {}),
      }),
    );
    if (!res.UploadId) throw new Error('S3 did not return an UploadId.');
    return { uploadId: res.UploadId };
  }

  async uploadPart(key: string, uploadId: string, partNumber: number, data: Uint8Array): Promise<MultipartPart> {
    const res = await this.client.send(
      new UploadPartCommand({
        Bucket: this.bucket,
        Key: key,
        UploadId: uploadId,
        PartNumber: partNumber,
        Body: Buffer.from(data.buffer, data.byteOffset, data.byteLength),
      }),
    );
    if (!res.ETag) throw new Error(`S3 did not return an ETag for part ${partNumber}.`);
    return { partNumber, etag: res.ETag };
  }

  async completeMultipart(key: string, uploadId: string, parts: MultipartPart[]): Promise<void> {
    await this.client.send(
      new CompleteMultipartUploadCommand({
        Bucket: this.bucket,
        Key: key,
        UploadId: uploadId,
        MultipartUpload: {
          Parts: [...parts].sort((a, b) => a.partNumber - b.partNumber).map((p) => ({ PartNumber: p.partNumber, ETag: p.etag })),
        },
      }),
    );
  }

  async abortMultipart(key: string, uploadId: string): Promise<void> {
    await this.client.send(new AbortMultipartUploadCommand({ Bucket: this.bucket, Key: key, UploadId: uploadId }));
  }
}
