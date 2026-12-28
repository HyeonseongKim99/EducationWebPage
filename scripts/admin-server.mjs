import {execFile} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import {promisify} from 'node:util';
import bcrypt from 'bcryptjs';

const root = path.resolve(process.env.COURSES_PATH || '/srv/courses');
const origin = new URL(process.env.SITE_URL).origin;
if (!origin.startsWith('https://') && origin !== 'http://localhost') {
  throw new Error('관리자 페이지는 SITE_URL에 HTTPS 주소가 필요합니다.');
}
const authFile = process.env.ADMIN_AUTH_FILE;
const credentials = (await fs.readFile(authFile, 'utf8')).trim();
const match = /^([A-Za-z0-9_.-]{1,64}):(\$2[aby]\$(?:1[0-4])\$[./A-Za-z0-9]{53})$/.exec(credentials);
if (!match) throw new Error('관리자 인증 파일에 계정 하나와 bcrypt 비용 10`14의 해시가 필요합니다.');
const [, adminName, adminHash] = match;
const run = promisify(execFile);
const maxBytes = 128 * 1024 * 1024;
const cookieName = 'education_admin';
const secure = origin.startsWith('https://') ? '; Secure' : '';
const sessions = new Map();
const validSlug = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const validFile = /^[\p{L}\p{M}\p{N}][\p{L}\p{M}\p{N} ._()[\]-]{0,167}\.[A-Za-z0-9]{1,12}$/u;
const attachmentTypes = {
  materials: new Set(['pdf', 'pptx', 'docx', 'xlsx', 'txt', 'png', 'jpg', 'jpeg', 'csv', 'zip']),
  code: new Set(['zip', 'py', 'js', 'ts', 'c', 'cpp', 'h', 'java', 'json', 'yaml', 'yml', 'txt', 'csv', 'sh', 'ps1', 'ipynb']),
};
let saving = false;
let attempts = 0;
let attemptWindowEnds = 0;

class InputError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

function escape(value) {
  return String(value ?? '').replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character]);
}

function page(res, status, title, body) {
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    // Keep the origin on same-site form submissions so it can be verified below.
    'Referrer-Policy': 'same-origin',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(`<!doctype html><html lang="ko"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(title)} | 교육 자료실</title><style>
*{box-sizing:border-box}body{margin:0;background:#f4f6fb;color:#182440;font:16px/1.6 system-ui,sans-serif}
main{max-width:860px;margin:auto;padding:2rem 1rem 4rem}nav{display:flex;align-items:center;justify-content:space-between;gap:1rem}
a{color:#174ba6}h1{line-height:1.25;margin:1.5rem 0}h2{font-size:1.15rem}
.panel{background:#fff;border:1px solid #dce4f1;border-radius:12px;padding:1.25rem;margin:1rem 0}
label{display:block;font-weight:650;margin:.8rem 0 0}input,textarea,select{width:100%;padding:.65rem;font:inherit;border:1px solid #aab8cf;border-radius:6px}
textarea{min-height:6rem}input[type=checkbox]{width:auto;margin-right:.5rem}
button,.button{display:inline-block;background:#174ba6;color:#fff;padding:.55rem 1rem;border:0;border-radius:6px;font:inherit;text-decoration:none;cursor:pointer}
.secondary{background:#495779}small{display:block;color:#495779}.grid{display:grid;gap:1rem;grid-template-columns:repeat(auto-fit,minmax(230px,1fr))}
ul{padding-left:1.3rem;overflow-wrap:anywhere}.message{padding:.8rem 1rem;border-left:4px solid #174ba6;background:#e8effd}
</style><main>${body}</main></html>`);
}

function redirect(res, target, cookie) {
  res.writeHead(303, {
    Location: target, 'Cache-Control': 'no-store', ...(cookie ? {'Set-Cookie': cookie} : {}),
  }).end();
}

function sessionCookie(token, age) {
  return `${cookieName}=${token}; Path=/admin/; HttpOnly; SameSite=Strict; Max-Age=${age}${secure}`;
}

function currentToken(req) {
  const now = Date.now();
  for (const [token, expires] of sessions) {
    if (expires <= now) sessions.delete(token);
  }
  return req.headers.cookie?.split(';').map((cookie) => cookie.trim())
    .find((cookie) => cookie.startsWith(`${cookieName}=`))?.slice(cookieName.length + 1);
}

async function body(req, limit) {
  const declared = Number(req.headers['content-length'] || 0);
  if (declared > limit) throw new InputError('요청 크기가 허용 한도를 초과했습니다.', 413);
  // Allow the response to be sent even when a chunked upload exceeds the limit.
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({destroyOnReturn: false})) {
    size += chunk.length;
    if (size > limit) {
      req.resume();
      throw new InputError('요청 크기가 허용 한도를 초과했습니다.', 413);
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

function loginPage(res, status = 200, message = '') {
  page(res, status, '관리자 로그인', `<nav><a href="/">교육 자료실</a></nav><h1>관리자 로그인</h1>
<form class="panel" action="/admin/login" method="post">
${message ? `<p class="message">${escape(message)}</p>` : ''}
<label>관리자 계정<input name="username" required autocomplete="username" maxlength="64"></label>
<label>비밀번호<input name="password" type="password" required autocomplete="current-password" maxlength="72"></label>
<p><button>로그인</button></p></form>`);
}

async function login(req, res) {
  if (Date.now() >= attemptWindowEnds) {
    attempts = 0;
    attemptWindowEnds = Date.now() + 5 * 60 * 1000;
  }
  if (attempts >= 10) return loginPage(res, 429, '로그인 시도가 많습니다. 잠시 후 다시 시도해 주세요.');
  attempts += 1;
  const form = new URLSearchParams((await body(req, 4096)).toString('utf8'));
  const password = form.get('password') || '';
  const verified = await bcrypt.compare(password, adminHash);
  if (form.get('username') !== adminName || !verified || Buffer.byteLength(password) > 72) {
    return loginPage(res, 401, '계정 또는 비밀번호를 확인해 주세요.');
  }
  attempts -= 1;
  const token = randomBytes(32).toString('base64url');
  const age = 4 * 60 * 60;
  sessions.set(token, Date.now() + age * 1000);
  redirect(res, '/admin/', sessionCookie(token, age));
}

async function readCourse(slug) {
  const directory = path.join(root, slug);
  try {
    const stat = await fs.lstat(directory);
    if (!stat.isDirectory()) throw new InputError('수업 폴더를 확인해 주세요.', 409);
    const file = path.join(directory, 'course.json');
    if (!(await fs.lstat(file)).isFile()) throw new InputError('수업 설정 파일을 확인해 주세요.', 409);
    return {directory, config: JSON.parse(await fs.readFile(file, 'utf8'))};
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

const nav = `<nav><a href="/admin/">교육 과정 관리</a><form action="/admin/logout" method="post"><button class="secondary">로그아웃</button></form></nav>`;

function koreaTime(date) {
  if (!date || !Number.isFinite(Date.parse(date))) return '';
  return new Date(Date.parse(date) + 9 * 60 * 60 * 1000).toISOString().slice(0, -1);
}

async function dashboard(res, saved) {
  const entries = await fs.readdir(root, {withFileTypes: true});
  const courses = await Promise.all(entries.filter((entry) => entry.isDirectory() && validSlug.test(entry.name) && entry.name !== 'settings').map(async (entry) => {
    const course = await readCourse(entry.name);
    return course && `<li><a href="/admin/courses/${entry.name}">${escape(course.config.title)}</a> · ${course.config.access === 'protected' ? '비밀번호 보호' : '공개'}</li>`;
  }));
  page(res, 200, '교육 과정 관리', `${nav}<h1>교육 과정 관리</h1>
${saved ? '<p class="message">수업 설정을 저장했습니다. 자동 갱신이 켜져 있으면 검증과 빌드 후 사이트에 반영됩니다.</p>' : ''}
<a class="button" href="/admin/new">새 교육 과정 만들기</a>
<section class="panel"><h2>등록된 과정</h2><ul>${courses.filter(Boolean).join('') || '<li>등록된 과정이 없습니다.</li>'}</ul></section>`);
}

async function courseForm(res, slug, existing, status = 200, message = '', draft) {
  const config = draft || existing?.config || {};
  const files = async (category) => {
    if (!existing) return '';
    const names = await fs.readdir(path.join(existing.directory, category), {recursive: true, withFileTypes: true});
    return '<ul>' + names.filter((file) => file.isFile() && file.name.toLowerCase() !== 'readme.txt').map((file) => {
      const relative = path.relative(path.join(existing.directory, category), path.join(file.parentPath || file.path, file.name));
      return `<li><label><input type="checkbox" name="remove-${category}" value="${escape(relative)}"> 삭제 · ${escape(relative)}</label></li>`;
    }).join('') + '</ul>';
  };
  const heading = existing ? '교육 과정 수정' : '새 교육 과정 만들기';
  const action = existing ? `/admin/courses/${slug}` : '/admin/new';
  page(res, status, heading, `${nav}<h1>${heading}</h1>${message ? `<p class="message">${escape(message)} 파일과 비밀번호를 다시 선택해 주세요.</p>` : ''}
<form action="${action}" method="post" enctype="multipart/form-data">
<section class="panel"><h2>과정 정보</h2>
<label>교육 과정명<input name="title" required maxlength="120" value="${escape(config.title)}"></label>
<label>과정 소개<textarea name="description" maxlength="2000">${escape(config.description)}</textarea></label>
<label>페이지 주소 이름<input name="slug" maxlength="80" value="${escape(slug)}" pattern="[a-z0-9]+(?:-[a-z0-9]+)*" ${existing ? 'readonly' : ''}></label>
<small>영문 소문자, 숫자, 하이픈을 사용합니다. 새 과정에서 비워 두면 자동으로 생성됩니다.</small>
<label>수강 안내<textarea name="guide" maxlength="6000">${escape(draft?.guide ?? config.adminGuide)}</textarea></label>
<small>${existing ? '입력하면 사이트에서 작성한 안내를 갱신합니다. 기존 강의 문서도 보존됩니다.' : '비워 두면 기본 수강 안내를 생성합니다.'}</small>
</section><section class="panel"><h2>공개 기간과 수강 비밀번호</h2><div class="grid">
<label>시작 시각 (한국 시간)<input name="availableFrom" type="datetime-local" step="0.001" value="${koreaTime(config.availableFrom)}"></label>
<label>종료 시각 (한국 시간)<input name="availableUntil" type="datetime-local" step="0.001" value="${koreaTime(config.availableUntil)}"></label></div>
<small>입력한 종료 시각부터 접속이 닫힙니다.</small>
<label>수강 접근<select name="access"><option value="protected">비밀번호 보호</option><option value="public" ${config.access === 'public' ? 'selected' : ''}>공개</option></select></label>
<label>수강생 비밀번호<input name="password" type="password" autocomplete="new-password" maxlength="72"></label>
<small>비밀번호 보호 과정을 새로 만들 때 입력해 주세요. 기존 비밀번호를 유지하려면 비워 두세요.</small>
</section><section class="panel"><h2>수강생에게 제공할 파일</h2>
<label>강의 자료<input type="file" name="materials" multiple></label>${await files('materials')}
<label>실습 코드<input type="file" name="code" multiple></label>${await files('code')}
<small>파일은 최대 40개이며 전체 요청 한도는 128 MiB입니다. 동일한 이름의 파일은 교체됩니다.</small>
</section><button>저장 및 반영</button></form>`);
}

function dateField(form, key) {
  const value = String(form.get(key) || '');
  if (!value) return undefined;
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})(:\d{2})?(?:\.(\d{1,3}))?$/.exec(value);
  if (!match) throw new InputError('공개 기간의 날짜와 시각을 확인해 주세요.');
  const [, minutes, seconds, fraction] = match;
  const local = `${minutes}${seconds || ':00'}`;
  const milliseconds = (fraction || '').padEnd(3, '0');
  const iso = `${local}${milliseconds === '000' ? '' : `.${milliseconds}`}+09:00`;
  if (koreaTime(iso) !== `${local}.${milliseconds}`) {
    throw new InputError('공개 기간의 날짜와 시각을 확인해 주세요.');
  }
  return iso;
}

function safeRelative(relative) {
  const parts = relative.split(path.sep);
  if (path.isAbsolute(relative) || parts.some((part) => !part || part.startsWith('.') || /[\\/:\x00-\x1f]/.test(part))) {
    throw new InputError('파일 경로를 확인해 주세요.');
  }
  return relative;
}

function textForMarkdown(text) {
  return text.replace(/[!-/:-@\x5b-\x60\x7b-\x7e]/g, (character) => `&#${character.charCodeAt(0)};`);
}

async function restoreInterruptedEdits() {
  const entries = await fs.readdir(root, {withFileTypes: true});
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^\.admin-[A-Za-z0-9]{6}$/.test(entry.name)) continue;
    const work = path.join(root, entry.name);
    const backup = path.join(work, 'backup');
    const stat = await fs.lstat(backup).catch((error) => error.code === 'ENOENT' ? null : Promise.reject(error));
    if (!stat?.isDirectory()) continue;
    const slug = await fs.readFile(path.join(work, 'target'), 'utf8');
    if (!validSlug.test(slug) || slug === 'settings') throw new Error('복구할 교육 과정의 주소가 올바르지 않습니다.');
    const target = path.join(root, slug);
    try {
      await fs.lstat(target);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      await fs.rename(backup, target);
    }
    await fs.rm(work, {recursive: true, force: true});
  }
}

async function stageFiles(form, directory) {
  for (const [category, allowed] of Object.entries(attachmentTypes)) {
    const folder = path.join(directory, category);
    const names = new Set();
    for (const relative of form.getAll(`remove-${category}`)) {
      if (typeof relative !== 'string' || path.basename(relative).toLowerCase() === 'readme.txt') throw new InputError('삭제할 파일을 확인해 주세요.');
      const file = path.join(folder, safeRelative(relative));
      const stat = await fs.lstat(file).catch((error) => error.code === 'ENOENT' ? null : Promise.reject(error));
      if (!stat?.isFile()) throw new InputError('삭제할 파일이 변경되었습니다. 새로고침 후 다시 시도해 주세요.', 409);
      await fs.unlink(file);
    }
    for (const file of form.getAll(category)) {
      if (file === '') continue;
      if (typeof file === 'string') throw new InputError('파일을 선택해 주세요.');
      if (!file.name) continue;
      const name = file.name.normalize('NFC');
      const basename = path.parse(name).name;
      if (!validFile.test(name) || !allowed.has(path.extname(name).slice(1).toLowerCase()) || name.toLowerCase() === 'readme.txt'
          || /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(basename) || Buffer.byteLength(name) > 240) {
        throw new InputError(`지원하지 않는 파일 이름 또는 형식입니다. (${name})`);
      }
      const key = name.toLowerCase();
      if (names.has(key)) throw new InputError(`같은 이름의 파일이 여러 개 있습니다. (${name})`);
      names.add(key);
      const sameName = (await fs.readdir(folder)).find((nameOnDisk) => nameOnDisk.normalize('NFC').toLowerCase() === key);
      await fs.writeFile(path.join(folder, sameName || name), Buffer.from(await file.arrayBuffer()));
    }
  }
}

async function publish(form, slug, existing, config, guide, password) {
  const work = await fs.mkdtemp(path.join(root, '.admin-'));
  let keepBackup = false;
  try {
    const draftRoot = path.join(work, 'courses');
    const directory = path.join(draftRoot, slug);
    if (existing) {
      await fs.cp(existing.directory, directory, {recursive: true, filter: async (source) => {
        const stat = await fs.lstat(source);
        if (!stat.isFile() && !stat.isDirectory()) throw new InputError('기존 과정에 일반 파일이 아닌 항목이 있습니다.');
        return true;
      }});
    } else {
      for (const category of ['docs', 'materials', 'code']) await fs.mkdir(path.join(directory, category), {recursive: true});
    }
    await fs.writeFile(path.join(directory, 'course.json'), JSON.stringify(config, null, 2) + '\n');
    const passwordFile = path.join(directory, 'auth.htpasswd');
    if (config.access === 'protected' && password) {
      await fs.writeFile(passwordFile, `student:${await bcrypt.hash(password, 12)}\n`, {mode: 0o640});
    }
    if (config.access === 'public') await fs.rm(passwordFile, {force: true});
    if (guide || !existing) {
      const guidePath = path.join(directory, 'docs', 'course-admin-guide.md');
      try {
        await fs.writeFile(guidePath, `---\ntitle: 수강 안내\n---\n\n${textForMarkdown(guide || '이 과정의 강의 자료와 실습 코드는 수업 페이지에서 확인하실 수 있습니다.')}\n`, {
          flag: existing?.config.plainText ? 'w' : 'wx',
        });
      } catch (error) {
        if (error.code === 'EEXIST') throw new InputError('기존 수강 안내 문서의 이름과 충돌합니다.', 409);
        throw error;
      }
    }
    await stageFiles(form, directory);
    try {
      await run(process.execPath, ['scripts/prepare-content.mjs', '--validate-only'], {
        env: {...process.env, COURSES_PATH: draftRoot},
      });
    } catch (error) {
      if (!error.stderr) throw error;
      throw new InputError(error.stderr.trim());
    }
    const target = path.join(root, slug);
    const backup = path.join(work, 'backup');
    if (existing) {
      await fs.writeFile(path.join(work, 'target'), slug, {flag: 'wx'});
      await fs.rename(target, backup);
    }
    try {
      await fs.rename(directory, target);
    } catch (error) {
      if (existing) {
        try { await fs.rename(backup, target); } catch (restoreError) {
          keepBackup = true;
          console.error('교육 과정 복구용 원본 위치:', backup, restoreError);
        }
      } else if (error.code === 'EEXIST' || error.code === 'ENOTEMPTY') throw new InputError('이미 사용 중인 페이지 주소입니다.', 409);
      throw error;
    }
  } finally {
    if (!keepBackup) await fs.rm(work, {recursive: true, force: true}).catch(console.error);
  }
}

async function save(req, res, existingSlug) {
  if (saving) throw new InputError('다른 저장 작업이 진행 중입니다. 잠시 후 다시 시도해 주세요.', 409);
  saving = true;
  let existing;
  let slug = existingSlug;
  let draft;
  try {
    const type = req.headers['content-type'] || '';
    if (!type.startsWith('multipart/form-data;')) throw new InputError('교육 과정 입력 양식을 사용해 주세요.');
    const bytes = await body(req, maxBytes);
    const form = await new Response(bytes, {headers: {'Content-Type': type}}).formData()
      .catch(() => { throw new InputError('교육 과정 입력 양식을 읽을 수 없습니다.'); });
    const title = String(form.get('title') || '').trim();
    const description = String(form.get('description') || '').trim().replace(/\r?\n/g, ' ');
    const access = form.get('access');
    const password = String(form.get('password') || '');
    const guide = String(form.get('guide') || '').trim();
    const availableFrom = dateField(form, 'availableFrom');
    const availableUntil = dateField(form, 'availableUntil');
    draft = {title, description, guide, access, availableFrom, availableUntil};
    slug ||= String(form.get('slug') || '').trim() || `course-${randomBytes(6).toString('hex')}`;
    if (!validSlug.test(slug) || slug.length > 80 || slug === 'settings') throw new InputError('페이지 주소에 사용할 영문 소문자, 숫자, 하이픈을 확인해 주세요.');
    const course = await readCourse(slug);
    if (existingSlug && !course) throw new InputError('교육 과정을 찾을 수 없습니다.', 404);
    if (!existingSlug && course) throw new InputError('이미 사용 중인 페이지 주소입니다.', 409);
    existing = course;
    if (!title || title.length > 120 || /[\r\n]/.test(title) || description.length > 2000 || guide.length > 6000) throw new InputError('과정명과 안내 문구 길이를 확인해 주세요.');
    if (access !== 'public' && access !== 'protected') throw new InputError('수강 접근 방식을 선택해 주세요.');
    if (Buffer.byteLength(password) > 72 || (access === 'protected' && !password && existing?.config.access !== 'protected')) {
      throw new InputError('비밀번호 보호 과정에는 72바이트 이내의 수강 비밀번호가 필요합니다.');
    }
    if (availableFrom && availableUntil && Date.parse(availableFrom) >= Date.parse(availableUntil)) throw new InputError('종료 시각은 시작 시각보다 뒤여야 합니다.');
    const uploads = [...form.getAll('materials'), ...form.getAll('code')].filter((file) => file?.name);
    if (uploads.length > 40) throw new InputError('파일은 최대 40개까지 함께 올릴 수 있습니다.');
    const config = {...existing?.config, title, description, plainText: true, access, availableFrom, availableUntil};
    if (guide) config.adminGuide = guide;
    config.order ??= 10;
    await publish(form, slug, existing, config, guide, password);
    redirect(res, '/admin/?saved=1');
  } catch (error) {
    if (error instanceof InputError && draft) return courseForm(res, slug, existing, error.status, error.message, draft);
    throw error;
  } finally {
    saving = false;
  }
}

const server = http.createServer({requestTimeout: 180000}, async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const route = url.pathname;
    const post = req.method === 'POST';
    if (req.method !== 'GET' && !post) throw new InputError('허용되지 않은 요청 방식입니다.', 405);
    if (post && req.headers.origin !== origin) throw new InputError('이 사이트에서 실행한 요청인지 확인할 수 없습니다.', 403);
    if (route === '/admin/login') return post ? await login(req, res) : loginPage(res);
    const token = currentToken(req);
    if (!sessions.has(token)) return redirect(res, '/admin/login');
    if (route === '/admin/logout' && post) {
      sessions.delete(token);
      return redirect(res, '/admin/login', sessionCookie('', 0));
    }
    if (route === '/admin/' && !post) return await dashboard(res, url.searchParams.has('saved'));
    if (route === '/admin/new') return post ? await save(req, res) : await courseForm(res, '', null);
    const slug = /^\/admin\/courses\/([a-z0-9]+(?:-[a-z0-9]+)*)$/.exec(route)?.[1];
    if (!slug || slug === 'settings') throw new InputError('교육 과정을 찾을 수 없습니다.', 404);
    if (post) return await save(req, res, slug);
    const course = await readCourse(slug);
    if (!course) throw new InputError('교육 과정을 찾을 수 없습니다.', 404);
    await courseForm(res, slug, course);
  } catch (error) {
    if (!(error instanceof InputError)) console.error('관리자 요청 실패:', error);
    if (!res.headersSent) page(res, error.status || 500, '요청 처리 실패',
      `<h1>요청을 처리할 수 없습니다.</h1><p>${escape(error.status ? error.message : '서버의 교육 자료 폴더와 로그를 확인해 주세요.')}</p><a href="/admin/">관리자 페이지</a>`);
  }
});

await restoreInterruptedEdits();
server.listen(Number(process.env.ADMIN_PORT || 3001), process.env.ADMIN_HOST || '0.0.0.0');
