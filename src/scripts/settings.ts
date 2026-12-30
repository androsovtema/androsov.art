// The panel where a project is started and changed by hand: its name, the client, who works on it and for how much.
// Loaded for the team only, together with the panel of the editor
import { close, head, leave, line, openSide, today } from './editor';
import { el, type Mate, numberFormat, present, type Project, Refusal } from './kit';
import type { Ask } from './upload';

interface Person {
  id: string;
  name: string;
}
export interface Door {
  ask: Ask;
  explain: (error: unknown, special?: Record<number, string>) => string;
  /** Whom the person who has signed in works with, this person first */
  people: Person[];
}
/** The project as it is now */
export interface Current {
  name: string;
  client: string;
  crew: Mate[];
  me: string;
  /** Notes for the agents */
  context: string;
  /** Those whose records are here cannot leave */
  authors: Set<string>;
  /** The client reads something here already */
  isSeen: boolean;
}

const MAX_RATE = 10_000;
const FIRST_DAY = '2000-01-01';

/** null: nobody has written it; undefined: this is not a sum */
function rateFrom(words: string) {
  const text = words.replace(/[\s$]/g, '').replace(',', '.');
  if (!text) return null;
  const rate = Number(text);
  return rate >= 0 && rate <= MAX_RATE ? Math.round(rate * 100) / 100 : undefined;
}

/** One person: whether they are in the project, the rate and the day a new rate counts from */
function mateView({ id, name }: Person, { now, isMe, isAlone }: { now: Current | null; isMe: boolean; isAlone: boolean }) {
  const old = now?.crew.find((one) => one.id === id);
  const isStuck = isMe || Boolean(old && now!.authors.has(name));
  const box = el('input', { type: 'checkbox', defaultChecked: isMe || Boolean(old), disabled: isStuck });
  const rate = el('input', {
    inputMode: 'decimal', autocomplete: 'off', maxLength: 12, defaultValue: old?.rate == null ? '' : numberFormat.format(old.rate),
    'aria-label': `Ставка, долларов в час: ${name}`,
  });
  const since = el('input', { type: 'date', defaultValue: today(), min: FIRST_DAY, max: today(), 'aria-label': `С какого дня новая ставка: ${name}` });
  const price = el('span', { className: 'price' }, rate, el('span', { className: 'quiet' }, '$ в час'));
  const later = el('label', { className: 'later' }, el('span', { className: 'quiet' }, 'Новая ставка с'), since);
  const isNewRate = () => old?.rate != null && rateFrom(rate.value) !== old.rate;
  const draw = () => {
    price.hidden = !box.checked;
    later.hidden = !box.checked || !isNewRate();
  };
  const row = el(
    'li',
    {},
    isAlone ? el('span', {}, name) : el('label', { className: 'check' }, box, el('span', {}, name, isMe && el('span', { className: 'quiet' }, ', это вы'))),
    price,
    later,
  );
  draw();

  function mistake(): [string, HTMLElement] | null {
    if (!box.checked) return null;
    const value = rateFrom(rate.value);
    if (value === undefined) return [`Ставка числом от 0 до ${numberFormat.format(MAX_RATE)}, например 25`, rate];
    if (value === null && old?.rate != null) return [`Напишите ставку: ${name}`, rate];
    if (isNewRate() && !(since.value >= FIRST_DAY && since.value <= today())) return ['Проверьте день: новая ставка начинается сегодня или раньше', since];
    return null;
  }
  /** What the server has to change about this person */
  function change() {
    const value = rateFrom(rate.value);
    const isPriced = value !== null && value !== (old?.rate ?? null);
    if (!box.checked) return old ? { gone: id } : {};
    return !old || isPriced ? { mate: { id, ...(isPriced && { rate: value, ...(old?.rate != null && { since: since.value }) }) } } : {};
  }
  return { name, row, draw, mistake, change, isNewRate: () => box.checked && isNewRate(), isNewcomer: () => !isMe && !old && box.checked };
}

/** `now`: the project to change, null for a new one. `done` gets the answer of the server; for a new project its name in the address */
export function openProject(door: Door, now: Current | null, done: (answer: Project | string) => void) {
  const label = now ? 'Настройки проекта' : 'Новый проект';
  // One more try after a lost answer must not make a second project
  const id = crypto.randomUUID();
  const mine = now ? now.crew.find(({ name }) => name === now.me)?.id : door.people[0]?.id;
  const people: Person[] = [...(now?.crew ?? []), ...door.people.filter((one) => !now?.crew.some((mate) => mate.id === one.id))];
  const mates = people.map((person) => mateView(person, { now, isMe: person.id === mine, isAlone: people.length === 1 }));
  let isDirty = false;
  let isBusy = false;
  /** Sent, but nobody knows whether it has got through: only the very same request may go again, so the fields are closed */
  let unsure: object | null = null;

  const name = line('name', 'Название', now?.name ?? '', 80);
  const client = line('client', 'Клиент', now?.client ?? '', 60);
  const context = line('context', 'Заметки для агентов', now?.context ?? '', 4000, 4);
  const noted = () => context.querySelector('textarea')!.value.trim();
  const written = (field: HTMLElement) => field.querySelector('input')!.value.replace(/\s+/g, ' ').trim();
  const rights = el('p', { className: 'quiet', hidden: true });
  const recount = el('p', { className: 'quiet', hidden: true }, 'Работы с этого дня пересчитаются по новой ставке. Оплаченные недели останутся как есть');
  const problem = el('p', { className: 'problem', role: 'alert' });
  const send = el('button', { type: 'submit', className: 'button strong' });
  const foot = el('div', { className: 'foot' });
  const words = now ? 'Сохранить' : 'Создать проект';
  const button = (label: string, onclick: () => void, className = 'button') => el('button', { type: 'button', className, onclick }, label);
  function drawFoot(isAsking = false) {
    send.textContent = isBusy ? (now ? 'Сохраняю…' : 'Создаю…') : words;
    send.disabled = isBusy;
    foot.replaceChildren(...present(
      isAsking && el('strong', {}, now ? 'Сохранить изменения?' : 'Создать этот проект?'),
      send,
      isAsking && button(now ? 'Не сохранять' : 'Не создавать', end),
      isAsking ? button('Вернуться', () => drawFoot(), 'button plain') : !isBusy && button('Отменить', leave, 'button plain'),
      !isAsking && el('span', { className: 'quiet' }, !now ? 'Клиент увидит проект, когда вы дадите ему ссылку' : now.isSeen ? 'Название и имя клиента он увидит сразу' : 'Клиент пока ничего не видит'),
      problem,
    ));
    if (isAsking) send.focus();
  }

  const body = el(
    'fieldset',
    { className: 'all' },
    name,
    el('div', { className: 'field' }, client, el('p', { className: 'quiet' }, 'Компания или имя. На странице будет «Ждём от …»')),
    el(
      'fieldset',
      { className: 'field' },
      el('legend', {}, people.length > 1 ? 'Кто работает и ставка' : 'Ставка'),
      el('ul', { className: 'mates' }, ...mates.map(({ row }) => row)),
      rights,
      recount,
      el('p', { className: 'quiet' }, 'Клиент ставок не видит. Без ставки сумма недели не посчитается'),
    ),
    el('div', { className: 'field' }, context, el('p', { className: 'quiet' }, 'Где лежат файлы и таблицы, что важно знать. Клиент этого не видит')),
  );
  const form = el('form', { noValidate: true }, head(label), el('div', { className: 'fields' }, body), foot);
  form.addEventListener('input', () => {
    isDirty = true;
    problem.textContent = '';
    for (const { draw } of mates) draw();
    recount.hidden = !mates.some((mate) => mate.isNewRate());
    const newcomers = mates.filter((mate) => mate.isNewcomer()).map((mate) => mate.name);
    rights.hidden = !newcomers.length;
    rights.textContent = `${newcomers.join(', ')}: права будут как у вас, включая ставки, оплату и показ клиенту`;
  });

  function mistake(): [string, HTMLElement] | null {
    if (!written(name)) return ['Напишите название проекта', name.querySelector('input')!];
    if (!written(client)) return ['Напишите, кто клиент', client.querySelector('input')!];
    return mates.map((mate) => mate.mistake()).find((one) => one !== null) ?? null;
  }
  function changes() {
    const own = mates.map((mate) => mate.change());
    const crew = own.flatMap(({ mate }) => mate ?? []);
    const gone = own.flatMap(({ gone }) => gone ?? []);
    return {
      ...(written(name) !== now?.name && { name: written(name) }),
      ...(written(client) !== now?.client && { client: written(client) }),
      ...(noted() !== (now?.context ?? '') && { context: noted(), ...(now && { context_was: now.context }) }),
      ...(crew.length && { crew }),
      ...(gone.length && { gone }),
    };
  }

  const warn = (event: BeforeUnloadEvent) => {
    if (isDirty) event.preventDefault();
  };
  async function end() {
    removeEventListener('beforeunload', warn);
    await close();
  }

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (isBusy) return;
    const wrong = unsure ? null : mistake();
    if (wrong) {
      drawFoot();
      problem.textContent = wrong[0];
      wrong[1].focus();
      return;
    }
    const input = unsure ?? changes();
    if (!Object.keys(input).length) return void end();
    isBusy = true;
    problem.textContent = '';
    body.disabled = true;
    drawFoot();
    try {
      const answer = now ? await door.ask<Project>('settings', input) : (await door.ask<{ slug: string }>('start', { id, ...input })).slug;
      await end();
      done(answer);
    } catch (error) {
      isBusy = false;
      // 409 for a new project: the first attempt is still on its way
      const isRefused = error instanceof Refusal && error.status < 500 && (now !== null || error.status !== 409);
      unsure = isRefused ? null : input;
      body.disabled = !isRefused;
      drawFoot();
      send.focus();
      problem.textContent = isRefused
        ? door.explain(error, { 409: 'Проект уже изменили. Скопируйте, что написали, и обновите страницу' })
        : 'Ответ не пришёл. Проверьте интернет и нажмите ещё раз, дважды не сохранится';
    }
  });

  drawFoot();
  openSide(label, form, () => {
    // The answer decides what happened, so the panel waits for it
    if (isBusy) return false;
    if (isDirty && Object.keys(changes()).length) {
      drawFoot(true);
      return false;
    }
    removeEventListener('beforeunload', warn);
    return true;
  });
  addEventListener('beforeunload', warn);
  name.querySelector('input')!.focus();
}
