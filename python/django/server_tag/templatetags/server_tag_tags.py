import logging
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

import requests
from django import template
from django.core.cache import cache
from django.utils.safestring import mark_safe
from django.utils.html import escape

register = template.Library()

logger = logging.getLogger(__name__)

# The lookup sits on the page view path, so it must not hold pages up when the
# sources endpoint is slow or down: one page waits this long at most to connect,
# and again for the answer, then no page asks again for a while, and the last
# good list is kept for a day.
LOOKUP_TIMEOUT = 3
RETRY_WAIT = 300
KEEP_LAST = 86400

# Printed ahead of `src`, with their default values. Cloudflare Rocket Loader
# honours `data-cfasync="false"` only when it comes before `src`; `nowprocket`
# keeps WP Rocket's Delay JavaScript Execution off the tag. A caller can
# override either, or drop it with False.
LEADING_ATTRIBUTES = {'data-cfasync': 'false', 'nowprocket': True}


def _render_attr(key, value):
    if value is True:
        return escape(key)
    if value is False or value is None:
        return ''
    return f'{escape(key)}="{escape(str(value))}"'


def _render_attrs(attrs):
    return ' '.join(filter(None, (_render_attr(k, v) for k, v in attrs.items())))


def with_domain(remote_url, domain):
    """Add ``?domain=<site>`` to the sources URL.

    When a filter rule blocks our script host on one site only, that site alone
    gets a new host, and only a request naming it receives it. The URL is left
    as it is without a domain, or when it already has a ``domain`` parameter.
    """
    if not domain:
        return remote_url
    parts = urlsplit(remote_url)
    query = parse_qsl(parts.query, keep_blank_values=True)
    if any(key == 'domain' for key, _ in query):
        return remote_url
    query.append(('domain', domain))
    return urlunsplit(parts._replace(query=urlencode(query)))


def _fetch_sources(remote_url):
    response = requests.get(remote_url, timeout=LOOKUP_TIMEOUT)
    response.raise_for_status()
    data = response.json()
    # New format: API returns array directly instead of object with js property
    if isinstance(data, list):
        return {'js': data}
    # Old format: object with js property (backward compatibility)
    if isinstance(data, dict) and 'js' in data:
        return data
    raise ValueError('Expected an array, or an object with a js array')


def _get_sources(remote_url, cache_interval):
    js_files = cache.get(remote_url)
    if js_files:
        return js_files

    last_key = f'{remote_url}#last'
    last = cache.get(last_key)
    if last:
        # Only this page waits for the new list; the others keep the old one.
        cache.set(remote_url, last, RETRY_WAIT)
    try:
        js_files = _fetch_sources(remote_url)
    except (requests.exceptions.RequestException, ValueError) as e:
        logger.error('Error fetching remote script: %s', e)
        # Read again: another page's lookup may have succeeded meanwhile.
        js_files = cache.get(last_key) or {'js': []}
        cache.set(remote_url, js_files, RETRY_WAIT)
    else:
        cache.set(last_key, js_files, KEEP_LAST)
        cache.set(remote_url, js_files, cache_interval)
    return js_files


def server_tag(remote_url, cache_interval=300, render_script=None, script_attributes=None, domain=None):
    """Render the AdUnblock script tag.

    The default output is one tag, for the first URL (the preferred one):
    ``<script data-cfasync="false" nowprocket src="URL" async ...script_attributes></script>``.
    The client must load once per page, since each copy runs its own adblock
    detection and asks for its own proxy session. ``render_script`` still
    receives every URL, as ``{'js': [...]}``.
    """
    remote_url = with_domain(remote_url, domain)
    js_files = _get_sources(remote_url, cache_interval)

    if render_script:
        return mark_safe(render_script(js_files))

    js = js_files.get('js') or []
    if not js:
        return mark_safe('')

    leading = dict(LEADING_ATTRIBUTES)
    trailing = {'async': True}
    for key, value in (script_attributes or {}).items():
        if key in LEADING_ATTRIBUTES:
            leading[key] = value
        else:
            trailing[key] = value

    before = _render_attrs(leading)
    after = _render_attrs(trailing)
    return mark_safe(
        f'<script{" " + before if before else ""} src="{escape(js[0])}"{" " + after if after else ""}></script>'
    )


def _request_host(context):
    request = context.get('request')
    if request is None:
        return None
    try:
        return request.get_host()
    except Exception:
        # DisallowedHost: not one of ALLOWED_HOSTS. Send no domain.
        return None


@register.simple_tag(takes_context=True, name='server_tag')
def server_tag_tag(context, remote_url, cache_interval=300, render_script=None, script_attributes=None, domain=None):
    """``{% server_tag remote_url ... %}``.

    ``domain`` defaults to the request's host when the template has the
    ``request`` in its context (the ``django.template.context_processors.request``
    context processor, on by default in new projects).
    """
    if domain is None:
        domain = _request_host(context)
    return server_tag(remote_url, cache_interval, render_script, script_attributes, domain)
