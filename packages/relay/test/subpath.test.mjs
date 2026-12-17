import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { discoverAuthorizationServerMetadata, discoverOAuthProtectedResourceMetadata } from '@modelcontextprotocol/sdk/client/auth.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { BRC_PROTOCOL_VERSION } from 'brc-shared';
import { buildRelay, loadConfig } from '../dist/app.js';
import { Sessions } from '../dist/auth/sessions.js';

const host = '127.0.0.1';
const prefix = '/tools/relay';
const asPath = '/.well-known/oauth-authorization-server';
const prmPath = '/.well-known/oauth-protected-resource';
const publicPath = (p) => prefix + p;

function proxyTo(relayPort) {
  // Mirror the Nginx URI mappings and stream request/response bodies as-is.
  const discovery = new Map([[asPath + prefix, asPath], [prmPath + prefix + '/mcp', prmPath + '/mcp']]);
  const proxy = createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === prefix) {
      res.writeHead(308, { Location: publicPath('/') + url.search }).end();
      return;
    }
    const target = discovery.get(url.pathname)
      ?? (url.pathname.startsWith(prefix + '/') ? url.pathname.slice(prefix.length) : undefined);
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
async function page(response, status = 200) {
  assert.equal(response.status, status);
  const html = await response.text();
  for (const [, path] of html.matchAll(/\b(?:href|action)="(\/[^"]*)"/g)) {
    assert.ok(path.startsWith(prefix + '/'), 'Unprefixed link or form action: ' + path);
  }
  return html;
}

test('subpath deployment through a prefix-stripping reverse proxy', { timeout: 20_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'brc-subpath-'));
  process.env.BRC_SKILLS = '1';
  process.env.BRC_MCP_REGISTRY_FIXTURE = fileURLToPath(new URL('../../../scripts/fixtures/mcp-registry.json', import.meta.url));
  let relay, agent, mcpClient;
  const proxy = proxyTo(() => relay.http.address().port);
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
  relay = buildRelay({ ...cfg, port: 0, host, dbFile: join(dir, 'relay.sqlite'),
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
    const html = await page(await send(location));
    const response = await form(action(html), { ...credentials, returnTo: input(html, 'returnTo') });
    assert.equal(response.status, 302);
    return { setCookie: response.headers.get('set-cookie'), location: response.headers.get('location') };
  };

  assert.equal((await send('/admin')).status, 404);
  assert.equal((await send(prefix + '?source=test')).headers.get('location'), publicPath('/?source=test'));
  const home = await page(await send(publicPath('/')));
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
  assert.match(cookieName, /^brc_session_[a-f0-9]+$/);
  assert.ok(dashboardLogin.setCookie.includes('Path=' + prefix + ';'));
  assert.match(dashboardLogin.setCookie, /; HttpOnly; SameSite=Lax/);

  // Even if a root relay shares the signing secret and user ID, its cookie belongs to the root mount.
  const user = relay.store.getUserByName(credentials.username);
  let rootCookie;
  new Sessions(secret, false).issue({ cookie: (name, value) => { rootCookie = name + '=' + value; } }, user.id);
  assert.equal((await send(adminTarget, { headers: { cookie: rootCookie } })).status, 302);
  assert.equal((await send(adminTarget, { headers: { cookie: cookieName + rootCookie.slice(rootCookie.indexOf('=')) } })).status, 302);
  const signedGet = (url) => send(url, { headers: { cookie: rootCookie + '; ' + cookie } });
  const admin = await page(await signedGet(dashboardLogin.location));
  assert.match(admin, /Hello World/);

  for (const returnTo of ['https://outside.example/', '//outside.example/', '/\\outside.example/', prefix + '/%2e%2e/escape']) {
    const response = await form(publicPath('/auth/login'), { ...credentials, returnTo });
    assert.equal(response.headers.get('location'), publicPath('/'));
  }
  const legacyLogin = await form(publicPath('/auth/login'), { ...credentials, returnTo: '/admin?view=all#devices' });
  assert.equal(legacyLogin.headers.get('location'), publicPath('/admin?view=all#devices'));

  for (const path of ['/auth/clients', '/auth/apikeys', '/auth/links', '/admin/marketplace', '/admin/marketplace/install?name=io.example%2Fecho-npm']) {
    await page(await signedGet(publicPath(path)));
  }
  const links = await page(await signedGet(publicPath('/auth/links')));
  const created = await page(await form(action(links), { csrf: input(links, 'csrf'), name: 'Test link', mode: 'read', days: '1' }, cookie));
  const privateUrl = new URL(attr(created, /id="new-url"[^>]*value="([^"]+)"/));
  assert.equal(privateUrl.origin, origin);
  assert.match(privateUrl.pathname.slice(prefix.length), /^\/c\/brc_link_[\w-]+\/mcp$/);
  assert.ok(privateUrl.pathname.startsWith(prefix + '/'));
  const revoked = await form(attr(created, /<form[^>]+action="([^"]+\/auth\/links\/revoke)"/),
    { csrf: input(created, 'csrf'), link_id: input(created, 'link_id') }, cookie);
  assert.equal(revoked.headers.get('location'), publicPath('/auth/links'));
  assert.equal((await send(privateUrl)).status, 404);
  const skills = await page(await signedGet(publicPath('/admin/skills')));
  const skillPost = await form(action(skills), { id: 'owner/repo/demo', name: 'Demo', description: 'A sample',
    markdown: '# Demo', trust: 'yes', csrf: input(skills, 'csrf') }, cookie);
  assert.equal(skillPost.status, 303);
  assert.equal(skillPost.headers.get('location'), publicPath('/admin/skills?done=imported'));

  const pairStart = await postJson(issuer + '/device/start', { client_name: 'Test device' });
  assert.equal(pairStart.status, 200);
  const pair = await pairStart.json();
  assert.equal(pair.verification_uri, issuer + '/device/verify');
  assert.equal(pair.verification_uri_complete, pair.verification_uri + '?user_code=' + pair.user_code);
  const verify = await page(await signedGet(pair.verification_uri_complete));
  assert.equal(input(verify, 'user_code'), pair.user_code);
  assert.equal((await form(action(verify), { user_code: pair.user_code }, cookie)).status, 403);
  const approval = await page(await form(action(verify), { user_code: pair.user_code, csrf: input(verify, 'csrf') }, cookie));
  await page(await form(action(approval), { user_code: pair.user_code, decision: 'allow', csrf: input(approval, 'csrf') }, cookie));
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

  const devices = await page(await signedGet(publicPath('/admin')));
  const pluginRedirect = await form(publicPath('/admin/plugins/action'), { csrf: input(devices, 'csrf') }, cookie);
  assert.equal(pluginRedirect.headers.get('location'), publicPath('/admin?pmsg=Unknown%20action.&pok=0#plugins'));
  const rename = await form(attr(devices, /<form[^>]+action="([^"]+\/admin\/device)"/),
    { csrf: input(devices, 'csrf'), device_id: deviceId, action: 'rename', name: 'Renamed device' }, cookie);
  assert.equal(rename.headers.get('location'), publicPath('/admin'));

  const unauthorized = await send(resource);
  assert.equal(unauthorized.status, 401);
  const challengeUrl = unauthorized.headers.get('www-authenticate').match(/resource_metadata="([^"]+)"/)?.[1];
  assert.equal(challengeUrl, origin + prmPath + prefix + '/mcp');
  const prmResponse = await send(challengeUrl);
  assert.equal(prmResponse.status, 200);
  assert.equal((await prmResponse.json()).resource, resource);
  const asResponse = await send(origin + asPath + prefix);
  assert.equal(asResponse.status, 200);
  assert.equal((await asResponse.json()).issuer, issuer);
  const prm = await discoverOAuthProtectedResourceMetadata(new URL(resource));
  assert.deepEqual(prm.authorization_servers, [issuer]);
  assert.equal(prm.resource, resource);
  const metadata = await discoverAuthorizationServerMetadata(issuer);
  assert.equal(metadata.issuer, issuer);
  for (const [field, path] of Object.entries({ authorization_endpoint: '/authorize', token_endpoint: '/token',
    registration_endpoint: '/register', revocation_endpoint: '/revoke' })) assert.equal(metadata[field], issuer + path);

  const callback = 'https://oauth-client.example/callback';
  const registration = await postJson(metadata.registration_endpoint, {
    client_name: 'Test OAuth client', redirect_uris: [callback], token_endpoint_auth_method: 'none',
    grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'],
  });
  assert.equal(registration.status, 201);
  const clientId = (await registration.json()).client_id;
  const verifier = 'v'.repeat(43);
  const authorize = new URL(metadata.authorization_endpoint);
  authorize.search = new URLSearchParams({ client_id: clientId, response_type: 'code', redirect_uri: callback, resource,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
    state: 'test-state', scope: 'mcp:tools' });
  const authorization = await send(authorize);
  assert.equal(authorization.status, 302);
  const oauthLogin = await login(authorization.headers.get('location'));
  assert.ok(oauthLogin.location.startsWith(publicPath('/auth/consent?pending=')));
  const consent = await page(await send(oauthLogin.location, { headers: { cookie: oauthLogin.setCookie.split(';')[0] } }));
  const allowed = await form(action(consent), { pending: input(consent, 'pending'), decision: 'allow' }, cookie);
  assert.equal(allowed.status, 302);
  const result = new URL(allowed.headers.get('location'));
  assert.equal(result.origin + result.pathname, callback);
  assert.equal(result.searchParams.get('state'), 'test-state');
  assert.equal(result.searchParams.get('iss'), issuer);

  const exchange = { client_id: clientId, grant_type: 'authorization_code', code: result.searchParams.get('code'),
    code_verifier: verifier, redirect_uri: callback, resource };
  assert.ok(exchange.code);
  assert.equal((await form(metadata.token_endpoint, { ...exchange, code_verifier: 'z'.repeat(43) })).status, 400);
  const tokenResponse = await form(metadata.token_endpoint, exchange);
  assert.equal(tokenResponse.status, 200);
  const tokens = await tokenResponse.json();
  assert.ok(tokens.access_token && tokens.refresh_token);

  mcpClient = new Client({ name: 'subpath-regression', version: '1' });
  await mcpClient.connect(new StreamableHTTPClientTransport(new URL(resource), {
    requestInit: { headers: { Authorization: 'Bearer ' + tokens.access_token } },
  }));
  assert.ok((await mcpClient.listTools()).tools.some(({ name }) => name === 'run_command'));
  const call = await mcpClient.callTool({ name: 'run_command', arguments: { command: 'echo regression' } });
  assert.equal(call.content[0].text, 'agent: run_command');

  const refresh = await form(metadata.token_endpoint, { grant_type: 'refresh_token', client_id: clientId, refresh_token: tokens.refresh_token, resource });
  assert.equal(refresh.status, 200);
  assert.notEqual((await refresh.json()).refresh_token, tokens.refresh_token);

  const unknown = new URL(authorize);
  unknown.searchParams.set('client_id', 'recover-this-client');
  const recovery = await page(await send(unknown), 400);
  const reviewPath = attr(recovery, /href="([^"]+)">Review request as admin/);
  assert.equal(new URL(reviewPath, origin).searchParams.get('authorize'), unknown.href);
  const review = await page(await signedGet(reviewPath));
  const recoveryFields = { authorization_url: input(review, 'authorization_url'), trust: 'yes',
    password: credentials.password, csrf: input(review, 'csrf') };
  const wrongResource = new URL(unknown);
  wrongResource.searchParams.set('resource', origin + '/mcp');
  assert.equal((await form(action(review), { ...recoveryFields, authorization_url: wrongResource.href }, cookie)).status, 400);
  const resumed = await form(action(review), recoveryFields, cookie);
  assert.equal(resumed.status, 303);
  assert.equal(resumed.headers.get('location'), unknown.href);
  await page(await signedGet(resumed.headers.get('location')));

  const logout = await signedGet(publicPath('/auth/logout'));
  assert.equal(logout.headers.get('location'), publicPath('/'));
  assert.ok(logout.headers.get('set-cookie').startsWith(cookieName + '=; Path=' + prefix + ';'));
});
