"""通过回环 HTTP 验证 NAS 服务：动态验证码登录、校验、手机上传队列与并发覆盖保护。"""
import base64
import json
import os
import tempfile
import threading
import unittest
from http.client import HTTPConnection
from pathlib import Path
from unittest.mock import patch

import nas_server as nas

PNG = base64.b64decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=')
META = dict(projectCode='', projectName='项目', unitName='', systemName='系统', reportDate='')
PROFILE = dict(reportTitle='报告', exportFilePrefix='证据', unitFieldLabel='单位', unitFieldRequired=False)


def project(name='系统'):
    return {
        'id': 'p', 'groupId': None, 'meta': {**META, 'systemName': name}, 'profile': PROFILE,
        'categories': [dict(id='c', name='分类', type='freestyle', order=1, defaultItems=[])],
        'assets': [dict(id='a', name='资产', categoryId='c', items=[dict(
            id='t', label='检查项', required=False, fromTemplateId=None, images=[])])],
        'createdAt': 1, 'updatedAt': 2,
    }


class NasTest(unittest.TestCase):
    def setUp(self):
        self.data = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.object(nas, 'DATA_DIR', self.data))
        self.enterContext(patch.object(nas, 'AUTH_FILE', self.data / '.auth.json'))
        self.enterContext(patch.object(nas, 'MOBILE_UPLOADS_FILE', self.data / 'mobile-uploads.json'))
        self.enterContext(patch.object(nas, 'ADMIN_HTML_PATH', Path(__file__).with_name('nas_admin.html')))
        self.enterContext(patch.object(nas, 'ADMIN_LOGIN_HTML_PATH', Path(__file__).with_name('nas_admin_login.html')))
        nas.ensure_cookie_secret()
        (self.data / 'projects/p').mkdir(parents=True)
        (self.data / 'projects/p/project.json').write_text(json.dumps(project()), encoding='utf-8')
        self.server = self.enterContext(nas.ThreadingHTTPServer(('127.0.0.1', 0), nas.Handler))
        worker = threading.Thread(target=self.server.serve_forever, args=(0.01,))
        worker.start()
        self.addCleanup(worker.join)
        self.addCleanup(self.server.shutdown)
        self.cookie = ''

    def request(self, path, method='GET', body=None, auth=True, **headers):
        if auth and self.cookie:
            headers.setdefault('Cookie', self.cookie)
        if isinstance(body, dict):
            headers.setdefault('Content-Type', 'application/json')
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

    def login(self):
        code, _, _ = nas.current_login_code()
        status, data, headers = self.request('/api/nas/auth/login', 'POST', {'code': code}, auth=False)
        self.assertEqual(status, 200, data)
        set_cookie = headers.get_all('Set-Cookie') or []
        self.assertTrue(set_cookie and 'nas_session=' in set_cookie[0])
        self.cookie = set_cookie[0].split(';', 1)[0]
        self.assertTrue(data['ok'])

    def test_auth_required_and_dynamic_code_login(self):
        self.assertEqual(self.request('/api/nas/library', auth=False)[0], 401)
        self.assertEqual(self.request('/api/nas/projects/p', auth=False)[0], 401)
        self.assertEqual(self.request('/api/nas/auth/login', 'POST', {'code': '000000'}, auth=False)[0], 401)
        self.assertEqual(self.request('/api/nas/health', auth=False)[0], 401)
        self.login()
        self.assertEqual(self.request('/api/nas/library')[0], 200)
        self.assertEqual(self.request('/admin/')[0], 200)
        self.assertEqual(self.request('/api/nas/auth/status')[1]['authenticated'], True)

    def test_mobile_upload_queue_and_pending_reference_protection(self):
        self.login()
        headers = {'Content-Type': 'image/png', 'X-File-Name': 'photo.png', 'X-Evidence-Mobile': '1'}
        path = '/api/nas/mobile/projects/p/images?assetId=a&itemId=t&imageId=mob-1'
        self.assertEqual(self.request(path, 'POST', PNG, **{**headers, 'X-Evidence-Mobile': ''})[0], 403)
        self.assertEqual(self.request(path, 'POST', b'not png', **headers)[0], 415)
        status, data, _ = self.request(path, 'POST', PNG, **headers)
        self.assertEqual(status, 200, data)
        self.assertEqual(self.request('/api/nas/projects/p/images/mob-1')[1], PNG)
        uploads = self.request('/api/nas/mobile/uploads')[1]['uploads']
        self.assertEqual([entry['imageId'] for entry in uploads], ['mob-1'])

        # 电脑端旧文档并发 PUT 时，尚未 ACK 的手机照片引用不能被覆盖。
        stale = project()
        self.assertEqual(self.request('/api/nas/projects/p', 'PUT', stale)[0], 200)
        doc = self.request('/api/nas/projects/p')[1]
        self.assertEqual(doc['assets'][0]['items'][0]['images'][0]['id'], 'mob-1')
        self.assertEqual(self.request('/api/nas/mobile/uploads/ack', 'POST', {'imageIds': ['mob-1']})[1]['remaining'], 0)
        self.assertEqual(self.request('/api/nas/mobile/uploads')[1]['uploads'], [])

    def test_project_schema_and_image_magic_validation(self):
        self.login()
        invalid = project()
        invalid['assets'][0]['categoryId'] = 'unknown'
        self.assertEqual(self.request('/api/nas/projects/p', 'PUT', invalid)[0], 400)
        self.assertEqual(self.request('/api/nas/groups/g', 'PUT', {})[0], 400)
        self.assertEqual(self.request('/api/nas/projects/p/images/nope')[0], 404)


if __name__ == '__main__':
    unittest.main()
