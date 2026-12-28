// Project page. A client opens it by a link with a key, the team signs in with Google.
// The key lives after # in the address, so it never reaches the hosting logs; the same goes for the project's name.
// The function is pinned next to its database: it makes several queries per request.
const API = `${import.meta.env.PUBLIC_SUPABASE_URL ?? 'https://zytkbostxlepwrhpmgpo.supabase.co'}/functions/v1/project?forceFunctionRegion=eu-west-2`;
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
  /** the part of its week this work took, 0 to 1 */
  share: number;
  /** the time itself is given to the team only */
  hours?: number;
  note?: string;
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
  status: 'doing' | 'next' | 'waiting' | 'paused' | 'done';
  due: string;
  need: string;
  source?: string;
  /** ready answers, sent with one press */
  answers?: string[];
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
  /** previews and the team only: what the client does not see yet */
  draft?: 'new' | 'changed' | null;
  /** the team only: whether this person may change it */
  mine?: boolean;
  /** the team only: the version on the screen, an agent may have changed it meanwhile */
  stamp?: string;
}
type EntryRecord = Base<'entry', Entry> & { week: string };
type MaterialRecord = Base<'material', Material>;
type TaskRecord = Base<'task', Task>;
type AnyRecord = EntryRecord | MaterialRecord | TaskRecord;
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
  /** written by the team, not by the client */
  team: boolean;
}
/** What one person of the team did in a week; no sum when the time was changed after the payment */
interface Part {
  name: string;
  hours: number;
  amount: number | null;
}
interface Payment {
  status: 'not_ready' | 'ready' | 'paid';
  /** the client gets the sum only while there is something to pay */
  amount: number | null;
  hours: number | null;
  /** the team only */
  parts?: Part[];
  paid_by: string | null;
  paid_at: string | null;
}
interface Week {
  from: string;
  payment: Payment | null;
}
interface Project {
  project: string;
  client: string;
  team: string[];
  preview: boolean;
  /** opened by the team */
  manage: boolean;
  /** the team only: who has opened it, and whether they answer for payments and links */
  me?: string;
  owner?: boolean;
  weeks: Week[];
  records: AnyRecord[];
  comments: Comment[];
  files: Record<string, string>;
}
interface Shot {
  record: EntryRecord | MaterialRecord;
  item: ImageItem;
  /** renews the number of comments on the tile that opens this picture */
  drawTile?: () => void;
}

const root = document.querySelector<HTMLElement>('#project')!;
const viewer = document.querySelector<HTMLDialogElement>('#viewer')!;
const remarks = document.querySelector<HTMLDialogElement>('#remarks')!;
/** What stands after # : a key or the name of a project */
function readPlace() {
  // On the way back from Google the part after # is written by Supabase Auth
  if (/[?&](error|code)=/.test(location.search)) return '';
  const place = location.hash.slice(1);
  try {
    return decodeURIComponent(place);
  } catch {
    return place;
  }
}
const place = readPlace();
/** A key is longer than any name of a project, also when it was copied without its end */
const key = place.length > 40 ? place : null;
/** Opened without a key: the sign-in, the person's projects and which of them is on the screen */
let account: typeof import('./account') | null = null;
let projects: { slug: string; name: string }[] = [];
let project = '';
let data: Project;

// ---------- small helpers ----------

type Child = Node | string | false | null | undefined;
const present = (...children: Child[]) => children.filter((child): child is Node | string => Boolean(child));

function el<K extends keyof HTMLElementTagNameMap>(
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

const textButton = (label: string, onclick: () => void) =>
  el('button', { type: 'button', className: 'link', onclick }, label);

const ICONS = {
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

/** Something is written in another field and would be lost */
class Unsent extends Error {}

const CLIENT_ACTIONS = ['comment', 'accept', 'paid'];

async function ask<T>(action: string, input: object = {}): Promise<T> {
  // A look at the page as the client: its buttons are shown, but nothing is written
  if (data?.preview && CLIENT_ACTIONS.includes(action)) throw new Refusal(403);
  const token = account && await account.token();
  if (account && !token) throw new Refusal(401);
  // A plain string goes as text/plain, so the browser does not send a permission request first
  const response = await fetch(API, { method: 'POST', body: JSON.stringify({ action, ...(token ? { token, project } : { key }), ...input }) });
  if (!response.ok) throw new Refusal(response.status);
  return response.json();
}

function explain(error: unknown, special: Record<number, string> = {}) {
  if (error instanceof Unsent) return 'Сначала отправьте или отмените то, что написано в другом поле';
  const status = error instanceof Refusal ? error.status : 0;
  if (special[status]) return special[status];
  if (status === 401) return 'Вход закончился. Обновите страницу и войдите снова';
  if (status === 403 && data.manage) return 'Это может только автор работы или владелец проекта';
  if (status === 403) return 'Это просмотр. Ответы и отметки работают по ссылке клиента';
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
const openComments = (record?: string) =>
  data.comments.filter((comment) => !comment.done_at && (!record || comment.record_id === record));
const signOf = (person: string | null, at: string | null) =>
  [person, at && dateOnlyFormat.format(new Date(at))].filter(Boolean).join(', ');
const listFormat = new Intl.ListFormat('ru', { type: 'conjunction' });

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

const OUTSIDE = { target: '_blank', rel: 'noopener noreferrer' };

function itemRows(week: string | null, items: Item[]) {
  return items.flatMap((item) => {
    if (item.type === 'link' && item.url.startsWith('https://')) {
      return [el('p', { className: 'file' }, el('a', { href: item.url, ...OUTSIDE }, item.title, icon('outside')))];
    }
    return item.type === 'file'
      ? [el('p', { className: 'file' }, downloadButton(week, item.file, item.name, item.name), el('span', { className: 'quiet' }, formatBytes(item.bytes)))]
      : [];
  });
}

// ---------- comments ----------

/** The team closes comments right where they are read; `after` renews what the page itself does not redraw */
function commentView(comment: Comment, options: { index?: number; note?: string; after?: () => void } = {}) {
  const { index, note, after } = options;
  const isClosed = Boolean(comment.done_at) && !comment.team;
  return el(
    'li',
    { className: isClosed ? 'comment done' : 'comment', tabIndex: -1 },
    index !== undefined && el('span', { className: 'mark', 'aria-hidden': 'true' }, String(index + 1)),
    el(
      'div',
      {},
      el(
        'p',
        { className: 'quiet' },
        `${comment.author}, ${momentFormat.format(new Date(comment.created_at))}`,
        isClosed && el('span', { className: 'tag' }, 'сделано'),
      ),
      note && el('p', { className: 'quiet' }, note),
      el('p', { className: 'body' }, comment.body),
      data.manage && !comment.team && actionButton(isClosed ? 'Вернуть в работу' : 'Отметить сделанным', async () => {
        await manage('done', { comment: comment.id, done: !isClosed });
        after?.();
      }, 'link'),
    ),
  );
}

/** A button that does one thing at once and says when it has not worked */
function actionButton(label: string, run: () => Promise<void>, className = 'button') {
  const button = el('button', { type: 'button', className }, label);
  const problem = el('p', { className: 'problem', role: 'alert' });
  button.onclick = async () => {
    button.disabled = true;
    problem.textContent = '';
    try {
      await run();
    } catch (error) {
      problem.textContent = explain(error, { 409: 'Уже изменилось. Обновите страницу' });
    } finally {
      button.disabled = false;
    }
  };
  return el('span', { className: 'action' }, button, problem);
}

/** A small form for the client's words. The name is optional: the link itself already says who writes */
function signedForm(options: {
  label: string;
  note?: string;
  withText?: boolean;
  submit: (author: string, body: string) => Promise<void>;
  problems?: Record<number, string>;
  onCancel: () => void;
}) {
  const author = el('input', { name: 'name', maxLength: 60, autocomplete: 'name', value: rememberedName() });
  const body = el('textarea', { name: 'comment', required: true, maxLength: 2000, rows: 4 });
  const send = el('button', { type: 'submit', className: 'button strong' }, options.label);
  const problem = el('p', { className: 'problem', role: 'alert' });
  const form = el(
    'form',
    { className: 'form', noValidate: true },
    options.note && el('p', {}, options.note),
    options.withText && el('label', {}, 'Комментарий', body),
    !data.manage && el('label', {}, 'Имя, можно не указывать', author),
    el('div', { className: 'actions' }, send, el('button', { type: 'button', className: 'button plain', onclick: options.onCancel }, 'Отменить')),
    problem,
  );
  body.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) form.requestSubmit();
  });
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (send.disabled) return;
    if (options.withText && !body.value.trim()) {
      problem.textContent = 'Напишите комментарий';
      body.focus();
      return;
    }
    send.disabled = true;
    send.textContent = 'Отправляю…';
    problem.textContent = '';
    const name = author.value.trim();
    try {
      await options.submit(name, body.value);
      if (!data.manage) rememberName(name);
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
    focus: () => (options.withText ? body : send).focus(),
    isDirty: () => Boolean(body.value.trim()),
  };
}

async function sendComment(record: AnyRecord, author: string, body: string, extra: object | null = null) {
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

/** A pair opens with both pictures side by side; a press on one of them opens it alone */
type Look = 'pair' | 'before' | 'after';

function openViewer(shots: Shot[], start: number) {
  let index = start;
  let dirty = () => false;
  const mayLeave = () => !dirty() || confirm(UNSENT);
  mayLeaveViewer = mayLeave;
  isLeaving = false;

  function frame(record: Shot['record'], picture: Picture, inside: HTMLElement, ...marks: HTMLElement[]) {
    // The small copy is already here and holds the place while the large one loads
    filesOf(record.week).then((files) => {
      if (files[picture.thumb]) inside.style.backgroundImage = `url("${files[picture.thumb]}")`;
    }, () => {});
    return el('div', { className: 'frame', style: `--w:${picture.size[0]};--h:${picture.size[1]}` }, inside, ...marks);
  }

  function show(look: Look = shots[index]!.item.before ? 'pair' : 'after', fresh?: Comment) {
    const shot = shots[index]!;
    const { record, item } = shot;
    const comments = commentsOn(shot);
    const large = (picture: Picture) => image(record.week, picture.file, picture.size, captionOf(item), false);
    let draft: { x: number; y: number } | null = null;
    dirty = () => false;

    const items = comments.map((comment, order) =>
      commentView(comment, { index: order, after: () => show(look) }));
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

    const stage = el('div', { className: 'stage' });
    const talk: Child[] = [];
    const turnTo = (next: Look) => {
      if (look !== next && mayLeave()) show(next);
    };

    if (look === 'pair') {
      const half = (label: string, picture: Picture, next: Look, ...own: HTMLElement[]) =>
        el(
          'figure',
          {},
          el('figcaption', {}, label),
          frame(record, picture, el('button', { type: 'button', className: 'surface open', 'aria-label': `Открыть крупно: ${label.toLowerCase()}`, onclick: () => show(next) }, large(picture)), ...own),
        );
      stage.classList.add('pair');
      stage.append(half('До', item.before!, 'before'), half('После', item.picture, 'after', ...marks));
      talk.push(
        el('p', { className: 'quiet' }, 'Нажмите на картинку, чтобы открыть её крупно'),
        el('button', { type: 'button', className: 'button strong', onclick: () => show('after') }, icon('comment'), 'Оставить комментарий'),
      );
    } else if (look === 'before') {
      stage.append(frame(record, item.before!, el('div', { className: 'surface still' }, large(item.before!))));
      talk.push(el('p', { className: 'quiet' }, 'Это прежняя версия. Комментарий можно оставить на картинке «После»'));
    } else {
      const hint = el('p', { className: 'hint' }, icon('tap'), 'Нажмите на место на картинке, чтобы оставить комментарий');
      const draftMark = el('span', { className: 'mark draft', hidden: true }, String(comments.length + 1));
      const surface = el('button', {
        type: 'button',
        className: 'surface',
        'aria-label': 'Поставить метку. Стрелки двигают её',
      }, large(item.picture));
      const { form, focus, isDirty } = signedForm({
        label: 'Отправить',
        withText: true,
        submit: async (author, body) => {
          const comment = await sendComment(record, author, body, draft && { item: item.id, ...draft });
          shot.drawTile?.();
          show('after', comment);
        },
        onCancel: () => show('after'),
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
      stage.append(hint, frame(record, item.picture, surface, ...marks, draftMark));
      talk.push(form);
    }

    const version = (label: string, value: Look) =>
      el('button', { type: 'button', 'aria-pressed': String(look === value), onclick: () => turnTo(value) }, label);
    const arrow = (label: string, sign: 'back' | 'forward', step: number) =>
      el('button', { type: 'button', className: 'square', disabled: !shots[index + step], onclick: () => go(step), 'aria-label': label }, icon(sign));
    const shown = look === 'before' ? item.before! : item.picture;
    const full = el('a', { className: 'button', ...OUTSIDE }, 'Полный размер', icon('outside'));
    filesOf(record.week).then((files) => {
      full.href = files[shown.original ?? shown.file] ?? '';
      // The neighbours open at once
      for (const near of [shots[index + 1], shots[index - 1]]) {
        const address = near && files[near.item.picture.file];
        if (address) new Image().src = address;
      }
    }, () => {});

    viewer.replaceChildren(
      el(
        'header',
        {},
        el('p', {}, `${index + 1} из ${shots.length}`),
        el(
          'div',
          { className: 'actions' },
          arrow('Предыдущая картинка', 'back', -1),
          arrow('Следующая картинка', 'forward', 1),
          el('button', { type: 'button', className: 'square', onclick: () => leaveViewer(), 'aria-label': 'Закрыть' }, icon('close')),
        ),
      ),
      stage,
      ...(item.before ? [el('div', { className: 'versions' }, version('Рядом', 'pair'), version('До', 'before'), version('После', 'after'))] : []),
      el(
        'aside',
        {},
        el('div', {}, el('p', { className: 'title' }, record.content.title), item.caption && el('p', { className: 'quiet' }, captionOf(item))),
        items.length > 0 && el('ol', { className: 'comments' }, ...items),
        ...talk,
        look !== 'pair' && el('div', { className: 'actions' }, full, downloadButton(record.week, shown.original ?? shown.file, shown.name, 'Скачать', 'button')),
      ),
    );
    // The pressed button is gone, and without focus inside the dialog the arrow keys stop working
    viewer.focus();
    if (fresh) items[comments.findIndex(({ id }) => id === fresh.id)]?.focus();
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
  show();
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

/** A picture may lose this much of itself to fill its place; otherwise it is shown whole */
const MAX_CROP = 0.3;

const isWhole = ([width, height]: Size, place: number) => {
  const ratio = width / height / place;
  return 1 - Math.min(ratio, 1 / ratio) > MAX_CROP;
};

/** Every picture of the work is on the page: a hidden one looks like work that was not handed over */
function galleryView(record: EntryRecord, shots: Shot[]) {
  const pictures = record.content.items.filter((item) => item.type === 'image');
  if (!pictures.length) return null;
  const isSeries = pictures.every((item) => SERIES.test(item.caption));

  const tile = (item: ImageItem) => {
    const index = shots.length;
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
      item.before && picture(item.before, 'до'),
      picture(item.picture, item.before && 'после'),
      badge,
    );
    const drawTile = () => {
      const count = commentsOn({ record, item }).length;
      badge.hidden = !count;
      badge.replaceChildren(icon('comment'), String(count));
      button.setAttribute('aria-label', `Открыть: ${captionOf(item) || 'картинка'}${count ? `, комментариев: ${count}` : ''}`);
    };
    shots.push({ record, item, drawTile });
    drawTile();
    return el('figure', {}, button, !isSeries && item.caption && el('figcaption', {}, item.caption));
  };

  if (!isSeries) return el('div', { className: 'gallery' }, ...pictures.map(tile));
  const posts = Map.groupBy(pictures, (item) => item.caption.split('.')[0]!);
  return el(
    'div',
    { className: 'posts' },
    ...[...posts].map(([post, frames]) =>
      el('section', {}, el('h6', {}, `Пост ${post}`), el('div', { className: 'gallery frames' }, ...frames.map(tile)))),
  );
}

const draftTag = (record: AnyRecord) =>
  // The team has buttons for this, and when nothing is published yet a mark on every piece says nothing
  !data.manage && record.draft && data.records.some((one) => one.draft !== 'new') &&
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
    const accept = async () => {
      if (left) {
        slot.replaceChildren(el('p', { className: 'problem' }, `Принять можно, когда закрыты все комментарии. Осталось: ${left}`));
        return;
      }
      try {
        Object.assign(record, await ask<Decision>('accept', { record: record.id, version: record.version, author: rememberedName() }));
        redraw(record.id);
      } catch (error) {
        slot.replaceChildren(el('p', { className: 'problem' }, explain(error, { 409: 'Работу обновили или появился новый комментарий. Обновите страницу' })));
      }
    };

    const isDecided = isWork && record.state !== null;
    const who = signOf(record.state_by, record.state_at);
    // Only the client accepts the work, the team sees the answer
    const canDecide = isWork && !data.manage && (!isSettled || isDecided);
    actions.append(
      ...present(
        isDecided && (record.state === 'accepted'
          ? el('span', { className: 'done' }, icon('check'), `Принято${who && `, ${who}`}`)
          : el('span', { className: 'tag' }, 'Есть правки')),
        canDecide && record.state !== 'accepted' && el('button', { type: 'button', className: 'button', onclick: accept }, 'Принять'),
        canDecide && record.state === null && el('button', { type: 'button', className: 'button', onclick: requestChanges }, 'Есть правки'),
        el('button', { type: 'button', className: 'button plain', onclick: comment }, icon('comment'), data.manage && own.length ? 'Ответить' : 'Комментарий'),
      ),
    );
    node.replaceChildren(
      ...(own.length
        ? [el('ol', { className: 'comments' }, ...own.map((one) => commentView(one, one.item ? { note: 'К картинке, которой здесь больше нет' } : {})))]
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
    hours !== undefined && el('p', { className: 'hours' }, hours > 0 ? formatHours(hours) : note),
    text && el('p', { className: 'text' }, text),
    el('p', { className: 'quiet' }, [record.person, day ? dayFormat.format(new Date(day)) : 'за неделю'].join(', ')),
    ...itemRows(record.week, items),
    galleryView(record, shots),
    talkView(record, isPaid),
    data.manage && controlsView(record),
  );
}

// ---------- what only the team sees ----------

/** Some text is typed and not sent; redrawing the page would lose it */
const hasUnsent = (except?: HTMLElement) =>
  [...document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('textarea, .controls input')].some((field) =>
    field.value.trim() !== field.defaultValue.trim() && field.checkVisibility() && !except?.contains(field));

/** The answer to a change is the whole fresh page, so the screen always shows what is stored */
async function manage(action: string, input: object, own?: HTMLElement) {
  if (hasUnsent(own)) throw new Unsent();
  data = await ask<Project>(action, input);
  draw();
}

/** The function takes a limited number of records at a time */
async function publish(records: AnyRecord[], own?: HTMLElement) {
  // The sum of a paid week stays as it was paid
  const paid = data.weeks.filter(({ from, payment }) =>
    payment?.status === 'paid' && records.some(({ week }) => week === from) && entriesOf(from).some(({ draft }) => draft !== 'new'));
  const names = listFormat.format(paid.map(({ from }) => formatWeek(from)));
  if (paid.length && !confirm(`Уже оплачено: ${names}. Если в этих работах менялись часы, сумма не пересчитается. Показать клиенту?`)) return;
  for (let from = 0; from < records.length; from += 300) {
    const part = records.slice(from, from + 300);
    await manage('publish', { records: part.map(({ id }) => id), stamps: part.map(({ stamp }) => stamp) }, own);
  }
}

const STATUSES = { doing: 'В работе', next: 'Дальше', waiting: 'Ждём клиента', paused: 'На паузе', done: 'Закрыта' };

function editForm(record: AnyRecord, onCancel: () => void) {
  const line = (name: string, label: string, value: string, limit: number, rows = 1) =>
    el('label', {}, label, rows > 1
      ? el('textarea', { name, rows, maxLength: limit, defaultValue: value })
      : el('input', { name, maxLength: limit, defaultValue: value }));
  const { kind, content } = record;
  const status = el('select', { name: 'status' }, ...Object.entries(STATUSES).map(([value, label]) =>
    el('option', { value, selected: kind === 'task' && content.status === value }, label)));
  const fields = {
    entry: () => {
      const { title, text, area, hours = 0 } = content as Entry;
      return [
        line('title', 'Название', title, 200),
        line('text', 'Что сделано', text, 3000, 4),
        line('area', 'Направление', area, 60),
        el('label', {}, 'Часы', el('input', { name: 'hours', inputMode: 'decimal', defaultValue: numberFormat.format(hours) })),
      ];
    },
    material: () => {
      const { title, note } = content as Material;
      return [line('title', 'Название', title, 100), line('note', 'Подпись', note, 200)];
    },
    task: () => {
      const { title, text, need, due } = content as Task;
      return [
        line('title', 'Название', title, 200),
        line('text', 'Подробности', text, 1000, 4),
        el('label', {}, 'Статус', status),
        line('need', `Что нужно от ${data.client}`, need, 300),
        line('due', 'Срок', due, 100),
      ];
    },
  }[kind]();

  const problem = el('p', { className: 'problem', role: 'alert' });
  const send = el('button', { type: 'submit', className: 'button strong' }, 'Сохранить');
  const form = el(
    'form',
    { className: 'form', noValidate: true },
    ...fields,
    el('div', { className: 'actions' }, send, el('button', { type: 'button', className: 'button plain', onclick: onCancel }, 'Отменить')),
    problem,
  );
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (send.disabled) return;
    const { hours, ...rest } = Object.fromEntries(new FormData(form)) as Record<string, string>;
    const time = hours === undefined ? undefined : Number(hours.trim().replace(',', '.') || 0);
    send.disabled = true;
    problem.textContent = '';
    try {
      await manage('save', { record: record.id, stamp: record.stamp, fields: { ...rest, ...(time !== undefined && { hours: time }) } }, form);
    } catch (error) {
      problem.textContent = explain(error, {
        400: 'Проверьте: название не пустое, часы числом от 0 до 100',
        409: 'Пока вы писали, запись изменили. Скопируйте свой текст и обновите страницу',
      });
      send.disabled = false;
    }
  });
  return form;
}

/** A closed task is of no use to the client, who has never seen it */
const isClosed = (record: AnyRecord) => record.kind === 'task' && record.content.status === 'done';

/** Whether the client sees this record, and the buttons to change it */
function controlsView(record: AnyRecord) {
  const node = el('div', { className: 'controls' });
  const draw = () => {
    const { draft } = record;
    const isSeen = draft !== 'new';
    const canShow = draft && (isSeen || !isClosed(record));
    const remove = async () => {
      if (confirm(`Удалить «${record.content.title}»? Вернуть можно в истории 30 дней`)) await manage('remove', { record: record.id });
    };
    node.replaceChildren(
      el('span', { className: isSeen ? 'seen' : 'unseen' }, { new: 'Клиент не видит', changed: 'Клиент видит прежний вариант', seen: 'Клиент видит' }[draft ?? 'seen']),
      ...present(...(!record.mine ? [] : [
        canShow && actionButton(draft === 'new' ? 'Показать' : 'Показать новый', () => publish([record]), 'link'),
        isSeen && actionButton('Скрыть', () => manage('hide', { record: record.id }), 'link'),
        el('button', { type: 'button', className: 'link', onclick: edit }, 'Изменить'),
        !isSeen && actionButton('Удалить', remove, 'link'),
      ])),
    );
  };
  const edit = () => {
    const form = editForm(record, draw);
    node.replaceChildren(form);
    form.querySelector('input')?.focus();
  };
  draw();
  return node;
}

/** The team's block under a week: show it to the client, say it can be paid */
function weekControls(week: Week, records: EntryRecord[]) {
  const { payment } = week;
  const waiting = records.filter((record) => record.draft && record.mine);
  const sumOf = (amount: number | null, hours: number | null) =>
    [amount !== null && formatMoney(amount), hours !== null && formatHours(hours)].filter(Boolean).join(', ');
  const setPayment = (status: 'ready' | 'not_ready') => () => manage('pay', { week: week.from, status, shown: payment?.status });
  const takeBack = async () => {
    if (confirm('Снять отметку «Оплачено»? Клиент снова увидит неделю к оплате')) await setPayment('ready')();
  };
  return el(
    'div',
    { className: 'week-pay' },
    payment && payment.amount !== null && el('p', {}, sumOf(payment.amount, payment.hours)),
    ...(payment?.parts && payment.parts.length > 1 ? payment.parts : []).map(({ name, amount, hours }) =>
      el('p', { className: 'quiet' }, `${name}: ${sumOf(amount, hours)}`)),
    waiting.length > 0 && actionButton(`${data.owner ? 'Показать неделю клиенту' : 'Показать мои работы клиенту'} (${waiting.length})`, () => publish(waiting), 'button strong'),
    data.owner && payment?.status === 'not_ready' && actionButton('Готово к оплате', setPayment('ready')),
    data.owner && payment?.status === 'ready' && actionButton('Ещё не готово к оплате', setPayment('not_ready')),
    payment?.status === 'paid' && el('p', { className: 'quiet' }, `Оплату отметил ${signOf(payment.paid_by, payment.paid_at)}`),
    data.owner && payment?.status === 'paid' && actionButton('Снять отметку', takeBack, 'link'),
  );
}

/** Which look is on the screen: the team can see the page as the client will */
async function look(as?: 'client') {
  if (hasUnsent()) throw new Unsent();
  data = await ask<Project>('open', as && { as });
  draw();
}

function openLinks() {
  const body = el('div', { 'aria-live': 'polite' }, el('p', { className: 'quiet' }, 'Загружаю…'));
  const draw = async (input: object = {}) => {
    const { links, key: fresh } = await ask<{ links: { id: string; week: string | null; created_at: string }[]; key?: string }>('links', input);
    const address = fresh && `${location.origin}${location.pathname}#${fresh}`;
    const copy = el('button', { type: 'button', className: 'button strong' }, 'Скопировать');
    copy.onclick = async () => {
      await navigator.clipboard.writeText(address!);
      copy.textContent = 'Скопировано';
    };
    const disable = (id: string) => async () => {
      if (confirm('Отключить ссылку? По ней больше ничего не откроется')) await draw({ disable: id });
    };
    body.replaceChildren(
      ...present(
        address && el(
          'div',
          { className: 'fresh' },
          el('p', {}, 'Новая ссылка. Сохраните её сейчас, второй раз она не показывается'),
          el('input', { value: address, readOnly: true, 'aria-label': 'Ссылка для клиента', onfocus: ({ target }) => (target as HTMLInputElement).select() }),
          copy,
        ),
        links.length > 0 && el('ul', {}, ...links.map(({ id, week, created_at }) =>
          el(
            'li',
            { className: 'row' },
            el('span', {}, `${week ? `Неделя ${formatWeek(week)}` : 'Весь проект'}, создана ${dateOnlyFormat.format(new Date(created_at))}`),
            actionButton('Отключить', disable(id), 'link'),
          ))),
        !links.length && el('p', {}, 'Ссылки для клиента ещё нет'),
        !address && actionButton('Создать ссылку', () => draw({ create: true }), 'button strong'),
      ),
    );
  };
  openPanel('Ссылка для клиента', el('p', { className: 'quiet' }, 'По ней открывается только то, что вы показали клиенту. Управления там нет'), body);
  draw().catch((error) => body.replaceChildren(el('p', { className: 'problem' }, explain(error))));
}

/** Agents of this person: the address they connect to and which are connected now */
function openAgents() {
  const address = `${account!.SUPABASE}/functions/v1/mcp`;
  const copy = el('button', { type: 'button', className: 'button strong' }, 'Скопировать адрес');
  copy.onclick = async () => {
    await navigator.clipboard.writeText(address);
    copy.textContent = 'Скопировано';
  };
  const body = el('div', { 'aria-live': 'polite' }, el('p', { className: 'quiet' }, 'Загружаю…'));
  const load = async () => {
    const agents = await account!.agents();
    const disconnect = (id: string, name: string) => async () => {
      if (!confirm(`Отключить «${name}»? Он сразу потеряет доступ`)) return;
      await account!.disconnect(id);
      await load();
    };
    body.replaceChildren(
      agents.length
        ? el('ul', {}, ...agents.map(({ client: { id, name }, granted_at }) =>
          el(
            'li',
            { className: 'row' },
            el('span', {}, `${name}, подключён ${dateOnlyFormat.format(new Date(granted_at))}`),
            actionButton('Отключить', disconnect(id, name), 'link'),
          )))
        : el('p', {}, 'Агентов пока нет'),
    );
  };
  openPanel(
    'Мои агенты',
    el('p', { className: 'quiet' }, 'Агент работает от вашего имени: читает проекты и пишет черновики. Клиенту он показывает только то, что вы подтвердили'),
    el(
      'div',
      { className: 'fresh' },
      el('p', {}, 'Чтобы подключить агента, добавьте этот адрес в Claude или Codex как новое подключение MCP. Потом откроется вход через Google'),
      el('input', { value: address, readOnly: true, 'aria-label': 'Адрес для агента', onfocus: ({ target }) => (target as HTMLInputElement).select() }),
      copy,
    ),
    body,
  );
  load().catch((error) => body.replaceChildren(el('p', { className: 'problem' }, explain(error))));
}

interface Step {
  id: number;
  action: string;
  /** the name of the agent, when it was not done by hand */
  via: string | null;
  detail: string | null;
  at: string;
  /** null for the script on the owner's computer */
  person: string | null;
  title: string | null;
  restorable: boolean;
}
const STEPS: Record<string, string> = {
  create: 'Добавлено', save: 'Изменено', publish: 'Показано клиенту', hide: 'Скрыто от клиента', remove: 'Удалено',
  restore: 'Возвращено', done: 'Комментарий закрыт', undone: 'Комментарий снова открыт', pay: 'Оплата',
  reply: 'Ответ на комментарий', allow: 'Человек ответил агенту', link: 'Создана ссылка для клиента', unlink: 'Отключена ссылка для клиента',
};
const TITLES_IN_SIGHT = 3;

/** Who changed what in the last 30 days; the replaced version can be brought back as a draft */
function openHistory() {
  const body = el('div', { 'aria-live': 'polite' }, el('p', { className: 'quiet' }, 'Загружаю…'));
  const aboutOf = (steps: Step[]) => {
    const [{ action, title, detail }] = steps as [Step];
    if (action === 'pay' && detail) {
      const [week, status] = detail.split(' ') as [string, 'ready' | 'not_ready'];
      return `неделя ${formatWeek(week)}, ${PAYMENT_LABELS[status].toLowerCase()}`;
    }
    if (action === 'allow') return `«${detail}»`;
    if (!title) return '';
    return steps.length > TITLES_IN_SIGHT ? plural(steps.length, 'запись', 'записи', 'записей') : steps.map((step) => `«${step.title}»`).join(', ');
  };
  const load = async () => {
    const { steps } = await ask<{ steps: Step[] }>('history');
    // What was done with one press goes in one line
    const groups = [...Map.groupBy(steps, ({ action, at }) => `${action} ${at}`).values()];
    const rows = groups.map((group) => {
      const [{ action, at, person, via }] = group as [Step];
      const about = aboutOf(group);
      const own = ['save', 'publish', 'remove'].includes(action) ? group.filter(({ restorable }) => restorable) : [];
      const word = action === 'remove' ? 'Вернуть' : 'Вернуть прежний вариант';
      const restore = ({ id }: Step) => async () => {
        await manage('restore', { step: id });
        remarks.close();
      };
      return el(
        'li',
        {},
        el('p', {}, el('b', {}, STEPS[action] ?? action), about && `: ${about}`),
        el('p', { className: 'quiet' }, [person ?? 'С компьютера Артёма', momentFormat.format(new Date(at)), via && `через ${via}`].filter(Boolean).join(', ')),
        group.length === 1
          ? own[0] && actionButton(word, restore(own[0]), 'link')
          : own.length > 0 && el(
            'details',
            {},
            el('summary', {}, word),
            ...own.map((step) => el('p', {}, actionButton(`«${step.title}»`, restore(step), 'link'))),
          ),
      );
    });
    body.replaceChildren(rows.length ? el('ul', { className: 'history' }, ...rows) : el('p', {}, 'Изменений пока нет'));
  };
  openPanel('История', el('p', { className: 'quiet' }, 'За последние 30 дней. Возвращённое сначала станет черновиком'), body);
  load().catch((error) => body.replaceChildren(el('p', { className: 'problem' }, explain(error))));
}

async function leave() {
  if (hasUnsent()) throw new Unsent();
  await account!.signOut();
  location.assign(location.pathname);
}

function topBar() {
  if (data.preview) {
    return el(
      'div',
      { className: 'preview' },
      el('p', {}, isTeam ? 'Так клиент увидит страницу, когда всё показано' : 'Просмотр черновика'),
      isTeam && actionButton('Вернуться к управлению', () => look()),
    );
  }
  if (!data.manage) return null;
  const meant = data.records.filter((record) => record.draft !== 'new' || !isClosed(record));
  const waiting = meant.filter((record) => record.draft && record.mine);
  const seen = meant.filter((record) => record.draft !== 'new').length;
  const total = meant.length;
  const showAll = async () => {
    if (confirm(`Показать клиенту ${data.owner ? 'всё' : 'всё ваше'}: ${plural(waiting.length, 'запись', 'записи', 'записей')}? Он увидит их сразу`)) await publish(waiting);
  };
  return el(
    'div',
    { className: 'preview' },
    el('p', {}, el('b', {}, account ? `${data.me}. ` : 'Управление. '), !seen ? 'Клиент пока ничего не видит' : meant.some((record) => record.draft) ? `Клиент видит ${seen} из ${total}` : 'Клиент видит всё'),
    waiting.length > 0 && actionButton(`${data.owner ? 'Показать всё клиенту' : 'Показать моё клиенту'} (${waiting.length})`, showAll),
    actionButton('Посмотреть как клиент', () => look('client')),
    el('button', { type: 'button', className: 'button', onclick: openHistory }, 'История'),
    data.owner && el('button', { type: 'button', className: 'button', onclick: openLinks }, 'Ссылка для клиента'),
    projects.length > 1 && el('button', { type: 'button', className: 'button', onclick: () => location.assign(location.pathname) }, 'Мои проекты'),
    account && el('button', { type: 'button', className: 'button', onclick: openAgents }, 'Мои агенты'),
    account && actionButton('Выйти', leave),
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
  const total = (area: string) => dated.reduce((sum, { content }) => sum + (content.area === area ? content.share : 0), 0);
  areas = coloured.toSorted((a, b) => total(b) - total(a));
}
const areaClass = (area: string) => {
  const index = coloured.indexOf(area);
  return `area-${index >= 0 && index < COLOURS ? index + 1 : 'other'}`;
};
const areaLabel = (area: string) => el('span', { className: `area ${areaClass(area)}` }, area);

/** These works by area, always in the same order */
function byArea(records: EntryRecord[]) {
  const groups = Map.groupBy(records, (record) => record.content.area);
  return areas.flatMap((area) => {
    const own = groups.get(area);
    return own ? [{ area, records: own, share: own.reduce((sum, { content }) => sum + content.share, 0) }] : [];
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

/** The button that marks a week as paid; asks once more in its own place */
function payButton(week: Week) {
  const slot = el('div', { className: 'pay' });
  const { payment } = week;
  if (!payment) return slot;
  const draw = () => slot.replaceChildren(el('button', { type: 'button', className: 'button strong', onclick: confirmPaid }, 'Оплатил'));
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
const isPayable = (week: Week) => week.payment?.status === 'ready' && Boolean(week.payment.amount);

// ---------- now: what we wait for, what is in work ----------

/** The client's answers to a request and the field for one more */
function answerView(record: TaskRecord, canAnswer: boolean) {
  const node = el('div', { className: 'answer' });
  const draw = (isWriting = false) => {
    const own = data.comments.filter((comment) => comment.record_id === record.id);
    const hasAnswer = own.some((comment) => !comment.team && !comment.done_at);
    const body = el('textarea', { rows: 1, maxLength: 2000, placeholder: 'Напишите ответ', 'aria-label': `Ответ: ${record.content.need || record.content.title}` });
    const author = el('input', { name: 'name', maxLength: 60, autocomplete: 'name', value: rememberedName() });
    const problem = el('p', { className: 'problem', role: 'alert' });
    const buttons: HTMLButtonElement[] = [];
    const send = async (text: string) => {
      if (!text.trim()) {
        body.focus();
        return;
      }
      for (const button of buttons) button.disabled = true;
      problem.textContent = '';
      try {
        const name = author.value.trim();
        await sendComment(record, name, text);
        if (!data.manage) rememberName(name);
      } catch (error) {
        problem.textContent = explain(error);
        for (const button of buttons) button.disabled = false;
      }
    };
    const button = (label: string, className: string, onclick: () => void) => {
      const one = el('button', { type: 'button', className, onclick }, label);
      buttons.push(one);
      return one;
    };
    const { answers = [] } = record.content;
    const isOpen = canAnswer && (isWriting || (!hasAnswer && !data.manage));
    const form = isOpen && el(
      'div',
      { className: 'answer-form' },
      !data.manage && answers.length > 0 && el('div', { className: 'actions' }, ...answers.map((answer) => button(answer, 'button', () => send(answer)))),
      body,
      // The name is asked for only when somebody writes
      !data.manage && el('label', {}, 'Имя, можно не указывать', author),
      el('div', { className: 'actions' }, button('Отправить ответ', 'button strong', () => send(body.value))),
      problem,
    );
    node.replaceChildren(
      ...present(
        own.length > 0 && el('ol', { className: 'comments' }, ...own.map((comment) => commentView(comment))),
        hasAnswer && !data.manage && el('p', { className: 'got' }, icon('check'), 'Ответ получен, разбираемся'),
        form,
        canAnswer && !isOpen && el('button', { type: 'button', className: 'link', onclick: () => draw(true) }, data.manage ? 'Написать клиенту' : 'Дополнить ответ'),
      ),
    );
    if (isWriting) body.focus();
  };
  drawers.set(record.id, () => draw());
  draw();
  return node;
}

function asksView(tasks: TaskRecord[]) {
  // Made once: a half-written answer survives when the payment above it is redrawn
  const asks = tasks.map((record) => {
    const { title, text, need, source } = record.content;
    return el(
      'li',
      { id: `record-${record.id}` },
      el('p', { className: 'ask' }, need || title, draftTag(record)),
      need && el('p', {}, title),
      text && el('p', { className: 'text' }, text),
      source && el('p', { className: 'quiet' }, source),
      answerView(record, true),
      data.manage && controlsView(record),
    );
  });
  return moneyView((node) => {
    const payable = data.weeks.filter(isPayable);
    const count = payable.length + tasks.length;
    node.classList.toggle('empty', !count);
    node.replaceChildren(
      el('h2', {}, count ? `Ждём от ${data.client}` : `Сейчас от ${data.client} ничего не нужно`),
      count > 0 && el(
        'ul',
        {},
        ...payable.map((week) =>
          el(
            'li',
            {},
            el('p', { className: 'ask' }, `Оплатить ${formatMoney(week.payment!.amount!)}`),
            el('p', {}, `Неделя ${formatWeek(week.from)}${data.manage ? `, ${formatHours(week.payment!.hours!)}` : ''}`),
            !data.manage && payButton(week),
          )),
        ...asks,
      ) || '',
    );
  }, 'asks');
}

const TASK_GROUPS = [['doing', 'Сейчас в работе'], ['next', 'Дальше'], ['paused', 'На паузе']] as const;

function taskView(record: TaskRecord) {
  const { title, text, area, due, source } = record.content;
  return el(
    'li',
    { id: `record-${record.id}` },
    el('p', { className: 'title' }, title, draftTag(record)),
    text && el('p', { className: 'text' }, text),
    el('p', { className: 'quiet' }, area && areaLabel(area), el('span', {}, `Делает ${record.person}`), due && el('span', {}, due), source && el('span', {}, source)),
    answerView(record, false),
    data.manage && controlsView(record),
  );
}

function tasksView(tasks: TaskRecord[]) {
  const own = (status: Task['status']) => tasks.filter((record) => record.content.status === status);
  const closed = own('done');
  return [
    ...TASK_GROUPS.flatMap(([status, label]) =>
      own(status).length ? [el('div', { className: 'tasks' }, el('h2', {}, label), el('ul', {}, ...own(status).map(taskView)))] : []),
    data.manage && closed.length > 0 && el('details', { className: 'tasks' }, el('summary', {}, `Закрытые задачи (${closed.length})`), el('ul', {}, ...closed.map(taskView))),
  ];
}

// ---------- done: weeks ----------

/** Weeks the reader has opened stay open when the page is drawn again */
const openWeeks = new Set<string>();

/** A week is a row with a bar: its colours show what the week went to. The row opens the works */
function weekView(week: Week, isOnly: boolean) {
  const records = entriesOf(week.from);
  const groups = byArea(records);
  const id = `week-${week.from}`;
  const body = el('div', { className: 'week-body', id, hidden: true });
  const hasShares = groups.some(({ share }) => share > 0);

  const bar = el(
    'span',
    { className: 'bar', 'aria-hidden': 'true' },
    ...groups.filter(({ share }) => share > 0 || !hasShares).map(({ area, share }) =>
      el('span', { className: areaClass(area), style: `flex-grow:${share || 1}`, 'data-name': area })),
  );
  const row = el(
    'button',
    { type: 'button', className: 'week-row', 'aria-expanded': 'false', 'aria-controls': id },
    el('span', { className: 'period' }, formatWeek(week.from)),
    bar,
    week.payment && moneyView((node) => {
      const { status, amount } = week.payment!;
      node.replaceChildren(
        data.manage && amount !== null ? el('span', { className: 'amount' }, formatMoney(amount)) : '',
        data.manage || status !== 'not_ready'
          ? el('span', { className: { paid: 'done', ready: 'tag yours', not_ready: 'quiet' }[status] }, status === 'paid' && icon('check'), PAYMENT_LABELS[status])
          : '',
      );
    }, 'money', 'span'),
    icon('chevron'),
  );

  const open = () => {
    if (!body.childElementCount) {
      const shots: Shot[] = [];
      body.append(
        ...groups.toSorted((a, b) => b.share - a.share).map(({ area, records: own }) =>
          el(
            'section',
            { className: 'group' },
            el('h4', {}, areaLabel(area)),
            el(
              'div',
              {},
              ...own
                .toSorted((a, b) => (b.content.day ?? '').localeCompare(a.content.day ?? ''))
                .map((record) => entryView(record, shots, week.payment?.status === 'paid')),
            ),
          )),
      );
      if (data.manage) body.append(weekControls(week, records));
      else if (week.payment) {
        body.append(moneyView((node) => {
          const { status, paid_by, paid_at } = week.payment!;
          node.replaceChildren(...present(
            isPayable(week) && el('p', {}, `К оплате ${formatMoney(week.payment!.amount!)}`),
            isPayable(week) && payButton(week),
            status === 'paid' && paid_at && el('p', { className: 'quiet' }, `Оплату отметил ${signOf(paid_by, paid_at)}`),
          ));
          node.hidden = !node.childElementCount;
        }, 'week-pay'));
      }
    }
    openWeeks.add(week.from);
    body.hidden = false;
    row.setAttribute('aria-expanded', 'true');
  };
  row.onclick = () => {
    if (body.hidden) open();
    else {
      // The week stays on the page, so an unsent comment in it is not lost
      openWeeks.delete(week.from);
      body.hidden = true;
      row.setAttribute('aria-expanded', 'false');
    }
  };

  return { open, node: el('li', { className: 'week' }, el('h3', {}, isOnly ? '' : row), body) };
}

// ---------- materials ----------

/** Longer lists of files are folded: the card says how many there are */
const FILES_IN_SIGHT = 4;

function materialView(record: MaterialRecord) {
  const { title, note, cover, items } = record.content;
  const pictures = items.filter((item) => item.type === 'image');
  const shots: Shot[] = pictures.map((item) => ({ record, item }));
  const rest = items.filter((item) => item.type !== 'image');
  const [first] = rest;
  const link = first?.type === 'link' && first.url.startsWith('https://') ? first : null;
  const others = link ? rest.slice(1) : rest;
  const file = others.length === 1 && others[0]!.type === 'file' ? others[0]! : null;
  const rows = itemRows(null, file ? [] : others);
  const picture = cover && image(null, cover.file, cover.size, '');
  const coverClass = cover && isWhole(cover.size, 1.9) ? 'cover whole' : 'cover';
  const look = () => openViewer(shots, 0);
  return el(
    'article',
    { className: 'material', id: `record-${record.id}` },
    picture && (link
      ? el('a', { className: coverClass, href: link.url, tabIndex: -1, 'aria-hidden': 'true', ...OUTSIDE }, picture)
      : shots.length
        ? el('button', { type: 'button', className: coverClass, onclick: look, tabIndex: -1, 'aria-hidden': 'true' }, picture)
        : el('div', { className: coverClass }, picture)),
    el('h3', {}, title, draftTag(record)),
    note && el('p', { className: 'quiet' }, note),
    ...(rows.length > FILES_IN_SIGHT
      ? [el('details', {}, el('summary', {}, `Все файлы (${rows.length})`), ...rows)]
      : rows),
    el(
      'div',
      { className: 'take' },
      link && el('a', { className: 'button', href: link.url, 'aria-label': `Открыть: ${title}`, ...OUTSIDE }, link.title || 'Открыть', icon('outside')),
      shots.length > 0 && el('button', { type: 'button', className: 'button', onclick: look }, `Посмотреть (${shots.length})`),
      file && downloadButton(null, file.file, file.name, `Скачать, ${formatBytes(file.bytes)}`, 'button'),
      talkView(record),
    ),
    data.manage && controlsView(record),
  );
}

// ---------- the page ----------

function openPanel(title: string, ...children: Child[]) {
  remarks.setAttribute('aria-label', title);
  remarks.replaceChildren(
    el('header', {}, el('h2', {}, title), el('button', { type: 'button', className: 'square', onclick: () => remarks.close(), 'aria-label': 'Закрыть' }, icon('close'))),
    ...present(...children),
  );
  remarks.onclose = lockScroll;
  remarks.showModal();
  lockScroll();
}

function openRemarks(go: (record: AnyRecord) => void) {
  const rows = openComments().flatMap((comment) => {
    const record = data.records.find((one) => one.id === comment.record_id);
    if (!record) return [];
    const button = el(
      'button',
      {
        type: 'button',
        onclick: () => {
          remarks.close();
          go(record);
        },
      },
      el('span', { className: 'title' }, record.content.title),
      el('span', { className: 'body' }, comment.body),
      el('span', { className: 'quiet' }, `${comment.author}, ${momentFormat.format(new Date(comment.created_at))}`),
    );
    return [el('li', {}, button)];
  });
  openPanel('Открытые комментарии', rows.length ? el('ol', {}, ...rows) : el('p', { className: 'quiet' }, 'Открытых комментариев нет'));
}

/** Opened by the team's link, also while the team looks at the page as the client */
let isTeam = false;
/** Ends the listeners of the previous drawing */
let drawing = new AbortController();

function draw() {
  drawing.abort();
  drawing = new AbortController();
  const { signal } = drawing;
  drawers.clear();
  moneyDrawers.length = 0;

  const { weeks } = data;
  listAreas();
  const materials = data.records.filter((record) => record.kind === 'material');
  const tasks = data.records.filter((record) => record.kind === 'task');
  // Whatever stands still without the client goes to the client, whatever its status
  const isWaiting = ({ content: { status, need } }: TaskRecord) =>
    status === 'waiting' || (status !== 'paused' && status !== 'done' && Boolean(need));

  const parts: { title: string; node: HTMLElement }[] = [];
  const part = (title: string, className: string, ...children: Child[]) =>
    parts.push({ title, node: el('section', { className: `part ${className}`, tabIndex: -1, 'aria-label': title }, ...children) });

  // A link to one week has neither tasks nor money, and "nothing is needed" would not be true there
  const isFullPage = weeks.some((week) => week.payment) || tasks.length > 0 || materials.length > 0;
  if (isFullPage) {
    part('Сейчас', 'now', asksView(tasks.filter(isWaiting)), el('div', {}, ...tasksView(tasks.filter((task) => !isWaiting(task)))));
  }

  const rows = weeks.map((week) => weekView(week, weeks.length === 1 && !isFullPage));
  if (weeks.length) {
    part(
      'Сделано',
      'made',
      el('div', { className: 'part-head' }, el('h2', {}, 'Сделано'), weeks.length === 1 && el('p', { className: 'lead' }, formatWeek(weeks[0]!.from))),
      weeks.length > 1 && el('ul', { className: 'legend' }, ...areas.map((area) => el('li', {}, areaLabel(area)))),
      el('ol', { className: 'weeks' }, ...rows.map(({ node }) => node)),
    );
    weeks.forEach(({ from }, index) => {
      if (openWeeks.has(from) || (!index && !openWeeks.size)) rows[index]!.open();
    });
  }
  if (materials.length) {
    part('Материалы', 'files', el('div', { className: 'part-head' }, el('h2', {}, 'Материалы')), el('div', { className: 'materials' }, ...materials.map(materialView)));
  }

  const jump = (node: HTMLElement) => {
    node.scrollIntoView({ block: 'start' });
    node.focus({ preventScroll: true });
  };
  const go = (record: AnyRecord) => {
    if (record.week) rows[weeks.findIndex(({ from }) => from === record.week)]?.open();
    document.getElementById(`record-${record.id}`)?.scrollIntoView({ block: 'center' });
  };

  // One line that says what was done lately and a button that leads to it
  const [latest] = weeks;
  const made = parts.find(({ title }) => title === 'Сделано')?.node;
  const lead = latest && made && parts.length > 1 && el(
    'div',
    { className: 'lead latest' },
    el('p', {}, `За неделю ${formatWeek(latest.from)}: ${plural(entriesOf(latest.from).length, 'работа', 'работы', 'работ')}`),
    el('button', { type: 'button', className: 'button', onclick: () => jump(made) }, 'Посмотреть, что сделано', icon('down')),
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

  // The place the reader is looking at stays where it was
  const anchor = [...root.querySelectorAll('[id^="record-"], .week-row')].find((node) => node.checkVisibility() && node.getBoundingClientRect().top >= 0);
  const anchorName = anchor?.id ? `#${anchor.id}` : anchor && `[aria-controls="${anchor.getAttribute('aria-controls')}"]`;
  const before = anchor?.getBoundingClientRect().top;

  root.replaceChildren(
    ...present(
      topBar(),
      map,
      el(
        'header',
        { className: 'top' },
        el('h1', {}, data.project),
        data.team.length > 0 && el('p', { className: 'lead' }, `Над проектом ${data.team.length > 1 ? 'работают' : 'работает'} ${listFormat.format(data.team)}`),
        lead,
      ),
      el('main', {}, ...(parts.length ? parts.map(({ node }) => node) : [el('p', { className: 'quiet' }, 'Здесь появятся работы')])),
    ),
  );
  drawMap();
  if (anchorName) scrollBy(0, (root.querySelector(anchorName)?.getBoundingClientRect().top ?? before!) - before!);

  // The map shows where the reader is: the last part whose top has passed the upper third of the screen
  const observer = new IntersectionObserver(() => {
    const line = innerHeight * 0.31;
    const { title } = parts.findLast(({ node }) => node.getBoundingClientRect().top <= line) ?? parts[0]!;
    if (title === seen) return;
    seen = title;
    drawMap();
  }, { rootMargin: '-30% 0px -69% 0px' });
  for (const { node } of parts) observer.observe(node);
  signal.addEventListener('abort', () => observer.disconnect());

  addEventListener('scroll', () => map.classList.toggle('stuck', scrollY > 0 && map.getBoundingClientRect().top <= 0), { passive: true, signal });
}

// ---------- the way in ----------

/** A short screen instead of the page */
const showScreen = (...children: Child[]) => root.replaceChildren(el('main', { className: 'entrance' }, ...children));

function showSignIn() {
  showScreen(
    el('h1', {}, 'Вход для команды'),
    actionButton('Войти через Google', () => account!.signIn(), 'button strong'),
    el('p', { className: 'quiet' }, 'Клиенту вход не нужен: страница открывается по ссылке, которую прислал Артём'),
  );
}

function showStranger() {
  showScreen(
    el('h1', {}, 'Нет доступа'),
    el('p', {}, 'Эту почту сюда не приглашали. Если у вас несколько аккаунтов Google, попробуйте другой'),
    actionButton('Войти с другой почтой', async () => {
      await account!.signOut();
      await account!.signIn();
    }, 'button strong'),
  );
}

function showProjects() {
  showScreen(
    el('h1', {}, projects.length ? 'Мои проекты' : 'Проектов пока нет'),
    projects.length > 0 && el('ul', { className: 'projects' }, ...projects.map(({ slug, name }) =>
      el('li', {}, el('a', { href: `#${slug}` }, name)))),
    actionButton('Выйти', leave, 'link'),
  );
}

/** Finds out who came without a key; false when a screen of the entrance is shown instead of the project */
async function enter() {
  account = await import('./account');
  if (account.isRefused) return showStranger(), false;
  if (!(await account.token())) return showSignIn(), false;
  ({ projects } = await ask<{ projects: typeof projects }>('projects'));
  const only = projects.length === 1 && !place ? projects[0]!.slug : place;
  if (!projects.some(({ slug }) => slug === only)) return showProjects(), false;
  project = only;
  // Not a new step in the history of the browser
  history.replaceState(null, '', `#${project}`);
  return true;
}

async function start() {
  try {
    if (!key && !(await enter())) return;
    data = await ask<Project>('open');
    isTeam = data.manage;
    const files = Promise.resolve(data.files);
    addresses.set(null, { at: Date.now(), files });
    if (data.weeks[0]) addresses.set(data.weeks[0].from, { at: Date.now(), files });
    draw();
  } catch (error) {
    const status = error instanceof Refusal ? error.status : 0;
    if (account && status === 401) {
      await account.signOut();
      return showSignIn();
    }
    if (account && status === 403) return showStranger();
    if (!status) console.error(error);
    const isWrong = status === 404;
    root.replaceChildren(
      el('p', { className: 'notice' }, isWrong ? 'Ссылка не открывается. Проверьте, что она скопирована целиком' : 'Не удалось загрузить страницу'),
      ...(isWrong ? [] : [el('p', { className: 'notice' }, textButton('Загрузить ещё раз', () => location.reload()))]),
    );
  } finally {
    root.removeAttribute('aria-busy');
  }
}

addEventListener('hashchange', () => location.reload());
start();
