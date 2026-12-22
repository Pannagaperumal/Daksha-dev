import shutil
import tempfile
from unittest.mock import MagicMock, patch

from django.core.files.uploadedfile import SimpleUploadedFile
from django.test import TestCase, override_settings

from .links import LinkError, _check_public, fetch_link, html_to_text
from .models import Document

URL = '/api/documents/documents/'
MEDIA = tempfile.mkdtemp()


def fake_response(body=b'', content_type='text/html', location=None):
    r = MagicMock(ok=True, is_redirect=bool(location))
    r.headers = {'Content-Type': content_type, 'Location': location}
    r.iter_content.return_value = [body]
    r.__enter__.return_value = r
    return r


class LinkTests(TestCase):
    def test_html_to_text_keeps_content_only(self):
        title, text = html_to_text(
            '<title>Lease &amp; terms</title><script>x()</script><nav>Menu</nav><svg/>'
            '<h1>Rent</h1><p>Due   on the <b>1st</b></p>'
        )
        self.assertEqual((title, text), ('Lease & terms', 'Rent\nDue on the 1st'))

    def test_private_addresses_and_schemes_refused(self):
        for url in ('http://127.0.0.1:2100/', 'http://localhost/', 'http://10.0.0.1/', 'http://[::1]/',
                    'http://169.254.169.254/', 'http://[::ffff:127.0.0.1]/', 'file:///etc/passwd', 'http://x:99999/'):
            with self.subTest(url), self.assertRaises(LinkError):
                _check_public(url)

    @patch('documents.links.requests.get', return_value=fake_response(location='http://127.0.0.1/'))
    def test_redirect_to_private_address_refused(self, get):
        with self.assertRaises(LinkError):
            fetch_link('http://1.1.1.1/')
        self.assertEqual(get.call_count, 1)

    @patch('documents.links.requests.get')
    def test_charset_and_size_limit(self, get):
        get.return_value = fake_response('<meta charset="latin-1"><p>café'.encode('latin-1'))
        self.assertEqual(fetch_link('http://1.1.1.1/')[1].read().decode(), 'café')
        get.return_value = fake_response(b'x' * (10 * 1024 * 1024 + 1))
        with self.assertRaises(LinkError):
            fetch_link('http://1.1.1.1/')


@override_settings(MEDIA_ROOT=MEDIA)
@patch('documents.views.requests.post')
class CreateTests(TestCase):
    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(MEDIA, ignore_errors=True)
        super().tearDownClass()

    def test_link_is_saved_and_indexed(self, post):
        with patch('documents.links.requests.get', return_value=fake_response(b'<title>T</title><p>Hello')):
            r = self.client.post(URL, {'source_url': 'http://1.1.1.1/a'})
        self.assertEqual(r.status_code, 201, r.content)
        self.assertEqual((r.json()['title'], r.json()['file_extension'], r.json()['is_indexed']), ('T', '.txt', True))
        self.assertEqual(Document.objects.get().source_url, 'http://1.1.1.1/a')

    def test_image_is_sent_with_its_type(self, post):
        r = self.client.post(URL, {'title': 'x', 'file': SimpleUploadedFile('a.PNG', b'data')})
        self.assertTrue(r.json()['is_indexed'])
        self.assertEqual(post.call_args.kwargs['files']['file'][2], 'image/png')

    def test_unsupported_type_is_kept_but_reported(self, post):
        r = self.client.post(URL, {'title': 'x', 'file': SimpleUploadedFile('a.zip', b'data')})
        self.assertIn('Unsupported file type', r.json()['ingest_error'])
        post.assert_not_called()

    def test_needs_exactly_one_of_file_or_link(self, post):
        self.assertEqual(self.client.post(URL, {'title': 'x'}).status_code, 400)
