// Offscreen pages cannot use chrome.storage. Keep the recovery key only in
// trusted session memory; IndexedDB handles blobs larger than the session quota.
type RecordValue = { iv: Uint8Array<ArrayBuffer>; bytes: ArrayBuffer };
export type Clip = { blob: Blob; seconds: number; start?: number; end?: number; more?: boolean; resumeToken?: string; quotaEnd?: number };
export type Source = { pdf?: { url: string; fileAccess: boolean; page: number }; key: string; id: string; text: string; title: string; speed: number };
export type Cursor = { index: number; fragment?: number; session: string; voice: string; paused: boolean; error: string; time: number; speed: number };

let db: Promise<IDBDatabase> | undefined;
function database() {
  return db ??= new Promise((resolve, reject) => {
    const open = indexedDB.open("reader");
    open.onupgradeneeded = () => open.result.createObjectStore("current");
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
}
async function update(write: (store: IDBObjectStore) => void) {
  const databaseHandle = await database();
  return new Promise<void>((resolve, reject) => {
    const transaction = databaseHandle.transaction("current", "readwrite");
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error);
    write(transaction.objectStore("current"));
  });
}
export const clearCheckpoint = () => update(store => store.clear());

export async function recoveryKey(raw: number[]) {
  return crypto.subtle.importKey("raw", new Uint8Array(raw), "AES-GCM", false, ["encrypt", "decrypt"]);
}
const encoder = new TextEncoder();
const decoder = new TextDecoder();
export async function save(key: CryptoKey, name: string, value: Source | Cursor | Clip) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const payload = "blob" in value
    ? await new Blob([JSON.stringify([value.seconds, value.blob.type, value.quotaEnd, value.start, value.end, value.more, value.resumeToken]), "\n", value.blob]).arrayBuffer()
    : encoder.encode(JSON.stringify(value));
  const bytes = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: encoder.encode(name) }, key, payload);
  await update(store => store.put({ iv, bytes }, name));
}
export async function recover(key: CryptoKey) {
  const store = (await database()).transaction("current").objectStore("current");
  const keys = store.getAllKeys();
  const records = store.getAll();
  await new Promise<void>((resolve, reject) => {
    records.onsuccess = () => resolve();
    records.onerror = () => reject(records.error);
  });
  const clips = new Map<number, Clip[]>();
  let source: Source | undefined;
  let cursor: Cursor | undefined;
  for (const [i, name] of keys.result.entries()) {
    const { iv, bytes } = records.result[i] as RecordValue;
    const payload = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv,
      additionalData: encoder.encode(String(name)) }, key, bytes));
    if (name === "source") source = JSON.parse(decoder.decode(payload));
    else if (name === "cursor") cursor = JSON.parse(decoder.decode(payload));
    else {
      const split = payload.indexOf(10);
      // Legacy one-part checkpoints use a plain index and omit offsets.
      const [index, fragment = 0] = String(name).split(":").map(Number);
      const [seconds, type, quotaEnd, start, end, more, resumeToken] = JSON.parse(decoder.decode(payload.subarray(0, split)));
      const group = clips.get(index!) ?? [];
      group[fragment] = { seconds, quotaEnd: quotaEnd ?? undefined, start, end, more, resumeToken: resumeToken ?? undefined,
        blob: new Blob([payload.subarray(split + 1)], { type }) };
      clips.set(index!, group);
    }
  }
  return source && cursor ? { source, cursor, clips } : null;
}
