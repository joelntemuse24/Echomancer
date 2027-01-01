// Payloads are length-delimited. Never search encoded audio for a delimiter.
export async function* parts(response: Response) {
  const type = response.headers.get("content-type") ?? "";
  const boundary = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(type);
  const reader = response.body?.getReader();
  if (!reader || !boundary || !/^multipart\/mixed/i.test(type)) throw Error("Expected audio stream");
  const prefix = `--${boundary[1] || boundary[2]}`;
  const decoder = new TextDecoder();
  let buffer = new Uint8Array(0);
  async function fill() {
    const { done, value } = await reader!.read();
    if (done) throw Error("Audio stream ended early");
    const joined = new Uint8Array(buffer.length + value.length);
    joined.set(buffer);
    joined.set(value, buffer.length);
    buffer = joined;
  }
  try {
    for (;;) {
      let end = 0;
      while (true) {
        while (end + 4 <= buffer.length && !(buffer[end] === 13 && buffer[end+1] === 10 && buffer[end+2] === 13 && buffer[end+3] === 10)) end++;
        if (end + 4 <= buffer.length) break;
        await fill();
      }
      const headers = decoder.decode(buffer.subarray(0, end)).trimStart();
      const size = Number(/^content-length:\s*(\d+)\s*$/im.exec(headers)?.[1]);
      if (!headers.startsWith(prefix + "\r\n") || !Number.isSafeInteger(size)) throw Error("Invalid audio stream");
      buffer = buffer.subarray(end + 4);
      const bytes = new Uint8Array(size);
      for (let offset = 0; offset < size;) {
        if (!buffer.length) await fill();
        const count = Math.min(size - offset, buffer.length);
        bytes.set(buffer.subarray(0, count), offset);
        buffer = buffer.subarray(count);
        offset += count;
      }
      yield { json: /^content-type:\s*application\/json/im.test(headers), bytes };
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}
