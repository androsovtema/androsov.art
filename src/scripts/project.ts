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
  marks: HTMLElement;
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

function downloadButton(week: string | null, file: string, name: string, label: string) {
  const button = textButton(label, async () => {
    try {
      const address = new URL((await filesOf(week))[file]!);
      address.searchParams.set('download', name);
      el('a', { href: address.href }).click();
    } catch {
      button.textContent = 'Не скачалось. Ещё раз';
    }
  });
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
  const send = el('button', { type: 'submit', className: 'main' }, options.label);
  const problem = el('p', { className: 'problem', role: 'alert' });
  const form = el(
    'form',
    { className: 'form', noValidate: true },
    options.note && el('p', {}, options.note),
    el('label', {}, 'Имя', author),
    options.withText && el('label', {}, 'Комментарий', body),
    el('div', { className: 'actions' }, send, textButton('Отменить', options.onCancel)),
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

function drawThumbMarks(shot: Shot) {
  const comments = commentsOn(shot);
  shot.marks.replaceChildren(
    ...comments.map((comment) => el('span', { className: comment.done_at ? 'dot done' : 'dot', style: at(comment.x!, comment.y!) })),
  );
  shot.marks.closest('button')?.setAttribute(
    'aria-label',
    `Открыть картинку ${shot.item.caption}${comments.length ? `, комментариев: ${comments.length}` : ''}`,
  );
}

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
    }, image(record.week, shown.file, shown.size, item.caption, false));

    const { form, focus, isDirty } = signedForm({
      label: 'Отправить',
      withText: true,
      submit: async (author, body) => {
        const comment = await sendComment(record, author, body, draft && { item: item.id, ...draft });
        drawThumbMarks(shot);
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
    const arrow = (label: string, sign: string, step: number) =>
      el('button', { type: 'button', disabled: !shots[index + step], onclick: () => go(step), 'aria-label': label }, sign);

    viewer.replaceChildren(
      el(
        'header',
        {},
        el('p', {}, `${index + 1} из ${shots.length}`),
        item.before && el('div', { className: 'versions' }, version('до', true), version('после', false)),
        el(
          'div',
          { className: 'actions' },
          arrow('Предыдущая картинка', '[←]', -1),
          arrow('Следующая картинка', '[→]', 1),
          el('button', { type: 'button', onclick: () => leaveViewer(), 'aria-label': 'Закрыть' }, '[×]'),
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
        el('div', {}, el('p', {}, record.content.title), item.caption && el('p', { className: 'quiet' }, item.caption)),
        el('p', {}, downloadButton(record.week, shown.original ?? shown.file, shown.name, 'Скачать')),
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

function galleryView(record: EntryRecord, shots: Shot[]) {
  const pictures = record.content.items.filter((item) => item.type === 'image');
  if (!pictures.length) return null;

  const thumb = (item: ImageItem, label: string, before = false) => {
    const shown = before ? item.before! : item.picture;
    const marks = el('span', { className: 'dots' });
    const button = el(
      'button',
      { type: 'button', className: 'thumb', style: `--w:${shown.size[0]};--h:${shown.size[1]}` },
      image(record.week, shown.thumb, shown.size, ''),
      marks,
    );
    if (before) {
      const index = shots.length;
      button.setAttribute('aria-label', `Открыть старую версию: ${item.caption}`);
      button.onclick = () => openViewer(shots, index, true);
    } else {
      const shot = { record, item, marks };
      const index = shots.push(shot) - 1;
      button.onclick = () => openViewer(shots, index);
      drawThumbMarks(shot);
    }
    return el('figure', {}, button, label && el('figcaption', { className: 'quiet' }, label));
  };

  // Captions like 2.3 mean post 2, frame 3: frames of one post stand together
  if (pictures.every((item) => /^\d+\.\d+$/.test(item.caption))) {
    const posts = Map.groupBy(pictures, (item) => item.caption.split('.')[0]);
    return el(
      'div',
      { className: 'gallery series' },
      ...[...posts.values()].map((post) => el('div', { className: 'post' }, ...post.map((item) => thumb(item, item.caption)))),
    );
  }
  return el(
    'div',
    { className: 'gallery' },
    ...pictures.map((item) =>
      item.before
        ? el('div', { className: 'compare' }, thumb(item, 'до', true), thumb(item, 'после'), item.caption && el('p', { className: 'quiet' }, item.caption))
        : thumb(item, item.caption),
    ),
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
    const who = record.state_by && record.state_at ? `, ${record.state_by}, ${dateOnlyFormat.format(new Date(record.state_at))}` : '';
    const canDecide = isWork && (!isSettled || isDecided);
    actions.append(
      ...[
        isDecided && el('span', { className: record.state === 'accepted' ? 'tag strong' : 'tag' }, record.state === 'accepted' ? 'Принято' : 'Есть правки'),
        isDecided && record.state === 'accepted' && el('span', { className: 'quiet' }, who.replace(/^, /, '')),
        canDecide && record.state !== 'accepted' && textButton('Принять', accept),
        canDecide && record.state === null && textButton('Есть правки', requestChanges),
        textButton('Комментарий', comment),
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
  const { area, title, text, hours, note, items } = record.content;
  return el(
    'article',
    { id: `record-${record.id}` },
    el('h4', {}, title, draftTag(record)),
    el('p', { className: 'quiet' }, [area, record.person, hours > 0 && formatHours(hours), note].filter(Boolean).join(', ')),
    text && el('p', { className: 'text' }, text),
    ...itemRows(record.week, items),
    galleryView(record, shots),
    talkView(record, isPaid),
  );
}

// ---------- a week ----------

function paymentView(week: Week) {
  const node = el('div', { className: 'payment' });
  const draw = () => {
    const { payment } = week;
    if (!payment) return;
    const amount = payment.amount === null ? '' : formatMoney(payment.amount);
    const paidBy = [payment.paid_by, payment.paid_at && dateOnlyFormat.format(new Date(payment.paid_at))].filter(Boolean).join(', ');
    const label = { not_ready: 'Не готово к оплате', ready: 'Готово к оплате', paid: 'Оплачено' }[payment.status];
    const confirmPaid = () => {
      const { form, focus } = signedForm({
        label: 'Да, оплачено',
        note: `Подтвердите, что отправили ${amount}`,
        submit: async (author) => {
          const answer = await ask<{ payment: Payment }>('paid', { week: week.from, author, amount: payment.amount });
          week.payment = answer.payment;
          draw();
          drawMap();
        },
        problems: { 409: 'Сумма или статус изменились. Обновите страницу' },
        onCancel: draw,
      });
      node.replaceChildren(form);
      focus();
    };
    node.replaceChildren(
      ...[
        amount && el('span', {}, amount),
        el('span', { className: payment.status === 'ready' ? 'tag strong' : 'tag' }, label),
        paidBy && el('span', { className: 'quiet' }, paidBy),
        payment.status === 'ready' && payment.amount !== null && textButton('Оплатил', confirmPaid),
      ].filter((one) => typeof one === 'object'),
    );
  };
  draw();
  return node;
}

function weekView(week: Week) {
  const shots: Shot[] = [];
  const days = Map.groupBy(
    entriesOf(week.from).toSorted((a, b) => (b.content.day ?? '').localeCompare(a.content.day ?? '')),
    (record) => record.content.day,
  );
  return [...days].map(([day, records]) =>
    el(
      'section',
      { className: 'day' },
      el(
        'h3',
        {},
        ...(day
          ? [dayFormat.format(new Date(day)), el('span', { className: 'quiet' }, weekdayFormat.format(new Date(day)))]
          : ['За неделю']),
      ),
      el('div', { className: 'works' }, ...records.map((record) => entryView(record, shots, week.payment?.status === 'paid'))),
    ),
  );
}

// ---------- materials and plan ----------

function materialView(record: MaterialRecord) {
  const { title, note, cover, items } = record.content;
  const picture = cover && image(null, cover.file, cover.size, '');
  const [first] = items;
  const single = items.length === 1 && first?.type === 'link' && first.url.startsWith('https://') ? first.url : null;
  const link = { target: '_blank', rel: 'noopener noreferrer' };
  return el(
    'article',
    { className: 'material', id: `record-${record.id}` },
    picture && (single
      ? el('a', { className: 'cover', href: single, tabIndex: -1, 'aria-hidden': 'true', ...link }, picture)
      : el('div', { className: 'cover' }, picture)),
    el('h3', {}, single ? el('a', { href: single, ...link }, title) : title, draftTag(record)),
    note && el('p', { className: 'quiet' }, note),
    ...(single ? [] : itemRows(null, items)),
    talkView(record),
  );
}

const TASK_LABELS = { waiting: 'Ждём вас', doing: 'В работе', next: 'Дальше', paused: 'На паузе' };

function taskView(record: TaskRecord) {
  const { title, text, area, status, due, need, hours } = record.content;
  return el(
    'li',
    {},
    el('div', {}, el('p', {}, title, draftTag(record)), text && el('p', { className: 'quiet' }, text), need && el('p', {}, `Нужно от вас: ${need.charAt(0).toLowerCase()}${need.slice(1)}`)),
    el('p', {}, el('span', { className: status === 'waiting' ? 'tag strong' : 'tag' }, TASK_LABELS[status])),
    el('p', { className: 'quiet' }, [area, hours > 0 && `около ${formatHours(hours)}`, due].filter(Boolean).join(', ')),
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
      el('span', { className: 'quiet' }, `${comment.author}, ${momentFormat.format(new Date(comment.created_at))}`),
      el('span', {}, record.content.title),
      el('span', { className: 'body' }, comment.body),
    );
    return [el('li', {}, button)];
  });
  remarks.replaceChildren(
    el('header', {}, el('p', {}, 'Открытые комментарии'), el('button', { type: 'button', onclick: close, 'aria-label': 'Закрыть' }, '[×]')),
    rows.length ? el('ol', {}, ...rows) : el('p', { className: 'quiet' }, 'Открытых комментариев нет'),
  );
  remarks.onclose = lockScroll;
  remarks.showModal();
  lockScroll();
}

function draw() {
  const { weeks } = data;
  const materials = data.records.filter((record) => record.kind === 'material');
  const tasks = data.records
    .filter((record) => record.kind === 'task')
    .toSorted((a, b) => Number(b.content.status === 'waiting') - Number(a.content.status === 'waiting'));
  let current = 0;

  const section = (title: string, ...children: Child[]) =>
    el('section', { className: 'part', tabIndex: -1, 'aria-label': title }, ...children);
  const weekBody = el('div', { className: 'week' });
  const weekHead = el('div', { className: 'week-head' });
  const parts: [string, HTMLElement][] = [];
  if (materials.length) parts.push(['Материалы', section('Материалы', el('h2', {}, 'Материалы'), el('div', { className: 'materials' }, ...materials.map(materialView)))]);
  if (weeks.length) parts.push(['Работа', section('Работа', el('h2', {}, 'Работа'), weekHead, weekBody)]);
  if (tasks.length) parts.push(['План', section('План', el('h2', {}, 'План'), el('ul', { className: 'tasks' }, ...tasks.map(taskView)))]);

  const jump = (node: Element) => {
    node.scrollIntoView({ block: 'start' });
    if (node instanceof HTMLElement) node.focus({ preventScroll: true });
  };
  const partOf = (title: string) => parts.find(([name]) => name === title)?.[1];

  const showWeek = (index: number) => {
    if (!weeks[index]) return;
    const isWriting = [...weekBody.querySelectorAll('textarea')].some((field) => field.value.trim());
    if (isWriting && !confirm(UNSENT)) {
      drawHead();
      return;
    }
    current = index;
    drawHead();
    weekBody.replaceChildren(...weekView(weeks[index]));
    drawMap();
  };

  function drawHead() {
    const week = weeks[current]!;
    // The controls are drawn anew: the keyboard stays on the same one
    const focused = [...weekHead.querySelectorAll('button, select')].indexOf(document.activeElement!);
    const arrow = (label: string, sign: string, step: number) =>
      el('button', { type: 'button', disabled: !weeks[current + step], onclick: () => showWeek(current + step), 'aria-label': label }, sign);
    const picker = el(
      'select',
      { 'aria-label': 'Неделя', onchange: () => showWeek(picker.selectedIndex) },
      ...weeks.map(({ from }) => el('option', {}, formatWeek(from))),
    );
    picker.selectedIndex = current;
    weekHead.replaceChildren(
      el(
        'div',
        { className: 'actions' },
        weeks.length > 1 && arrow('Предыдущая неделя', '[←]', 1),
        weeks.length > 1 ? picker : el('span', {}, formatWeek(week.from)),
        weeks.length > 1 && arrow('Следующая неделя', '[→]', -1),
        el('span', { className: 'quiet' }, formatHours(hoursIn(week.from))),
      ),
      paymentView(week),
    );
    if (focused >= 0) [...weekHead.querySelectorAll<HTMLElement>('button, select')][focused]?.focus();
  }

  const go = (record: EntryRecord | MaterialRecord) => {
    if (record.week) showWeek(weeks.findIndex(({ from }) => from === record.week));
    document.getElementById(`record-${record.id}`)?.scrollIntoView({ block: 'center' });
  };

  const map = el('nav', { 'aria-label': 'Карта проекта' });
  let seen = parts[0]?.[0];
  drawMap = () => {
    const count = openComments().length;
    const payable = (week: Week) => week.payment?.status === 'ready' && 'к оплате';
    map.replaceChildren(
      el('ul', {}, ...parts.map(([title, node]) =>
        el(
          'li',
          {},
          el('button', { type: 'button', onclick: () => jump(node), 'aria-current': String(title === seen) }, title),
          title === 'Работа' && weeks.length > 1 && el('ul', { className: 'weeks' }, ...weeks.map((week, index) =>
            el('li', {}, el(
              'button',
              {
                type: 'button',
                'aria-current': String(index === current),
                onclick: () => {
                  showWeek(index);
                  jump(node);
                },
              },
              el('span', {}, formatWeek(week.from)),
              el('span', { className: 'quiet' }, payable(week) || formatHours(hoursIn(week.from))),
            )),
          )),
        ),
      )),
      ...(count ? [el('button', { type: 'button', className: 'count', onclick: () => openRemarks(go) }, `Комментарии: ${count}`)] : []),
    );
  };

  root.replaceChildren(
    el('header', { className: 'map' }, el('h1', {}, data.project), data.preview && el('p', { className: 'tag strong' }, 'Просмотр черновика'), map),
    el('main', {}, ...(parts.length ? parts.map(([, node]) => node) : [el('p', { className: 'quiet' }, 'Здесь появятся работы')])),
  );
  if (weeks.length) showWeek(0);
  else drawMap();

  // The map shows where the reader is
  const observer = new IntersectionObserver((changes) => {
    const entered = changes.find((change) => change.isIntersecting);
    const title = entered && parts.find(([, node]) => node === entered.target)?.[0];
    if (!title || title === seen) return;
    seen = title;
    drawMap();
  }, { rootMargin: '-30% 0px -69% 0px' });
  for (const [, node] of parts) observer.observe(node);

  // Outside a picture the arrows turn weeks
  addEventListener('keydown', (event) => {
    if (viewer.open || remarks.open || isTyping(event) || event.metaKey || event.ctrlKey || event.altKey) return;
    const step = { ArrowLeft: 1, ArrowRight: -1 }[event.key];
    const work = partOf('Работа');
    if (!step || !work || !weeks[current + step]) return;
    showWeek(current + step);
    if (work.getBoundingClientRect().top < 0) jump(work);
  });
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
      el('p', {}, isRefused ? 'Ссылка не открывается. Проверьте, что она скопирована целиком' : 'Не удалось загрузить страницу'),
      ...(isRefused ? [] : [textButton('Загрузить ещё раз', () => location.reload())]),
    );
  } finally {
    root.removeAttribute('aria-busy');
  }
}

addEventListener('hashchange', () => location.reload());
start();
