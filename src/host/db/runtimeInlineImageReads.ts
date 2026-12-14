export interface RuntimeItemImageBlob {
  readonly mime: string;
  readonly data: Buffer;
}

export interface RuntimeItemImageRefMeta {
  readonly blobHash: string;
  readonly mime: string;
  readonly bytes: number;
}

export interface InlineImageBlobPreviewSource {
  readonly data: Buffer;
  readonly mime: string;
}
