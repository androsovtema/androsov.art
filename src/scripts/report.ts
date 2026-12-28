// Client report page. The key lives after # in the address, so it never reaches the hosting logs.
// The function is pinned next to its database: it makes several queries per request.
const API = 'https://zytkbostxlepwrhpmgpo.supabase.co/functions/v1/report?forceFunctionRegion=eu-west-2';
/** Picture addresses live for an hour, renew them a little earlier */
const FRESH_MS = 50 * 60 * 1000;

type Size = [number, number];
type Item =
  | { type: 'image'; file: string; size: Size; caption: string }
  | { type: 'compare'; before: string; after: string; beforeSize: Size; afterSize: Size; caption: string }
  | { type: 'link'; url: string; title: string };
type Picture = Exclude<Item, { type: 'link' }>;
interface Section {
  title: string;
  text: string;
  hours: number;
  items: Item[];
}
interface Comment {
  id: string;
  section: string;
  file: string | null;
  x: number | null;
  y: number | null;
  author: string;
  body: string;
  created_at: string;
  done_at: string | null;
}
interface Week {
  id: string;
  date_from: string;
  date_to: string;
  sections: Section[];
  comments: Comment[];
}
interface Shot {
  section: Section;
  item: Picture;
  /** the delivered picture, the one that takes marks */
  file: string;
  thumbs: HTMLElement;
}

const root = document.querySelector<HTMLElement>('#report')!;
const viewer = document.querySelector<HTMLDialogElement>('#viewer')!;
const key = location.hash.slice(1);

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

class Refusal extends Error {
  constructor(readonly status: number) {
    super(`status ${status}`);
  }
}

async function ask<T>(action: string, input: object = {}): Promise<T> {
  const response = await fetch(API, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action, key, ...input }),
  });
  if (!response.ok) throw new Refusal(response.status);
  return response.json();
}

const dayRange = new Intl.DateTimeFormat('ru', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
const moment = new Intl.DateTimeFormat('ru', { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' });
const number = new Intl.NumberFormat('ru', { maximumFractionDigits: 1 });

const formatWeek = (week: Week) =>
  dayRange.formatRange(new Date(week.date_from), new Date(week.date_to)).replace(/\s?г\.$/, '');
const formatHours = (hours: number) => `${number.format(hours)} ч`;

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

// ---------- picture addresses ----------

const addresses = new Map<string, { at: number; files: Promise<Record<string, string>> }>();

function picturesOf(week: Week, maxAge = FRESH_MS) {
  const known = addresses.get(week.id);
  if (known && Date.now() - known.at < maxAge) return known.files;
  const files = ask<{ pictures: Record<string, string> }>('pictures', { week: week.id }).then((answer) => answer.pictures);
  files.catch(() => addresses.delete(week.id));
  addresses.set(week.id, { at: Date.now(), files });
  return files;
}

function picture(week: Week, file: string, [width, height]: Size, alt: string, lazy = true) {
  const image = el('img', { width, height, alt, loading: lazy ? 'lazy' : 'eager', decoding: 'async', draggable: false });
  const show = async (maxAge?: number) => {
    const files = await picturesOf(week, maxAge).catch(() => null);
    if (files?.[file]) image.src = files[file];
  };
  let retried = 0;
  image.addEventListener('error', () => {
    // The address has expired while the page was open
    if (retried++ < 2) show(30_000);
  });
  show();
  return image;
}

// ---------- comments ----------

const commentsOn = (week: Week, section: Section, file: string) =>
  week.comments.filter((comment) => comment.section === section.title && comment.file === file);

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
        `${comment.author}, ${moment.format(new Date(comment.created_at))}`,
        comment.done_at && el('span', { className: 'status' }, 'сделано'),
      ),
      note && el('p', { className: 'quiet' }, note),
      el('p', { className: 'body' }, comment.body),
    ),
  );
}

function commentForm(options: {
  week: Week;
  section: Section;
  place: () => { file: string; x: number; y: number } | null;
  onSent: (comment: Comment) => void;
  onCancel: () => void;
}) {
  const author = el('input', { name: 'name', required: true, maxLength: 60, autocomplete: 'name', value: rememberedName() });
  const body = el('textarea', { name: 'comment', required: true, maxLength: 2000, rows: 4 });
  const send = el('button', { type: 'submit', className: 'main' }, 'Отправить');
  const cancel = el('button', { type: 'button', onclick: options.onCancel }, 'Отменить');
  const problem = el('p', { className: 'problem', role: 'alert' });
  const form = el(
    'form',
    { className: 'form' },
    el('label', {}, 'Имя', author),
    el('label', {}, 'Комментарий', body),
    el('div', { className: 'actions' }, send, cancel),
    problem,
  );

  body.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) form.requestSubmit();
  });
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (send.disabled) return;
    if (!author.value.trim() || !body.value.trim()) {
      problem.textContent = 'Напишите имя и комментарий';
      return;
    }
    send.disabled = true;
    send.textContent = 'Отправляю…';
    problem.textContent = '';
    try {
      const { comment } = await ask<{ comment: Comment }>('comment', {
        week: options.week.id,
        section: options.section.title,
        author: author.value,
        body: body.value,
        ...options.place(),
      });
      rememberName(author.value.trim());
      options.week.comments.push(comment);
      body.value = '';
      options.onSent(comment);
    } catch (error) {
      problem.textContent =
        error instanceof Refusal && error.status === 429
          ? 'Слишком много комментариев подряд. Подождите минуту и отправьте ещё раз'
          : 'Не отправилось. Текст на месте, проверьте интернет и отправьте ещё раз';
    } finally {
      send.disabled = false;
      send.textContent = 'Отправить';
    }
  });

  return {
    form,
    focus: () => (author.value ? body : author).focus(),
    isDirty: () => Boolean(body.value.trim()),
  };
}

// ---------- viewer ----------

const at = (x: number, y: number) => `left:${x}%;top:${y}%`;

function drawThumbMarks(week: Week, shot: Shot) {
  shot.thumbs.replaceChildren(
    ...commentsOn(week, shot.section, shot.file).map((comment) =>
      el('span', { className: comment.done_at ? 'dot done' : 'dot', style: at(comment.x!, comment.y!) }),
    ),
  );
  const count = shot.thumbs.childElementCount;
  shot.thumbs.closest('button')?.setAttribute(
    'aria-label',
    `Открыть картинку ${shot.item.caption}${count ? `, комментариев: ${count}` : ''}`,
  );
}

let leaveViewer = () => {};

function openViewer(week: Week, shots: Shot[], start: number, startBefore = false) {
  let index = start;
  let dirty = () => false;
  const mayLeave = () => !dirty() || confirm('Комментарий не отправлен. Уйти без него?');

  function show(before = false, fresh?: Comment) {
    const shot = shots[index];
    const { item, section } = shot;
    const comments = commentsOn(week, section, shot.file);
    let draft: { x: number; y: number } | null = null;
    dirty = () => false;

    const file = before && item.type === 'compare' ? item.before : shot.file;
    const size = item.type === 'image' ? item.size : before ? item.beforeSize : item.afterSize;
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
          items[order].scrollIntoView({ block: 'nearest' });
          items[order].focus();
        },
      }, String(order + 1)),
    );
    items.forEach((node, order) => {
      const light = (on: boolean) => () => marks[order].classList.toggle('lit', on);
      node.addEventListener('pointerenter', light(true));
      node.addEventListener('pointerleave', light(false));
      node.addEventListener('focus', light(true));
      node.addEventListener('blur', light(false));
    });

    const surface = el('button', {
      type: 'button',
      className: 'surface',
      'aria-label': before ? 'Показать картинку «после»' : 'Поставить метку. Стрелки двигают её',
    }, picture(week, file, size, item.caption, false));

    const { form, focus, isDirty } = commentForm({
      week,
      section,
      place: () => draft && { file: shot.file, ...draft },
      onSent: (comment) => {
        drawThumbMarks(week, shot);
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
      place(draft.x + step[0], draft.y + step[1]);
    });

    const move = (step: number) => () => go(step);
    const version = (label: string, value: boolean) =>
      el('button', {
        type: 'button',
        'aria-pressed': String(before === value),
        onclick: () => before !== value && mayLeave() && show(value),
      }, label);

    viewer.replaceChildren(
      el(
        'header',
        {},
        el('p', {}, `${index + 1} из ${shots.length}`),
        item.type === 'compare' && el('div', { className: 'versions' }, version('до', true), version('после', false)),
        el(
          'div',
          { className: 'actions' },
          el('button', { type: 'button', disabled: index === 0, onclick: move(-1), 'aria-label': 'Предыдущая картинка' }, '[←]'),
          el('button', { type: 'button', disabled: index === shots.length - 1, onclick: move(1), 'aria-label': 'Следующая картинка' }, '[→]'),
          el('button', { type: 'button', onclick: () => leaveViewer(), 'aria-label': 'Закрыть' }, '[×]'),
        ),
      ),
      el(
        'div',
        { className: 'stage' },
        el('div', { className: 'frame', style: `--w:${size[0]};--h:${size[1]}` }, surface, ...(before ? [] : [...marks, draftMark])),
      ),
      el(
        'aside',
        {},
        el('p', {}, section.title),
        item.caption && el('p', { className: 'quiet' }, item.caption),
        items.length > 0 && el('ol', { className: 'comments' }, ...items),
        hint,
        form,
      ),
    );
    if (fresh) items[comments.indexOf(fresh)]?.focus();
  }

  function go(step: number) {
    if (!shots[index + step] || !mayLeave()) return;
    index += step;
    show();
  }

  viewer.onkeydown = (event) => {
    if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement) return;
    if (event.key === 'ArrowLeft') go(-1);
    if (event.key === 'ArrowRight') go(1);
  };
  viewer.oncancel = (event) => {
    event.preventDefault();
    leaveViewer();
  };
  // The phone's Back button closes the picture, not the report
  leaveViewer = () => {
    if (mayLeave()) history.back();
  };
  show(startBefore);
  history.pushState({ viewer: true }, '');
  viewer.showModal();
  document.documentElement.classList.add('locked');
}

addEventListener('popstate', () => {
  if (!viewer.open) return;
  viewer.close();
  viewer.replaceChildren();
  document.documentElement.classList.remove('locked');
});

// ---------- report ----------

function sectionView(week: Week, section: Section, shots: Shot[]) {
  const thumb = (item: Picture, file: string, size: Size, label: string, before = false) => {
    const marks = el('span', { className: 'dots' });
    const button = el(
      'button',
      { type: 'button', className: 'thumb', style: `--w:${size[0]};--h:${size[1]}` },
      picture(week, file, size, ''),
      marks,
    );
    if (before) {
      const index = shots.length;
      button.setAttribute('aria-label', `Открыть старую версию: ${item.caption}`);
      button.onclick = () => openViewer(week, shots, index, true);
    } else {
      const shot = { section, item, file, thumbs: marks };
      const index = shots.push(shot) - 1;
      button.onclick = () => openViewer(week, shots, index);
      drawThumbMarks(week, shot);
    }
    return el('figure', {}, button, label && el('figcaption', { className: 'quiet' }, label));
  };

  // Captions like 2.3 mean post 2, frame 3: frames of one post stand together
  const pictures = section.items.filter((item) => item.type !== 'link');
  const isSeries = pictures.length > 0 && pictures.every((item) => /^\d+\.\d+$/.test(item.caption));
  const gallery = el('div', { className: isSeries ? 'gallery series' : 'gallery' });
  if (isSeries) {
    const posts = Map.groupBy(pictures, (item) => item.caption.split('.')[0]);
    for (const post of posts.values()) {
      gallery.append(el('div', { className: 'post' }, ...post.map((item) =>
        item.type === 'image'
          ? thumb(item, item.file, item.size, item.caption)
          : thumb(item, item.after, item.afterSize, item.caption),
      )));
    }
  } else {
    for (const item of pictures) {
      gallery.append(
        item.type === 'image'
          ? thumb(item, item.file, item.size, item.caption)
          : el(
              'div',
              { className: 'compare' },
              thumb(item, item.before, item.beforeSize, 'до', true),
              thumb(item, item.after, item.afterSize, 'после'),
              item.caption && el('p', { className: 'quiet' }, item.caption),
            ),
      );
    }
  }

  const links = section.items.flatMap((item) =>
    item.type === 'link' && item.url.startsWith('https://')
      ? [el('p', {}, el('span', { 'aria-hidden': 'true' }, '[↗]: '), el('a', { href: item.url, target: '_blank', rel: 'noopener noreferrer' }, item.title))]
      : [],
  );

  // Comments on the block itself, and on pictures that were later taken out of it
  const files = new Set(pictures.map((item) => (item.type === 'image' ? item.file : item.after)));
  const list = el('ol', { className: 'comments' });
  const addButton = el('button', { type: 'button', className: 'add' }, 'Комментарий к блоку');
  const drawList = () =>
    list.replaceChildren(
      ...week.comments
        .filter((comment) => comment.section === section.title && !(comment.file && files.has(comment.file)))
        .map((comment) => commentView(comment, undefined, comment.file ? 'К картинке, которой здесь больше нет' : undefined)),
    );
  drawList();
  const close = () => {
    form.hidden = true;
    addButton.hidden = false;
    addButton.focus();
  };
  const { form, focus } = commentForm({
    week,
    section,
    place: () => null,
    onSent: () => {
      drawList();
      close();
    },
    onCancel: close,
  });
  form.hidden = true;
  addButton.onclick = () => {
    form.hidden = false;
    addButton.hidden = true;
    focus();
  };

  return el(
    'section',
    {},
    el(
      'div',
      { className: 'about' },
      el('h3', {}, section.title),
      section.hours > 0 && el('p', { className: 'quiet' }, formatHours(section.hours)),
      section.text && el('p', { className: 'text' }, section.text),
      ...links,
      list,
      addButton,
      form,
    ),
    pictures.length > 0 && gallery,
  );
}

function weekView(week: Week, open: boolean) {
  const hours = week.sections.reduce((sum, section) => sum + section.hours, 0);
  const node = el(
    'details',
    { className: 'week', open },
    el(
      'summary',
      {},
      el('h2', {}, formatWeek(week)),
      hours > 0 && el('span', { className: 'quiet' }, formatHours(hours)),
    ),
  );
  // Older weeks are built, and their pictures requested, only when opened
  let built = false;
  const build = () => {
    if (built || !node.open) return;
    built = true;
    const shots: Shot[] = [];
    node.append(...week.sections.map((section) => sectionView(week, section, shots)));
  };
  node.addEventListener('toggle', build);
  build();
  return node;
}

async function start() {
  try {
    if (!key) throw new Refusal(404);
    const report = await ask<{ client: string; weeks: Week[]; pictures: Record<string, string> }>('open');
    const [latest] = report.weeks;
    if (latest) addresses.set(latest.id, { at: Date.now(), files: Promise.resolve(report.pictures) });
    root.replaceChildren(
      el(
        'header',
        {},
        el('h1', {}, report.client),
        el('p', { className: 'quiet' }, latest
          ? 'Чтобы оставить комментарий, откройте картинку и нажмите на нужное место'
          : 'Здесь появятся работы за неделю'),
      ),
      ...report.weeks.map((week, index) => weekView(week, index === 0)),
    );
  } catch (error) {
    const isRefused = error instanceof Refusal && error.status === 404;
    root.replaceChildren(
      el('p', {}, isRefused ? 'Ссылка не открывается. Проверьте, что она скопирована целиком' : 'Не удалось загрузить страницу'),
      ...(isRefused ? [] : [el('button', { type: 'button', onclick: () => location.reload() }, 'Загрузить ещё раз')]),
    );
  } finally {
    root.removeAttribute('aria-busy');
  }
}

addEventListener('hashchange', () => location.reload());
start();
