import { expect, test } from '@rstest/core';

test('keeps headers passed to Response as a Headers instance', () => {
  const headers = new Headers({ location: 'https://example.com/' });
  const response = new Response(null, { status: 302, headers });

  expect(response.headers.get('location')).toBe('https://example.com/');
  expect(new Headers(response.headers).get('location')).toBe(
    'https://example.com/',
  );
});

test('keeps headers passed to Request as a Headers instance', () => {
  const headers = new Headers({ 'x-rstest': 'request' });
  const request = new Request('http://localhost/', { headers });

  expect(request.headers.get('x-rstest')).toBe('request');
});
