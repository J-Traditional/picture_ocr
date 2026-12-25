"""仅用于 CI 新建的隔离 Compose 服务，执行时会重建容器。"""
import os
import subprocess
import time
from pathlib import Path
from types import SimpleNamespace

from test_nas_server import NasTest, PROJECT, PNG


def ready(client):
    for _ in range(30):
        try:
            status, data, _ = client.request('/api/nas/health')
            if status == 200 and data['protocol'] == 2:
                return
        except OSError:
            pass
        time.sleep(1)
    raise RuntimeError('Nginx 或 NAS 服务未就绪')


def verify():
    if os.getenv('GITHUB_ACTIONS') != 'true' or not os.getenv('PICTURE_OCR_DATA_DIR'):
        raise RuntimeError('仅在隔离 CI 环境运行')
    client = NasTest()
    client.env = os.environ
    client.server = SimpleNamespace(server_port=int(os.environ['PICTURE_OCR_PORT']))
    ready(client)
    for name in ('mobile-app.html', 'mobile-photo-worker.js'):
        status, body, _ = client.request('/' + name, role=None)
        client.assertEqual(status, 200)
        client.assertEqual(body, (Path('../public') / name).read_bytes())
    client.test_concurrent_writes_and_return_to_old_content()
    print('静态资源、协议版本与并发条件写入通过', flush=True)

    for _ in range(2):
        code = subprocess.check_output(['docker', 'compose', 'exec', '-T', 'nas-api',
                                        'python3', '/app/nas_server.py', 'generate-code'], text=True).strip()
        status, _, headers = client.request('/api/nas/auth/login', 'POST', {'code': code}, None)
        if status == 200:
            break
    client.assertEqual(status, 200)
    cookie = headers['Set-Cookie'].split(';')[0]
    route = '/api/nas/mobile/projects/p/images?assetId=a&itemId=t&imageId=mob-1'
    for _ in range(2):
        status, _, _ = client.request(route, 'POST', PNG, None, Cookie=cookie,
                                      **{'X-Evidence-Mobile': '1', 'Content-Type': 'image/png'})
        client.assertEqual(status, 200)
    saved = client.request('/api/nas/library')[1]['projects'][0]
    client.assertEqual(len(saved['images']), 1)
    print('动态码登录、手机上传与重复提交校验通过', flush=True)
    subprocess.run(['docker', 'compose', 'up', '-d', '--force-recreate'], check=True)
    ready(client)
    client.assertEqual(client.request('/api/nas/library')[1]['projects'][0], saved)
    path = PROJECT + '/images/mob-1?sha256=' + saved['images'][0]['sha256']
    client.assertEqual(client.request(path)[1], PNG)
    merged = {key: saved[key] for key in ('document', 'images')}
    client.assertEqual(client.put(PROJECT, merged, saved['revision'])[0], 200)
    client.assertNotIn('mobile', client.request(PROJECT + '/images')[1])
    print('重建容器、同步读回图片与确认保存通过')


if __name__ == '__main__':
    verify()
