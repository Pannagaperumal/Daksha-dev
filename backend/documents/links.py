"""Fetch a web link and turn it into a file the normal document pipeline can ingest."""
import ipaddress
import re
import socket
from html.parser import HTMLParser
from urllib.parse import urljoin, urlsplit

import requests
from django.core.files.base import ContentFile

MAX_BYTES = 10 * 1024 * 1024
FILE_TYPES = {
    'application/pdf': '.pdf',
    'image/png': '.png',
    'image/jpeg': '.jpg',
    'image/webp': '.webp',
    'text/plain': '.txt',
    'text/markdown': '.md',
}


class LinkError(Exception):
    pass


class _TextExtractor(HTMLParser):
    SKIP = {'script', 'style', 'noscript', 'template', 'svg', 'nav', 'footer'}
    BLOCK = {'p', 'div', 'br', 'li', 'tr', 'section', 'article', 'header', 'table', 'pre', 'blockquote',
             'dt', 'dd', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6'}

    def __init__(self):
        super().__init__()
        self.parts, self.title, self._skip, self._in_title = [], '', 0, False

    def handle_starttag(self, tag, attrs):
        if tag in self.SKIP:
            self._skip += 1
        elif tag == 'title' and not self._skip:
            self._in_title = True
        elif tag in self.BLOCK:
            self.parts.append('\n')
        elif tag in ('td', 'th'):
            self.parts.append(' ')

    def handle_startendtag(self, tag, attrs):
        if tag not in self.SKIP:  # <svg/> has no end tag, so it must not open a skipped region
            self.handle_starttag(tag, attrs)

    def handle_endtag(self, tag):
        if tag in self.SKIP:
            self._skip = max(0, self._skip - 1)
        elif tag == 'title':
            self._in_title = False
        elif tag in self.BLOCK:
            self.parts.append('\n')

    def handle_data(self, data):
        if self._in_title:
            self.title += data
        elif not self._skip:
            self.parts.append(re.sub(r'\s+', ' ', data))


def html_to_text(html: str) -> tuple[str, str]:
    """Return (title, readable text)."""
    parser = _TextExtractor()
    parser.feed(html)
    parser.close()
    lines = (re.sub(r' +', ' ', line).strip() for line in ''.join(parser.parts).split('\n'))
    return ' '.join(parser.title.split()), '\n'.join(line for line in lines if line)


def _check_public(url: str) -> None:
    """Refuse links to this machine or the local network (SSRF)."""
    # shortcut: the name is resolved again when connecting (DNS rebinding), pin the IP before hosting this publicly.
    try:
        parts = urlsplit(url)
        port = parts.port or (443 if parts.scheme == 'https' else 80)
        if parts.scheme not in ('http', 'https') or not parts.hostname:
            raise LinkError('Only http and https links are supported')
        addresses = {info[4][0] for info in socket.getaddrinfo(parts.hostname, port, type=socket.SOCK_STREAM)}
    except (ValueError, OSError) as e:
        raise LinkError('Could not open that link') from e
    if not all(ipaddress.ip_address(a.split('%')[0]).is_global for a in addresses):
        raise LinkError('Links to private network addresses are not allowed')


def _download(url: str) -> tuple[str, str, bytes]:
    """Return (content type, charset, body), checking every redirect hop."""
    for _ in range(6):
        _check_public(url)
        with requests.get(url, stream=True, timeout=20, allow_redirects=False,
                          headers={'User-Agent': 'Mozilla/5.0 (compatible)'}) as response:
            if response.is_redirect:
                url = urljoin(url, response.headers['Location'])
                continue
            if not response.ok:
                raise LinkError(f'Could not open that link (the site answered {response.status_code})')
            body = b''
            for chunk in response.iter_content(64 * 1024):
                body += chunk
                if len(body) > MAX_BYTES:
                    raise LinkError('File size must not exceed 10MB')
            header = response.headers.get('Content-Type', '')
            charset = re.search(r'charset=["\']?([\w-]+)', header, re.I)
            return header.split(';')[0].strip().lower(), charset[1] if charset else '', body
    raise LinkError('Could not open that link (too many redirects)')


def fetch_link(url: str) -> tuple[str, ContentFile]:
    """Download a link once and return (title, file). Pages are saved as plain text, other types as is."""
    try:
        content_type, charset, body = _download(url)
    except requests.RequestException as e:
        raise LinkError('Could not open that link') from e

    if content_type in FILE_TYPES:
        return url, ContentFile(body, name=f'link{FILE_TYPES[content_type]}')
    if content_type not in ('text/html', 'application/xhtml+xml'):
        raise LinkError(f'Unsupported file type: {content_type or "unknown"}')

    if not charset:
        meta = re.search(rb'charset=["\']?([\w-]+)', body[:4096], re.I)
        charset = meta[1].decode('ascii', 'ignore') if meta else 'utf-8'
    try:
        html = body.decode(charset, 'replace')
    except LookupError:
        html = body.decode('utf-8', 'replace')
    title, text = html_to_text(html)
    if not text:
        raise LinkError('No readable text on that page')
    return title or url, ContentFile(text.encode(), name='link.txt')
