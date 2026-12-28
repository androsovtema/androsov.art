// Client reports from the command line. Needs .env with SUPABASE_URL and SUPABASE_SECRET_KEY.
// Run without arguments to see the commands.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';

const PAGE = 'https://androsov.art/r/#';
const TYPES = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp' };
const HELP = `
  client <slug> <имя>              добавить клиента или поменять имя
  upload <папка недели>            выложить неделю или обновить её, комментарии остаются
  upload <папка недели> --check    только проверить папку, ничего не отправлять
  link <slug> [ГГГГ-ММ-ДД]         новая ссылка: на все недели или на одну (дата её начала)
  links <slug>                     какие ссылки есть
  unlink <id ссылки>               отключить ссылку
  comments <slug> [--all]          комментарии: открытые или все
  done <id комментария> [--undo]   отметить сделанным или вернуть
`;

class Problem extends Error {}
const check = (condition, message) => {
  if (!condition) throw new Problem(message);
};

try {
  process.loadEnvFile(new URL('../.env', import.meta.url));
} catch {
  // the variables may already be set
}

async function api(route, { method = 'GET', headers = {}, body } = {}) {
  const { SUPABASE_URL, SUPABASE_SECRET_KEY } = process.env;
  check(SUPABASE_URL && SUPABASE_SECRET_KEY, 'Нет SUPABASE_URL или SUPABASE_SECRET_KEY в .env');
  const isJson = body !== undefined && !Buffer.isBuffer(body);
  const response = await fetch(SUPABASE_URL + route, {
    method,
    headers: {
      apikey: SUPABASE_SECRET_KEY,
      ...(isJson && { 'Content-Type': 'application/json' }),
      ...headers,
    },
    body: isJson ? JSON.stringify(body) : body,
  });
  const text = await response.text();
  check(response.ok, `Supabase ответил ${response.status}: ${text}`);
  return text ? JSON.parse(text) : null;
}

const table = (name, query) => `/rest/v1/${name}?${new URLSearchParams(query)}`;
const select = (name, query) => api(table(name, query));
const write = (method, name, query, body, prefer = '') =>
  api(table(name, query), { method, body, headers: { Prefer: `return=representation${prefer}` } });

const isDate = (value) => /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value));
const isUuid = (value) => /^[0-9a-f-]{36}$/.test(value ?? '');

async function findClient(slug) {
  check(slug, 'Укажи клиента');
  const [client] = await select('clients', { slug: `eq.${slug}` });
  check(client, `Клиента «${slug}» нет. Добавить: client ${slug} "Имя"`);
  return client;
}

/** Checks one picture and returns its size as the visitor will see it */
async function inspect(folder, file) {
  check(
    typeof file === 'string' && /^[\w-][\w./-]*$/.test(file) && !file.includes('..'),
    `Неподходящее имя файла: ${file}`,
  );
  check(TYPES[path.extname(file).toLowerCase()], `Нужен jpg, png или webp: ${file}`);
  const data = await readFile(path.join(folder, file)).catch(() => null);
  check(data, `Нет файла ${file}`);
  const { width, height, orientation = 1 } = await sharp(data).metadata();
  return { data, size: orientation >= 5 ? [height, width] : [width, height] };
}

async function readWeek(folder) {
  const report = JSON.parse(
    await readFile(path.join(folder, 'report.json'), 'utf8').catch(() => {
      throw new Problem(`Нет report.json в ${folder}`);
    }),
  );
  check(isDate(report.from) && isDate(report.to) && report.from <= report.to, 'Неверные даты from и to');
  check(Array.isArray(report.sections) && report.sections.length, 'В отчёте нет блоков');

  const pictures = new Map();
  const add = async (file) => {
    if (!pictures.has(file)) pictures.set(file, await inspect(folder, file));
    return pictures.get(file).size;
  };

  const sections = [];
  for (const { title, text = '', hours = 0, items = [] } of report.sections) {
    check(typeof title === 'string' && title && title.length <= 200, 'У блока нет названия');
    // Comments are tied to the title
    check(!sections.some((section) => section.title === title), `Два блока с названием «${title}»`);
    check(typeof hours === 'number' && hours >= 0, `Неверные часы у блока «${title}»`);
    const ready = [];
    for (const item of items) {
      const caption = item.caption ?? '';
      if (item.type === 'image') {
        ready.push({ type: 'image', file: item.file, size: await add(item.file), caption });
      } else if (item.type === 'compare') {
        const { before, after } = item;
        ready.push({
          type: 'compare', before, after, caption,
          beforeSize: await add(before), afterSize: await add(after),
        });
      } else {
        check(item.type === 'link', `Неизвестный тип «${item.type}» в блоке «${title}»`);
        check(/^https:\/\//.test(item.url), `Ссылка должна начинаться с https:// : ${item.url}`);
        ready.push({ type: 'link', url: item.url, title: item.title || item.url });
      }
    }
    sections.push({ title, text, hours, items: ready });
  }
  return { ...report, sections, pictures };
}

/** Comments whose block or picture is not in the week any more */
async function warnAboutLost(weekId, sections) {
  const comments = await select('comments', { week_id: `eq.${weekId}`, select: 'section,file' });
  const lost = new Set();
  for (const { section, file } of comments) {
    const found = sections.find(({ title }) => title === section);
    if (!found) lost.add(`блок «${section}»`);
    else if (file && !found.items.some((item) => item.file === file || item.after === file)) lost.add(file);
  }
  if (lost.size) console.log(`Внимание: есть комментарии к тому, чего больше нет: ${[...lost].join(', ')}`);
}

const commands = {
  async client(slug, name) {
    check(/^[a-z0-9-]{1,40}$/.test(slug ?? ''), 'slug: латиница, цифры, дефис');
    check(name, 'Укажи имя клиента');
    await write('POST', 'clients', { on_conflict: 'slug' }, { slug, name }, ',resolution=merge-duplicates');
    console.log(`Клиент ${slug}: ${name}`);
  },

  async upload(folder, flag) {
    check(folder, 'Укажи папку недели');
    check(flag === undefined || flag === '--check', `Неизвестный параметр ${flag}`);
    const week = await readWeek(folder);
    if (flag) {
      const hours = week.sections.reduce((sum, section) => sum + section.hours, 0);
      console.log(`Папка в порядке: неделя ${week.from}, блоков ${week.sections.length}, картинок ${week.pictures.size}, часов ${hours.toFixed(1)}`);
      return;
    }
    const client = await findClient(week.client);
    const [known] = await select('weeks', {
      client_id: `eq.${client.id}`, date_from: `eq.${week.from}`, select: 'id',
    });
    const id = known?.id ?? randomUUID();

    // Pictures first: the client must never see a week with holes in it
    const queue = [...week.pictures];
    const worker = async () => {
      for (let next = queue.shift(); next; next = queue.shift()) {
        const [file, { data }] = next;
        await api(`/storage/v1/object/reports/${client.id}/${id}/${file}`, {
          method: 'POST',
          body: data,
          headers: { 'Content-Type': TYPES[path.extname(file).toLowerCase()], 'x-upsert': 'true' },
        });
      }
    };
    await Promise.all(Array.from({ length: 6 }, worker));

    await write(
      'POST', 'weeks', { on_conflict: 'client_id,date_from' },
      {
        id, client_id: client.id, date_from: week.from, date_to: week.to,
        sections: week.sections, updated_at: new Date().toISOString(),
      },
      ',resolution=merge-duplicates',
    );
    console.log(`${known ? 'Обновлена' : 'Выложена'} неделя ${week.from}: блоков ${week.sections.length}, картинок ${week.pictures.size}`);
    if (known) await warnAboutLost(id, week.sections);
  },

  async link(slug, from) {
    const client = await findClient(slug);
    let week = null;
    if (from) {
      check(isDate(from), 'Дата в виде ГГГГ-ММ-ДД');
      [week] = await select('weeks', { client_id: `eq.${client.id}`, date_from: `eq.${from}`, select: 'id' });
      check(week, `Нет недели с ${from}`);
    }
    const key = randomBytes(32).toString('base64url');
    const key_hash = createHash('sha256').update(key).digest('hex');
    await write('POST', 'links', {}, { client_id: client.id, week_id: week?.id ?? null, key_hash });
    console.log(`${from ? `Только неделя ${from}` : 'Все недели'}. Сохрани: показываю один раз.\n${PAGE}${key}`);
  },

  async links(slug) {
    const client = await findClient(slug);
    const links = await select('links', {
      client_id: `eq.${client.id}`, order: 'created_at', select: 'id,created_at,disabled_at,weeks(date_from)',
    });
    for (const { id, created_at, disabled_at, weeks } of links) {
      const scope = weeks ? `неделя ${weeks.date_from}` : 'все недели';
      console.log(`${id}  ${scope}, создана ${created_at.slice(0, 10)}${disabled_at ? ', отключена' : ''}`);
    }
    if (!links.length) console.log('Ссылок нет');
  },

  async unlink(id) {
    check(isUuid(id), 'Укажи id ссылки из команды links');
    const changed = await write('PATCH', 'links', { id: `eq.${id}` }, { disabled_at: new Date().toISOString() });
    check(changed.length, 'Такой ссылки нет');
    console.log('Ссылка отключена. Уже открытые картинки могут грузиться ещё до часа');
  },

  async comments(slug, flag) {
    const client = await findClient(slug);
    const comments = await select('comments', {
      select: '*,weeks!inner(date_from,client_id)', 'weeks.client_id': `eq.${client.id}`,
      order: 'created_at', ...(flag !== '--all' && { done_at: 'is.null' }),
    });
    for (const comment of comments) {
      const place = comment.file ? `${comment.file} (${comment.x}% слева, ${comment.y}% сверху)` : 'ко всему блоку';
      console.log(
        `\n${comment.done_at ? '[сделано] ' : ''}${comment.id}\n` +
        `${comment.weeks.date_from} / ${comment.section} / ${place}\n` +
        `${comment.author}, ${comment.created_at.slice(0, 16).replace('T', ' ')} UTC: ${comment.body}`,
      );
    }
    if (!comments.length) console.log(flag === '--all' ? 'Комментариев нет' : 'Открытых комментариев нет');
  },

  async done(id, flag) {
    check(isUuid(id), 'Укажи id комментария из команды comments');
    const done_at = flag === '--undo' ? null : new Date().toISOString();
    const changed = await write('PATCH', 'comments', { id: `eq.${id}` }, { done_at });
    check(changed.length, 'Такого комментария нет');
    console.log(done_at ? 'Отмечено: сделано' : 'Отметка снята');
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
