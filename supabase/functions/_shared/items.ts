// Pictures, files and links of a record. The files are already in the storage, here they are checked and described.
import { imageSize } from 'npm:image-size@2.4.0';
import { db } from './db.ts';

export interface Picture {
  file: string;
  thumb: string;
  original?: string;
  size: [number, number];
  name: string;
}
export type Item =
  | { type: 'image'; id: string; caption: string; picture: Picture; before?: Picture }
  | { type: 'file'; file: string; name: string; bytes: number }
  | { type: 'link'; url: string; title: string };

/** What the page shows large and in the list; the same numbers as in scripts/project.mjs */
export const VIEW_SIDE = 1800;
export const THUMB_SIDE = 520;
/** A picture up to this weight is shown as it is */
const LIGHT_BYTES = 700_000;
const MAX_ITEMS = 60;
const MAX_NEW = 20;
const TYPES: Record<string, string> = {
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf', '.zip': 'application/zip',
};
/** The size of a picture stands at its beginning, but Photoshop may put megabytes of its own data before it */
const HEAD_BYTES = [256 * 1024, 6 * 1024 * 1024];

/** Says in words what is wrong with the data: an agent can put it right */
export class Problem extends Error {}
function demand(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Problem(message);
}

const text = (value: unknown, limit: number, what: string) => {
  demand(typeof value === 'string' && value.trim().length <= limit, `${what}: нужен текст до ${limit} знаков`);
  return value.trim();
};

// ---------- uploading ----------

export interface Upload {
  name: string;
  file: string;
  type: string;
  /** null when the same file is already there */
  address: string | null;
}

/** One-time addresses. A file is named by its content, so a new version never overwrites what is already shown */
export function uploadsFor(project_id: string, files: unknown): Promise<Upload[]> {
  demand(Array.isArray(files) && files.length && files.length <= MAX_ITEMS, `За один раз от 1 до ${MAX_ITEMS} файлов`);
  return Promise.all(files.map(async ({ name: raw, sha256 }) => {
    const name = text(raw, 200, 'Имя файла');
    demand(typeof sha256 === 'string' && /^[0-9a-f]{64}$/.test(sha256), `${name}: нужен sha256 файла, 64 знака`);
    const extension = /\.[a-z0-9]{1,8}$/.exec(name.toLowerCase())?.[0] ?? '';
    const file = sha256.slice(0, 32) + extension;
    const { data, error } = await db.storage.from('projects').createSignedUploadUrl(`${project_id}/${file}`);
    if (error && !/exists/i.test(error.message)) throw error;
    return { name, file, type: TYPES[extension] ?? 'application/octet-stream', address: data?.signedUrl ?? null };
  }));
}

interface Stored {
  bytes: number;
  size: [number, number] | null;
  format: string | null;
}

async function look(address: string, [limit, ...more] = HEAD_BYTES): Promise<Stored | null> {
  const response = await fetch(address, { headers: { Range: `bytes=0-${limit! - 1}` } });
  if (!response.ok) return await response.body?.cancel(), null;
  const head = new Uint8Array(await response.arrayBuffer());
  const bytes = Number(response.headers.get('Content-Range')?.split('/')[1] ?? head.length);
  try {
    const { width, height, orientation = 1, type } = imageSize(head);
    return { bytes, size: orientation >= 5 ? [height, width] : [width, height], format: type ?? null };
  } catch {
    // Only a JPEG hides its size that deep; a document has none at all
    const isJpeg = head[0] === 0xff && head[1] === 0xd8;
    return isJpeg && more.length && bytes > head.length ? look(address, more) : { bytes, size: null, format: null };
  }
}

/** Nothing gets into a record until it is really in the storage of this very project */
async function findStored(project_id: string, names: Set<string>) {
  const known = [...names];
  if (!known.length) return new Map<string, Stored>();
  demand(known.every((name) => /^[0-9a-f]{32}(\.[a-z0-9]{1,8})?$/.test(name)), 'Имя файла возьми из ответа get_upload_addresses');
  const { data, error } = await db.storage.from('projects').createSignedUrls(known.map((name) => `${project_id}/${name}`), 60);
  if (error) throw error;
  const stored = await Promise.all(data.map(({ signedUrl, error }) => (signedUrl && !error ? look(signedUrl) : null)));
  const lost = known.filter((_, index) => !stored[index]);
  demand(!lost.length, `Файлы ещё не загружены: ${lost.join(', ')}`);
  return new Map(known.map((name, index) => [name, stored[index]!]));
}

// ---------- describing ----------

type Fields = Record<string, unknown>;
const fileNames = ({ original, view, thumb }: Fields) => [original, view, thumb].filter((name) => name !== undefined) as string[];

function pictureOf(input: Fields, stored: Map<string, Stored>): Picture {
  const name = text(input.name, 200, 'Имя картинки').normalize('NFC');
  const { original, view, thumb } = input as { original: string; view?: string; thumb?: string };
  const whole = stored.get(original);
  demand(whole?.size && ['jpg', 'png', 'webp', 'svg'].includes(whole.format!), `${name}: original должен быть картинкой jpg, png, webp или svg`);
  const isCopy = (file: string | undefined, side: number) => {
    const copy = file && stored.get(file);
    if (!copy || !copy.size || !['jpg', 'png', 'webp'].includes(copy.format!) || Math.max(...copy.size) > side) return false;
    // The same picture: a pixel of rounding on the short side is fine
    const [width, height] = whole!.size!;
    return Math.abs(copy.size[0] * height - copy.size[1] * width) <= 2 * Math.max(width, height);
  };
  demand(isCopy(thumb, THUMB_SIDE), `${name}: нужна копия thumb, длинная сторона до ${THUMB_SIDE} px, те же пропорции`);
  const isLight = whole.format !== 'svg' && Math.max(...whole.size) <= VIEW_SIDE && whole.bytes < LIGHT_BYTES;
  demand(view === undefined ? isLight : isCopy(view, VIEW_SIDE), `${name}: нужна копия view, длинная сторона до ${VIEW_SIDE} px, те же пропорции`);
  return { file: view ?? original, thumb: thumb!, ...(view && view !== original && { original }), size: whole.size, name };
}

/** By this the agent names an item it wants to replace or to take away */
export const keyOf = (item: Item) => (item.type === 'image' ? item.id : item.type === 'file' ? item.file : item.url);

/** `add` puts new items at the end or, with `replaces`, in the place of an old picture: its marks stay */
export async function changeItems(project_id: string, old: Item[], input: { add?: unknown; remove?: unknown }): Promise<Item[]> {
  const add = (input.add ?? []) as Fields[];
  const remove = (input.remove ?? []) as string[];
  demand(Array.isArray(add) && Array.isArray(remove) && add.length <= MAX_NEW, `За один раз до ${MAX_NEW} новых картинок и файлов`);
  const items = old.filter((item) => !remove.includes(keyOf(item)));
  demand(items.length === old.length - new Set(remove).size, 'Не нашёл, что убрать: ключи возьми из read_records');

  const wanted = add.flatMap((item) =>
    item.type === 'image' ? [...fileNames(item), ...(item.before ? fileNames(item.before as Fields) : [])] : item.type === 'file' ? [item.file as string] : []);
  const stored = await findStored(project_id, new Set(wanted));

  for (const one of add) {
    if (one.type === 'link') {
      const url = text(one.url, 2000, 'Ссылка');
      demand(/^https:\/\/\S+$/.test(url), `Ссылка должна начинаться с https://: ${url}`);
      items.push({ type: 'link', url, title: text(one.title ?? '', 200, 'Название ссылки') || url });
    } else if (one.type === 'file') {
      const name = text(one.name, 200, 'Имя файла');
      demand(name, 'У файла нет имени');
      items.push({ type: 'file', file: one.file as string, name, bytes: stored.get(one.file as string)!.bytes });
    } else {
      demand(one.type === 'image', 'Вид: image, file или link');
      const picture = pictureOf(one, stored);
      const place = items.findIndex((item) => item.type === 'image' && item.id === one.replaces);
      demand(one.replaces === undefined || place >= 0, `Нет картинки «${one.replaces}», которую надо заменить`);
      const plain = picture.name.replace(/\.[^.]*$/, '').slice(0, 100) || 'картинка';
      let id = place >= 0 ? (one.replaces as string) : plain;
      for (let next = 2; place < 0 && items.some((item) => item.type === 'image' && item.id === id); next++) id = `${plain}-${next}`;
      const caption = one.caption === undefined && place >= 0 ? (items[place] as Item & { caption: string }).caption : text(one.caption ?? '', 200, 'Подпись');
      const ready: Item = { type: 'image', id, caption, picture, ...(one.before ? { before: pictureOf(one.before as Fields, stored) } : {}) };
      if (place >= 0) items[place] = ready;
      else items.push(ready);
    }
  }
  demand(items.length <= MAX_ITEMS, `В одной записи до ${MAX_ITEMS} картинок и файлов`);
  demand(new Set(items.map(keyOf)).size === items.length, 'Такой файл или ссылка уже есть в этой записи');
  return items;
}

export async function coverOf(project_id: string, file: unknown): Promise<{ file: string; size: [number, number] }> {
  demand(typeof file === 'string', 'Обложка: имя файла из get_upload_addresses');
  const { size, format } = (await findStored(project_id, new Set([file]))).get(file)!;
  demand(size && format !== 'svg' && Math.max(...size) <= THUMB_SIDE, `Обложка: картинка, длинная сторона до ${THUMB_SIDE} px`);
  return { file, size };
}
