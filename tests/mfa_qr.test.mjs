import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

const qrSrc = readFileSync('public/nxt/qr.js', 'utf8');
const box = {TextEncoder, TextDecoder};
vm.runInNewContext(qrSrc, box);
const {build, decode, svg} = box.NXTQr;

test('local QR encoder round-trips authenticator otpauth URIs without a network library', () => {
  const uri = 'otpauth://totp/NXT%20OS:nxtos?secret=JBSWY3DPEHPK3PXP&issuer=NXT%20OS&digits=6&period=30';
  const qr = build(uri);
  assert.ok(qr.size >= 21);
  assert.equal(decode(qr), uri);
  const markup = svg(uri);
  assert.match(markup, /^<svg /);
  assert.match(markup, /Authenticator QR code/);
  assert.doesNotMatch(markup, /cdn|googleapis|qrserver/i);
});

test('MFA enrollment screen draws the returned otpauth URI as a local QR code', () => {
  const home = readFileSync('public/index.html', 'utf8');
  assert.match(home, /src="\/nxt\/qr\.js"/);
  assert.match(home, /id="enrollQr"/);
  assert.match(home, /NXTQr\.svg\(r\.otpauth_uri\)/);
  assert.match(home, /id="enrollSecret"/);
});

test('staff access screen lets an admin edit a username', () => {
  const firm = readFileSync('public/apps/firm/firm.js', 'utf8');
  assert.match(firm, /name="username"/);
  assert.match(firm, /username:row\.querySelector\('\[name=username\]'\)\.value\.trim\(\)/);
});
