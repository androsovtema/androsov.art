// The panel on the right where the team adds and changes everything by hand: works, tasks, materials,
// and where it chooses what to show to the client. Loaded for the team only.
// As text: a plain import of styles gets into the page itself, and the client would load them too
import styles from '../styles/desk.css?inline';
import {
  type AnyRecord, captionFrom, captionOf, type Child, el, type Entry, formatBytes, formatMoney, formatWeek, icon, type Item, keyOf,
  type Material, numberFormat, type Picture, plural, present, type Project, Refusal, SERIES, type Size, type Task,
} from './kit';
import { type Ask, checkFile, checkPicture, PICTURES, sendCover, sendFile, sendPicture, type Stored, Unfit } from './upload';

type Kind = AnyRecord['kind'];
/** What the panel takes from the page it stands on */
export interface Desk {
  data: () => Project;
  ask: Ask;
  /** Shows the fresh page and leads to the saved record. `words`: when it is not simply saved */
  renew: (fresh: Project, id: string, isNew: boolean, words?: string) => void;
  /** False when the person has thought better of it */
  publish: (records: AnyRecord[], own: HTMLElement) => Promise<boolean>;
  say: (words: string) => void;
  explain: (error: unknown, special?: Record<number, string>) => string;
  image: (week: string | null, file: string, size: Size, alt: string) => HTMLImageElement;
  areas: () => string[];
  areaClass: (area: string) => string;
}

const STATUSES = { doing: 'В работе', next: 'Дальше', waiting: 'Ждём клиента', paused: 'На паузе', done: 'Закрыта' };
/** Offered in every project, also in one where nothing has been done yet */
const USUAL_AREAS = ['Графический дизайн', 'Сайт', 'Instagram'];
const OTHER = 'Другое';
/** The server checks so many new files at a time */
const NEW_AT_ONCE = 20;
const MAX_ITEMS = 60;
const MAX_ANSWERS = 6;

document.head.append(el('style', {}, styles));

// ---------- the panel itself ----------

const dialog = el('dialog', { id: 'editor' });
// Esc asks before it closes, and a second Esc must not close by itself
dialog.setAttribute('closedby', 'none');
document.body.append(dialog);

/** False keeps the panel: something in it is not saved */
let mayLeave = () => true;

export function openSide(title: string, form: HTMLFormElement, may: () => boolean) {
  mayLeave = may;
  dialog.setAttribute('aria-label', title);
  dialog.replaceChildren(form);
  dialog.showModal();
  document.documentElement.classList.add('locked');
  // The phone's Back button closes the panel, not the page
  history.pushState({ side: true }, '');
}

function shut() {
  dialog.close();
  dialog.replaceChildren();
  document.documentElement.classList.remove('locked');
}
/** Over when the browser is back at the page: only then its address may change */
export function close() {
  shut();
  return new Promise<void>((resolve) => {
    if (!history.state?.side) return resolve();
    addEventListener('popstate', () => resolve(), { once: true });
    history.back();
  });
}
export const leave = () => {
  if (dialog.open && mayLeave()) void close();
};

addEventListener('popstate', () => {
  if (!dialog.open) return;
  if (mayLeave()) shut();
  else history.pushState({ side: true }, '');
});
dialog.addEventListener('cancel', (event) => {
  event.preventDefault();
  leave();
});
// On the window: while something is being saved the focus is nowhere in the panel
addEventListener('keydown', (event) => {
  if (event.key !== 'Escape' || !dialog.open) return;
  event.preventDefault();
  leave();
});
dialog.addEventListener('pointerdown', (event) => {
  if (event.target === dialog) leave();
});

export const head = (title: string) =>
  el('header', {}, el('h2', {}, title), el('button', { type: 'button', className: 'square', onclick: leave, 'aria-label': 'Закрыть' }, icon('close')));

// ---------- parts of the forms ----------

const small = (label: Child, onclick: () => void, name?: string) =>
  el('button', { type: 'button', className: 'link', onclick, ...(name && { 'aria-label': name }) }, label);

export function line(name: string, label: string, value: string, limit: number, rows = 1) {
  const field = rows > 1
    ? el('textarea', { name, rows, maxLength: limit, defaultValue: value })
    : el('input', { name, maxLength: limit, defaultValue: value, autocomplete: 'off' });
  return el('label', { className: 'field' }, el('span', {}, label), field);
}

/** One of several, all in sight */
const chips = (name: string, options: { value: string; label?: string; className?: string }[], value: string, isLocked = false) =>
  el('div', { className: 'chips' }, ...options.map((one) =>
    el('label', { className: one.className ?? '' }, el('input', { type: 'radio', name, value: one.value, defaultChecked: one.value === value, disabled: isLocked }), one.label ?? one.value)));
const group = (label: string, ...children: Child[]) => el('fieldset', { className: 'field' }, el('legend', {}, label), ...children);

export const today = () => {
  const now = new Date();
  return new Date(now.getTime() - now.getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
};

/** null: nobody has written it; undefined: this is not a time */
function hoursFrom(words: string) {
  const text = words.trim().replace(',', '.');
  if (!text) return null;
  const clock = /^(\d{1,2}):([0-5]\d)$/.exec(text);
  const hours = clock ? Number(clock[1]) + Number(clock[2]) / 60 : Number(text.replace(/\s*ч\.?$/i, ''));
  return hours >= 0 && hours <= 100 ? Math.round(hours * 100) / 100 : undefined;
}

/** The camera's own names say nothing to the client */
const MACHINE_NAME = /^(img|dsc|dscn|pxl|photo|image|screenshot|screen shot|снимок экрана|изображение|whatsapp|telegram|untitled|без названия)(?![a-zа-яё])|^[\d\s_.()-]+$|^[\da-f-]{16,}$/i;
function captionFor(name: string) {
  const plain = name.normalize('NFC').replace(/\.[^.]*$/, '');
  if (SERIES.test(plain)) return captionOf({ caption: plain });
  return MACHINE_NAME.test(plain) ? '' : plain.replace(/_+/g, ' ').trim().slice(0, 200);
}

/** «figma.com/…» is an address too */
const addressFrom = (words: string) => {
  const text = words.trim();
  return /^[a-z][a-z\d+.-]*:/i.test(text) || !text ? text : `https://${text}`;
};

// ---------- pictures, files and links while they are being changed ----------

/** One picture: already in the storage, or a file that is waiting to be sent */
interface Side {
  kept?: Picture;
  file?: File;
  url?: string;
  stored?: Stored;
}
interface Photo {
  /** known to the server under this name */
  key?: string;
  caption: string;
  now: Side;
  before?: Side;
  hadBefore: boolean;
}
interface Paper {
  type: 'file';
  key?: string;
  name: string;
  bytes: number;
  file?: File;
  stored?: string;
}
interface Link {
  type: 'link';
  key?: string;
  url: string;
  title: string;
}

const sideOf = (kept: Picture): Side => ({ kept });
const storedOf = ({ file, thumb, original, name }: Picture): Stored =>
  ({ name, original: original ?? file, ...(original && { view: file }), thumb });

function photosOf(items: Item[], isCopy: boolean): Photo[] {
  return items.flatMap((item) => item.type === 'image'
    ? [{
      ...(!isCopy && { key: keyOf(item) }), caption: captionOf(item), now: sideOf(item.picture),
      ...(item.before && { before: sideOf(item.before) }), hadBefore: Boolean(item.before) && !isCopy,
    }]
    : []);
}
function rowsOf(items: Item[], isCopy: boolean): (Paper | Link)[] {
  return items.flatMap((item): (Paper | Link)[] => {
    if (item.type === 'image') return [];
    const key = isCopy ? {} : { key: keyOf(item) };
    return [item.type === 'file'
      ? { type: 'file', ...key, name: item.name, bytes: item.bytes, stored: item.file }
      : { type: 'link', ...key, url: item.url, title: item.title === item.url ? '' : item.title }];
  });
}

// ---------- the form ----------

const TITLES: Record<Kind, [string, string]> = {
  entry: ['Новая работа', 'Работа'], task: ['Новая задача', 'Задача'], material: ['Новый материал', 'Материал'],
};

/** `from`: the record to change, or with `isCopy` the one a new record begins from */
export function openEditor(desk: Desk, kind: Kind, { from = null as AnyRecord | null, isCopy = false, area = '', toPhotos = false } = {}) {
  const { crew = [], me = '', owner, client } = desk.data();
  let record = isCopy ? null : from;
  const isNew = !record;
  const old = from?.content as Partial<Entry & Material & Task> | undefined;
  const items = (kind !== 'task' && old?.items) || [];
  const week = from?.week ?? null;
  const photos = photosOf(items, isCopy);
  const rows = rowsOf(items, isCopy);
  let cover: { file: string; size: Size } | { file: File; url: string; stored?: string } | null = old?.cover ?? null;

  let isDirty = isCopy;
  let areItemsChanged = isCopy && kind !== 'task';
  let isCoverChanged = isCopy && Boolean(cover);
  let isBusy = false;
  let isStopped = false;
  let isSaved = false;
  /** Pictures that are still being opened */
  let opening = 0;
  /** The page as it was after the last writing, null while nothing has been written */
  let fresh: Project | null = null;
  /** The name of a new record: when the answer to its creation gets lost, the record is found by it */
  const newId = crypto.randomUUID();
  let isCreateSent = false;
  const addresses: string[] = [];
  const addressOf = (file: File) => {
    const address = URL.createObjectURL(file);
    addresses.push(address);
    return address;
  };

  const problem = el('p', { className: 'problem', role: 'alert' });
  const picker = el('input', { type: 'file', hidden: true });
  const pick = (accept: string, multiple: boolean, take: (files: File[]) => void) => {
    Object.assign(picker, { accept, multiple, value: '', onchange: () => take([...picker.files!]) });
    picker.click();
  };
  const touch = () => {
    isDirty = true;
    areItemsChanged = true;
  };

  // ---------- pictures ----------

  const photoList = el('ul', { className: 'shots' });
  const photoTitle = el('span', { className: 'name' });
  const photoState = el('p', { className: 'quiet', role: 'status' });
  const seriesHint = el('p', { className: 'quiet' }, 'Подпишите кадры «Пост 1, кадр 1», «Пост 1, кадр 2», и они соберутся в посты');
  const drop = el(
    'button',
    { type: 'button', className: 'drop', onclick: () => pick(PICTURES, true, addPhotos) },
    icon('picture'), el('span', {}, el('u', {}, 'Выберите фото'), ' или перетащите сюда'), el('span', { className: 'quiet' }, 'Можно сразу несколько: JPG, PNG, WebP'),
  );

  /** Only what the browser can open; the rest is named in words */
  async function opened(files: File[]) {
    problem.textContent = '';
    const good: File[] = [];
    const bad: string[] = [];
    opening++;
    for (const [index, file] of files.entries()) {
      photoState.textContent = files.length > 1 ? `Открываю фото: ${index + 1} из ${files.length}` : 'Открываю фото…';
      await checkPicture(file).then(() => good.push(file), (error: Error) => bad.push(error.message));
    }
    opening--;
    photoState.textContent = '';
    problem.textContent = bad.join('. ');
    return isStopped ? [] : good;
  }
  const newSide = (file: File): Side => ({ file, url: addressOf(file) });
  async function addPhotos(files: File[]) {
    const good = await opened(files);
    const room = MAX_ITEMS - photos.length - rows.length;
    if (good.length > room) problem.textContent = `В одной записи до ${MAX_ITEMS} фото и файлов. Не вошло: ${good.length - room}`;
    photos.push(...good.slice(0, room).map((file) => ({ caption: captionFor(file.name), now: newSide(file), hadBefore: false })));
    if (good.length) touch();
    drawPhotos();
  }
  const change = (photo: Photo, side: 'now' | 'before') => pick(PICTURES, false, async (files) => {
    const [file] = await opened(files);
    if (!file) return;
    photo[side] = newSide(file);
    touch();
    drawPhotos();
  });

  function move(index: number, to: number) {
    photos.splice(to, 0, ...photos.splice(index, 1));
    touch();
    drawPhotos();
  }
  let dragged: number | null = null;

  function photoView(photo: Photo, index: number) {
    const name = photo.caption || `Фото ${index + 1}`;
    const half = (side: Side, label: string) => {
      const picture = side.kept
        ? desk.image(week, side.kept.thumb, side.kept.size, '')
        : el('img', { src: side.url!, alt: '', draggable: false });
      return el('span', { className: 'half whole' }, picture, photo.before && el('span', { className: 'side' }, label));
    };
    const arrow = (sign: 'back' | 'forward', step: number, label: string) =>
      photos[index + step] && el('button', {
        type: 'button', className: sign, 'aria-label': `${label}: ${name}`,
        onclick: () => {
          move(index, index + step);
          const buttons = photoList.children[index + step]!;
          (buttons.querySelector<HTMLElement>(`.${sign}`) ?? buttons.querySelector<HTMLElement>('.moves button'))?.focus();
        },
      }, icon(sign));
    const caption = el('input', {
      defaultValue: photo.caption, maxLength: 200, placeholder: 'Название фото', 'aria-label': `Название фото ${index + 1}`, autocomplete: 'off',
      oninput: () => {
        photo.caption = caption.value;
        touch();
      },
    });
    const row = el(
      'li',
      { draggable: true },
      el(
        'div',
        { className: 'shot' },
        photo.before && half(photo.before, 'до'), half(photo.now, 'после'),
        el('div', { className: 'moves' }, arrow('back', -1, 'Передвинуть раньше'), arrow('forward', 1, 'Передвинуть дальше')),
      ),
      caption,
      el(
        'div',
        { className: 'acts' },
        small('Заменить', () => change(photo, 'now'), `Заменить: ${name}`),
        small('Убрать', () => {
          photos.splice(index, 1);
          touch();
          drawPhotos();
          drop.focus();
        }, `Убрать: ${name}`),
        photo.before
          ? small('Убрать «до»', () => {
            delete photo.before;
            touch();
            drawPhotos();
          }, `Убрать «до»: ${name}`)
          : small('Добавить «до»', () => change(photo, 'before'), `Добавить «до»: ${name}`),
      ),
    );
    row.addEventListener('dragstart', (event) => {
      // Selecting words in the field is not dragging the picture
      if (event.target !== row) return;
      dragged = index;
      event.dataTransfer!.effectAllowed = 'move';
      row.classList.add('dragged');
    });
    row.addEventListener('dragend', () => {
      dragged = null;
      row.classList.remove('dragged');
    });
    row.addEventListener('dragover', (event) => {
      if (dragged === null) return;
      event.preventDefault();
      row.classList.add('into');
    });
    row.addEventListener('dragleave', () => row.classList.remove('into'));
    row.addEventListener('drop', (event) => {
      if (dragged === null) return;
      event.preventDefault();
      event.stopPropagation();
      move(dragged, index);
      dragged = null;
    });
    return row;
  }
  function drawPhotos() {
    photoTitle.textContent = photos.length ? `Фотографии, ${photos.length}` : 'Фотографии';
    photoList.replaceChildren(...photos.map(photoView));
    photoList.hidden = !photos.length;
    drawHint();
  }
  const drawHint = () => {
    seriesHint.hidden = photos.length < 2 || (chosen('area') !== 'Instagram' && !photos.some(({ caption }) => SERIES.test(captionFrom(caption))));
  };

  // ---------- files and links ----------

  const rowList = el('ul', { className: 'papers' });
  function rowView(row: Paper | Link, index: number) {
    const field = (value: string, placeholder: string, write: (value: string) => void) => {
      const input = el('input', {
        defaultValue: value, placeholder, 'aria-label': placeholder, maxLength: 2000, autocomplete: 'off',
        oninput: () => {
          write(input.value);
          touch();
        },
      });
      return input;
    };
    const take = small('Убрать', () => {
      rows.splice(index, 1);
      touch();
      drawRows();
    }, `Убрать: ${row.type === 'file' ? row.name : row.title || 'ссылка'}`);
    return row.type === 'file'
      ? el(
        'li',
        {},
        field(row.name, 'Имя файла', (value) => (row.name = value)),
        el(
          'div',
          { className: 'acts' },
          el('span', { className: 'quiet' }, formatBytes(row.bytes)),
          small('Заменить', () => pick('', false, ([file]) => {
            if (file && isFit(file)) rows[index] = { type: 'file', name: file.name, bytes: file.size, file };
            touch();
            drawRows();
          }), `Заменить: ${row.name}`),
          take,
        ),
      )
      : el(
        'li',
        {},
        field(row.title, 'Название ссылки', (value) => (row.title = value)),
        field(row.url, 'Адрес, https://', (value) => (row.url = value)),
        el('div', { className: 'acts' }, take),
      );
  }
  const drawRows = () => {
    rowList.replaceChildren(...rows.map(rowView));
    rowList.hidden = !rows.length;
  };
  function isFit(file: File) {
    try {
      checkFile(file);
      return true;
    } catch (error) {
      problem.textContent = (error as Error).message;
      return false;
    }
  }
  function addFiles(files: File[]) {
    const fit = files.filter(isFit).slice(0, MAX_ITEMS - photos.length - rows.length);
    rows.push(...fit.map((file): Paper => ({ type: 'file', name: file.name, bytes: file.size, file })));
    if (fit.length) touch();
    drawRows();
  }
  const papers = () => el(
    'div',
    { className: 'field' },
    el('span', { className: 'name' }, 'Файлы и ссылки'),
    rowList,
    el(
      'div',
      { className: 'actions' },
      el('button', { type: 'button', className: 'button light', onclick: () => pick('', true, addFiles) }, icon('plus'), 'Файл'),
      el('button', {
        type: 'button', className: 'button light',
        onclick: () => {
          rows.push({ type: 'link', url: '', title: '' });
          touch();
          drawRows();
          rowList.lastElementChild!.querySelector('input')!.focus();
        },
      }, icon('plus'), 'Ссылка'),
    ),
  );
  const pictures = () => el('div', { className: 'field' }, photoTitle, photoList, photoState, seriesHint, drop);

  // ---------- the cover of a material ----------

  const coverSlot = el('div', { className: 'field' });
  async function setCover(files: File[]) {
    const [file] = await opened(files.slice(0, 1));
    if (!file) return;
    cover = { file, url: addressOf(file) };
    isDirty = true;
    isCoverChanged = true;
    drawCover();
  }
  function drawCover() {
    const choose = () => pick(PICTURES, false, setCover);
    const picture = cover && ('url' in cover ? el('img', { src: cover.url, alt: '' }) : desk.image(null, cover.file, cover.size, ''));
    coverSlot.replaceChildren(
      el('span', { className: 'name' }, 'Обложка'),
      ...(picture
        ? [
          el('div', { className: 'cover whole' }, picture),
          el('div', { className: 'acts' }, small('Заменить', choose, 'Заменить обложку'), small('Убрать', () => {
            cover = null;
            isDirty = true;
            isCoverChanged = true;
            drawCover();
          }, 'Убрать обложку')),
        ]
        : [el('button', { type: 'button', className: 'drop to-cover', onclick: choose }, icon('picture'), el('span', {}, el('u', {}, 'Выберите картинку'), ' или перетащите сюда'))]),
    );
  }

  // ---------- fields ----------

  const chosen = (name: string) => form.querySelector<HTMLInputElement>(`[name="${name}"]:checked`)?.value ?? '';
  const written = (name: string) => form.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[name="${name}"]`)?.value.trim() ?? '';

  const known = [...new Set([...desk.areas().filter(Boolean), ...USUAL_AREAS])];
  const otherArea = el('input', { name: 'other', maxLength: 60, placeholder: 'Например, видео', 'aria-label': 'Своё направление', hidden: true, autocomplete: 'off' });
  const areaField = () => group(
    'Направление',
    chips('area', [...known.map((value) => ({ value, className: `area ${desk.areaClass(value)}` })), { value: OTHER }], old?.area || area),
    otherArea,
  );
  /** «сайт» and «Сайт» are one area */
  const areaFrom = () => {
    const value = chosen('area');
    if (value !== OTHER) return value;
    const own = written('other');
    return known.find((one) => one.toLowerCase() === own.toLowerCase()) ?? own;
  };

  // The author of a work the client has seen stays, only an owner gives a work to somebody else
  const isShown = record !== null && record.draft !== 'new';
  const mayGive = kind !== 'entry' || Boolean(owner);
  const person = isCopy || !from ? me : from.person;
  const who = () => group(
    kind === 'task' ? 'Кто делает' : 'Кто сделал',
    crew.length > 1 && mayGive
      ? chips('person', crew.map(({ id, name }) => ({ value: id, label: name })), crew.find(({ name }) => name === person)?.id ?? '', kind === 'entry' && isShown)
      : el('p', {}, person),
    kind === 'entry' && isShown && crew.length > 1 && mayGive && el('p', { className: 'quiet' }, 'Клиент видит эту работу. Чтобы поменять автора, сначала скройте её'),
  );

  const hoursInput = el('input', { name: 'hours', inputMode: 'decimal', defaultValue: old?.hours === undefined || isCopy ? '' : numberFormat.format(old.hours), 'aria-label': 'Время в часах', autocomplete: 'off' });
  const noteField = line('note', kind === 'entry' ? 'Почему без времени, для своих' : 'Подпись', old?.note ?? '', kind === 'entry' ? 100 : 200);
  const step = (by: number) => {
    hoursInput.value = numberFormat.format(Math.min(100, Math.max(0, Math.round(((hoursFrom(hoursInput.value) ?? 0) + by) * 10) / 10)));
    isDirty = true;
    drawNote();
  };
  const time = () => el(
    'div',
    { className: 'field' },
    el('span', { className: 'name' }, 'Время, часы'),
    el(
      'div',
      { className: 'time' },
      el('button', { type: 'button', onclick: () => step(-0.1), 'aria-label': 'Меньше' }, '−'),
      hoursInput,
      el('button', { type: 'button', onclick: () => step(0.1), 'aria-label': 'Больше' }, '+'),
    ),
  );

  const need = line('need', `Что нужно от ${client}`, old?.need ?? '', 300, 2);
  const answers = line('answers', `Готовые ответы, каждый с новой строки, до ${MAX_ANSWERS}`, old?.answers?.join('\n') ?? '', 400, 3);
  const needHint = el('p', { className: 'quiet' }, `Пока здесь что-то написано, задача стоит в «Ждём от ${client}»`);

  const title = line('title', 'Название', old?.title ?? '', kind === 'material' ? 100 : 200);
  const text = () => line('text', kind === 'task' ? 'Подробности' : 'Что сделано', old?.text ?? '', kind === 'task' ? 1000 : 3000, 4);
  const day = el('input', { name: 'day', type: 'date', defaultValue: isCopy || !from ? today() : old?.day ?? '' });
  const fields: Record<Kind, () => Child[]> = {
    entry: () => [
      areaField(), title, text(), pictures(),
      el('div', { className: 'pair-of' }, el('label', { className: 'field' }, el('span', {}, 'День'), day), time()),
      noteField, who(), papers(),
    ],
    task: () => [
      title, text(),
      group('Состояние', chips('status', Object.entries(STATUSES).map(([value, label]) => ({ value, label })), old?.status ?? 'doing')),
      need, needHint, answers, areaField(), who(),
      el('div', { className: 'pair-of' }, line('due', 'Срок', old?.due ?? '', 100), line('source', 'Откуда задача', old?.source ?? '', 100)),
    ],
    material: () => [title, noteField, coverSlot, papers(), pictures()],
  };

  // ---------- the lower edge: save, leave, what is going on ----------

  const foot = el('div', { className: 'foot' });
  const note = el('span', { className: 'quiet' });
  const send = el('button', { type: 'submit', className: 'button strong' }, 'Сохранить');
  const button = (label: string, onclick: () => void, className = 'button') => el('button', { type: 'button', className, onclick }, label);
  function drawFoot(isAsking = false) {
    foot.replaceChildren(...present(
      isAsking && el('strong', {}, isBusy ? 'Загрузка ещё идёт. Прервать её?' : 'Сохранить изменения?'),
      (!isAsking || !isBusy) && send,
      isAsking && button(isBusy ? 'Прервать' : 'Не сохранять', () => {
        isStopped = true;
        void end();
      }),
      isAsking ? button('Вернуться', () => drawFoot(), 'button plain') : !isBusy && button('Отменить', leave, 'button plain'),
      !isAsking && note,
      problem,
    ));
    if (isAsking) foot.querySelector('button')!.focus();
  }
  function drawNote() {
    if (kind === 'entry') {
      const hours = hoursFrom(hoursInput.value);
      const mate = crew.find(({ id, name }) => (chosen('person') ? id === chosen('person') : name === person));
      const isPriced = hours && mate?.rate && (!day.value || day.value >= mate.since!);
      note.textContent = isPriced ? `${numberFormat.format(hours)} ч = ${formatMoney(Math.round(hours * mate.rate! * 100) / 100)}. Клиент часы не видит` : 'Клиент часы не видит';
      noteField.hidden = !(hours === 0 || (!isNew && Boolean(old?.note)));
      return;
    }
    if (kind === 'task') {
      const isAsked = chosen('status') === 'waiting' || Boolean(written('need'));
      for (const node of [need, needHint, answers]) node.hidden = !isAsked;
    }
    note.textContent = isShown ? 'Клиент увидит правку, когда вы её покажете' : 'Клиент увидит, когда вы покажете';
  }

  const body = el('fieldset', { className: 'all' }, ...fields[kind]());
  const form = el(
    'form',
    { noValidate: true },
    head(TITLES[kind][isNew ? 0 : 1]),
    el('div', { className: 'fields' }, body),
    foot,
    picker,
  );

  form.addEventListener('input', ({ target }) => {
    if (target === picker) return;
    isDirty = true;
    problem.textContent = '';
    const { name } = target as HTMLInputElement;
    if (name === 'area') {
      otherArea.hidden = chosen('area') !== OTHER;
      if (!otherArea.hidden) otherArea.focus();
    }
    drawNote();
    drawHint();
  });
  // Enter in a field does not send a half-filled form
  form.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || isBusy) return;
    if (event.metaKey || event.ctrlKey) form.requestSubmit();
    else if (event.target instanceof HTMLInputElement) event.preventDefault();
  });

  // Files may be dropped anywhere on the panel: pictures become photos, the rest become files
  const hasFiles = (event: DragEvent) => event.dataTransfer?.types.includes('Files') && kind !== 'task' && !isBusy;
  form.addEventListener('dragover', (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    form.classList.add('over');
  });
  form.addEventListener('dragleave', (event) => {
    if (!form.contains(event.relatedTarget as Node | null)) form.classList.remove('over');
  });
  form.addEventListener('drop', async (event) => {
    form.classList.remove('over');
    if (!hasFiles(event)) return;
    event.preventDefault();
    const files = [...event.dataTransfer!.files];
    const images = files.filter(({ type }) => type.startsWith('image/'));
    if (coverSlot.contains(event.target as Node)) return void setCover(images);
    addFiles(files.filter((file) => !images.includes(file)));
    if (images.length) await addPhotos(images);
  });

  // ---------- saving ----------

  /** What is wrong with the form, with the field to go to */
  function mistake(): [string, HTMLElement | null] | null {
    const at = (name: string) => form.querySelector<HTMLElement>(`[name="${name}"]`);
    if (!written('title')) return ['Напишите название', at('title')];
    if (kind !== 'material' && chosen('area') === OTHER && !written('other')) return ['Напишите своё направление', otherArea];
    if (kind === 'entry') {
      if (!areaFrom()) return ['Выберите направление', at('area')];
      if (!day.value && (isNew || old?.day)) return ['Выберите день', day];
      if (hoursFrom(hoursInput.value) === undefined) return ['Время числом от 0 до 100, например 1,5', hoursInput];
    }
    if (written('answers').split('\n').filter((one) => one.trim()).length > MAX_ANSWERS) return [`Готовых ответов может быть до ${MAX_ANSWERS}`, at('answers')];
    if (written('answers').split('\n').some((one) => one.trim().length > 60)) return ['Готовый ответ может быть до 60 знаков', at('answers')];
    for (const [index, row] of rows.entries()) {
      const [first, second] = rowList.children[index]!.querySelectorAll('input');
      if (row.type === 'file' && !row.name.trim()) return ['Напишите имя файла', first!];
      if (row.type === 'link' && row.title.trim() && !row.url.trim()) return ['Вставьте адрес ссылки', second!];
      if (row.type === 'link' && row.url.trim() && !/^https:\/\/\S+\.\S+$/.test(addressFrom(row.url))) return ['Адрес ссылки должен начинаться с https://', second!];
    }
    return null;
  }

  /** What differs from the record on the server; a new one gets everything that is filled in */
  function changedFields() {
    const values: Record<string, unknown> = { title: written('title') };
    if (kind === 'material') values.note = written('note');
    else Object.assign(values, { text: written('text'), area: areaFrom() });
    if (kind === 'entry') Object.assign(values, { ...(day.value && { day: day.value }), hours: hoursFrom(hoursInput.value), note: noteField.hidden ? '' : written('note') });
    if (kind === 'task') {
      Object.assign(values, {
        status: chosen('status'), need: written('need'), due: written('due'), source: written('source'),
        answers: written('answers').split('\n').map((one) => one.trim()).filter(Boolean),
      });
    }
    if (!record) return Object.fromEntries(Object.entries(values).filter(([, value]) => value !== null && value !== ''));
    const was = record.content as unknown as Record<string, unknown>;
    return Object.fromEntries(Object.entries(values).filter(([name, value]) => JSON.stringify(value) !== JSON.stringify(was[name] ?? (name === 'hours' ? null : name === 'answers' ? [] : ''))));
  }

  class Stopped extends Error {}
  const goOn = () => {
    if (isStopped) throw new Stopped();
  };

  /** Sends what is not in the storage yet. What has been sent is remembered, so a second try goes on from there */
  async function upload() {
    const sides = areItemsChanged ? photos.flatMap(({ now, before }) => [now, before]).filter((side) => side?.file && !side.stored) as Side[] : [];
    const files = areItemsChanged ? rows.filter((row): row is Paper => row.type === 'file' && !row.stored) : [];
    const total = sides.length + files.length;
    let ready = 0;
    const count = () => {
      send.textContent = total > 1 ? `Загружаю: ${ready} из ${total}` : 'Загружаю…';
    };
    if (total) count();
    const queue: (() => Promise<void>)[] = [
      ...sides.map((side) => async () => void (side.stored = await sendPicture(side.file!, desk.ask))),
      ...files.map((row) => async () => void (row.stored = await sendFile(row.file!, desk.ask))),
    ];
    // Two at a time: a large picture takes much memory, and the storage does not like a crowd
    const worker = async () => {
      for (let job = queue.shift(); job; job = queue.shift()) {
        goOn();
        try {
          await job();
        } catch (error) {
          queue.length = 0;
          throw error;
        }
        ready++;
        count();
      }
    };
    await Promise.all([worker(), worker()]);
    if (isCoverChanged && cover && 'url' in cover) cover.stored ??= await sendCover(cover.file, desk.ask);
    goOn();
  }

  const storedSide = (side: Side) => side.stored ?? storedOf(side.kept!);
  function partOf(one: Photo | Paper | Link): { isNew: boolean; part: object } {
    if ('type' in one) {
      if (one.type === 'link') {
        const url = addressFrom(one.url);
        return one.key === url ? { isNew: false, part: { keep: url, title: one.title.trim() } } : { isNew: true, part: { type: 'link', url, title: one.title.trim() } };
      }
      return one.key ? { isNew: false, part: { keep: one.key, name: one.name.trim() } } : { isNew: true, part: { type: 'file', file: one.stored, name: one.name.trim() } };
    }
    const { key, now, before, hadBefore } = one;
    const caption = captionFrom(one.caption);
    if (!key) return { isNew: true, part: { type: 'image', ...storedSide(now), caption, ...(before && { before: storedSide(before) }) } };
    return {
      isNew: Boolean(now.stored ?? before?.stored),
      part: {
        keep: key, caption,
        ...(now.stored && { picture: now.stored }),
        ...(before?.stored ? { before: before.stored } : !before && hadBefore && { before: null }),
      },
    };
  }

  function givenTo() {
    const id = chosen('person');
    return id && crew.find((one) => one.id === id)?.name !== (record ? record.person : me) ? { person: id } : {};
  }

  async function save() {
    // The answer to the creation got lost, the record may be there all the same
    if (!record && isCreateSent) {
      fresh = await desk.ask<Project>('open');
      record = fresh.records.find((one) => one.id === newId) ?? null;
    }
    const fields = changedFields();
    const extra = { ...givenTo(), ...(isCoverChanged && { cover: cover ? ('url' in cover ? cover.stored : cover.file) : null }) };
    // On a material the first link is its main button, so a new one goes before the files
    const links = kind === 'material' && !rows.some((row) => row.type === 'link' && row.key) ? rows.toSorted((a, b) => Number(b.type === 'link') - Number(a.type === 'link')) : rows;
    const list = [...photos, ...links.filter((row) => row.type === 'file' || row.url.trim())];
    if (record && !areItemsChanged && !Object.keys({ ...fields, ...extra }).length) return;

    for (let isFirst = true, isWhole = false; !isWhole; isFirst = false) {
      goOn();
      let added = 0;
      type Sent = { one: Photo | Paper | Link; isLate: boolean; part: object };
      const sent = !areItemsChanged ? [] : list.flatMap((one): Sent[] => {
        const { isNew, part } = partOf(one);
        const isLate = isNew && added++ >= NEW_AT_ONCE;
        // What the server knows already keeps its place and waits for the next turn, the rest comes later
        if (isLate) return one.key ? [{ one, isLate, part: { keep: one.key } }] : [];
        return [{ one, isLate, part }];
      });
      isWhole = !areItemsChanged || (sent.length === list.length && !sent.some(({ isLate }) => isLate));
      const input = { fields: isFirst ? fields : {}, ...(isFirst && extra), ...(areItemsChanged && { items: sent.map(({ part }) => part) }) };
      const id = record?.id ?? newId;
      let stamp: string;
      if (record) {
        const answer = await desk.ask<Project & { stamp: string }>('save', { record: id, stamp: record.stamp, ...input });
        ({ stamp } = answer);
        fresh = answer;
      } else {
        isCreateSent = true;
        ({ stamp } = await desk.ask<{ stamp: string }>('create', { kind, id, ...input }));
        fresh = await desk.ask<Project>('open');
      }
      record = fresh.records.find((one) => one.id === id) ?? null;
      if (isWhole) return;
      // Somebody has already changed what was written here: the rest must not go over it
      if (record?.stamp !== stamp) throw new Refusal(409, '');
      // From now on the server knows these parts by name, in the order they were sent
      const saved = record.kind === 'task' ? [] : record.content.items;
      sent.forEach(({ one, isLate }, index) => {
        one.key = keyOf(saved[index]!);
        if ('type' in one || isLate) return;
        one.hadBefore = Boolean(one.before);
        for (const side of [one.now, one.before]) if (side) delete side.file, delete side.stored;
        const item = saved[index]!;
        if (item.type === 'image') {
          one.now = { ...one.now, kept: item.picture };
          if (item.before) one.before = { ...one.before, kept: item.before };
        }
      });
    }
  }

  /** What has been written must be seen on the page, also when the rest of it failed or was stopped */
  function showSaved() {
    if (!fresh || !record) return;
    const { id, content: { title } } = record;
    const words = !isSaved ? `Сохранилась только часть. Откройте «${title}» и проверьте` : isStopped ? `«${title}» уже сохранено` : undefined;
    desk.renew(fresh, id, isNew && !isStopped, words);
  }
  async function end() {
    removeEventListener('beforeunload', warn);
    await close();
    for (const address of addresses) URL.revokeObjectURL(address);
    showSaved();
  }
  const warn = (event: BeforeUnloadEvent) => {
    if (isDirty || opening) event.preventDefault();
  };

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (isBusy) return;
    const wrong: ReturnType<typeof mistake> = opening ? ['Подождите, фото ещё открываются', null] : mistake();
    if (wrong) {
      drawFoot();
      problem.textContent = wrong[0];
      wrong[1]?.focus();
      return;
    }
    const isSame = !isNew && !areItemsChanged && !isCoverChanged && !Object.keys({ ...changedFields(), ...givenTo() }).length;
    if (isSame) return void end();
    isBusy = true;
    problem.textContent = '';
    body.disabled = true;
    send.disabled = true;
    drawFoot();
    try {
      await upload();
      send.textContent = 'Сохраняю…';
      await save();
      isSaved = true;
      if (isStopped) showSaved();
      else await end();
    } catch (error) {
      if (isStopped) return showSaved();
      isBusy = false;
      body.disabled = false;
      send.disabled = false;
      send.textContent = 'Сохранить';
      drawFoot();
      drawPhotos();
      drawRows();
      send.focus();
      problem.textContent = error instanceof Unfit ? error.message : desk.explain(error, {
        409: 'Пока вы писали, запись изменили. Скопируйте свой текст и обновите страницу',
        ...(error instanceof Refusal && error.problem.startsWith('Такая запись уже есть') && { 400: 'Такая запись за этот день уже есть. Измените название или день' }),
      });
    }
  });

  drawPhotos();
  drawRows();
  drawCover();
  drawFoot();
  openSide(TITLES[kind][isNew ? 0 : 1], form, () => {
    if (!isDirty && !opening) {
      removeEventListener('beforeunload', warn);
      return true;
    }
    drawFoot(true);
    return false;
  });
  addEventListener('beforeunload', warn);
  drawNote();
  drawHint();
  if (toPhotos) drop.focus();
  else form.querySelector<HTMLElement>(kind === 'entry' && isNew ? '[name=area]' : '[name=title]')?.focus();
}

// ---------- what to show to the client ----------

/** The person sees the whole list and takes off what is too early; nothing is shown before that */
export function openShow(desk: Desk, records: AnyRecord[]) {
  const data = desk.data();
  const chosen = new Set(records.map(({ id }) => id));
  const entriesOf = (week: string) => data.records.filter((one) => one.week === week);
  const groups = [
    ...data.weeks.map(({ from, payment }) => {
      const list = records.filter((one) => one.week === from);
      return { name: formatWeek(from), list, sum: list.length === entriesOf(from).length ? payment?.amount ?? null : null };
    }),
    { name: 'Задачи', list: records.filter(({ kind }) => kind === 'task'), sum: null },
    { name: 'Материалы', list: records.filter(({ kind }) => kind === 'material'), sum: null },
  ].filter(({ list }) => list.length);

  let isSending = false;
  const problem = el('p', { className: 'problem', role: 'alert' });
  const warning = el('p', { className: 'quiet' });
  const send = el('button', { type: 'submit', className: 'button strong' });
  const check = (label: Child[], onchange: (isOn: boolean) => void, className = 'check') => {
    const box = el('input', { type: 'checkbox', onchange: () => onchange(box.checked) });
    return { box, row: el('label', { className }, box, ...label) };
  };
  const drawers: (() => void)[] = [];
  const draw = () => {
    for (const one of drawers) one();
    send.textContent = `Показать (${chosen.size})`;
    send.disabled = !chosen.size;
    const parted = data.weeks.filter(({ from, payment }) => {
      const hidden = entriesOf(from).filter(({ draft }) => draft === 'new');
      return payment?.status === 'ready' && hidden.some(({ id }) => chosen.has(id)) && hidden.some(({ id }) => !chosen.has(id));
    });
    warning.textContent = parted.length
      ? `Готово к оплате, но покажется не целиком: ${parted.map(({ from }) => formatWeek(from)).join(', ')}. Сумму клиент увидит, когда будет показана вся неделя`
      : '';
  };
  const lists = groups.map(({ name, list, sum }) => {
    const all = check([el('span', {}, name), sum !== null && el('span', {}, formatMoney(sum))], (isOn) => {
      for (const { id } of list) isOn ? chosen.add(id) : chosen.delete(id);
      draw();
    }, 'check all');
    drawers.push(() => {
      const count = list.filter(({ id }) => chosen.has(id)).length;
      all.box.checked = count === list.length;
      all.box.indeterminate = count > 0 && count < list.length;
    });
    const rows = list.map((record) => {
      const { id, kind, draft, content } = record;
      const one = check([
        el(
          'span',
          {},
          content.title,
          draft === 'changed' && el('span', { className: 'quiet' }, ', новый вариант'),
          kind === 'entry' && content.hours === undefined && el('span', { className: 'wrong' }, ', время не записано'),
        ),
      ], (isOn) => {
        isOn ? chosen.add(id) : chosen.delete(id);
        draw();
      });
      drawers.push(() => (one.box.checked = chosen.has(id)));
      return one.row;
    });
    return el('div', { className: 'checks' }, all.row, ...rows);
  });

  const form = el(
    'form',
    { noValidate: true },
    head('Показать клиенту'),
    el('div', { className: 'fields' }, el('p', { className: 'quiet' }, 'Клиент увидит отмеченное сразу, по своей ссылке'), ...lists),
    el('div', { className: 'foot' }, send, el('button', { type: 'button', className: 'button plain', onclick: leave }, 'Отменить'), warning, problem),
  );
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (send.disabled) return;
    const shown = records.filter(({ id }) => chosen.has(id));
    isSending = true;
    send.disabled = true;
    send.textContent = 'Показываю…';
    problem.textContent = '';
    try {
      const isDone = await desk.publish(shown, form);
      isSending = false;
      if (!isDone) return draw();
      await close();
      desk.say(`Показано клиенту: ${plural(shown.length, 'запись', 'записи', 'записей')}`);
    } catch (error) {
      isSending = false;
      draw();
      problem.textContent = desk.explain(error, { 409: 'Пока список был открыт, что-то изменилось. Обновите страницу и посмотрите ещё раз' });
    }
  });
  draw();
  openSide('Показать клиенту', form, () => !isSending);
  send.focus();
}
