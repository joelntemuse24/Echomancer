export class MOBI {
  constructor(opts: { unzlib: (data: Uint8Array) => Promise<Uint8Array> });
  open(file: Blob): Promise<unknown>;
}
