// Project pages from the command line. Needs .env with SUPABASE_URL and SUPABASE_SECRET_KEY.
// Run without arguments to see the commands. What a client reads changes only with `publish`.
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import sharp from 'sharp';

const HELP = `
  push <папка> [--check | --force]    отправить project.json черновиком (--check: только проверить,
                                      --force: затереть и то, что правили на странице, и настройки проекта)
  status <проект>                     что ждёт публикации
  publish <проект> <что>...           показать клиенту: all, неделя ГГГГ-ММ-ДД или имена записей
  unpublish <проект> <имя>...         убрать записи у клиента, черновик остаётся
  manage <проект>                     ссылка для своих: управление проектом на странице, живёт 30 дней
  preview <проект>                    ссылка на просмотр с черновиками, живёт 7 дней
  link <проект> [ГГГГ-ММ-ДД]          ссылка клиента: на весь проект или на одну неделю
  links <проект>                      какие ссылки есть
  unlink <id ссылки>                  отключить ссылку
  comments [проект] [--all]           комментарии: открытые или все
  done <id комментария> [--undo]      отметить сделанным или вернуть
  pay <проект> <неделя> <статус>      not_ready, ready; --undo снимает отметку «Оплачено»
  rules <файл> [проект]               правила для агентов: общие или одного проекта
  people                              кто может войти через Google
  invite <человек> <почта>            впустить: войти сможет только эта почта Google
  uninvite <человек>                  закрыть вход: человек и его агенты теряют доступ сразу
  backup <папка>                      копия базы и новых файлов на этот компьютер вместо прежней копии
  restore <папка> <копия.json>        вернуть копию в пустую базу
`;
const LIMIT_BYTES = 50 * 1024 * 1024;
const VIEW_SIDE = 1800;
const THUMB_SIDE = 520;
const TYPES = {
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf', '.zip': 'application/zip',
};
const TASK_STATUSES = ['doing', 'next', 'waiting', 'paused', 'done'];

class Problem extends Error {}
const check = (condition, message) => {
  if (!condition) throw new Problem(message);
};

try {
  process.loadEnvFile(new URL('../.env', import.meta.url));
} catch {
  // the variables may already be set
}
const page = process.env.PROJECT_PAGE ?? 'https://androsov.art/project/';

// ---------- database ----------

async function api(route, { method = 'GET', headers = {}, body } = {}) {
  const { SUPABASE_URL, SUPABASE_SECRET_KEY } = process.env;
  check(SUPABASE_URL && SUPABASE_SECRET_KEY, 'Нет SUPABASE_URL или SUPABASE_SECRET_KEY в .env');
  const isJson = body !== undefined && !Buffer.isBuffer(body);
  const response = await fetch(SUPABASE_URL + route, {
    method,
    headers: { apikey: SUPABASE_SECRET_KEY, ...(isJson && { 'Content-Type': 'application/json' }), ...headers },
    body: isJson ? JSON.stringify(body) : body,
  });
  const text = await response.text();
  check(response.ok, `Supabase ответил ${response.status}: ${text}`);
  return text ? JSON.parse(text) : null;
}
const table = (name, query) => `/rest/v1/${name}?${new URLSearchParams(query)}`;
const select = (name, query) => api(table(name, query));
const patch = (name, query, body) =>
  api(table(name, query), { method: 'PATCH', body, headers: { Prefer: 'return=representation' } });
const insert = (name, body) =>
  api(`/rest/v1/${name}`, { method: 'POST', body, headers: { Prefer: 'return=representation' } });
const upsert = (name, on_conflict, body) =>
  api(table(name, { on_conflict }), {
    method: 'POST', body, headers: { Prefer: 'return=representation,resolution=merge-duplicates' },
  });

/** Storage drops the connection when files come too fast. Only for requests that are safe to repeat */
async function patiently(request, attempts = 5) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await request();
    } catch (error) {
      if (attempt === attempts) throw error;
      await sleep(1000 * 2 ** (attempt - 1));
    }
  }
}

const isDate = (value) => /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value));
const isUuid = (value) => /^[0-9a-f-]{36}$/.test(value ?? '');
const isSlug = (value) => /^[a-z0-9-]{1,80}$/.test(value ?? '');

function mondayOf(day) {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7));
  return date.toISOString().slice(0, 10);
}

/** Everything a copy holds, each table after the ones it points to, with the order for reading page by page */
const TABLES = {
  people: 'id', projects: 'id', members: 'project_id,person_id', rates: 'project_id,person_id,from_day', records: 'id',
  project_links: 'id', record_comments: 'id', payments: 'project_id,week', agent_rules: 'id', journal: 'id',
};

/** The database gives at most a thousand rows at once */
async function readAll(name) {
  const rows = [];
  for (;;) {
    const page = await select(name, { order: TABLES[name], offset: rows.length, limit: 1000 });
    if (!page.length) return rows;
    rows.push(...page);
  }
}

/** Somebody may be writing meanwhile: two equal readings in a row are one moment */
async function readBase() {
  let last;
  for (let attempt = 0; attempt < 10; attempt++) {
    const tables = {};
    for (const name of Object.keys(TABLES)) tables[name] = await readAll(name);
    if (isDeepStrictEqual(tables, last)) return tables;
    last = tables;
  }
  throw new Problem('Базу всё время меняют, копия не получилась. Повтори через несколько минут');
}

/** An interrupted writing must not look like a finished file */
async function writeWhole(folder, name, data) {
  const unfinished = path.join(folder, `${name}.part`);
  await writeFile(unfinished, data);
  await rename(unfinished, path.join(folder, name));
}

async function storedFiles(folder) {
  const files = [];
  for (;;) {
    const page = await api('/storage/v1/object/list/projects', {
      method: 'POST', body: { prefix: folder, limit: 1000, offset: files.length, sortBy: { column: 'name', order: 'asc' } },
    });
    if (!page.length) return files;
    files.push(...page.map(({ name }) => name));
  }
}

async function eachOf(list, work, workers = 6) {
  const queue = [...list];
  await Promise.all(Array.from({ length: workers }, async () => {
    while (queue.length) await work(queue.shift());
  }));
}

async function findProject(slug) {
  check(slug, 'Укажи проект');
  const [project] = await select('projects', { slug: `eq.${slug}` });
  check(project, `Проекта «${slug}» нет`);
  return project;
}

// ---------- files ----------

/** Files are named by their content, so a new version never overwrites what is already published */
class Files {
  ready = new Map();

  constructor(folder) {
    this.folder = folder;
  }

  keep(data, extension) {
    const name = createHash('sha256').update(data).digest('hex').slice(0, 32) + extension;
    this.ready.set(name, { data, type: TYPES[extension] ?? 'application/octet-stream' });
    return name;
  }

  async read(file) {
    check(typeof file === 'string' && file, 'Не указан файл');
    const full = path.resolve(this.folder, file);
    const info = await stat(full).catch(() => null);
    check(info?.isFile(), `Нет файла ${file}`);
    check(info.size <= LIMIT_BYTES, `${file}: ${Math.round(info.size / 1048576)} МБ, больше 50. Положи на Google Диск и дай ссылку`);
    return readFile(full);
  }

  async file(file, name = path.basename(file)) {
    const data = await this.read(file);
    return { type: 'file', file: this.keep(data, path.extname(file).toLowerCase()), name, bytes: data.length };
  }

  async picture(file, name = path.basename(file)) {
    const data = await this.read(file);
    const { width, height, orientation = 1, format } = await sharp(data).metadata();
    check(['jpeg', 'png', 'webp', 'svg'].includes(format), `Не картинка: ${file}`);
    const shrink = (side, quality) =>
      sharp(data, format === 'svg' ? { density: 200 } : {}).rotate()
        .resize({ width: side, height: side, fit: 'inside', withoutEnlargement: format !== 'svg' })
        .webp({ quality }).toBuffer();
    const original = this.keep(data, path.extname(file).toLowerCase());
    const isLight = format !== 'svg' && Math.max(width, height) <= VIEW_SIDE && data.length < 700_000;
    const shown = isLight ? original : this.keep(await shrink(VIEW_SIDE, 86), '.webp');
    return {
      file: shown,
      thumb: this.keep(await shrink(THUMB_SIDE, 80), '.webp'),
      ...(shown !== original && { original }),
      size: orientation >= 5 ? [height, width] : [width, height],
      name: name.normalize('NFC'),
    };
  }

  async upload(projectId) {
    const listed = await api('/storage/v1/object/list/projects', {
      method: 'POST', body: { prefix: projectId, limit: 10_000 },
    });
    const known = new Set(listed.map((entry) => entry.name));
    const queue = [...this.ready].filter(([name]) => !known.has(name));
    const total = queue.length;
    const worker = async () => {
      for (let next = queue.shift(); next; next = queue.shift()) {
        const [name, { data, type }] = next;
        await patiently(() => api(`/storage/v1/object/projects/${projectId}/${name}`, {
          method: 'POST', body: data,
          headers: { 'Content-Type': type, 'Cache-Control': 'max-age=31536000', 'x-upsert': 'true' },
        }));
      }
    };
    await Promise.all(Array.from({ length: 4 }, worker));
    return total;
  }
}

// ---------- reading project.json ----------

const text = (value, limit, what) => {
  check(value === undefined || typeof value === 'string', `${what}: нужен текст`);
  const clean = (value ?? '').trim();
  check(clean.length <= limit, `${what}: длиннее ${limit} знаков`);
  return clean;
};
const hoursOf = (value, what) => {
  check(value === undefined || (typeof value === 'number' && value >= 0 && value <= 100), `${what}: неверные часы`);
  return value ?? 0;
};

async function readItems(files, items = [], what) {
  const ids = new Set();
  const ready = [];
  for (const item of items) {
    if (item.type === 'image') {
      // Marks are tied to this id, keep it when the picture is replaced
      const id = item.id ?? path.basename(item.file, path.extname(item.file));
      check(!ids.has(id), `${what}: две картинки с id «${id}»`);
      ids.add(id);
      ready.push({
        type: 'image', id, caption: text(item.caption, 200, what),
        picture: await files.picture(item.file, item.name),
        ...(item.before && { before: await files.picture(item.before) }),
      });
    } else if (item.type === 'file') {
      ready.push(await files.file(item.file, item.name));
    } else {
      check(item.type === 'link', `${what}: неизвестный тип «${item.type}»`);
      check(/^https:\/\//.test(item.url), `${what}: ссылка должна начинаться с https://`);
      ready.push({ type: 'link', url: item.url, title: text(item.title, 200, what) || item.url });
    }
  }
  return ready;
}

async function readProject(folder) {
  const source = await readFile(path.join(folder, 'project.json'), 'utf8').catch(() => null);
  check(source, `Нет project.json в ${folder}`);
  const input = JSON.parse(source);
  const files = new Files(folder);
  const people = new Set(input.people.map((person) => person.slug));
  const records = [];
  const add = (record, person, what) => {
    check(isSlug(record.slug), `${what}: slug только из латиницы, цифр и дефиса`);
    check(people.has(person), `${what}: неизвестный автор «${person}»`);
    check(!records.some((one) => one.slug === record.slug), `${what}: slug «${record.slug}» уже занят`);
    check(record.draft.title, `${what}: нет названия`);
    records.push({ ...record, person });
  };

  for (const [position, one] of (input.materials ?? []).entries()) {
    const what = `Материал «${one.title}»`;
    add({
      slug: one.slug, kind: 'material', week: null, position,
      draft: {
        title: text(one.title, 100, what), note: text(one.note, 200, what),
        ...(one.cover && { cover: await files.picture(one.cover).then(({ thumb, size }) => ({ file: thumb, size })) }),
        items: await readItems(files, one.items, what),
      },
    }, one.person, what);
  }
  for (const [position, one] of (input.entries ?? []).entries()) {
    const what = `Запись «${one.title}» ${one.day ?? one.week}`;
    check(isDate(one.day ?? one.week), `${what}: нужен day или week`);
    add({
      slug: one.slug, kind: 'entry', week: mondayOf(one.day ?? one.week), position,
      draft: {
        day: one.day ?? null, area: text(one.area, 60, what), title: text(one.title, 200, what),
        text: text(one.text, 3000, what), hours: hoursOf(one.hours, what), note: text(one.note, 100, what),
        items: await readItems(files, one.items, what),
      },
    }, one.person, what);
  }
  for (const [position, one] of (input.tasks ?? []).entries()) {
    const what = `Задача «${one.title}»`;
    check(TASK_STATUSES.includes(one.status), `${what}: статус из ${TASK_STATUSES.join(', ')}`);
    add({
      slug: one.slug, kind: 'task', week: null, position,
      draft: {
        title: text(one.title, 200, what), text: text(one.text, 1000, what), area: text(one.area, 60, what),
        status: one.status, due: text(one.due, 100, what), need: text(one.need, 300, what),
        hours: hoursOf(one.hours, what), source: text(one.source, 100, what),
        // Ready answers: the client sends one with a single press
        answers: (one.answers ?? []).map((answer) => text(answer, 60, what)),
      },
    }, one.person, what);
  }
  return { ...input, records, files };
}

const sumHours = (records) =>
  Math.round(records.reduce((sum, record) => sum + (record.draft.hours ?? 0), 0) * 100) / 100;

const stateOf = ({ live, draft }) => (!live ? 'новое' : isDeepStrictEqual(live, draft) ? null : 'изменено');
const RECORD = 'id,slug,kind,week,draft,live';
/** The history of a record keeps who changed it; here it is nobody in particular */
const BY_SCRIPT = { changed_by: null, changed_via: null };

async function findPerson(slug) {
  check(slug, 'Укажи человека');
  const [person] = await select('people', { slug: `eq.${slug}`, select: 'id,slug,name,email,user_id' });
  check(person, `Человека «${slug}» нет`);
  return person;
}

async function createLink(project, extra) {
  const key = randomBytes(32).toString('base64url');
  await insert('project_links', {
    project_id: project.id, key_hash: createHash('sha256').update(key).digest('hex'), ...extra,
  });
  return `${page}#${key}`;
}

// ---------- commands ----------

const commands = {
  async push(folder, flag) {
    check(folder, 'Укажи папку с project.json');
    check([undefined, '--check', '--force'].includes(flag), `Неизвестный параметр ${flag}`);
    const input = await readProject(folder);
    const weeks = Map.groupBy(input.records.filter((one) => one.kind === 'entry'), (one) => one.week);
    if (flag === '--check') {
      for (const [week, records] of [...weeks].sort()) {
        console.log(`${week}: записей ${records.length}, часов ${sumHours(records)}`);
      }
      const bytes = [...input.files.ready.values()].reduce((sum, { data }) => sum + data.length, 0);
      console.log(`Файлов ${input.files.ready.size}, ${(bytes / 1048576).toFixed(1)} МБ`);
      return;
    }

    // The name, the client and the rates may have been changed on the page: then the page is right
    const [old] = await select('projects', { slug: `eq.${input.project.slug}` });
    const byHand = old && flag !== '--force' ? await select('journal', { project_id: `eq.${old.id}`, action: 'eq.project', limit: 1 }) : [];
    const isRunByHand = byHand.length > 0;
    if (isRunByHand) console.log('Название, клиента, людей и ставки меняли на странице, не трогаю');
    check(isRunByHand || input.people.some(({ role }) => role === 'owner'), 'Нужен владелец: "role": "owner" хотя бы у одного человека');
    const [project] = isRunByHand ? [old] : await upsert('projects', 'slug', input.project);
    const people = await upsert('people', 'slug', input.people.map(({ slug, name }) => ({ slug, name })));
    const idOf = (slug) => people.find((person) => person.slug === slug).id;
    const members = isRunByHand ? await select('members', { project_id: `eq.${project.id}`, select: 'person_id' }) : [];
    const newcomers = input.people.filter(({ slug }) => !members.some(({ person_id }) => person_id === idOf(slug)));
    // Who has not been invited yet cannot be found on the page. The others may have been taken out there on purpose
    const removed = newcomers.filter(({ slug }) => isRunByHand && people.find((person) => person.slug === slug).email);
    check(!removed.length, `Нет в проекте: ${removed.map(({ name }) => name).join(', ')}. Добавь на странице, в настройках проекта`);
    if (newcomers.length) {
      await upsert('members', 'project_id,person_id', newcomers.map(({ slug, role = 'member' }, index) => ({
        project_id: project.id, person_id: idOf(slug), role, position: members.length + index,
      })));
    }
    const rates = newcomers.flatMap(({ slug, rates = [] }) => rates.map(({ from, amount }) => ({
      project_id: project.id, person_id: idOf(slug), from_day: from, amount,
    })));
    if (rates.length) await upsert('rates', 'project_id,person_id,from_day', rates);
    const stored = isRunByHand ? [] : await select('rates', { project_id: `eq.${project.id}`, select: 'person_id,from_day,amount' });
    for (const { person_id, from_day, amount } of stored) {
      if (rates.some((rate) => rate.person_id === person_id && rate.from_day === from_day)) continue;
      await api(table('rates', {
        project_id: `eq.${project.id}`, person_id: `eq.${person_id}`, from_day: `eq.${from_day}`,
      }), { method: 'DELETE' });
      console.log(`Ставка ${amount} с ${from_day} убрана: её нет в project.json`);
    }
    // Takes minutes, so it goes after the settings and before the look at what has been changed on the page meanwhile
    const uploaded = await input.files.upload(project.id);

    const known = await select('records', {
      project_id: `eq.${project.id}`, select: 'slug,kind,week,person_id,published_at,deleted_at,edited_at,draft',
    });
    // These are not part of the draft, so a change would reach the client without `publish`
    for (const { slug, kind, week, person } of input.records) {
      const old = known.find((record) => record.slug === slug && record.published_at);
      check(
        !old || (old.kind === kind && old.week === week && old.person_id === idOf(person)),
        `«${slug}» уже у клиента: неделю, автора и вид менять нельзя. Сначала unpublish ${input.project.slug} ${slug}`,
      );
    }

    const isEditedOnPage = ({ slug, draft, person, week }) =>
      flag !== '--force' && known.some((old) =>
        old.slug === slug && (old.deleted_at || (old.edited_at &&
          (!isDeepStrictEqual(old.draft, draft) || old.person_id !== idOf(person) || old.week !== week))));
    const kept = input.records.filter(isEditedOnPage);
    await upsert('records', 'project_id,slug', input.records.filter((record) => !kept.includes(record)).map(({ person, ...record }) => ({
      ...record, project_id: project.id, person_id: idOf(person), deleted_at: null, edited_at: null,
      ...BY_SCRIPT,
    })));
    for (const { slug, draft, person } of kept) {
      const { draft: old, deleted_at, person_id } = known.find((record) => record.slug === slug);
      if (deleted_at) {
        console.log(`«${slug}» убрали на странице, не возвращаю. Вернуть можно там же, в «Истории»`);
        continue;
      }
      const fields = Object.keys({ ...old, ...draft }).filter((name) => !isDeepStrictEqual(old[name], draft[name]));
      if (person_id !== idOf(person)) fields.push('автор');
      console.log(`«${slug}» правили на странице, не трогаю. Отличается: ${fields.join(', ')}`);
    }
    if (input.payments?.length) {
      // Existing rows stay: the client may already have marked a week as paid
      await api(table('payments', { on_conflict: 'project_id,week' }), {
        method: 'POST', headers: { Prefer: 'resolution=ignore-duplicates' },
        body: input.payments.map(({ week, status, amount = null }) => ({ project_id: project.id, week, status, amount })),
      });
    }
    const missing = known.filter(({ slug, deleted_at }) => !deleted_at && !input.records.some((record) => record.slug === slug));
    console.log(`Черновик отправлен: записей ${input.records.length - kept.length}, новых файлов ${uploaded}`);
    if (missing.length) console.log(`Есть на сайте, но не в папке: ${missing.map(({ slug }) => slug).join(', ')}`);
  },

  async status(slug) {
    const project = await findProject(slug);
    const records = await select('records', {
      project_id: `eq.${project.id}`, deleted_at: 'is.null', select: RECORD, order: 'week.desc.nullsfirst,position',
    });
    const waiting = records.filter(stateOf);
    for (const record of waiting) {
      console.log(`${stateOf(record).padEnd(9)} ${record.week ?? record.kind.padEnd(10)} ${record.slug}  ${record.draft.title}`);
    }
    if (!records.length) console.log('Записей нет');
    else console.log(waiting.length ? `Ждут публикации: ${waiting.length}` : 'Всё опубликовано');
  },

  async publish(slug, ...targets) {
    check(targets.length, 'Укажи, что публиковать: all, неделю или имена записей');
    const project = await findProject(slug);
    const records = await select('records', { project_id: `eq.${project.id}`, deleted_at: 'is.null', select: RECORD });
    const chosen = targets.flatMap((target) => {
      const found = records.filter((record) => target === 'all' || record.week === target || record.slug === target);
      check(found.length, `Не нашёл «${target}»`);
      return found;
    });
    const waiting = [...new Set(chosen)].filter(stateOf);
    // In one piece: the client never sees a half-published week. Changed work goes back to them for a new look
    if (waiting.length) {
      await api('/rest/v1/rpc/publish_records', { method: 'POST', body: { project: project.id, ids: waiting.map(({ id }) => id) } });
    }
    console.log(`Опубликовано: ${waiting.length}`);

    const liveHours = (week, now) => records
      .filter((record) => record.week === week && (record.live || (now && waiting.includes(record))))
      .reduce((sum, record) => sum + (now && waiting.includes(record) ? record.draft : record.live).hours, 0);
    const paid = await select('payments', { project_id: `eq.${project.id}`, status: 'eq.paid' });
    for (const { week, amount } of paid) {
      const before = liveHours(week, false);
      const after = liveHours(week, true);
      if (before && Math.abs(before - after) > 0.001) {
        console.log(`Внимание: неделя с ${week} уже оплачена (${amount} $), а часы изменились: было ${before}, стало ${after}`);
      }
    }
  },

  async unpublish(slug, ...names) {
    check(names.length, 'Укажи имена записей');
    const project = await findProject(slug);
    for (const name of names) {
      const changed = await patch('records', { project_id: `eq.${project.id}`, slug: `eq.${name}` }, {
        live: null, published_at: null, client_state: null, state_by: null, state_at: null, ...BY_SCRIPT,
      });
      check(changed.length, `Нет записи «${name}»`);
    }
    console.log(`Убрано у клиента: ${names.length}`);
  },

  async manage(slug) {
    const expires = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
    const link = await createLink(await findProject(slug), { manage: true, expires_at: expires.toISOString() });
    console.log(`Управление проектом до ${expires.toISOString().slice(0, 10)}. Кто откроет, тот может всё менять: никому не отправлять.\n${link}`);
  },

  async preview(slug) {
    const expires = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    const link = await createLink(await findProject(slug), { preview: true, expires_at: expires.toISOString() });
    console.log(`Просмотр с черновиками до ${expires.toISOString().slice(0, 10)}, клиенту не отправлять.\n${link}`);
  },

  async link(slug, day) {
    check(day === undefined || isDate(day), 'Дата в виде ГГГГ-ММ-ДД');
    const week = day ? mondayOf(day) : null;
    const link = await createLink(await findProject(slug), { week });
    console.log(`${week ? `Только неделя с ${week}` : 'Весь проект'}. Сохрани: показываю один раз.\n${link}`);
  },

  async links(slug) {
    const project = await findProject(slug);
    const links = await select('project_links', { project_id: `eq.${project.id}`, order: 'created_at' });
    for (const one of links) {
      const kind = one.manage ? `управление до ${one.expires_at.slice(0, 10)}` : one.preview ? `просмотр до ${one.expires_at.slice(0, 10)}` : one.week ? `неделя ${one.week}` : 'весь проект';
      console.log(`${one.id}  ${kind}, создана ${one.created_at.slice(0, 10)}${one.disabled_at ? ', отключена' : ''}`);
    }
    if (!links.length) console.log('Ссылок нет');
  },

  async unlink(id) {
    check(isUuid(id), 'Укажи id ссылки из команды links');
    const changed = await patch('project_links', { id: `eq.${id}` }, { disabled_at: new Date().toISOString() });
    check(changed.length, 'Такой ссылки нет');
    console.log('Ссылка отключена. Уже открытые файлы могут скачиваться ещё до часа');
  },

  async comments(...args) {
    const isAll = args.includes('--all');
    const slug = args.find((one) => one !== '--all');
    const projects = slug ? [await findProject(slug)] : await select('projects', {});
    const comments = await select('record_comments', {
      select: '*,records!inner(slug,week,project_id,draft->>title)', order: 'created_at',
      'records.project_id': `in.(${projects.map(({ id }) => id)})`, ...(!isAll && { done_at: 'is.null' }),
    });
    for (const one of comments) {
      const place = one.item ? `картинка ${one.item} (${one.x}% слева, ${one.y}% сверху)` : 'ко всей записи';
      console.log(
        `\n${one.done_at ? '[сделано] ' : ''}${one.id}\n` +
        `${slug ? '' : `${projects.find(({ id }) => id === one.records.project_id).name} / `}${one.records.week ?? 'материалы'} / ${one.records.title} (${one.records.slug}) / ${place}\n` +
        `${one.author}, ${one.created_at.slice(0, 16).replace('T', ' ')} UTC: ${one.body}`,
      );
    }
    if (!comments.length) console.log(isAll ? 'Комментариев нет' : 'Открытых комментариев нет');
  },

  async done(id, flag) {
    check(isUuid(id), 'Укажи id комментария из команды comments');
    const done_at = flag === '--undo' ? null : new Date().toISOString();
    const changed = await patch('record_comments', { id: `eq.${id}` }, { done_at });
    check(changed.length, 'Такого комментария нет');
    console.log(done_at ? 'Отмечено: сделано' : 'Отметка снята');
  },

  async pay(slug, day, status, flag) {
    check(isDate(day), 'Неделя в виде ГГГГ-ММ-ДД');
    check(['not_ready', 'ready'].includes(status), 'Статус: not_ready или ready');
    const project = await findProject(slug);
    const week = { project_id: `eq.${project.id}`, week: `eq.${mondayOf(day)}` };
    const [old] = await select('payments', week);
    if (!old) {
      await insert('payments', { project_id: project.id, week: mondayOf(day), status });
    } else {
      if (old.status === 'paid') {
        const mark = `${old.amount} $, ${old.paid_by ?? 'без имени'}, ${old.paid_at ?? 'без даты'}`;
        check(flag === '--undo', `Неделя уже оплачена: ${mark}. Снять отметку: добавь --undo`);
        console.log(`Снята отметка об оплате: ${mark}`);
      }
      const changed = await patch('payments', { ...week, status: `eq.${old.status}` }, {
        status, amount: null, paid_by: null, paid_at: null,
      });
      check(changed.length, 'Статус только что изменился, проверь и повтори');
    }
    console.log(`Неделя с ${mondayOf(day)}: ${status === 'ready' ? 'готово к оплате' : 'не готово к оплате'}`);
  },

  async rules(file, slug) {
    check(file, 'Укажи файл с правилами');
    const { rules, questions = [] } = JSON.parse(await readFile(file, 'utf8'));
    const words = [rules].flat().join('\n').trim();
    check(words, 'В файле нет правил');
    for (const { pattern, about } of questions) {
      check(about, `У «${pattern}» нет объяснения для человека`);
      // A mistake here would stop every agent
      check(!new RegExp(pattern, 'iu').test(''), `«${pattern}» находится в любом тексте`);
    }
    const project_id = slug ? (await findProject(slug)).id : null;
    await upsert('agent_rules', 'project_id', { project_id, rules: words, questions, updated_at: new Date().toISOString() });
    console.log(`Правила ${slug ? `проекта ${slug}` : 'для всех проектов'} записаны, вопросов: ${questions.length}`);
  },

  async backup(folder) {
    check(folder, 'Укажи папку для копии');
    // The repository is public, and a copy holds addresses, sums and the words of clients
    const outside = path.relative(fileURLToPath(new URL('../', import.meta.url)), path.resolve(folder));
    check(outside.startsWith('..'), 'Копию нельзя класть в папку сайта: репозиторий публичный');
    const tables = await readBase();
    let added = 0;
    for (const { id } of tables.projects) {
      const place = path.join(folder, 'files', id);
      await mkdir(place, { recursive: true });
      const have = new Set(await readdir(place));
      // A file never changes under its name, so only new ones are taken
      await eachOf((await storedFiles(id)).filter((name) => !have.has(name)), async (name) => {
        const data = await patiently(async () => {
          const response = await fetch(`${process.env.SUPABASE_URL}/storage/v1/object/projects/${id}/${name}`, {
            headers: { apikey: process.env.SUPABASE_SECRET_KEY },
          });
          check(response.ok, `Файл ${name}: хранилище ответило ${response.status}`);
          return Buffer.from(await response.arrayBuffer());
        });
        await writeWhole(place, name, data);
        added++;
      });
    }
    // Written last: a copy exists only when its files are already here
    const file = `${new Date().toISOString().slice(0, 16).replace(':', '-')}.json`;
    await writeWhole(folder, file, JSON.stringify(tables));
    // One copy is kept. The earlier one goes only when this one is whole and has not lost much: after an accident in the
    // base it is the only good copy, and a person decides
    const earlier = (await readdir(folder)).filter((name) => /^\d{4}-\d\d-\d\dT\d\d-\d\d\.json$/.test(name) && name !== file);
    for (const name of earlier) {
      const had = JSON.parse(await readFile(path.join(folder, name), 'utf8')).records.length;
      if (tables.records.length >= had * 0.8) await rm(path.join(folder, name));
      else console.log(`ВНИМАНИЕ: записей стало намного меньше, было ${had}. Прежняя копия оставлена: ${name}`);
    }
    console.log(`${path.join(folder, file)}\nпроектов: ${tables.projects.length}, записей: ${tables.records.length}, комментариев: ${tables.record_comments.length}, новых файлов: ${added}`);
  },

  async restore(folder, copy) {
    check(folder && copy, 'Укажи папку и имя копии');
    check(!(await select('projects', { limit: 1 })).length, 'В базе уже есть проекты. Копию можно вернуть только в пустую базу');
    const tables = JSON.parse(await readFile(path.join(folder, copy), 'utf8'));
    for (const { id } of tables.projects) {
      const place = path.join(folder, 'files', id);
      await eachOf((await readdir(place)).filter((name) => !name.endsWith('.part')), async (name) => {
        const data = await readFile(path.join(place, name));
        const type = TYPES[path.extname(name)] ?? 'application/octet-stream';
        await patiently(() => api(`/storage/v1/object/projects/${id}/${name}`, {
          method: 'POST', body: data, headers: { 'Content-Type': type, 'x-upsert': 'true', 'Cache-Control': 'max-age=31536000' },
        }));
      });
    }
    // Accounts stay with the old project: each person signs in again with the same address.
    tables.people = tables.people.map((one) => ({ ...one, user_id: null }));
    // The history gets new numbers in the same order
    tables.journal = tables.journal.map(({ id, ...step }) => step);
    const inParts = async (rows, write) => {
      for (let from = 0; from < rows.length; from += 500) await write(rows.slice(from, from + 500));
    };
    for (const name of Object.keys(TABLES)) {
      // The database has written "created" for every record by itself
      if (name === 'journal') await api('/rest/v1/journal?id=gt.0', { method: 'DELETE' });
      await inParts(tables[name], (rows) => insert(name, rows));
      // and has taken back "accepted" where a comment was added
      if (name === 'record_comments') await inParts(tables.records, (rows) => upsert('records', 'id', rows));
    }
    console.log(`Возвращено: проектов ${tables.projects.length}, записей ${tables.records.length}`);
  },

  async people() {
    for (const { slug, name, email, user_id } of await select('people', { order: 'slug' })) {
      console.log(`${slug}  ${name}  ${email ?? 'не приглашён'}${user_id ? ', уже входил' : ''}`);
    }
  },

  async invite(slug, email) {
    check(/^\S+@\S+\.\S+$/.test(email ?? ''), 'Укажи почту Google');
    const person = await findPerson(slug);
    const address = email.toLowerCase();
    // The account stays with the email it was created for, so a new email needs a new account
    check(!person.user_id || person.email === address, `${person.name} уже входит с почтой ${person.email}. Сначала uninvite ${slug}`);
    await patch('people', { id: `eq.${person.id}` }, { email: address });
    // An account made before the invitation belongs to nobody and would be refused for ever: the next sign-in makes a new one
    const { users } = await api('/auth/v1/admin/users?per_page=1000');
    for (const { id } of users.filter((user) => user.email === address && user.id !== person.user_id)) {
      await api(`/auth/v1/admin/users/${id}`, { method: 'DELETE' });
    }
    console.log(`${person.name} может войти с почтой ${address}`);
  },

  async uninvite(slug) {
    const person = await findPerson(slug);
    await patch('people', { id: `eq.${person.id}` }, { email: null });
    if (person.user_id) await api(`/auth/v1/admin/users/${person.user_id}`, { method: 'DELETE' });
    console.log(`${person.name} больше не может войти. Работы и комментарии остались`);
  },
};

const [name, ...args] = process.argv.slice(2);
if (!Object.hasOwn(commands, name ?? '')) {
  console.log(HELP);
  process.exitCode = name ? 1 : 0;
} else {
  try {
    await commands[name](...args);
  } catch (error) {
    if (!(error instanceof Problem)) throw error;
    console.error(error.message);
    process.exitCode = 1;
  }
}
