import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createPublicKey, verify as verifySignature } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { auth, extractWWWAuthenticateParams } from '@modelcontextprotocol/sdk/client/auth.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { BRC_PROTOCOL_VERSION } from 'brc-shared';
import { buildRelay, loadConfig } from '../dist/app.js';
import { Sessions } from '../dist/auth/sessions.js';
import { SqliteStore } from '../dist/store/sqlite.js';
import { OpenIdTokens } from '../dist/auth/oidc.js';

const host = '127.0.0.1';
const asPath = '/.well-known/oauth-authorization-server';
const prmPath = '/.well-known/oauth-protected-resource';
const oidcPath = '/.well-known/openid-configuration';

function proxyTo(relayPort, prefix) {
  // The only upstream mapping is the regular prefix-stripping route.
  const proxy = createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (prefix && url.pathname === prefix) {
      res.writeHead(308, { Location: prefix + '/' + url.search }).end();
      return;
    }
    const target = url.pathname.startsWith(prefix + '/') ? url.pathname.slice(prefix.length) : undefined;
    if (!target) { res.writeHead(404).end(); return; }
    const upstream = request({ host, port: relayPort(), path: target + url.search, method: req.method,
      headers: { ...req.headers, 'x-forwarded-for': req.socket.remoteAddress } },
      (reply) => reply.pipe(res.writeHead(reply.statusCode, reply.headers)));
    upstream.on('error', () => res.destroy());
    req.pipe(upstream);
  });
  proxy.on('upgrade', (req, socket, head) => {
    if (!req.url.startsWith(prefix + '/')) { socket.destroy(); return; }
    const upstream = connect(relayPort(), host, () => {
      const headers = Object.entries(req.headers).map(([k, v]) => k + ': ' + v).join('\r\n');
      upstream.write(req.method + ' ' + req.url.slice(prefix.length) + ' HTTP/1.1\r\n' + headers + '\r\n\r\n');
      upstream.write(head);
      upstream.pipe(socket).pipe(upstream);
    });
    socket.on('close', () => upstream.destroy());
    upstream.on('close', () => socket.destroy());
    socket.on('error', () => upstream.destroy());
    upstream.on('error', () => socket.destroy());
  });
  return proxy;
}

async function listen(server) {
  server.listen(0, host);
  await once(server, 'listening');
  return server.address().port;
}

const credentials = { username: 'admin', password: 'test-password' };
const secret = 'local-test-session-secret';
const unescapeAttr = (s) => s.replaceAll('&amp;', '&');
function attr(html, re) {
  const value = html.match(re)?.[1];
  assert.ok(value, 'Expected HTML to contain ' + re);
  return unescapeAttr(value);
}
const input = (html, name) => attr(html, new RegExp('name="' + name + '" value="([^"]*)"'));
const action = (html) => attr(html, /<form[^>]+action="([^"]+)"/);
async function page(response, prefix, status = 200) {
  assert.equal(response.status, status);
  const html = await response.text();
  for (const [, path] of html.matchAll(/\b(?:href|action)="(\/[^"]*)"/g)) {
    assert.ok(path.startsWith(prefix + '/'), 'Unprefixed link or form action: ' + path);
  }
  return html;
}

async function verifyDeployment(t, prefix) {
  const publicPath = (p) => prefix + p;
  const readPage = (response, status) => page(response, prefix, status);
  const dir = mkdtempSync(join(tmpdir(), 'brc-subpath-'));
  process.env.BRC_SKILLS = '1';
  process.env.BRC_MCP_REGISTRY_FIXTURE = fileURLToPath(new URL('../../../scripts/fixtures/mcp-registry.json', import.meta.url));
  let relay, agent, mcpClient;
  const proxy = proxyTo(() => relay.http.address().port, prefix);
  t.after(async () => {
    agent?.terminate();
    await mcpClient?.close();
    proxy.closeAllConnections();
    if (proxy.listening) await new Promise((resolve) => proxy.close(resolve));
    if (relay) { relay.http.closeAllConnections(); await relay.close(); }
    rmSync(dir, { recursive: true, force: true });
  });

  const origin = 'http://' + host + ':' + await listen(proxy);
  const issuer = origin + prefix;
  const resource = issuer + '/mcp';
  process.env.PUBLIC_URL = issuer + '/';
  process.env.TRUST_PROXY = 'loopback';
  const cfg = loadConfig();
  assert.equal(cfg.publicUrl, issuer);
  assert.equal(cfg.trustProxy, 'loopback');
  const dbFile = join(dir, 'relay.sqlite');
  relay = buildRelay({ ...cfg, port: 0, host, dbFile,
    sessionSecret: secret, adminUser: credentials.username, adminPassword: credentials.password, relayVersion: 'test' }, () => {});
  await listen(relay.http);

  const send = (url, options = {}) => {
    const target = new URL(url, origin);
    assert.equal(target.origin, origin);
    return fetch(target, { redirect: 'manual', signal: AbortSignal.timeout(5_000), ...options });
  };
  const form = (url, fields, cookie) => send(url, {
    method: 'POST', body: new URLSearchParams(fields), headers: cookie ? { cookie } : {},
  });
  const postJson = (url, body) => send(url, {
    method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' },
  });
  const login = async (location) => {
    const html = await readPage(await send(location));
    const response = await form(action(html), { ...credentials, returnTo: input(html, 'returnTo') });
    assert.equal(response.status, 302);
    return { setCookie: response.headers.get('set-cookie'), location: response.headers.get('location') };
  };

  if (prefix) {
    assert.equal((await send('/admin')).status, 404);
    assert.equal((await send(prefix + '?source=test')).headers.get('location'), publicPath('/?source=test'));
  }
  const home = await readPage(await send(publicPath('/')));
  assert.ok(home.includes(resource));
  const homeLogin = await login(attr(home, /href="([^"]+)">Sign in/));
  assert.equal(homeLogin.location, publicPath('/'));

  const adminTarget = publicPath('/admin?pmsg=Hello%20World&pok=1');
  const anonymous = await send(adminTarget);
  assert.equal(anonymous.status, 302);
  const loginLocation = anonymous.headers.get('location');
  assert.equal(new URL(loginLocation, origin).searchParams.get('returnTo'), adminTarget);
  const dashboardLogin = await login(loginLocation);
  assert.equal(dashboardLogin.location, adminTarget);
  const cookie = dashboardLogin.setCookie.split(';')[0];
  const cookieName = cookie.split('=')[0];
  assert.match(cookieName, prefix ? /^brc_session_[a-f0-9]+$/ : /^brc_session$/);
  assert.ok(dashboardLogin.setCookie.includes('Path=' + (prefix || '/') + ';'));
  assert.match(dashboardLogin.setCookie, /; HttpOnly; SameSite=Lax/);

  if (prefix) {
    // Even with the same signing secret and user ID, a root cookie belongs to the root mount.
    const user = relay.store.getUserByName(credentials.username);
    let rootCookie;
    new Sessions(secret, false).issue({ cookie: (name, value) => { rootCookie = name + '=' + value; } }, user.id);
    assert.equal((await send(adminTarget, { headers: { cookie: rootCookie } })).status, 302);
    const renamedCookie = cookieName + rootCookie.slice(rootCookie.indexOf('='));
    assert.equal((await send(adminTarget, { headers: { cookie: renamedCookie } })).status, 302);
  }
  const signedGet = (url) => send(url, { headers: { cookie } });
  const admin = await readPage(await signedGet(dashboardLogin.location));
  assert.match(admin, /Hello World/);

  for (const returnTo of ['https://outside.example/', '//outside.example/', '/\\outside.example/', prefix + '/%2e%2e/escape']) {
    const response = await form(publicPath('/auth/login'), { ...credentials, returnTo });
    assert.equal(response.headers.get('location'), publicPath('/'));
  }
  const legacyLogin = await form(publicPath('/auth/login'), { ...credentials, returnTo: '/admin?view=all#devices' });
  assert.equal(legacyLogin.headers.get('location'), publicPath('/admin?view=all#devices'));

  for (const path of ['/auth/clients', '/auth/apikeys', '/auth/links', '/admin/marketplace', '/admin/marketplace/install?name=io.example%2Fecho-npm']) {
    await readPage(await signedGet(publicPath(path)));
  }
  const links = await readPage(await signedGet(publicPath('/auth/links')));
  const created = await readPage(await form(action(links), { csrf: input(links, 'csrf'), name: 'Test link', mode: 'read', days: '1' }, cookie));
  const privateUrl = new URL(attr(created, /id="new-url"[^>]*value="([^"]+)"/));
  assert.equal(privateUrl.origin, origin);
  assert.match(privateUrl.pathname.slice(prefix.length), /^\/c\/brc_link_[\w-]+\/mcp$/);
  assert.ok(privateUrl.pathname.startsWith(prefix + '/'));
  const revoked = await form(attr(created, /<form[^>]+action="([^"]*\/auth\/links\/revoke)"/),
    { csrf: input(created, 'csrf'), link_id: input(created, 'link_id') }, cookie);
  assert.equal(revoked.headers.get('location'), publicPath('/auth/links'));
  assert.equal((await send(privateUrl)).status, 404);
  const skills = await readPage(await signedGet(publicPath('/admin/skills')));
  const skillPost = await form(action(skills), { id: 'owner/repo/demo', name: 'Demo', description: 'A sample',
    markdown: '# Demo', trust: 'yes', csrf: input(skills, 'csrf') }, cookie);
  assert.equal(skillPost.status, 303);
  assert.equal(skillPost.headers.get('location'), publicPath('/admin/skills?done=imported'));

  const pairStart = await postJson(issuer + '/device/start', { client_name: 'Test device' });
  assert.equal(pairStart.status, 200);
  const pair = await pairStart.json();
  assert.equal(pair.verification_uri, issuer + '/device/verify');
  assert.equal(pair.verification_uri_complete, pair.verification_uri + '?user_code=' + pair.user_code);
  const verify = await readPage(await signedGet(pair.verification_uri_complete));
  assert.equal(input(verify, 'user_code'), pair.user_code);
  assert.equal((await form(action(verify), { user_code: pair.user_code }, cookie)).status, 403);
  const approval = await readPage(await form(action(verify), { user_code: pair.user_code, csrf: input(verify, 'csrf') }, cookie));
  await readPage(await form(action(approval), { user_code: pair.user_code, decision: 'allow', csrf: input(approval, 'csrf') }, cookie));
  const deviceId = 'subpath-device';
  const poll = await postJson(issuer + '/device/poll', { device_code: pair.device_code, device_id: deviceId });
  assert.equal(poll.status, 200);
  const device = await poll.json();
  assert.equal(device.ws_url, issuer.replace(/^http/, 'ws') + '/ws');
  agent = new WebSocket(device.ws_url, { headers: { Authorization: 'Bearer ' + device.device_token } });
  await once(agent, 'open');
  const welcome = once(agent, 'message');
  agent.send(JSON.stringify({
    type: 'hello', protocol: BRC_PROTOCOL_VERSION,
    device: { deviceId, name: 'Test device', platform: 'linux', arch: 'x64', hostname: 'test', agentVersion: '1', coreVersion: '1' },
    tools: [{ name: 'run_command', description: 'Test command runner', inputSchema: { type: 'object', properties: {} } }],
  }));
  assert.equal(JSON.parse((await welcome)[0]).type, 'welcome');
  agent.on('message', (data) => {
    const message = JSON.parse(data);
    if (message.type === 'call') {
      agent.send(JSON.stringify({ type: 'result', id: message.id, result: { content: [{ type: 'text', text: 'agent: ' + message.tool }] } }));
    }
  });

  const devices = await readPage(await signedGet(publicPath('/admin')));
  const pluginRedirect = await form(publicPath('/admin/plugins/action'), { csrf: input(devices, 'csrf') }, cookie);
  assert.equal(pluginRedirect.headers.get('location'), publicPath('/admin?pmsg=Unknown%20action.&pok=0#plugins'));
  const rename = await form(attr(devices, /<form[^>]+action="([^"]*\/admin\/device)"/),
    { csrf: input(devices, 'csrf'), device_id: deviceId, action: 'rename', name: 'Renamed device' }, cookie);
  assert.equal(rename.headers.get('location'), publicPath('/admin'));

  const unauthorized = await send(resource, { method: 'POST' });
  assert.equal(unauthorized.status, 401);
  const { resourceMetadataUrl, scope } = extractWWWAuthenticateParams(unauthorized);
  assert.equal(resourceMetadataUrl.href, issuer + prmPath + '/mcp');
  assert.equal(scope, 'mcp:tools');

  const sdkFetches = [];
  const sdkFetch = async (url, options) => {
    const response = await send(url, options);
    sdkFetches.push({ path: new URL(url).pathname, status: response.status });
    return response;
  };
  const callback = 'https://oauth-client.example/callback';
  function sdkProvider() {
    let info, verifier;
    return {
      redirectUrl: callback,
      clientMetadata: { client_name: 'Test OAuth client', redirect_uris: [callback], token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] },
      clientInformation: () => info,
      saveClientInformation: (value) => { info = value; },
      codeVerifier: () => verifier,
      saveCodeVerifier: (value) => { verifier = value; },
      state: () => 'test-state',
      tokens() { return this.savedTokens; },
      saveTokens(value) { this.savedTokens = value; },
      redirectToAuthorization(url) { this.authorizationUrl = url; },
      discoveryState() { return this.savedDiscovery; },
      saveDiscoveryState(value) { this.savedDiscovery = value; },
    };
  }
  const sdk = sdkProvider();
  const oauth = { serverUrl: resource, resourceMetadataUrl, scope, fetchFn: sdkFetch };
  assert.equal(await auth(sdk, oauth), 'REDIRECT');
  assert.deepEqual(sdkFetches, [
    { path: publicPath(prmPath + '/mcp'), status: 200 },
    { path: asPath + prefix, status: prefix ? 404 : 200 },
    ...(prefix ? [{ path: oidcPath + prefix, status: 404 }, { path: publicPath(oidcPath), status: 200 }] : []),
    { path: publicPath('/register'), status: 201 },
  ]);
  const { resourceMetadata: prm, authorizationServerMetadata: metadata } = sdk.savedDiscovery;
  assert.deepEqual(prm.authorization_servers, [issuer]);
  assert.equal(prm.resource, resource);
  assert.equal(metadata.issuer, issuer);
  assert.equal(metadata.authorization_endpoint, issuer + '/authorize');
  assert.equal(metadata.token_endpoint, issuer + '/token');
  assert.equal(metadata.registration_endpoint, issuer + '/register');
  assert.ok(metadata.code_challenge_methods_supported.includes('S256'));
  const clientId = sdk.clientInformation().client_id;
  const authorize = sdk.authorizationUrl;
  assert.equal(authorize.searchParams.get('resource'), resource);

  const unauthorizedTarget = new URL(authorize);
  unauthorizedTarget.searchParams.set('resource', origin + '/other/mcp');
  const targetError = new URL((await send(unauthorizedTarget)).headers.get('location'));
  assert.equal(targetError.searchParams.get('error'), 'invalid_target');
  assert.equal(targetError.searchParams.get('state'), 'test-state');
  assert.equal(targetError.searchParams.get('iss'), issuer);

  const authorization = await send(authorize);
  assert.equal(authorization.status, 302);
  const oauthLogin = await login(authorization.headers.get('location'));
  assert.ok(oauthLogin.location.startsWith(publicPath('/auth/consent?pending=')));
  const oauthCookie = oauthLogin.setCookie.split(';')[0];
  const consent = await readPage(await send(oauthLogin.location, { headers: { cookie: oauthCookie } }));
  const allowed = await form(action(consent), { pending: input(consent, 'pending'), decision: 'allow' }, oauthCookie);
  assert.equal(allowed.status, 302);
  const result = new URL(allowed.headers.get('location'));
  assert.equal(result.origin + result.pathname, callback);
  assert.equal(result.searchParams.get('state'), 'test-state');
  assert.equal(result.searchParams.get('iss'), issuer);
  const code = result.searchParams.get('code');
  const exchange = { client_id: clientId, grant_type: 'authorization_code', code,
    code_verifier: sdk.codeVerifier(), redirect_uri: callback, resource };
  assert.ok(code);
  assert.equal((await form(metadata.token_endpoint, { ...exchange, code_verifier: 'z'.repeat(43) })).status, 400);
  assert.equal(await auth(sdk, { ...oauth, authorizationCode: code }), 'AUTHORIZED');
  const tokens = sdk.tokens();
  assert.ok(tokens.access_token && tokens.refresh_token);
  assert.equal(tokens.id_token, undefined);
  assert.equal((await form(metadata.token_endpoint, exchange)).status, 400);

  const denyConsent = await readPage(await signedGet(authorize));
  const denied = await form(action(denyConsent), { pending: input(denyConsent, 'pending'), decision: 'deny' }, cookie);
  const denial = new URL(denied.headers.get('location'));
  assert.equal(denial.origin + denial.pathname, callback);
  assert.equal(denial.searchParams.get('error'), 'access_denied');
  assert.equal(denial.searchParams.get('state'), 'test-state');
  assert.equal(denial.searchParams.get('iss'), issuer);
  assert.equal(denial.searchParams.has('code'), false);

  mcpClient = new Client({ name: 'subpath-regression', version: '1' });
  await mcpClient.connect(new StreamableHTTPClientTransport(new URL(resource), {
    requestInit: { headers: { Authorization: 'Bearer ' + tokens.access_token } },
  }));
  assert.ok((await mcpClient.listTools()).tools.some(({ name }) => name === 'run_command'));
  const call = await mcpClient.callTool({ name: 'run_command', arguments: { command: 'echo regression' } });
  assert.equal(call.content[0].text, 'agent: run_command');

  const badRefresh = await form(metadata.token_endpoint, { grant_type: 'refresh_token', client_id: clientId,
    refresh_token: tokens.refresh_token, resource: origin + '/other/mcp' });
  assert.equal(badRefresh.status, 400);
  assert.equal((await badRefresh.json()).error, 'invalid_target');
  assert.equal(await auth(sdk, oauth), 'AUTHORIZED');
  const refreshed = sdk.tokens();
  assert.notEqual(refreshed.refresh_token, tokens.refresh_token);
  const refresh = (token) => form(metadata.token_endpoint, { grant_type: 'refresh_token', client_id: clientId, refresh_token: token, resource });
  assert.equal((await refresh(tokens.refresh_token)).status, 400);
  // SDK 1.30's OIDC parser does not preserve the RFC 7009 metadata extension.
  const revokeEndpoint = prefix ? (await (await send(publicPath(oidcPath))).json()).revocation_endpoint : metadata.revocation_endpoint;
  for (const token of [tokens.access_token, refreshed.refresh_token]) {
    assert.equal((await form(revokeEndpoint, { client_id: clientId, token })).status, 200);
  }
  assert.equal((await send(resource, { headers: { Authorization: 'Bearer ' + tokens.access_token } })).status, 401);
  assert.equal((await refresh(refreshed.refresh_token)).status, 400);

  const oidc = sdkProvider();
  const identityFlow = { ...oauth, scope: 'openid' };
  assert.equal(await auth(oidc, identityFlow), 'REDIRECT');
  const identityUrl = oidc.authorizationUrl;
  const nonce = 'nonce-from-relying-party';
  identityUrl.searchParams.set('nonce', nonce);
  identityUrl.searchParams.set('prompt', 'none');
  for (const [response, expected] of [
    [await send(identityUrl), 'login_required'],
    [await signedGet(identityUrl), 'consent_required'],
  ]) {
    const error = new URL(response.headers.get('location'));
    assert.equal(error.searchParams.get('error'), expected);
    assert.equal(error.searchParams.get('iss'), issuer);
  }
  identityUrl.searchParams.append('nonce', 'duplicate');
  const malformed = new URL((await signedGet(identityUrl)).headers.get('location'));
  assert.equal(malformed.searchParams.get('error'), 'invalid_request');
  identityUrl.searchParams.set('nonce', nonce);
  identityUrl.searchParams.delete('prompt');
  identityUrl.searchParams.set('max_age', '0');
  const reauthenticate = await signedGet(identityUrl);
  assert.equal(reauthenticate.status, 302);
  const identityLogin = await login(reauthenticate.headers.get('location'));
  const identityCookie = identityLogin.setCookie.split(';')[0];
  const identityConsent = await readPage(await send(identityLogin.location, { headers: { cookie: identityCookie } }));
  const identityForm = { pending: input(identityConsent, 'pending'), decision: 'allow' };
  assert.equal((await form(action(identityConsent), identityForm, identityCookie)).status, 403);
  const identityAllowed = await form(action(identityConsent), { ...identityForm, csrf: input(identityConsent, 'csrf') }, identityCookie);
  const identityCode = new URL(identityAllowed.headers.get('location')).searchParams.get('code');
  assert.equal(await auth(oidc, { ...identityFlow, authorizationCode: identityCode }), 'AUTHORIZED');
  const identityTokens = oidc.tokens();
  assert.equal(identityTokens.scope, 'openid');
  assert.equal((await send(resource, { headers: { Authorization: 'Bearer ' + identityTokens.access_token } })).status, 403);
  assert.equal((await send(resource, { headers: { Authorization: 'Bearer ' + identityTokens.id_token } })).status, 401);
  assert.equal((await form(metadata.token_endpoint, { grant_type: 'refresh_token', client_id: oidc.clientInformation().client_id,
    refresh_token: identityTokens.refresh_token, resource: origin + '/other/mcp' })).status, 400);
  assert.equal(await auth(oidc, identityFlow), 'AUTHORIZED');
  assert.equal(oidc.tokens().scope, 'openid');
  assert.equal(oidc.tokens().id_token, undefined);

  const discovery = prefix ? oidc.savedDiscovery.authorizationServerMetadata : await (await send(issuer + oidcPath)).json();
  assert.equal(discovery.jwks_uri, issuer + '/auth/jwks');
  const jwks = await (await send(discovery.jwks_uri)).json();
  const [header64, claims64, signed64] = identityTokens.id_token.split('.');
  const header = JSON.parse(Buffer.from(header64, 'base64url'));
  const claims = JSON.parse(Buffer.from(claims64, 'base64url'));
  assert.equal(header.alg, 'RS256');
  const jwk = jwks.keys.find((key) => key.kid === header.kid);
  assert.ok(jwk);
  assert.equal(jwk.d, undefined);
  assert.equal(jwk.use, 'sig');
  const verificationKey = createPublicKey({ key: jwk, format: 'jwk' });
  const signature = Buffer.from(signed64, 'base64url');
  assert.ok(verifySignature('RSA-SHA256', Buffer.from(header64 + '.' + claims64), verificationKey, signature));
  assert.equal(verifySignature('RSA-SHA256', Buffer.from(header64 + '.tampered'), verificationKey, signature), false);
  assert.equal(claims.iss, issuer);
  assert.equal(claims.aud, oidc.clientInformation().client_id);
  assert.equal(claims.nonce, nonce);
  assert.equal(claims.sub, relay.store.getUserByName(credentials.username).id);
  assert.ok(claims.auth_time <= claims.iat);
  assert.ok(claims.iat <= Date.now() / 1000 && claims.exp > Date.now() / 1000);
  const reopened = new SqliteStore(dbFile);
  try {
    assert.deepEqual(new OpenIdTokens(reopened, issuer).jwks(), jwks);
  } finally {
    reopened.db.close();
  }

  const unknown = new URL(authorize);
  unknown.searchParams.set('client_id', 'recover-this-client');
  const recovery = await readPage(await send(unknown), 400);
  const reviewPath = attr(recovery, /href="([^"]+)">Review request as admin/);
  assert.equal(new URL(reviewPath, origin).searchParams.get('authorize'), unknown.href);
  const review = await readPage(await signedGet(reviewPath));
  const recoveryFields = { authorization_url: input(review, 'authorization_url'), trust: 'yes',
    password: credentials.password, csrf: input(review, 'csrf') };
  const wrongResource = new URL(unknown);
  wrongResource.searchParams.set('resource', origin + '/other/mcp');
  assert.equal((await form(action(review), { ...recoveryFields, authorization_url: wrongResource.href }, cookie)).status, 400);
  const resumed = await form(action(review), recoveryFields, cookie);
  assert.equal(resumed.status, 303);
  assert.equal(resumed.headers.get('location'), unknown.href);
  await readPage(await signedGet(resumed.headers.get('location')));

  const logout = await signedGet(publicPath('/auth/logout'));
  assert.equal(logout.headers.get('location'), publicPath('/'));
  assert.ok(logout.headers.get('set-cookie').startsWith(cookieName + '=; Path=' + (prefix || '/') + ';'));
}

for (const prefix of ['', '/relay', '/tools/relay']) {
  test('Relay deployment at ' + (prefix || '/') + ' through one proxy route', { timeout: 20_000 },
    (t) => verifyDeployment(t, prefix));
}
