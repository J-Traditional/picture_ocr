"""通过回环 HTTP 和隔离文件目录验证 NAS 服务。"""
import base64
import hashlib
import json
import os
import secrets
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from http.client import HTTPConnection
from pathlib import Path
from unittest.mock import patch

import nas_server as nas


PROJECT = '/api/nas/projects/p'
GROUP = '/api/nas/groups/g'
PRESET = '/api/nas/presets/default'
CREATE = {'If-None-Match': '*'}
PNG = base64.b64decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=')
GIF = base64.b64decode('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==')
META = dict(projectCode='', projectName='项目', unitName='', reportDate='')
PROFILE = dict(reportTitle='报告', exportFilePrefix='证据', unitFieldLabel='单位', unitFieldRequired=False)


def image(data=PNG, mime='image/png'):
    return dict(imageId='i', mimeType=mime, size=len(data), sha256=hashlib.sha256(data).hexdigest())


def url(entry):
    return PROJECT + '/images/i?sha256=' + entry['sha256']


def project(name, entry=None):
    ref = dict(id='i', fileName='截图', caption='', uploadedAt='2026-01-01')
    item = dict(id='t', label='检查项', required=False, fromTemplateId=None, images=[ref] if entry else [])
    category = dict(id='c', name='分类', type='freestyle', order=1, defaultItems=[])
    asset = dict(id='a', name='资产', categoryId='c', items=[item])
    doc = dict(id='p', meta=dict(META, systemName=name), categories=[category], assets=[asset],
               groupId=None, createdAt=1, updatedAt=2)
    return dict(document=doc, images=[entry] if entry else [])


class NasTest(unittest.TestCase):
    def setUp(self):
        self.data = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.object(nas, 'DATA_DIR', self.data))
        self.enterContext(patch.object(nas, 'ADMIN_HTML_PATH', Path(__file__).with_name('nas_admin.html')))
        self.env = {'NAS_WRITE_PASSWORD': secrets.token_hex(), 'NAS_READ_PASSWORD': secrets.token_hex()}
        self.enterContext(patch.dict(os.environ, self.env))
        self.server = self.enterContext(nas.ThreadingHTTPServer(('127.0.0.1', 0), nas.Handler))
        worker = threading.Thread(target=self.server.serve_forever, args=(0.01,))
        worker.start()
        self.addCleanup(worker.join)
        self.addCleanup(self.server.shutdown)

    def request(self, path, method='GET', body=None, role='writer', **headers):
        if role:
            key = 'NAS_WRITE_PASSWORD' if role == 'writer' else 'NAS_READ_PASSWORD'
            token = base64.b64encode(f'{role}:{self.env[key]}'.encode()).decode()
            headers['Authorization'] = 'Basic ' + token
        if isinstance(body, dict):
            headers['Content-Type'] = 'application/json'
            body = json.dumps(body).encode()
        conn = HTTPConnection('127.0.0.1', self.server.server_port, timeout=5)
        try:
            conn.request(method, path, body, headers)
            response = conn.getresponse()
            data = response.read()
            if data and response.headers.get_content_type() == 'application/json':
                data = json.loads(data)
            return response.status, data, response.headers
        finally:
            conn.close()

    def test_mobile_capture_and_conditional_sync(self):
        login = '/api/nas/auth/login'
        self.assertEqual(self.request(login, 'POST', {}, None)[0], 403)
        self.enterContext(patch.dict(os.environ, NAS_MOBILE='1'))
        code = nas.current_login_code()[0]
        status, _, headers = self.request(login, 'POST', {'code': code}, None)
        self.assertEqual(status, 200)
        cookie = headers['Set-Cookie'].split(';')[0]
        self.assertEqual(self.request(PROJECT, 'PUT', {}, None, Cookie=cookie)[0], 401)
        original = project('同步')
        rev = self.request(PROJECT, 'PUT', original, **CREATE)[1]['revision']
        route = '/api/nas/mobile/projects/p/images?assetId=a&itemId=t&imageId=mob-1'
        def upload(data=PNG, path=route):
            return self.request(path, 'POST', data, None, Cookie=cookie,
                                **{'X-Evidence-Mobile': '1', 'Content-Type': 'image/png'})[0]
        self.assertEqual(upload(b'bad'), 400)
        self.assertEqual(upload(path=route.replace('itemId=t', 'itemId=x')), 400)
        self.assertEqual(upload(), 200)
        self.assertEqual(upload(), 200)
        self.assertEqual(upload(PNG + b'x'), 409)
        self.assertEqual(self.request(PROJECT, 'PUT', original, **{'If-Match': f'"{rev}"'})[0], 412)
        listing = self.request(PROJECT + '/images')[1]
        self.assertEqual(listing['mobile']['base'], rev)
        self.assertEqual(len(listing['images']), 1)
        self.assertEqual(self.request('/api/nas/mobile/projects/p/images/mob-1', role=None, Cookie=cookie)[1], PNG)
        saved = self.request('/api/nas/library')[1]['projects'][0]
        condition = {'If-Match': '"' + saved['revision'] + '"'}
        self.assertEqual(self.request(PROJECT, 'PUT', original, **condition)[0], 412)
        merged = {k: saved[k] for k in ('document', 'images')}
        self.assertEqual(self.request(PROJECT, 'PUT', merged, **condition)[0], 200)
        self.assertNotIn('mobile', self.request(PROJECT + '/images')[1])

    def test_permissions(self):
        for path in ['/', '/admin/', '/admin', '/api/nas/health', '/api/nas/library', '/api/nas/projects/p']:
            status, _, headers = self.request(path, role=None)
            self.assertEqual(status, 401, path)
            self.assertTrue(headers['WWW-Authenticate'].startswith('Basic '))
        self.assertEqual(self.request('/admin/', role='reader')[0], 200)
        self.assertEqual(self.request('/api/nas/library', role='reader')[0], 200)
        self.assertEqual(self.request('/api/nas/health')[1]['protocol'], 2)
        for path in ['/api/nas/projects/p', '/api/nas/projects/p/images/i', '/api/nas/groups/g', '/api/nas/presets/default']:
            self.assertEqual(self.request(path, 'PUT', {}, role=None)[0], 401)
            self.assertEqual(self.request(path, 'PUT', {}, role='reader')[0], 403)
            self.assertEqual(self.request(path, 'DELETE')[0], 405)
        self.assertFalse(list(self.data.iterdir()))

    def test_fail_closed(self):
        for invalid in ['', '   ', self.env['NAS_READ_PASSWORD']]:
            with patch.dict(os.environ, NAS_WRITE_PASSWORD=invalid):
                for path in ['/api/nas/library', '/admin/']:
                    self.assertEqual(self.request(path, role='reader')[0], 503)
        for bad in ['Basic !!!', 'Basic YWJj', 'Bearer wrong']:
            self.assertEqual(self.request('/api/nas/health', role=None, Authorization=bad)[0], 401)

    def put(self, path, payload, revision=None):
        condition = CREATE if revision is None else {'If-Match': f'"{revision}"'}
        return self.request(path, 'PUT', payload, **condition)[:2]

    def test_conditional_publication(self):
        group = dict(META, id='g', createdAt=1, updatedAt=2)
        preset = dict(version=1, name='模板', categories=[], profile=PROFILE)
        for path, first, second in [(GROUP, group, dict(group, projectName='另一个项目')),
                                    (PRESET, preset, dict(preset, name='新模板')),
                                    (PROJECT, project('甲'), project('乙'))]:
            with self.subTest(path=path):
                self.assertIn(self.request(path, 'PUT', first)[0], (409, 412))
                status, created = self.put(path, first)
                self.assertEqual(status, 200)
                rev = created['revision']
                self.assertTrue(rev and '"' not in rev)
                self.assertEqual(self.put(path, first), (200, created))
                self.assertEqual(self.put(path, second)[0], 412)
                for headers in [{'If-Match': '*'}, {'If-Match': rev}, {**CREATE, 'If-Match': f'"{rev}"'}]:
                    self.assertEqual(self.request(path, 'PUT', second, **headers)[0], 412)
                status, updated = self.put(path, second, rev)
                self.assertEqual(status, 200)
                self.assertNotEqual(updated, created)
                self.assertEqual(self.put(path, second, rev), (200, updated))
                self.assertEqual(self.put(path, first, rev)[0], 412)
                self.assertEqual(self.request(path)[1], second.get('document', second))
        library = self.request('/api/nas/library', role='reader')[1]
        self.assertEqual(library['projects'], [dict(project('乙'), revision=updated['revision'])])
        self.assertEqual(library['groups'][0]['projectName'], '另一个项目')
        self.assertEqual(library['defaultPreset']['name'], '新模板')
        self.assertTrue(library['groupRevisions']['g'])

    def test_concurrent_writes_and_return_to_old_content(self):
        original = project('甲')
        rev = self.put(PROJECT, original)[1]['revision']
        with ThreadPoolExecutor(2) as pool:
            results = list(pool.map(lambda name: self.put(PROJECT, project(name), rev), ['乙', '丙']))
        self.assertEqual(sorted(code for code, _ in results), [200, 412])
        winner = next(value['revision'] for code, value in results if code == 200)
        restored = self.put(PROJECT, original, winner)[1]['revision']
        self.assertNotEqual(restored, rev)
        self.assertEqual(self.put(PROJECT, project('丁'), rev)[0], 412)

    def test_legacy_and_corrupt_json_not_replaced(self):
        path = self.data / 'projects/p/project.json'
        path.parent.mkdir(parents=True)
        for original in [b'{', json.dumps(project('旧系统')['document']).encode()]:
            path.write_bytes(original)
            self.assertEqual(self.put(PROJECT, project('新系统'))[0], 409)
            self.assertEqual(self.request('/api/nas/library')[0], 409)
            self.assertEqual(path.read_bytes(), original)

    def upload(self, entry, data):
        return self.request(url(entry), 'PUT', data, **{'Content-Type': entry['mimeType']})[0]

    def test_publish_only_complete_matching_images(self):
        entry = image()
        payload = project('甲', entry)
        self.assertNotEqual(self.put(PROJECT, payload)[0], 200)
        self.assertNotEqual(self.upload(entry, GIF), 200)
        self.assertNotEqual(self.upload(image(PNG, 'image/jpeg'), PNG), 200)
        self.assertEqual(self.upload(entry, PNG), 200)
        self.assertEqual(self.upload(entry, PNG), 200)
        self.assertEqual(self.request('/api/nas/library')[1]['projects'], [])
        for bad in [[], [entry, entry], [dict(entry, imageId='other')], [dict(entry, size=1)],
                    [dict(entry, mimeType='image/jpeg')], [dict(entry, sha256='x')]]:
            self.assertNotEqual(self.put(PROJECT, dict(payload, images=bad))[0], 200)
        self.assertNotEqual(self.put(PROJECT, dict(project('甲'), images=[entry]))[0], 200)
        self.assertNotEqual(self.put(PROJECT, dict(payload, document=dict(payload['document'], id='other')))[0], 200)
        rev = self.put(PROJECT, payload)[1]['revision']
        newer = image(GIF, 'image/gif')
        self.assertEqual(self.upload(newer, GIF), 200)
        self.assertEqual(self.request('/api/nas/health')[1]['imageCount'], 1)
        self.assertEqual(self.request('/api/nas/library')[1]['projects'], [dict(payload, revision=rev)])
        self.assertEqual(self.put(PROJECT, project('乙', newer), rev)[0], 200)
        for descriptor, data in [(entry, PNG), (newer, GIF)]:
            status, body, headers = self.request(url(descriptor), role='reader')
            self.assertEqual((status, body, headers['Content-Type']), (200, data, descriptor['mimeType']))
        self.assertNotEqual(self.request(PROJECT + '/images/i')[0], 200)

    def test_reject_incomplete_records_before_publishing(self):
        payload = project('系统')
        invalid_asset = project('系统')
        invalid_asset['document']['assets'][0]['categoryId'] = 'unknown'
        invalid_item = project('系统')
        del invalid_item['document']['assets'][0]['items'][0]['id']
        for path, value in [(PROJECT, invalid_asset), (PROJECT, invalid_item),
                            (GROUP, dict(META, id='wrong', createdAt=0, updatedAt=0)),
                            (PRESET, dict(version=1, name='模板', categories=[], profile={}))]:
            with self.subTest(path=path):
                self.assertEqual(self.put(path, value)[0], 400)
        self.assertEqual(self.request('/api/nas/library')[1]['projects'], [])
        self.assertEqual(self.put(PROJECT, payload)[0], 200)

    def test_atomic_failure_and_metadata_corruption(self):
        payload = project('甲')
        rev = self.put(PROJECT, payload)[1]['revision']
        path = self.data / 'projects/p/project.json'
        before = path.read_bytes()
        with patch.object(os, 'replace', side_effect=OSError('模拟写入失败')):
            self.assertEqual(self.put(PROJECT, project('乙'), rev)[0], 500)
        self.assertEqual(list(path.parent.iterdir()), [path])
        self.assertEqual(path.read_bytes(), before)
        self.assertEqual(self.request(PROJECT)[1], payload['document'])
        damaged = before.replace('甲'.encode(), '丙'.encode())
        self.assertNotEqual(damaged, before)
        path.write_bytes(damaged)
        self.assertEqual(self.request('/api/nas/library')[0], 409)
        self.assertEqual(self.put(PROJECT, project('新'), rev)[0], 409)
        self.assertEqual(path.read_bytes(), damaged)

    def test_corrupt_image_blocks_reads_and_idempotent_commit(self):
        entry = image()
        self.assertEqual(self.upload(entry, PNG), 200)
        payload = project('甲', entry)
        rev = self.put(PROJECT, payload)[1]['revision']
        path, = self.data.rglob('*.png')
        path.write_bytes(PNG[:-1] + b'!')
        self.assertNotEqual(self.request(url(entry))[0], 200)
        self.assertNotEqual(self.put(PROJECT, payload, rev)[0], 200)
        self.assertNotEqual(self.upload(entry, PNG), 200)
        self.assertEqual(path.read_bytes(), PNG[:-1] + b'!')


if __name__ == '__main__':
    unittest.main()
