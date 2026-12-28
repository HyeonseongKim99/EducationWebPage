import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import test from 'node:test';
import bcrypt from 'bcryptjs';

const project = path.resolve(import.meta.dirname, '..');
const origin = 'http://localhost';

async function startAdmin(t) {
  const work = await fs.mkdtemp(path.join(os.tmpdir(), 'education-admin-'));
  const courses = path.join(work, 'courses');
  const credentials = path.join(work, 'admin.htpasswd');
  await fs.mkdir(courses);
  await fs.writeFile(credentials, `operator:${await bcrypt.hash('admin-test-password', 10)}\n`);
  const listener = net.createServer().listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const {port} = listener.address();
  await new Promise((resolve) => listener.close(resolve));
  const child = spawn(process.execPath, ['scripts/admin-server.mjs'], {
    cwd: project,
    env: {...process.env, SITE_URL: origin, ADMIN_AUTH_FILE: credentials, COURSES_PATH: courses, ADMIN_PORT: String(port), ADMIN_HOST: '127.0.0.1'},
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    }
    await fs.rm(work, {recursive: true, force: true});
  });
  const base = `http://127.0.0.1:${port}`;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      await fetch(base + '/admin/login');
      return {base, courses};
    } catch {
      await delay(50);
    }
  }
  throw new Error('관리자 테스트 서버에 연결할 수 없습니다.');
}

test('관리자만 입력 양식으로 보호 과정과 강의 파일을 생성하고 수정한다', async (t) => {
  const {base, courses} = await startAdmin(t);
  const request = (route, options) => fetch(base + route, {redirect: 'manual', ...options});
  assert.equal((await request('/admin/new')).headers.get('location'), '/admin/login');
  const loginPage = await request('/admin/login');
  assert.equal(loginPage.headers.get('referrer-policy'), 'same-origin');
  const loginBody = new URLSearchParams({username: 'operator', password: 'admin-test-password'});
  assert.equal((await request('/admin/login', {method: 'POST', body: loginBody})).status, 403);
  assert.equal((await request('/admin/login', {method: 'POST', headers: {Origin: 'null'}, body: loginBody})).status, 403);
  const login = await request('/admin/login', {method: 'POST', headers: {Origin: origin}, body: loginBody});
  assert.equal(login.status, 303);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const headers = {Origin: origin, Cookie: cookie};
  const fields = {
    slug: 'gmtck-test',
    title: 'GMTCK & 실습 {1}',
    description: '강의 소개',
    guide: '안내 <예시>',
    access: 'protected',
    availableFrom: '2026-12-28T00:00',
    availableUntil: '2027-01-11T00:00',
  };
  const form = new FormData();
  for (const [key, value] of Object.entries({...fields, password: 'course-test-password'})) form.set(key, value);
  form.set('materials', new Blob(['PDF contents']), '강의 자료.pdf');
  form.set('code', new Blob(['print("class")']), 'lesson.py');
  const created = await request('/admin/new', {method: 'POST', headers, body: form});
  assert.equal(created.status, 303, await created.text());
  const directory = path.join(courses, fields.slug);
  const settings = JSON.parse(await fs.readFile(path.join(directory, 'course.json'), 'utf8'));
  assert.equal(settings.availableUntil, '2027-01-11T00:00:00+09:00');
  assert.equal(settings.title, fields.title);
  assert.equal(await fs.readFile(path.join(directory, 'materials', '강의 자료.pdf'), 'utf8'), 'PDF contents');
  const hash = (await fs.readFile(path.join(directory, 'auth.htpasswd'), 'utf8')).trim().split(':')[1];
  assert.equal(await bcrypt.compare('course-test-password', hash), true);
  const edit = new FormData();
  for (const [key, value] of Object.entries({...fields, title: 'GMTCK 수정'})) edit.set(key, value);
  edit.set('remove-code', 'lesson.py');
  edit.set('materials', new Blob(['Updated contents']), '강의 자료.pdf');
  const edited = await request('/admin/courses/gmtck-test', {method: 'POST', headers, body: edit});
  assert.equal(edited.status, 303, await edited.text());
  assert.equal(await fs.readFile(path.join(directory, 'materials', '강의 자료.pdf'), 'utf8'), 'Updated contents');
  assert.deepEqual(await fs.readdir(path.join(directory, 'code')), []);
  assert.equal((await request('/admin/logout', {method: 'POST', headers})).status, 303);
  assert.equal((await request('/admin/', {headers})).headers.get('location'), '/admin/login');
});
