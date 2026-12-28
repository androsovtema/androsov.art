// Files from the person's computer. A picture gets its light copies right here, in the browser,
// and everything goes straight to the storage by one-time addresses.

export type Ask = <T>(action: string, input?: object) => Promise<T>;

/** What the server takes, the same numbers as in supabase/functions/_shared/items.ts */
const VIEW_SIDE = 1800;
const THUMB_SIDE = 520;
const LIGHT_BYTES = 700_000;
const MAX_BYTES = 50 * 1024 * 1024;
const PLAIN = ['image/jpeg', 'image/png', 'image/webp', 'image/svg+xml'];
/** Without HEIC: then the iPhone itself gives a JPEG instead of it */
export const PICTURES = `${PLAIN.join()},image/avif`;

/** Says in words what is wrong with a file */
export class Unfit extends Error {}

/** Names of the stored files, as the server wants them */
export interface Stored {
  name: string;
  original: string;
  view?: string;
  thumb: string;
}

// ---------- pictures ----------

interface Opened {
  source: ImageBitmap | HTMLImageElement;
  width: number;
  height: number;
  close: () => void;
}

/** An element opens what a bitmap does not: SVG everywhere, HEIC in Safari */
function openInElement(file: Blob): Promise<Opened> {
  const address = URL.createObjectURL(file);
  const image = new Image();
  return new Promise((resolve, reject) => {
    image.onload = () => {
      const { naturalWidth: width, naturalHeight: height } = image;
      if (width && height) resolve({ source: image, width, height, close: () => URL.revokeObjectURL(address) });
      else image.onerror!('');
    };
    image.onerror = () => {
      URL.revokeObjectURL(address);
      reject(new Unfit('браузер не открывает этот формат'));
    };
    image.src = address;
  });
}

async function openPicture(file: File): Promise<Opened> {
  if (file.type !== 'image/svg+xml') {
    // Turned the right way, as the camera wrote it down
    const bitmap = await createImageBitmap(file).catch(() => null);
    if (bitmap) return { source: bitmap, width: bitmap.width, height: bitmap.height, close: () => bitmap.close() };
  }
  return openInElement(file);
}

/** Checked as soon as the files are chosen, long before they are saved */
export function checkFile({ name, size }: File) {
  if (!size) throw new Unfit(`${name}: файл пустой`);
  if (size > MAX_BYTES) throw new Unfit(`${name}: больше 50 МБ. Положите его на Диск и добавьте ссылкой`);
}
export async function checkPicture(file: File) {
  checkFile(file);
  try {
    (await openPicture(file)).close();
  } catch {
    throw new Unfit(`${file.name}: браузер не открывает этот формат. Сохраните картинку как JPG или PNG`);
  }
}

type Drawn = { source: CanvasImageSource; width: number; height: number };

function shrink({ source, width, height }: Drawn, side: number) {
  const ratio = side / Math.max(width, height);
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width * ratio));
  canvas.height = Math.max(1, Math.round(height * ratio));
  const context = canvas.getContext('2d')!;
  context.imageSmoothingQuality = 'high';
  context.drawImage(source, 0, 0, canvas.width, canvas.height);
  return canvas;
}

const encode = (canvas: HTMLCanvasElement, type: string, quality: number) =>
  new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Unfit('не получилось уменьшить картинку. Сохраните её поменьше и замените'))), type, quality);
  });

/** Safari cannot write WebP and gives a PNG instead: a photograph is lighter as a JPEG then */
async function pack(canvas: HTMLCanvasElement, isPhoto: boolean, quality: number) {
  const blob = await encode(canvas, 'image/webp', quality);
  return blob.type === 'image/webp' || !isPhoto ? blob : encode(canvas, 'image/jpeg', quality);
}

// ---------- sending ----------

const EXTENSIONS: Record<string, string> = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp' };
const nameFor = (blob: Blob, name: string) => name.replace(/\.[^.]*$/, '') + (EXTENSIONS[blob.type] ?? '');

async function hashOf(blob: Blob) {
  const digest = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The storage breaks a connection now and then, so a file is sent up to three times */
async function put(address: string, type: string, blob: Blob) {
  for (let attempt = 1; ; attempt++) {
    const response = await fetch(address, {
      method: 'PUT', body: blob, headers: { 'Content-Type': type, 'Cache-Control': 'max-age=31536000' },
    }).catch(() => null);
    if (response?.ok) return;
    // The first attempt has reached the storage after all
    if (response && /duplicate|exists/i.test(await response.text())) return;
    if (attempt === 3) throw new Unfit('файл не загрузился. Проверьте интернет и нажмите «Сохранить» ещё раз: загруженное не потеряется');
    await wait(1000 * attempt);
  }
}

/** Many files go at once: the words must say which of them */
async function naming<T>({ name }: File, work: () => Promise<T>) {
  try {
    return await work();
  } catch (error) {
    throw error instanceof Unfit ? new Unfit(`${name}: ${error.message}`) : error;
  }
}

async function send(ask: Ask, parts: { name: string; blob: Blob }[]) {
  const hashes = await Promise.all(parts.map(({ blob }) => hashOf(blob)));
  const { files } = await ask<{ files: { file: string; type: string; address: string | null }[] }>('uploads', {
    files: parts.map(({ name }, index) => ({ name, sha256: hashes[index] })),
  });
  // The same file under two names is sent once
  const fresh = new Map(files.map((one, index) => [one.file, { ...one, blob: parts[index]!.blob }]));
  await Promise.all([...fresh.values()].map(({ address, type, blob }) => address && put(address, type, blob)));
  return files.map(({ file }) => file);
}

/** Sends a picture with its light copies */
export const sendPicture = (file: File, ask: Ask) => naming(file, async (): Promise<Stored> => {
  const opened = await openPicture(file);
  try {
    const { width, height } = opened;
    const isDrawing = file.type === 'image/svg+xml';
    const isPhoto = !['image/png', 'image/webp', 'image/svg+xml'].includes(file.type);
    // What other browsers do not open is kept as a JPEG of the full size
    const original = PLAIN.includes(file.type) ? file : await encode(shrink(opened, Math.max(width, height)), 'image/jpeg', 0.92);
    const name = original === file ? file.name : nameFor(original, file.name);
    const side = Math.max(width, height);
    const isLight = !isDrawing && side <= VIEW_SIDE && original.size < LIGHT_BYTES;
    const canvas = shrink(opened, isDrawing ? VIEW_SIDE : Math.min(side, VIEW_SIDE));
    const view = isLight ? null : await pack(canvas, isPhoto, 0.86);
    const isSmall = isLight && side <= THUMB_SIDE;
    const thumb = isSmall ? null : await pack(shrink({ source: canvas, width: canvas.width, height: canvas.height }, THUMB_SIDE), isPhoto, 0.8);
    const parts = [original, view, thumb].filter((blob) => blob !== null);
    const files = await send(ask, parts.map((blob, index) => ({ name: index ? nameFor(blob, 'copy') : name, blob })));
    return {
      name,
      original: files[0]!,
      ...(view && { view: files[1]! }),
      thumb: isSmall ? files[0]! : files.at(-1)!,
    };
  } finally {
    opened.close();
  }
});

export const sendFile = (file: File, ask: Ask) => naming(file, async () => {
  const [stored] = await send(ask, [{ name: file.name, blob: file }]);
  return stored!;
});

/** A cover is only its small copy */
export const sendCover = (file: File, ask: Ask) => naming(file, async () => {
  const opened = await openPicture(file);
  try {
    const { width, height } = opened;
    const side = file.type === 'image/svg+xml' ? THUMB_SIDE : Math.min(THUMB_SIDE, Math.max(width, height));
    const blob = await pack(shrink(opened, side), file.type === 'image/jpeg', 0.86);
    const [stored] = await send(ask, [{ name: nameFor(blob, 'cover'), blob }]);
    return stored!;
  } finally {
    opened.close();
  }
});
