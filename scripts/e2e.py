"""End-to-end check: real Django, RAG server and Chroma, with small stand-ins for the AI models.

Needs Chroma running at CHROMA_URL. Uses a temporary database, media folder and collection.
    backend/.venv/bin/python scripts/e2e.py
"""
import base64
import json
import os
import re
import signal
import struct
import subprocess
import sys
import tempfile
import threading
import time
import uuid
import zlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import requests

ROOT = Path(__file__).resolve().parent.parent
MODELS, DJANGO, RAG = 28081, 28000, 22100
DOCS = f'http://localhost:{DJANGO}/api/documents/documents/'
IMAGE_TEXT = 'RENT RECEIPT 4471. Received from Meera Kulkarni. Amount paid 27500 rupees.'


def embed(text: str) -> list[float]:
    """Bag of words: texts that share words get similar vectors."""
    vector = [0.0] * 256
    for word in re.findall(r'\w+', text.lower()):
        vector[zlib.crc32(word.encode()) % 256] += 1
    norm = sum(x * x for x in vector) ** 0.5 or 1
    return [x / norm for x in vector]


class Models(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def send(self, body: bytes, content_type='application/json'):
        self.send_response(200)
        self.send_header('Content-Type', content_type)
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        self.send(b'{"status":"ok"}')

    def do_POST(self):
        req = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        if self.path.endswith('/embeddings'):
            texts = req['input'] if isinstance(req['input'], list) else [req['input']]
            vectors = [embed(t) for t in texts]
            if req.get('encoding_format') == 'base64':
                vectors = [base64.b64encode(struct.pack('<256f', *v)).decode() for v in vectors]
            data = [{'object': 'embedding', 'index': i, 'embedding': v} for i, v in enumerate(vectors)]
            usage = {'prompt_tokens': 1, 'total_tokens': 1}
            return self.send(json.dumps({'object': 'list', 'data': data, 'model': 'stub', 'usage': usage}).encode())
        if req.get('stream'):
            # Echo the prompt, so the test can see that the right passage reached the model.
            text = ' '.join(str(m['content']) for m in req['messages'])
            choice = {'index': 0, 'delta': {'role': 'assistant', 'content': text}, 'finish_reason': None}
            chunk = {'id': 'x', 'object': 'chat.completion.chunk', 'created': 0, 'model': 'stub', 'choices': [choice]}
            return self.send(f'data: {json.dumps(chunk)}\n\ndata: [DONE]\n\n'.encode(), 'text/event-stream')
        is_image = isinstance(req['messages'][0]['content'], list)
        content = IMAGE_TEXT if is_image else '{"blocks":[],"follow_ups":["Next?"]}'
        self.send(json.dumps({'choices': [{'message': {'role': 'assistant', 'content': content}}]}).encode())


def ask(query: str) -> tuple[list[str], str, list[dict]]:
    response = requests.post(f'http://localhost:{RAG}/chat', json={'query': query}, timeout=30)
    lines = [json.loads(line) for line in response.text.splitlines()]
    assert not [x for x in lines if 'error' in x], lines
    titles = [s['metadata']['title'] for x in lines for s in x.get('sources', [])]
    return titles, ''.join(x.get('token', '') for x in lines), lines


def add(name: str, body: bytes) -> dict:
    response = requests.post(DOCS, files={'file': (name, body)}, timeout=60)
    assert response.status_code == 201, response.text
    document = response.json()
    assert document['is_indexed'], document
    return document


def checks():
    note = add('lease.txt', b'The lease deposit is 90000 rupees, held by landlord Farhan Qureshi.')
    image = add('receipt.png', b'not a real picture: the vision model is a stand-in')
    print('ok  text file and image indexed')

    titles, answer, lines = ask('Which landlord holds the lease deposit?')
    assert titles[0] == 'lease.txt' and 'Farhan Qureshi' in answer, (titles, answer)
    assert any(isinstance(x.get('cards'), dict) for x in lines), 'no cards in the reply'
    titles, answer, _ = ask('What amount was paid on the rent receipt?')
    assert titles[0] == 'receipt.png' and '27500' in answer, (titles, answer)
    print('ok  questions reach the right source')

    response = requests.post(DOCS, data={'source_url': f'http://localhost:{RAG}/health'}, timeout=30)
    assert response.status_code == 400 and 'private network' in response.text, response.text
    print('ok  private link refused')

    assert requests.delete(f'{DOCS}{note["id"]}/', timeout=30).status_code == 204
    titles, answer, _ = ask('Which landlord holds the lease deposit?')
    assert titles == ['receipt.png'] and 'Farhan' not in answer, (titles, answer)
    print('ok  removed document is no longer searchable')

    assert requests.delete(f'{DOCS}{image["id"]}/', timeout=30).status_code == 204
    titles, answer, _ = ask('Anything left?')
    assert titles == [] and 'No matching' in answer, (titles, answer)
    print('ok  empty library is handled')


def wait_for(url: str, process: subprocess.Popen):
    for _ in range(60):
        if process.poll() is not None:
            break
        try:
            if requests.get(url, timeout=2).ok:
                return
        except requests.RequestException:
            pass
        time.sleep(0.5)
    raise SystemExit(f'{url} did not start')


def main():
    server = ThreadingHTTPServer(('localhost', MODELS), Models)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    models = f'http://localhost:{MODELS}/v1'
    with tempfile.TemporaryDirectory() as tmp:
        env = {
            **os.environ,
            'SQLITE_PATH': f'{tmp}/db.sqlite3',
            'MEDIA_ROOT': f'{tmp}/media',
            'RAG_APP_SERVER_URL': f'http://localhost:{RAG}',
            'APP_SERVER_PORT': str(RAG),
            'LOCAL_CHAT_URL': models,
            'LOCAL_EMBEDDINGS_URL': models,
            'LOCAL_VISION_URL': models,
            'CHROMA_COLLECTION': f'e2e_{uuid.uuid4().hex}',
            'CHAT_CARDS': 'on',
            'RETRIEVAL_K': '2',
        }
        manage = [sys.executable, str(ROOT / 'backend/manage.py')]
        subprocess.run([*manage, 'migrate', '--noinput', '-v', '0'], env=env, check=True)
        processes = []
        try:
            for command, cwd, url in (
                ([*manage, 'runserver', '--noreload', str(DJANGO)], ROOT, DOCS),
                (['npx', 'tsx', 'src/app-server.ts'], ROOT / 'rag-backend', f'http://localhost:{RAG}/health'),
            ):
                processes.append(subprocess.Popen(command, cwd=cwd, env=env, start_new_session=True))
                wait_for(url, processes[-1])
            checks()
        finally:
            for process in processes:
                try:
                    os.killpg(process.pid, signal.SIGTERM)
                except ProcessLookupError:
                    pass
                process.wait(timeout=10)
    print('End-to-end check passed')


if __name__ == '__main__':
    main()
