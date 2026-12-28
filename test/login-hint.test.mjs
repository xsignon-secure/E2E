import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isLoginPath, loginHint } from '../dist/tools/shared.js';

test('login screens are recognized by their path', () => {
  for (const path of ['/login', '/log-in', '/users/sign_in', '/auth/callback', '/oauth/authorize', '/oauth2/v2.0/authorize', '/sso', '/wp-login.php', '/account/LoginPage.aspx', '/user-login', '/signin-oidc', '/en/sign-in/']) {
    assert.equal(isLoginPath(path), true, path);
  }
});

test('titles and product names that mention signing in are not login screens', () => {
  for (const path of ['/', '/proof/biometric-only-authentication-global-it', '/authors/jane', '/products/auth-bio', '/blog/how-to-sign-in-without-passwords', '/blog/log-insights', '/classology']) {
    assert.equal(isLoginPath(path), false, path);
  }
});

test('the login hint needs a page that exists and no saved session', () => {
  const url = 'http://app/login';
  assert.match(loginHint(url, {}), /looks like a login page/);
  assert.match(loginHint(url, {}, 401), /looks like a login page/);
  assert.equal(loginHint(url, {}, 404), undefined);
  assert.equal(loginHint(url, { storageState: 'user.json' }), undefined);
});
