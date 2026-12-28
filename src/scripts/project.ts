// Client project page. The key lives after # in the address, so it never reaches the hosting logs.
// The function is pinned next to its database: it makes several queries per request.
const API = 'https://zytkbostxlepwrhpmgpo.supabase.co/functions/v1/project?forceFunctionRegion=eu-west-2';
/** File addresses live for an hour, renew them a little earlier */
const FRESH_MS = 50 * 60 * 1000;

type Size = [number, number];
interface Picture {
  file: string;
  thumb: string;
  /** full-size file, when the page shows a lighter copy */
  original?: string;
  size: Size;
  name: string;
}
interface ImageItem {
  type: 'image';
  id: string;
  caption: string;
  picture: Picture;
  before?: Picture;
}
interface FileItem {
  type: 'file';
  file: string;
  name: string;
  bytes: number;
}
type Item = ImageItem | FileItem | { type: 'link'; url: string; title: string };
interface Entry {
  day: string | null;
  area: string;
  title: string;
  text: string;
  hours: number;
  note: string;
  items: Item[];
}
interface Material {
  title: string;
  note: string;
  cover?: { file: string; size: Size };
  items: Item[];
}
interface Task {
  title: string;
  text: string;
  area: string;
  status: 'doing' | 'next' | 'waiting' | 'paused';
  due: string;
  need: string;
  hours: number;
}
type State = 'accepted' | 'changes' | null;
interface Decision {
  state: State;
  state_by: string | null;
  state_at: string | null;
}
interface Base<Kind, Content> extends Decision {
  id: string;
  kind: Kind;
  week: string | null;
  person: string;
  content: Content;
  /** when the text on the screen was published; only this version can be accepted */
  version: string | null;
  /** previews only: what the client does not see yet */
  draft?: 'new' | 'changed' | null;
}
type EntryRecord = Base<'entry', Entry> & { week: string };
type MaterialRecord = Base<'material', Material>;
type TaskRecord = Base<'task', Task>;
interface Comment {
  id: string;
  record_id: string;
  item: string | null;
  x: number | null;
  y: number | null;
  author: string;
  body: string;
  created_at: string;
  done_at: string | null;
}
interface Payment {
  status: 'not_ready' | 'ready' | 'paid';
  amount: number | null;
  paid_by: string | null;
  paid_at: string | null;
}
interface Week {
  from: string;
  payment: Payment | null;
}
interface Project {
  project: string;
  preview: boolean;
  weeks: Week[];
  records: (EntryRecord | MaterialRecord | TaskRecord)[];
  comments: Comment[];
  files: Record<string, string>;
}
interface Shot {
  record: EntryRecord;
  item: ImageItem;
  /** renews the number of comments on the tile that opens this picture */
  drawTile: () => void;
}

const root = document.querySelector<HTMLElement>('#project')!;
const viewer = document.querySelector<HTMLDialogElement>('#viewer')!;
const remarks = document.querySelector<HTMLDialogElement>('#remarks')!;
const key = location.hash.slice(1);
let data: Project;

// ---------- small helpers ----------

type Child = Node | string | false | null | undefined;

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<Omit<HTMLElementTagNameMap[K], 'style'>> & { style?: string; [attribute: `aria-${string}`]: string } = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(props)) {
    if (name === 'style' || name.startsWith('aria-')) node.setAttribute(name, String(value));
    else Reflect.set(node, name, value);
  }
  node.append(...children.filter((child): child is Node | string => Boolean(child)));
  return node;
}

const textButton = (label: string, onclick: () => void) =>
  el('button', { type: 'button', className: 'link', onclick }, label);

const ICONS = {
  back: 'M15 5l-7 7 7 7',
  forward: 'M9 5l7 7-7 7',
  chevron: 'M5 9l7 7 7-7',
  close: 'M6 6l12 12M18 6L6 18',
  check: 'M5 12.5l4.5 4.5L19 7.5',
  outside: 'M8 16L17 7M9 7h8v8',
  comment: 'M4 5h16v11H11l-5 4v-4H4z',
};
function icon(name: keyof typeof ICONS) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', `icon icon-${name}`);
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', ICONS[name]);
  svg.append(path);
  return svg;
}

class Refusal extends Error {
  constructor(readonly status: number) {
    super(`status ${status}`);
  }
}

async function ask<T>(action: string, input: object = {}): Promise<T> {
  // A plain string goes as text/plain, so the browser does not send a permission request first
  const response = await fetch(API, { method: 'POST', body: JSON.stringify({ action, key, ...input }) });
  if (!response.ok) throw new Refusal(response.status);
  return response.json();
}

function explain(error: unknown, special: Record<number, string> = {}) {
  const status = error instanceof Refusal ? error.status : 0;
  if (special[status]) return special[status];
  if (status === 403) return 'Это просмотр черновика. Комментарии и отметки работают по ссылке клиента';
  if (status === 429) return 'Слишком много комментариев подряд. Подождите минуту и отправьте ещё раз';
  return 'Не отправилось. Проверьте интернет и попробуйте ещё раз';
}

const dateFormat = (options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat('ru', options);
const weekFormat = dateFormat({ day: 'numeric', month: 'long', timeZone: 'UTC' });
const dayFormat = dateFormat({ day: 'numeric', month: 'long', timeZone: 'UTC' });
const weekdayFormat = dateFormat({ weekday: 'long', timeZone: 'UTC' });
const momentFormat = dateFormat({ day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' });
const dateOnlyFormat = dateFormat({ day: 'numeric', month: 'long' });
const numberFormat = new Intl.NumberFormat('ru', { maximumFractionDigits: 2 });

function formatWeek(from: string) {
  const first = new Date(from);
  const last = new Date(first.getTime() + 6 * 24 * 60 * 60 * 1000);
  return weekFormat.formatRange(first, last);
}
const formatHours = (hours: number) => `${numberFormat.format(Math.round(hours * 100) / 100)}\u00a0ч`;
const formatMoney = (amount: number) =>
  `${new Intl.NumberFormat('ru', { minimumFractionDigits: amount % 1 ? 2 : 0 }).format(amount)}\u00a0$`;
const formatBytes = (bytes: number) =>
  bytes < 1_048_576 ? `${Math.max(1, Math.round(bytes / 1024))}\u00a0КБ` : `${numberFormat.format(Math.round(bytes / 104_857.6) / 10)}\u00a0МБ`;

const pluralRules = new Intl.PluralRules('ru');
const plural = (count: number, one: string, few: string, many: string) =>
  `${count}\u00a0${{ one, few }[pluralRules.select(count) as 'one' | 'few'] ?? many}`;

/** A caption like 2.3 means post 2, frame 3 */
const SERIES = /^(\d+)\.(\d+)$/;
const captionOf = ({ caption }: ImageItem) => caption.replace(SERIES, 'Пост $1, кадр $2');

const isEntry = (record: Project['records'][number]): record is EntryRecord => record.kind === 'entry';
const entriesOf = (week: string) => data.records.filter(isEntry).filter((record) => record.week === week);
const hoursIn = (week: string) => entriesOf(week).reduce((sum, { content }) => sum + content.hours, 0);
const openComments = (record?: string) =>
  data.comments.filter((comment) => !comment.done_at && (!record || comment.record_id === record));

// The name is kept only in this browser, so it is typed once
const rememberedName = () => {
  try {
    return localStorage.getItem('report-name') ?? '';
  } catch {
    return '';
  }
};
const rememberName = (name: string) => {
  try {
    localStorage.setItem('report-name', name);
  } catch {
    // private mode: the name is simply typed again
  }
};

// ---------- files ----------

const addresses = new Map<string | null, { at: number; files: Promise<Record<string, string>> }>();

/** Addresses of a week's files, or of the materials when week is null */
function filesOf(week: string | null, maxAge = FRESH_MS) {
  const known = addresses.get(week);
  if (known && Date.now() - known.at < maxAge) return known.files;
  const files = ask<{ files: Record<string, string> }>('files', week ? { week } : {}).then((answer) => answer.files);
  files.catch(() => addresses.delete(week));
  addresses.set(week, { at: Date.now(), files });
  return files;
}

function image(week: string | null, file: string, [width, height]: Size, alt: string, lazy = true) {
  const node = el('img', { width, height, alt, loading: lazy ? 'lazy' : 'eager', decoding: 'async', draggable: false });
  const show = async (maxAge?: number) => {
    const files = await filesOf(week, maxAge).catch(() => null);
    if (files?.[file]) node.src = files[file];
    else if (!files && failed++ < 5) setTimeout(show, 2000 * failed, maxAge);
  };
  let failed = 0;
  let retried = 0;
  node.addEventListener('error', () => {
    // The address has expired while the page was open
    if (retried++ < 2) show(30_000);
  });
  show();
  return node;
}

function downloadButton(week: string | null, file: string, name: string, label: string, className = 'link') {
  const download = async () => {
    try {
      const address = new URL((await filesOf(week))[file]!);
      address.searchParams.set('download', name);
      el('a', { href: address.href }).click();
    } catch {
      button.textContent = 'Не скачалось. Ещё раз';
    }
  };
  const button = el('button', { type: 'button', className, onclick: download }, label);
  button.setAttribute('aria-label', `Скачать ${name}`);
  return button;
}

function itemRows(week: string | null, items: Item[]) {
  return items.flatMap((item) => {
    if (item.type === 'link' && item.url.startsWith('https://')) {
      return [el('p', {}, el('a', { href: item.url, target: '_blank', rel: 'noopener noreferrer' }, item.title))];
    }
    return item.type === 'file'
      ? [el('p', { className: 'file' }, downloadButton(week, item.file, item.name, item.name), el('span', { className: 'quiet' }, formatBytes(item.bytes)))]
      : [];
  });
}

// ---------- comments ----------

function commentView(comment: Comment, index?: number, note?: string) {
  return el(
    'li',
    { className: comment.done_at ? 'comment done' : 'comment', tabIndex: -1 },
    index !== undefined && el('span', { className: 'mark', 'aria-hidden': 'true' }, String(index + 1)),
    el(
      'div',
      {},
      el(
        'p',
        { className: 'quiet' },
        `${comment.author}, ${momentFormat.format(new Date(comment.created_at))}`,
        comment.done_at && el('span', { className: 'tag' }, 'сделано'),
      ),
      note && el('p', { className: 'quiet' }, note),
      el('p', { className: 'body' }, comment.body),
    ),
  );
}

/** A small form that always asks for a name; the action throws to show a problem */
function signedForm(options: {
  label: string;
  note?: string;
  withText?: boolean;
  submit: (author: string, body: string) => Promise<void>;
  problems?: Record<number, string>;
  onCancel: () => void;
}) {
  const author = el('input', { name: 'name', required: true, maxLength: 60, autocomplete: 'name', value: rememberedName() });
  const body = el('textarea', { name: 'comment', required: true, maxLength: 2000, rows: 4 });
  const send = el('button', { type: 'submit', className: 'button strong' }, options.label);
  const problem = el('p', { className: 'problem', role: 'alert' });
  const form = el(
    'form',
    { className: 'form', noValidate: true },
    options.note && el('p', {}, options.note),
    el('label', {}, 'Имя', author),
    options.withText && el('label', {}, 'Комментарий', body),
    el('div', { className: 'actions' }, send, el('button', { type: 'button', className: 'button plain', onclick: options.onCancel }, 'Отменить')),
    problem,
  );
  body.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) form.requestSubmit();
  });
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (send.disabled) return;
    const name = author.value.trim();
    if (!name || (options.withText && !body.value.trim())) {
      problem.textContent = options.withText ? 'Напишите имя и комментарий' : 'Напишите имя';
      (name ? body : author).focus();
      return;
    }
    send.disabled = true;
    send.textContent = 'Отправляю…';
    problem.textContent = '';
    try {
      await options.submit(name, body.value);
      rememberName(name);
      body.value = '';
    } catch (error) {
      problem.textContent = explain(error, options.problems);
    } finally {
      send.disabled = false;
      send.textContent = options.label;
    }
  });
  return {
    form,
    focus: () => (author.value && options.withText ? body : author).focus(),
    isDirty: () => Boolean(body.value.trim()),
  };
}

async function sendComment(record: EntryRecord | MaterialRecord, author: string, body: string, extra: object | null = null) {
  const { comment, ...state } = await ask<{ comment: Comment } & Decision>('comment', { record: record.id, author, body, ...extra });
  data.comments.push(comment);
  Object.assign(record, state);
  redraw(record.id);
  return comment;
}

/** Parts of the page that show comments and states register here and are redrawn after a change */
const drawers = new Map<string, () => void>();
let drawMap = () => {};
function redraw(record: string) {
  drawers.get(record)?.();
  drawMap();
}

// ---------- viewer ----------

const at = (x: number, y: number) => `left:${x}%;top:${y}%`;
const commentsOn = ({ record, item }: Shot) =>
  data.comments.filter((comment) => comment.record_id === record.id && comment.item === item.id);

const UNSENT = 'Комментарий не отправлен. Уйти без него?';

function lockScroll() {
  document.documentElement.classList.toggle('locked', viewer.open || remarks.open);
}

/** Asks before an unsent comment is lost */
let mayLeaveViewer = () => true;
let isLeaving = false;
// The phone's Back button closes the picture, not the page
function leaveViewer() {
  if (isLeaving || !mayLeaveViewer()) return;
  isLeaving = true;
  history.back();
}

function openViewer(shots: Shot[], start: number, startBefore = false) {
  let index = start;
  let dirty = () => false;
  const mayLeave = () => !dirty() || confirm(UNSENT);
  mayLeaveViewer = mayLeave;
  isLeaving = false;

  function show(before = false, fresh?: Comment) {
    const shot = shots[index]!;
    const { record, item } = shot;
    const comments = commentsOn(shot);
    let draft: { x: number; y: number } | null = null;
    dirty = () => false;

    const shown = before && item.before ? item.before : item.picture;
    const draftMark = el('span', { className: 'mark draft', hidden: true }, String(comments.length + 1));
    const hint = el('p', { className: 'quiet' }, before
      ? 'Это старая версия. Комментарий можно оставить на картинке «после»'
      : 'Нажмите на место на картинке, чтобы оставить комментарий');

    const items = comments.map((comment, order) => commentView(comment, order));
    const marks = comments.map((comment, order) =>
      el('button', {
        type: 'button',
        className: comment.done_at ? 'mark done' : 'mark',
        style: at(comment.x!, comment.y!),
        'aria-label': `Комментарий ${order + 1}`,
        onclick: () => {
          items[order]!.scrollIntoView({ block: 'nearest' });
          items[order]!.focus();
        },
      }, String(order + 1)),
    );
    items.forEach((node, order) => {
      const light = (on: boolean) => () => marks[order]!.classList.toggle('lit', on);
      node.addEventListener('pointerenter', light(true));
      node.addEventListener('pointerleave', light(false));
      node.addEventListener('focus', light(true));
      node.addEventListener('blur', light(false));
    });

    const surface = el('button', {
      type: 'button',
      className: 'surface',
      'aria-label': before ? 'Показать картинку «после»' : 'Поставить метку. Стрелки двигают её',
    }, image(record.week, shown.file, shown.size, captionOf(item), false));

    const { form, focus, isDirty } = signedForm({
      label: 'Отправить',
      withText: true,
      submit: async (author, body) => {
        const comment = await sendComment(record, author, body, draft && { item: item.id, ...draft });
        shot.drawTile();
        show(false, comment);
      },
      onCancel: () => show(),
    });
    form.hidden = true;

    const place = (x: number, y: number) => {
      const limit = (value: number) => Math.round(Math.min(100, Math.max(0, value)) * 100) / 100;
      draft = { x: limit(x), y: limit(y) };
      draftMark.setAttribute('style', at(draft.x, draft.y));
      draftMark.hidden = false;
      form.hidden = false;
      hint.hidden = true;
      dirty = isDirty;
    };
    surface.addEventListener('click', (event) => {
      if (before) return show();
      // detail is 0 when the button is pressed from the keyboard
      if (event.detail === 0) {
        if (draft) focus();
        else place(50, 50);
        return;
      }
      const box = surface.getBoundingClientRect();
      place(((event.clientX - box.left) / box.width) * 100, ((event.clientY - box.top) / box.height) * 100);
      focus();
    });
    surface.addEventListener('keydown', (event) => {
      const step = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[event.key];
      if (!step || !draft) return;
      event.preventDefault();
      event.stopPropagation();
      place(draft.x + step[0]!, draft.y + step[1]!);
    });

    const version = (label: string, value: boolean) =>
      el('button', {
        type: 'button',
        'aria-pressed': String(before === value),
        onclick: () => {
          if (before !== value && mayLeave()) show(value);
        },
      }, label);
    const arrow = (label: string, sign: 'back' | 'forward', step: number) =>
      el('button', { type: 'button', className: 'square', disabled: !shots[index + step], onclick: () => go(step), 'aria-label': label }, icon(sign));

    viewer.replaceChildren(
      el(
        'header',
        {},
        el('p', {}, `${index + 1} из ${shots.length}`),
        item.before && el('div', { className: 'versions' }, version('До', true), version('После', false)),
        el(
          'div',
          { className: 'actions' },
          arrow('Предыдущая картинка', 'back', -1),
          arrow('Следующая картинка', 'forward', 1),
          el('button', { type: 'button', className: 'square', onclick: () => leaveViewer(), 'aria-label': 'Закрыть' }, icon('close')),
        ),
      ),
      el(
        'div',
        { className: 'stage' },
        el('div', { className: 'frame', style: `--w:${shown.size[0]};--h:${shown.size[1]}` }, surface, ...(before ? [] : [...marks, draftMark])),
      ),
      el(
        'aside',
        {},
        el('div', {}, el('p', { className: 'title' }, record.content.title), item.caption && el('p', { className: 'quiet' }, captionOf(item))),
        el('p', {}, downloadButton(record.week, shown.original ?? shown.file, shown.name, 'Скачать', 'button')),
        items.length > 0 && el('ol', { className: 'comments' }, ...items),
        hint,
        form,
      ),
    );
    // The pressed button is gone, and without focus inside the dialog the arrow keys stop working
    viewer.focus();
    if (fresh) items[comments.findIndex(({ id }) => id === fresh.id)]?.focus();

    // The small copy is already here and holds the place, the neighbours open at once
    filesOf(record.week).then((files) => {
      if (files[shown.thumb]) surface.style.backgroundImage = `url("${files[shown.thumb]}")`;
      for (const near of [shots[index + 1], shots[index - 1]]) {
        const address = near && files[near.item.picture.file];
        if (address) new Image().src = address;
      }
    }, () => {});
  }

  function go(step: number) {
    if (!shots[index + step] || !mayLeave()) return;
    index += step;
    show();
  }

  viewer.onkeydown = (event) => {
    if (isTyping(event)) return;
    if (event.key === 'ArrowLeft') go(-1);
    if (event.key === 'ArrowRight') go(1);
  };
  viewer.oncancel = (event) => {
    event.preventDefault();
    leaveViewer();
  };
  viewer.showModal();
  lockScroll();
  history.pushState({ viewer: true }, '');
  show(startBefore);
}

const isTyping = ({ target }: Event) =>
  target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement;

addEventListener('popstate', () => {
  if (!viewer.open) return;
  if (!isLeaving && !mayLeaveViewer()) {
    history.pushState({ viewer: true }, '');
    return;
  }
  viewer.close();
});
viewer.addEventListener('close', () => {
  viewer.replaceChildren();
  lockScroll();
  // A browser may close the dialog by itself on a second Esc
  if (history.state?.viewer) history.back();
});

// ---------- one piece of work ----------

/** More pictures than this stay behind the last tile and open in the viewer */
const TILES = 4;
const TILES_ON_PHONE = 3;
/** A picture may lose this much of itself to fill its place; otherwise it is shown whole */
const MAX_CROP = 0.3;

const isWhole = ([width, height]: Size, place: number) => {
  const ratio = width / height / place;
  return 1 - Math.min(ratio, 1 / ratio) > MAX_CROP;
};

function galleryView(record: EntryRecord, shots: Shot[]) {
  const pictures = record.content.items.filter((item) => item.type === 'image');
  if (!pictures.length) return null;
  const isSeries = pictures.every((item) => SERIES.test(item.caption));
  const first = shots.length;

  /** One tile may stand for several pictures: it opens the first of them and counts comments on all */
  const tile = (own: ImageItem[], options: { caption?: string; more?: number }) => {
    const [item] = own;
    const index = first + pictures.indexOf(item!);
    const badge = el('span', { className: 'badge' });
    const picture = (shown: Picture, label?: string) =>
      el(
        'span',
        { className: isWhole(shown.size, isSeries ? 4 / 5 : 4 / 3) ? 'half whole' : 'half' },
        image(record.week, shown.thumb, shown.size, ''),
        label && el('span', { className: 'side' }, label),
      );
    const button = el(
      'button',
      { type: 'button', className: 'tile', onclick: () => openViewer(shots, index) },
      item!.before && picture(item!.before, 'до'),
      picture(item!.picture, item!.before && 'после'),
      Boolean(options.more) && el('span', { className: 'more' }, `+${options.more}`),
      badge,
    );
    const drawTile = () => {
      const count = data.comments.filter((comment) => comment.record_id === record.id && own.some(({ id }) => id === comment.item)).length;
      badge.hidden = !count;
      badge.replaceChildren(icon('comment'), String(count));
      const name = options.more ? `ещё ${plural(options.more, 'картинка', 'картинки', 'картинок')}` : options.caption || 'картинка';
      button.setAttribute('aria-label', `Открыть: ${name}${count ? `, комментариев: ${count}` : ''}`);
    };
    for (const one of own) shots[first + pictures.indexOf(one)] = { record, item: one, drawTile };
    drawTile();
    return el('figure', {}, button, !options.more && options.caption && el('figcaption', {}, options.caption));
  };

  // Frames of one post stand behind its cover, as they do on Instagram
  if (isSeries) {
    const posts = Map.groupBy(pictures, (item) => item.caption.split('.')[0]!);
    return el(
      'div',
      { className: 'gallery series' },
      ...[...posts].map(([post, frames]) =>
        tile(frames, { caption: frames.length > 1 ? `Пост ${post}, ${plural(frames.length, 'кадр', 'кадра', 'кадров')}` : `Пост ${post}` })),
    );
  }
  // On a phone a pair takes the whole width, so it counts as a row
  const limit = pictures.some((item) => item.before) && matchMedia('(width <= 600px)').matches ? TILES_ON_PHONE : TILES;
  const isLong = pictures.length > limit;
  const shown = isLong ? pictures.slice(0, limit - 1) : pictures;
  const rest = pictures.slice(shown.length);
  return el(
    'div',
    { className: 'gallery' },
    ...shown.map((item) => tile([item], { caption: item.caption })),
    isLong && tile(rest, { more: rest.length }),
  );
}

const draftTag = (record: { draft?: 'new' | 'changed' | null }) =>
  // When nothing is published yet, a mark on every piece says nothing
  record.draft && data.records.some((one) => one.draft !== 'new') &&
  el('span', { className: 'tag' }, record.draft === 'new' ? 'черновик' : 'правка в черновике');

/** Comments and the client's decision under a piece of work or a material */
function talkView(record: EntryRecord | MaterialRecord, isSettled = false) {
  const node = el('div', { className: 'talk' });
  const draw = () => {
    const isWork = record.kind === 'entry';
    const items = new Set(record.content.items.flatMap((item) => (item.type === 'image' ? item.id : [])));
    const own = data.comments.filter((comment) => comment.record_id === record.id && !(comment.item && items.has(comment.item)));
    const left = openComments(record.id).length;
    const actions = el('div', { className: 'actions' });
    const slot = el('div', { 'aria-live': 'polite' });

    const openForm = (options: Omit<Parameters<typeof signedForm>[0], 'onCancel'>) => {
      const { form, focus } = signedForm({ ...options, onCancel: draw });
      actions.hidden = true;
      slot.replaceChildren(form);
      focus();
    };
    const comment = () => openForm({ label: 'Отправить', withText: true, submit: async (author, body) => void (await sendComment(record, author, body)) });
    const requestChanges = () =>
      openForm({
        label: 'Отправить правки',
        withText: true,
        submit: async (author, body) => void (await sendComment(record, author, body, { changes: true })),
      });
    const accept = () => {
      if (left) {
        slot.replaceChildren(el('p', { className: 'problem' }, `Принять можно, когда закрыты все комментарии. Осталось: ${left}`));
        return;
      }
      openForm({
        label: 'Принять работу',
        submit: async (author) => {
          Object.assign(record, await ask<Decision>('accept', { record: record.id, version: record.version, author }));
          redraw(record.id);
        },
        problems: { 409: 'Работу обновили или появился новый комментарий. Обновите страницу' },
      });
    };

    const isDecided = isWork && record.state !== null;
    const who = [record.state_by, record.state_at && dateOnlyFormat.format(new Date(record.state_at))].filter(Boolean).join(', ');
    const canDecide = isWork && (!isSettled || isDecided);
    actions.append(
      ...[
        isDecided && (record.state === 'accepted'
          ? el('span', { className: 'done' }, icon('check'), `Принято${who && `, ${who}`}`)
          : el('span', { className: 'tag' }, 'Есть правки')),
        canDecide && record.state !== 'accepted' && el('button', { type: 'button', className: 'button', onclick: accept }, 'Принять'),
        canDecide && record.state === null && el('button', { type: 'button', className: 'button', onclick: requestChanges }, 'Есть правки'),
        el('button', { type: 'button', className: 'button plain', onclick: comment }, icon('comment'), 'Комментарий'),
      ].filter((one) => one !== false),
    );
    node.replaceChildren(
      ...(own.length
        ? [el('ol', { className: 'comments' }, ...own.map((one) => commentView(one, undefined, one.item ? 'К картинке, которой здесь больше нет' : undefined)))]
        : []),
      actions,
      slot,
    );
  };
  drawers.set(record.id, draw);
  draw();
  return node;
}

function entryView(record: EntryRecord, shots: Shot[], isPaid: boolean) {
  const { day, title, text, hours, note, items } = record.content;
  return el(
    'article',
    { className: 'work', id: `record-${record.id}` },
    el('h5', {}, title, draftTag(record)),
    el('p', { className: 'hours' }, hours > 0 ? formatHours(hours) : note),
    text && el('p', { className: 'text' }, text),
    el('p', { className: 'quiet' }, [record.person, day ? dayFormat.format(new Date(day)) : 'за неделю', hours > 0 && note].filter(Boolean).join(', ')),
    ...itemRows(record.week, items),
    galleryView(record, shots),
    talkView(record, isPaid),
  );
}

// ---------- areas of work ----------

const COLOURS = 5;
/** Colours follow the order in which areas first appeared, so a new week never repaints the old ones */
let coloured: string[] = [];
/** The areas that took most time come first everywhere */
let areas: string[] = [];
function listAreas() {
  const dated = data.records.filter(isEntry).toSorted((a, b) => (a.content.day ?? a.week).localeCompare(b.content.day ?? b.week));
  const tasks = data.records.filter((record) => record.kind === 'task');
  coloured = [...new Set([...dated, ...tasks].map((record) => record.content.area))];
  const total = (area: string) => dated.reduce((sum, { content }) => sum + (content.area === area ? content.hours : 0), 0);
  areas = coloured.toSorted((a, b) => total(b) - total(a));
}
const areaClass = (area: string) => {
  const index = coloured.indexOf(area);
  return `area-${index >= 0 && index < COLOURS ? index + 1 : 'other'}`;
};
const areaLabel = (area: string, ...rest: Child[]) => el('span', { className: `area ${areaClass(area)}` }, area, ...rest);

/** Areas of these works with their hours, always in the same order */
function hoursByArea(records: EntryRecord[]) {
  const groups = Map.groupBy(records, (record) => record.content.area);
  return areas.flatMap((area) => {
    const own = groups.get(area);
    return own ? [{ area, records: own, hours: own.reduce((sum, { content }) => sum + content.hours, 0) }] : [];
  });
}

// ---------- money ----------

const PAYMENT_LABELS = { not_ready: 'Не готово к оплате', ready: 'Готово к оплате', paid: 'Оплачено' };

/** Everything that shows money is redrawn together: the list on top, the row of the week */
const moneyDrawers: (() => void)[] = [];
function moneyView(draw: (node: HTMLElement) => void, className: string, tag: 'div' | 'span' = 'div') {
  const node = el(tag, { className });
  const redrawMoney = () => draw(node);
  moneyDrawers.push(redrawMoney);
  redrawMoney();
  return node;
}

/** The button that marks a week as paid; asks for a name in its own place */
function payButton(week: Week, className = 'button') {
  const slot = el('div', { className: 'pay' });
  const { payment } = week;
  if (!payment) return slot;
  const draw = () => slot.replaceChildren(el('button', { type: 'button', className, onclick: confirmPaid }, 'Оплатил'));
  const confirmPaid = () => {
    const { form, focus } = signedForm({
      label: 'Да, оплачено',
      note: `Подтвердите, что отправили ${formatMoney(payment.amount!)}`,
      submit: async (author) => {
        const answer = await ask<{ payment: Payment }>('paid', { week: week.from, author, amount: payment.amount });
        week.payment = answer.payment;
        for (const redrawMoney of moneyDrawers) redrawMoney();
      },
      problems: { 409: 'Сумма или статус изменились. Обновите страницу' },
      onCancel: draw,
    });
    slot.replaceChildren(form);
    focus();
  };
  draw();
  return slot;
}
const isPayable = (week: Week) => week.payment?.status === 'ready' && week.payment.amount !== null;

// ---------- now: what we wait for, what is in work ----------

function asksView(tasks: TaskRecord[]) {
  return moneyView((node) => {
    const payable = data.weeks.filter(isPayable);
    const count = payable.length + tasks.length;
    node.classList.toggle('empty', !count);
    node.replaceChildren(
      el('h2', {}, count ? 'Нужно от вас' : 'Сейчас от вас ничего не нужно'),
      count > 0 && el(
        'ul',
        {},
        ...payable.map((week) =>
          el(
            'li',
            {},
            el('p', { className: 'ask' }, `Оплатить ${formatMoney(week.payment!.amount!)}`),
            el('p', {}, `Неделя ${formatWeek(week.from)}, ${formatHours(hoursIn(week.from))}`),
            payButton(week, 'button strong'),
          )),
        ...tasks.map((record) => {
          const { title, text, need, status } = record.content;
          return el(
            'li',
            {},
            el('p', { className: 'ask' }, need || title, draftTag(record)),
            need && el('p', {}, title),
            // Details matter where nothing moves without an answer; elsewhere they only make the list longer
            status === 'waiting' && text && el('p', { className: 'quiet' }, text),
          );
        }),
      ) || '',
    );
  }, 'asks');
}

const TASK_GROUPS = [['doing', 'Сейчас в работе'], ['next', 'Дальше'], ['paused', 'На паузе']] as const;

function tasksView(tasks: TaskRecord[]) {
  return TASK_GROUPS.flatMap(([status, label]) => {
    const own = tasks.filter((record) => record.content.status === status);
    if (!own.length) return [];
    return [
      el(
        'div',
        { className: 'tasks' },
        el('h2', {}, label),
        el('ul', {}, ...own.map((record) => {
          const { title, text, area, due, hours } = record.content;
          return el(
            'li',
            {},
            el('p', { className: 'title' }, title, draftTag(record)),
            text && el('p', { className: 'text' }, text),
            el('p', { className: 'quiet' }, area && areaLabel(area), [hours > 0 && `около ${formatHours(hours)}`, due].filter(Boolean).join(', ')),
          );
        })),
      ),
    ];
  });
}

// ---------- done: weeks ----------

/** A week is a row with a bar: its length is the time, its colours are the areas. The row opens the works */
function weekView(week: Week, longest: number, isOnly: boolean) {
  const records = entriesOf(week.from);
  const total = hoursIn(week.from);
  const groups = hoursByArea(records);
  const id = `week-${week.from}`;
  const body = el('div', { className: 'week-body', id, hidden: true });

  const bar = el(
    'span',
    { className: 'bar', 'aria-hidden': 'true', style: `--share:${longest ? total / longest : 0}` },
    ...groups.filter(({ hours }) => hours > 0).map(({ area, hours }) =>
      el('span', { className: areaClass(area), style: `flex-grow:${hours}`, title: `${area}, ${formatHours(hours)}` })),
  );
  const row = el(
    'button',
    { type: 'button', className: 'week-row', 'aria-expanded': 'false', 'aria-controls': id },
    el('span', { className: 'period' }, formatWeek(week.from)),
    el('span', { className: 'total' }, formatHours(total)),
    bar,
    week.payment && moneyView((node) => {
      const { status, amount } = week.payment!;
      node.replaceChildren(
        el('span', { className: 'amount' }, amount === null ? '' : formatMoney(amount)),
        el('span', { className: { paid: 'done', ready: 'tag yours', not_ready: 'quiet' }[status] }, status === 'paid' && icon('check'), PAYMENT_LABELS[status]),
      );
    }, 'money', 'span'),
    icon('chevron'),
  );

  const open = () => {
    if (!body.childElementCount) {
      const shots: Shot[] = [];
      body.append(
        ...groups.toSorted((a, b) => b.hours - a.hours).map(({ area, records: own, hours }) =>
          el(
            'section',
            { className: 'group' },
            el('h4', {}, areaLabel(area), hours > 0 && el('span', { className: 'quiet' }, formatHours(hours))),
            el(
              'div',
              {},
              ...own
                .toSorted((a, b) => (b.content.day ?? '').localeCompare(a.content.day ?? ''))
                .map((record) => entryView(record, shots, week.payment?.status === 'paid')),
            ),
          )),
      );
      if (week.payment) {
        body.append(moneyView((node) => {
          const { status, paid_by, paid_at } = week.payment!;
          const who = [paid_by, paid_at && dateOnlyFormat.format(new Date(paid_at))].filter(Boolean).join(', ');
          node.replaceChildren(...[
            isPayable(week) && el('p', {}, `К оплате ${formatMoney(week.payment!.amount!)}`),
            isPayable(week) && payButton(week, 'button strong'),
            status === 'paid' && who && el('p', { className: 'quiet' }, `Оплату отметил ${who}`),
          ].filter((one) => typeof one === 'object'));
          node.hidden = !node.childElementCount;
        }, 'week-pay'));
      }
    }
    body.hidden = false;
    row.setAttribute('aria-expanded', 'true');
  };
  row.onclick = () => {
    if (body.hidden) open();
    else {
      // The week stays on the page, so an unsent comment in it is not lost
      body.hidden = true;
      row.setAttribute('aria-expanded', 'false');
    }
  };

  return { open, node: el('li', { className: 'week' }, el('h3', {}, isOnly ? '' : row), body) };
}

// ---------- materials ----------

function materialView(record: MaterialRecord) {
  const { title, note, cover, items } = record.content;
  const [first] = items;
  const link = items.length === 1 && first?.type === 'link' && first.url.startsWith('https://') ? first : null;
  const file = items.length === 1 && first?.type === 'file' ? first : null;
  const outside = { target: '_blank', rel: 'noopener noreferrer' };
  const picture = cover && image(null, cover.file, cover.size, '');
  const coverClass = cover && isWhole(cover.size, 1.9) ? 'cover whole' : 'cover';
  return el(
    'article',
    { className: 'material', id: `record-${record.id}` },
    picture && (link
      ? el('a', { className: coverClass, href: link.url, tabIndex: -1, 'aria-hidden': 'true', ...outside }, picture)
      : el('div', { className: coverClass }, picture)),
    el('h3', {}, title, draftTag(record)),
    note && el('p', { className: 'quiet' }, note),
    ...(link || file ? [] : itemRows(null, items)),
    el(
      'div',
      { className: 'take' },
      link && el('a', { className: 'button', href: link.url, 'aria-label': `Открыть: ${title}`, ...outside }, link.title || 'Открыть', icon('outside')),
      file && downloadButton(null, file.file, file.name, `Скачать, ${formatBytes(file.bytes)}`, 'button'),
      talkView(record),
    ),
  );
}

// ---------- the page ----------

function openRemarks(go: (record: EntryRecord | MaterialRecord) => void) {
  const close = () => {
    remarks.close();
    lockScroll();
  };
  const rows = openComments().flatMap((comment) => {
    const record = data.records.find((one) => one.id === comment.record_id);
    if (!record || record.kind === 'task') return [];
    const button = el(
      'button',
      {
        type: 'button',
        onclick: () => {
          close();
          go(record);
        },
      },
      el('span', { className: 'title' }, record.content.title),
      el('span', { className: 'body' }, comment.body),
      el('span', { className: 'quiet' }, `${comment.author}, ${momentFormat.format(new Date(comment.created_at))}`),
    );
    return [el('li', {}, button)];
  });
  remarks.replaceChildren(
    el('header', {}, el('h2', {}, 'Открытые комментарии'), el('button', { type: 'button', className: 'square', onclick: close, 'aria-label': 'Закрыть' }, icon('close'))),
    rows.length ? el('ol', {}, ...rows) : el('p', { className: 'quiet' }, 'Открытых комментариев нет'),
  );
  remarks.onclose = lockScroll;
  remarks.showModal();
  lockScroll();
}

function draw() {
  const { weeks } = data;
  listAreas();
  const materials = data.records.filter((record) => record.kind === 'material');
  const tasks = data.records.filter((record) => record.kind === 'task');
  const works = data.records.filter(isEntry);
  // Whatever stands still without the client goes to the client, whatever its status
  const isWaiting = ({ content }: TaskRecord) => content.status === 'waiting' || (content.status !== 'paused' && Boolean(content.need));

  const parts: { title: string; node: HTMLElement }[] = [];
  const part = (title: string, className: string, ...children: Child[]) =>
    parts.push({ title, node: el('section', { className: `part ${className}`, tabIndex: -1, 'aria-label': title }, ...children) });

  // A link to one week has neither tasks nor money, and "nothing is needed" would not be true there
  const isFullPage = weeks.some((week) => week.payment) || tasks.length > 0 || materials.length > 0;
  if (isFullPage) {
    part('Сейчас', 'now', asksView(tasks.filter(isWaiting)), el('div', {}, ...tasksView(tasks.filter((task) => !isWaiting(task)))));
  }

  const longest = Math.max(...weeks.map(({ from }) => hoursIn(from)));
  const rows = weeks.map((week) => weekView(week, longest, weeks.length === 1 && !isFullPage));
  if (weeks.length) {
    const groups = hoursByArea(works);
    const total = works.reduce((sum, { content }) => sum + content.hours, 0);
    part(
      'Сделано',
      'made',
      el(
        'div',
        { className: 'part-head' },
        el('h2', {}, 'Сделано'),
        el('p', { className: 'lead' }, weeks.length > 1
          ? `${formatHours(total)} за ${plural(weeks.length, 'неделю', 'недели', 'недель')}`
          : `${formatWeek(weeks[0]!.from)}, ${formatHours(total)}`),
      ),
      weeks.length > 1 && el(
        'ul',
        { className: 'legend' },
        ...groups.map(({ area, hours }) => el('li', {}, areaLabel(area), el('span', { className: 'quiet' }, formatHours(hours)))),
      ),
      el('ol', { className: 'weeks' }, ...rows.map(({ node }) => node)),
    );
    rows[0]!.open();
  }
  if (materials.length) {
    part('Материалы', 'files', el('div', { className: 'part-head' }, el('h2', {}, 'Материалы')), el('div', { className: 'materials' }, ...materials.map(materialView)));
  }

  const jump = (node: HTMLElement) => {
    node.scrollIntoView({ block: 'start' });
    node.focus({ preventScroll: true });
  };
  const go = (record: EntryRecord | MaterialRecord) => {
    if (record.week) rows[weeks.findIndex(({ from }) => from === record.week)]?.open();
    document.getElementById(`record-${record.id}`)?.scrollIntoView({ block: 'center' });
  };

  // One line that says what was done lately and leads to it
  const [latest] = weeks;
  const made = parts.find(({ title }) => title === 'Сделано')?.node;
  const lead = latest && made && parts.length > 1 && el(
    'p',
    { className: 'lead' },
    'Последняя неделя, ',
    textButton(formatWeek(latest.from), () => jump(made)),
    `: ${plural(entriesOf(latest.from).length, 'работа', 'работы', 'работ')}, ${formatHours(hoursIn(latest.from))}`,
  );

  const map = el('nav', { 'aria-label': 'Разделы' });
  let seen = parts[0]?.title;
  drawMap = () => {
    const count = openComments().length;
    map.replaceChildren(
      ...(parts.length > 1
        ? [el('ul', {}, ...parts.map(({ title, node }) =>
          el('li', {}, el('button', { type: 'button', onclick: () => jump(node), 'aria-current': String(title === seen) }, title))))]
        : []),
      ...(count
        ? [el('button', { type: 'button', className: 'count', onclick: () => openRemarks(go), 'aria-label': `Открытые комментарии: ${count}` }, icon('comment'), String(count))]
        : []),
    );
    map.hidden = !map.childElementCount;
  };

  root.replaceChildren(
    ...[
      data.preview && el('p', { className: 'preview' }, 'Просмотр черновика'),
      map,
      el('header', { className: 'top' }, el('h1', {}, data.project), lead),
      el('main', {}, ...(parts.length ? parts.map(({ node }) => node) : [el('p', { className: 'quiet' }, 'Здесь появятся работы')])),
    ].filter((one) => typeof one === 'object'),
  );
  drawMap();

  // The map shows where the reader is: the last part whose top has passed the upper third of the screen
  const observer = new IntersectionObserver(() => {
    const line = innerHeight * 0.31;
    const { title } = parts.findLast(({ node }) => node.getBoundingClientRect().top <= line) ?? parts[0]!;
    if (title === seen) return;
    seen = title;
    drawMap();
  }, { rootMargin: '-30% 0px -69% 0px' });
  for (const { node } of parts) observer.observe(node);

  addEventListener('scroll', () => map.classList.toggle('stuck', scrollY > 0 && map.getBoundingClientRect().top <= 0), { passive: true });
}

async function start() {
  try {
    if (!key) throw new Refusal(404);
    data = await ask<Project>('open');
    const files = Promise.resolve(data.files);
    addresses.set(null, { at: Date.now(), files });
    if (data.weeks[0]) addresses.set(data.weeks[0].from, { at: Date.now(), files });
    draw();
  } catch (error) {
    const isRefused = error instanceof Refusal && error.status === 404;
    if (!(error instanceof Refusal)) console.error(error);
    root.replaceChildren(
      el('p', { className: 'notice' }, isRefused ? 'Ссылка не открывается. Проверьте, что она скопирована целиком' : 'Не удалось загрузить страницу'),
      ...(isRefused ? [] : [el('p', { className: 'notice' }, textButton('Загрузить ещё раз', () => location.reload()))]),
    );
  } finally {
    root.removeAttribute('aria-busy');
  }
}

addEventListener('hashchange', () => location.reload());
start();
