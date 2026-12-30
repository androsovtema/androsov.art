// What the project page is built from: the shape of the data, elements, dates and sums. Knows nothing about the page itself.

export type Size = [number, number];
export interface Picture {
  file: string;
  thumb: string;
  /** full-size file, when the page shows a lighter copy */
  original?: string;
  size: Size;
  name: string;
}
export interface ImageItem {
  type: 'image';
  id: string;
  caption: string;
  picture: Picture;
  before?: Picture;
}
export interface FileItem {
  type: 'file';
  file: string;
  name: string;
  bytes: number;
}
export type Item = ImageItem | FileItem | { type: 'link'; url: string; title: string };
export interface Entry {
  day: string | null;
  area: string;
  title: string;
  text: string;
  /** the part of its week this work took, 0 to 1 */
  share: number;
  /** the time itself is given to the team only; left out until somebody writes it */
  hours?: number;
  note?: string;
  items: Item[];
}
export interface Material {
  title: string;
  note: string;
  cover?: { file: string; size: Size };
  items: Item[];
}
export interface Task {
  title: string;
  text: string;
  area: string;
  status: 'doing' | 'next' | 'waiting' | 'paused' | 'done';
  due: string;
  need: string;
  source?: string;
  /** ready answers, sent with one press */
  answers?: string[];
}
export type State = 'accepted' | 'changes' | null;
export interface Decision {
  state: State;
  state_by: string | null;
  state_at: string | null;
}
export interface Base<Kind, Content> extends Decision {
  id: string;
  kind: Kind;
  week: string | null;
  person: string;
  content: Content;
  /** when the text on the screen was published; only this version can be accepted */
  version: string | null;
  /** previews and the team only: what the client does not see yet */
  draft?: 'new' | 'changed' | null;
  /** the team only: whether this person may change it */
  mine?: boolean;
  /** the team only: the version on the screen, an agent may have changed it meanwhile */
  stamp?: string;
}
export type EntryRecord = Base<'entry', Entry> & { week: string };
export type MaterialRecord = Base<'material', Material>;
export type TaskRecord = Base<'task', Task>;
export type AnyRecord = EntryRecord | MaterialRecord | TaskRecord;
export interface Comment {
  id: string;
  record_id: string;
  item: string | null;
  x: number | null;
  y: number | null;
  author: string;
  body: string;
  created_at: string;
  done_at: string | null;
  /** written by the team, not by the client */
  team: boolean;
}
/** Somebody of the team, for the team itself; `rate` is what an hour costs now, from the day `since` */
export interface Mate {
  id: string;
  name: string;
  rate: number | null;
  since: string | null;
}
/** What one person of the team did in a week; no sum when the time was changed after the payment */
export interface Part {
  name: string;
  hours: number;
  amount: number | null;
}
export interface Payment {
  status: 'not_ready' | 'ready' | 'paid';
  /** the client gets the sum only while there is something to pay */
  amount: number | null;
  hours: number | null;
  /** the team only */
  parts?: Part[];
  paid_by: string | null;
  paid_at: string | null;
}
export interface Week {
  from: string;
  payment: Payment | null;
}
export interface Project {
  project: string;
  client: string;
  team: string[];
  preview: boolean;
  /** opened by the team */
  manage: boolean;
  /** the team only: who has opened it, and whether they answer for payments and links */
  me?: string;
  owner?: boolean;
  crew?: Mate[];
  /** notes for the agents, the client does not get them */
  context?: string;
  weeks: Week[];
  records: AnyRecord[];
  comments: Comment[];
  files: Record<string, string>;
}
// ---------- elements ----------

export type Child = Node | string | false | null | undefined;
export const present = (...children: Child[]) => children.filter((child): child is Node | string => Boolean(child));

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<Omit<HTMLElementTagNameMap[K], 'style'>> & {
    style?: string;
    [attribute: `aria-${string}`]: string;
    [attribute: `data-${string}`]: string;
  } = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(props)) {
    if (/^(style$|aria-|data-)/.test(name)) node.setAttribute(name, String(value));
    else Reflect.set(node, name, value);
  }
  node.append(...present(...children));
  return node;
}

export const textButton = (label: string, onclick: () => void) =>
  el('button', { type: 'button', className: 'link', onclick }, label);

const ICONS = {
  plus: 'M12 5v14M5 12h14',
  settings: 'M4 8h8M18 8h2M4 16h2M12 16h8M12 8a3 3 0 106 0 3 3 0 10-6 0M6 16a3 3 0 106 0 3 3 0 10-6 0',
  menu: 'M4 7h16M4 12h16M4 17h16',
  edit: 'M4 20h4L19 9l-4-4L4 16zM13 7l4 4',
  more: 'M5 12h.01M12 12h.01M19 12h.01',
  eye: 'M2 12s4-7 10-7 10 7 10 7-4 7-10 7-10-7-10-7zM12 9a3 3 0 100 6 3 3 0 000-6',
  hide: 'M4 4l16 16M9.5 5.4A10 10 0 0 1 12 5c6 0 10 7 10 7a17 17 0 0 1-3 3.6M6 7.5A17 17 0 0 0 2 12s4 7 10 7a10 10 0 0 0 4-.8',
  send: 'M4 12l16-8-6 16-3-7z',
  link: 'M9 15l6-6M10 6l2-2a4 4 0 016 6l-2 2M14 18l-2 2a4 4 0 01-6-6l2-2',
  clock: 'M12 7v5l3 2M12 3a9 9 0 100 18 9 9 0 000-18',
  plug: 'M9 3v5M15 3v5M6 8h12v4a6 6 0 01-12 0zM12 18v3',
  out: 'M14 4h5v16h-5M10 8l-4 4 4 4M6 12h9',
  now: 'M4 6h10M4 12h16M4 18h7',
  box: 'M4 8l8-4 8 4v8l-8 4-8-4zM4 8l8 4 8-4M12 12v8',
  copy: 'M8 8h12v12H8zM16 8V4H4v12h4',
  bin: 'M5 7h14M10 4h4M7 7l1 13h8l1-13M10 11v5M14 11v5',
  picture: 'M4 5h16v14H4zM4 16l5-5 4 4 2-2 5 5M15.5 9h.01',
  back: 'M15 5l-7 7 7 7',
  forward: 'M9 5l7 7-7 7',
  chevron: 'M5 9l7 7 7-7',
  down: 'M12 4v15M6 13l6 6 6-6',
  close: 'M6 6l12 12M18 6L6 18',
  check: 'M5 12.5l4.5 4.5L19 7.5',
  outside: 'M8 16L17 7M9 7h8v8',
  comment: 'M4 5h16v11H11l-5 4v-4H4z',
  tap: 'M9 11V4.5a1.5 1.5 0 0 1 3 0V10l5.5 1.2a2 2 0 0 1 1.5 2.3l-.9 4.8a2 2 0 0 1-2 1.7h-4a3 3 0 0 1-2.4-1.2L5.5 14a1.5 1.5 0 0 1 2.3-1.9L9 13',
};
export function icon(name: keyof typeof ICONS) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', `icon icon-${name}`);
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', ICONS[name]);
  svg.append(path);
  return svg;
}

export class Refusal extends Error {
  /** `problem`: what is wrong, in the words of the server */
  constructor(readonly status: number, readonly problem = '') {
    super(`status ${status}`);
  }
}

/** Something is written in another field and would be lost */
export class Unsent extends Error {}

// ---------- dates, sums, words ----------

const dateFormat = (options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat('ru', options);
export const weekFormat = dateFormat({ day: 'numeric', month: 'long', timeZone: 'UTC' });
export const dayFormat = dateFormat({ day: 'numeric', month: 'long', timeZone: 'UTC' });
export const momentFormat = dateFormat({ day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' });
export const dateOnlyFormat = dateFormat({ day: 'numeric', month: 'long' });
export const numberFormat = new Intl.NumberFormat('ru', { maximumFractionDigits: 2 });

export function formatWeek(from: string) {
  const first = new Date(from);
  const last = new Date(first.getTime() + 6 * 24 * 60 * 60 * 1000);
  return weekFormat.formatRange(first, last);
}
export const formatHours = (hours: number) => `${numberFormat.format(Math.round(hours * 100) / 100)}\u00a0ч`;
export const formatMoney = (amount: number) =>
  `${new Intl.NumberFormat('ru', { minimumFractionDigits: amount % 1 ? 2 : 0 }).format(amount)}\u00a0$`;
export const formatBytes = (bytes: number) =>
  bytes < 1_048_576 ? `${Math.max(1, Math.round(bytes / 1024))}\u00a0КБ` : `${numberFormat.format(Math.round(bytes / 104_857.6) / 10)}\u00a0МБ`;

const pluralRules = new Intl.PluralRules('ru');
export const plural = (count: number, one: string, few: string, many: string) =>
  `${count}\u00a0${{ one, few }[pluralRules.select(count) as 'one' | 'few'] ?? many}`;

/** A caption like 2.3 means post 2, frame 3 */
export const SERIES = /^(\d+)\.(\d+)$/;
export const captionOf = ({ caption }: { caption: string }) => caption.replace(SERIES, 'Пост $1, кадр $2');
/** The same way back: people write it in words */
export const captionFrom = (words: string) => words.trim().replace(/^пост\s*(\d+)[\s,.]*кадр\s*(\d+)$/i, '$1.$2');
/** By this the server knows a picture, a file or a link of a record */
export const keyOf = (item: Item) => (item.type === 'image' ? item.id : item.type === 'file' ? item.file : item.url);

export const listFormat = new Intl.ListFormat('ru', { type: 'conjunction' });
