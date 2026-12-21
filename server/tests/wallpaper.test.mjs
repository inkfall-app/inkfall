import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { handleSessionApi } from '../sessions/routes.mjs';
import { SessionStore } from '../sessions/store.mjs';
import { MAX_WALLPAPER_VIDEO_BYTES } from '../sessions/wallpaper.mjs';

async function fixture(t, extra = {}) {
  const temp = await realpath(tmpdir());
  const dir = await mkdtemp(join(temp, 'wb-wallpaper-'));
  const dataDir = join(dir, 'data');
  const store = new SessionStore(join(dataDir, 'workbench.db'));
  const options = { dataDir, findSteamPath: () => null, ...extra };
  const server = http.createServer((req, res) => {
    void handleSessionApi(req, res, req.url.split('?', 1)[0], store, options);
  });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    store.close();
    assert.equal(dirname(await realpath(dir)), temp);
    await rm(dir, { recursive: true, force: true });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = 'http://127.0.0.1:' + server.address().port + '/api/wallpaper';
  return { url, dir, store, options, videos: join(dataDir, 'wallpaper') };
}

const put = (url, body, mime) => fetch(url, { method: 'PUT', body, headers: { 'content-type': mime } });
const bytes = async (response) => Buffer.from(await response.arrayBuffer());

test('video streams from disk with byte ranges and can replace or be replaced by a legacy image', async (t) => {
  const { url, store, videos } = await fixture(t);
  const image = Buffer.from([1, 2, 3]);
  const imageVersion = store.saveAsset('wallpaper', 'image/png', image);
  assert.deepEqual(await bytes(await fetch(url + '?v=' + imageVersion)), image);

  const video = Buffer.from('0123456789');
  const upload = await put(url, video, 'video/mp4');
  assert.equal(upload.status, 200);
  const { wallpaper } = await upload.json();
  assert.equal(wallpaper.mime, 'video/mp4');
  assert.equal(wallpaper.size, video.length);
  assert.ok(wallpaper.updatedAt > imageVersion);
  const videoUrl = url + '?v=' + wallpaper.updatedAt;
  assert.deepEqual(await (await fetch(url + '/info')).json(), { wallpaper });
  const [name] = await readdir(videos);
  assert.deepEqual(await readdir(videos), [name]);
  assert.equal(store.loadAsset('wallpaper').data.toString(), name);
  assert.deepEqual(await readFile(join(videos, name)), video);

  const response = await fetch(videoUrl);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'video/mp4');
  assert.equal(response.headers.get('accept-ranges'), 'bytes');
  assert.deepEqual(await bytes(response), video);
  for (const [range, start, end] of [['bytes=2-5', 2, 5], ['bytes=-3', 7, 9], ['bytes=7-', 7, 9], ['bytes=8-99', 8, 9]]) {
    const partial = await fetch(videoUrl, { headers: { range } });
    assert.equal(partial.status, 206);
    assert.equal(partial.headers.get('accept-ranges'), 'bytes');
    assert.equal(partial.headers.get('content-range'), 'bytes ' + start + '-' + end + '/' + video.length);
    assert.equal(Number(partial.headers.get('content-length')), end - start + 1);
    assert.deepEqual(await bytes(partial), video.subarray(start, end + 1));
  }
  const invalid = await fetch(videoUrl, { headers: { range: 'bytes=10-' } });
  assert.equal(invalid.status, 416);
  assert.equal(invalid.headers.get('content-range'), 'bytes */' + video.length);

  assert.equal((await put(url, image, 'image/png')).status, 200);
  assert.deepEqual(await bytes(await fetch(url)), image);
  assert.equal((await fetch(videoUrl, { headers: { range: 'bytes=0-' } })).status, 404);
  assert.deepEqual(await readdir(videos), []);
  assert.equal((await put(url, video, 'video/webm')).status, 200);
  assert.equal((await fetch(url, { method: 'DELETE' })).status, 204);
  assert.deepEqual(await readdir(videos), []);
  assert.deepEqual(await (await fetch(url + '/info')).json(), { wallpaper: null });
});

test('video rejects an oversized Content-Length at the production limit before receiving the body', async (t) => {
  const { url } = await fixture(t);
  const status = await new Promise((resolve, reject) => {
    const request = http.request(url, {
      method: 'PUT',
      headers: { 'content-type': 'video/mp4', 'content-length': MAX_WALLPAPER_VIDEO_BYTES + 1 }
    }, (response) => {
      response.resume();
      response.on('end', () => resolve(response.statusCode));
    });
    request.on('error', reject);
    request.end();
  });
  assert.equal(status, 413);
});

test('video rejects oversized chunked uploads, empty bodies and unsupported MIME types', async (t) => {
  const { url, videos } = await fixture(t, { maxVideoBytes: 16 });
  const video = Buffer.from('retained video');
  assert.equal((await put(url, video, 'video/webm')).status, 200);
  const previous = await readdir(videos);
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(Buffer.alloc(10));
      controller.enqueue(Buffer.alloc(10));
      controller.close();
    }
  });
  const oversized = await fetch(url, {
    method: 'PUT', headers: { 'content-type': 'video/webm' }, body, duplex: 'half'
  });
  assert.equal(oversized.status, 413);
  assert.deepEqual(await readdir(videos), previous);
  assert.equal((await put(url, Buffer.alloc(0), 'video/mp4')).status, 400);
  assert.equal((await put(url, video, 'video/quicktime')).status, 415);
  assert.deepEqual(await readdir(videos), previous);
  assert.deepEqual(await bytes(await fetch(url)), video);
});

function workshop(library) {
  return join(library, 'steamapps', 'workshop', 'content', '431960');
}

async function project(root, id, manifest, files = {}) {
  const dir = join(root, id);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'project.json'), JSON.stringify(manifest));
  for (const [name, contents] of Object.entries(files)) {
    const path = join(dir, name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, contents);
  }
  return dir;
}

test('Workshop lists video projects from multiple libraries, counts other types, and imports a copy', async (t) => {
  const { url, dir, options } = await fixture(t);
  const engine = url + '/engine';
  assert.deepEqual(await (await fetch(engine)).json(), {
    found: false, items: [], unsupported: { scene: 0, web: 0, other: 0 }
  });

  const steam = join(dir, 'Steam');
  const library = join(dir, 'Other Library');
  const video = Buffer.from('workshop video');
  const cover = Buffer.from('GIF89a');
  const item = await project(workshop(library), '431960001', {
    type: 'ViDeO', file: 'assets\\wallpaper.MP4', preview: 'cover.gif', title: 'Aurora'
  }, { 'assets/wallpaper.MP4': video, 'cover.gif': cover });
  await project(workshop(library), '2', { type: 'SCENE', file: 'scene.pkg' });
  await project(workshop(steam), '3', { type: 'web', file: 'index.html' });
  await project(workshop(steam), '4', { type: 'application' });
  await project(workshop(steam), '5', { type: 'video', file: 'sea.webm', title: 'Sea' }, { 'sea.webm': 'ok' });
  const escaped = library.replace(/\\/g, '\\\\');
  await writeFile(join(steam, 'steamapps', 'libraryfolders.vdf'), [
    '"libraryfolders"', '{', '// "path" "ignored"', '  "1" { "path" "' + escaped + '" }', '}'
  ].join('\n'));
  options.findSteamPath = () => steam;

  const list = await fetch(engine);
  assert.equal(list.status, 200);
  assert.deepEqual(await list.json(), {
    found: true,
    items: [
      { id: '431960001', title: 'Aurora', size: video.length, hasPreview: true },
      { id: '5', title: 'Sea', size: 2, hasPreview: false }
    ],
    unsupported: { scene: 1, web: 1, other: 1 }
  });
  const preview = await fetch(engine + '/431960001/preview');
  assert.equal(preview.status, 200);
  assert.equal(preview.headers.get('content-type'), 'image/gif');
  assert.deepEqual(await bytes(preview), cover);
  assert.equal((await fetch(engine + '/2/use', { method: 'POST' })).status, 404);
  const use = await fetch(engine + '/431960001/use', { method: 'POST' });
  assert.equal(use.status, 200);
  const result = await use.json();
  assert.equal(result.wallpaper.mime, 'video/mp4');
  assert.equal(result.wallpaper.size, video.length);
  assert.deepEqual(await (await fetch(url + '/info')).json(), result);
  await unlink(join(item, 'assets', 'wallpaper.MP4'));
  assert.deepEqual(await bytes(await fetch(url)), video);
});

test('Workshop rejects non-numeric IDs and paths escaping the project directory', async (t) => {
  const { url, dir, options } = await fixture(t);
  const steam = join(dir, 'Steam');
  const root = workshop(steam);
  options.findSteamPath = () => steam;
  const engine = url + '/engine';
  await project(root, '1', { type: 'video', file: '../outside.mp4' });
  await writeFile(join(root, 'outside.mp4'), 'outside');
  await project(root, '2', {
    type: 'video', file: 'wallpaper.mp4', preview: '..\\outside.jpg'
  }, { 'wallpaper.mp4': 'inside' });
  await writeFile(join(root, 'outside.jpg'), 'outside');
  const linked = await project(root, '3', { type: 'video', file: 'link/outside.mp4' });
  await symlink(root, join(linked, 'link'), process.platform === 'win32' ? 'junction' : 'dir');

  assert.equal((await fetch(engine + '/abc/preview')).status, 400);
  assert.equal((await fetch(engine + '/..%2f1/use', { method: 'POST' })).status, 400);
  assert.equal((await fetch(engine + '/1/use', { method: 'POST' })).status, 404);
  assert.equal((await fetch(engine + '/2/preview')).status, 404);
  assert.equal((await fetch(engine + '/3/use', { method: 'POST' })).status, 404);
  const { items } = await (await fetch(engine)).json();
  assert.deepEqual(items, [{ id: '2', title: '2', size: 6, hasPreview: false }]);
  assert.deepEqual(await (await fetch(url + '/info')).json(), { wallpaper: null });
});
